# Noe Provider Replay Fixture Format (`FORMAT.md`)

> **Owner:** Packet `T01` (see `OWNERS.toml`).
> **Scope:** Recorded provider wire-protocol fixtures under `tests/Noe.ReplayTests/Fixtures/<Harness>/` backing the 7-entry Harness Parity Matrix (`plan.md` §13, packets `T01`–`T06`).

---

## 1. Directory Layout & Harness Identifiers

All replay fixtures live under `tests/Noe.ReplayTests/Fixtures/` grouped by harness directory:

| Directory | Canonical `harness` value(s) | Parity Packet | Protocol(s) |
|---|---|---|---|
| `DirectApi/` | `direct-api` | `T01` | `openai.chat-completions-sse`, `openai.responses-stateless-sse`, `direct-api.sse-transcript` |
| `OpenCode/` | `opencode`, `opencode-v1`, `opencode-v2` | `T02` | `opencode.http-probe`, `opencode-v1.sdk-sse`, `opencode2-http.sse` |
| `Codex/` | `codex` | `T03` | `codex.app-server` |
| `Claude/` | `claude` *(owned by `F05` / `T04`)* | `T04` | `claude.stream-json` |
| `Antigravity/` | `antigravity` | `T05` | `acp.ndjson-jsonrpc`, `antigravity.connect-rpc` |
| `Pi/` | `pi` | `T06` | `pi.rpc-jsonl` |

**Rules:**
1. Only `.json` and `.jsonl` files are discovered as fixtures. Documentation files (such as `FORMAT.md`) are ignored by the loader.
2. Discovery is deterministic: fixtures are enumerated recursively and sorted lexicographically by forward-slash relative path (`StringComparer.Ordinal`).
3. `FixtureLoader` locates the fixtures root by walking up from `AppContext.BaseDirectory` (falling back to `Directory.GetCurrentDirectory()`) until `Noe.slnx` is found, then resolving `tests/Noe.ReplayTests/Fixtures`. Fixtures do not require `.csproj` `CopyToOutputDirectory` entries.
4. Every fixture MUST be UTF-8 encoded without BOM and use LF (`\n`) line endings.

---

## 2. Supported File Shapes

### 2.1 Streaming Transcript (`.jsonl`)

Used for bidirectional wire transcripts (JSON-RPC, ACP, Pi RPC, OpenCode HTTP/SSE sessions, multi-turn Direct API transcripts).

- Each non-empty line is a standalone JSON object (LF-delimited). Blank lines are forbidden except for a single optional trailing newline.
- **Line 1** MUST be a `transcript_start` header record:

```json
{
  "type": "transcript_start",
  "schemaVersion": 1,
  "harness": "codex",
  "protocol": "codex.app-server",
  "version": "0.163.5",
  "scenario": "async_compaction_table_threshold",
  "parityIds": ["T03"],
  "metadata": {
    "description": "Human-readable scenario description"
  }
}
```

- **Lines 2..N** MUST be replay entry records (at least 1 entry is required). Valid `type` values:
  1. `expect_outbound` — Frame sent by the Noe adapter to the provider:
     ```json
     { "type": "expect_outbound", "label": "turn/steer", "frame": { "...": "..." } }
     ```
     - `label`: optional non-empty string (recommended for diagnostics).
     - `frame`: required JSON value (typically an object).
  2. `emit_inbound` — Frame emitted by the provider back to the Noe adapter:
     ```json
     { "type": "emit_inbound", "label": "turn/completed", "frame": { "...": "..." }, "afterMs": 10 }
     ```
     - `label`: optional non-empty string.
     - `frame`: required JSON value.
     - `afterMs`: optional non-negative integer delay in milliseconds.
  3. `runtime_exit` — Terminal lifecycle record for the provider process/session:
     ```json
     { "type": "runtime_exit", "status": "success", "exitCode": 0 }
     ```
     - `status`: required; one of `"success"`, `"error"`, `"cancelled"`.
     - `exitCode`: optional integer exit code.
     - `error`: optional JSON value describing an error exit.

### 2.2 Structured Fixture Document (`.json`)

Used for HTTP request/response exchanges, version/readiness probe matrices, or compact single-file transcripts.

Every `.json` fixture MUST be a JSON object with these required envelope fields:

