export interface FixedWindowRateLimitOptions {
  windowMs: number;
  maxRequests: number;
  maxKeys: number;
}

interface Bucket {
  windowStartedAt: number;
  lastSeenAt: number;
  count: number;
}

export interface FixedWindowRateLimitResult {
  allowed: boolean;
  limit: number;
  remaining: number;
  resetAt: number;
}

/**
 * Bounded, process-local fixed-window limiter.
 *
 * This prevents unbounded key growth in a single process. It is not a
 * distributed limiter and must be combined with an edge/WAF control when
 * running multiple instances or behind a shared reverse proxy.
 */
export class FixedWindowRateLimiter {
  private readonly buckets = new Map<string, Bucket>();
  private operations = 0;

  constructor(private readonly options: FixedWindowRateLimitOptions) {
    if (!Number.isSafeInteger(options.windowMs) || options.windowMs < 1 ||
        !Number.isSafeInteger(options.maxRequests) || options.maxRequests < 1 ||
        !Number.isSafeInteger(options.maxKeys) || options.maxKeys < 1) {
      throw new Error("INVALID_RATE_LIMIT_CONFIGURATION");
    }
  }

  consume(key: string, now = Date.now()): FixedWindowRateLimitResult {
    if (!key || key.length > 256 || !Number.isFinite(now)) {
      throw new Error("INVALID_RATE_LIMIT_KEY_OR_TIME");
    }

    this.operations += 1;
    if (this.operations % 64 === 0) this.prune(now);

    let bucket = this.buckets.get(key);
    if (bucket && (now < bucket.windowStartedAt || now - bucket.windowStartedAt >= this.options.windowMs)) {
      this.buckets.delete(key);
      bucket = undefined;
    }

    if (!bucket) {
      if (this.buckets.size >= this.options.maxKeys) {
        this.prune(now);
      }
      // Map insertion order is the LRU order: active keys move to the tail.
      if (this.buckets.size >= this.options.maxKeys) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) this.buckets.delete(oldestKey);
      }
      bucket = { windowStartedAt: now, lastSeenAt: now, count: 0 };
    } else {
      this.buckets.delete(key);
    }

    bucket.count += 1;
    bucket.lastSeenAt = now;
    this.buckets.set(key, bucket);

    return {
      allowed: bucket.count <= this.options.maxRequests,
      limit: this.options.maxRequests,
      remaining: Math.max(0, this.options.maxRequests - bucket.count),
      resetAt: bucket.windowStartedAt + this.options.windowMs
    };
  }

  get size(): number {
    return this.buckets.size;
  }

  private prune(now: number): void {
    for (const [key, bucket] of this.buckets) {
      if (now < bucket.lastSeenAt || now - bucket.lastSeenAt >= this.options.windowMs) {
        this.buckets.delete(key);
      }
    }
  }
}
