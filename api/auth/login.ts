import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { checkRateLimit } from '../_lib/ratelimit';
import {
  consumeLoginChallenge,
  createSessionTokens,
  DUMMY_ARGON2_HASH,
  ensureBlazeSeeded,
  getClientIpHash,
  setAuthCookies,
  verifyPasswordArgon2id,
  verifySameOrigin,
} from '../_lib/security';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../_lib/supabase';

const loginSchema = z
  .object({
    username: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9_]{3,24}$/),
    authProof: z.string().min(32).max(128),
    challengeToken: z.string().min(20).max(220).optional(),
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

  const parsed = loginSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: 'Invalid credentials format' });
  }

  const { username, authProof, challengeToken } = parsed.data;
  if (challengeToken) {
    const challengeOk = await consumeLoginChallenge(challengeToken);
    if (!challengeOk) {
      return res.status(403).json({ error: 'Login challenge expired or already used' });
    }
  }
  const now = new Date().toISOString();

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

    if (!user) {
      await verifyPasswordArgon2id(authProof, DUMMY_ARGON2_HASH);
      return res.status(401).json({ error: 'Invalid username or password' });
    }

    const valid = await verifyPasswordArgon2id(authProof, user.password_hash);
    if (!valid) {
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
  if (!user) {
    await verifyPasswordArgon2id(authProof, DUMMY_ARGON2_HASH);
    return res.status(401).json({ error: 'Invalid username or password' });
  }
  const valid = await verifyPasswordArgon2id(authProof, user.password_hash);
  if (!valid) {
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
