/** Reads the real model catalog and usage limits from each server over T3 Code's MCP endpoint, and caches the last good list. */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { soundSummary } from "./hearing.ts"
import {
  CATALOG_FRESH_MS,
  defaultOptionId,
  extractLevelOption,
  humanName,
  isFlash,
  makerOf,
  modelRouteAllowed,
  OPEN_CODE_CHOICE,
  plainWhy,
  splitModel,
  validModelKey,
  windowMatches,
  type LevelOptionId,
  type Model,
  type ModelList,
  type ModelServer,
  type RawOption,
  type ServerCatalog,
} from "./model-list.ts"
import { answers, rentedCan } from "./rent-models.ts"
import { all, get, home, save } from "./store.ts"
import { mcpEndpointScript } from "./t3-mcp.ts"
import { cli } from "./t3.ts"
import type { Server } from "./types.ts"

const INITIAL_WAIT_MS = 10_000
const SEARCH_TERMS = "gpt claude gemini glm deepseek kimi minimax qwen grok llama mistral o3 o4 free"

/** Stored per-model info from one server. Contains no secrets, emails, or raw errors. */
type CachedModel = {
  id: string
  key: string
  name: string
  maker: string
  optionId?: LevelOptionId
  levels: string[]
  level?: string
  favorite: boolean
  until?: number
}

type CachedProvider = {
  id: string
  driver: string
  canRun: boolean
  why?: string
  more: number
  models: CachedModel[]
}

type ServerSnapshot = {
  id: string
  at: number
  ok: boolean
  more: number
  why?: string
  /** Last successful provider/model data, retained across failed reads. */
  goodAt?: number
  providers: CachedProvider[]
}

type DiskCache = {
  v: 1
  servers: ServerSnapshot[]
}

const cachePath = () => `${home}/models.json`
const snapshots = new Map<string, ServerSnapshot>()
let inflight: Promise<ModelList> | undefined

function snapshotGoodAt(s: Pick<ServerSnapshot, "at" | "ok" | "goodAt">): number | undefined {
  if (typeof s.goodAt === "number" && Number.isFinite(s.goodAt)) return s.goodAt
  if (s.ok && typeof s.at === "number" && Number.isFinite(s.at)) return s.at
  return undefined
}

function failedSnapshot(serverId: string, prev: ServerSnapshot | undefined, why: string, now: number): ServerSnapshot {
  const goodAt = prev ? snapshotGoodAt(prev) : undefined
  if (prev && (prev.providers.length || goodAt !== undefined)) {
    return {
      ...prev,
      at: now,
      ok: false,
      why,
      ...(goodAt !== undefined ? { goodAt } : {}),
    }
  }
  return { id: serverId, at: now, ok: false, more: 0, why, providers: [] }
}

export function loadModelCache() {
  try {
    const p = cachePath()
    if (!existsSync(p)) return
    const parsed = JSON.parse(readFileSync(p, "utf8")) as Partial<DiskCache>
    if (!Array.isArray(parsed?.servers)) return
    for (const s of parsed.servers) {
      if (!s || typeof s.id !== "string" || !Array.isArray(s.providers)) continue
      const goodAt = snapshotGoodAt(s)
      const { goodAt: _drop, ...rest } = s
      snapshots.set(s.id, goodAt !== undefined ? { ...rest, goodAt } : rest)
    }
  } catch (e) {
    console.warn("Could not read cached models.json:", e instanceof Error ? e.message : String(e))
  }
}

function saveCache() {
  try {
    const payload: DiskCache = { v: 1, servers: [...snapshots.values()] }
    const p = cachePath()
    const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    writeFileSync(tmp, JSON.stringify(payload), { mode: 0o600 })
    renameSync(tmp, p)
  } catch (e) {
    console.warn("Could not save models.json:", e instanceof Error ? e.message : String(e))
  }
}

loadModelCache()

