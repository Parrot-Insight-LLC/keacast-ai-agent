'use strict';

const KEA_PRIME_LEVEL = 3;

function parseMinLevel() {
  const n = Number(process.env.RECEIPT_EXTRACT_MIN_LEVEL);
  return Number.isFinite(n) && n >= 0 ? n : KEA_PRIME_LEVEL;
}

function isLifetimeSource(source) {
  const value = String(source || '').toLowerCase();
  return value.includes('lifetime');
}

/**
 * Server-side Prime+ entitlement. Fail closed when the users row is missing
 * or the query fails. Does not trust client-supplied subscription claims.
 */
async function assertReceiptAiEntitlement(userId, queryFn) {
  if (process.env.RECEIPT_EXTRACT_ENABLED !== 'true') {
    const error = new Error('Receipt AI is not enabled');
    error.code = 'RECEIPT_AI_DISABLED';
    error.status = 503;
    throw error;
  }
  const id = Number(userId);
  if (!Number.isFinite(id) || id <= 0) {
    const error = new Error('Unauthorized');
    error.code = 'UNAUTHORIZED';
    error.status = 401;
    throw error;
  }
  if (typeof queryFn !== 'function') {
    const error = new Error('Entitlement source unavailable');
    error.code = 'ENTITLEMENT_UNAVAILABLE';
    error.status = 503;
    throw error;
  }
  let rows;
  try {
    rows = await queryFn(
      'SELECT subscription_level, subscription_status, subscription_source FROM users WHERE idusers = ? LIMIT 1',
      [id]
    );
  } catch (err) {
    const error = new Error('Entitlement source unavailable');
    error.code = 'ENTITLEMENT_UNAVAILABLE';
    error.status = 503;
    error.cause = err;
    throw error;
  }
  const row = Array.isArray(rows) ? rows[0] : null;
  if (!row) {
    const error = new Error('Subscription entitlement absent');
    error.code = 'ENTITLEMENT_DENIED';
    error.status = 403;
    throw error;
  }
  const level = Number(row.subscription_level);
  const min = parseMinLevel();
  if (isLifetimeSource(row.subscription_source) || (Number.isFinite(level) && level >= min)) {
    return { ok: true, level: Number.isFinite(level) ? level : min };
  }
  const error = new Error('Subscription entitlement absent');
  error.code = 'ENTITLEMENT_DENIED';
  error.status = 403;
  throw error;
}

module.exports = {
  KEA_PRIME_LEVEL,
  assertReceiptAiEntitlement,
};
