import { Ratelimit } from '@upstash/ratelimit';
import { Redis } from '@upstash/redis';

type LimiterBucket = 'auth' | 'message' | 'upload' | 'search' | 'admin';

const LIMITS: Record<LimiterBucket, { max: number; windowSec: number }> = {
  auth: { max: 15, windowSec: 60 },
  message: { max: 80, windowSec: 60 },
  upload: { max: 25, windowSec: 60 },
  search: { max: 40, windowSec: 60 },
  admin: { max: 30, windowSec: 60 },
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