/** Run beside T3. Only validated base and search results cross SSH, in request order. */
const readClient = String.raw`
const { execFile } = require("node:child_process")
const token = require("node:fs").readFileSync(0, "utf8")
const deadline = Date.now() + Number(process.env.BUDGET)
const transient = new Error("transient")
const denied = new Error("auth")
const invalid = new Error("invalid")
const object = x => x && typeof x === "object" && !Array.isArray(x)

function response(body, id) {
  const events = body.trimStart().startsWith("{") ? [body] :
    body.split(/\r?\n\r?\n/).map(block => block.split(/\r?\n/)
      .filter(line => line.startsWith("data:")).map(line => line.slice(5).trimStart()).join("\n"))
  for (const event of events) {
    if (!event) continue
    let rpc
    try { rpc = JSON.parse(event) } catch { continue }
    if (!object(rpc) || rpc.id !== id) continue
    if (rpc.jsonrpc !== "2.0" || "method" in rpc || "error" in rpc || !object(rpc.result)) throw invalid
    return rpc.result
  }
  throw invalid
}

async function post(method, id, params, session) {
  const ms = Math.min(id === 2 ? 20000 : 6000, deadline - Date.now())
  if (ms <= 0) throw invalid
  const headers = ["Authorization: Bearer " + token, "Content-Type: application/json",
    "Accept: application/json, text/event-stream", "Expect:"]
  if (method !== "initialize") headers.push("MCP-Protocol-Version: 2025-06-18")
  if (session) headers.push("Mcp-Session-Id: " + session)
  if (headers.some(h => /[\r\n]/.test(h))) throw invalid
  const data = JSON.stringify({ jsonrpc: "2.0", id, method, params })
  const raw = await new Promise((resolve, reject) => {
    const child = execFile("curl", ["-q", "--noproxy", "*", "-si", "-m", String(ms / 1000), "-K", "-", "--data", data,
      "--url", process.env.MCP_URL], { timeout: ms + 250, maxBuffer: 8000000 }, (err, stdout) => {
      if (!err) resolve(stdout)
      else reject(err.killed || [7, 18, 28, 52, 55, 56, 92].includes(Number(err.code)) ? transient : invalid)
    })
    child.stdin.on("error", () => {})
    child.stdin.end(headers.map(h => "header = " + JSON.stringify(h) + "\n").join(""))
  })
  const split = raw.indexOf("\r\n\r\n")
  if (split < 0) throw invalid
  const head = raw.slice(0, split)
  const status = Number(head.split(" ")[1])
  if (status === 401 || status === 403) throw denied
  if ((session && status === 404) || [408, 500, 502, 503, 504].includes(status)) throw transient
  const body = raw.slice(split + 4)
  if (id === undefined) {
    if (status !== 202 || body.trim()) throw invalid
    return
  }
  if (status !== 200) throw invalid
  return { result: response(body, id), session: /^mcp-session-id:[ \t]*(.+)$/im.exec(head)?.[1].trim() }
}

async function initialize() {
  const protocolVersion = "2025-06-18"
  const { result, session } = await post("initialize", 1, {
    protocolVersion, capabilities: {}, clientInfo: { name: "ichor", version: "1" },
  })
  if (result.protocolVersion !== protocolVersion || !object(result.capabilities?.tools)) throw invalid
  await post("notifications/initialized", undefined, undefined, session)
  return session
}

async function rows(session, id, name, args, field) {
  const { result } = await post("tools/call", id, { name, arguments: args }, session)
  if ("isError" in result && result.isError !== false) throw invalid
  let caps = result.structuredContent ?? result
  if (!Array.isArray(caps?.[field]) && Array.isArray(result.content)) {
    for (const item of result.content) {
      if (item?.type !== "text" || typeof item.text !== "string") continue
      try { caps = JSON.parse(item.text) } catch { continue }
      if (Array.isArray(caps?.[field])) break
    }
  }
  if (!Array.isArray(caps?.[field])) throw invalid
  return caps[field]
}

async function read(session, id, search) {
  const providers = await rows(session, id, "orchestrator_capabilities", search ? { search } : {}, "providers")
  for (const p of providers) {
    if (typeof p?.providerInstanceId !== "string" || !p.providerInstanceId.trim()) throw invalid
    if (p.models === undefined) continue
    if (!Array.isArray(p.models) || p.models.some(m => typeof m?.id !== "string" || !m.id.trim())) throw invalid
  }
  return { providers }
}
`

