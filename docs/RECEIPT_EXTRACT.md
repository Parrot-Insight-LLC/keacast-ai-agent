# Advisory receipt extraction (`POST /api/agent/receipt/extract`)

Dedicated, non-conversational receipt interpreter. Advisory JSON only. No transaction
write tools, conversation history, or Redis receipt cache. Optional bounded receipt
image analysis is fail-closed behind `RECEIPT_EXTRACT_VISION_ENABLED`.

## Endpoint

`POST /api/agent/receipt/extract`

- `cashflowAuth()` is required (same JWT as `/api/agent/chat`).
- `sensitiveLimiter` applies in `app.js`.
- Per-user Redis quota: `RECEIPT_EXTRACT_DAILY_LIMIT` (default 20) and
  `RECEIPT_EXTRACT_CONCURRENT_LIMIT` (default 1). Keys are
  `receipt-extract:quota:${userId}:${UTC-date}` and
  `receipt-extract:inflight:${userId}`. Counts only. Missing Redis fails closed
  (`RATE_LIMIT_UNAVAILABLE` 503). Daily 429 includes `limitKind: "daily"`,
  `resetAt` (next UTC midnight ISO), and `retryAfterSeconds`. Concurrent 429
  rolls back the daily increment. Conversational `/chat` does not share these
  keys. Azure provider throttling is a different error path.
- Fail-closed unless `RECEIPT_EXTRACT_ENABLED=true`.
- Server-side entitlement: parameterized
  `SELECT subscription_level, subscription_status, subscription_source FROM users WHERE idusers = ?`.
  Default minimum is KeaPrime (`RECEIPT_EXTRACT_MIN_LEVEL=3`). Query failure → 503
  `ENTITLEMENT_UNAVAILABLE` (no Azure call).

## Azure call

Uses existing `queryAzureOpenAI` with `tools: null`, `response_format: { type: json_object }`,
`temperature: 0`, bounded `max_tokens` / axios timeout. JSON Schema structured output is
**not** assumed. The conversational controller is not used.

Token telemetry logs `prompt_tokens` / `completion_tokens` / `total_tokens` and duration.
It does not log OCR text, merchant names, amounts, image bytes, or response bodies.
Successful HTTP 200 responses include a sibling `meta` object with `durationMs`,
`usedVision`, `processingMode` (`text` | `vision` | `text-fallback`), and token
counts. Meta never includes deployment names, OCR text, or extraction bodies.

### Vision (optional, fail-closed)

`RECEIPT_EXTRACT_VISION_ENABLED` defaults to unset/false. When true **and** the client
sends one validated jpeg/png/webp (magic-byte checked, default 400 KB decoded cap),
the Azure user message includes a single `image_url` content part plus the sanitized
JSON (OCR lines, local extraction, shopping-list entries, categories, unresolved
fields). Conversational `AZURE_OPENAI_DEPLOYMENT` is **not** changed.

Set `RECEIPT_EXTRACT_VISION_DEPLOYMENT` to a vision-capable chat-completions
deployment (`gpt-4o`, `gpt-4.1`, `gpt-4o-mini`, or equivalent). Required Azure
capabilities:

- Chat Completions `image_url` content parts
- `response_format: { type: "json_object" }`
- API version **2024-08-01-preview** or later preferred (`2024-02-15-preview` in
  `deployment.env.example` is **not** sufficient for vision + json_object)

If the vision deployment rejects the image (HTTP 400 vision/unsupported), the
service retries **once** as text-only on the default chat deployment and adds
`vision-unavailable-text-fallback`. Empty OCR is allowed only when a validated
image is present. Visual evidence refs are `IMG` / `visual`. Estimated prices
(`priceSource: estimated`) are dropped and are not treated as receipt amounts.

Confirm Azure resource data-retention / abuse-monitoring settings before enabling
live receipt photographs. Images are not persisted by this service.

## Environment (development only)

```
RECEIPT_EXTRACT_ENABLED=false
RECEIPT_EXTRACT_MIN_LEVEL=3
RECEIPT_EXTRACT_DAILY_LIMIT=20
RECEIPT_EXTRACT_CONCURRENT_LIMIT=1
RECEIPT_EXTRACT_MAX_BYTES=24000
RECEIPT_EXTRACT_MAX_TOKENS=900
RECEIPT_EXTRACT_AZURE_TIMEOUT_MS=10000
RECEIPT_EXTRACT_DEADLINE_MS=12000
RECEIPT_EXTRACT_VISION_ENABLED=false
RECEIPT_EXTRACT_VISION_DEPLOYMENT=
RECEIPT_EXTRACT_MAX_IMAGE_BYTES=400000
RECEIPT_EXTRACT_VISION_AZURE_TIMEOUT_MS=20000
RECEIPT_EXTRACT_VISION_DEADLINE_MS=25000
RECEIPT_EXTRACT_VISION_MAX_TOKENS=1200
```

Fail-closed unless `RECEIPT_EXTRACT_ENABLED=true`. Enabling this on the production
Azure App Service is a separate owner rollout. Vision is a second owner rollout.
The frontend may route extract to the environment `aiEndpoint` when
`receiptAi.endpoint` is empty; an unconfigured or disabled Agent still leaves
local OCR intact.

JSON payload size is measured **without** image bytes (24 KB). Images are bounded
separately. Express already accepts JSON bodies up to 10 MB.

Dollar-cost Azure budget caps are **not** enforced here. Configure Azure quotas separately.

## Privacy

Redaction is conservative and **not** a guarantee that all personal information is removed.
If a PAN-like value remains after minimization, the request is rejected (`SENSITIVE_CONTENT`)
and local extraction is preserved — the photograph is not sent. Pino redacts
`req.body.ocrLines` / `localExtraction` / `shoppingListItems` / `image`.

Canvas re-encoding on the client strips EXIF. Residual PAN printed on a photograph
cannot be guaranteed redacted; do not enable vision until retention and privacy
are owner-approved.

## Tests

`npm test` includes `tests/receiptExtract.test.js` (mocked Azure, no paid inference).
