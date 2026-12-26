import test from "node:test";
import assert from "node:assert/strict";
import { FixedWindowRateLimiter } from "../src/rate-limit.ts";

test("fixed-window limiter enforces the request budget and resets at the window boundary", () => {
  const limiter = new FixedWindowRateLimiter({ windowMs: 1_000, maxRequests: 2, maxKeys: 10 });

  assert.deepEqual(limiter.consume("client-a", 0), {
    allowed: true, limit: 2, remaining: 1, resetAt: 1_000
  });
  assert.equal(limiter.consume("client-a", 100).allowed, true);
  assert.deepEqual(limiter.consume("client-a", 200), {
    allowed: false, limit: 2, remaining: 0, resetAt: 1_000
  });
  assert.equal(limiter.consume("client-a", 1_000).allowed, true);
});

test("limiter bounds memory and evicts the least-recently-used key", () => {
  const limiter = new FixedWindowRateLimiter({ windowMs: 10_000, maxRequests: 2, maxKeys: 2 });

  limiter.consume("client-a", 0);
  limiter.consume("client-b", 1);
  limiter.consume("client-a", 2); // client-a becomes most recently used
  limiter.consume("client-c", 3); // client-b is evicted
  assert.equal(limiter.size, 2);

  assert.equal(limiter.consume("client-a", 4).allowed, false);
  assert.equal(limiter.consume("client-c", 5).allowed, true);
  assert.equal(limiter.consume("client-b", 6).allowed, true);
  assert.equal(limiter.size, 2);
});

test("periodic pruning removes inactive keys without exceeding configured capacity", () => {
  const limiter = new FixedWindowRateLimiter({ windowMs: 100, maxRequests: 5, maxKeys: 4 });

  limiter.consume("old-a", 0);
  limiter.consume("old-b", 1);
  for (let i = 0; i < 64; i += 1) limiter.consume(`new-${i}`, 200 + i);

  assert.ok(limiter.size <= 4);
  assert.equal(limiter.consume("old-a", 300).allowed, true);
});

test("invalid limiter configuration and keys fail closed", () => {
  assert.throws(() => new FixedWindowRateLimiter({ windowMs: 0, maxRequests: 1, maxKeys: 1 }), /INVALID_RATE_LIMIT_CONFIGURATION/);
  const limiter = new FixedWindowRateLimiter({ windowMs: 1_000, maxRequests: 1, maxKeys: 1 });
  assert.throws(() => limiter.consume(""), /INVALID_RATE_LIMIT_KEY_OR_TIME/);
  assert.throws(() => limiter.consume("x".repeat(257)), /INVALID_RATE_LIMIT_KEY_OR_TIME/);
});