const catalogClient = String.raw`
async function collect() {
  let session, base, recovered = false
  async function start() {
    session = await initialize()
    base = await read(session, 2)
  }
  try { await start() } catch (e) {
    if (e !== transient) throw e
    recovered = true
    await start()
  }
  const caps = [base]
  if (base.providers.some(p => p.omittedModels > 0)) {
    const terms = process.env.SEARCHES.split(" ")
    for (let i = 0; i < terms.length; i += 5) {
      let pending = terms.slice(i, i + 5).map((search, j) => ({ search, id: i + j + 3 }))
      while (pending.length) {
        const replies = await Promise.allSettled(pending.map(q => read(session, q.id, q.search)))
        pending = pending.filter((q, j) => {
          const r = replies[j]
          if (r.status === "rejected") {
            if (r.reason !== transient || recovered) throw r.reason
            return true
          }
          caps[q.id - 2] = r.value
          return false
        })
        if (pending.length) {
          recovered = true
          session = await initialize()
        }
      }
    }
  }
  // One complete frame is required even if SSH cuts off midway through the searches.
  console.log("@ichor-cap-begin\n" + JSON.stringify({ result: base, searches: caps.slice(1) }) + "\n@ichor-cap-end")
}
collect().catch(e => {
  console.log(e === denied ? "@err auth" : "@err call")
  process.exitCode = 1
})
`

// Reserve time inside cli's 90 seconds for usage limits and revocation. The token
// travels on stdin only. A fresh MCP handshake never issues a second credential.
function sessionScript(client: string, seconds: number) {
  return `set -u
SECONDS=0
sid=""
cleanup() {
  if [ -n "$sid" ]; then
    timeout -k 1 5 "$T3" auth session revoke "$sid" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT
trap 'exit 1' HUP INT TERM

rt=""
for cand in "\${ICHOR_RT:-}" bun node "$HOME/.bun/bin/bun" "$HOME/.local/share/mise/shims/bun" "$HOME/.local/share/mise/shims/node"; do
  [ -n "$cand" ] || continue
  if "$cand" -e 'process.exit(0)' >/dev/null 2>&1; then rt="$cand"; break; fi
done
[ -n "$rt" ] || { echo "@err nort"; exit 1; }

${mcpEndpointScript}

out=$(timeout -k 1 8 "$T3" auth session issue --scope orchestration:read --subject mcp-client --ttl 5m --label ichor-models --json 2>/dev/null) || { echo "@err auth"; exit 1; }
re_sid='"sessionId"[[:space:]]*:[[:space:]]*"([^"]+)"'
re_tok='"token"[[:space:]]*:[[:space:]]*"([^"]+)"'
[[ "$out" =~ $re_sid ]] && sid="\${BASH_REMATCH[1]}"
tok=""
[[ "$out" =~ $re_tok ]] && tok="\${BASH_REMATCH[1]}"
unset out
[ -n "$tok" ] && [ -n "$sid" ] || { echo "@err auth"; exit 1; }

budget=$((${seconds} - SECONDS))
[ "$budget" -gt 0 ] || { echo "@err call"; exit 1; }
printf '%s' "$tok" | MCP_URL="$url" BUDGET=$((budget * 1000)) timeout -k 1 "$((budget + 2))" "$rt" -e "$(cat <<'JS'
${readClient}
${client}
JS
)" 2>/dev/null || exit 1
unset tok
`
}

