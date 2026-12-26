/** Opt-in, target-local probe. Only fixed labels and response shape leave this process. */
import { existsSync, readFileSync } from "node:fs"
import { mcpEndpointScript } from "../src/t3-mcp.ts"

const version = "2025-06-18"
const capability = "orchestrator_capabilities"
const project = "t3_project_list"
const operations = [
  capability, project, "t3_attachment_prepare_upload", "t3_thread_launch", "t3_thread_send_attachments",
  "t3_thread_send", "t3_usage_limits", "usage_limits", "t3_thread_list", "t3_thread_read",
  "t3_thread_configure", "t3_thread_organize", "t3_project_create",
]
const fields = ["search", "cursor", "limit", "upload", "attachments", "title", "message", "modelSelection",
  "projectId", "scratch", "workspaceStrategy", "threadId", "clientRequestId", "environmentId"]
const log = (event: object) => console.log(JSON.stringify(event))
type Row = Record<string, unknown>
function row(value: unknown): Row {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Row : {}
}
function schema(value: unknown) {
  const input = row(value), props = row(input.properties)
  return fields.filter(key => Object.hasOwn(props, key)).map(key => {
    const type = row(props[key]).type
    return { key, required: Array.isArray(input.required) && input.required.includes(key),
      type: typeof type === "string" && ["string", "boolean", "number", "integer", "array", "object"].includes(type) ? type : "other" }
  })
}

function executable() {
  const home = process.env.T3CODE_HOME || process.env.HOME + "/.t3"
  const file = home + "/userdata/server-runtime.json"
  if (existsSync(file)) {
    const v = JSON.parse(readFileSync(file, "utf8")).serverVersion
    if (typeof v === "string" && /^[\w.+-]+$/.test(v) && !v.includes("..")) {
      const bin = home + "/runtime/versions/" + v + "/t3"
      if (existsSync(bin)) return bin
    }
  }
  return "t3"
}

function command(cmd: string[], t3: string) {
  const p = Bun.spawnSync(cmd, { stdin: "ignore", stderr: "ignore", stdout: "pipe", timeout: 15000, env: { ...process.env, T3: t3 } })
  if (!p.success) throw Error()
  return p.stdout.toString()
}

// End the read at the matching SSE event, even if the server keeps the stream open.
async function reply(response: Response, sse: boolean, id: number) {
  if (!sse) return row(await response.json())
  const reader = response.body!.getReader(), decoder = new TextDecoder()
  let buffer = ""
  try {
    while (true) {
      const chunk = await reader.read()
      buffer += decoder.decode(chunk.value, { stream: !chunk.done })
      const events = buffer.split(/\r?\n\r?\n/)
      buffer = chunk.done ? "" : events.pop()!
      for (const event of events) {
        const data = event.split(/\r?\n/).filter(l => l.startsWith("data:")).map(l => l.slice(5)).join("\n")
        if (!data) continue
        const rpc = row(JSON.parse(data))
        if (rpc.id === id) return rpc
      }
      if (chunk.done) throw Error()
    }
  } finally { await reader.cancel().catch(() => {}) }
}

function hasRows(result: Row, key: string) {
  if (Array.isArray(result[key]) || Array.isArray(row(result.structuredContent)[key])) return true
  if (Array.isArray(result.content)) for (const part of result.content) {
    const text = row(part).text
    if (typeof text === "string") try { if (Array.isArray(row(JSON.parse(text))[key])) return true } catch {}
  }
  return false
}

