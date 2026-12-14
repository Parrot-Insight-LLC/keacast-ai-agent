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

/**
 * Conservative per-user quota using Redis when available.
 * Never stores receipt text. Fail closed on Redis errors when Redis is required.
 */
async function acquireReceiptExtractQuota(userId, redis, now = Date.now()) {
  const dailyMax = envInt('RECEIPT_EXTRACT_DAILY_LIMIT', DEFAULT_DAILY);
  const concurrentMax = envInt('RECEIPT_EXTRACT_CONCURRENT_LIMIT', DEFAULT_CONCURRENT);
  if (!redis || typeof redis.incr !== 'function') {
    return {
      release: async () => {},
      dailyUsed: 1,
      dailyMax,
    };
  }
  const day = utcDayKey(now);
  const dailyKey = `receipt-extract:quota:${userId}:${day}`;
  const inflightKey = `receipt-extract:inflight:${userId}`;
  let dailyUsed;
  try {
    dailyUsed = await redis.incr(dailyKey);
    if (dailyUsed === 1) {
      await redis.expire(dailyKey, 86400);
    }
  } catch (err) {
    const error = new Error('Rate limit unavailable');
    error.code = 'RATE_LIMIT_UNAVAILABLE';
    error.status = 503;
    error.cause = err;
    throw error;
  }
  if (dailyUsed > dailyMax) {
    try {
      await redis.decr(dailyKey);
    } catch (_e) { /* ignore */ }
    const error = new Error('Receipt AI daily limit reached');
    error.code = 'RATE_LIMIT';
    error.status = 429;
    throw error;
  }
  let inflight;
  try {
    inflight = await redis.incr(inflightKey);
    if (inflight === 1) {
      await redis.expire(inflightKey, 60);
    }
  } catch (err) {
    try { await redis.decr(dailyKey); } catch (_e) { /* ignore */ }
    const error = new Error('Rate limit unavailable');
    error.code = 'RATE_LIMIT_UNAVAILABLE';
    error.status = 503;
    error.cause = err;
    throw error;
  }
  if (inflight > concurrentMax) {
    try {
      await redis.decr(inflightKey);
      await redis.decr(dailyKey);
    } catch (_e) { /* ignore */ }
    const error = new Error('Receipt AI is already in progress');
    error.code = 'CONCURRENT_LIMIT';
    error.status = 429;
    throw error;
  }
  return {
    dailyUsed,
    dailyMax,
    release: async () => {
      try {
        await redis.decr(inflightKey);
      } catch (_e) { /* ignore */ }
    },
  };
}

module.exports = {
  acquireReceiptExtractQuota,
};