const READ_SCRIPT = sessionScript(catalogClient, 70) + `
lim=$(timeout -k 1 7 "$T3" usage limits 2>/dev/null || true)
if [ -n "$lim" ]; then
  printf '@ichor-limits-begin\\n%s\\n@ichor-limits-end\\n' "$lim"
fi
`

// Only pass/fail flags leave the worker. No project names, model data or usage calls.
export const gatewayScript = sessionScript(String.raw`
async function probe() {
  const session = await initialize()
  const [project, models] = await Promise.allSettled([
    rows(session, 3, "t3_project_list", { limit: 1 }, "projects").then(list => {
      if (!list.every(object)) throw invalid
    }),
    read(session, 2),
  ])
  console.log("@gateway", project.status, models.status)
}
probe().catch(() => { process.exitCode = 1 })
`, 25)

type RawModel = { id?: unknown; label?: unknown; favorite?: unknown; options?: RawOption[] }
type RawProvider = {
  providerInstanceId?: unknown
  driverKind?: unknown
  models?: RawModel[]
  omittedModels?: unknown
  canRunChildTask?: unknown
  constraints?: unknown
}
type RawCapabilities = { providers?: RawProvider[] }
type ParsedLimitWindow = { id: string; usedPercent: number; resetsAt?: number }
type ParsedAccountLimits = { driver: string; windows: ParsedLimitWindow[] }

/** Parses `t3 usage limits` JSON and drops email, displayName, plan, account id, and sourceLabel immediately. */
export function parseLimits(raw: string): ParsedAccountLimits[] {
  let data: unknown
  try {
    data = JSON.parse(raw.trim())
  } catch {
    const at = raw.indexOf("\n{")
    if (at < 0) return []
    try { data = JSON.parse(raw.slice(at + 1)) } catch { return [] }
  }
  if (!data || typeof data !== "object") return []
  const accounts = (data as { accounts?: unknown }).accounts
  if (!Array.isArray(accounts)) return []
  const out: ParsedAccountLimits[] = []
  for (const acc of accounts) {
    if (!acc || typeof acc !== "object") continue
    const driver = (acc as { driver?: unknown }).driver
    if (typeof driver !== "string" || !driver) continue
    const limits = (acc as { limits?: unknown }).limits
    const rawWindows = limits && typeof limits === "object" ? (limits as { windows?: unknown }).windows : undefined
    if (!Array.isArray(rawWindows)) continue
    const windows: ParsedLimitWindow[] = []
    for (const w of rawWindows) {
      if (!w || typeof w !== "object") continue
      const id = (w as { id?: unknown }).id
      const usedPercent = (w as { usedPercent?: unknown }).usedPercent
      if (typeof id !== "string" || typeof usedPercent !== "number" || !Number.isFinite(usedPercent)) continue
      const rawReset = (w as { resetsAt?: unknown }).resetsAt
      let resetsAt: number | undefined
      if (typeof rawReset === "number" && Number.isFinite(rawReset)) resetsAt = rawReset
      else if (typeof rawReset === "string" && rawReset) {
        const ts = Date.parse(rawReset)
        if (Number.isFinite(ts)) resetsAt = ts
      }
      windows.push({ id, usedPercent, ...(resetsAt !== undefined ? { resetsAt } : {}) })
    }
    if (windows.length) out.push({ driver, windows })
  }
  return out
}

function limitUntilFor(accounts: ParsedAccountLimits[], driver: string, provider: string, modelId: string, now: number): number | undefined {
  let maxUntil: number | undefined
  const dLow = driver.toLowerCase(), pLow = provider.toLowerCase()
  for (const acc of accounts) {
    const aLow = acc.driver.toLowerCase()
    if (aLow !== dLow && aLow !== pLow) continue
    for (const w of acc.windows) {
      if (w.usedPercent < 100) continue
      if (!windowMatches(acc.driver, w.id, modelId)) continue
      const until = w.resetsAt !== undefined ? (w.resetsAt > now ? w.resetsAt : undefined) : now + CATALOG_FRESH_MS
      if (until !== undefined && (maxUntil === undefined || until > maxUntil)) maxUntil = until
    }
  }
  return maxUntil
}

