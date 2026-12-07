import crypto from 'node:crypto';
import { Redis } from '@upstash/redis';
import type { DeviceSignals } from './security.js';
import { getSandboxDb, getSupabaseAdmin, isSupabaseConfigured } from './supabase.js';

export const SIGNUP_COOLDOWN_MS = 4 * 60 * 60 * 1000; // 4 hours
export const SIGNUP_COOLDOWN_SEC = 4 * 60 * 60;

const globalDeviceState = globalThis as unknown as {
  __deviceRedis?: Redis;
};

function getCooldownRedis(): Redis | null {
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
  if (!globalDeviceState.__deviceRedis) {
    globalDeviceState.__deviceRedis = new Redis({ url, token });
  }
  return globalDeviceState.__deviceRedis;
}

export function formatRemainingCooldown(ms: number): string {
  const totalMin = Math.max(1, Math.ceil(ms / 60_000));
  const hrs = Math.floor(totalMin / 60);
  const mins = totalMin % 60;
  if (hrs > 0 && mins > 0) return `${hrs}h ${mins}m`;
  if (hrs > 0) return `${hrs}h`;
  return `${mins}m`;
}

/**
 * Checks whether this device (or IP+device combo) already created an account
 * within the last 4 hours.
 */
export async function checkSignupDeviceCooldown(signals: DeviceSignals): Promise<{
  allowed: boolean;
  retryAfterMs: number;
}> {
  if (!signals.hasClientDeviceSignals) {
    return { allowed: true, retryAfterMs: 0 };
  }

  const now = Date.now();
  const targets: Array<{ kind: 'device_id' | 'device_fp' | 'ip_device'; hash: string }> = [];
  if (signals.deviceIdHash) targets.push({ kind: 'device_id', hash: signals.deviceIdHash });
  if (signals.deviceFpHash) targets.push({ kind: 'device_fp', hash: signals.deviceFpHash });
  if (signals.ipDeviceHash) targets.push({ kind: 'ip_device', hash: signals.ipDeviceHash });

  const redis = getCooldownRedis();
  if (redis) {
    try {
      for (const t of targets) {
        const expStr = await redis.get<string | number>(`outpost:signup_cd:${t.kind}:${t.hash}`);
        if (expStr) {
          const expMs = Number(expStr);
          if (Number.isFinite(expMs) && expMs > now) {
            return { allowed: false, retryAfterMs: expMs - now };
          }
        }
      }
    } catch (err) {
      console.warn('[deviceGuard] Redis check failed, falling back to DB:', err);
    }
  }

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    const nowIso = new Date(now).toISOString();
    const checks = targets.map((t) =>
      sb
        .from('signup_cooldowns')
        .select('expires_at')
        .eq('identifier_kind', t.kind)
        .eq('identifier_hash', t.hash)
        .gt('expires_at', nowIso)
        .maybeSingle()
    );
    const results = await Promise.all(checks);
    for (const r of results) {
      if (r.data?.expires_at) {
        const expMs = new Date(r.data.expires_at).getTime();
        if (expMs > now) {
          return { allowed: false, retryAfterMs: expMs - now };
        }
      }
    }
    return { allowed: true, retryAfterMs: 0 };
  }

  const db = getSandboxDb();
  // Prune expired cooldowns
  db.signup_cooldowns = db.signup_cooldowns.filter(
    (c) => new Date(c.expires_at).getTime() > now
  );
  for (const t of targets) {
    const hit = db.signup_cooldowns.find(
      (c) => c.identifier_kind === t.kind && c.identifier_hash === t.hash
    );
    if (hit) {
      const expMs = new Date(hit.expires_at).getTime();
      if (expMs > now) {
        return { allowed: false, retryAfterMs: expMs - now };
      }
    }
  }

  return { allowed: true, retryAfterMs: 0 };
}

/**
 * Locks this device + IP+device combo from creating another account for 4 hours.
 */
