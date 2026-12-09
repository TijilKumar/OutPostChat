import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';
import { argon2idAsync } from '@noble/hashes/argon2';
import { ed25519, x25519 } from '@noble/curves/ed25519';
import { Redis } from '@upstash/redis';
import { createSrpEnrollment } from '../../src/lib/srp.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from './supabase.js';

export const SESSION_COOKIE = 'outpost_session';
export const CSRF_COOKIE = 'outpost_csrf';
export const DEVICE_COOKIE = 'outpost_did';
const SESSION_TTL_SECONDS = 60 * 60 * 24 * 7; // 7 days
const DEVICE_COOKIE_TTL_SECONDS = 60 * 60 * 24 * 365; // 1 year

const globalSecrets = globalThis as unknown as {
  __devSessionSecret?: string;
  __devCsrfSecret?: string;
  __usedLoginChallenges?: Map<string, number>;
  __usedSrpSessions?: Map<string, number>;
  __challengeRedis?: Redis;
};

function getChallengeRedis(): Redis | null {
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  if (
    !url ||
    !token ||
    url.includes('your-redis-instance') ||
    token.includes('your-upstash-redis-rest-token')
  ) {
    return null;
  }
  if (!globalSecrets.__challengeRedis) {
    globalSecrets.__challengeRedis = new Redis({ url, token });
  }
  return globalSecrets.__challengeRedis;
}

export async function issueLoginChallenge(username?: string): Promise<{
  challengeToken: string;
  expiresAt: number;
}> {
  const challengeId = crypto.randomUUID();
  const expiresAt = Date.now() + 90_000;
  const boundUser = username ? username.trim().toLowerCase() : '*';
  const sig = hmacSha256Hex(
    getSessionSecret(),
    `login-chal:${challengeId}:${expiresAt}:${boundUser}`
  );
  const challengeToken = `${challengeId}.${expiresAt}.${sig}`;

  const redis = getChallengeRedis();
  if (redis) {
    try {
      await redis.set(`outpost:chal:${challengeId}`, boundUser, { ex: 90 });
    } catch (err) {
      console.warn('[security] Redis challenge set failed:', err);
    }
  }

  return { challengeToken, expiresAt };
}

export async function consumeLoginChallenge(
  challengeToken: string,
  username?: string
): Promise<boolean> {
  const parts = challengeToken.split('.');
  if (parts.length !== 3) return false;
  const [challengeId, expStr, sig] = parts;
  if (!/^[0-9a-f-]{36}$/i.test(challengeId)) return false;
  const expiresAt = Number(expStr);
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now() || expiresAt > Date.now() + 120_000) {
    return false;
  }

  const boundUser = username ? username.trim().toLowerCase() : '*';
  const expectedBound = hmacSha256Hex(
    getSessionSecret(),
    `login-chal:${challengeId}:${expStr}:${boundUser}`
  );
  const expectedAny = hmacSha256Hex(
    getSessionSecret(),
    `login-chal:${challengeId}:${expStr}:*`
  );
  const a = Buffer.from(sig, 'utf8');
  const b1 = Buffer.from(expectedBound, 'utf8');
  const b2 = Buffer.from(expectedAny, 'utf8');
  const sigMatches =
    (a.length === b1.length && crypto.timingSafeEqual(a, b1)) ||
    (a.length === b2.length && crypto.timingSafeEqual(a, b2));
  if (!sigMatches) {
    return false;
  }

  const redis = getChallengeRedis();
  if (redis) {
    try {
      const deleted = await redis.del(`outpost:chal:${challengeId}`);
      return deleted === 1;
    } catch (err) {
      console.warn('[security] Redis challenge del failed, using memory fallback:', err);
    }
  }

  if (!globalSecrets.__usedLoginChallenges) {
    globalSecrets.__usedLoginChallenges = new Map();
  }
  const now = Date.now();
  for (const [id, exp] of globalSecrets.__usedLoginChallenges.entries()) {
    if (exp <= now) globalSecrets.__usedLoginChallenges.delete(id);
  }
  if (globalSecrets.__usedLoginChallenges.has(challengeId)) {
    return false;
  }
  globalSecrets.__usedLoginChallenges.set(challengeId, expiresAt);
  return true;
}

