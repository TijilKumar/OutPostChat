import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';

type LimiterBucket =
  | 'auth'
  | 'message'
  | 'upload'
  | 'search'
  | 'admin'
  | 'prekey_get'
  | 'prekey_pair';

const LIMITS: Record<LimiterBucket, { max: number; windowSec: number }> = {
  auth: { max: 15, windowSec: 60 },
  message: { max: 80, windowSec: 60 },
  upload: { max: 25, windowSec: 60 },
  search: { max: 40, windowSec: 60 },
  admin: { max: 30, windowSec: 60 },
  prekey_get: { max: 25, windowSec: 60 },
  prekey_pair: { max: 6, windowSec: 60 },
};

const globalRateState = globalThis as unknown as {
  __upstashRedis?: Redis;
  __upstashLimiters?: Partial<Record<LimiterBucket, Ratelimit>>;
  __memoryWindows?: Map<string, number[]>;
  __rateMetrics?: { blockedCount: number; recentBlocked: Array<{ bucket: string; ts: number }> };
};

function getRateMetrics() {
  if (!globalRateState.__rateMetrics) {
    globalRateState.__rateMetrics = { blockedCount: 0, recentBlocked: [] };
  }
  return globalRateState.__rateMetrics;
}

function getUpstashLimiter(bucket: LimiterBucket): Ratelimit | null {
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
  if (!globalRateState.__upstashRedis) {
    globalRateState.__upstashRedis = new Redis({
      url: process.env.UPSTASH_REDIS_REST_URL,
      token: process.env.UPSTASH_REDIS_REST_TOKEN,
    });
  }
  if (!globalRateState.__upstashLimiters) {
    globalRateState.__upstashLimiters = {};
  }
  if (!globalRateState.__upstashLimiters[bucket]) {
    const cfg = LIMITS[bucket];
    globalRateState.__upstashLimiters[bucket] = new Ratelimit({
      redis: globalRateState.__upstashRedis,
      limiter: Ratelimit.slidingWindow(cfg.max, `${cfg.windowSec} s`),
      prefix: `outpost:rl:${bucket}`,
    });
  }
  return globalRateState.__upstashLimiters[bucket]!;
}

export async function checkRateLimit(
  bucket: LimiterBucket,
  identifier: string
): Promise<{ success: boolean; remaining: number; reset: number }> {
  const upstash = getUpstashLimiter(bucket);
  if (upstash) {
    try {
      const res = await upstash.limit(identifier);
      if (!res.success) {
        const m = getRateMetrics();
        m.blockedCount += 1;
        m.recentBlocked.unshift({ bucket, ts: Date.now() });
        m.recentBlocked = m.recentBlocked.slice(0, 25);
      }
      return {
        success: res.success,
        remaining: res.remaining,
        reset: res.reset,
      };
    } catch (err) {
      console.warn('[ratelimit] Upstash unreachable, falling back to memory:', err);
    }
  }

  // In-memory sliding window fallback for local dev without Upstash
  if (!globalRateState.__memoryWindows) {
    globalRateState.__memoryWindows = new Map();
  }
  const cfg = LIMITS[bucket];
  const key = `${bucket}:${identifier}`;
  const now = Date.now();
  const cutoff = now - cfg.windowSec * 1000;
  const timestamps = (globalRateState.__memoryWindows.get(key) ?? []).filter((t) => t > cutoff);

  if (timestamps.length >= cfg.max) {
    const m = getRateMetrics();
    m.blockedCount += 1;
    m.recentBlocked.unshift({ bucket, ts: now });
    m.recentBlocked = m.recentBlocked.slice(0, 25);
    return {
      success: false,
      remaining: 0,
      reset: timestamps[0] + cfg.windowSec * 1000,
    };
  }

  timestamps.push(now);
  globalRateState.__memoryWindows.set(key, timestamps);
  return {
    success: true,
    remaining: cfg.max - timestamps.length,
    reset: now + cfg.windowSec * 1000,
  };
}

