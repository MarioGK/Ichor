# Which T3 endpoint Ichor uses

Source evidence comes from the bundled JavaScript in the installed Linux T3
`0.1.19-nightly.20261226.6833` executable. These are source observations.
Live availability, timings and recovery require the runs below.

* `cli.mcp.url` checks the running server descriptor and prints
  `{url,connect}`. The direct branch uses the runtime origin plus `/mcp`.
  The Connect branch builds an HTTPS tunnel URL. Ichor runs beside T3 on
  each target and accepts only loopback HTTP(S), an optional local path
  prefix and a final `/mcp`. The shared Bash fragment also accepts the
  older URL-only object. Unknown fields, Connect, credentials in the URL,
  queries, fragments, bad ports and upstream routes fail with `@err url`.
  A host advertising only a public or private network address remains
  unverified and is skipped. No alternate origin is guessed.
* `McpGateway` uses `/mcp/up/` for configured upstream servers. Its
  `mcp-gateway.refused` branches check a caller credential, routing and
  thread permission. A command server or signed-in HTTP upstream supplies
  its own tools. This route is incompatible as a drop-in orchestration
  endpoint. Never send Ichor's bearer to it or enumerate unrelated servers.
* `src/agent-workshop.ts` checks runtime metadata, matching executable,
  discovery and reachability by HEAD. That check proves neither tool
  availability nor authorization. `src/t3.ts` selects the running version
  when installed. The ordinary CLI remains a separate contract even where
  T3 internally uses MCP (`t3-thread-cli` in the bundle).

## Operation matrix

“Exercised” requires a successful matching response in a captured run.
“Advertised” requires an entry in that run's complete paginated list for
that scope. A hidden tool may still exist under another scope. The bundle
contains the attachment, thread and project names below, with no matching
`t3_usage_limits` literal. No live results are assumed.

| Operation | Interface and expected shape | Evidence to collect |
|---|---|---|
| Catalog | `orchestrator_capabilities({search?:string})` returns `providers[]`, models and omitted counts | Probe exercises empty arguments. Catalog timing exercises searches when models are omitted. |
| Find project | `t3_project_list({limit:number,cursor?:number})` returns `projects[]`, optional numeric next cursor | Probe exercises limit 1. Production matches the local root in pages of 50. |
| Prepare file | `t3_attachment_prepare_upload({upload:{type:"file",name,mimeType,sizeBytes}})` returns attachment ID and upload URL or relative URL | Advertisement only. Existing read + operate path stays. |
| Upload bytes | Separate authenticated HTTP POST with the file MIME type to the prepared URL | Incompatible with JSON-RPC tool submission. Unverified by this probe. |
| Launch | `t3_thread_launch` with title, message, attachments, modelSelection, clientRequestId and either scratch or projectId with optional workspaceStrategy | Advertisement only. No launch. |
| Send | `t3_thread_send_attachments` with threadId, message, attachments and clientRequestId. Entries contain type, id, name, mimeType, sizeBytes. | Advertisement only. Plain `t3_thread_send` equivalence unverified. Never replay a write after a lost reply. |
| Limits | `t3 usage limits` returns accounts with driver and limits.windows containing id, usedPercent and optional resetsAt | Preserve CLI. Probe checks candidate names only. Catalog reads limits best effort. |
| Ordinary CLI | `project add` takes path and title. `thread list --project`, `show ID --messages N`, `configure ID`, `start PATH -`, `send ID -` use JSON output. `settle ID` and `unsettle ID` use exit status. | Project create, thread list/read/configure/launch/send/organize are candidates only. CLI path matching, stdin, model options, worktree flags, result and error semantics remain unverified over MCP. |

## Read-only reproduction

Run on the target under its existing T3 account. Keep shell tracing and
HTTP debug logging off. No listener, setup, pairing or persistent token is
needed. From the candidate checkout run

```sh
bun deploy/tests/mcp-gateway.ts
bun deploy/mcp-gateway.ts --read 5 --interrupt
```

The first command uses only a temporary loopback fixture. The second
compares anonymous initialize with a five-minute `mcp-client` session
scoped only to `orchestration:read`. Record the actual anonymous HTTP
status or RPC error. Anonymous initialization alone proves no tool access.
The probe sends JSON-RPC 2.0 via Streamable HTTP POST, requests 2025-06-18,
sends initialized without an ID and echoes the negotiated protocol and
session header when present. It follows opaque tool cursors and reports
allowlisted top-level schema fields only. Unknown fields, descriptions,
defaults and unrelated names are omitted. A missing field in a composed
schema is inconclusive.

Keep the sanitized JSON lines, command, exit code and target runtime
version. Check HTTP status, JSON/SSE framing, matching IDs, content versus
structuredContent, expected arrays and every timed read. A 202 notification
can have an empty body. With interruption the client discards one capability
response at headers, clears session state, initializes again and requires
a fresh successful read. This simulates client cancellation even if a small
response already arrived. It does not prove a server restart. The fixture
also delays a read beyond its deadline and checks single submission,
failure and revocation. The live deadline defaults to 15000 ms per POST
and can be set with `ICHOR_MCP_TIMEOUT_MS`. After a timeout rerun the same
read command for a fresh session. Require `revoked:true` after issuance.
An uncatchable process kill leaves the five-minute expiry as the backstop.
Never collect raw headers, response bodies, session identifiers or account
and project details.

## Same catalog operation before and after

Use two prepared checkouts with dependencies available on the same host.
Run this block unchanged from each checkout, alternating order on a second
pass. The temporary Ichor home holds only the local benchmark cache.
The existing T3 home and login shell must select the same local runtime on
both passes. Verify direct loopback discovery with the probe first, since
the baseline predates the stricter validation.

```bash
(
  set -eu
  git rev-parse HEAD
  export ICHOR_HOME="$(mktemp -d)"
  trap 'rm -rf -- "$ICHOR_HOME"' EXIT
  export TS_KEY="" TS_KEY_FILE="" ICHOR_EMPTY=1
  bun -e '
    const store = await import("./src/store.ts")
    const catalog = await import("./src/catalog.ts")
    store.save("server", { id: "local", ssh: null, on: true })
    for (let i = 0; i < 6; i++) {
      const start = performance.now()
      const list = await catalog.refreshModels()
      const ms = Math.round(performance.now() - start)
      const server = list.servers[0]
      console.log(JSON.stringify({ i, ms, ok: server?.ok, models: list.models.length, more: server?.more }))
      if (list.servers.length !== 1 || !server?.ok) process.exit(1)
    }
  '
)
```

Report the first sample separately and compare the five warm samples and
their medians with matching model and omission counts. Include failures.
These times include shell startup, auth, discovery, catalog queries,
limits, cleanup, parsing and cache updates. Probe POST times alone cannot
establish an end-to-end improvement.