export interface SrpSessionPayload {
  srpSid: string;
  username: string;
  srpSalt: string;
  srpVerifier: string;
  AHex: string;
  bHex: string;
  BHex: string;
  expiresAt: number;
}

function getSrpSealKey(): Buffer {
  return crypto
    .createHash('sha256')
    .update(`${getSessionSecret()}:outpost-srp-session-v1`)
    .digest();
}

export async function sealSrpSession(
  payload: Omit<SrpSessionPayload, 'srpSid' | 'expiresAt'>
): Promise<string> {
  const srpSid = crypto.randomUUID();
  const expiresAt = Date.now() + 60_000;
  const full: SrpSessionPayload = { ...payload, srpSid, expiresAt };

  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getSrpSealKey(), iv);
  const enc = Buffer.concat([cipher.update(JSON.stringify(full), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const token = `${iv.toString('base64url')}.${enc.toString('base64url')}.${tag.toString('base64url')}`;

  const redis = getChallengeRedis();
  if (redis) {
    try {
      await redis.set(`outpost:srp:${srpSid}`, '1', { ex: 60 });
    } catch (err) {
      console.warn('[security] Redis srp set failed:', err);
    }
  }
  return token;
}

export async function openAndConsumeSrpSession(
  token: string,
  expectedUsername: string,
  expectedAHex: string
): Promise<SrpSessionPayload | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  try {
    const iv = Buffer.from(parts[0], 'base64url');
    const enc = Buffer.from(parts[1], 'base64url');
    const tag = Buffer.from(parts[2], 'base64url');
    if (iv.length !== 12 || tag.length !== 16) return null;

    const decipher = crypto.createDecipheriv('aes-256-gcm', getSrpSealKey(), iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(plain) as SrpSessionPayload;

    if (
      !parsed ||
      typeof parsed.srpSid !== 'string' ||
      parsed.expiresAt <= Date.now() ||
      parsed.username !== expectedUsername.trim().toLowerCase() ||
      parsed.AHex !== expectedAHex.toLowerCase()
    ) {
      return null;
    }

    const redis = getChallengeRedis();
    let usedMemoryFallback = !redis;
    if (redis) {
      try {
        const deleted = await redis.del(`outpost:srp:${parsed.srpSid}`);
        if (deleted !== 1) return null;
      } catch (err) {
        console.warn('[security] Redis srp del failed, using memory fallback:', err);
        usedMemoryFallback = true;
      }
    }
    if (usedMemoryFallback) {
      if (!globalSecrets.__usedSrpSessions) {
        globalSecrets.__usedSrpSessions = new Map();
      }
      const now = Date.now();
      for (const [id, exp] of globalSecrets.__usedSrpSessions.entries()) {
        if (exp <= now) globalSecrets.__usedSrpSessions.delete(id);
      }
      if (globalSecrets.__usedSrpSessions.has(parsed.srpSid)) {
        return null;
      }
      globalSecrets.__usedSrpSessions.set(parsed.srpSid, parsed.expiresAt);
    }

    return parsed;
  } catch {
    return null;
  }
}

export function deriveDummySrpRecord(username: string): {
  srpSalt: string;
  srpVerifier: string;
} {
  const srpSalt = hmacSha256Hex(getSessionSecret(), `dummy-salt:${username}`).slice(0, 32);
  const vBytes = crypto
    .createHmac('sha256', getSessionSecret())
    .update(`dummy-v:${username}`)
    .digest('hex')
    .repeat(12)
    .slice(0, 768);
  return { srpSalt, srpVerifier: vBytes };
}

function getSessionSecret(): string {
  if (process.env.SESSION_HMAC_SECRET) return process.env.SESSION_HMAC_SECRET;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Server misconfigured: SESSION_HMAC_SECRET must be set in Environment Variables');
  }
  if (!globalSecrets.__devSessionSecret) {
    globalSecrets.__devSessionSecret = crypto.randomBytes(32).toString('hex');
  }
  return globalSecrets.__devSessionSecret;
}

export function sha256Hex(input: string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

export function hmacSha256Hex(secret: string, input: string): string {
  return crypto.createHmac('sha256', secret).update(input).digest('hex');
}

export function getClientIp(req: VercelRequest): string {
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.length > 0) {
    return xff.split(',')[0].trim();
  }
  if (Array.isArray(xff) && xff.length > 0) {
    return xff[0].trim();
  }
  return req.socket?.remoteAddress ?? '127.0.0.1';
}

export function getClientIpHash(req: VercelRequest): string {
  return hmacSha256Hex(getSessionSecret(), `ip:${getClientIp(req)}`);
}

export function hmacServerValue(namespace: string, value: string): string {
  return hmacSha256Hex(getSessionSecret(), `${namespace}:${value}`);
}

export function createDeviceCookieValue(rawDeviceId: string): string {
  const sig = hmacSha256Hex(getSessionSecret(), `did-cookie:${rawDeviceId}`);
  return `${rawDeviceId}.${sig}`;
}

function parseDeviceCookie(cookieValue: string | undefined): string | null {
  if (!cookieValue) return null;
  const dot = cookieValue.indexOf('.');
  if (dot <= 0) return null;
  const raw = cookieValue.slice(0, dot);
  if (!/^[a-z0-9-]{16,64}$/i.test(raw)) return null;
  const sig = cookieValue.slice(dot + 1);
  const expected = hmacSha256Hex(getSessionSecret(), `did-cookie:${raw}`);
  const bufA = Buffer.from(sig, 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return null;
  }
  return raw;
}

export interface DeviceSignals {
  ipHash: string;
  rawDeviceId: string | null;
  deviceIdHash: string | null;
  deviceFpHash: string | null;
  ipDeviceHash: string | null;
  hasClientDeviceSignals: boolean;
}

export function extractDeviceSignals(req: VercelRequest): DeviceSignals {
  const ipHash = getClientIpHash(req);
  const cookieDid = parseDeviceCookie(req.cookies?.[DEVICE_COOKIE]);
  const headerDidRaw = req.headers['x-outpost-device-id'];
  const headerDid =
    typeof headerDidRaw === 'string' && /^[a-z0-9-]{16,64}$/i.test(headerDidRaw.trim())
      ? headerDidRaw.trim()
      : null;

  // Prefer verified signed HttpOnly cookie, fall back to client header
  const rawDeviceId = cookieDid ?? headerDid;

  const headerFpRaw = req.headers['x-outpost-device-fp'];
  const rawFp =
    typeof headerFpRaw === 'string' && /^[a-f0-9]{64}$/i.test(headerFpRaw.trim())
      ? headerFpRaw.trim().toLowerCase()
      : null;

  const deviceIdHash = rawDeviceId ? hmacSha256Hex(getSessionSecret(), `did:${rawDeviceId}`) : null;
  const deviceFpHash = rawFp ? hmacSha256Hex(getSessionSecret(), `dfp:${rawFp}`) : null;

  const devComposite = deviceFpHash ?? deviceIdHash;
  const ipDeviceHash = devComposite
    ? hmacSha256Hex(getSessionSecret(), `ipdev:${ipHash}:${devComposite}`)
    : null;

  return {
    ipHash,
    rawDeviceId,
    deviceIdHash,
    deviceFpHash,
    ipDeviceHash,
    hasClientDeviceSignals: Boolean(deviceIdHash || deviceFpHash),
  };
}

export async function isDeviceOrIpBanned(
  req: VercelRequest,
  username?: string
): Promise<boolean> {
  const sig = extractDeviceSignals(req);

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    const values: string[] = [sig.ipHash];
    if (sig.deviceIdHash) values.push(sig.deviceIdHash);
    if (sig.deviceFpHash) values.push(sig.deviceFpHash);
    const normUser = username ? username.trim().toLowerCase() : null;
    if (normUser) values.push(normUser);

    const { data: matches } = await sb
      .from('banned_identifiers')
      .select('kind, value')
      .in('value', values);

    if (!matches || matches.length === 0) return false;
    return matches.some(
      (b) =>
        (b.kind === 'ip_hash' && b.value === sig.ipHash) ||
        (sig.deviceIdHash !== null && b.kind === 'device_id' && b.value === sig.deviceIdHash) ||
        (sig.deviceFpHash !== null && b.kind === 'device_fp' && b.value === sig.deviceFpHash) ||
        (normUser !== null && b.kind === 'username' && b.value === normUser)
    );
  }

  const db = getSandboxDb();
  const normUser = username ? username.trim().toLowerCase() : null;
  return db.banned_identifiers.some(
    (b) =>
      (b.kind === 'ip_hash' && b.value === sig.ipHash) ||
      (sig.deviceIdHash !== null && b.kind === 'device_id' && b.value === sig.deviceIdHash) ||
      (sig.deviceFpHash !== null && b.kind === 'device_fp' && b.value === sig.deviceFpHash) ||
      (normUser !== null && b.kind === 'username' && b.value === normUser)
  );
}