const UPLOAD_RESERVATION_TTL_MS = 15 * 60 * 1000;

interface UploadReservationEntry {
  storagePath: string;
  sizeBytes: number;
  expiresAt: number;
}

const globalQuotaState = globalThis as unknown as {
  __pendingUploadQuotas?: Map<string, Map<string, UploadReservationEntry>>;
};

function getMemoryReservations(userId: string): Map<string, UploadReservationEntry> {
  if (!globalQuotaState.__pendingUploadQuotas) {
    globalQuotaState.__pendingUploadQuotas = new Map();
  }
  let userMap = globalQuotaState.__pendingUploadQuotas.get(userId);
  if (!userMap) {
    userMap = new Map();
    globalQuotaState.__pendingUploadQuotas.set(userId, userMap);
  }
  const now = Date.now();
  for (const [path, entry] of userMap.entries()) {
    if (entry.expiresAt <= now) userMap.delete(path);
  }
  return userMap;
}

export async function reservePendingUploadQuota(
  userId: string,
  storagePath: string,
  sizeBytes: number,
  currentUsedBytes: number,
  maxBytes: number
): Promise<boolean> {
  const now = Date.now();
  const expiresAt = now + UPLOAD_RESERVATION_TTL_MS;
  const redis =
    globalRateState.__upstashRedis ??
    (getUpstashLimiter('upload') ? globalRateState.__upstashRedis : undefined);

  if (redis) {
    try {
      const hashKey = `outpost:upres:${userId}`;
      const existing = (await redis.hgetall<Record<string, string>>(hashKey)) ?? {};
      let pendingSum = 0;
      const expiredFields: string[] = [];
      for (const [p, raw] of Object.entries(existing)) {
        try {
          const parsed = JSON.parse(raw) as { sizeBytes?: number; expiresAt?: number };
          if (parsed.expiresAt && parsed.expiresAt > now) {
            pendingSum += Number(parsed.sizeBytes ?? 0);
          } else {
            expiredFields.push(p);
          }
        } catch {
          expiredFields.push(p);
        }
      }
      if (expiredFields.length > 0) {
        await redis.hdel(hashKey, ...expiredFields);
      }
      if (currentUsedBytes + pendingSum + sizeBytes > maxBytes) {
        return false;
      }
      await redis.hset(
        hashKey,
        { [storagePath]: JSON.stringify({ sizeBytes, expiresAt }) }
      );
      await redis.expire(hashKey, Math.ceil(UPLOAD_RESERVATION_TTL_MS / 1000));
      return true;
    } catch (err) {
      console.warn('[quota] Upstash reservation fallback to memory:', err);
    }
  }

  const userMap = getMemoryReservations(userId);
  let pendingSum = 0;
  for (const entry of userMap.values()) {
    pendingSum += entry.sizeBytes;
  }
  if (currentUsedBytes + pendingSum + sizeBytes > maxBytes) {
    return false;
  }
  userMap.set(storagePath, { storagePath, sizeBytes, expiresAt });
  return true;
}

export async function releasePendingUploadQuota(
  userId: string,
  storagePath: string
): Promise<void> {
  const redis = globalRateState.__upstashRedis;
  if (redis) {
    try {
      await redis.hdel(`outpost:upres:${userId}`, storagePath);
    } catch {
      // Ignore Redis cleanup failure
    }
  }
  getMemoryReservations(userId).delete(storagePath);
}

export function getRateLimitTelemetry() {
  const m = getRateMetrics();
  const url = process.env.UPSTASH_REDIS_REST_URL;
  const token = process.env.UPSTASH_REDIS_REST_TOKEN;
  return {
    redisConfigured: Boolean(
      url &&
        token &&
        !url.includes('your-redis-instance') &&
        !token.includes('your-upstash-redis-rest-token')
    ),
    blockedCount: m.blockedCount,
    recentBlocked: m.recentBlocked,
  };
}