export async function recordSignupDeviceCooldown(signals: DeviceSignals): Promise<void> {
  if (!signals.hasClientDeviceSignals) return;

  const now = Date.now();
  const expiresMs = now + SIGNUP_COOLDOWN_MS;
  const expiresAtIso = new Date(expiresMs).toISOString();
  const nowIso = new Date(now).toISOString();

  const targets: Array<{ kind: 'device_id' | 'device_fp' | 'ip_device'; hash: string }> = [];
  if (signals.deviceIdHash) targets.push({ kind: 'device_id', hash: signals.deviceIdHash });
  if (signals.deviceFpHash) targets.push({ kind: 'device_fp', hash: signals.deviceFpHash });
  if (signals.ipDeviceHash) targets.push({ kind: 'ip_device', hash: signals.ipDeviceHash });

  const redis = getCooldownRedis();
  if (redis) {
    try {
      await Promise.all(
        targets.map((t) =>
          redis.set(`outpost:signup_cd:${t.kind}:${t.hash}`, String(expiresMs), {
            ex: SIGNUP_COOLDOWN_SEC,
          })
        )
      );
    } catch (err) {
      console.warn('[deviceGuard] Redis set failed, continuing with DB persistence:', err);
    }
  }

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    await Promise.all(
      targets.map((t) =>
        sb.from('signup_cooldowns').upsert(
          {
            identifier_kind: t.kind,
            identifier_hash: t.hash,
            expires_at: expiresAtIso,
            created_at: nowIso,
          },
          { onConflict: 'identifier_kind,identifier_hash' }
        )
      )
    );
    return;
  }

  const db = getSandboxDb();
  for (const t of targets) {
    const existing = db.signup_cooldowns.find(
      (c) => c.identifier_kind === t.kind && c.identifier_hash === t.hash
    );
    if (existing) {
      existing.expires_at = expiresAtIso;
    } else {
      db.signup_cooldowns.push({
        id: crypto.randomUUID(),
        identifier_kind: t.kind,
        identifier_hash: t.hash,
        expires_at: expiresAtIso,
        created_at: nowIso,
      });
    }
  }
}

/**
 * Persists a user's IP hash and device hashes so admin bans can cascade to
 * both IP and device.
 */
export async function recordUserDevice(
  userId: string,
  signals: DeviceSignals
): Promise<void> {
  const nowIso = new Date().toISOString();

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    let query = sb
      .from('user_devices')
      .select('id')
      .eq('user_id', userId)
      .eq('ip_hash', signals.ipHash);
    query = signals.deviceIdHash
      ? query.eq('device_id_hash', signals.deviceIdHash)
      : query.is('device_id_hash', null);
    query = signals.deviceFpHash
      ? query.eq('device_fp_hash', signals.deviceFpHash)
      : query.is('device_fp_hash', null);
    const { data: existing } = await query.maybeSingle();

    if (existing) {
      await sb.from('user_devices').update({ last_seen_at: nowIso }).eq('id', existing.id);
    } else {
      await sb.from('user_devices').insert({
        user_id: userId,
        ip_hash: signals.ipHash,
        device_id_hash: signals.deviceIdHash,
        device_fp_hash: signals.deviceFpHash,
        last_seen_at: nowIso,
      });
    }
    return;
  }

  const db = getSandboxDb();
  const existing = db.user_devices.find(
    (d) =>
      d.user_id === userId &&
      d.ip_hash === signals.ipHash &&
      d.device_id_hash === signals.deviceIdHash &&
      d.device_fp_hash === signals.deviceFpHash
  );
  if (existing) {
    existing.last_seen_at = nowIso;
  } else {
    db.user_devices.push({
      id: crypto.randomUUID(),
      user_id: userId,
      ip_hash: signals.ipHash,
      device_id_hash: signals.deviceIdHash,
      device_fp_hash: signals.deviceFpHash,
      last_seen_at: nowIso,
      created_at: nowIso,
    });
  }
}

/**
 * When an admin bans a user, cascades the ban to every IP hash and device hash
 * associated with that user so they cannot log in or register new accounts.
 */