export async function hashPasswordArgon2id(authProof: string): Promise<string> {
  const salt = crypto.randomBytes(16);
  const hash = await argon2idAsync(Buffer.from(authProof, 'utf8'), salt, {
    m: 16384,
    t: 3,
    p: 1,
    dkLen: 32,
  });
  return `$argon2id$v=19$m=16384,t=3,p=1$${salt.toString('base64')}$${Buffer.from(hash).toString('base64')}`;
}

export async function verifyPasswordArgon2id(
  authProof: string,
  encodedHash: string
): Promise<boolean> {
  const parts = encodedHash.split('$');
  if (parts.length !== 6 || parts[1] !== 'argon2id') return false;
  const paramsPart = parts[3];
  const salt = Buffer.from(parts[4], 'base64');
  const expected = Buffer.from(parts[5], 'base64');

  const mMatch = /m=(\d+)/.exec(paramsPart);
  const tMatch = /t=(\d+)/.exec(paramsPart);
  const pMatch = /p=(\d+)/.exec(paramsPart);
  const m = mMatch ? Number(mMatch[1]) : 16384;
  const t = tMatch ? Number(tMatch[1]) : 3;
  const p = pMatch ? Number(pMatch[1]) : 1;

  const actual = Buffer.from(
    await argon2idAsync(Buffer.from(authProof, 'utf8'), salt, {
      m,
      t,
      p,
      dkLen: expected.length,
    })
  );
  if (actual.length !== expected.length) return false;
  return crypto.timingSafeEqual(actual, expected);
}

