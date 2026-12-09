import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { computeServerSrpProofs, createServerSrpChallenge } from '../../../src/lib/srp.js';
import { recordUserDevice } from '../../_lib/deviceGuard.js';
import { checkRateLimit } from '../../_lib/ratelimit.js';
import {
  authenticateRequest,
  consumeLoginChallenge,
  createDeviceCookieValue,
  createSessionTokens,
  extractDeviceSignals,
  isDeviceOrIpBanned,
  openAndConsumeSrpSession,
  sealSrpSession,
  setAuthCookies,
  verifyCsrfAndOrigin,
  verifySameOrigin,
} from '../../_lib/security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../../_lib/supabase.js';

const recoverySchema = z.discriminatedUnion('action', [
  z
    .object({
      action: z.literal('setup'),
      recoverySrpSalt: z.string().regex(/^[0-9a-f]{32}$/i),
      recoverySrpVerifier: z.string().regex(/^[0-9a-f]{768}$/i),
      recoveryEncryptedKeys: z.string().min(20).max(4096),
      recoveryKeySalt: z.string().min(16).max(128),
    })
    .strict(),
  z
    .object({
      action: z.literal('init'),
      username: z.string().trim().toLowerCase().regex(/^[a-z0-9_]{3,24}$/),
      A: z.string().regex(/^[0-9a-f]{768}$/i),
      challengeToken: z.string().min(40).max(256),
    })
    .strict(),
  z
    .object({
      action: z.literal('complete'),
      username: z.string().trim().toLowerCase().regex(/^[a-z0-9_]{3,24}$/),
      A: z.string().regex(/^[0-9a-f]{768}$/i),
      M1: z.string().regex(/^[0-9a-f]{64}$/i),
      srpSessionToken: z.string().min(40).max(8192),
      newSrpSalt: z.string().regex(/^[0-9a-f]{32}$/i),
      newSrpVerifier: z.string().regex(/^[0-9a-f]{768}$/i),
      newEncryptedPrivateKeys: z.string().min(20).max(4096),
      newKeySalt: z.string().min(16).max(128),
    })
    .strict(),
]);

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!verifySameOrigin(req)) {
    return res.status(403).json({ error: 'Cross-origin request blocked' });
  }

  const parsed = recoverySchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid recovery request' });
  }

  const body = parsed.data;

  // 1. Authenticated user registering/refreshing Zero-Knowledge recovery wrapper
  if (body.action === 'setup') {
    if (!verifyCsrfAndOrigin(req)) {
      return res.status(403).json({ error: 'Invalid CSRF token or origin' });
    }
    const auth = await authenticateRequest(req);
    if (!auth) {
      return res.status(401).json({ error: 'Unauthorized' });
    }
    const rl = await checkRateLimit('auth', `rec-setup:${auth.user.id}`);
    if (!rl.success) {
      return res.status(429).json({ error: 'Recovery update rate limit exceeded' });
    }

    const rSalt = body.recoverySrpSalt.toLowerCase();
    const rVerifier = body.recoverySrpVerifier.toLowerCase();

    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      const { error } = await sb
        .from('users')
        .update({
          recovery_srp_salt: rSalt,
          recovery_srp_verifier: rVerifier,
          recovery_encrypted_keys: body.recoveryEncryptedKeys,
          recovery_key_salt: body.recoveryKeySalt,
        })
        .eq('id', auth.user.id);
      if (error) {
        return res.status(503).json({
          error: 'Recovery columns require Supabase SQL migration (Section 18) first.',
        });
      }
      return res.status(200).json({ ok: true, hasRecoverySetup: true });
    }

    const db = getSandboxDb();
    const u = db.users.find((x) => x.id === auth.user.id);
    if (!u) return res.status(404).json({ error: 'User not found' });
    u.recovery_srp_salt = rSalt;
    u.recovery_srp_verifier = rVerifier;
    u.recovery_encrypted_keys = body.recoveryEncryptedKeys;
    u.recovery_key_salt = body.recoveryKeySalt;
    return res.status(200).json({ ok: true, hasRecoverySetup: true });
  }

  // 2. Unauthenticated recovery init (requires single-use challenge + recovery SRP verifier)
  const deviceSignals = extractDeviceSignals(req);
  const ipHash = deviceSignals.ipHash;

  if (body.action === 'init') {
    const rl = await checkRateLimit('auth', `rec-init:${ipHash}:${body.username}`);
    if (!rl.success) {
      return res.status(429).json({ error: 'Too many recovery attempts. Try again later.' });
    }
    if (await isDeviceOrIpBanned(req, body.username)) {
      return res.status(403).json({ error: 'Access denied: banned device or IP' });
    }
    const challengeOk = await consumeLoginChallenge(body.challengeToken, body.username);
    if (!challengeOk) {
      return res.status(403).json({ error: 'Invalid or expired challenge token' });
    }

    const AHex = body.A.toLowerCase();
    let rSalt: string | null = null;
    let rVerifier: string | null = null;
    let rEncKeys: string | null = null;
    let rKeySalt: string | null = null;

    if (isSupabaseConfigured()) {
      const sb = getSupabaseAdmin();
      const { data: user } = await sb
        .from('users')
        .select('*')
        .eq('username', body.username)
        .maybeSingle();
      if (user && !user.is_banned) {
        rSalt = (user as { recovery_srp_salt?: string | null }).recovery_srp_salt ?? null;
        rVerifier = (user as { recovery_srp_verifier?: string | null }).recovery_srp_verifier ?? null;
        rEncKeys = (user as { recovery_encrypted_keys?: string | null }).recovery_encrypted_keys ?? null;
        rKeySalt = (user as { recovery_key_salt?: string | null }).recovery_key_salt ?? null;
      }
    } else {
      const db = getSandboxDb();
      const user = db.users.find((u) => u.username === body.username && !u.is_banned);
      if (user) {
        rSalt = user.recovery_srp_salt ?? null;
        rVerifier = user.recovery_srp_verifier ?? null;
        rEncKeys = user.recovery_encrypted_keys ?? null;
        rKeySalt = user.recovery_key_salt ?? null;
      }
    }

    if (!rSalt || !rVerifier || !rEncKeys || !rKeySalt) {
      return res.status(404).json({
        error: 'No recovery kit configured for this account or invalid username',
      });
    }

    const step = await createServerSrpChallenge(rVerifier);
    const srpSessionToken = await sealSrpSession({
      username: body.username,
      srpSalt: rSalt,
      srpVerifier: rVerifier,
      AHex,
      bHex: step.bHex,
      BHex: step.BHex,
    });

    return res.status(200).json({
      srpSalt: rSalt,
      B: step.BHex,
      srpSessionToken,
      recoveryEncryptedKeys: rEncKeys,
      recoveryKeySalt: rKeySalt,
    });
  }

  // 3. Complete recovery: verify recovery SRP M1, install new password credentials & mint session
  const rl = await checkRateLimit('auth', `rec-complete:${ipHash}:${body.username}`);
  if (!rl.success) {
    return res.status(429).json({ error: 'Too many recovery attempts. Try again later.' });
  }
  if (await isDeviceOrIpBanned(req, body.username)) {
    return res.status(403).json({ error: 'Access denied: banned device or IP' });
  }

  const AHex = body.A.toLowerCase();
  const M1Hex = body.M1.toLowerCase();
  const srpSession = await openAndConsumeSrpSession(body.srpSessionToken, body.username, AHex);
  if (!srpSession) {
    return res.status(403).json({ error: 'Recovery session expired or already used' });
  }

  let expectedProofs: { M1Hex: string; M2Hex: string };
  try {
    expectedProofs = await computeServerSrpProofs({
      username: body.username,
      srpSaltHex: srpSession.srpSalt,
      srpVerifierHex: srpSession.srpVerifier,
      AHex: srpSession.AHex,
      bHex: srpSession.bHex,
      BHex: srpSession.BHex,
    });
  } catch {
    return res.status(401).json({ error: 'Invalid recovery phrase' });
  }

  const proofMatch =
    M1Hex.length === expectedProofs.M1Hex.length &&
    crypto.timingSafeEqual(Buffer.from(M1Hex, 'hex'), Buffer.from(expectedProofs.M1Hex, 'hex'));
  if (!proofMatch) {
    return res.status(401).json({ error: 'Incorrect recovery phrase' });
  }

  const now = new Date().toISOString();
  const rawDeviceId = deviceSignals.rawDeviceId ?? crypto.randomUUID();
  const effectiveSignals = deviceSignals.deviceIdHash
    ? deviceSignals
    : {
        ...deviceSignals,
        rawDeviceId,
        deviceIdHash: '',
      };
  const deviceCookieValue = createDeviceCookieValue(rawDeviceId);
  const { cookieValue, tokenHash, csrfToken, expiresAtIso } = createSessionTokens();

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    const { data: user } = await sb
      .from('users')
      .select('*')
      .eq('username', body.username)
      .maybeSingle();
    if (!user || user.is_banned) {
      return res.status(403).json({ error: 'Account unavailable' });
    }

    await Promise.all([
      sb
        .from('users')
        .update({
          srp_salt: body.newSrpSalt.toLowerCase(),
          srp_verifier: body.newSrpVerifier.toLowerCase(),
          encrypted_private_keys: body.newEncryptedPrivateKeys,
          key_salt: body.newKeySalt,
          last_seen_at: now,
        })
        .eq('id', user.id),
      sb
        .from('sessions')
        .update({ revoked_at: now })
        .eq('user_id', user.id)
        .is('revoked_at', null),
    ]);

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
      recordUserDevice(user.id, effectiveSignals),
    ]);

    setAuthCookies(res, cookieValue, csrfToken, deviceCookieValue);

    return res.status(200).json({
      ok: true,
      M2: expectedProofs.M2Hex,
      user: {
        id: user.id,
        username: user.username,
        displayName: user.display_name,
        bio: user.bio,
        avatarUrl: user.avatar_url,
        role: user.role,
        isVerified:
          Boolean((user as { is_verified?: boolean }).is_verified) ||
          user.username === 'blaze' ||
          user.role === 'SUPER_ADMIN',
        hasRecoverySetup: true,
        identityPublicKey: user.identity_public_key,
        signingPublicKey: user.signing_public_key,
        encryptedPrivateKeys: body.newEncryptedPrivateKeys,
        keySalt: body.newKeySalt,
        lastSeenAt: now,
        createdAt: user.created_at,
      },
    });
  }

  // Sandbox
  const db = getSandboxDb();
  const user = db.users.find((u) => u.username === body.username && !u.is_banned);
  if (!user) return res.status(403).json({ error: 'Account unavailable' });

  user.srp_salt = body.newSrpSalt.toLowerCase();
  user.srp_verifier = body.newSrpVerifier.toLowerCase();
  user.encrypted_private_keys = body.newEncryptedPrivateKeys;
  user.key_salt = body.newKeySalt;
  user.last_seen_at = now;
  db.sessions.forEach((s) => {
    if (s.user_id === user.id && !s.revoked_at) s.revoked_at = now;
  });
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
  await recordUserDevice(user.id, effectiveSignals);
  setAuthCookies(res, cookieValue, csrfToken, deviceCookieValue);

  return res.status(200).json({
    ok: true,
    M2: expectedProofs.M2Hex,
    user: {
      id: user.id,
      username: user.username,
      displayName: user.display_name,
      bio: user.bio,
      avatarUrl: user.avatar_url,
      role: user.role,
      isVerified: Boolean(user.is_verified) || user.username === 'blaze' || user.role === 'SUPER_ADMIN',
      hasRecoverySetup: true,
      identityPublicKey: user.identity_public_key,
      signingPublicKey: user.signing_public_key,
      encryptedPrivateKeys: body.newEncryptedPrivateKeys,
      keySalt: body.newKeySalt,
      lastSeenAt: now,
      createdAt: user.created_at,
    },
  });
}