export async function banUserIpAndDevices(opts: {
  targetUserId: string;
  targetUsername: string;
  reason: string;
  adminId: string;
}): Promise<{ ipCount: number; deviceCount: number }> {
  const tag = `[auto-ban:@${opts.targetUsername}]`;
  const taggedReason = `${opts.reason} ${tag}`.trim();
  const nowIso = new Date().toISOString();

  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    const [{ data: devices }, { data: sessions }] = await Promise.all([
      sb
        .from('user_devices')
        .select('ip_hash, device_id_hash, device_fp_hash')
        .eq('user_id', opts.targetUserId),
      sb
        .from('sessions')
        .select('ip_hash, device_id_hash, device_fp_hash')
        .eq('user_id', opts.targetUserId),
    ]);

    const ipSet = new Set<string>();
    const didSet = new Set<string>();
    const dfpSet = new Set<string>();

    for (const row of [...(devices ?? []), ...(sessions ?? [])]) {
      if (row.ip_hash) ipSet.add(row.ip_hash);
      if (row.device_id_hash) didSet.add(row.device_id_hash);
      if (row.device_fp_hash) dfpSet.add(row.device_fp_hash);
    }

    const entries: Array<{ kind: 'ip_hash' | 'device_id' | 'device_fp' | 'username'; value: string }> = [
      { kind: 'username', value: opts.targetUsername },
      ...Array.from(ipSet).map((value) => ({ kind: 'ip_hash' as const, value })),
      ...Array.from(didSet).map((value) => ({ kind: 'device_id' as const, value })),
      ...Array.from(dfpSet).map((value) => ({ kind: 'device_fp' as const, value })),
    ];

    await Promise.all(
      entries.map((entry) =>
        sb.from('banned_identifiers').upsert(
          {
            kind: entry.kind,
            value: entry.value,
            reason: taggedReason,
            created_by: opts.adminId,
          },
          { onConflict: 'kind,value' }
        )
      )
    );

    return { ipCount: ipSet.size, deviceCount: didSet.size + dfpSet.size };
  }

  const db = getSandboxDb();
  const ipSet = new Set<string>();
  const didSet = new Set<string>();
  const dfpSet = new Set<string>();

  for (const row of db.user_devices.filter((d) => d.user_id === opts.targetUserId)) {
    if (row.ip_hash) ipSet.add(row.ip_hash);
    if (row.device_id_hash) didSet.add(row.device_id_hash);
    if (row.device_fp_hash) dfpSet.add(row.device_fp_hash);
  }
  for (const row of db.sessions.filter((s) => s.user_id === opts.targetUserId)) {
    if (row.ip_hash) ipSet.add(row.ip_hash);
    if (row.device_id_hash) didSet.add(row.device_id_hash);
    if (row.device_fp_hash) dfpSet.add(row.device_fp_hash);
  }

  const upsertBan = (kind: 'ip_hash' | 'device_id' | 'device_fp' | 'username', value: string) => {
    if (!db.banned_identifiers.some((b) => b.kind === kind && b.value === value)) {
      db.banned_identifiers.push({
        id: crypto.randomUUID(),
        kind,
        value,
        reason: taggedReason,
        created_by: opts.adminId,
        created_at: nowIso,
      });
    }
  };

  upsertBan('username', opts.targetUsername);
  for (const v of ipSet) upsertBan('ip_hash', v);
  for (const v of didSet) upsertBan('device_id', v);
  for (const v of dfpSet) upsertBan('device_fp', v);

  return { ipCount: ipSet.size, deviceCount: didSet.size + dfpSet.size };
}

/**
 * Removes auto-created IP/device bans tied to a user when an admin unbans them.
 */
export async function clearAutoBannedUserIdentifiers(targetUsername: string): Promise<void> {
  const tag = `[auto-ban:@${targetUsername}]`;
  if (isSupabaseConfigured()) {
    const sb = getSupabaseAdmin();
    await sb.from('banned_identifiers').delete().like('reason', `%${tag}%`);
    return;
  }
  const db = getSandboxDb();
  db.banned_identifiers = db.banned_identifiers.filter((b) => !b.reason.includes(tag));
}