export function createSessionTokens(): {
  rawToken: string;
  cookieValue: string;
  tokenHash: string;
  csrfToken: string;
  expiresAtIso: string;
} {
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const sig = hmacSha256Hex(getSessionSecret(), rawToken);
  const cookieValue = `${rawToken}.${sig}`;
  const tokenHash = sha256Hex(rawToken);
  const csrfToken = crypto.randomBytes(24).toString('base64url');
  const expiresAtIso = new Date(Date.now() + SESSION_TTL_SECONDS * 1000).toISOString();
  return { rawToken, cookieValue, tokenHash, csrfToken, expiresAtIso };
}

function parseSessionCookie(cookieValue: string | undefined): string | null {
  if (!cookieValue) return null;
  const dot = cookieValue.indexOf('.');
  if (dot <= 0) return null;
  const rawToken = cookieValue.slice(0, dot);
  const sig = cookieValue.slice(dot + 1);
  const expected = hmacSha256Hex(getSessionSecret(), rawToken);
  const bufA = Buffer.from(sig, 'utf8');
  const bufB = Buffer.from(expected, 'utf8');
  if (bufA.length !== bufB.length || !crypto.timingSafeEqual(bufA, bufB)) {
    return null;
  }
  return rawToken;
}

export function setAuthCookies(
  res: VercelResponse,
  cookieValue: string,
  csrfToken: string,
  deviceCookieValue?: string
): void {
  const isProd = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';
  const secureFlag = isProd ? '; Secure' : '';
  const cookies = [
    `${SESSION_COOKIE}=${encodeURIComponent(cookieValue)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${SESSION_TTL_SECONDS}${secureFlag}`,
    `${CSRF_COOKIE}=${encodeURIComponent(csrfToken)}; Path=/; SameSite=Strict; Max-Age=${SESSION_TTL_SECONDS}${secureFlag}`,
  ];
  if (deviceCookieValue) {
    cookies.push(
      `${DEVICE_COOKIE}=${encodeURIComponent(deviceCookieValue)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DEVICE_COOKIE_TTL_SECONDS}${secureFlag}`
    );
  }
  res.setHeader('Set-Cookie', cookies);
}

