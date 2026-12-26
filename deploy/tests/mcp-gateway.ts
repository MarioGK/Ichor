import { strict as assert } from "node:assert"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { mcpEndpointScript } from "../../src/t3-mcp.ts"

const root = mkdtempSync("/tmp/ichor-mcp-")
const env = { HOME: root, T3CODE_HOME: root, PATH: root + ":" + process.env.PATH, T3: root + "/t3", NO_PROXY: "*" }
const secret = "private-canary"
const cap = "orchestrator_capabilities"
const project = "t3_project_list"
let mode = "", sessions = 0, ready = false
const calls: string[] = []
const ids = new Set<number>()
const server = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const rpc = await req.json() as { id?: number; method: string; params?: { cursor?: string; name?: string; arguments?: unknown; protocolVersion?: string } }
    const { method, id, params } = rpc
    const auth = req.headers.get("authorization")
    const session = req.headers.get("mcp-session-id")
    const bad = () => new Response(secret, { status: 400 })
    if (req.method !== "POST" || new URL(req.url).pathname !== "/mcp" || !req.headers.get("accept")?.includes("text/event-stream")) return bad()
    if (method !== "notifications/initialized") {
      if (typeof id !== "number" || ids.has(id)) return bad()
      ids.add(id)
    } else if (id !== undefined) return bad()
    const json = (result: object, headers = {}) => Response.json({ jsonrpc: "2.0", id, result }, { headers })
    if (!auth) {
      if (method !== "initialize" || session) return bad()
      calls.push("anonymous")
      return new Response(secret, { status: 401 })
    }
    if (auth !== "Bearer private-canary-token") return bad()
    if (method === "initialize") {
      if (session || params?.protocolVersion !== "2025-06-18") return bad()
      ready = false
      calls.push("init")
      sessions++
      return json({ protocolVersion: "2025-06-18", capabilities: { tools: {} } },
        mode === "stateless" ? {} : { "Mcp-Session-Id": secret + sessions })
    }
    if (session !== (mode === "stateless" ? null : secret + sessions) || req.headers.get("mcp-protocol-version") !== "2025-06-18") return bad()
    if (method === "notifications/initialized") {
      ready = true
      calls.push("ready")
      return new Response(null, { status: 202 })
    }
    if (!ready) return bad()
    if (method === "tools/list") {
      if (!params?.cursor) {
        calls.push("first")
        return json({ tools: [{ name: cap }, { name: secret }], nextCursor: secret })
      }
      if (params.cursor !== secret) return bad()
      calls.push("last")
      return json({ tools: [{ name: project }, { name: "t3_thread_launch",
        inputSchema: { properties: { message: { type: "string", description: secret }, [secret]: {} }, required: ["message"] } }] })
    }
    if (method !== "tools/call") return bad()
    if (params?.name === project && JSON.stringify(params.arguments) === '{"limit":1}') {
      calls.push("project")
      return json({ structuredContent: { projects: [{ title: secret }] } })
    }
    if (params?.name !== cap || JSON.stringify(params.arguments) !== "{}") return bad()
    calls.push("read")
    if (mode === "timeout") await Bun.sleep(600)
    if (mode === "rpc") return Response.json({ jsonrpc: "2.0", id, error: { code: -32603, message: secret } })
    if (mode === "tool") return json({ isError: true, content: [{ text: secret }] })
    if (mode === "wrong") return Response.json({ jsonrpc: "2.0", id: secret, result: {} })
    const result = { content: [{ type: "text", text: JSON.stringify({ providers: [{ name: secret }] }) }] }
    const data = JSON.stringify({ jsonrpc: "2.0", id, result })
    return new Response('data: {"id":-1,"result":{}}\r\n\r\ndata: ' + data + "\r\n\r\n", { headers: { "Content-Type": "text/event-stream" } })
  },
})

try {
  const url = "http://127.0.0.1:" + server.port + "/mcp"
  writeFileSync(env.T3, `#!/usr/bin/env bash
echo private-canary >&2
case "$*" in
  'mcp url --json') echo discovery >> "$HOME/log"; printf '%s' "$DISCOVERY" ;;
  'auth session issue --scope orchestration:read --subject mcp-client --ttl 5m --label ichor-models --json')
    echo issue >> "$HOME/log"; echo '{"token":"private-canary-token","sessionId":"private-canary-id"}' ;;
  'auth session revoke private-canary-id') echo revoke >> "$HOME/log" ;;
  *) echo unexpected >> "$HOME/log"; exit 1 ;;
esac
`, { mode: 0o700 })
  const log = () => readFileSync(root + "/log", "utf8").trim().split("\n")
  for (const raw of [JSON.stringify({ url, connect: false }), '{"url":"' + url + '"', "{}", JSON.stringify({ url, connect: true }),
    ...["https://example.org/mcp", url + "/up/x", url + "?secret", "file:///mcp", "http://x@localhost/mcp",
      "http://localhost:65536/mcp", url + "\n"].map(url => JSON.stringify({ url }))]) {
    const p = Bun.spawnSync(["bash", "-uc", mcpEndpointScript + '\nprintf %s "$url"'], { env: { ...env, DISCOVERY: raw } })
    const valid = raw === JSON.stringify({ url, connect: false })
    assert.equal(p.exitCode, valid ? 0 : 1)
    assert.equal(p.stdout.toString(), valid ? url : "@err url\n")
    assert.equal(p.stderr.length, 0)
  }
  assert(log().every(line => line === "discovery"))
  for (mode of ["normal", "stateless", "rpc", "tool", "wrong", "timeout"]) {
    calls.length = sessions = 0
    ids.clear()
    writeFileSync(root + "/log", "")
    const p = Bun.spawn([process.execPath, import.meta.dir + "/../mcp-gateway.ts", "--read", "2", "--interrupt"], {
      env: { ...env, DISCOVERY: JSON.stringify({ url }), ICHOR_MCP_TIMEOUT_MS: mode === "timeout" ? "250" : "3000" },
      stdout: "pipe", stderr: "pipe",
    })
    const [code, out, err] = await Promise.all([p.exited, new Response(p.stdout).text(), new Response(p.stderr).text()])
    assert(!(out + err).includes(secret))
    assert.deepEqual(log(), ["discovery", "issue", "revoke"])
    const events = out.trim().split("\n").map(line => JSON.parse(line))
    assert(events.some(e => e.auth === "none" && e.status === 401))
    assert(events.some(e => e.structuredContent && e.tool === project && e.expectedRows))
    assert(events.some(e => e.operations?.some((op: { name: string; advertised: boolean; fields: { key: string }[] }) =>
      op.name === "t3_thread_launch" && op.advertised && op.fields[0]?.key === "message")))
    assert(events.some(e => e.revoked))
    if (mode === "normal" || mode === "stateless") {
      assert.equal(code, 0)
      assert.deepEqual(calls, ["anonymous", "init", "ready", "first", "last", "project", "read", "read", "read", "init", "ready", "read"])
      assert(events.some(e => e.format === "SSE" && e.idMatched && e.content && e.expectedRows && e.ms >= 0))
      assert(events.some(e => e.interrupted) && events.some(e => e.recovered))
    } else {
      assert.equal(code, 1)
      assert(events.some(e => e.error === (mode === "wrong" ? "invalid response" : mode)))
      assert.equal(calls.filter(c => c === "read").length, 1)
    }
    console.log(mode, "ok")
  }
} finally {
  server.stop(true)
  rmSync(root, { recursive: true, force: true })
}
