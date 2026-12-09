import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { computeServerSrpProofs } from '../../../src/lib/srp.js';
import { recordUserDevice } from '../../_lib/deviceGuard.js';
import { checkRateLimit } from '../../_lib/ratelimit.js';
import {
  createDeviceCookieValue,
  createSessionTokens,
  ensureBlazeSeeded,
  extractDeviceSignals,
  hmacServerValue,
  isDeviceOrIpBanned,
  openAndConsumeSrpSession,
  setAuthCookies,
  verifySameOrigin,
} from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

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

  const deviceSignals = extractDeviceSignals(req);
  const ipHash = deviceSignals.ipHash;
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

  if (await isDeviceOrIpBanned(req)) {
    return res.status(403).json({ error: 'Access denied: this IP or device has been banned.' });
  }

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

  const rawDeviceId = deviceSignals.rawDeviceId ?? crypto.randomUUID();
  const effectiveSignals = deviceSignals.deviceIdHash
    ? deviceSignals
    : {
        ...deviceSignals,
        rawDeviceId,
        deviceIdHash: hmacServerValue('did', rawDeviceId),
      };
  const deviceCookieValue = createDeviceCookieValue(rawDeviceId);

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();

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
    await Promise.all([
      sb.from('sessions').insert({
        user_id: user.id,
        token_hash: tokenHash,
        ip_hash: ipHash,
        device_id_hash: effectiveSignals.deviceIdHash,
        device_fp_hash: effectiveSignals.deviceFpHash,
        user_agent_summary: String(req.headers['user-agent'] ?? '').slice(0, 120),
        expires_at: expiresAtIso,
      }),
      sb.from('users').update({ last_seen_at: now }).eq('id', user.id),
      recordUserDevice(user.id, effectiveSignals),
    ]);

    setAuthCookies(res, cookieValue, csrfToken, deviceCookieValue);

    return res.status(200).json({
      M2: expectedProofs.M2Hex,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.display_name,
        bio: user.bio,
        avatarUrl: user.avatar_url,
        role: user.role,
        isVerified: Boolean((user as { is_verified?: boolean }).is_verified) || user.username === 'blaze' || user.role === 'SUPER_ADMIN',
        hasRecoverySetup: Boolean(
          (user as { recovery_srp_verifier?: string | null }).recovery_srp_verifier &&
            (user as { recovery_encrypted_keys?: string | null }).recovery_encrypted_keys
        ),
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
    device_id_hash: effectiveSignals.deviceIdHash,
    device_fp_hash: effectiveSignals.deviceFpHash,
    user_agent_summary: String(req.headers['user-agent'] ?? '').slice(0, 120),
    expires_at: expiresAtIso,
    revoked_at: null,
    created_at: now,
  });
  user.last_seen_at = now;
  await recordUserDevice(user.id, effectiveSignals);
  setAuthCookies(res, cookieValue, csrfToken, deviceCookieValue);

  return res.status(200).json({
    M2: expectedProofs.M2Hex,
    user: {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      bio: user.bio,
      avatarUrl: user.avatar_url,
      role: user.role,
      isVerified: Boolean(user.is_verified) || user.username === 'blaze' || user.role === 'SUPER_ADMIN',
      hasRecoverySetup: Boolean(user.recovery_srp_verifier && user.recovery_encrypted_keys),
      identityPublicKey: user.identity_public_key,
      signingPublicKey: user.signing_public_key,
      encryptedPrivateKeys: user.encrypted_private_keys,
      keySalt: user.key_salt,
      lastSeenAt: now,
      createdAt: user.created_at,
    },
  });
}