export function clearAuthCookies(res: VercelResponse): void {
  const isProd = process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';
  const secureFlag = isProd ? '; Secure' : '';
  res.setHeader('Set-Cookie', [
    `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureFlag}`,
    `${CSRF_COOKIE}=; Path=/; SameSite=Strict; Max-Age=0${secureFlag}`,
  ]);
}

export const APP_CLIENT_HEADER_VALUE = 'OutPostChat-Web/1';

export function verifySameOrigin(req: VercelRequest): boolean {
  const host = req.headers.host;
  const origin = req.headers.origin;
  if (origin && host) {
    try {
      const originUrl = new URL(origin);
      if (originUrl.host !== host) return false;
    } catch {
      return false;
    }
  }
  const referer = req.headers.referer;
  if (!origin && referer && host) {
    try {
      const refUrl = new URL(referer);
      if (refUrl.host !== host) return false;
    } catch {
      return false;
    }
  }
  return true;
}

export function verifyDoubleSubmitCsrf(req: VercelRequest): boolean {
  const cookieCsrf = req.cookies?.[CSRF_COOKIE];
  const headerCsrf = req.headers['x-outpost-csrf'];
  if (!cookieCsrf || typeof headerCsrf !== 'string' || !headerCsrf) {
    return false;
  }
  const a = Buffer.from(cookieCsrf, 'utf8');
  const b = Buffer.from(headerCsrf, 'utf8');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

/**
 * Blocks direct browser address-bar navigation, iframe/object embeds, cross-site
 * triggers, and headerless scraping/curl against all /api/* routes.
 */
export function verifyApiRequestGate(
  req: VercelRequest,
  opts?: { allowImageDest?: boolean }
): boolean {
  const fetchMode = String(req.headers['sec-fetch-mode'] ?? '').toLowerCase();
  if (fetchMode) {
    if (opts?.allowImageDest) {
      if (fetchMode !== 'no-cors' && fetchMode !== 'cors' && fetchMode !== 'same-origin') {
        return false;
      }
    } else if (fetchMode !== 'cors' && fetchMode !== 'same-origin') {
      return false;
    }
  }

  const fetchDest = String(req.headers['sec-fetch-dest'] ?? '').toLowerCase();
  if (fetchDest) {
    if (opts?.allowImageDest) {
      if (fetchDest !== 'image' && fetchDest !== 'empty') {
        return false;
      }
    } else if (fetchDest !== 'empty') {
      return false;
    }
  }

  const fetchSite = String(req.headers['sec-fetch-site'] ?? '').toLowerCase();
  if (fetchSite && fetchSite !== 'same-origin') {
    return false;
  }

  const accept = String(req.headers.accept ?? '').toLowerCase();
  if (accept.includes('text/html') || accept.includes('application/xhtml+xml')) {
    return false;
  }

  if (!verifySameOrigin(req)) {
    return false;
  }

  const clientHdr = String(req.headers['x-outpost-client'] ?? '');
  if (opts?.allowImageDest) {
    // <img> loads cannot set custom headers, so require either app header OR same-origin image fetch
    const hasImageSignal =
      fetchDest === 'image' && (fetchSite === 'same-origin' || Boolean(req.headers.referer));
    if (clientHdr !== APP_CLIENT_HEADER_VALUE && !hasImageSignal) {
      return false;
    }
    return true;
  }

  return clientHdr === APP_CLIENT_HEADER_VALUE;
}

export function verifyCsrfAndOrigin(req: VercelRequest): boolean {
  if (!verifyApiRequestGate(req)) {
    return false;
  }

  const method = (req.method ?? 'GET').toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return true;
  }

  return verifyDoubleSubmitCsrf(req);
}

