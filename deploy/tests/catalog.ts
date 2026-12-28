/**
 * Tests for the real model catalog, per-provider option ids, level resolution, God configure readback/fallback,
 * caching across failed reads, owner-only HTTP routes and stars, and secret/PII redaction.
 */
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { fakeTs } from "../fake-ts.ts"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const root = process.env.ICHOR_CATALOG_TEST_ROOT
if (!root) {
  const tmp = mkdtempSync("/tmp/ichor-catalog-test-")
  const binDir = `${tmp}/bin`
  mkdirSync(binDir, { recursive: true })
  const child = Bun.spawn([process.execPath, import.meta.path], {
    cwd: `${import.meta.dir}/../..`,
    stdout: "inherit",
    stderr: "inherit",
    env: {
      PATH: `${binDir}:${process.env.PATH!}`,
      HOME: tmp,
      ICHOR_HOME: `${tmp}/ichor`,
      T3CODE_HOME: `${tmp}/t3-alpha`,
      ICHOR_CATALOG_TEST_ROOT: tmp,
      ICHOR_MCP_CATALOG_PROOF: process.env.ICHOR_MCP_CATALOG_PROOF ?? "",
    },
  })
  let code = 1
  try { code = await child.exited } finally { rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) }
  process.exit(code)
}

const binDir = `${root}/bin`
const curlArgsLog = `${root}/curl-argv.log`
const SECRET_TOKEN_PREFIX = "secret-mcp-tok-"
const SECRET_EMAIL = "private-owner-999@secret-example.test"
const SECRET_PLAN = "ultra-secret-plan-xyz"
const SECRET_DISPLAY = "Secret Display Name 999"

// Find the real curl binary outside binDir.
const realCurl = Bun.spawnSync(["bash", "-c", `PATH="${process.env.PATH!.split(":").filter(p => p !== binDir).join(":")}" command -v curl`], { stdout: "pipe" }).stdout.toString().trim()
need(realCurl, "curl must be available on PATH.")

// Wrap curl to record every command-line argument so we can prove the token never enters argv.
writeFileSync(`${binDir}/curl`, `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "${curlArgsLog}"
# The local T3 session must never be sent to an inherited proxy.
export http_proxy=http://127.0.0.1:1 no_proxy="" NO_PROXY=""
exec "${realCurl}" "$@"
`)
chmodSync(`${binDir}/curl`, 0o755)

// Fake ssh routes host "alpha" -> T3CODE_HOME=${root}/t3-alpha and "beta" -> T3CODE_HOME=${root}/t3-beta,
// and logs which hosts were contacted (to prove sleeping/offline/disabled servers are never queried).
const sshLog = `${root}/ssh-hosts.log`
writeFileSync(`${binDir}/ssh`, `#!/usr/bin/env bash
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--" ]; then shift; break; fi
  shift
done
host="$1"
shift
cmd="$1"
printf '%s\\n' "$host" >> "${sshLog}"
# Route the isolated worker and God fixtures to the two fake catalogs.
case "$host" in
  bravo) host=beta ;;
  beta-gods) host=alpha ;;
esac
export T3CODE_HOME="${root}/t3-$host"
# Keep the fake host's curl wrapper on PATH even where /etc/profile resets it.
export ICHOR_RT="${process.execPath}"
exec bash -c "\${cmd/bash -lc/bash --noprofile -lc}"
`)
chmodSync(`${binDir}/ssh`, 0o755)

writeFileSync(`${root}/.gitconfig`, "[user]\n\tname = Catalog Test\n\temail = test@localhost\n[init]\n\tdefaultBranch = main\n")

// --- Two made-up MCP servers: alpha (JSON) and beta (SSE), with different models, unsigned provider, omittedModels, and limits ---

const futureReset = Date.now() + 3 * 3600_000
const futureResetIso = new Date(futureReset).toISOString()
const pastResetIso = new Date(Date.now() - 60_000).toISOString()

type FakeServerState = {
  mode: "json" | "sse"
  failMcp: boolean
  failLimits: boolean
  delayMs: number
  searchDelayMs: number
  activeSearches: number
  maxConcurrentSearches: number
  sessions: Map<string, { sessionId: string; token: string; subject: string }>
  revoked: string[]
  issuedTokens: string[]
  searches: string[]
  refuseConfigure: boolean
  dropConfigureOption: boolean
}

const alphaState: FakeServerState = {
  mode: "json",
  failMcp: false,
  failLimits: false,
  delayMs: 0,
  searchDelayMs: 0,
  activeSearches: 0,
  maxConcurrentSearches: 0,
  sessions: new Map(),
  revoked: [],
  issuedTokens: [],
  searches: [],
  refuseConfigure: false,
  dropConfigureOption: false,
}

const betaState: FakeServerState = {
  mode: "sse",
  failMcp: false,
  failLimits: false,
  delayMs: 0,
  searchDelayMs: 0,
  activeSearches: 0,
  maxConcurrentSearches: 0,
  sessions: new Map(),
  revoked: [],
  issuedTokens: [],
  searches: [],
  refuseConfigure: false,
  dropConfigureOption: false,
}

const gammaState: FakeServerState = {
  mode: "json",
  failMcp: false,
  failLimits: false,
  delayMs: 0,
  searchDelayMs: 0,
  activeSearches: 0,
  maxConcurrentSearches: 0,
  sessions: new Map(),
  revoked: [],
  issuedTokens: [],
  searches: [],
  refuseConfigure: false,
  dropConfigureOption: false,
}

function capabilitiesFor(who: "alpha" | "beta" | "gamma", search?: string) {
  const q = (search ?? "").toLowerCase()
  if (who === "gamma") {
    return { providers: [] }
  }
  if (who === "alpha") {
    const claudeModels = [
      { id: "claude-opus-5-6", label: "Claude Opus 5.6", favorite: true, options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }, { id: "ultracode", values: [false, true] }] },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", options: [{ id: "effort", values: ["low", "medium", "high"], default: "medium" }] },
      { id: "claude-haiku-5-5", label: "Claude Haiku 5.5", options: [{ id: "effort", values: ["low", "medium", "high"], default: "low" }] },
      // Invalid id (contains space) must be filtered out.
      { id: "bad model id", label: "Broken Model", options: [{ id: "effort", values: ["low"] }] },
    ]
    const antiModels = [
      { id: "gemini-4-neon", label: "Gemini Neon", favorite: true, options: [{ id: "thought_level", values: ["low", "medium", "high", "xhigh"], default: "high" }] },
      { id: "claude-opus-5-5", label: "Claude Opus 5.5", options: [{ id: "thought_level", values: ["low", "medium", "high"], default: "medium" }] },
      { id: "gemini-pro-orchestrator-neon", label: "Orchestrator (Neon)" },
    ]
    const openAll = [
      { id: "zai-coding-plan/glm-5.4", label: "glm-5.4", options: [{ id: "variant", values: ["t3:default", "low", "high", "max"], default: "t3:default" }] },
      { id: "opencode-go/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", options: [{ id: "variant", values: ["t3:default", "low", "high", "max"], default: "high" }] },
      { id: "opencode-go/glm-5.3-fast", label: "GLM-5.3 Fast", options: [{ id: "variant", values: ["t3:default", "low", "high", "max"], default: "t3:default" }] },
      { id: "opencode-go/kimi-k3.2-flash", label: "Kimi K3.2 Flash", options: [{ id: "variant", values: ["t3:default", "low", "high"], default: "t3:default" }] },
      { id: "deepseek/deepseek-chat", label: "DeepSeek Chat", options: [{ id: "variant", values: ["t3:default", "low", "high"], default: "t3:default" }] },
    ]
    const openShown = q
      ? openAll.filter(m => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q))
      : openAll.slice(0, 2)
    const openrouterAlpha = [
      { id: "deepseek/deepseek-chat", label: "DeepSeek Chat", options: [{ id: "effort", values: ["low", "medium", "high"], default: "medium" }] },
      { id: "opencode-go/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", options: [{ id: "effort", values: ["low", "high"], default: "low" }] },
    ]
    return {
      providers: [
        { providerInstanceId: "claudeAgent", driverKind: "claudeAgent", canRunChildTask: true, constraints: [], models: q ? claudeModels.filter(m => m.id.includes(q)) : claudeModels },
        { providerInstanceId: "antigravity", driverKind: "antigravity", canRunChildTask: true, constraints: [], models: q ? antiModels.filter(m => m.id.includes(q)) : antiModels },
        { providerInstanceId: "lab", driverKind: "lab", canRunChildTask: true, constraints: [], models: openShown.filter(m => m.id.startsWith("deepseek/")), ...(q ? {} : { omittedModels: 2 }) },
        { providerInstanceId: "opencode", driverKind: "opencode", canRunChildTask: true, constraints: [], models: openShown, ...(q ? {} : { omittedModels: 3 }) },
        { providerInstanceId: "openrouter", driverKind: "openrouter", canRunChildTask: true, constraints: [], models: q ? openrouterAlpha.filter(m => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q)) : openrouterAlpha },
        { providerInstanceId: "codex", driverKind: "codex", canRunChildTask: false, constraints: ["Codex CLI is not signed in. Sign in to T3 Code first."], models: [] },
        { providerInstanceId: "cursor", driverKind: "cursor", canRunChildTask: false, constraints: ["Provider instance is disabled."], models: [{ id: "auto" }] },
      ],
    }
  }
  // beta has codex (with gpt-6.3-astra + omitted search model gpt-6-luna), claudeAgent, opencode (different DeepSeek inventory, no Go limit), and disabled openrouter; no antigravity
  const codexAll = [
    { id: "gpt-6.3-astra", favorite: true, options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }, { id: "serviceTier", values: ["default", "priority"], default: "default" }] },
    { id: "gpt-6-luna", options: [{ id: "reasoningEffort", values: ["low", "medium", "high"], default: "medium" }] },
  ]
  const claudeBeta = [
    { id: "claude-opus-5-6", label: "Claude Opus 5.6", favorite: true, options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }] },
  ]
  const openBeta = [
    { id: "opencode-go/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", options: [{ id: "variant", values: ["t3:default", "low"], default: "low" }] },
    { id: "deepseek/deepseek-r1", label: "DeepSeek R1", options: [{ id: "variant", values: ["t3:default", "low", "high"], default: "t3:default" }] },
  ]
  return {
    providers: [
      { providerInstanceId: "claudeAgent", driverKind: "claudeAgent", canRunChildTask: true, constraints: [], models: q ? claudeBeta.filter(m => m.id.includes(q)) : claudeBeta },
      { providerInstanceId: "codex", driverKind: "codex", canRunChildTask: true, constraints: [], models: q ? codexAll.filter(m => m.id.includes(q)) : [codexAll[0]!], ...(q ? {} : { omittedModels: 1 }) },
      { providerInstanceId: "lab", driverKind: "lab", canRunChildTask: true, constraints: [], models: openBeta.filter(m => m.id.startsWith("deepseek/")) },
      { providerInstanceId: "opencode", driverKind: "opencode", canRunChildTask: true, constraints: [], models: q ? openBeta.filter(m => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q)) : openBeta },
      { providerInstanceId: "openrouter", driverKind: "openrouter", canRunChildTask: false, constraints: ["Provider instance is disabled."], models: [] },
    ],
  }
}

const focused = process.env.ICHOR_MCP_CATALOG_PROOF === "1"
const issues: string[][] = []
let scenario = ""
let handshake = 0, notifications = 0, bases = 0, limitsRead = 0
let currentSession = ""

type RequestRpc = { id?: unknown; method?: string; params?: { name?: string; arguments?: { search?: string } } }

