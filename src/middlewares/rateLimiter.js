// src/middlewares/rateLimiter.js
//
// Section 25/29/38: protects auth, webhook, and SMS endpoints from abuse,
// backed by Redis so limits are shared across every API instance behind
// the load balancer (an in-memory store would let each instance track
// its own counters, silently multiplying the effective limit by the
// instance count — section 29's "avoid in-memory... state" applies to
// rate-limit counters too, not just sessions/locks).
//
// This is a small hand-rolled fixed-window counter store rather than the
// `rate-limit-redis` package: testing that package's default Lua-script
// based increment against an unreachable Redis produced an unhandled
// promise rejection that crashed the whole process outright (not just
// the rate-limited request) — a single Redis blip taking down the API is
// worse than under- or over-limiting for a few seconds. Non-auth limiters
// fail OPEN (allows the request, logs a warning) on any Redis error or
// timeout, with each command bounded so a request can never hang
// indefinitely waiting on a Redis that isn't coming back soon.
//
// Auth throttling is different: it is ACCOUNT-scoped (hashed normalised email)
// with a bounded in-memory fallback so a Redis outage does not silently
// disable login brute-force protection. The fallback is per-process and
// capped, so it bounds memory even under attack.

import rateLimit from 'express-rate-limit';
import crypto, { randomUUID } from 'node:crypto';
import { getRedisClient } from '../config/redis.js';
import { withRedisTimeout } from '../utils/redisWithTimeout.js';
import { apiResponse } from '../utils/apiResponse.js';
import { logger } from '../config/logger.js';

// Each Jest test-file runtime gets isolated Redis counters. The same
// limiter instances still share counters across app instances within that
// file, and non-test environments retain the production key format.
const TEST_RATE_LIMIT_NAMESPACE = process.env.NODE_ENV === 'test'
  ? `jest-${randomUUID()}`
  : '';

function redisRateLimitKey(prefix, key) {
  const namespace = TEST_RATE_LIMIT_NAMESPACE
    ? `${TEST_RATE_LIMIT_NAMESPACE}:`
    : '';
  return `rl:${namespace}${prefix}:${key}`;
}

function handler(req, res) {
  return apiResponse.error(res, 'RATE_LIMITED', 'Too many requests, please try again later', 429);
}

/**
 * Bounded fixed-window counter used only as a fail-safe for the auth limiter
 * when Redis is unreachable. Entries expire at `resetTime`; if the map still
 * exceeds `maxKeys`, least-recently-used entries are evicted so memory stays
 * bounded regardless of traffic volume.
 */
export class BoundedMemoryRateStore {
  constructor({ maxKeys = 5000 } = {}) {
    this.maxKeys = maxKeys;
    this.buckets = new Map();
  }

  increment(key, windowMs) {
    const now = Date.now();
    let bucket = this.buckets.get(key);
    if (!bucket || bucket.resetTime.getTime() <= now) {
      bucket = { totalHits: 0, resetTime: new Date(now + windowMs) };
    }
    bucket.totalHits += 1;
    // Refresh insertion order for LRU eviction.
    this.buckets.delete(key);
    this.buckets.set(key, bucket);
    this.prune(now);
    return { totalHits: bucket.totalHits, resetTime: bucket.resetTime };
  }

  prune(now) {
    for (const [key, bucket] of this.buckets) {
      if (bucket.resetTime.getTime() <= now) this.buckets.delete(key);
    }
    while (this.buckets.size > this.maxKeys) {
      const oldestKey = this.buckets.keys().next().value;
      this.buckets.delete(oldestKey);
    }
  }

  decrement(key) {
    const bucket = this.buckets.get(key);
    if (bucket && bucket.totalHits > 0) bucket.totalHits -= 1;
  }

  resetKey(key) {
    this.buckets.delete(key);
  }
}

class FailOpenRedisStore {
  constructor(prefix, windowMs, { fallbackMemory = false } = {}) {
    this.prefix = prefix;
    this.windowMs = windowMs;
    this.fallbackMemory = fallbackMemory;
    this.memoryFallback = fallbackMemory ? new BoundedMemoryRateStore() : null;
  }

  async increment(key) {
    const redisKey = redisRateLimitKey(this.prefix, key);
    try {
      const redis = getRedisClient();
      const count = await withRedisTimeout(redis.incr(redisKey));
      if (count === 1) {
        await withRedisTimeout(redis.pexpire(redisKey, this.windowMs)).catch(() => {});
      }
      return { totalHits: count, resetTime: new Date(Date.now() + this.windowMs) };
    } catch (err) {
      if (this.memoryFallback) {
        logger.warn({ error: err.message }, 'Redis rate limiter unavailable — using bounded in-memory fallback');
        return this.memoryFallback.increment(key, this.windowMs);
      }
      logger.warn({ error: err.message, redisKey }, 'Rate limiter Redis call failed — failing open for this request');
      return { totalHits: 1, resetTime: new Date(Date.now() + this.windowMs) };
    }
  }

  async decrement(key) {
    if (this.memoryFallback) this.memoryFallback.decrement(key);
    try {
      await withRedisTimeout(getRedisClient().decr(redisRateLimitKey(this.prefix, key)));
    } catch (_err) {
      /* fail-open: best-effort only */
    }
  }

  async resetKey(key) {
    if (this.memoryFallback) this.memoryFallback.resetKey(key);
    try {
      await withRedisTimeout(getRedisClient().del(redisRateLimitKey(this.prefix, key)));
    } catch (_err) {
      /* fail-open: best-effort only */
    }
  }
}

function makeLimiter({ windowMs, max, prefix, keyGenerator, fallbackMemory = false }) {
  return rateLimit({
    windowMs,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    handler,
    ...(keyGenerator ? { keyGenerator } : {}),
    store: new FailOpenRedisStore(prefix, windowMs, { fallbackMemory }),
  });
}

/**
 * Auth throttling key: normalised account email hash when present, otherwise
 * client IP. Hashing keeps raw email addresses out of Redis keys/logs.
 */
export function authAccountKey(req) {
  const email = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
  if (email) {
    const digest = crypto.createHash('sha256').update(email).digest('hex').slice(0, 32);
    return `acct:${digest}`;
  }
  return `ip:${req.ip}`;
}

export const authRateLimiter = makeLimiter({
  windowMs: 15 * 60 * 1000,
  max: 20,
  prefix: 'auth',
  keyGenerator: authAccountKey,
  fallbackMemory: true,
});
export const webhookRateLimiter = makeLimiter({ windowMs: 60 * 1000, max: 120, prefix: 'webhook' });
export const smsRateLimiter = makeLimiter({ windowMs: 60 * 1000, max: 60, prefix: 'sms' });
export const generalApiRateLimiter = makeLimiter({ windowMs: 60 * 1000, max: 300, prefix: 'api' });
