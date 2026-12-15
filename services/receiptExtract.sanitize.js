'use strict';

const MAX_LINES = 80;
const MAX_LINE_LEN = 160;
const MAX_CATEGORIES = 80;
const MAX_ITEMS = 40;
const MAX_UNRESOLVED = 20;

const CARD_RE = /\b(?:\d[ -]*?){13,19}\b/;
const MASKED_CARD_RE = /(?:x{2,}|\*{2,}|•{2,})[\s-]*\d{3,5}/i;
const EMAIL_RE = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/i;
const PHONE_RE = /(\+?1[\s.-]?)?(\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4})/;
const URL_RE = /\bhttps?:\/\/\S+/i;
const ROUTING_RE = /\b(routing|aba|account\s*#|acct\.?\s*#)\b/i;
const AUTH_RE = /\b(auth(orization)?(\s*code)?|approval(\s*code)?|terminal\s*id|term\s*#)\b/i;
const LOYALTY_RE = /\b(loyalty|rewards?\s*(#|no)|member\s*#)\b/i;
const BARCODE_RE = /\b(barcode|qr\s*code)\b/i;

function looksSensitive(text) {
  const value = String(text || '');
  return CARD_RE.test(value)
    || MASKED_CARD_RE.test(value)
    || EMAIL_RE.test(value)
    || PHONE_RE.test(value)
    || URL_RE.test(value)
    || ROUTING_RE.test(value)
    || AUTH_RE.test(value)
    || LOYALTY_RE.test(value)
    || BARCODE_RE.test(value);
}

function redactLine(text) {
  let value = String(text || '');
  value = value.replace(EMAIL_RE, '[redacted-email]');
  value = value.replace(PHONE_RE, '[redacted-phone]');
  value = value.replace(URL_RE, '[redacted-url]');
  value = value.replace(CARD_RE, '[redacted-card]');
  value = value.replace(MASKED_CARD_RE, '[redacted-card]');
  if (value.length > MAX_LINE_LEN) {
    value = value.slice(0, MAX_LINE_LEN);
  }
  return value.replace(/\s+/g, ' ').trim();
}

function sanitizeOcrLines(lines) {
  const input = Array.isArray(lines) ? lines.slice(0, MAX_LINES) : [];
  const out = [];
  let skippedSensitive = 0;
  for (let i = 0; i < input.length; i += 1) {
    const row = input[i] || {};
    const id = String(row.id || `L${i + 1}`).slice(0, 12);
    const text = redactLine(row.text);
    if (!text) {
      continue;
    }
    if (looksSensitive(row.text) && CARD_RE.test(String(row.text || ''))) {
      skippedSensitive += 1;
      continue;
    }
    const confidence = Number(row.confidence);
    out.push({
      id,
      text,
      ...(Number.isFinite(confidence) ? { confidence: Math.round(confidence) } : {}),
    });
  }
  return { lines: out, skippedSensitive };
}

function sanitizeCategories(categories) {
  const input = Array.isArray(categories) ? categories.slice(0, MAX_CATEGORIES) : [];
  return input.map((row, index) => ({
    ref: String(row && row.ref || `C${index + 1}`).slice(0, 24),
    name: String(row && row.name || '').slice(0, 80).trim(),
  })).filter((row) => row.name);
}

const LOCAL_ITEM_KINDS = new Set(['product', 'tax', 'discount', 'gratuity', 'service_charge', 'other']);

function sanitizeShoppingListItems(items) {
  const input = Array.isArray(items) ? items.slice(0, MAX_ITEMS) : [];
  return input.map((row) => {
    const sourceRaw = String(row && row.source || '');
    const source = sourceRaw === 'receipt' || sourceRaw === 'manual' || sourceRaw === 'planned'
      ? sourceRaw
      : undefined;
    return {
      title: String(row && row.title || '').slice(0, 120).trim(),
      quantity: finiteOrNull(row && row.quantity),
      amountCents: centsOrNull(row && row.amountCents),
      received: row && row.received === true,
      ...(source ? { source } : {}),
    };
  }).filter((row) => row.title);
}

function sanitizeLocalItems(items) {
  const input = Array.isArray(items) ? items.slice(0, MAX_ITEMS) : [];
  return input.map((row) => {
    const kindRaw = String(row && row.kind || '');
    return {
      title: String(row && row.title || '').slice(0, 120).trim(),
      quantity: finiteOrNull(row && row.quantity),
      unitAmountCents: finiteOrNull(row && row.unitAmountCents),
      extendedAmountCents: finiteOrNull(row && row.extendedAmountCents),
      ...(LOCAL_ITEM_KINDS.has(kindRaw) ? { kind: kindRaw } : {}),
      evidenceRefs: Array.isArray(row && row.evidenceRefs)
        ? row.evidenceRefs.map((id) => String(id).slice(0, 12)).slice(0, 8)
        : [],
    };
  }).filter((row) => row.title);
}

function finiteOrNull(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function centsOrNull(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    return null;
  }
  return n;
}

/**
 * Minimize a client payload. Returns { skipAi, reason, payload }.
 * skipAi when residual PAN-like content cannot be confidently removed.
 */
function minimizeReceiptExtractRequest(body) {
  const raw = body && typeof body === 'object' ? body : {};
  const { lines, skippedSensitive } = sanitizeOcrLines(raw.ocrLines);
  if (lines.some((line) => CARD_RE.test(line.text))) {
    return { skipAi: true, reason: 'sensitive-residual', payload: null };
  }
  const local = raw.localExtraction && typeof raw.localExtraction === 'object' ? raw.localExtraction : {};
  const payload = {
    schemaVersion: 1,
    locale: String(raw.locale || 'en-US').slice(0, 16),
    currency: String(raw.currency || 'USD').slice(0, 8),
    ocrLines: lines,
    localExtraction: {
      merchantName: local.merchantName ? String(local.merchantName).slice(0, 80) : undefined,
      title: local.title ? String(local.title).slice(0, 80) : undefined,
      transactionType: local.transactionType === 'income' || local.transactionType === 'expense'
        ? local.transactionType
        : undefined,
      amountCents: centsOrNull(local.amountCents),
      date: local.date ? String(local.date).slice(0, 10) : undefined,
      categoryName: undefined,
      subtotalCents: centsOrNull(local.subtotalCents),
      taxCents: centsOrNull(local.taxCents),
      items: sanitizeLocalItems(local.items),
      unresolvedFields: Array.isArray(local.unresolvedFields)
        ? local.unresolvedFields.map((v) => String(v).slice(0, 40)).slice(0, MAX_UNRESOLVED)
        : [],
      itemizationComplete: local.itemizationComplete === true,
    },
    eligibleCategories: sanitizeCategories(raw.eligibleCategories),
    shoppingListItems: sanitizeShoppingListItems(raw.shoppingListItems),
    hasImage: false,
  };
  return { skipAi: false, reason: skippedSensitive ? 'redacted' : null, payload };
}

module.exports = {
  MAX_LINES,
  MAX_ITEMS,
  MAX_CATEGORIES,
  minimizeReceiptExtractRequest,
  looksSensitive,
  redactLine,
};
