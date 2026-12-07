import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { computeServerSrpProofs } from '../../src/lib/srp';
import { checkRateLimit } from '../_lib/ratelimit';
import {
  createSessionTokens,
  ensureBlazeSeeded,
  getClientIpHash,
  openAndConsumeSrpSession,
  setAuthCookies,
  verifySameOrigin,
} from '../_lib/security';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../_lib/supabase';

const loginVerifySchema = z
  .object({
    username: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9_]{3,24}$/),
    A: z.string().regex(/^[0-9a-f]{768}$/i),
    M1: z.string().regex(/^[0-9a-f]{64}$/i),
    srpSessionToken: z.string().min(40).max(8192),
  })
  .strict();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!verifySameOrigin(req)) {
    return res.status(403).json({ error: 'Cross-origin login blocked' });
  }

  await ensureBlazeSeeded();

  const ipHash = getClientIpHash(req);
  const rl = await checkRateLimit('auth', `login:${ipHash}`);
  if (!rl.success) {
    return res.status(429).json({ error: 'Too many login attempts. Try again later.' });
  }

  const parsed = loginVerifySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid credentials or missing SRP challenge proof' });
  }

  const { username, A, M1, srpSessionToken } = parsed.data;
  const AHex = A.toLowerCase();
  const M1Hex = M1.toLowerCase();

  // Strictly mandatory, single-use SRP session verification
  const srpSession = await openAndConsumeSrpSession(srpSessionToken, username, AHex);
  if (!srpSession) {
    return res.status(403).json({ error: 'Login challenge expired or already used' });
  }

  const now = new Date().toISOString();

  let expectedProofs: { M1Hex: string; M2Hex: string };
  try {
    expectedProofs = await computeServerSrpProofs({
      username,
      srpSaltHex: srpSession.srpSalt,
      srpVerifierHex: srpSession.srpVerifier,
      AHex: srpSession.AHex,
      bHex: srpSession.bHex,
      BHex: srpSession.BHex,
    });
  } catch {
    return res.status(401).json({ error: 'Invalid username or password' });
  }

  const proofMatch = crypto.timingSafeEqual(
    Buffer.from(M1Hex, 'hex'),
    Buffer.from(expectedProofs.M1Hex, 'hex')
  );

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();

    const { data: ipBan } = await sb
      .from('banned_identifiers')
      .select('id')
      .eq('kind', 'ip_hash')
      .eq('value', ipHash)
      .maybeSingle();
    if (ipBan) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const { data: user } = await sb
      .from('users')
      .select('*')
      .eq('username', username)
      .maybeSingle();

    if (!user || !user.srp_verifier || !proofMatch) {
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    if (user.is_banned) {
      return res.status(403).json({ error: 'This account has been suspended' });
    }

    const { data: sys } = await sb
      .from('system_settings')
      .select('maintenance_mode')
      .eq('id', 1)
      .maybeSingle();
    if (sys?.maintenance_mode && !(user.username === 'blaze' && user.role === 'SUPER_ADMIN')) {
      return res.status(503).json({ error: 'Maintenance mode is active' });
    }

    const { cookieValue, tokenHash, csrfToken, expiresAtIso } = createSessionTokens();
    await sb.from('sessions').insert({
      user_id: user.id,
      token_hash: tokenHash,
      ip_hash: ipHash,
      user_agent_summary: String(req.headers['user-agent'] ?? '').slice(0, 120),
      expires_at: expiresAtIso,
    });
    await sb.from('users').update({ last_seen_at: now }).eq('id', user.id);

    setAuthCookies(res, cookieValue, csrfToken);

    return res.status(200).json({
      M2: expectedProofs.M2Hex,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.display_name,
        bio: user.bio,
        avatarUrl: user.avatar_url,
        role: user.role,
        identityPublicKey: user.identity_public_key,
        signingPublicKey: user.signing_public_key,
        encryptedPrivateKeys: user.encrypted_private_keys,
        keySalt: user.key_salt,
        lastSeenAt: now,
        createdAt: user.created_at,
      },
    });
  }

  // Sandbox fallback
  const db = getSandboxDb();
  if (db.banned_identifiers.some((b) => b.kind === 'ip_hash' && b.value === ipHash)) {
    return res.status(403).json({ error: 'Access denied' });
  }
  const user = db.users.find((u) => u.username === username);
  if (!user || !user.srp_verifier || !proofMatch) {
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  if (user.is_banned) {
    return res.status(403).json({ error: 'This account has been suspended' });
  }
  if (
    db.system_settings.maintenance_mode &&
    !(user.username === 'blaze' && user.role === 'SUPER_ADMIN')
  ) {
    return res.status(503).json({ error: 'Maintenance mode is active' });
  }

  const { cookieValue, tokenHash, csrfToken, expiresAtIso } = createSessionTokens();
  db.sessions.push({
    id: crypto.randomUUID(),
    user_id: user.id,
    token_hash: tokenHash,
    ip_hash: ipHash,
    user_agent_summary: String(req.headers['user-agent'] ?? '').slice(0, 120),
    expires_at: expiresAtIso,
    revoked_at: null,
    created_at: now,
  });
  user.last_seen_at = now;
  setAuthCookies(res, cookieValue, csrfToken);

  return res.status(200).json({
    M2: expectedProofs.M2Hex,
    user: {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      bio: user.bio,
      avatarUrl: user.avatar_url,
      role: user.role,
      identityPublicKey: user.identity_public_key,
      signingPublicKey: user.signing_public_key,
      encryptedPrivateKeys: user.encrypted_private_keys,
      keySalt: user.key_salt,
      lastSeenAt: now,
      createdAt: user.created_at,
    },
  });
}
