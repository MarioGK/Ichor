# F03 Recorded HTTP Contract Fixtures

Deterministic HTTP/JSON contract fixtures for **Agent 37** (`agent37_*.json`, 23 files) and **NetBird** (`netbird_*.json`, 11 files), consumed by `S01`, `S02`, `S04a`, `S04b`, `S05`, `S08`, and `N07` unit/contract tests.

## Provenance

- **Host environment:** `AGENT37_API_KEY` was unset and `netbird` CLI was not installed when `F03` ran; therefore every fixture sets `"live_captured": false` and was verified against first-party Agent 37 API documentation (`agent37.com/docs/llms-full.txt`) and NetBird's OpenAPI specification (`netbirdio/netbird/shared/management/http/api/openapi.yml`).
- Live cloud capture/diffing runs in opt-in `T12` once credentials are supplied.
- No real API keys, tokens, or account identifiers appear anywhere in these files.

## Common JSON Envelope

Single-exchange fixtures follow:

```json
{
  "fixture_id": "agent37_create_201",
  "provider": "agent37 | netbird",
  "plane": "management | sandbox_guest | guest_transport | webhook",
  "recorded_from": "spec-verified-2026-12-18 | openapi-verified-2026-12-18",
  "live_captured": false,
  "description": "...",
  "request": { "method": "...", "url": "...", "headers": {}, "body": {} },
  "response": { "status": 200, "headers": {}, "body": {} },
  "contract_assertions": {}
}
```

Multi-step fixtures (`agent37_template_builds_flow.json`, `agent37_usage_200.json`, `agent37_webhook_instance_status_updated.json`) group related exchanges under named fields (`steps`, `deliveries`, etc.) with the same `request`/`response` shape.

## Standard Webhooks Signing Vector (`agent37_webhook_instance_status_updated.json`)

- Test secret: `whsec_d1nb6Dba8Dr2G0T7jrkPDFKAC3lvg2LhafAQtDpjafk=` (base64 of `SHA256("noe-f03-test-webhook-secret-v1")`).
- Each delivery includes `raw_body` (compact UTF-8 JSON) and a real `webhook-signature` computed as:
  `v1,` + `Base64(HMAC-SHA256(Base64Decode(secret_without_whsec_), "{webhook-id}.{webhook-timestamp}.{raw_body}"))`.
- Unit tests in `S01`/`S02` can verify their Standard Webhooks implementation directly against `raw_body`, `headers`, and `test_signing_secret`.

See [F03-agent37-netbird.md](../../../docs/spikes/F03-agent37-netbird.md) for the complete contract report and fixture index.