function extractBlocks(output: string, begin: string, end: string): string[] {
  const out: string[] = []
  let pos = 0
  while (pos < output.length) {
    const start = output.indexOf(begin, pos)
    if (start < 0) break
    const bodyStart = start + begin.length
    const nl = output[bodyStart] === "\n" ? bodyStart + 1 : bodyStart
    const stop = output.indexOf(end, nl)
    if (stop < 0) break
    out.push(output.slice(nl, stop).trim())
    pos = stop + end.length
  }
  return out
}

function buildSnapshot(serverId: string, caps: RawCapabilities[], limits: ParsedAccountLimits[], now: number): ServerSnapshot {
  type Acc = {
    id: string
    driver: string
    canRun: boolean
    why?: string
    totalExpected: number
    rawIds: Set<string>
    models: Map<string, CachedModel>
  }
  const byProvider = new Map<string, Acc>()

  for (let i = 0; i < caps.length; i++) {
    const cap = caps[i]!
    for (const p of cap.providers ?? []) {
      const pid = typeof p.providerInstanceId === "string" ? p.providerInstanceId.trim() : ""
      if (!pid) continue
      const driver = typeof p.driverKind === "string" && p.driverKind.trim() ? p.driverKind.trim() : pid
      const canRun = p.canRunChildTask === true
      const rawConstraints = Array.isArray(p.constraints) ? p.constraints.filter((c): c is string => typeof c === "string") : []
      let acc = byProvider.get(pid)
      if (!acc) {
        const baseModels = Array.isArray(p.models) ? p.models.length : 0
        const omitted = typeof p.omittedModels === "number" && p.omittedModels > 0 ? p.omittedModels : 0
        acc = {
          id: pid,
          driver,
          canRun,
          why: canRun ? undefined : plainWhy(rawConstraints, "provider"),
          totalExpected: i === 0 ? baseModels + omitted : baseModels,
          rawIds: new Set<string>(),
          models: new Map<string, CachedModel>(),
        }
        byProvider.set(pid, acc)
      }
      for (const m of p.models ?? []) {
        if (!m || typeof m.id !== "string" || !m.id.trim()) continue
        const mid = m.id.trim()
        acc.rawIds.add(mid)
        const key = `${pid}/${mid}`
        if (!validModelKey(key) || !modelRouteAllowed(key)) continue
        const label = typeof m.label === "string" ? m.label : undefined
        const { optionId, levels, level } = extractLevelOption(m.options)
        const until = limitUntilFor(limits, driver, pid, mid, now)
        const prev = acc.models.get(mid)
        const next: CachedModel = {
          id: mid,
          key,
          name: prev && !label ? prev.name : humanName(mid, label),
          maker: makerOf(pid, mid),
          optionId: optionId ?? prev?.optionId,
          levels: levels.length ? levels : (prev?.levels ?? []),
          level: level ?? prev?.level,
          favorite: Boolean(prev?.favorite || m.favorite === true),
          ...(until !== undefined ? { until } : {}),
        }
        acc.models.set(mid, next)
      }
    }
  }

  const providers: CachedProvider[] = []
  let serverMore = 0
  for (const acc of byProvider.values()) {
    const more = Math.max(0, acc.totalExpected - acc.rawIds.size)
    if (acc.canRun) serverMore += more
    providers.push({
      id: acc.id,
      driver: acc.driver,
      canRun: acc.canRun,
      ...(acc.why ? { why: acc.why } : {}),
      more,
      models: [...acc.models.values()],
    })
  }

  return { id: serverId, at: now, goodAt: now, ok: true, more: serverMore, providers }
}

