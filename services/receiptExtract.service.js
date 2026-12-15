'use strict';

const { RECEIPT_EXTRACT_SYSTEM_PROMPT } = require('./receiptExtract.prompt');
const { minimizeReceiptExtractRequest } = require('./receiptExtract.sanitize');
const { validateReceiptExtractResponse } = require('./receiptExtract.validate');
const {
  VISUAL_EVIDENCE_IDS,
  peelImageFromBody,
  sanitizeReceiptImage,
  isVisionUnsupportedError,
  receiptExtractVisionDeployment,
} = require('./receiptExtract.image');

const MAX_PAYLOAD_BYTES = Number(process.env.RECEIPT_EXTRACT_MAX_BYTES) || 24000;
const MAX_TOKENS = Number(process.env.RECEIPT_EXTRACT_MAX_TOKENS) || 900;
const AZURE_TIMEOUT_MS = Number(process.env.RECEIPT_EXTRACT_AZURE_TIMEOUT_MS) || 10000;
const VISION_TIMEOUT_MS = Number(process.env.RECEIPT_EXTRACT_VISION_AZURE_TIMEOUT_MS) || 20000;
const VISION_MAX_TOKENS = Number(process.env.RECEIPT_EXTRACT_VISION_MAX_TOKENS) || 1200;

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

function refsAreVisual(refs) {
  return (refs || []).some((id) => VISUAL_EVIDENCE_IDS.includes(String(id)));
}

function evidenceSupportsCents(linesById, refs, cents, hasImage) {
  if (cents === null || cents === undefined) {
    return true;
  }
  if (hasImage && refsAreVisual(refs)) {
    return true;
  }
  const tokens = moneyTokensForCents(cents);
  const texts = (refs || []).map((id) => (linesById.get(id) || '')).join(' ');
  return tokens.some((token) => token && texts.includes(token));
}

function stripUnsupportedMoney(validated, request) {
  const linesById = new Map((request.ocrLines || []).map((line) => [line.id, line.text]));
  const hasImage = request && request.hasImage === true;
  const warnings = Array.isArray(validated.warnings) ? validated.warnings.slice() : [];
  const items = [];
  for (const item of validated.items || []) {
    const refs = item.evidenceRefs || [];
    let unit = item.unitAmountCents;
    let ext = item.extendedAmountCents;
    if (item.priceSource === 'estimated') {
      warnings.push('estimated-price-rejected');
      continue;
    }
    if (!evidenceSupportsCents(linesById, refs, unit, hasImage)) {
      warnings.push('unsupported-unit-price');
      unit = null;
    }
    if (!evidenceSupportsCents(linesById, refs, ext, hasImage)) {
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
    if (cents !== null && !evidenceSupportsCents(linesById, refs, cents, hasImage)) {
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

function buildExtractMessages(request, image) {
  const system = { role: 'system', content: RECEIPT_EXTRACT_SYSTEM_PROMPT };
  const json = JSON.stringify(request);
  if (!image) {
    return [system, { role: 'user', content: json }];
  }
  return [
    system,
    {
      role: 'user',
      content: [
        { type: 'text', text: json },
        {
          type: 'image_url',
          image_url: {
            url: `data:${image.mimeType};base64,${image.data}`,
            detail: 'high',
          },
        },
      ],
    },
  ];
}

function mapAzureFailure(err) {
  const error = new Error('Azure receipt extraction failed');
  error.code = err && err.code === 'ECONNABORTED' ? 'TIMEOUT' : 'AZURE_FAILURE';
  error.status = error.code === 'TIMEOUT' ? 504 : 502;
  error.cause = err;
  return error;
}

function azureOptions({ vision, requestId }) {
  return {
    tools: null,
    tool_choice: undefined,
    temperature: 0,
    max_tokens: vision ? VISION_MAX_TOKENS : MAX_TOKENS,
    timeout: vision ? VISION_TIMEOUT_MS : AZURE_TIMEOUT_MS,
    response_format: { type: 'json_object' },
    requestId: requestId || null,
    deployment: vision ? receiptExtractVisionDeployment() : undefined,
  };
}

async function queryExtractAzure(queryAzure, request, image, requestId) {
  const vision = !!image;
  try {
    return {
      azure: await queryAzure(buildExtractMessages(request, image), azureOptions({ vision, requestId })),
      usedVision: vision,
      fallback: null,
    };
  } catch (err) {
    if (vision && isVisionUnsupportedError(err)) {
      try {
        const azure = await queryAzure(
          buildExtractMessages(request, null),
          azureOptions({ vision: false, requestId })
        );
        return { azure, usedVision: false, fallback: 'vision-unavailable-text-fallback' };
      } catch (fallbackErr) {
        throw mapAzureFailure(fallbackErr);
      }
    }
    throw mapAzureFailure(err);
  }
}

async function extractReceiptAdvisory(body, deps = {}) {
  const queryAzure = deps.queryAzure;
  if (typeof queryAzure !== 'function') {
    const error = new Error('Azure query function missing');
    error.code = 'AZURE_UNAVAILABLE';
    error.status = 503;
    throw error;
  }

  const { jsonBody, imageRaw } = peelImageFromBody(body);
  const rawSize = Buffer.byteLength(JSON.stringify(jsonBody || {}), 'utf8');
  if (rawSize > MAX_PAYLOAD_BYTES) {
    const error = new Error('Request too large');
    error.code = 'PAYLOAD_TOO_LARGE';
    error.status = 413;
    throw error;
  }

  const minimized = minimizeReceiptExtractRequest(jsonBody);
  if (minimized.skipAi) {
    const error = new Error('Receipt text could not be safely minimized');
    error.code = 'SENSITIVE_CONTENT';
    error.status = 422;
    throw error;
  }
  const request = minimized.payload;
  const sanitizedImage = sanitizeReceiptImage(imageRaw, deps.env || process.env);
  const image = sanitizedImage.image;
  if (image) {
    request.hasImage = true;
  }
  if (!request.ocrLines.length && !image) {
    const error = new Error('No OCR lines to interpret');
    error.code = 'INVALID_REQUEST';
    error.status = 400;
    throw error;
  }

  const started = Date.now();
  const queried = await queryExtractAzure(queryAzure, request, image, deps.requestId || null);
  const azure = queried.azure;

  const usage = azure && azure.usage ? azure.usage : null;
  if (typeof deps.recordUsage === 'function') {
    try {
      deps.recordUsage(Date.now() - started, usage);
    } catch (_e) { /* never log receipt text or images */ }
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

  const extraction = stripUnsupportedMoney(validated.value, request);
  const extraWarnings = [];
  if (queried.fallback) {
    extraWarnings.push(queried.fallback);
  }
  if (!image && sanitizedImage.reason && sanitizedImage.reason !== 'absent') {
    extraWarnings.push(`${sanitizedImage.reason}-text-fallback`);
  }
  if (extraWarnings.length) {
    extraction.warnings = [...new Set((extraction.warnings || []).concat(extraWarnings))].slice(0, 12);
  }

  return {
    extraction,
    usage,
    durationMs: Date.now() - started,
    lineCount: request.ocrLines.length,
    categoryCount: request.eligibleCategories.length,
    usedVision: queried.usedVision === true,
  };
}

module.exports = {
  MAX_PAYLOAD_BYTES,
  extractReceiptAdvisory,
  stripUnsupportedMoney,
  evidenceSupportsCents,
};
