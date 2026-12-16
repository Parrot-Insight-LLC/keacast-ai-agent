'use strict';

const DEFAULT_DAILY = 20;
const DEFAULT_CONCURRENT = 1;

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function utcDayKey(now) {
  return new Date(now).toISOString().slice(0, 10);
}

function utcDailyReset(now = Date.now()) {
  const current = new Date(now);
  const next = Date.UTC(
    current.getUTCFullYear(),
    current.getUTCMonth(),
    current.getUTCDate() + 1,
    0, 0, 0, 0
  );
  return {
    resetAt: new Date(next).toISOString(),
    retryAfterSeconds: Math.max(1, Math.ceil((next - now) / 1000)),
  };
}

function rateLimitError(message, code, status, extra) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  if (extra && typeof extra === 'object') {
    Object.assign(error, extra);
  }
  return error;
}

/**
 * Conservative per-user quota using Redis when available.
 * Never stores receipt text. Fail closed when Redis is missing or errors.
 * Daily keys are UTC calendar days. TTL is 24h from first increment; a new
 * UTC date starts a new counter at midnight even if the previous key remains.
 */
async function acquireReceiptExtractQuota(userId, redis, now = Date.now()) {
  const dailyMax = envInt('RECEIPT_EXTRACT_DAILY_LIMIT', DEFAULT_DAILY);
  const concurrentMax = envInt('RECEIPT_EXTRACT_CONCURRENT_LIMIT', DEFAULT_CONCURRENT);
  if (!redis || typeof redis.incr !== 'function') {
    throw rateLimitError('Rate limit unavailable', 'RATE_LIMIT_UNAVAILABLE', 503);
  }
  const day = utcDayKey(now);
  const reset = utcDailyReset(now);
  const dailyKey = `receipt-extract:quota:${userId}:${day}`;
  const inflightKey = `receipt-extract:inflight:${userId}`;
  let dailyUsed;
  try {
    dailyUsed = await redis.incr(dailyKey);
    if (dailyUsed === 1) {
      await redis.expire(dailyKey, 86400);
    }
  } catch (err) {
    throw rateLimitError('Rate limit unavailable', 'RATE_LIMIT_UNAVAILABLE', 503, { cause: err });
  }
  if (dailyUsed > dailyMax) {
    try {
      await redis.decr(dailyKey);
    } catch (_e) { /* ignore */ }
    throw rateLimitError('Receipt AI daily limit reached', 'RATE_LIMIT', 429, {
      limitKind: 'daily',
      resetAt: reset.resetAt,
      retryAfterSeconds: reset.retryAfterSeconds,
      dailyMax,
    });
  }
  let inflight;
  try {
    inflight = await redis.incr(inflightKey);
    if (inflight === 1) {
      await redis.expire(inflightKey, 60);
    }
  } catch (err) {
    try { await redis.decr(dailyKey); } catch (_e) { /* ignore */ }
    throw rateLimitError('Rate limit unavailable', 'RATE_LIMIT_UNAVAILABLE', 503, { cause: err });
  }
  if (inflight > concurrentMax) {
    try {
      await redis.decr(inflightKey);
      await redis.decr(dailyKey);
    } catch (_e) { /* ignore */ }
    throw rateLimitError('Receipt AI is already in progress', 'CONCURRENT_LIMIT', 429, {
      limitKind: 'concurrent',
      retryAfterSeconds: 5,
    });
  }
  return {
    dailyUsed,
    dailyMax,
    resetAt: reset.resetAt,
    release: async () => {
      try {
        await redis.decr(inflightKey);
      } catch (_e) { /* ignore */ }
    },
  };
}

module.exports = {
  acquireReceiptExtractQuota,
  utcDayKey,
  utcDailyReset,
};
