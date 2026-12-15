'use strict';

const { VISUAL_EVIDENCE_IDS } = require('./receiptExtract.image');

const ITEM_KINDS = new Set([
  'product',
  'tax',
  'discount',
  'gratuity',
  'service_charge',
  'other',
]);
const PRICE_SOURCES = new Set(['ocr', 'visual', 'derived', 'estimated', 'unresolved']);
const TX_TYPES = new Set(['expense', 'income']);
const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;
const MAX_ITEMS = 40;
const MAX_WARNINGS = 12;
const MAX_UNRESOLVED = 20;
const MAX_EVIDENCE = 8;

function isNullish(value) {
  return value === null || value === undefined;
}

function integerCentsOrNull(value, field, errors) {
  if (isNullish(value)) {
    return null;
  }
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    errors.push(`invalid-${field}`);
    return null;
  }
  return value;
}

function stringOrNull(value, max) {
  if (isNullish(value) || value === '') {
    return null;
  }
  return String(value).slice(0, max).trim() || null;
}

function evidenceRefs(raw, allowedIds, errors, field) {
  if (!Array.isArray(raw)) {
    errors.push(`invalid-evidence-${field}`);
    return [];
  }
  const refs = raw.map((id) => String(id)).slice(0, MAX_EVIDENCE);
  for (const ref of refs) {
    if (!allowedIds.has(ref)) {
      errors.push('invalid-evidence-ref');
    }
  }
  return refs;
}

function validateReceiptExtractResponse(raw, request) {
  const errors = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, errors: ['invalid-json-shape'], value: null };
  }
  if (raw.actions || raw.tool_calls || raw.tools || raw.transactions) {
    return { ok: false, errors: ['unexpected-executable-actions'], value: null };
  }
  const allowedIds = new Set((request.ocrLines || []).map((line) => line.id));
  if (request && request.hasImage) {
    VISUAL_EVIDENCE_IDS.forEach((id) => allowedIds.add(id));
  }
  const allowedCats = new Set((request.eligibleCategories || []).map((c) => c.ref));

  const itemsIn = Array.isArray(raw.items) ? raw.items : [];
  if (itemsIn.length > MAX_ITEMS) {
    errors.push('unbounded-items');
  }

  const items = itemsIn.slice(0, MAX_ITEMS).map((item, index) => {
    if (!item || typeof item !== 'object') {
      errors.push(`invalid-item-${index}`);
      return null;
    }
    const kind = String(item.kind || 'product');
    if (!ITEM_KINDS.has(kind)) {
      errors.push('unsupported-item-kind');
    }
    const title = stringOrNull(item.title, 120);
    if (!title) {
      errors.push(`invalid-item-title-${index}`);
    }
    const qty = item.quantity;
    if (!isNullish(qty) && (typeof qty !== 'number' || !Number.isFinite(qty) || qty <= 0)) {
      errors.push(`invalid-item-qty-${index}`);
    }
    const priceSourceRaw = item.priceSource == null ? null : String(item.priceSource);
    if (priceSourceRaw && !PRICE_SOURCES.has(priceSourceRaw)) {
      errors.push(`invalid-item-${index}-price-source`);
    }
    return {
      title: title || 'Item',
      quantity: isNullish(qty) ? null : qty,
      unitAmountCents: integerCentsOrNull(item.unitAmountCents, `item-${index}-unit`, errors),
      extendedAmountCents: integerCentsOrNull(item.extendedAmountCents, `item-${index}-ext`, errors),
      kind: ITEM_KINDS.has(kind) ? kind : 'other',
      priceSource: PRICE_SOURCES.has(priceSourceRaw) ? priceSourceRaw : null,
      evidenceRefs: evidenceRefs(item.evidenceRefs, allowedIds, errors, `item-${index}`),
    };
  }).filter(Boolean);

  let categoryRef = stringOrNull(raw.categoryRef, 24);
  if (categoryRef && !allowedCats.has(categoryRef)) {
    errors.push('unrecognized-category-ref');
    categoryRef = null;
  }

  let receiptDate = stringOrNull(raw.receiptDate, 10);
  if (receiptDate && !ISO_DATE.test(receiptDate)) {
    errors.push('invalid-date');
    receiptDate = null;
  }

  const tx = raw.transactionType;
  const transactionType = TX_TYPES.has(tx) ? tx : null;
  if (tx && !transactionType) {
    errors.push('invalid-transaction-type');
  }

  const fieldEvidence = {};
  if (raw.fieldEvidence && typeof raw.fieldEvidence === 'object') {
    for (const [key, refs] of Object.entries(raw.fieldEvidence)) {
      fieldEvidence[String(key).slice(0, 40)] = evidenceRefs(refs, allowedIds, errors, key);
    }
  }

  const value = {
    schemaVersion: 1,
    merchantName: stringOrNull(raw.merchantName, 80),
    title: stringOrNull(raw.title, 80),
    transactionType,
    receiptDate,
    amountCents: integerCentsOrNull(raw.amountCents, 'amountCents', errors),
    currency: stringOrNull(raw.currency, 8) || 'USD',
    categoryRef,
    subtotalCents: integerCentsOrNull(raw.subtotalCents, 'subtotalCents', errors),
    taxCents: integerCentsOrNull(raw.taxCents, 'taxCents', errors),
    tipCents: integerCentsOrNull(raw.tipCents, 'tipCents', errors),
    discountCents: integerCentsOrNull(raw.discountCents, 'discountCents', errors),
    items,
    fieldEvidence,
    unresolvedFields: Array.isArray(raw.unresolvedFields)
      ? raw.unresolvedFields.map((v) => String(v).slice(0, 40)).slice(0, MAX_UNRESOLVED)
      : [],
    warnings: Array.isArray(raw.warnings)
      ? raw.warnings.map((v) => String(v).slice(0, 120)).slice(0, MAX_WARNINGS)
      : [],
  };

  if (errors.includes('invalid-json-shape') || errors.includes('unexpected-executable-actions')) {
    return { ok: false, errors, value: null };
  }
  const blocking = errors.filter((e) =>
    e === 'unbounded-items'
    || e === 'unrecognized-category-ref'
    || e === 'invalid-evidence-ref'
    || e.startsWith('invalid-item')
    || e.startsWith('invalid-amount')
    || e === 'unsupported-item-kind'
  );
  if (blocking.length) {
    return { ok: false, errors, value: null };
  }
  return { ok: errors.length === 0, errors, value };
}

module.exports = {
  ITEM_KINDS,
  validateReceiptExtractResponse,
};