async function readServer(s: Server): Promise<ServerSnapshot> {
  const r = await cli(s, READ_SCRIPT, { SEARCHES: SEARCH_TERMS }, "", 90_000)
  const now = Date.now()
  const block = extractBlocks(r.out, "@ichor-cap-begin", "@ichor-cap-end")[0]
  if (!r.ok || !block) {
    const errTag = r.out.match(/^@err (\w+)$/m)?.[1]
    const rawWhy = errTag === "auth" ? "not signed in" : r.err || errTag || "read failed"
    const why = plainWhy(rawWhy, "server")
    return failedSnapshot(s.id, snapshots.get(s.id), why, now)
  }
  const { result, searches = [] } = JSON.parse(block) as { result: RawCapabilities; searches?: RawCapabilities[] }
  const caps = [result, ...searches]
  if (caps.some(cap => !Array.isArray(cap?.providers))) throw new Error("Invalid catalog")
  const limBlock = extractBlocks(r.out, "@ichor-limits-begin", "@ichor-limits-end")[0]
  const limits = limBlock ? parseLimits(limBlock) : []
  return buildSnapshot(s.id, caps, limits, now)
}

/** Whether a server may be queried right now: must be on, not a sleeping/unready rented machine, and not known offline. */
export function queryable(s: Server, requireMeasured: boolean): boolean {
  if (!s.on) return false
  if (s.rented && s.rented.state !== "awake") return false
  if (s.load && !s.load.online) return false
  if (requireMeasured && !s.load) return false
  return true
}

/** A new worker needs its own T3 listing before catalog-checked tasks can start. */
export async function refreshRental(id: string) {
  const s = get("server", id)
  if (!s?.on || s.rented?.state !== "awake") return
  const started = Date.now()
  const snap = await readServer(s)
  const current = get("server", id)
  if (!current?.on || current.rented?.instance !== s.rented.instance || current.rented.state !== "awake") return
  if ((snapshots.get(id)?.goodAt ?? 0) > started) return
  snapshots.set(id, snap)
  saveCache()
}

/** Refreshes the catalog from all online, enabled servers. Concurrent calls share one refresh. */
export function refreshModels(opts: { requireMeasured?: boolean } = {}): Promise<ModelList> {
  if (inflight) return inflight
  const run = (async () => {
    const targets = all("server").filter(s => queryable(s, !!opts.requireMeasured))
    const results = await Promise.all(targets.map(s => readServer(s).catch((e): ServerSnapshot => {
      const now = Date.now()
      const why = plainWhy(e instanceof Error ? e.message : String(e), "server")
      return failedSnapshot(s.id, snapshots.get(s.id), why, now)
    })))
    let changed = false
    for (const snap of results) {
      snapshots.set(snap.id, snap)
      changed = true
    }
    // Drop cached snapshots for servers removed from the store.
    const liveIds = new Set(all("server").map(s => s.id))
    for (const id of [...snapshots.keys()]) {
      if (!liveIds.has(id)) { snapshots.delete(id); changed = true }
    }
    if (changed) saveCache()
    return modelList()
  })().finally(() => { inflight = undefined })
  inflight = run
  return run
}

/** Background loop: refreshes soon after startup, then every 30 minutes. */
export async function watchCatalog(signal?: AbortSignal): Promise<void> {
  // Wait briefly for watchServers to complete its first measurement pass.
  for (const end = Date.now() + INITIAL_WAIT_MS; !signal?.aborted && Date.now() < end;) {
    const active = all("server").filter(s => s.on && (!s.rented || s.rented.state === "awake"))
    if (active.length && active.every(s => !!s.load)) break
    await Bun.sleep(500)
  }
  while (!signal?.aborted) {
    await refreshModels({ requireMeasured: true }).catch(e => console.error("Refreshing models:", e))
    await Bun.sleep(CATALOG_FRESH_MS)
  }
}