// Precomputed valid-format Argon2id hash for constant-time unknown-username login defense
export const DUMMY_ARGON2_HASH =
  '$argon2id$v=19$m=16384,t=3,p=1$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=';

export interface AuthenticatedContext {
  sessionId: string;
  user: {
    id: string;
    username: string;
    displayName: string;
    bio: string;
    avatarUrl: string | null;
    role: 'USER' | 'SUPER_ADMIN';
    identityPublicKey: string;
    signingPublicKey: string;
    encryptedPrivateKeys: string;
    keySalt: string;
    isBanned: boolean;
    isVerified?: boolean;
    storageBytesUsed: number;
    lastSeenAt: string;
    createdAt: string;
  };
}

export async function authenticateRequest(
  req: VercelRequest,
  opts?: { allowImageDest?: boolean }
): Promise<AuthenticatedContext | null> {
  if (!verifyApiRequestGate(req, opts)) return null;
  if (!opts?.allowImageDest && !verifyDoubleSubmitCsrf(req)) return null;

  const rawToken = parseSessionCookie(req.cookies?.[SESSION_COOKIE]);
  if (!rawToken) return null;
  const tokenHash = sha256Hex(rawToken);
  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();

    const [banned, sessionRes, sysRes] = await Promise.all([
      isDeviceOrIpBanned(req),
      sb
        .from('sessions')
        .select('id, user_id, expires_at, revoked_at')
        .eq('token_hash', tokenHash)
        .maybeSingle(),
      sb
        .from('system_settings')
        .select('maintenance_mode')
        .eq('id', 1)
        .maybeSingle(),
    ]);

    if (banned) return null;
    const session = sessionRes.data;
    if (!session || session.revoked_at || new Date(session.expires_at).getTime() <= Date.now()) {
      return null;
    }

    const primaryUserRes = await sb
      .from('users')
      .select(
        'id, username, display_name, bio, avatar_url, role, identity_public_key, signing_public_key, encrypted_private_keys, key_salt, is_banned, is_verified, storage_bytes_used, last_seen_at, created_at'
      )
      .eq('id', session.user_id)
      .maybeSingle();

    let user = primaryUserRes.data as (typeof primaryUserRes.data & { is_verified?: boolean }) | null;
    if (primaryUserRes.error) {
      const fallbackUserRes = await sb
        .from('users')
        .select(
          'id, username, display_name, bio, avatar_url, role, identity_public_key, signing_public_key, encrypted_private_keys, key_salt, is_banned, storage_bytes_used, last_seen_at, created_at'
        )
        .eq('id', session.user_id)
        .maybeSingle();
      user = fallbackUserRes.data ? { ...fallbackUserRes.data, is_verified: false } : null;
    }

    if (!user || user.is_banned) return null;

    const sys = sysRes.data;
    if (sys?.maintenance_mode && !(user.username === 'blaze' && user.role === 'SUPER_ADMIN')) {
      return null;
    }

    // Touch last_seen_at best-effort
    void sb.from('users').update({ last_seen_at: new Date().toISOString() }).eq('id', user.id);

    return {
      sessionId: session.id,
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
        isBanned: user.is_banned,
        isVerified: Boolean(user.is_verified) || user.username === 'blaze' || user.role === 'SUPER_ADMIN',
        storageBytesUsed: Number(user.storage_bytes_used ?? 0),
        lastSeenAt: user.last_seen_at,
        createdAt: user.created_at,
      },
    };
  }

  // Local Sandbox fallback
  const db = getSandboxDb();
  const session = db.sessions.find((s) => s.token_hash === tokenHash);
  if (!session || session.revoked_at || new Date(session.expires_at).getTime() <= Date.now()) {
    return null;
  }
  const user = db.users.find((u) => u.id === session.user_id);
  if (!user || user.is_banned) return null;
  if (
    db.system_settings.maintenance_mode &&
    !(user.username === 'blaze' && user.role === 'SUPER_ADMIN')
  ) {
    return null;
  }
  user.last_seen_at = new Date().toISOString();

  return {
    sessionId: session.id,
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
      isBanned: user.is_banned,
      isVerified: Boolean(user.is_verified) || user.username === 'blaze' || user.role === 'SUPER_ADMIN',
      storageBytesUsed: user.storage_bytes_used,
      lastSeenAt: user.last_seen_at,
      createdAt: user.created_at,
    },
  };
}