async function proofReply(r: Request, rpc: RequestRpc) {
  const envelope = { jsonrpc: "2.0", id: rpc.id }
  if (rpc.method === "initialize") {
    handshake++
    if (r.headers.has("mcp-session-id")) return new Response(null, { status: 400 })
    currentSession = crypto.randomUUID()
    const headers = { "mcp-session-id": currentSession }
    if (scenario === "timeout" && handshake === 1) await Bun.sleep(8000)
    const result = { protocolVersion: "2025-06-18", capabilities: { tools: {} } }
    if (scenario === "bad-init") return Response.json({ ...envelope, result, error: { code: -1, message: SECRET_EMAIL } }, { headers })
    return Response.json({ ...envelope, result }, { headers })
  }
  if (r.headers.get("mcp-session-id") !== currentSession) return new Response(null, { status: 400 })
  if (rpc.method === "notifications/initialized") {
    notifications++
    if (scenario === "bad-notify") return new Response(SECRET_PLAN, { status: 400 })
    return new Response(null, { status: 202 })
  }
  if (rpc.method === "tools/call" && rpc.params?.name === "t3_project_list") {
    need(JSON.stringify(rpc.params.arguments) === '{"limit":1}', "Gateway must request a single project")
    const projects = scenario === "bad-project" ? null : [{ title: SECRET_EMAIL }]
    return Response.json({ ...envelope, result: { structuredContent: { projects } } })
  }
  if (rpc.method !== "tools/call" || rpc.params?.name !== "orchestrator_capabilities") return new Response(null, { status: 400 })
  const search = rpc.params.arguments?.search
  if (search) {
    alphaState.searches.push(search)
    alphaState.activeSearches++
    alphaState.maxConcurrentSearches = Math.max(alphaState.maxConcurrentSearches, alphaState.activeSearches)
    try { await Bun.sleep(40) } finally { alphaState.activeSearches-- }
  } else {
    bases++
  }
  const text = (caps: unknown) => ({ content: [{ type: "text", text: JSON.stringify(caps) }] })
  const caps = capabilitiesFor("alpha", search)
  const result = text(caps)
  const plausible = { ...envelope, result }
  if (!search) {
    if (scenario === "denied") return Response.json(plausible, { status: 403 })
    if ((scenario === "expired" && bases === 1) || scenario === "expired-twice") return Response.json(plausible, { status: 404 })
    if (scenario === "wrong-id") return Response.json({ ...plausible, id: 900 })
    if (scenario === "rpc-error") return Response.json({ ...plausible, error: { code: -1, message: SECRET_EMAIL } })
    if (scenario === "tool-error") return Response.json({ ...envelope, result: { ...result, isError: true } })
    if (scenario === "partial") return Response.json({ ...envelope, result: { omittedModels: 1 } })
    if (scenario === "invalid-model") return Response.json({ ...envelope, result: { providers: [{ providerInstanceId: "codex", models: [null] }] } })
    if (scenario === "multiline") {
      const other = JSON.stringify({ ...envelope, id: 999, result: text({ providers: [] }) })
      const valid = JSON.stringify({ ...envelope, result: { structuredContent: caps } }, null, 2)
      return new Response(": ping\r\n\r\ndata: " + other + "\r\n\r\nevent: message\r\ndata: " +
        valid.replaceAll("\n", "\r\ndata: ") + "\r\n\r\ndata: " + other + "\r\n\r\n", { headers: { "content-type": "text/event-stream" } })
    }
  } else if (search === "deepseek") {
    if (scenario === "search-error") return Response.json({ ...envelope, result: { ...result, isError: true } })
    if (scenario === "search-expired" && handshake === 1) return new Response(null, { status: 404 })
  }
  return Response.json(plausible)
}

const controlServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 60,
  async fetch(r) {
    const url = new URL(r.url)
    const who = url.pathname.startsWith("/alpha") ? "alpha" : url.pathname.startsWith("/beta") ? "beta" : "gamma"
    const st = who === "alpha" ? alphaState : who === "beta" ? betaState : gammaState

    if (url.pathname.endsWith("/session/issue")) {
      const body = await r.json() as { subject?: string; args: string[] }
      issues.push(body.args)
      const sessionId = `ses-${who}-${crypto.randomUUID().slice(0, 8)}`
      const token = `${SECRET_TOKEN_PREFIX}${who}-${crypto.randomUUID()}`
      st.sessions.set(sessionId, { sessionId, token, subject: body.subject ?? "" })
      st.issuedTokens.push(token)
      return Response.json({ sessionId, token, subject: body.subject ?? "" })
    }
    if (url.pathname.endsWith("/session/revoke")) {
      const body = await r.json() as { sessionId?: string }
      if (body.sessionId) {
        st.sessions.delete(body.sessionId)
        st.revoked.push(body.sessionId)
      }
      return Response.json({ ok: true })
    }
    if (url.pathname.endsWith("/limits")) {
      limitsRead++
      if (st.failLimits) return new Response("limits unavailable", { status: 500 })
      if (who === "alpha") {
        return Response.json({
          readAt: new Date().toISOString(),
          cached: true,
          accounts: [
            {
              id: "acc-opencode-secret-id",
              driver: "opencode",
              email: SECRET_EMAIL,
              displayName: SECRET_DISPLAY,
              plan: SECRET_PLAN,
              limits: {
                windows: [
                  { id: "go_rolling", label: "Go session", usedPercent: 100, resetsAt: futureResetIso },
                  { id: "go_past", label: "Past", usedPercent: 100, resetsAt: pastResetIso },
                ],
              },
            },
            {
              id: "acc-anti-secret-id",
              driver: "antigravity",
              email: SECRET_EMAIL,
              displayName: SECRET_DISPLAY,
              plan: SECRET_PLAN,
              limits: {
                windows: [
                  { id: "gemini-5h", label: "Session", usedPercent: 10, resetsAt: futureResetIso },
                  { id: "3p-weekly", label: "Claude and GPT weekly", usedPercent: 100, resetsAt: futureResetIso },
                ],
              },
            },
          ],
        })
      }
      if (who === "gamma") {
        return Response.json({ readAt: new Date().toISOString(), cached: true, accounts: [] })
      }
      return Response.json({
        readAt: new Date().toISOString(),
        cached: true,
        accounts: [
          {
            id: "acc-codex-secret-id",
            driver: "codex",
            email: SECRET_EMAIL,
            displayName: SECRET_DISPLAY,
            plan: SECRET_PLAN,
            limits: {
              windows: [{ id: "primary", label: "Weekly", usedPercent: 100, resetsAt: futureResetIso }],
            },
          },
        ],
      })
    }
    if (url.pathname.endsWith("/flags")) {
      return Response.json({ refuseConfigure: st.refuseConfigure, dropConfigureOption: st.dropConfigureOption })
    }
    if (url.pathname.endsWith("/mcp")) {
      if (st.failMcp) return new Response("MCP broken", { status: 500 })
      const auth = r.headers.get("authorization") ?? ""
      const tok = auth.startsWith("Bearer ") ? auth.slice(7) : ""
      const valid = [...st.sessions.values()].some(s => s.token === tok && s.subject === "mcp-client")
      if (!valid) return new Response("Unauthorized", { status: 401 })
      const rpc = await r.json() as RequestRpc
      if (focused) return proofReply(r, rpc)
      const sendRpc = (payload: unknown, extraHeaders: Record<string, string> = {}) => {
        if (st.mode === "sse") {
          const sse = `: ping\n\nevent: message\ndata: ${JSON.stringify(payload)}\n\n`
          return new Response(sse, { headers: { "content-type": "text/event-stream", ...extraHeaders } })
        }
        return Response.json(payload, { headers: extraHeaders })
      }
      if (rpc.method === "initialize") {
        return sendRpc({ jsonrpc: "2.0", id: rpc.id, result: { protocolVersion: "2025-06-18", capabilities: { tools: {} } } }, { "mcp-session-id": `sid-${who}` })
      }
      if (rpc.method === "notifications/initialized") {
        if (r.headers.get("mcp-session-id") !== `sid-${who}`) return new Response("Missing session", { status: 400 })
        return new Response(null, { status: 202 })
      }
      if (rpc.method === "tools/call" && rpc.params?.name === "orchestrator_capabilities") {
        if (r.headers.get("mcp-session-id") !== `sid-${who}`) return new Response("Missing session", { status: 400 })
        const search = rpc.params.arguments?.search
        if (search) {
          st.searches.push(search)
          st.activeSearches++
          if (st.activeSearches > st.maxConcurrentSearches) st.maxConcurrentSearches = st.activeSearches
          try {
            if (st.searchDelayMs > 0) await Bun.sleep(st.searchDelayMs)
          } finally {
            st.activeSearches--
          }
        } else if (st.delayMs > 0) {
          await Bun.sleep(st.delayMs)
        }
        const caps = capabilitiesFor(who, search)
        return sendRpc({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: JSON.stringify(caps) }] } })
      }
      return sendRpc({ jsonrpc: "2.0", id: rpc.id, error: { code: -32601, message: "Unknown" } })
    }
    return new Response("Not found", { status: 404 })
  },
})

