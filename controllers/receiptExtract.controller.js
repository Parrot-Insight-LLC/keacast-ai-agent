'use strict';

const { assertReceiptAiEntitlement } = require('../services/receiptExtract.entitlement');
const { acquireReceiptExtractQuota } = require('../services/receiptExtract.quota');
const { extractReceiptAdvisory } = require('../services/receiptExtract.service');

function envInt(name, fallback) {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function logSafe(message, extra) {
  console.log('[receipt-extract]', message, extra && typeof extra === 'object' ? extra : {});
}

function errorPayload(err, requestId) {
  const payload = {
    error: err.message || 'Receipt extraction failed',
    code: err.code || 'RECEIPT_EXTRACT_FAILED',
    requestId: requestId || null,
  };
  if (err.limitKind) {
    payload.limitKind = String(err.limitKind);
  }
  if (err.resetAt) {
    payload.resetAt = String(err.resetAt);
  }
  if (Number.isFinite(err.retryAfterSeconds) && err.retryAfterSeconds > 0) {
    payload.retryAfterSeconds = Math.floor(err.retryAfterSeconds);
  }
  return payload;
}

function createReceiptExtractHandler(deps = {}) {
  return async function extractReceipt(req, res) {
    const requestId = req.id || null;
    const userId = req.cashflowUser && req.cashflowUser.id;
    let quota = null;
    try {
      if (!userId) {
        return res.status(401).json({ error: 'Unauthorized', code: 'UNAUTHORIZED', requestId });
      }

      const queryFn = deps.queryFn || require('../services/db').query;
      await assertReceiptAiEntitlement(userId, queryFn);

      const redis = deps.redis !== undefined
        ? deps.redis
        : require('../services/redisService');
      quota = await acquireReceiptExtractQuota(userId, redis);

      const queryAzure = deps.queryAzure || require('../services/openaiService').queryAzureOpenAI;
      const { isReceiptExtractVisionEnabled } = require('../services/receiptExtract.image');
      const hasImage = !!(req.body && (req.body.image || req.body.receiptImage));
      const visionDeadline = hasImage && isReceiptExtractVisionEnabled()
        ? envInt('RECEIPT_EXTRACT_VISION_DEADLINE_MS', 25000)
        : envInt('RECEIPT_EXTRACT_DEADLINE_MS', 12000);
      const deadlineMs = visionDeadline;
      const work = extractReceiptAdvisory(req.body, {
        queryAzure,
        requestId,
        recordUsage: deps.recordUsage || ((ms, usage) => {
          logSafe('azure-usage', {
            requestId,
            durationMs: ms,
            prompt_tokens: usage && usage.prompt_tokens,
            completion_tokens: usage && usage.completion_tokens,
            total_tokens: usage && usage.total_tokens,
          });
        }),
      });

      const result = await Promise.race([
        work,
        new Promise((_, reject) => {
          const timer = setTimeout(() => {
            const error = new Error('Receipt AI deadline exceeded');
            error.code = 'TIMEOUT';
            error.status = 504;
            reject(error);
          }, deadlineMs);
          if (typeof timer.unref === 'function') {
            timer.unref();
          }
        }),
      ]);

      logSafe('ok', {
        requestId,
        durationMs: result.durationMs,
        lineCount: result.lineCount,
        itemCount: result.extraction && result.extraction.items
          ? result.extraction.items.length
          : 0,
        usedVision: result.usedVision === true,
      });
      const warnings = (result.extraction && result.extraction.warnings) || [];
      const processingMode = result.usedVision === true
        ? 'vision'
        : (warnings.some((warning) => /text-fallback/.test(String(warning))) ? 'text-fallback' : 'text');
      const usage = result.usage || {};
      return res.status(200).json({
        success: true,
        data: result.extraction,
        meta: {
          durationMs: result.durationMs,
          usedVision: result.usedVision === true,
          processingMode,
          usage: {
            promptTokens: Number.isFinite(usage.prompt_tokens) ? usage.prompt_tokens : null,
            completionTokens: Number.isFinite(usage.completion_tokens) ? usage.completion_tokens : null,
            totalTokens: Number.isFinite(usage.total_tokens) ? usage.total_tokens : null,
          },
        },
      });
    } catch (err) {
      const status = err.status || 500;
      if (Number.isFinite(err.retryAfterSeconds) && err.retryAfterSeconds > 0 && typeof res.set === 'function') {
        res.set('Retry-After', String(Math.floor(err.retryAfterSeconds)));
      }
      logSafe('error', {
        requestId,
        code: err.code || 'RECEIPT_EXTRACT_FAILED',
        status,
        limitKind: err.limitKind || null,
      });
      return res.status(status).json(errorPayload(err, requestId));
    } finally {
      if (quota && typeof quota.release === 'function') {
        try {
          await quota.release();
        } catch (_e) { /* ignore */ }
      }
    }
  };
}

module.exports = {
  createReceiptExtractHandler,
  extractReceipt: createReceiptExtractHandler(),
};