/**
 * Hardened admin guard: strictly enforces username === 'blaze' AND role === 'SUPER_ADMIN'.
 * Returns 404 Not Found (never 403) to hide endpoint existence from all other users.
 */
export async function requireBlazeAdmin(
  req: VercelRequest,
  res: VercelResponse
): Promise<AuthenticatedContext | null> {
  const auth = await authenticateRequest(req);
  if (!auth || auth.user.username !== 'blaze' || auth.user.role !== 'SUPER_ADMIN') {
    res.status(404).json({ error: 'Not found' });
    return null;
  }
  return auth;
}

/**
 * RFC 6238 TOTP verification for optional 2FA on sensitive `blaze` admin actions.
 */
export function verifyBase32Totp(secretBase32: string, code: string): boolean {
  const cleaned = code.replace(/\s+/g, '');
  if (!/^\d{6}$/.test(cleaned)) return false;

  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
  let bits = '';
  for (const ch of secretBase32.toUpperCase().replace(/=+$/, '')) {
    const val = alphabet.indexOf(ch);
    if (val === -1) continue;
    bits += val.toString(2).padStart(5, '0');
  }
  const keyBytes = new Uint8Array(Math.floor(bits.length / 8));
  for (let i = 0; i < keyBytes.length; i++) {
    keyBytes[i] = parseInt(bits.slice(i * 8, i * 8 + 8), 2);
  }

  const counter = Math.floor(Date.now() / 1000 / 30);
  for (const offset of [-1, 0, 1]) {
    const step = counter + offset;
    const msg = Buffer.alloc(8);
    msg.writeBigUInt64BE(BigInt(step));
    const hmac = crypto.createHmac('sha1', keyBytes).update(msg).digest();
    const dynOffset = hmac[hmac.length - 1] & 0x0f;
    const bin =
      ((hmac[dynOffset] & 0x7f) << 24) |
      ((hmac[dynOffset + 1] & 0xff) << 16) |
      ((hmac[dynOffset + 2] & 0xff) << 8) |
      (hmac[dynOffset + 3] & 0xff);
    const otp = (bin % 1_000_000).toString().padStart(6, '0');
    if (crypto.timingSafeEqual(Buffer.from(otp), Buffer.from(cleaned))) {
      return true;
    }
  }
  return false;
}

/**
 * Server-side bootstrap of `blaze` account using environment variables ONLY.
 * Zero hardcoded passwords; if ADMIN_BOOTSTRAP_PASSWORD is unset, bootstrap is skipped.
 */
