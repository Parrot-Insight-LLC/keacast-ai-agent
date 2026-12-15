'use strict';

const VISUAL_EVIDENCE_IDS = Object.freeze(['IMG', 'visual']);
const ALLOWED_MIME = new Set(['image/jpeg', 'image/jpg', 'image/png', 'image/webp']);
const MAX_IMAGE_BYTES = Number(process.env.RECEIPT_EXTRACT_MAX_IMAGE_BYTES) || 400000;

function isReceiptExtractVisionEnabled(env = process.env) {
  return env.RECEIPT_EXTRACT_VISION_ENABLED === 'true';
}

function receiptExtractVisionDeployment(env = process.env) {
  const named = String(env.RECEIPT_EXTRACT_VISION_DEPLOYMENT || '').trim();
  return named || undefined;
}

function looksLikeJpeg(buf) {
  return buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff;
}

function looksLikePng(buf) {
  return buf.length >= 8
    && buf[0] === 0x89
    && buf[1] === 0x50
    && buf[2] === 0x4e
    && buf[3] === 0x47;
}

function looksLikeWebp(buf) {
  return buf.length >= 12
    && buf.toString('ascii', 0, 4) === 'RIFF'
    && buf.toString('ascii', 8, 12) === 'WEBP';
}

function peelImageFromBody(body) {
  const raw = body && typeof body === 'object' ? body : {};
  const imageRaw = raw.image || raw.receiptImage || null;
  const jsonBody = { ...raw };
  delete jsonBody.image;
  delete jsonBody.receiptImage;
  return { jsonBody, imageRaw };
}

function sanitizeReceiptImage(raw, env = process.env) {
  if (!raw || typeof raw !== 'object') {
    return { image: null, reason: 'absent' };
  }
  if (!isReceiptExtractVisionEnabled(env)) {
    return { image: null, reason: 'vision-disabled' };
  }
  const mimeRaw = String(raw.mimeType || raw.mime || '').toLowerCase();
  const mime = mimeRaw === 'image/jpg' ? 'image/jpeg' : mimeRaw;
  if (!ALLOWED_MIME.has(mime)) {
    return { image: null, reason: 'unsupported-mime' };
  }
  let data = String(raw.data || '').replace(/\s+/g, '');
  data = data.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, '');
  if (!data) {
    return { image: null, reason: 'empty' };
  }
  if (data.length > MAX_IMAGE_BYTES * 2) {
    return { image: null, reason: 'too-large' };
  }
  let buf;
  try {
    buf = Buffer.from(data, 'base64');
  } catch (_e) {
    return { image: null, reason: 'invalid-base64' };
  }
  if (!buf.length || buf.length > MAX_IMAGE_BYTES) {
    return { image: null, reason: 'too-large' };
  }
  const magicOk = (mime === 'image/jpeg' && looksLikeJpeg(buf))
    || (mime === 'image/png' && looksLikePng(buf))
    || (mime === 'image/webp' && looksLikeWebp(buf));
  if (!magicOk) {
    return { image: null, reason: 'magic-mismatch' };
  }
  return {
    image: { mimeType: mime, data },
    reason: null,
  };
}

function isVisionUnsupportedError(err) {
  const nested = err && err.cause ? err.cause : err;
  const status = (nested && nested.response && nested.response.status)
    || err.azureStatus
    || err.status;
  const data = nested && nested.response ? nested.response.data : null;
  const text = typeof data === 'string' ? data : JSON.stringify(data || (err && err.message) || '');
  return status === 400 && /image|vision|content part|unsupported|invalid.*message|does not support/i.test(text);
}

module.exports = {
  VISUAL_EVIDENCE_IDS,
  MAX_IMAGE_BYTES,
  ALLOWED_MIME,
  isReceiptExtractVisionEnabled,
  receiptExtractVisionDeployment,
  peelImageFromBody,
  sanitizeReceiptImage,
  isVisionUnsupportedError,
};