/** Builds the public ModelList from cached snapshots and the owner's star settings. */
export function modelList(now = Date.now(), providerDefaults = false): ModelList {
  const settings = providerDefaults ? undefined : get("settings", "main")
  const ownerStars = Array.isArray(settings?.stars) ? new Set(settings.stars) : undefined
  const knownServers = new Set(all("server").map(s => s.id))
  const activeSnaps = [...snapshots.values()].filter(s => !knownServers.size || knownServers.has(s.id))

  const servers: ServerCatalog[] = activeSnaps
    .map(s => {
      const goodAt = snapshotGoodAt(s)
      return {
        id: s.id,
        at: s.at,
        ...(goodAt !== undefined ? { goodAt } : {}),
        ok: s.ok,
        more: s.more,
        ...(s.why ? { why: s.why } : {}),
      }
    })
    .sort((a, b) => a.id.localeCompare(b.id))

  type Merged = {
    key: string
    provider: string
    name: string
    maker: string
    levels: string[]
    level?: string
    favorite: boolean
    servers: Map<string, ModelServer>
  }
  const byKey = new Map<string, Merged>()

  for (const snap of activeSnaps) {
    for (const prov of snap.providers) {
      for (const m of prov.models) {
        if (!modelRouteAllowed(m.key)) continue // Also applies to older on-disk snapshots.
        const until = m.until && m.until > now ? m.until : undefined
        const ms: ModelServer = {
          id: snap.id,
          can: prov.canRun,
          listed: true,
          levels: [...m.levels],
          ...(m.level ? { level: m.level } : {}),
          ...(!prov.canRun && prov.why ? { why: prov.why } : {}),
          ...(until !== undefined ? { until } : {}),
        }
        const cur = byKey.get(m.key)
        if (!cur) {
          byKey.set(m.key, {
            key: m.key,
            provider: prov.id,
            name: isFlash(m.key) ? "DeepSeek V4.1 Flash" : m.name,
            maker: m.maker,
            levels: [...m.levels],
            level: m.level,
            favorite: m.favorite,
            servers: new Map([[snap.id, ms]]),
          })
        } else {
          if (m.levels.length && !cur.levels.length) cur.levels = [...m.levels]
          else if (m.levels.length) {
            for (const lv of m.levels) if (!cur.levels.includes(lv)) cur.levels.push(lv)
          }
          if (!cur.level && m.level) cur.level = m.level
          if (m.favorite) cur.favorite = true
          cur.servers.set(snap.id, ms)
        }
      }
    }
  }

  // If another server explicitly reports a model's provider as disabled/not-signed-in (with an empty model list),
  // surface that server with can: false and its plain reason so the selector can show why.
  for (const snap of activeSnaps) {
    for (const prov of snap.providers) {
      if (prov.canRun) continue
      for (const cur of byKey.values()) {
        if (cur.provider !== prov.id || cur.servers.has(snap.id)) continue
        cur.servers.set(snap.id, { id: snap.id, can: false, listed: false, ...(prov.why ? { why: prov.why } : {}) })
      }
    }
  }

  const models: Model[] = [...byKey.values()].map(m => {
    const serverEntries = [...m.servers.values()].sort((a, b) => a.id.localeCompare(b.id))
    return {
      key: m.key,
      name: m.name,
      maker: m.maker,
      levels: m.levels,
      ...(m.level ? { level: m.level } : {}),
      servers: serverEntries,
      star: ownerStars ? ownerStars.has(m.key) : m.favorite,
      sound: soundSummary(m.key, serverEntries.filter(s => s.listed !== false && s.can).map(s => s.id), now),
    }
  })
  models.sort((a, b) => Number(b.star) - Number(a.star) || a.maker.localeCompare(b.maker) || a.name.localeCompare(b.name) || a.key.localeCompare(b.key))

  const at = activeSnaps.reduce((max, s) => Math.max(max, s.at), 0)
  return { at, models, servers }
}

/**
 * Option id and known levels for a model on a server.
 * Falls back to another server's catalog entry if present, else by provider:
 * claudeAgent -> effort, antigravity -> thought_level, opencode -> variant, codex -> reasoningEffort, else effort.
 * `levels` is `undefined` when the model is not in the catalog (so typed levels pass through unchanged).
 */