let blazeBootstrapped = false;
export async function ensureBlazeSeeded(): Promise<void> {
  if (blazeBootstrapped) {
    if (isSupabaseConfigured()) return;
    if (getSandboxDb().users.some((u) => u.username === 'blaze')) return;
    blazeBootstrapped = false;
  }
  const adminUsername = (process.env.ADMIN_USERNAME ?? 'blaze').trim().toLowerCase();
  const bootstrapPassword = process.env.ADMIN_BOOTSTRAP_PASSWORD;
  if (adminUsername !== 'blaze' || !bootstrapPassword || bootstrapPassword.length < 10) {
    return;
  }

  // Check if blaze already exists (and backfill SRP verifier if upgraded from pre-PAKE schema)
  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    const { data: existing } = await sb
      .from('users')
      .select('id, srp_salt, srp_verifier')
      .eq('username', 'blaze')
      .maybeSingle();
    if (existing) {
      if (!existing.srp_salt || !existing.srp_verifier) {
        const srp = await createSrpEnrollment('blaze', bootstrapPassword);
        await sb
          .from('users')
          .update({ srp_salt: srp.srpSalt, srp_verifier: srp.srpVerifier })
          .eq('id', existing.id);
      }
      blazeBootstrapped = true;
      return;
    }
  } else {
    const db = getSandboxDb();
    const existing = db.users.find((u) => u.username === 'blaze');
    if (existing) {
      if (!existing.srp_salt || !existing.srp_verifier) {
        const srp = await createSrpEnrollment('blaze', bootstrapPassword);
        existing.srp_salt = srp.srpSalt;
        existing.srp_verifier = srp.srpVerifier;
      }
      blazeBootstrapped = true;
      return;
    }
  }

  // Derive SRP-6a PAKE verifier + Argon2id-wrapped X25519/Ed25519 key bundle (no static password proof)
  const srp = await createSrpEnrollment('blaze', bootstrapPassword);
  const passwordHash = await hashPasswordArgon2id(crypto.randomBytes(32).toString('hex'));

  const idPriv = x25519.utils.randomPrivateKey();
  const idPub = x25519.getPublicKey(idPriv);
  const sigPriv = ed25519.utils.randomPrivateKey();
  const sigPub = ed25519.getPublicKey(sigPriv);

  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const params = { m: 16384, t: 3, p: 1, dkLen: 32 };
  const kek = await argon2idAsync(Buffer.from(bootstrapPassword, 'utf8'), salt, params);

  const cipher = crypto.createCipheriv('aes-256-gcm', kek, iv);
  const payload = JSON.stringify({
    identityPrivateKey: Buffer.from(idPriv).toString('base64'),
    signingPrivateKey: Buffer.from(sigPriv).toString('base64'),
  });
  const encrypted = Buffer.concat([cipher.update(payload, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  const ctWithTag = Buffer.concat([encrypted, authTag]).toString('base64');

  const encryptedPrivateKeys = JSON.stringify({
    v: 1,
    alg: 'argon2id-aes256gcm',
    iv: iv.toString('base64'),
    ct: ctWithTag,
    params,
  });

  const userRow = {
    id: crypto.randomUUID(),
    username: 'blaze',
    display_name: 'Blaze (Admin)',
    bio: 'OutPostChat Operator',
    avatar_url: null,
    role: 'SUPER_ADMIN' as const,
    password_hash: passwordHash,
    srp_salt: srp.srpSalt,
    srp_verifier: srp.srpVerifier,
    signed_prekey_id: null,
    signed_prekey_public: null,
    signed_prekey_signature: null,
    identity_public_key: Buffer.from(idPub).toString('base64'),
    signing_public_key: Buffer.from(sigPub).toString('base64'),
    encrypted_private_keys: encryptedPrivateKeys,
    key_salt: salt.toString('base64'),
    is_banned: false,
    ban_reason: null,
    storage_bytes_used: 0,
    last_seen_at: new Date().toISOString(),
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    await sb.from('users').insert(userRow);
  } else {
    getSandboxDb().users.push(userRow);
  }
  blazeBootstrapped = true;
}
