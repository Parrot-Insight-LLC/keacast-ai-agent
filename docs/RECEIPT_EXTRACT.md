# Advisory receipt extraction (`POST /api/agent/receipt/extract`)

Dedicated, non-conversational receipt interpreter. Advisory JSON only. No transaction
write tools, conversation history, Redis receipt cache, or image/PDF/DOCX bytes.

## Endpoint

`POST /api/agent/receipt/extract`

- `cashflowAuth()` is required (same JWT as `/api/agent/chat`).
- `sensitiveLimiter` applies in `app.js`.
- Per-user Redis quota: `RECEIPT_EXTRACT_DAILY_LIMIT` (default 20) and
  `RECEIPT_EXTRACT_CONCURRENT_LIMIT` (default 1). Quota keys store counts only.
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
It does not log OCR text, merchant names, amounts, or response bodies.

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
```

Do not enable this on the production Azure App Service until a separate owner rollout.
The frontend must not point experimental receipt calls at the production `aiEndpoint`.

Dollar-cost Azure budget caps are **not** enforced here. Configure Azure quotas separately.

## Privacy

Redaction is conservative and **not** a guarantee that all personal information is removed.
If a PAN-like value remains after minimization, the request is rejected (`SENSITIVE_CONTENT`)
and local extraction is preserved. Pino redacts `req.body.ocrLines` / `localExtraction`.

## Tests

`npm test` includes `tests/receiptExtract.test.js` (mocked Azure, no paid inference).