async function probe(count: number, interrupt: boolean, timeout: number) {
  // Keep the bearer on loopback even on hosts with an outbound proxy configured.
  process.env.NO_PROXY = process.env.no_proxy = "*"
  const t3 = executable()
  const url = command(["bash", "-uc", mcpEndpointScript + '\nprintf %s "$url"'], t3)
  log({ transport: "Streamable HTTP POST", loopback: true, tls: url.startsWith("https:"), requestedProtocol: version })
  let token = "", sid = "", session = "", protocol = "", sequence = 0
  const shutdown = new AbortController()
  const stop = () => shutdown.abort()
  process.on("SIGINT", stop)
  process.on("SIGTERM", stop)

  async function post(method: string, params?: Row, cut = false): Promise<Row> {
    const id = method === "notifications/initialized" ? undefined : ++sequence
    const start = performance.now(), controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), timeout)
    const event: Row = { auth: token ? "read" : "none", method, tool: params?.name, id, sessionSent: !!session }
    try {
      const response = await fetch(url, {
        method: "POST", redirect: "manual", signal: AbortSignal.any([controller.signal, shutdown.signal]),
        headers: { Accept: "application/json, text/event-stream", "Content-Type": "application/json",
          ...(token && { Authorization: "Bearer " + token }), ...(session && { "Mcp-Session-Id": session }),
          ...(protocol && { "MCP-Protocol-Version": protocol }) },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      })
      const mime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()
      const sse = mime === "text/event-stream"
      event.format = sse ? "SSE" : mime === "application/json" ? "JSON" : "other/empty"
      event.status = response.status
      event.sessionReceived = response.headers.has("mcp-session-id")
      if (!response.ok || id === undefined || cut) {
        if (cut && response.ok) {
          controller.abort()
          event.interrupted = true
        }
        await response.body?.cancel().catch(() => {})
        if (!response.ok) {
          event.error = "http"
          if (token) throw Error()
        }
        return {}
      }
      const rpc = await reply(response, sse, id)
      event.idMatched = rpc.id === id
      const result = row(rpc.result)
      event.content = Array.isArray(result.content)
      event.structuredContent = result.structuredContent !== undefined
      if (rpc.jsonrpc !== "2.0" || rpc.id !== id || rpc.error || result.isError || !rpc.result) {
        event.error = rpc.error ? "rpc" : result.isError ? "tool" : "invalid response"
        if (!token && rpc.error) return {}
        throw Error()
      }
      if (method === "initialize") {
        const v = result.protocolVersion
        if (typeof v !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw Error()
        event.protocol = protocol = v
        session = response.headers.get("mcp-session-id") || ""
      }
      if (method === "tools/call") {
        event.expectedRows = hasRows(result, params?.name === capability ? "providers" : "projects")
        if (!event.expectedRows) throw Error()
      }
      return result
    } catch {
      event.error ??= controller.signal.aborted ? "timeout" : shutdown.signal.aborted ? "cancelled" : "transport or decoding"
      throw Error()
    } finally {
      clearTimeout(timer)
      log({ ...event, ms: Math.round(performance.now() - start) })
    }
  }

  async function initialize() {
    session = protocol = ""
    await post("initialize", { protocolVersion: version, capabilities: {}, clientInfo: { name: "ichor", version: "1" } })
    if (token) await post("notifications/initialized")
  }
  const read = (cut = false) => post("tools/call", { name: capability, arguments: {} }, cut)
  try {
    await initialize()
    shutdown.signal.throwIfAborted()
    const auth = JSON.parse(command([t3, "auth", "session", "issue", "--scope", "orchestration:read",
      "--subject", "mcp-client", "--ttl", "5m", "--label", "ichor-models", "--json"], t3))
    if (typeof auth.sessionId !== "string" || !auth.sessionId) throw Error()
    sid = auth.sessionId
    if (typeof auth.token !== "string" || !auth.token) throw Error()
    token = auth.token
    await initialize()
    const tools = new Map<string, unknown>()
    const seen = new Set<string>()
    let cursor: string | undefined
    do {
      const page = await post("tools/list", cursor ? { cursor } : {})
      if (!Array.isArray(page.tools)) throw Error()
      for (const entry of page.tools) {
        const tool = row(entry)
        if (typeof tool.name === "string") tools.set(tool.name, tool.inputSchema)
      }
      if (page.nextCursor == null || page.nextCursor === "") break
      if (typeof page.nextCursor !== "string" || seen.has(page.nextCursor) || seen.size >= 99) throw Error()
      cursor = page.nextCursor
      seen.add(cursor)
    } while (true)
    log({ listed: tools.size, operations: operations.map(name => ({
      name, advertised: tools.has(name), fields: schema(tools.get(name)),
    })) })
    await post("tools/call", { name: project, arguments: { limit: 1 } })
    for (let i = 0; i < count; i++) await read()
    if (interrupt) {
      await read(true)
      await initialize()
      await read()
      log({ recovered: true })
    }
  } finally {
    process.off("SIGINT", stop)
    process.off("SIGTERM", stop)
    if (sid) {
      try { command([t3, "auth", "session", "revoke", sid], t3) }
      catch { log({ revoked: false }); throw Error() }
      log({ revoked: true })
    }
  }
}

if (import.meta.main) {
  const [mode, repeats = "3", flag, ...extra] = process.argv.slice(2)
  const timeout = Number(process.env.ICHOR_MCP_TIMEOUT_MS ?? 15000)
  if (mode !== "--read" || !/^(?:[1-9]|[1-9]\d|100)$/.test(repeats) || (flag !== undefined && flag !== "--interrupt")
    || extra.length || !Number.isInteger(timeout) || timeout < 1 || timeout > 60000) {
    console.error("Usage: bun deploy/mcp-gateway.ts --read [1-100] [--interrupt]")
    process.exitCode = 2
  } else {
    try { await probe(Number(repeats), flag === "--interrupt", timeout) }
    catch { log({ failed: true }); process.exitCode = 1 }
  }
}
