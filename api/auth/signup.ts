import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { z } from 'zod';
import { checkRateLimit } from '../_lib/ratelimit';
import {
  createSessionTokens,
  ensureBlazeSeeded,
  getClientIpHash,
  hashPasswordArgon2id,
  setAuthCookies,
  verifySameOrigin,
} from '../_lib/security';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from '../_lib/supabase';

const signupSchema = z
  .object({
    username: z
      .string()
      .trim()
      .toLowerCase()
      .regex(/^[a-z0-9_]{3,24}$/, 'Username must be 3-24 lowercase alphanumeric or underscore characters'),
    displayName: z.string().trim().min(1).max(40),
    srpSalt: z.string().regex(/^[0-9a-f]{32}$/i, 'Invalid SRP salt'),
    srpVerifier: z.string().regex(/^[0-9a-f]{768}$/i, 'Invalid SRP verifier'),
    identityPublicKey: z.string().min(32).max(128),
    signingPublicKey: z.string().min(32).max(128),
    encryptedPrivateKeys: z.string().min(20).max(4096),
    keySalt: z.string().min(16).max(128),
  })
  .strict();

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed' });
  }
  if (!verifySameOrigin(req)) {
    return res.status(403).json({ error: 'Cross-origin signup blocked' });
  }

  await ensureBlazeSeeded();

  const ipHash = getClientIpHash(req);
  const rl = await checkRateLimit('auth', `signup:${ipHash}`);
  if (!rl.success) {
    return res.status(429).json({ error: 'Too many signup attempts. Try again shortly.' });
  }

  const parsed = signupSchema.safeParse(req.body);
  if (!parsed.success) {
    return res.status(400).json({ error: parsed.error.issues[0]?.message ?? 'Invalid input' });
  }

  const data = parsed.data;
  if (data.username === 'blaze' || data.username === 'outpostchat') {
    return res.status(403).json({ error: 'This username is reserved' });
  }

  const passwordHash = await hashPasswordArgon2id(crypto.randomBytes(32).toString('hex'));
  const srpSalt = data.srpSalt.toLowerCase();
  const srpVerifier = data.srpVerifier.toLowerCase();
  const userId = crypto.randomUUID();
  const now = new Date().toISOString();
  const { cookieValue, tokenHash, csrfToken, expiresAtIso } = createSessionTokens();

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();

    const { data: sys } = await sb
      .from('system_settings')
      .select('maintenance_mode, registration_open')
      .eq('id', 1)
      .maybeSingle();
    if (sys?.maintenance_mode) {
      return res.status(503).json({ error: 'OutPostChat is currently in maintenance mode' });
    }
    if (sys && !sys.registration_open) {
      return res.status(403).json({ error: 'New registrations are currently closed' });
    }

    const [{ data: ipBanned }, { data: userBanned }] = await Promise.all([
      sb.from('banned_identifiers').select('id').eq('kind', 'ip_hash').eq('value', ipHash).maybeSingle(),
      sb.from('banned_identifiers').select('id').eq('kind', 'username').eq('value', data.username).maybeSingle(),
    ]);
    if (ipBanned || userBanned) {
      return res.status(403).json({ error: 'Registration denied' });
    }

    const { data: existing } = await sb
      .from('users')
      .select('id')
      .eq('username', data.username)
      .maybeSingle();
    if (existing) {
      return res.status(409).json({ error: 'Username is already taken' });
    }

    const { error: insertErr } = await sb.from('users').insert({
      id: userId,
      username: data.username,
      display_name: data.displayName,
      bio: '',
      avatar_url: null,
      role: 'USER',
      password_hash: passwordHash,
      srp_salt: srpSalt,
      srp_verifier: srpVerifier,
      signed_prekey_id: null,
      signed_prekey_public: null,
      signed_prekey_signature: null,
      identity_public_key: data.identityPublicKey,
      signing_public_key: data.signingPublicKey,
      encrypted_private_keys: data.encryptedPrivateKeys,
      key_salt: data.keySalt,
      last_seen_at: now,
    });

    if (insertErr) {
      return res.status(409).json({ error: 'Could not create account (username may already exist)' });
    }

    await sb.from('sessions').insert({
      user_id: userId,
      token_hash: tokenHash,
      ip_hash: ipHash,
      user_agent_summary: String(req.headers['user-agent'] ?? '').slice(0, 120),
      expires_at: expiresAtIso,
    });
  } else {
    const db = getSandboxDb();
    if (db.system_settings.maintenance_mode) {
      return res.status(503).json({ error: 'OutPostChat is currently in maintenance mode' });
    }
    if (!db.system_settings.registration_open) {
      return res.status(403).json({ error: 'New registrations are currently closed' });
    }
    if (
      db.banned_identifiers.some(
        (b) =>
          (b.kind === 'ip_hash' && b.value === ipHash) ||
          (b.kind === 'username' && b.value === data.username)
      )
    ) {
      return res.status(403).json({ error: 'Registration denied' });
    }
    if (db.users.some((u) => u.username === data.username)) {
      return res.status(409).json({ error: 'Username is already taken' });
    }

    db.users.push({
      id: userId,
      username: data.username,
      display_name: data.displayName,
      bio: '',
      avatar_url: null,
      role: 'USER',
      password_hash: passwordHash,
      srp_salt: srpSalt,
      srp_verifier: srpVerifier,
      signed_prekey_id: null,
      signed_prekey_public: null,
      signed_prekey_signature: null,
      identity_public_key: data.identityPublicKey,
      signing_public_key: data.signingPublicKey,
      encrypted_private_keys: data.encryptedPrivateKeys,
      key_salt: data.keySalt,
      is_banned: false,
      ban_reason: null,
      storage_bytes_used: 0,
      last_seen_at: now,
      created_at: now,
      updated_at: now,
    });

    db.sessions.push({
      id: crypto.randomUUID(),
      user_id: userId,
      token_hash: tokenHash,
      ip_hash: ipHash,
      user_agent_summary: String(req.headers['user-agent'] ?? '').slice(0, 120),
      expires_at: expiresAtIso,
      revoked_at: null,
      created_at: now,
    });
  }

  setAuthCookies(res, cookieValue, csrfToken);

  return res.status(201).json({
    user: {
      id: userId,
      username: data.username,
      displayName: data.displayName,
      bio: '',
      avatarUrl: null,
      role: 'USER',
      identityPublicKey: data.identityPublicKey,
      signingPublicKey: data.signingPublicKey,
      encryptedPrivateKeys: data.encryptedPrivateKeys,
      keySalt: data.keySalt,
      lastSeenAt: now,
      createdAt: now,
    },
  });
}
