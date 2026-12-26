/**
 * Tests for the real model catalog, per-provider option ids, level resolution, God configure readback/fallback,
 * caching across failed reads, owner-only HTTP routes and stars, and secret/PII redaction.
 */
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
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
export T3CODE_HOME="${root}/t3-$host"
exec bash -c "$cmd"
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

function capabilitiesFor(who: "alpha" | "beta", search?: string) {
  const q = (search ?? "").toLowerCase()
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
      { id: "opencode-go/deepseek-v4.1-flash", label: "DeepSeek V4.1 Flash", options: [{ id: "variant", values: ["t3:default", "low", "high", "max"], default: "t3:default" }] },
      { id: "opencode-go/glm-5.3-fast", label: "GLM-5.3 Fast", options: [{ id: "variant", values: ["t3:default", "low", "high", "max"], default: "t3:default" }] },
      { id: "opencode-go/kimi-k3.2-flash", label: "Kimi K3.2 Flash", options: [{ id: "variant", values: ["t3:default", "low", "high"], default: "t3:default" }] },
    ]
    const openShown = q
      ? openAll.filter(m => m.id.toLowerCase().includes(q) || m.label.toLowerCase().includes(q))
      : openAll.slice(0, 2)
    return {
      providers: [
        { providerInstanceId: "claudeAgent", driverKind: "claudeAgent", canRunChildTask: true, constraints: [], models: q ? claudeModels.filter(m => m.id.includes(q)) : claudeModels },
        { providerInstanceId: "antigravity", driverKind: "antigravity", canRunChildTask: true, constraints: [], models: q ? antiModels.filter(m => m.id.includes(q)) : antiModels },
        { providerInstanceId: "opencode", driverKind: "opencode", canRunChildTask: true, constraints: [], models: openShown, ...(q ? {} : { omittedModels: 3 }) },
        { providerInstanceId: "codex", driverKind: "codex", canRunChildTask: false, constraints: ["Codex CLI is not signed in. Sign in to T3 Code first."], models: [] },
        { providerInstanceId: "cursor", driverKind: "cursor", canRunChildTask: false, constraints: ["Provider instance is disabled."], models: [{ id: "auto" }] },
      ],
    }
  }
  // beta has codex (with gpt-6.3-astra + omitted search model gpt-6-luna) and claudeAgent, no antigravity
  const codexAll = [
    { id: "gpt-6.3-astra", favorite: true, options: [{ id: "reasoningEffort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }, { id: "serviceTier", values: ["default", "priority"], default: "default" }] },
    { id: "gpt-6-luna", options: [{ id: "reasoningEffort", values: ["low", "medium", "high"], default: "medium" }] },
  ]
  const claudeBeta = [
    { id: "claude-opus-5-6", label: "Claude Opus 5.6", favorite: true, options: [{ id: "effort", values: ["low", "medium", "high", "xhigh", "max"], default: "medium" }] },
  ]
  return {
    providers: [
      { providerInstanceId: "claudeAgent", driverKind: "claudeAgent", canRunChildTask: true, constraints: [], models: q ? claudeBeta.filter(m => m.id.includes(q)) : claudeBeta },
      { providerInstanceId: "codex", driverKind: "codex", canRunChildTask: true, constraints: [], models: q ? codexAll.filter(m => m.id.includes(q)) : [codexAll[0]!], ...(q ? {} : { omittedModels: 1 }) },
    ],
  }
}

const controlServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 60,
  async fetch(r) {
    const url = new URL(r.url)
    const who = url.pathname.startsWith("/alpha") ? "alpha" : "beta"
    const st = who === "alpha" ? alphaState : betaState

    if (url.pathname.endsWith("/session/issue")) {
      const body = await r.json() as { subject?: string }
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
      const rpc = await r.json() as { id?: unknown; method?: string; params?: { name?: string; arguments?: { search?: string } } }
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

// Install fake t3 binaries for both alpha and beta.
function installFakeT3(who: "alpha" | "beta") {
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
  const r = await fetch(\`\${base}/session/issue\`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ subject: flag("--subject") ?? "" }) })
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

// Import Ichor modules after environment is prepared.
const store = await import("../../src/store.ts")
const catalog = await import("../../src/catalog.ts")
const modelListMod = await import("../../src/model-list.ts")
const t3 = await import("../../src/t3.ts")

// Capture console logs to verify no token or email is ever logged.
const logged: string[] = []
const origWarn = console.warn, origErr = console.error, origLog = console.log
console.warn = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); origWarn(...a) }
console.error = (...a: unknown[]) => { logged.push(a.map(String).join(" ")); origErr(...a) }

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
  need(modelListMod.makerOf("opencode", "opencode-go/deepseek-v4.1-flash") === "DeepSeek", "DeepSeek maker")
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
  need(alphaSrv.ok && alphaSrv.more === 1, `Expected alpha ok with 1 still omitted (2+3 total - 4 found), got ${JSON.stringify(alphaSrv)}`)
  need(betaSrv.ok && betaSrv.more === 0, `Expected beta ok with 0 still omitted (1+1 total - 2 found), got ${JSON.stringify(betaSrv)}`)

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
  need(astraBeta?.can === true && astraBeta.until === futureReset, `Expected beta codex limited until ${futureReset}, got ${JSON.stringify(astraBeta)}`)
  need(astraAlpha?.can === false && astraAlpha.why === "Not signed in", `Expected alpha codex Not signed in, got ${JSON.stringify(astraAlpha)}`)

  // Cursor disabled shows plain "Turned off on this server".
  const cursorAuto = list1.models.find(m => m.key === "cursor/auto")!
  need(cursorAuto?.servers[0]?.can === false && cursorAuto.servers[0].why === "Turned off on this server", `Bad cursor why: ${JSON.stringify(cursorAuto)}`)

  // Limits matching:
  // - opencode `go_rolling` (100%) limits `opencode-go/*` ONLY, NOT `zai-coding-plan/glm-5.4`!
  const dsFlash = list1.models.find(m => m.key === "opencode/opencode-go/deepseek-v4.1-flash")!
  need(dsFlash.servers.find(s => s.id === "alpha")?.until === futureReset, `opencode-go model should be limited: ${JSON.stringify(dsFlash)}`)
  need(glm54.servers.find(s => s.id === "alpha")?.until === undefined, `zai-coding-plan model must NOT be limited by go_*: ${JSON.stringify(glm54)}`)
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
  need(catalog.canRun("alpha", "opencode/some-omitted-model") === true, "alpha opencode incomplete (more=1) -> unknown is true")
  need(catalog.canRun("beta", "antigravity/gemini-4-neon") === false, "beta lacks antigravity while alpha knows it")
  need(catalog.canRun("away", "codex/gpt-6.3-astra") === true, "unqueried server -> unknown is true")
  need(catalog.canRun("alpha", "customProvider/old-model:high") === true, "unknown typed provider -> unknown is true")

  // 5. Failed read keeps the cached list (and revokes session even on MCP error!), and limits failure still lets list work.
  const revokedBeforeFail = alphaState.revoked.length
  alphaState.failMcp = true
  betaState.failLimits = true
  const afterFail = await catalog.refreshModels()
  need(alphaState.sessions.size === 0 && alphaState.revoked.length === revokedBeforeFail + 1, "Alpha session must be revoked even when MCP fails!")
  const alphaAfter = afterFail.servers.find(s => s.id === "alpha")!
  const betaAfter = afterFail.servers.find(s => s.id === "beta")!
  need(!alphaAfter.ok && !!alphaAfter.why && !/t3 code/i.test(alphaAfter.why), `Alpha should report plain error: ${JSON.stringify(alphaAfter)}`)
  need(afterFail.models.some(m => m.key === "antigravity/gemini-4-neon"), "Failed read must NEVER empty cached models!")
  need(betaAfter.ok && afterFail.models.some(m => m.key === "codex/gpt-6.3-astra"), "Limits command failure must still keep model list working.")
  alphaState.failMcp = false
  betaState.failLimits = false
  await catalog.refreshModels()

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
  const betaServer = store.get("server", "beta")!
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

  // Level a model lacks -> nearest lower (antigravity/gemini-4-neon has low..xhigh; asking for max -> xhigh; opencode glm-5.4 has low,high,max; asking for medium -> low).
  const rClamp1 = await t3.start(alphaServer, proj, { title: "[Q1][T5] clamp1", message: "hi", model: "antigravity/gemini-4-neon:max", base: "origin/main", branch: "b-clamp1" })
  const tClamp1 = readStoredThread("alpha", rClamp1.thread)
  need(tClamp1.options[0]?.id === "thought_level" && tClamp1.options[0]?.value === "xhigh", `clamp max->xhigh: ${JSON.stringify(tClamp1.options)}`)

  const rClamp2 = await t3.start(alphaServer, proj, { title: "[Q1][T6] clamp2", message: "hi", model: "opencode/zai-coding-plan/glm-5.4:medium", base: "origin/main", branch: "b-clamp2" })
  const tClamp2 = readStoredThread("alpha", rClamp2.thread)
  need(tClamp2.options[0]?.id === "variant" && tClamp2.options[0]?.value === "low", `clamp medium->low: ${JSON.stringify(tClamp2.options)}`)

  // No level sends no option; model with no levels sends no option.
  const rNoLevel = await t3.start(alphaServer, proj, { title: "[Q1][T7] nolevel", message: "hi", model: "antigravity/gemini-4-neon", base: "origin/main", branch: "b-nolevel" })
  need(readStoredThread("alpha", rNoLevel.thread).rawOptions.length === 0, "No level must send no --option")
  const rEmptyLevels = await t3.start(alphaServer, proj, { title: "[Q1][T8] empty", message: "hi", model: "antigravity/gemini-pro-orchestrator-neon:high", base: "origin/main", branch: "b-empty" })
  need(readStoredThread("alpha", rEmptyLevels.thread).rawOptions.length === 0, "Model with empty levels must send no --option")

  // Unknown typed model stays and works with provider fallback option id.
  const rUnknown = await t3.start(betaServer, proj, { title: "[Q1][T9] old", message: "hi", model: "codex/gpt-old-typed:high", base: "origin/main", branch: "b-old" })
  const tUnknown = readStoredThread("beta", rUnknown.thread)
  need(tUnknown.provider === "codex" && tUnknown.model === "gpt-old-typed" && tUnknown.options[0]?.id === "reasoningEffort" && tUnknown.options[0]?.value === "high", `Unknown typed value: ${JSON.stringify(tUnknown)}`)

  // God's old thread configure + readback:
  // (a) First God start creates thread 1.
  const g1 = await t3.start(alphaServer, proj, { title: "[GOD] Demo", message: "hello 1", model: "claudeAgent/claude-opus-5-6:medium", base: "origin/main", branch: "ichor/god-1" })
  // (b) Reconfigure succeeds & sticks -> reuses thread 1 with new model/option!
  const g2 = await t3.start(alphaServer, proj, { title: "[GOD] Demo", message: "hello 2", model: "antigravity/gemini-4-neon:high", base: "origin/main", branch: "ichor/god-2" })
  need(g2.thread === g1.thread, `Expected God thread reuse on good configure, got ${g2.thread} vs ${g1.thread}`)
  const tg2 = readStoredThread("alpha", g2.thread)
  need(tg2.provider === "antigravity" && tg2.model === "gemini-4-neon" && tg2.options[0]?.id === "thought_level" && tg2.options[0]?.value === "high", `Configured God thread wrong: ${JSON.stringify(tg2)}`)

  // (c) Configure exits 0 but option didn't stick (silent drop!) -> starts a NEW thread and settles the old one!
  alphaState.dropConfigureOption = true
  const g3 = await t3.start(alphaServer, proj, { title: "[GOD] Demo", message: "hello 3", model: "claudeAgent/claude-opus-5-6:high", base: "origin/main", branch: "ichor/god-3" })
  alphaState.dropConfigureOption = false
  need(g3.thread !== g1.thread, "Dropped option on configure must start a new God thread!")
  need(readStoredThread("alpha", g1.thread).settled === true, "Old God thread must be settled!")
  const tg3 = readStoredThread("alpha", g3.thread)
  need(tg3.provider === "claudeAgent" && tg3.model === "claude-opus-5-6" && tg3.options[0]?.id === "effort" && tg3.options[0]?.value === "high", `New God thread wrong: ${JSON.stringify(tg3)}`)

  // (d) Configure refused (exit 1) -> starts a NEW thread and settles g3; and even reusing same branch doesn't return g3!
  alphaState.refuseConfigure = true
  const g4 = await t3.start(alphaServer, proj, { title: "[GOD] Demo", message: "hello 4", model: "antigravity/gemini-4-neon:low", base: "origin/main", branch: "ichor/god-3" })
  alphaState.refuseConfigure = false
  need(g4.thread !== g3.thread && g4.thread !== g1.thread, "Refused configure must start a brand-new God thread (must not match old by title/branch)!")
  need(readStoredThread("alpha", g3.thread).settled === true, "Previous God thread g3 must be settled!")
  // Next call finds g4, NOT g3 or g1!
  const g5 = await t3.start(alphaServer, proj, { title: "[GOD] Demo", message: "hello 5", model: "antigravity/gemini-4-neon:medium", base: "origin/main", branch: "ichor/god-5" })
  need(g5.thread === g4.thread, `Expected follow-up God call to find g4 (${g4.thread}), got ${g5.thread}`)

  // 7. Live HTTP & WebSocket server tests: GET /models, POST /models/refresh, model.star, guest 401/403, origin 403, secret leak checks.
  let asked = new URLSearchParams()
  const fakeOAuth = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(r): Promise<Response> {
      const p = new URL(r.url).pathname
      if (p === "/oauth/userinfo") return Response.json({ sub: "guest-1", email: "guest@example.com", email_verified: true, name: "Guest" })
      const form = new URLSearchParams(await r.text())
      if (p !== "/oauth/token" || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) return new Response(null, { status: 400 })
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
      ICHOR_NAME: "catalog-host", // beta is a worker in this fixture.
      ICHOR_PORT: `${port}`,
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: appUrl,
      ICHOR_OWNER: "owner@example.com",
      ICHOR_EMPTY: "1",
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

    // Open owner WebSocket, register alpha & beta servers, invite a guest.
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
    ws.send(JSON.stringify({ order: "server", id: "beta", ssh: "beta", on: true }))
    await until("beta saved", m => m.kind === "server" && m.doc?.id === "beta")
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
    const slowJson = await slowRes.json() as { at: number; servers: { id: string; ok: boolean }[]; models: { key: string }[] }
    need(slowJson.at > refJson.at, `Slow POST /models/refresh did not return a newer timestamp (${slowJson.at} <= ${refJson.at})`)
    need(slowJson.servers.length === 2 && slowJson.servers.every(s => s.ok), `Slow refresh missing ok servers: ${JSON.stringify(slowJson.servers)}`)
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

    ws.close()
    app.kill("SIGTERM")
    await app.exited
    const [appOut, appErr] = await Promise.all([appOutP, appErrP])

    // 7b. Restart app against the same appHome: GET /models must immediately serve cached models from models.json even before refresh!
    const app2 = Bun.spawn([process.execPath, "src/main.ts"], {
      cwd: `${import.meta.dir}/../..`,
      stdout: "pipe",
      stderr: "pipe",
      env: {
        PATH: process.env.PATH!,
        HOME: root,
        ICHOR_HOME: appHome,
        ICHOR_NAME: "catalog-host", // beta is a worker in this fixture.
        ICHOR_PORT: `${port}`,
        ICHOR_HOST: "127.0.0.1",
        ICHOR_ORIGIN: appUrl,
        ICHOR_OWNER: "owner@example.com",
        ICHOR_EMPTY: "1",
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
      const restartedJson = await restartedRes.json() as { models: { key: string; star: boolean }[] }
      need(restartedJson.models.some(m => m.key === "antigravity/gemini-4-neon"), "Restarted app must load cached models from models.json.")
      need(restartedJson.models.find(m => m.key === "opencode/zai-coding-plan/glm-5.4")?.star === true, "Restarted app must preserve owner stars.")
    } finally {
      app2.kill("SIGTERM")
      await app2.exited
    }

    // 8. Secret & PII check across EVERY output, file, log, and curl argv!
    const allTokens = [...alphaState.issuedTokens, ...betaState.issuedTokens]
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