| Field | Type | Required | Constraints |
|---|---|---|---|
| `schemaVersion` | integer | Yes | Must equal `1` |
| `kind` | string | Yes | One of `"transcript"`, `"http_exchange"`, `"http_probe"` |
| `harness` | string | Yes | Canonical harness identifier from §1 |
| `protocol` | string | Yes | Non-empty protocol identifier |
| `version` | string | Yes | Non-empty recorded CLI/API/spec version |
| `scenario` | string | Yes | Non-empty `snake_case` scenario identifier (unique within its harness) |
| `parityIds` | string[] | Yes | Non-empty array matching `^T\d{2}$` (e.g. `["T01"]`) |
| `metadata` | object | No | Optional free-form object (description, capturedAt, notes) |

Kind-specific required payload fields:

#### `kind = "transcript"`
- `entries`: non-empty JSON array of replay entry objects (`expect_outbound`, `emit_inbound`, `runtime_exit`), identical in schema to `.jsonl` lines 2..N.

#### `kind = "http_exchange"`
- `exchanges`: non-empty JSON array of recorded HTTP request/response turns:
  ```json
  {
    "label": "cold-prefix-parallel-tools",
    "request": {
      "method": "POST",
      "path": "/v1/chat/completions",
      "headers": { "content-type": "application/json" },
      "query": {},
      "body": { "model": "deepseek-v4.1-flash-1214", "stream": true }
    },
    "response": {
      "status": 200,
      "contentType": "text/event-stream",
      "headers": { "x-request-id": "req_01" },
      "sseFrames": [
        { "data": { "id": "chatcmpl_01", "choices": [] } },
        { "data": "[DONE]" }
      ]
    }
  }
  ```
  - `label`: required non-empty string.
  - `request`: required object with `method` (uppercase HTTP verb) and `path` (starts with `/`). Optional `headers` (object of strings), `query` (object of strings), `body` (any JSON value).
  - `response`: required object with integer `status` (`100`–`599`), optional `contentType`, optional `headers` (object of strings), and at least one of `body` (JSON value or raw string) or `sseFrames` (non-empty array of `{ "event"?: string, "id"?: string, "data": <json|string> }`) — except for `204` / `304` or explicit empty-body responses where `body: ""` is provided.

#### `kind = "http_probe"`
- `cases`: non-empty JSON array of probe test vectors:
  ```json
  {
    "name": "v2_api_info_valid",
    "request": { "method": "GET", "path": "/api/info" },
    "response": {
      "status": 200,
      "contentType": "application/json",
      "body": "{\"version\":\"2.0.18\",\"pid\":2393556}"
    },
    "expected": { "classification": "v2", "version": "2.0.18" }
  }
  ```
  - `name`: required non-empty string (unique within the fixture).
  - `request`: required object with `method` and `path` (starts with `/`).
  - `response`: required object with integer `status` (`100`–`599`), optional `contentType`, optional `headers`, and `body` (string or JSON value).
  - `expected`: required JSON object stating the expected classification/outcome.

---

## 3. Placeholders, Redaction & Secret Hygiene

1. **Standard replay placeholders** (compatible with `t3code` replay conventions):
   - `<workspace>` or `<work>`: substituted with the test's temporary workspace directory.
   - `<any>`: wildcard match for non-deterministic fields (timestamps, ephemeral IDs, runtime instructions).
   - `<string>`: matches any non-empty string.
   - `<timestamp>`: matches an ISO-8601 timestamp or Unix epoch integer.
2. **Zero real secrets.** Fixtures MUST NOT contain live API keys, OAuth tokens, passwords, session cookies, or personal emails/hosts. Use clearly synthetic tokens such as `sk-replay-redacted`, `replay-password`, `http://127.0.0.1:48771`, or `https://api.replay.invalid`.
3. **Directory-harness alignment.** A fixture placed in `Fixtures/<Dir>/` MUST use a `harness` value registered for `<Dir>` in §1.
4. **Scenario uniqueness.** Within any harness directory, every fixture MUST have a unique `scenario` name.

---

## 4. Promotion Rule

Per `plan.md` §13: any vendor CLI or API version bump in `docker/manifest/toolchain.lock.json` MUST pass all replay fixtures for that harness (`dotnet test tests/Noe.ReplayTests/Noe.ReplayTests.csproj`) and update or add fixtures for any wire-protocol change before promotion.
