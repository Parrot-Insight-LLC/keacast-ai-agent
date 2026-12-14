'use strict';

const { RECEIPT_EXTRACT_SYSTEM_PROMPT } = require('./receiptExtract.prompt');
const { minimizeReceiptExtractRequest } = require('./receiptExtract.sanitize');
const { validateReceiptExtractResponse } = require('./receiptExtract.validate');

const MAX_PAYLOAD_BYTES = Number(process.env.RECEIPT_EXTRACT_MAX_BYTES) || 24000;
const MAX_TOKENS = Number(process.env.RECEIPT_EXTRACT_MAX_TOKENS) || 900;
const AZURE_TIMEOUT_MS = Number(process.env.RECEIPT_EXTRACT_AZURE_TIMEOUT_MS) || 10000;

function moneyTokensForCents(cents) {
  const abs = Math.abs(Number(cents));
  if (!Number.isFinite(abs)) {
    return [];
  }
  const dollars = (abs / 100).toFixed(2);
  const whole = String(Math.trunc(abs / 100));
  const compact = dollars.replace('.', '');
  return [dollars, `$${dollars}`, compact, whole];
}

function evidenceSupportsCents(linesById, refs, cents) {
  if (cents === null || cents === undefined) {
    return true;
  }
  const tokens = moneyTokensForCents(cents);
  const texts = (refs || []).map((id) => (linesById.get(id) || '')).join(' ');
  return tokens.some((token) => token && texts.includes(token));
}

function stripUnsupportedMoney(validated, request) {
  const linesById = new Map((request.ocrLines || []).map((line) => [line.id, line.text]));
  const warnings = Array.isArray(validated.warnings) ? validated.warnings.slice() : [];
  const items = [];
  for (const item of validated.items || []) {
    const refs = item.evidenceRefs || [];
    let unit = item.unitAmountCents;
    let ext = item.extendedAmountCents;
    if (!evidenceSupportsCents(linesById, refs, unit)) {
      warnings.push('unsupported-unit-price');
      unit = null;
    }
    if (!evidenceSupportsCents(linesById, refs, ext)) {
      warnings.push('unsupported-extended-price');
      ext = null;
    }
    if ((unit !== null || ext !== null) && refs.length === 0) {
      warnings.push('missing-item-evidence');
      unit = null;
      ext = null;
    }
    if (item.kind === 'product' && unit === null && ext === null) {
      warnings.push('fabricated-item-price-rejected');
      continue;
    }
    items.push({ ...item, unitAmountCents: unit, extendedAmountCents: ext });
  }

  const fieldMap = {
    amountCents: validated.amountCents,
    subtotalCents: validated.subtotalCents,
    taxCents: validated.taxCents,
    tipCents: validated.tipCents,
    discountCents: validated.discountCents,
  };
  const fieldEvidence = validated.fieldEvidence || {};
  const next = { ...validated, items, warnings };
  for (const [field, cents] of Object.entries(fieldMap)) {
    const refs = fieldEvidence[field] || [];
    if (cents !== null && !evidenceSupportsCents(linesById, refs, cents)) {
      warnings.push(`unsupported-${field}`);
      next[field] = null;
      if (!next.unresolvedFields.includes(field)) {
        next.unresolvedFields = next.unresolvedFields.concat(field);
      }
    }
  }
  next.warnings = [...new Set(warnings)].slice(0, 12);
  return next;
}

async function extractReceiptAdvisory(body, deps = {}) {
  const queryAzure = deps.queryAzure;
  if (typeof queryAzure !== 'function') {
    const error = new Error('Azure query function missing');
    error.code = 'AZURE_UNAVAILABLE';
    error.status = 503;
    throw error;
  }

  const rawSize = Buffer.byteLength(JSON.stringify(body || {}), 'utf8');
  if (rawSize > MAX_PAYLOAD_BYTES) {
    const error = new Error('Request too large');
    error.code = 'PAYLOAD_TOO_LARGE';
    error.status = 413;
    throw error;
  }

  const minimized = minimizeReceiptExtractRequest(body);
  if (minimized.skipAi) {
    const error = new Error('Receipt text could not be safely minimized');
    error.code = 'SENSITIVE_CONTENT';
    error.status = 422;
    throw error;
  }
  const request = minimized.payload;
  if (!request.ocrLines.length) {
    const error = new Error('No OCR lines to interpret');
    error.code = 'INVALID_REQUEST';
    error.status = 400;
    throw error;
  }

  const started = Date.now();
  let azure;
  try {
    azure = await queryAzure(
      [
        { role: 'system', content: RECEIPT_EXTRACT_SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify(request) },
      ],
      {
        tools: null,
        tool_choice: undefined,
        temperature: 0,
        max_tokens: MAX_TOKENS,
        timeout: AZURE_TIMEOUT_MS,
        response_format: { type: 'json_object' },
        requestId: deps.requestId || null,
      }
    );
  } catch (err) {
    const error = new Error('Azure receipt extraction failed');
    error.code = err.code === 'ECONNABORTED' ? 'TIMEOUT' : 'AZURE_FAILURE';
    error.status = error.code === 'TIMEOUT' ? 504 : 502;
    error.cause = err;
    throw error;
  }

  const usage = azure && azure.usage ? azure.usage : null;
  if (typeof deps.recordUsage === 'function') {
    try {
      deps.recordUsage(Date.now() - started, usage);
    } catch (_e) { /* never log receipt text */ }
  }

  const content = azure && azure.choices && azure.choices[0] && azure.choices[0].message
    ? azure.choices[0].message.content
    : null;
  if (content == null || typeof content !== 'string') {
    const error = new Error('Malformed model JSON');
    error.code = 'INVALID_MODEL_JSON';
    error.status = 502;
    throw error;
  }

  let parsed;
  try {
    parsed = JSON.parse(content);
  } catch (_e) {
    const error = new Error('Malformed model JSON');
    error.code = 'INVALID_MODEL_JSON';
    error.status = 502;
    throw error;
  }

  const validated = validateReceiptExtractResponse(parsed, request);
  if (!validated.ok || !validated.value) {
    const error = new Error('Model response failed validation');
    error.code = 'INVALID_MODEL_RESPONSE';
    error.status = 502;
    error.details = validated.errors;
    throw error;
  }

  return {
    extraction: stripUnsupportedMoney(validated.value, request),
    usage,
    durationMs: Date.now() - started,
    lineCount: request.ocrLines.length,
    categoryCount: request.eligibleCategories.length,
  };
}

module.exports = {
  MAX_PAYLOAD_BYTES,
  extractReceiptAdvisory,
  stripUnsupportedMoney,
  evidenceSupportsCents,
};