// Install fake t3 binaries for alpha, beta, and gamma.
function installFakeT3(who: "alpha" | "beta" | "gamma") {
  const t3Home = `${root}/t3-${who}`
  const vDir = `${t3Home}/runtime/versions/test`
  mkdirSync(`${t3Home}/userdata`, { recursive: true })
  mkdirSync(vDir, { recursive: true })
  writeFileSync(`${t3Home}/userdata/server-runtime.json`, JSON.stringify({ serverVersion: "test" }))
  const baseUrl = `http://127.0.0.1:${controlServer.port}/${who}`
  const script = `import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
const home = process.env.T3CODE_HOME!
const base = ${JSON.stringify(baseUrl)}
const threadsDir = \`\${home}/threads\`, wtDir = \`\${home}/worktrees\`
mkdirSync(threadsDir, { recursive: true }); mkdirSync(wtDir, { recursive: true })
const args = process.argv.slice(2)
const flag = (n: string) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : undefined }
const flags = (n: string) => { const o: string[] = []; for (let i = 0; i < args.length; i++) if (args[i] === n && args[i + 1] !== undefined) o.push(args[i + 1]!); return o }
const atomic = (p: string, d: unknown) => { const t = \`\${p}.\${process.pid}.\${Math.random().toString(36).slice(2)}\`; writeFileSync(t, JSON.stringify(d)); renameSync(t, p) }
const tPath = (id: string) => \`\${threadsDir}/\${id}.json\`
const readT = (id: string) => existsSync(tPath(id)) ? JSON.parse(readFileSync(tPath(id), "utf8")) : undefined
const providerOpt: Record<string, string> = { claudeAgent: "effort", antigravity: "thought_level", opencode: "variant", codex: "reasoningEffort" }
const keptOptions = (provider: string) => {
  const want = providerOpt[provider] ?? "effort"
  const out: { id: string; value: string }[] = []
  for (const raw of flags("--option")) {
    const eq = raw.indexOf("=")
    if (eq > 0 && raw.slice(0, eq) === want && raw.slice(eq + 1)) out.push({ id: want, value: raw.slice(eq + 1) })
  }
  return out.slice(-1)
}
const [cmd, sub] = args
if (cmd === "auth" && sub === "session" && args[2] === "issue") {
  const r = await fetch(\`\${base}/session/issue\`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ args, subject: flag("--subject") ?? "" }) })
  console.log(await r.text()); process.exit(r.ok ? 0 : 1)
}
if (cmd === "auth" && sub === "session" && args[2] === "revoke") {
  await fetch(\`\${base}/session/revoke\`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionId: args[3] }) })
  console.log(JSON.stringify({ ok: true })); process.exit(0)
}
if (cmd === "mcp" && sub === "url") {
  console.error("Hint: use a bearer token.")
  console.log(JSON.stringify({ url: \`\${base}/mcp\` })); process.exit(0)
}
if (cmd === "usage" && sub === "limits") {
  const r = await fetch(\`\${base}/limits\`)
  if (!r.ok) { console.error("failed"); process.exit(1) }
  console.log(await r.text()); process.exit(0)
}
if (cmd === "project" && sub === "add") { process.exit(0) }
if (cmd === "thread" && sub === "list") {
  const project = flag("--project")
  const list = readdirSync(threadsDir).filter(f => f.endsWith(".json")).map(f => JSON.parse(readFileSync(\`\${threadsDir}/\${f}\`, "utf8"))).filter((d: any) => !project || d.projectDir === project)
    .map((d: any) => ({ threadId: d.threadId, title: d.title, status: d.status, link: d.link, updatedAt: d.updatedAt, settled: !!d.settled }))
  console.log(JSON.stringify(list)); process.exit(0)
}
if (cmd === "thread" && sub === "show") {
  const d = readT(args[2]!)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  console.log(JSON.stringify({ thread: { threadId: d.threadId, status: d.status, link: d.link, branch: d.branch, updatedAt: d.updatedAt, runCount: d.runCount ?? 1 }, messages: [] }))
  process.exit(0)
}
if (cmd === "thread" && sub === "configure") {
  const id = args[2]!, d = readT(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  const np = flag("--provider"), nm = flag("--model")
  if (!np && !nm) {
    console.log(JSON.stringify({ instanceId: d.provider, model: d.model, ...(d.options?.length ? { options: d.options } : {}) }))
    process.exit(0)
  }
  const fl = await (await fetch(\`\${base}/flags\`)).json() as { refuseConfigure: boolean; dropConfigureOption: boolean }
  if (fl.refuseConfigure) { console.error("Cannot reconfigure busy thread"); process.exit(1) }
  d.provider = np ?? d.provider
  d.model = nm ?? d.model
  d.options = fl.dropConfigureOption ? [] : keptOptions(d.provider)
  d.rawOptions = flags("--option")
  d.updatedAt = new Date().toISOString()
  atomic(tPath(id), d)
  console.log(JSON.stringify({ instanceId: d.provider, model: d.model, ...(d.options?.length ? { options: d.options } : {}) }))
  process.exit(0)
}
if (cmd === "thread" && sub === "settle") {
  const id = args[2]!, d = readT(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  d.settled = true; d.updatedAt = new Date().toISOString(); atomic(tPath(id), d)
  console.log(JSON.stringify({ ok: true })); process.exit(0)
}
if (cmd === "thread" && sub === "send") {
  const id = args[2]!, d = readT(id)
  if (!d) { console.error("The thread is no longer available."); process.exit(1) }
  const msg = args[3] === "-" ? await Bun.stdin.text() : (args[3] ?? "")
  d.runCount = (d.runCount ?? 1) + 1
  d.messages.push({ role: "user", text: msg })
  d.updatedAt = new Date().toISOString()
  atomic(tPath(id), d)
  console.log(JSON.stringify({ ok: true })); process.exit(0)
}
if (cmd === "thread" && sub === "start") {
  const projectDir = args[2]!, msg = args[3] === "-" ? await Bun.stdin.text() : (args[3] ?? "")
  const title = flag("--title") ?? "", provider = flag("--provider") ?? "", model = flag("--model") ?? "", branch = flag("--branch") ?? ""
  const opts = keptOptions(provider)
  const threadId = \`thr-\${crypto.randomUUID().slice(0, 10)}\`
  const doc = { threadId, projectDir, title, provider, model, options: opts, rawOptions: flags("--option"), branch, link: \`t3://test/\${threadId}\`, status: "completed", updatedAt: new Date().toISOString(), runCount: 1, settled: false, messages: [{ role: "user", text: msg }] }
  atomic(tPath(threadId), doc)
  console.log(JSON.stringify({ threadId })); process.exit(0)
}
console.error("unknown cmd: " + args.join(" ")); process.exit(1)
`
  writeFileSync(`${vDir}/t3.ts`, script)
  writeFileSync(`${vDir}/t3`, `#!/usr/bin/env bash\nexec "${process.execPath}" "${vDir}/t3.ts" "$@"\n`)
  chmodSync(`${vDir}/t3`, 0o755)
}
installFakeT3("alpha")
installFakeT3("beta")
installFakeT3("gamma")

// Import Ichor modules after environment is prepared.
const store = await import("../../src/store.ts")
const catalog = await import("../../src/catalog.ts")
const deepseekMod = await import("../../src/deepseek.ts")
const modelListMod = await import("../../src/model-list.ts")
const t3 = await import("../../src/t3.ts")

// Capture console logs to verify no token or email is ever logged.
const logged: string[] = []
const origWarn = console.warn, origErr = console.error, origLog = console.log
console.warn = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); origWarn(...a) }
console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); origErr(...a) }

async function catalogProof() {
  store.remove("server", "beta")
  store.save("server", { id: "unmeasured", ssh: "unmeasured", on: true })
  let goodAt = 0, models = "", providers = ""
  async function trial(name: string, ok: boolean, expectedInit = 1, expectedNotify = 1, expectedBase = 1) {
    scenario = name
    handshake = notifications = bases = limitsRead = 0
    alphaState.searches.length = 0
    alphaState.maxConcurrentSearches = 0
    const issued = issues.length
    const start = performance.now()
    const first = catalog.refreshModels({ requireMeasured: true })
    need(first === catalog.refreshModels({ requireMeasured: true }), "Refresh must be shared")
    const list = await first
    const ms = Math.round(performance.now() - start)
    const server = list.servers[0]
    const searches = alphaState.searches.length
    origLog(`${name} ${ms}ms init=${handshake} notify=${notifications} base=${bases} searches=${searches} limits=${limitsRead} issue=${issues.length - issued} active=${alphaState.sessions.size} ok=${server?.ok} models=${list.models.length}`)
    need(server?.id === "alpha" && list.servers.length === 1 && server.ok === ok, name + ": unexpected catalog status")
    need(ms < 90000 && (name !== "timeout" || ms >= 5500 && ms < 20000), name + ": time budget")
    need(handshake === expectedInit && notifications === expectedNotify && bases === expectedBase, name + ": unexpected request count")
    need(issues.length === issued + 1 && issues[issued]?.join(" ") === "auth session issue --scope orchestration:read --subject mcp-client --ttl 5m --label ichor-models --json", name + ": credential scope or count")
    need(!alphaState.sessions.size && alphaState.revoked.length === issues.length, name + ": credential left open")
    need(!alphaState.activeSearches && alphaState.maxConcurrentSearches <= 5, name + ": search cleanup or concurrency")
    need(readFileSync(sshLog, "utf8").trim().split("\n").every(host => host === "alpha"), name + ": contacted an ineligible host")
    const cache = readFileSync(`${store.home}/models.json`, "utf8")
    const persisted = JSON.parse(cache).servers[0]
    const surfaces = [cache, JSON.stringify(list), logged.join("\n"), readFileSync(curlArgsLog, "utf8")]
    for (const secret of [SECRET_TOKEN_PREFIX, SECRET_EMAIL, SECRET_DISPLAY, SECRET_PLAN, currentSession]) {
      need(!surfaces.some(value => value.includes(secret)), name + ": private data leaked")
    }
    if (ok) {
      need(server.goodAt === server.at && server.at > goodAt, name + ": refresh timestamp")
      need(list.models.some(m => m.key === "lab/deepseek/deepseek-chat"), name + ": missing search model")
      need(list.models.some(m => m.key === "antigravity/gemini-4-neon"), name + ": missing base model")
      need(list.models.some(m => m.servers[0]?.until === futureReset), name + ": missing CLI usage limit")
      need(limitsRead === 1 && alphaState.maxConcurrentSearches >= 2, name + ": limits or parallel searches missing")
      need(new Set(alphaState.searches).size === 14 && searches === (name === "search-expired" ? 15 : 14), name + ": replayed successful searches")
      goodAt = server.at
      models = JSON.stringify(list.models)
      providers = JSON.stringify(persisted.providers)
    } else {
      need(server.goodAt === goodAt && server.at > goodAt && JSON.stringify(list.models) === models, name + ": lost last good catalog")
      need(!persisted.ok && persisted.goodAt === goodAt && JSON.stringify(persisted.providers) === providers, name + ": lost persisted catalog")
      need(searches === (name === "search-error" ? 5 : 0), name + ": continued after a failed request")
      if (name === "denied") need(server.why === "Could not sign in on this server", "Denied credential not recognized")
    }
  }
  for (let i = 0; i < 3; i++) await trial("json", true)
  await trial("wrong-id", false)
  await trial("multiline", true)
  await trial("bad-init", false, 1, 0, 0)
  await trial("bad-notify", false, 1, 1, 0)
  for (const name of ["denied", "rpc-error", "tool-error", "partial", "invalid-model", "search-error"]) await trial(name, false)
  await trial("expired", true, 2, 2, 2)
  await trial("expired-twice", false, 2, 2, 2)
  await trial("search-expired", true, 2, 2)
  await trial("timeout", true, 2, 1)
  const { checkGateway } = await import("../../src/skill-gateway.ts")
  for (scenario of ["json", "bad-project", "wrong-id", "bad-init"]) {
    const before = issues.length
    limitsRead = 0
    const run = checkGateway()
    need(run === checkGateway(), "Concurrent gateway reads must share a run")
    const { workers } = await run
    const expected = [{ server: "alpha", project: ["json", "wrong-id"].includes(scenario), models: ["json", "bad-project"].includes(scenario) }]
    need(JSON.stringify(workers) === JSON.stringify(expected), "Unexpected gateway results or private fields in " + scenario)
    need(issues.length === before + 1 && !limitsRead && !alphaState.sessions.size, "Unexpected session or usage call")
    origLog("Gateway", scenario, JSON.stringify(workers))
  }
  origLog("Catalog MCP proof passed")
}