export function optionFor(server: string | Pick<Server, "id">, modelStr: string): { id: LevelOptionId; levels?: string[] } {
  const serverId = typeof server === "string" ? server : server.id
  const { key, provider } = splitModel(modelStr)
  const snap = snapshots.get(serverId)
  const findIn = (s: ServerSnapshot | undefined): CachedModel | undefined => {
    if (!s) return undefined
    const prov = s.providers.find(p => p.id === provider)
    return prov?.models.find(m => m.key === key)
  }
  const hit = findIn(snap) ?? [...snapshots.values()].map(findIn).find((m): m is CachedModel => !!m)
  if (hit) return { id: hit.optionId ?? defaultOptionId(provider), levels: [...hit.levels] }
  return { id: defaultOptionId(provider) }
}

/**
 * False when the route is excluded, the provider cannot run on `server`,
 * or another server lists the model while `server`'s list for that provider is complete (`more === 0`) and lacks it;
 * unknown or unlisted models can be tried wherever their provider can run.
 */
export function canRun(server: string | Pick<Server, "id">, modelStr: string): boolean {
  const serverId = typeof server === "string" ? server : server.id
  if (!modelRouteAllowed(modelStr)) return false
  const at = get("server", serverId)
  // A rented machine has the model when it has seen it answer, whatever a list says.
  if (at?.rented) return answers(at, modelStr) === true
  if (at?.proxied) return rentedCan(modelStr)
  const { key, provider } = splitModel(modelStr)
  const snap = snapshots.get(serverId)
  if (!snap || !snap.providers.length) return true
  const prov = snap.providers.find(p => p.id === provider)
  if (prov) {
    if (!prov.canRun) return false
    if (prov.models.some(m => m.key === key)) return true
    if (prov.more > 0) return true
    const listedElsewhere = [...snapshots.values()].some(s => s.id !== serverId && s.providers.some(p => p.id === provider && p.models.some(m => m.key === key)))
    return !listedElsewhere
  }
  // If another server knows this provider and this server's snapshot has a full provider list without it, it cannot run here.
  const providerKnownElsewhere = [...snapshots.values()].some(s => s.id !== serverId && s.providers.some(p => p.id === provider))
  return !providerKnownElsewhere
}

/** Shared by the order and read-only favorite previews. */
export function changedStars(base: readonly string[], key: string, on: boolean, position?: number): string[] {
  if (on && !modelRouteAllowed(key)) throw new Error(OPEN_CODE_CHOICE)
  const next = on ? [...new Set([...base, key])] : base.filter(k => k !== key)
  if (position !== undefined) {
    if (!on || !Number.isInteger(position) || position < 0 || position >= next.length ||
        base.includes(key) && base[position] !== key) throw Error("Invalid favorite position.")
    next.splice(next.indexOf(key), 1)
    next.splice(position, 0, key)
  }
  if (next.length > 200) throw new Error("Too many starred models.")
  return next
}

/** Undo the first favorite edit only if no other route would change. */
export function inheritedStars(base: readonly string[], key: string, on: boolean) {
  const next = changedStars(base, key, on)
  const defaults = modelList(Date.now(), true).models.filter(m => m.star).map(m => m.key)
  if (defaults.length !== next.length || defaults.some(k => !next.includes(k)))
    throw Error("The provider favorites have changed.")
  return defaults
}

/** Updates the owner's starred models in settings. Seeds from current server favourites on first edit. */
export function setStar(key: string, on: boolean, inherit = false, position?: number): string[] {
  if (on && !modelRouteAllowed(key)) throw new Error(OPEN_CODE_CHOICE)
  const cur = get("settings", "main")
  if (!cur) throw new Error("Settings are not ready.")
  const base = Array.isArray(cur.stars) ? [...cur.stars] : modelList().models.filter(m => m.star).map(m => m.key)
  const next = inherit ? inheritedStars(base, key, on) : changedStars(base, key, on, position)
  save("settings", { ...cur, stars: inherit ? undefined : next })
  return next
}