let exitCode = 0
try {
  // 1. Pure helpers: naming, maker, level clamping, plainWhy, window matching, SSE/JSON parsing.
  need(modelListMod.humanName("gpt-6.3-astra") === "GPT-6.3 Astra", `Got ${modelListMod.humanName("gpt-6.3-astra")}`)
  need(modelListMod.humanName("zai-coding-plan/glm-5.4", "glm-5.4") === "GLM-5.4", `Got ${modelListMod.humanName("zai-coding-plan/glm-5.4", "glm-5.4")}`)
  need(modelListMod.humanName("zai-coding-plan/glm-5.3-flash", "glm-5.3-flash") === "GLM-5.3 Flash", `Got ${modelListMod.humanName("zai-coding-plan/glm-5.3-flash", "glm-5.3-flash")}`)
  need(modelListMod.humanName("claude-opus-5-6", "Claude Opus 5.6") === "Claude Opus 5.6", "Should keep readable label")
  need(modelListMod.makerOf("claudeAgent", "claude-opus-5-6") === "Anthropic", "Claude maker")
  need(modelListMod.makerOf("antigravity", "gemini-4-neon") === "Google", "Gemini maker")
  need(modelListMod.makerOf("codex", "gpt-6.3-astra") === "OpenAI", "GPT maker")
  need(modelListMod.makerOf("opencode", "zai-coding-plan/glm-5.4") === "Z.ai", "GLM maker")
  need(modelListMod.CATALOG_FRESH_MS === 30 * 60_000, `Expected CATALOG_FRESH_MS = 30m, got ${modelListMod.CATALOG_FRESH_MS}`)
  need(modelListMod.makerOf("opencode", "opencode-go/deepseek-v4.1-flash") === "DeepSeek", "DeepSeek maker")
  need(modelListMod.makerOf("openrouter", "deepseek/deepseek-chat") === "DeepSeek", "Nested DeepSeek maker under another provider")
  need(modelListMod.windowMatches("opencode", "go_rolling", "opencode-go/deepseek-v4.1-flash") === true, "go_* matches opencode-go/*")
  need(modelListMod.windowMatches("opencode", "go_rolling", "deepseek/deepseek-chat") === false, "go_* does not match non-opencode-go DeepSeek")
  need(modelListMod.makerOf("opencode", "opencode-go/kimi-k3.2-flash") === "opencode", "Fallback maker to provider")

  need(modelListMod.pickLevel("max", ["low", "medium", "high", "xhigh"]) === "xhigh", "Nearest lower for max -> xhigh")
  need(modelListMod.pickLevel("medium", ["low", "high", "max"]) === "low", "Nearest lower for medium -> low")
  need(modelListMod.pickLevel("none", ["low", "medium", "high"]) === "low", "Else lowest when none lower")
  need(modelListMod.pickLevel(undefined, ["low", "high"]) === undefined, "No level -> undefined")
  need(modelListMod.pickLevel("high", []) === undefined, "Model with empty levels -> undefined")
  need(modelListMod.pickLevel("high", undefined) === "high", "Unknown model keeps typed level")

  need(!/t3 code/i.test(modelListMod.plainWhy("T3 Code auth failed", "provider")), "Never mentions T3 Code")
  need(modelListMod.plainWhy(["Provider instance is disabled."], "provider") === "Turned off on this server", "Disabled plain why")
  need(modelListMod.plainWhy(["Not signed in to T3 Code"], "provider") === "Not signed in", "Not signed in plain why")

  // 2. Register servers: alpha (online), beta (online), asleep rented, offline, and turned-off.
  store.save("settings", { id: "main", rent: { on: false, most: 0, day_usd: 0, month_usd: 0, cpu: 4, memory_gb: 8, disk_gb: 50, idle_min: 15, delete_days: 7 } })
  const onlineLoad = { at: Date.now(), online: true, cores: 8, load1: 0.1, freeGb: 16, totalGb: 32, diskGb: 100 }
  store.save("server", { id: "alpha", ssh: "alpha", on: true, load: onlineLoad })
  store.save("server", { id: "beta", ssh: "beta", on: true, load: onlineLoad })
  store.save("server", { id: "nap", ssh: "nap", on: true, rented: { instance: "i-nap", state: "asleep", made: Date.now() } })
  store.save("server", { id: "away", ssh: "away", on: true, load: { ...onlineLoad, online: false } })
  store.save("server", { id: "off", ssh: "off", on: false, load: onlineLoad })

  if (focused) {
    await catalogProof()
    controlServer.stop(true)
    process.exit(0)
  }

  // 3. Refresh from alpha (JSON) and beta (SSE). Concurrent calls coalesce to one refresh, and searches run side by side.
  alphaState.searchDelayMs = 200
  const [list1, list2] = await Promise.all([catalog.refreshModels(), catalog.refreshModels()])
  alphaState.searchDelayMs = 0
  need(list1.at === list2.at && list1.models.length === list2.models.length, "Concurrent refreshes should share one run.")
  need(alphaState.maxConcurrentSearches >= 2, `Expected searches to run side by side, max concurrent was ${alphaState.maxConcurrentSearches}`)

  // Sleeping rented, offline, and turned-off servers were never contacted.
  const contacted = readFileSync(sshLog, "utf8").trim().split("\n")
  need(contacted.includes("alpha") && contacted.includes("beta"), `Expected alpha & beta contacted, got ${contacted}`)
  need(!contacted.includes("nap") && !contacted.includes("away") && !contacted.includes("off"), `Should not query sleeping/offline/off servers: ${contacted}`)

  // Every issued session was revoked!
  need(alphaState.sessions.size === 0 && alphaState.revoked.length === 1, `Alpha session not revoked: active=${alphaState.sessions.size} revoked=${alphaState.revoked.length}`)
  need(betaState.sessions.size === 0 && betaState.revoked.length === 1, `Beta session not revoked: active=${betaState.sessions.size} revoked=${betaState.revoked.length}`)

  // Omitted models triggered searches and updated remaining `more` accurately!
  need(alphaState.searches.length > 0 && betaState.searches.length > 0, "Expected search follow-ups when omittedModels > 0")
  const alphaSrv = list1.servers.find(s => s.id === "alpha")!
  const betaSrv = list1.servers.find(s => s.id === "beta")!
  need(alphaSrv.ok && alphaSrv.more === 1, `Expected alpha ok with 1 still omitted (one missing lab model), got ${JSON.stringify(alphaSrv)}`)
  need(betaSrv.ok && betaSrv.more === 0, `Expected beta ok with 0 still omitted (1+1 total - 2 found), got ${JSON.stringify(betaSrv)}`)
  need(alphaSrv.goodAt === alphaSrv.at && alphaSrv.goodAt > 0, `Expected alpha goodAt === at, got ${JSON.stringify(alphaSrv)}`)
  need(betaSrv.goodAt === betaSrv.at && betaSrv.goodAt > 0, `Expected beta goodAt === at, got ${JSON.stringify(betaSrv)}`)

  // Invalid model id filtered out.
  need(!list1.models.some(m => m.key.includes("bad model")), "Invalid model id with spaces must be filtered out.")

  // Same model at two providers -> two separate entries.
  const opusClaude = list1.models.find(m => m.key === "claudeAgent/claude-opus-5-5")
  const opusAnti = list1.models.find(m => m.key === "antigravity/claude-opus-5-5")
  need(opusClaude && opusAnti, "Same model at two providers must produce two entries.")

  // `t3:default` stripped from levels; `level` omitted when default was `t3:default`.
  const glm54 = list1.models.find(m => m.key === "opencode/zai-coding-plan/glm-5.4")!
  need(glm54 && glm54.name === "GLM-5.4" && glm54.maker === "Z.ai", `Bad glm54: ${JSON.stringify(glm54)}`)
  need(!glm54.levels.includes("t3:default") && glm54.levels.join(",") === "low,high,max" && glm54.level === undefined, `Bad glm54 levels: ${JSON.stringify(glm54)}`)

  // Two servers differ in models + unsigned provider has plain `why` (never raw error / never "T3 Code").
  const astra = list1.models.find(m => m.key === "codex/gpt-6.3-astra")!
  need(astra && astra.name === "GPT-6.3 Astra" && astra.maker === "OpenAI" && astra.star === true, `Bad astra: ${JSON.stringify(astra)}`)
  const astraAlpha = astra.servers.find(s => s.id === "alpha")
  const astraBeta = astra.servers.find(s => s.id === "beta")
  need(astraBeta?.can === true && astraBeta.listed === true && astraBeta.until === futureReset, `Expected beta codex listed & limited until ${futureReset}, got ${JSON.stringify(astraBeta)}`)
  need(astraAlpha?.can === false && astraAlpha.listed === false && astraAlpha.why === "Not signed in", `Expected alpha codex synthetic row Not signed in, got ${JSON.stringify(astraAlpha)}`)

  // Cursor disabled actually returned `auto` on alpha -> listed: true, can: false.
  const cursorAuto = list1.models.find(m => m.key === "cursor/auto")!
  need(cursorAuto?.servers[0]?.can === false && cursorAuto.servers[0].listed === true && cursorAuto.servers[0].why === "Turned off on this server", `Bad cursor why/listed: ${JSON.stringify(cursorAuto)}`)

  // Same nested DeepSeek ID under two providers, search-only DeepSeek result, different server inventories, and disabled-provider synthetic rows.
  need(alphaState.searches.includes("deepseek"), `Expected deepseek search term to run on alpha: ${JSON.stringify(alphaState.searches)}`)
  const dsChatOpen = list1.models.find(m => m.key === "lab/deepseek/deepseek-chat")!
  const dsChatRouter = list1.models.find(m => m.key === "openrouter/deepseek/deepseek-chat")!
  const dsFlashOpen = list1.models.find(m => m.key === "opencode/opencode-go/deepseek-v4.1-flash")!
  const dsFlashRouter = list1.models.find(m => m.key === "openrouter/opencode-go/deepseek-v4.1-flash")!
  const dsR1Beta = list1.models.find(m => m.key === "lab/deepseek/deepseek-r1")!
  need(dsChatOpen && dsChatRouter && dsFlashOpen && dsFlashRouter && dsR1Beta, "All expected DeepSeek entries across providers and servers must exist.")
  for (const ds of [dsChatOpen, dsChatRouter, dsFlashOpen, dsFlashRouter, dsR1Beta]) {
    need(ds.maker === "DeepSeek", `Expected DeepSeek maker for ${ds.key}, got ${ds.maker}`)
  }
  need(dsChatOpen.levels.join(",") === "low,high" && dsChatOpen.level === undefined, `Bad search-only DeepSeek levels: ${JSON.stringify(dsChatOpen)}`)
  need(dsChatOpen.servers.map(s => s.id).join(",") === "alpha", `Search-only lab/deepseek/deepseek-chat must only be on alpha: ${JSON.stringify(dsChatOpen.servers)}`)
  need(dsChatOpen.servers[0]?.can === true && dsChatOpen.servers[0].listed === true && dsChatOpen.servers[0].until === undefined, `Bad alpha lab/deepseek/deepseek-chat server row: ${JSON.stringify(dsChatOpen.servers)}`)
  need(dsR1Beta.servers.map(s => s.id).join(",") === "beta", `lab/deepseek/deepseek-r1 must only be on beta: ${JSON.stringify(dsR1Beta.servers)}`)
  need(dsR1Beta.servers[0]?.can === true && dsR1Beta.servers[0].listed === true && dsR1Beta.servers[0].until === undefined, `Bad beta lab/deepseek/deepseek-r1 server row: ${JSON.stringify(dsR1Beta.servers)}`)
  need(dsChatRouter.servers.map(s => s.id).join(",") === "alpha,beta", `openrouter/deepseek/deepseek-chat must list alpha and synthetic beta: ${JSON.stringify(dsChatRouter.servers)}`)
  need(dsChatRouter.servers.find(s => s.id === "alpha")?.can === true && dsChatRouter.servers.find(s => s.id === "alpha")?.listed === true, `Alpha openrouter row must be real listed: ${JSON.stringify(dsChatRouter.servers)}`)
  const dsChatRouterBeta = dsChatRouter.servers.find(s => s.id === "beta")
  need(dsChatRouterBeta?.can === false && dsChatRouterBeta.listed === false && dsChatRouterBeta.why === "Turned off on this server", `Beta openrouter row must be synthetic disabled: ${JSON.stringify(dsChatRouterBeta)}`)
  need(dsFlashRouter.servers.find(s => s.id === "alpha")?.can === true && dsFlashRouter.servers.find(s => s.id === "alpha")?.listed === true && dsFlashRouter.servers.find(s => s.id === "alpha")?.until === undefined, `Same nested ID under openrouter must not inherit opencode Go limit: ${JSON.stringify(dsFlashRouter.servers)}`)
  const dsFlashRouterBeta = dsFlashRouter.servers.find(s => s.id === "beta")
  need(dsFlashRouterBeta?.can === false && dsFlashRouterBeta.listed === false && dsFlashRouterBeta.why === "Turned off on this server", `Beta openrouter Flash row must be synthetic disabled: ${JSON.stringify(dsFlashRouterBeta)}`)

  // Limits matching (active then expired via clock):
  // - opencode `go_rolling` (100%) limits `opencode/opencode-go/*` on alpha ONLY, leaving beta, non-Go DeepSeek, openrouter, and zai-coding-plan usable.
  const dsFlash = dsFlashOpen
  need(dsFlash.servers.map(s => s.id).join(",") === "alpha,beta", `Expected opencode Flash on alpha and beta: ${JSON.stringify(dsFlash.servers)}`)
  need(dsFlash.levels.join(",") === "low,high,max", `Expected cross-server union levels on model: ${JSON.stringify(dsFlash)}`)
  const dsFlashAlpha = dsFlash.servers.find(s => s.id === "alpha")
  const dsFlashBeta = dsFlash.servers.find(s => s.id === "beta")
  need(dsFlashAlpha?.listed === true && dsFlashAlpha.until === futureReset && dsFlashAlpha.levels?.join(",") === "low,high,max" && dsFlashAlpha.level === "high", `opencode-go model on alpha should keep its own levels and limit: ${JSON.stringify(dsFlashAlpha)}`)
  need(dsFlashBeta?.can === true && dsFlashBeta.listed === true && dsFlashBeta.until === undefined && dsFlashBeta.levels?.join(",") === "low" && dsFlashBeta.level === "low", `opencode-go model on beta must keep server-specific low-only levels: ${JSON.stringify(dsFlashBeta)}`)
  need(dsChatRouterBeta?.levels === undefined && dsChatRouterBeta?.level === undefined, `Synthetic disabled-provider row must not carry levels: ${JSON.stringify(dsChatRouterBeta)}`)
  const orchNeon = list1.models.find(m => m.key === "antigravity/gemini-pro-orchestrator-neon")!
  need(Array.isArray(orchNeon.servers[0]?.levels) && orchNeon.servers[0].levels.length === 0 && orchNeon.servers[0].level === undefined, `Listed model with no levels must report empty server levels: ${JSON.stringify(orchNeon.servers[0])}`)
  need(glm54.servers.find(s => s.id === "alpha")?.until === undefined, `zai-coding-plan model must NOT be limited by go_*: ${JSON.stringify(glm54)}`)
  // - Once clock passes futureReset, the expired OpenCode Go limit clears on alpha.
  const afterExpiry = catalog.modelList(futureReset + 1_000)
  const dsFlashAfter = afterExpiry.models.find(m => m.key === "opencode/opencode-go/deepseek-v4.1-flash")!
  need(dsFlashAfter.servers.find(s => s.id === "alpha")?.can === true && dsFlashAfter.servers.find(s => s.id === "alpha")?.listed === true && dsFlashAfter.servers.find(s => s.id === "alpha")?.until === undefined, `Expired OpenCode Go limit must clear on alpha: ${JSON.stringify(dsFlashAfter)}`)
  need(dsFlashAfter.servers.find(s => s.id === "beta")?.until === undefined, `Beta must remain usable after alpha limit expires: ${JSON.stringify(dsFlashAfter)}`)
  need(afterExpiry.models.find(m => m.key === "codex/gpt-6.3-astra")?.servers.find(s => s.id === "beta")?.until === undefined, "Expired codex limit must clear after reset.")
  // - antigravity `3p-weekly` (100%) limits `antigravity/claude-opus-5-5` ONLY, NOT `antigravity/gemini-4-neon`!
  const neon = list1.models.find(m => m.key === "antigravity/gemini-4-neon")!
  need(opusAnti.servers.find(s => s.id === "alpha")?.until === futureReset, `antigravity 3p model should be limited: ${JSON.stringify(opusAnti)}`)
  need(neon.servers.find(s => s.id === "alpha")?.until === undefined, `antigravity gemini model must NOT be limited by 3p-*: ${JSON.stringify(neon)}`)

  // 4. Engine helpers: optionFor and canRun.
  need(catalog.optionFor("alpha", "claudeAgent/claude-opus-5-6:high").id === "effort", "claudeAgent option id")
  need(catalog.optionFor("alpha", "antigravity/gemini-4-neon:high").id === "thought_level", "antigravity option id")
  need(catalog.optionFor("alpha", "opencode/zai-coding-plan/glm-5.4:high").id === "variant", "opencode option id")
  need(catalog.optionFor("beta", "codex/gpt-6.3-astra:high").id === "reasoningEffort", "codex option id")
  // Unknown typed model falls back by provider and leaves levels undefined.
  const unknownCodex = catalog.optionFor("beta", "codex/gpt-legacy-0:high")
  need(unknownCodex.id === "reasoningEffort" && unknownCodex.levels === undefined, `Unknown codex optionFor: ${JSON.stringify(unknownCodex)}`)
  const unknownOther = catalog.optionFor("alpha", "customProvider/foo:medium")
  need(unknownOther.id === "effort" && unknownOther.levels === undefined, `Unknown provider optionFor: ${JSON.stringify(unknownOther)}`)

  need(catalog.canRun("beta", "codex/gpt-6.3-astra") === true, "beta can run codex/gpt-6.3-astra")
  need(catalog.canRun("alpha", "codex/gpt-6.3-astra") === false, "alpha cannot run codex (not signed in)")
  need(catalog.canRun("beta", "claudeAgent/claude-opus-5-5") === false, "beta claudeAgent complete (more=0) lacks model that alpha lists")
  need(catalog.canRun("alpha", "claudeAgent/haiku") === true, "unlisted model of known provider can run where provider can run")
  need(catalog.canRun("beta", "claudeAgent/haiku") === true, "unlisted model of known provider can run on every server where provider can run")
  need(catalog.canRun("alpha", "codex/gpt-old-typed") === false, "unlisted model is ruled out where its provider cannot run")
  need(catalog.canRun("beta", "codex/gpt-old-typed") === true, "unlisted model of codex can run on beta where codex can run")
  need(catalog.canRun("beta", "antigravity/gemini-old-typed") === false, "unlisted model is ruled out on server lacking provider known elsewhere")
  need(catalog.canRun("alpha", "lab/some-omitted-model") === true, "alpha lab incomplete (more=1) -> unknown is true")
  const allowedOpenCode = ["opencode/opencode-go/deepseek-v4.1-flash", "opencode/zai-coding-plan/glm-5.4"]
  need(JSON.stringify(list1.models.map(m => m.key).filter(k => k.startsWith("opencode/")).sort()) === JSON.stringify(allowedOpenCode), "Only OpenCode Go Flash and Z.ai Coding Plan GLM 5.4 survive refresh")
  for (const at of ["alpha", "beta", "away"]) {
    for (const key of ["opencode/some-omitted-model", "opencode/deepseek/deepseek-chat", "opencode/opencode-go/glm-5.3-fast:high"]) {
      need(!catalog.canRun(at, key), "A removed OpenCode route cannot run even without a complete catalog")
    }
  }
  need(catalog.canRun("beta", "antigravity/gemini-4-neon") === false, "beta lacks antigravity while alpha knows it")
  need(catalog.canRun("away", "codex/gpt-6.3-astra") === true, "unqueried server -> unknown is true")
  need(catalog.canRun("alpha", "customProvider/old-model:high") === true, "unknown typed provider -> unknown is true")
  need(catalog.optionFor("alpha", "lab/deepseek/deepseek-chat:high").id === "variant", "lab nested DeepSeek option id")
  need(catalog.optionFor("alpha", "openrouter/deepseek/deepseek-chat:high").id === "effort", "openrouter nested DeepSeek option id")
  need(catalog.canRun("alpha", "lab/deepseek/deepseek-chat") === true, "alpha lists lab/deepseek/deepseek-chat")
  need(catalog.canRun("beta", "lab/deepseek/deepseek-chat") === false, "beta complete lab (more=0) lacks alpha's deepseek-chat")
  need(catalog.canRun("beta", "lab/deepseek/deepseek-r1") === true, "beta lists lab/deepseek/deepseek-r1")
  need(catalog.canRun("alpha", "lab/deepseek/deepseek-r1") === true, "alpha incomplete lab (more=1) allows deepseek-r1")
  need(catalog.canRun("alpha", "openrouter/deepseek/deepseek-chat") === true, "alpha lists openrouter/deepseek/deepseek-chat")
  need(catalog.canRun("beta", "openrouter/deepseek/deepseek-chat") === false, "beta disabled openrouter cannot run")

  // 5. Failed read keeps the cached list, preserves goodAt across failures, persists failed status on disk (even when previous snapshot existed),
  //    revokes session on MCP error, and keeps limits failures non-fatal.
  const alphaGoodBeforeFail = alphaSrv.goodAt!
  await Bun.sleep(5)
  const revokedBeforeFail = alphaState.revoked.length
  alphaState.failMcp = true
  betaState.failLimits = true
  const afterFail = await catalog.refreshModels()
  need(alphaState.sessions.size === 0 && alphaState.revoked.length === revokedBeforeFail + 1, "Alpha session must be revoked even when MCP fails!")
  const alphaAfter = afterFail.servers.find(s => s.id === "alpha")!
  const betaAfter = afterFail.servers.find(s => s.id === "beta")!
  need(!alphaAfter.ok && !!alphaAfter.why && !/t3 code/i.test(alphaAfter.why), `Alpha should report plain error: ${JSON.stringify(alphaAfter)}`)
  need(alphaAfter.at > alphaGoodBeforeFail && alphaAfter.goodAt === alphaGoodBeforeFail && alphaAfter.more === 1, `Failed refresh must carry goodAt and retained more: ${JSON.stringify(alphaAfter)}`)
  need(afterFail.models.some(m => m.key === "antigravity/gemini-4-neon"), "Failed read must NEVER empty cached models!")
  need(afterFail.models.find(m => m.key === "lab/deepseek/deepseek-chat")?.servers.some(s => s.id === "alpha" && s.listed === true), "Failed read must retain alpha DeepSeek models!")
  need(betaAfter.ok && betaAfter.goodAt === betaAfter.at && afterFail.models.some(m => m.key === "codex/gpt-6.3-astra"), "Limits command failure must still keep model list working.")
  // Failed refresh status MUST be persisted to models.json even though a previous snapshot existed.
  const failDisk = JSON.parse(readFileSync(`${store.home}/models.json`, "utf8")) as { servers: { id: string; ok: boolean; at: number; goodAt?: number; why?: string; more: number; providers: unknown[] }[] }
  const failDiskAlpha = failDisk.servers.find(s => s.id === "alpha")!
  need(failDiskAlpha && !failDiskAlpha.ok && failDiskAlpha.why === alphaAfter.why && failDiskAlpha.at === alphaAfter.at && failDiskAlpha.goodAt === alphaGoodBeforeFail && failDiskAlpha.providers.length > 0, `Failed refresh must persist to models.json: ${JSON.stringify(failDiskAlpha)}`)
  // Second consecutive failure still preserves the original goodAt.
  await Bun.sleep(5)
  const afterFail2 = await catalog.refreshModels()
  const alphaAfter2 = afterFail2.servers.find(s => s.id === "alpha")!
  need(!alphaAfter2.ok && alphaAfter2.at > alphaAfter.at && alphaAfter2.goodAt === alphaGoodBeforeFail, `Second failure must preserve original goodAt: ${JSON.stringify(alphaAfter2)}`)
  alphaState.failMcp = false
  betaState.failLimits = false
  const recovered = await catalog.refreshModels()
  const recoveredAlpha = recovered.servers.find(s => s.id === "alpha")!
  need(recoveredAlpha.ok && !recoveredAlpha.why && recoveredAlpha.goodAt === recoveredAlpha.at && recoveredAlpha.goodAt > alphaGoodBeforeFail, `Recovered alpha must advance goodAt: ${JSON.stringify(recoveredAlpha)}`)

  // 5b. Distinguish failed read (never succeeded), incomplete list (more > 0), and successful empty list (ok: true, more: 0, no models),
  //     plus preserving goodAt when a failure follows a successful empty list.
  store.save("server", { id: "gamma", ssh: "gamma", on: true, load: onlineLoad })
  gammaState.failMcp = true
  const gFail1 = await catalog.refreshModels()
  const gSrv1 = gFail1.servers.find(s => s.id === "gamma")!
  need(!gSrv1.ok && !!gSrv1.why && gSrv1.more === 0 && gSrv1.goodAt === undefined, `Never-succeeded failed server must have no goodAt: ${JSON.stringify(gSrv1)}`)
  gammaState.failMcp = false
  const gEmpty = await catalog.refreshModels()
  const gSrv2 = gEmpty.servers.find(s => s.id === "gamma")!
  need(gSrv2.ok && !gSrv2.why && gSrv2.more === 0 && gSrv2.goodAt === gSrv2.at && gSrv2.goodAt > 0, `Successful empty list must be ok with more=0 and goodAt: ${JSON.stringify(gSrv2)}`)
  need(!gEmpty.models.some(m => m.servers.some(s => s.id === "gamma")), "Successful empty list must list zero models for gamma.")
  await Bun.sleep(5)
  gammaState.failMcp = true
  const gFail2 = await catalog.refreshModels()
  const gSrv3 = gFail2.servers.find(s => s.id === "gamma")!
  need(!gSrv3.ok && !!gSrv3.why && gSrv3.at > gSrv2.at && gSrv3.goodAt === gSrv2.goodAt, `Failed refresh after successful empty list must preserve goodAt: ${JSON.stringify(gSrv3)}`)
  gammaState.failMcp = false
  store.remove("server", "gamma")
  await catalog.refreshModels()

  // 5c. Stale cache after reload (including legacy cache without goodAt) and carrying stale goodAt across a failed refresh + reload.
  const staleHome = `${root}/stale-home`
  mkdirSync(staleHome, { recursive: true })
  const staleNow = Date.now()
  const staleAt = staleNow - modelListMod.CATALOG_FRESH_MS - 60_000
  const legacyAt = staleNow - modelListMod.CATALOG_FRESH_MS - 120_000
  const seeded = JSON.parse(readFileSync(`${store.home}/models.json`, "utf8")) as { v: number; servers: Record<string, unknown>[] }
  for (const s of seeded.servers) {
    delete s.why
    s.ok = true
    if (s.id === "alpha") {
      s.at = staleAt
      s.goodAt = staleAt
    } else if (s.id === "beta") {
      s.at = legacyAt
      delete s.goodAt
    }
  }
  writeFileSync(`${staleHome}/models.json`, JSON.stringify(seeded), { mode: 0o600 })

  const runReloadScript = async (ichorHome: string, script: string) => {
    const proc = Bun.spawn([process.execPath, "-e", script], {
      cwd: `${import.meta.dir}/../..`,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH!,
        HOME: root,
        ICHOR_HOME: ichorHome,
        T3CODE_HOME: `${root}/t3-alpha`,
      },
    })
    const [out, err, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    need(code === 0, `Reload check failed (${code}):\n${out}\n${err}`)
  }

  alphaState.failMcp = true
  try {
    await runReloadScript(staleHome, `
      import * as store from "./src/store.ts"
      import * as catalog from "./src/catalog.ts"
      import { CATALOG_FRESH_MS } from "./src/model-list.ts"
      const need = (ok, what) => { if (!ok) throw new Error(what) }
      const staleAt = ${staleAt}
      const legacyAt = ${legacyAt}
      const checkNow = Date.now()
      const loaded = catalog.modelList(checkNow)
      const a0 = loaded.servers.find(s => s.id === "alpha")
      const b0 = loaded.servers.find(s => s.id === "beta")
      need(a0 && a0.ok && a0.at === staleAt && a0.goodAt === staleAt && checkNow - a0.goodAt > CATALOG_FRESH_MS, "Reloaded alpha must preserve stale goodAt: " + JSON.stringify(a0))
      need(b0 && b0.ok && b0.at === legacyAt && b0.goodAt === legacyAt && checkNow - b0.goodAt > CATALOG_FRESH_MS, "Legacy cache without goodAt must recover stale goodAt from at: " + JSON.stringify(b0))
      const dsChat = loaded.models.find(m => m.key === "openrouter/deepseek/deepseek-chat")
      need(dsChat && dsChat.servers.find(s => s.id === "alpha")?.listed === true, "Reloaded real row must keep listed:true")
      need(dsChat && dsChat.servers.find(s => s.id === "beta")?.listed === false, "Reloaded synthetic row must keep listed:false")

      const load = { at: checkNow, online: true, cores: 8, load1: 0.1, freeGb: 16, totalGb: 32, diskGb: 100 }
      store.save("server", { id: "alpha", ssh: "alpha", on: true, load })
      store.save("server", { id: "beta", ssh: "beta", on: true, load })
      const refreshed = await catalog.refreshModels()
      const a1 = refreshed.servers.find(s => s.id === "alpha")
      const b1 = refreshed.servers.find(s => s.id === "beta")
      need(a1 && !a1.ok && !!a1.why && a1.at > staleAt && a1.goodAt === staleAt && Date.now() - a1.goodAt > CATALOG_FRESH_MS, "Failed refresh on stale cache must keep stale goodAt: " + JSON.stringify(a1))
      need(b1 && b1.ok && b1.goodAt === b1.at && b1.goodAt > legacyAt, "Successful refresh on beta must become fresh: " + JSON.stringify(b1))
      need(refreshed.models.some(m => m.key === "lab/deepseek/deepseek-chat"), "Retained alpha DeepSeek model must survive failed refresh.")
    `)

    await runReloadScript(staleHome, `
      import * as catalog from "./src/catalog.ts"
      import { CATALOG_FRESH_MS } from "./src/model-list.ts"
      const need = (ok, what) => { if (!ok) throw new Error(what) }
      const staleAt = ${staleAt}
      const legacyAt = ${legacyAt}
      const reloaded = catalog.modelList()
      const a = reloaded.servers.find(s => s.id === "alpha")
      const b = reloaded.servers.find(s => s.id === "beta")
      need(a && !a.ok && !!a.why && a.at > staleAt && a.goodAt === staleAt && Date.now() - a.goodAt > CATALOG_FRESH_MS, "Persisted failure and stale goodAt must survive reload: " + JSON.stringify(a))
      need(b && b.ok && b.goodAt === b.at && b.goodAt > legacyAt, "Fresh beta snapshot must survive reload: " + JSON.stringify(b))
      const dsChatOpen = reloaded.models.find(m => m.key === "lab/deepseek/deepseek-chat")
      const dsChatRouter = reloaded.models.find(m => m.key === "openrouter/deepseek/deepseek-chat")
      need(dsChatOpen?.servers.find(s => s.id === "alpha")?.listed === true, "Retained alpha search-only DeepSeek model must survive reload.")
      need(dsChatRouter?.servers.find(s => s.id === "beta")?.listed === false, "Synthetic disabled-provider row must survive reload.")
    `)
  } finally {
    alphaState.failMcp = false
  }

  // Verify models.json exists on disk and contains NO token, email, plan, or displayName.
  const cacheJson = readFileSync(`${store.home}/models.json`, "utf8")
  need(cacheJson.includes("gemini-4-neon") && cacheJson.includes("gpt-6.3-astra"), "models.json must contain cached models.")

  // 6. Test t3.start() sends right option id for all 4 providers, clamps missing levels, preserves unknown typed values,
  //    and handles God configure readback + fallback (new thread + settle old, never found by title again).
  const repoDir = `${root}/bare.git`
  const workDir = `${root}/init-repo`
  mkdirSync(workDir, { recursive: true })
  const runGit = (args: string[], cwd?: string) => {
    const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
    need(r.exitCode === 0, `git ${args.join(" ")} failed: ${r.stderr.toString()}`)
  }
  runGit(["init", "--bare", repoDir])
  runGit(["init"], workDir)
  writeFileSync(`${workDir}/README.md`, "# Test\n")
  runGit(["add", "."], workDir)
  runGit(["commit", "-m", "init"], workDir)
  runGit(["remote", "add", "origin", repoDir], workDir)
  runGit(["push", "-u", "origin", "HEAD:main"], workDir)

  const proj = store.save("project", {
    id: "p1", name: "Demo", url: repoDir, branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "claudeAgent/claude-opus-5-6:medium", leader: "claudeAgent/claude-opus-5-6:high", party: "antigravity/gemini-4-neon:high", judge: "claudeAgent/claude-opus-5-6:high", helper: "claudeAgent/claude-haiku-5-5:low" },
  })
  const alphaServer = store.get("server", "alpha")!
  const betaServer = store.save("server", { ...store.get("server", "beta")!, id: "bravo", ssh: "bravo" })
  const godServer = store.save("server", { id: "beta-gods", ssh: "beta-gods", only: "gods", on: true, load: onlineLoad })
  // Query the same two catalog fixtures through role-appropriate server names.
  store.remove("server", "beta")
  await catalog.refreshModels()
  const readStoredThread = (who: "alpha" | "beta", id: string) => JSON.parse(readFileSync(`${root}/t3-${who}/threads/${id}.json`, "utf8"))

  // All 4 providers send their exact option id:
  const rClaude = await t3.start(alphaServer, proj, { title: "[Q1][T1] claude", message: "hi", model: "claudeAgent/claude-opus-5-6:high", base: "origin/main", branch: "b-claude" })
  const tClaude = readStoredThread("alpha", rClaude.thread)
  need(tClaude.options[0]?.id === "effort" && tClaude.options[0]?.value === "high", `claudeAgent option: ${JSON.stringify(tClaude.options)}`)

  const rAnti = await t3.start(alphaServer, proj, { title: "[Q1][T2] anti", message: "hi", model: "antigravity/gemini-4-neon:high", base: "origin/main", branch: "b-anti" })
  const tAnti = readStoredThread("alpha", rAnti.thread)
  need(tAnti.options[0]?.id === "thought_level" && tAnti.options[0]?.value === "high", `antigravity option: ${JSON.stringify(tAnti.options)}`)

  const rOpen = await t3.start(alphaServer, proj, { title: "[Q1][T3] open", message: "hi", model: "opencode/zai-coding-plan/glm-5.4:high", base: "origin/main", branch: "b-open" })
  const tOpen = readStoredThread("alpha", rOpen.thread)
  need(tOpen.options[0]?.id === "variant" && tOpen.options[0]?.value === "high", `opencode option: ${JSON.stringify(tOpen.options)}`)

  const rCodex = await t3.start(betaServer, proj, { title: "[Q1][T4] codex", message: "hi", model: "codex/gpt-6.3-astra:xhigh", base: "origin/main", branch: "b-codex" })
  const tCodex = readStoredThread("beta", rCodex.thread)
  need(tCodex.options[0]?.id === "reasoningEffort" && tCodex.options[0]?.value === "xhigh", `codex option: ${JSON.stringify(tCodex.options)}`)

  // Level a model lacks -> nearest lower (antigravity/gemini-4-neon has low..xhigh; asking for max -> xhigh; opencode glm-5.4 has low,high,max; asking for medium -> low),
  // and Run.model records the effective execution level rather than the un-clamped request.
  const rClamp1 = await t3.start(alphaServer, proj, { title: "[Q1][T5] clamp1", message: "hi", model: "antigravity/gemini-4-neon:max", base: "origin/main", branch: "b-clamp1" })
  const tClamp1 = readStoredThread("alpha", rClamp1.thread)
  need(tClamp1.options[0]?.id === "thought_level" && tClamp1.options[0]?.value === "xhigh", `clamp max->xhigh: ${JSON.stringify(tClamp1.options)}`)
  need(rClamp1.model === "antigravity/gemini-4-neon:xhigh", `rClamp1.model must record effective level xhigh: ${rClamp1.model}`)

  const rClamp2 = await t3.start(alphaServer, proj, { title: "[Q1][T6] clamp2", message: "hi", model: "opencode/zai-coding-plan/glm-5.4:medium", base: "origin/main", branch: "b-clamp2" })
  const tClamp2 = readStoredThread("alpha", rClamp2.thread)
  need(tClamp2.options[0]?.id === "variant" && tClamp2.options[0]?.value === "low", `clamp medium->low: ${JSON.stringify(tClamp2.options)}`)
  need(rClamp2.model === "opencode/zai-coding-plan/glm-5.4:low", `rClamp2.model must record effective level low: ${rClamp2.model}`)

  // DeepSeek requested at :high on beta (which only offers low while alpha offers low,high,max) sends low and records :low for evidence.
  const rDeepBeta = await t3.start(betaServer, proj, { title: "[Q1][T6b] deepseek-clamp", message: "hi", model: "opencode/opencode-go/deepseek-v4.1-flash:high", base: "origin/main", branch: "b-ds-clamp" })
  const tDeepBeta = readStoredThread("beta", rDeepBeta.thread)
  need(tDeepBeta.options[0]?.id === "variant" && tDeepBeta.options[0]?.value === "low", `beta DeepSeek clamp high->low: ${JSON.stringify(tDeepBeta.options)}`)
  need(rDeepBeta.model === "opencode/opencode-go/deepseek-v4.1-flash:low", `rDeepBeta.model must record effective level low, not high: ${rDeepBeta.model}`)
  const dsEnded = rDeepBeta.started + 50
  const dsEvidence = deepseekMod.deepSeekWork(
    [{ id: "t-ds-clamp", quest: "q-ds-clamp", n: 1, title: "Clamp", brief: "Clamp", after: [], role: "builder", state: "done", model: "opencode/opencode-go/deepseek-v4.1-flash:high", tries: 1, run: { ...rDeepBeta, ended: dsEnded } }],
    [{ id: "q-ds-clamp", n: 1, project: proj.id, title: "Clamp", goal: "Clamp", state: "delivered", round: 1, at: rDeepBeta.started, events: [{ what: "begun", n: 1, at: rDeepBeta.started, server: rDeepBeta.server, model: rDeepBeta.model }, { what: "done", n: 1, at: dsEnded, server: rDeepBeta.server }] }],
  )
  need(dsEvidence.length === 1 && dsEvidence[0]?.model === "opencode/opencode-go/deepseek-v4.1-flash:low", `deepSeekWork must report effective level low: ${JSON.stringify(dsEvidence)}`)

  // No level sends no option; model with no levels sends no option and records bare model key.
  const rNoLevel = await t3.start(alphaServer, proj, { title: "[Q1][T7] nolevel", message: "hi", model: "antigravity/gemini-4-neon", base: "origin/main", branch: "b-nolevel" })
  need(readStoredThread("alpha", rNoLevel.thread).rawOptions.length === 0 && rNoLevel.model === "antigravity/gemini-4-neon", `No level must send no --option and keep bare model: ${rNoLevel.model}`)
  const rEmptyLevels = await t3.start(alphaServer, proj, { title: "[Q1][T8] empty", message: "hi", model: "antigravity/gemini-pro-orchestrator-neon:high", base: "origin/main", branch: "b-empty" })
  need(readStoredThread("alpha", rEmptyLevels.thread).rawOptions.length === 0 && rEmptyLevels.model === "antigravity/gemini-pro-orchestrator-neon", `Model with empty levels must send no --option and drop :high: ${rEmptyLevels.model}`)

  // Unknown typed model stays and works with provider fallback option id.
  const rUnknown = await t3.start(betaServer, proj, { title: "[Q1][T9] old", message: "hi", model: "codex/gpt-old-typed:high", base: "origin/main", branch: "b-old" })
  const tUnknown = readStoredThread("beta", rUnknown.thread)
  need(tUnknown.provider === "codex" && tUnknown.model === "gpt-old-typed" && tUnknown.options[0]?.id === "reasoningEffort" && tUnknown.options[0]?.value === "high" && rUnknown.model === "codex/gpt-old-typed:high", `Unknown typed value: ${JSON.stringify(tUnknown)} run=${rUnknown.model}`)

  // Without logins Neon carries its effort in its name: no option is sent, and the run still records the effort under the familiar key.
  const servers = await import("../../src/servers.ts")
  const byAgent = servers.byAgent.run
  const gamma = { id: "gamma", ssh: "gamma", on: true }
  // A rented machine is reached over its own service. Here the made-up gamma answers for it.
  servers.byAgent.run = async (s, ...rest) => s.id === "neon-rented" ? servers.run(gamma, ...rest) : byAgent?.(s, ...rest)
  const fixtures = [
    store.save("server", { id: "neon-rented", ssh: "neon-rented", on: true, rented: { instance: "i-neon", state: "awake", made: Date.now() } }),
    store.save("server", { id: "neon-proxied", ssh: "gamma", on: true, proxied: true }),
  ]
  try {
    for (const at of fixtures) {
      for (const [wanted, name, recorded] of [
        ["antigravity/gemini-4-neon:high", "gemini-4-neon-high", "antigravity/gemini-4-neon:high"],
        ["antigravity/gemini-4-neon:max", "gemini-4-neon-xhigh", "antigravity/gemini-4-neon:xhigh"],
        ["antigravity/gemini-4-neon", "gemini-4-neon", "antigravity/gemini-4-neon"],
      ] as const) {
        const r = await t3.start(at, proj, { title: `[Q1][T10] ${at.id} ${wanted}`, message: "hi", model: wanted, base: "origin/main", branch: `b-${at.id}-${name}` })
        const sent = JSON.parse(readFileSync(`${root}/t3-gamma/threads/${r.thread}.json`, "utf8"))
        need(sent.provider === "opencode" && sent.model === `cliproxy/${name}` && sent.rawOptions.length === 0, `${at.id} ${wanted} sent wrong: ${JSON.stringify(sent)}`)
        need(r.model === recorded, `${at.id} ${wanted} must record ${recorded}: ${r.model}`)
      }
    }
  } finally {
    servers.byAgent.run = byAgent
    for (const at of fixtures) store.remove("server", at.id)
  }

  // God's old thread configure + readback:
  // (a) First God start creates thread 1.
  const g1 = await t3.start(godServer, proj, { title: "[GOD] Demo", message: "hello 1", model: "claudeAgent/claude-opus-5-6:medium", base: "origin/main", branch: "ichor/god-1" })
  // (b) Reconfigure succeeds & sticks -> reuses thread 1 with new model/option!
  const g2 = await t3.start(godServer, proj, { title: "[GOD] Demo", message: "hello 2", model: "antigravity/gemini-4-neon:high", base: "origin/main", branch: "ichor/god-2" })
  need(g2.thread === g1.thread, `Expected God thread reuse on good configure, got ${g2.thread} vs ${g1.thread}`)
  const tg2 = readStoredThread("alpha", g2.thread)
  need(tg2.provider === "antigravity" && tg2.model === "gemini-4-neon" && tg2.options[0]?.id === "thought_level" && tg2.options[0]?.value === "high", `Configured God thread wrong: ${JSON.stringify(tg2)}`)

  // (c) Configure exits 0 but option didn't stick (silent drop!) -> starts a NEW thread and settles the old one!
  alphaState.dropConfigureOption = true
  const g3 = await t3.start(godServer, proj, { title: "[GOD] Demo", message: "hello 3", model: "claudeAgent/claude-opus-5-6:high", base: "origin/main", branch: "ichor/god-3" })
  alphaState.dropConfigureOption = false
  need(g3.thread !== g1.thread, "Dropped option on configure must start a new God thread!")
  need(readStoredThread("alpha", g1.thread).settled === true, "Old God thread must be settled!")
  const tg3 = readStoredThread("alpha", g3.thread)
  need(tg3.provider === "claudeAgent" && tg3.model === "claude-opus-5-6" && tg3.options[0]?.id === "effort" && tg3.options[0]?.value === "high", `New God thread wrong: ${JSON.stringify(tg3)}`)

  // (d) Configure refused (exit 1) -> starts a NEW thread and settles g3; and even reusing same branch doesn't return g3!
  alphaState.refuseConfigure = true
  const g4 = await t3.start(godServer, proj, { title: "[GOD] Demo", message: "hello 4", model: "antigravity/gemini-4-neon:low", base: "origin/main", branch: "ichor/god-3" })
  alphaState.refuseConfigure = false
  need(g4.thread !== g3.thread && g4.thread !== g1.thread, "Refused configure must start a brand-new God thread (must not match old by title/branch)!")
  need(readStoredThread("alpha", g3.thread).settled === true, "Previous God thread g3 must be settled!")
  // Next call finds g4, NOT g3 or g1!
  const g5 = await t3.start(godServer, proj, { title: "[GOD] Demo", message: "hello 5", model: "antigravity/gemini-4-neon:medium", base: "origin/main", branch: "ichor/god-5" })
  need(g5.thread === g4.thread, `Expected follow-up God call to find g4 (${g4.thread}), got ${g5.thread}`)

  // 7. Live HTTP & WebSocket server tests: GET /models, POST /models/refresh, model.star, guest 401/403, origin 403, secret leak checks.
  let asked = new URLSearchParams()
  const ts = fakeTs()
  const fakeOAuth = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(r): Promise<Response> {
      const p = new URL(r.url).pathname
      if (p === "/oauth/userinfo") return Response.json({ sub: "guest-1", email: "guest@example.com", email_verified: true, name: "Guest" })
      if (p !== "/oauth/token") return fetch(ts.url + p + new URL(r.url).search, {
        method: r.method, headers: r.headers, body: r.method === "GET" || r.method === "HEAD" ? undefined : await r.arrayBuffer(),
      })
      const form = new URLSearchParams(await r.text())
      if (createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) return new Response(null, { status: 400 })
      const claims = { iss: oauthUrl, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "guest-1", nonce: asked.get("nonce") }
      return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
    },
  })
  const oauthUrl = `http://127.0.0.1:${fakeOAuth.port}`
  const appHome = mkdtempSync(`${tmpdir()}/ichor-catalog-app-`)
  const port = freePort()
  const appUrl = `http://127.0.0.1:${port}`
  const app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: `${import.meta.dir}/../..`,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      HOME: root,
      ICHOR_HOME: appHome,
      ICHOR_NAME: "hub",
      ICHOR_PORT: `${port}`,
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: appUrl,
      ICHOR_OWNER: "owner@example.com",
      ICHOR_EMPTY: "1",
      ...ts.env,
      TS_URL: oauthUrl,
      TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
    },
  })
  const appOutP = new Response(app.stdout).text()
  const appErrP = new Response(app.stderr).text()

  const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
  const stay = (path: string, init: RequestInit = {}) => fetch(appUrl + path, { redirect: "manual", ...init })

  try {
    for (let i = 0; ; i++) {
      if (await fetch(`${appUrl}/health`).then(r => r.ok, () => false)) break
      if (app.exitCode !== null) throw new Error(`Ichor exited ${app.exitCode}: ${await appErrP}`)
      need(i < 600, "Ichor app did not start.")
      await Bun.sleep(25)
    }

    // Unauthenticated -> 401 on GET /models and POST /models/refresh (with valid origin); 403 on wrong/missing origin.
    need((await stay("/models")).status === 401, "Anonymous GET /models must be 401.")
    need((await stay("/models", { headers: { origin: "https://evil.test" } })).status === 403, "Wrong origin GET /models must be 403.")
    need((await stay("/models/refresh", { method: "POST" })).status === 403, "POST /models/refresh without origin must be 403.")
    need((await stay("/models/refresh", { method: "POST", headers: { origin: appUrl } })).status === 401, "Anonymous POST /models/refresh must be 401.")

    // Sign in owner via open key.
    const key = readFileSync(`${appHome}/key`, "utf8").trim()
    const ownerCookie = cookieOf(await stay(`/open/${key}`), "ichor")
    need(ownerCookie, "Owner sign-in failed.")

    // Open owner WebSocket, register alpha & bravo servers, invite a guest.
    const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie: ownerCookie, origin: appUrl } } as never)
    const told: any[] = []
    const docs = new Map<string, Record<string, unknown>>()
    ws.onmessage = e => {
      const m = JSON.parse(String(e.data))
      const key = m.kind + " " + (m.doc?.id ?? m.id)
      if (m.set && m.id) {
        m.doc = { ...docs.get(key), ...m.set }
        for (const field of m.drop ?? []) delete m.doc[field]
      }
      if (m.doc) docs.set(key, m.doc)
      told.push(m)
    }
    const until = async <T>(what: string, fn: (m: any) => T): Promise<NonNullable<T>> => {
      for (const end = Date.now() + 15_000; Date.now() < end; await Bun.sleep(10)) {
        for (const m of told) { const hit = fn(m); if (hit) return hit as NonNullable<T> }
      }
      throw new Error(what)
    }
    await until("owner hello", m => m.hello)
    ws.send(JSON.stringify({ order: "server", id: "alpha", ssh: "alpha", on: true }))
    ws.send(JSON.stringify({ order: "server", id: "bravo", ssh: "bravo", on: true }))
    await until("bravo saved", m => m.kind === "server" && m.doc?.id === "bravo")
    // Somebody is let into a God and signs in.
    ws.send(JSON.stringify({ order: "project", name: "Harbor", url: "https://example.invalid/harbor.git" }))
    const harbor = await until("workspace made", m => m.kind === "project" && m.doc?.name === "Harbor" && m.doc)
    ws.send(JSON.stringify({ order: "people.add", project: harbor.id, email: "guest@example.com" }))
    await until("person let in", m => m.kind === "project" && m.doc?.expected?.length)
    const j1 = await stay("/auth/login")
    const oauthCookie = cookieOf(j1, "ichor-login")
    asked = new URL(j1.headers.get("location")!).searchParams
    const cb = await stay(`/auth/callback?code=ok&state=${asked.get("state")}`, { headers: { cookie: oauthCookie } })
    const guestCookie = cookieOf(cb, "ichor")
    need(guestCookie, "Guest sign-in failed.")

    // A member reads the list, but never reads it anew and sets no stars. Taken out of their God, the list is closed too.
    need((await stay("/models", { headers: { cookie: guestCookie } })).status === 200, "A member must see the models.")
    need((await stay("/models/refresh", { method: "POST", headers: { cookie: guestCookie, origin: appUrl } })).status === 403, "Guest POST /models/refresh must be 403.")
    const gws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie: guestCookie, origin: appUrl } } as never)
    const gtold: any[] = []
    gws.onmessage = e => gtold.push(JSON.parse(String(e.data)))
    for (const end = Date.now() + 15_000; Date.now() < end && !gtold.some(m => m.hello);) await Bun.sleep(10)
    gws.send(JSON.stringify({ order: "model.star", model: "antigravity/gemini-4-neon", on: true }))
    for (const end = Date.now() + 15_000; Date.now() < end && !gtold.some(m => m.wrong);) await Bun.sleep(10)
    need(gtold.some(m => typeof m.wrong === "string" && /owner/i.test(m.wrong)), `Guest model.star must be rejected: ${JSON.stringify(gtold)}`)
    gws.close()
    told.length = 0
    ws.send(JSON.stringify({ order: "people.remove", project: harbor.id, user: "guest-1" }))
    await until("person taken out", m => m.kind === "project" && m.doc?.id === harbor.id && !m.doc.members?.length)
    need((await stay("/models", { headers: { cookie: guestCookie } })).status === 403, "Somebody without a God must not see the models.")

    // Owner POST /models/refresh & GET /models work!
    const refRes = await stay("/models/refresh", { method: "POST", headers: { cookie: ownerCookie, origin: appUrl } })
    need(refRes.status === 200, `Owner POST /models/refresh failed: ${refRes.status}`)
    const refText = await refRes.text()
    const refJson = JSON.parse(refText) as { at: number; models: { key: string; star: boolean }[]; servers: { id: string; ok: boolean }[] }
    need(refJson.servers.length === 2 && refJson.servers.every(s => s.ok), `Expected 2 ok servers from HTTP refresh: ${refText}`)
    need(refJson.models.find(m => m.key === "antigravity/gemini-4-neon")?.star === true, "Server favorite should count before owner sets stars.")
    need(refJson.models.find(m => m.key === "opencode/zai-coding-plan/glm-5.4")?.star === false, "Non-favorite should start unstarred.")

    // Slow server read (> 10 s, longer than Bun.serve's default idle timeout) must complete over POST /models/refresh!
    alphaState.delayMs = 13_000
    const slowStart = Date.now()
    let slowRes: Response
    try {
      slowRes = await stay("/models/refresh", { method: "POST", headers: { cookie: ownerCookie, origin: appUrl } })
    } finally {
      alphaState.delayMs = 0
    }
    const slowMs = Date.now() - slowStart
    need(slowMs >= 12_500, `Expected slow refresh to take > 10 s, took ${slowMs}ms`)
    need(slowRes.status === 200, `Slow POST /models/refresh (>10s) failed: ${slowRes.status}`)
    const slowJson = await slowRes.json() as { at: number; servers: { id: string; ok: boolean; at: number; goodAt?: number; why?: string }[]; models: { key: string }[] }
    need(slowJson.at > refJson.at, `Slow POST /models/refresh did not return a newer timestamp (${slowJson.at} <= ${refJson.at})`)
    need(slowJson.servers.length === 2 && slowJson.servers.every(s => s.ok), `Slow refresh missing ok servers: ${JSON.stringify(slowJson.servers)}`)
    const appAlphaGoodAt = slowJson.servers.find(s => s.id === "alpha")!.goodAt!
    need(appAlphaGoodAt === slowJson.servers.find(s => s.id === "alpha")!.at && appAlphaGoodAt > 0, `Slow refresh must include alpha goodAt: ${JSON.stringify(slowJson.servers)}`)
    need(slowJson.models.some(m => m.key === "antigravity/gemini-4-neon"), "Slow refresh missing expected models.")

    // Owner stars glm-5.4 and unstars gemini-4-neon via `model.star` order.
    ws.send(JSON.stringify({ order: "model.star", model: "opencode/zai-coding-plan/glm-5.4", on: true }))
    await until("star glm-5.4 saved", m => m.kind === "settings" && Array.isArray(m.doc?.stars) && m.doc.stars.includes("opencode/zai-coding-plan/glm-5.4"))
    ws.send(JSON.stringify({ order: "model.star", model: "antigravity/gemini-4-neon", on: false }))
    await until("unstar neon saved", m => m.kind === "settings" && Array.isArray(m.doc?.stars) && !m.doc.stars.includes("antigravity/gemini-4-neon"))

    const getRes = await stay("/models", { headers: { cookie: ownerCookie } })
    need(getRes.status === 200, `Owner GET /models failed: ${getRes.status}`)
    const getText = await getRes.text()
    const getJson = JSON.parse(getText) as { models: { key: string; star: boolean }[] }
    need(getJson.models.find(m => m.key === "opencode/zai-coding-plan/glm-5.4")?.star === true, "Owner starred glm-5.4 must be true.")
    need(getJson.models.find(m => m.key === "antigravity/gemini-4-neon")?.star === false, "Owner unstarred gemini-4-neon must be false.")
    need(getJson.models.find(m => m.key === "codex/gpt-6.3-astra")?.star === true, "Existing server favorite astra must remain starred when owner toggled others.")

    // Trigger a failed refresh on alpha over HTTP so models.json persists the failed status + goodAt before restart.
    await Bun.sleep(5)
    alphaState.failMcp = true
    const failHttpRes = await stay("/models/refresh", { method: "POST", headers: { cookie: ownerCookie, origin: appUrl } })
    need(failHttpRes.status === 200, `Failed-server POST /models/refresh failed: ${failHttpRes.status}`)
    const failHttpJson = await failHttpRes.json() as { servers: { id: string; ok: boolean; at: number; goodAt?: number; why?: string }[]; models: { key: string }[] }
    const failHttpAlpha = failHttpJson.servers.find(s => s.id === "alpha")!
    need(!failHttpAlpha.ok && !!failHttpAlpha.why && failHttpAlpha.goodAt === appAlphaGoodAt && failHttpAlpha.at > appAlphaGoodAt, `HTTP failed refresh must carry goodAt: ${JSON.stringify(failHttpAlpha)}`)

    ws.close()
    app.kill("SIGTERM")
    await app.exited
    const [appOut, appErr] = await Promise.all([appOutP, appErrP])

    // 7b. Restart app against the same appHome: GET /models must immediately serve cached models, failed status, and goodAt from models.json!
    const app2 = Bun.spawn([process.execPath, "src/main.ts"], {
      cwd: `${import.meta.dir}/../..`,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH!,
        HOME: root,
        ICHOR_HOME: appHome,
        ICHOR_NAME: "hub",
        ICHOR_PORT: `${port}`,
        ICHOR_HOST: "127.0.0.1",
        ICHOR_ORIGIN: appUrl,
        ICHOR_OWNER: "owner@example.com",
        ICHOR_EMPTY: "1",
        ...ts.env,
      },
    })
    try {
      for (let i = 0; ; i++) {
        if (await fetch(`${appUrl}/health`).then(r => r.ok, () => false)) break
        need(i < 600 && app2.exitCode === null, "Restarted Ichor app did not start.")
        await Bun.sleep(25)
      }
      const key2 = readFileSync(`${appHome}/key`, "utf8").trim()
      const ownerCookie2 = cookieOf(await stay(`/open/${key2}`), "ichor")
      const restartedRes = await stay("/models", { headers: { cookie: ownerCookie2 } })
      need(restartedRes.status === 200, `Restarted GET /models failed: ${restartedRes.status}`)
      const restartedJson = await restartedRes.json() as { models: { key: string; star: boolean }[]; servers: { id: string; ok: boolean; at: number; goodAt?: number; why?: string }[] }
      need(restartedJson.models.some(m => m.key === "antigravity/gemini-4-neon"), "Restarted app must load cached models from models.json.")
      need(restartedJson.models.find(m => m.key === "opencode/zai-coding-plan/glm-5.4")?.star === true, "Restarted app must preserve owner stars.")
      const restartedAlpha = restartedJson.servers.find(s => s.id === "alpha")!
      need(restartedAlpha && !restartedAlpha.ok && !!restartedAlpha.why && restartedAlpha.goodAt === appAlphaGoodAt && restartedAlpha.at > appAlphaGoodAt, `Restarted app must preserve persisted failure and goodAt: ${JSON.stringify(restartedAlpha)}`)
    } finally {
      alphaState.failMcp = false
      app2.kill("SIGTERM")
      await app2.exited
    }

    // 8. Secret & PII check across EVERY output, file, log, and curl argv!
    const allTokens = [...alphaState.issuedTokens, ...betaState.issuedTokens, ...gammaState.issuedTokens]
    need(allTokens.length >= 4, `Expected issued tokens to check, got ${allTokens.length}`)
    const appModelsFile = existsSync(`${appHome}/models.json`) ? readFileSync(`${appHome}/models.json`, "utf8") : ""
    const curlArgs = existsSync(curlArgsLog) ? readFileSync(curlArgsLog, "utf8") : ""
    const surfaces: [string, string][] = [
      ["models.json (unit)", cacheJson],
      ["models.json (app)", appModelsFile],
      ["POST /models/refresh", refText],
      ["GET /models", getText],
      ["curl argv", curlArgs],
      ["unit logs", logged.join("\n")],
      ["app stdout", appOut],
      ["app stderr", appErr],
    ]
    for (const [label, text] of surfaces) {
      need(!text.includes(SECRET_TOKEN_PREFIX), `MCP token prefix leaked into ${label}!`)
      for (const tok of allTokens) need(!text.includes(tok), `Issued MCP token leaked into ${label}!`)
      need(!text.includes(SECRET_EMAIL), `Account email leaked into ${label}!`)
      need(!text.includes(SECRET_PLAN), `Account plan leaked into ${label}!`)
      need(!text.includes(SECRET_DISPLAY), `Account displayName leaked into ${label}!`)
    }
    // Also verify no "T3 Code" in any user-facing HTTP output or models.json.
    for (const [label, text] of [["models.json", cacheJson], ["POST /models/refresh", refText], ["GET /models", getText]] as const) {
      need(!/t3 code/i.test(text), `"T3 Code" appeared in ${label}!`)
    }
  } finally {
    if (app.exitCode === null) app.kill("SIGKILL")
    fakeOAuth.stop(true)
    await ts.close()
    rmSync(appHome, { recursive: true, force: true })
  }

  origLog("catalog tests passed")
} catch (e) {
  exitCode = 1
  origErr(e)
} finally {
  console.warn = origWarn
  console.error = origErr
  controlServer.stop(true)
}
process.exit(exitCode)
