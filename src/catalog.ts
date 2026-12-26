/** Reads the real model catalog and usage limits from each server over T3 Code's MCP endpoint, and caches the last good list. */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { readServerHearing, soundSummary } from "./hearing.ts"
import {
  CATALOG_FRESH_MS,
  defaultOptionId,
  extractLevelOption,
  humanName,
  makerOf,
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

function loadCache() {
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

loadCache()

/**
 * Runs on the server itself: issues a short-lived MCP session token (kept in bash memory only, passed to curl via stdin),
 * initializes MCP, calls orchestrator_capabilities (plus searches when omittedModels > 0), reads usage limits, and
 * always revokes the session on exit.
 */
const READ_SCRIPT = `set -u
sid=""
tok=""
tmp=""
cleanup() {
  if [ -n "$tmp" ]; then
    rm -rf "$tmp" >/dev/null 2>&1 || true
  fi
  if [ -n "$sid" ]; then
    "$T3" auth session revoke "$sid" >/dev/null 2>&1 || true
  fi
}
trap cleanup EXIT

out=$("$T3" auth session issue --scope orchestration:read --subject mcp-client --ttl 5m --label ichor-models --json) || { echo "@err auth"; exit 1; }
re_sid='"sessionId"[[:space:]]*:[[:space:]]*"([^"]+)"'
re_tok='"token"[[:space:]]*:[[:space:]]*"([^"]+)"'
[[ "$out" =~ $re_sid ]] && sid="\${BASH_REMATCH[1]}"
[[ "$out" =~ $re_tok ]] && tok="\${BASH_REMATCH[1]}"
unset out
[ -n "$tok" ] || { echo "@err auth"; exit 1; }

mcp_out=$("$T3" mcp url --json 2>/dev/null) || { echo "@err url"; exit 1; }
re_url='"url"[[:space:]]*:[[:space:]]*"([^"]+)"'
url=""
[[ "$mcp_out" =~ $re_url ]] && url="\${BASH_REMATCH[1]}"
unset mcp_out
[ -n "$url" ] || { echo "@err url"; exit 1; }

bs='\\'
dq='"'
esc_tok=\${tok//"$bs"/"$bs$bs"}
esc_tok=\${esc_tok//"$dq"/"$bs$dq"}
unset tok

mcp_sid=""
mcp_post() {
  local mode="$1" data="$2"
  if [ -n "$mcp_sid" ]; then
    printf 'header = "Authorization: Bearer %s"\\nheader = "Content-Type: application/json"\\nheader = "Accept: application/json, text/event-stream"\\nheader = "Expect:"\\nheader = "Mcp-Session-Id: %s"\\n' "$esc_tok" "$mcp_sid" | curl -sS -m 30 $mode -K - -X POST --data "$data" "$url"
  else
    printf 'header = "Authorization: Bearer %s"\\nheader = "Content-Type: application/json"\\nheader = "Accept: application/json, text/event-stream"\\nheader = "Expect:"\\n' "$esc_tok" | curl -sS -m 30 $mode -K - -X POST --data "$data" "$url"
  fi
}

init_res=$(mcp_post "-i" '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"ichor","version":"1"}}}') || { echo "@err init"; exit 1; }
status=$(printf '%s\\n' "$init_res" | awk 'NR==1{print $2; exit}')
case "$status" in
  2*) ;;
  401|403) echo "@err auth"; exit 1 ;;
  *) echo "@err init"; exit 1 ;;
esac
mcp_sid=$(printf '%s\\n' "$init_res" | awk '/^\\r?$/{exit} tolower($0) ~ /^mcp-session-id:/{sub(/^[^:]*:[ \\t]*/,""); sub(/\\r$/,""); print; exit}')
unset init_res

mcp_post "" '{"jsonrpc":"2.0","method":"notifications/initialized"}' >/dev/null || true

base_res=$(mcp_post "" '{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"orchestrator_capabilities","arguments":{}}}') || { echo "@err call"; exit 1; }
printf '@ichor-cap-begin\\n%s\\n@ichor-cap-end\\n' "$base_res"

re_omit='omittedModels\\\\?"[[:space:]]*:[[:space:]]*[1-9]'
if [[ "$base_res" =~ $re_omit ]]; then
  if tmp=$(mktemp -d); then
    id=3
    pids=""
    n=0
    for q in $SEARCHES; do
      (
        res=$(mcp_post "" "{\\"jsonrpc\\":\\"2.0\\",\\"id\\":$id,\\"method\\":\\"tools/call\\",\\"params\\":{\\"name\\":\\"orchestrator_capabilities\\",\\"arguments\\":{\\"search\\":\\"$q\\"}}}") || exit 0
        [ -n "$res" ] && printf '%s\\n' "$res" > "$tmp/$id"
      ) &
      pids="$pids $!"
      id=$((id + 1))
      n=$((n + 1))
      if [ "$n" -ge 5 ]; then
        for pid in $pids; do wait "$pid" || true; done
        pids=""
        n=0
      fi
    done
    for pid in $pids; do wait "$pid" || true; done
    i=3
    while [ "$i" -lt "$id" ]; do
      if [ -f "$tmp/$i" ]; then
        printf '@ichor-cap-begin\\n'
        cat "$tmp/$i"
        printf '@ichor-cap-end\\n'
      fi
      i=$((i + 1))
    done
  fi
fi
unset base_res

lim=$("$T3" usage limits 2>/dev/null || true)
if [ -n "$lim" ]; then
  printf '@ichor-limits-begin\\n%s\\n@ichor-limits-end\\n' "$lim"
fi
unset lim
`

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

/** Extracts the JSON-RPC object from either a plain JSON or an SSE (`text/event-stream`) HTTP body. */
export function parseMcpBody(raw: string): Record<string, unknown> | undefined {
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  try {
    const obj = JSON.parse(trimmed)
    if (obj && typeof obj === "object" && !Array.isArray(obj)) return obj as Record<string, unknown>
  } catch {}
  let found: Record<string, unknown> | undefined
  const blocks = trimmed.split(/\r?\n\r?\n/)
  for (const block of blocks) {
    const dataLines: string[] = []
    for (const line of block.split(/\r?\n/)) {
      if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""))
    }
    if (!dataLines.length) continue
    try {
      const obj = JSON.parse(dataLines.join("\n"))
      if (obj && typeof obj === "object" && !Array.isArray(obj)) {
        const rec = obj as Record<string, unknown>
        if ("result" in rec || !found) found = rec
      }
    } catch {}
  }
  return found
}

function extractCapabilities(raw: string): RawCapabilities | undefined {
  const rpc = parseMcpBody(raw)
  if (!rpc) return undefined
  const result = rpc.result as Record<string, unknown> | undefined
  if (!result || typeof result !== "object") return undefined
  const content = result.content
  if (Array.isArray(content)) {
    for (const item of content) {
      if (item && typeof item === "object" && typeof (item as { text?: unknown }).text === "string") {
        try {
          const parsed = JSON.parse((item as { text: string }).text) as RawCapabilities
          if (parsed && Array.isArray(parsed.providers)) return parsed
        } catch {}
      }
    }
  }
  if (Array.isArray(result.providers)) return result as unknown as RawCapabilities
  return undefined
}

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
        if (!validModelKey(key)) continue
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
  const capBlocks = extractBlocks(r.out, "@ichor-cap-begin", "@ichor-cap-end")
  const caps = capBlocks.map(extractCapabilities).filter((c): c is RawCapabilities => !!c)
  if (!r.ok || !caps.length) {
    const errTag = r.out.match(/^@err (\w+)$/m)?.[1]
    const rawWhy = errTag === "auth" ? "not signed in" : r.err || errTag || "read failed"
    const why = plainWhy(rawWhy, "server")
    return failedSnapshot(s.id, snapshots.get(s.id), why, now)
  }
  const limBlock = extractBlocks(r.out, "@ichor-limits-begin", "@ichor-limits-end")[0]
  const limits = limBlock ? parseLimits(limBlock) : []
  await readServerHearing(s).catch(() => {})
  return buildSnapshot(s.id, caps, limits, now)
}

/** Whether a server may be queried right now: must be on, not a sleeping/unready rented machine, and not known offline. */
function queryable(s: Server, requireMeasured: boolean): boolean {
  if (!s.on) return false
  if (s.rented && s.rented.state !== "awake") return false
  if (s.load && !s.load.online) return false
  if (requireMeasured && !s.load) return false
  return true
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
export async function watchCatalog(): Promise<never> {
  // Wait briefly for watchServers to complete its first measurement pass.
  for (const end = Date.now() + INITIAL_WAIT_MS; Date.now() < end;) {
    const active = all("server").filter(s => s.on && (!s.rented || s.rented.state === "awake"))
    if (active.length && active.every(s => !!s.load)) break
    await Bun.sleep(500)
  }
  for (;;) {
    await refreshModels({ requireMeasured: true }).catch(e => console.error("Refreshing models:", e))
    await Bun.sleep(CATALOG_FRESH_MS)
  }
}

/** Builds the public ModelList from cached snapshots and the owner's star settings. */
export function modelList(now = Date.now()): ModelList {
  const settings = get("settings", "main")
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
            name: m.name,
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
      sound: soundSummary(m.key, serverEntries.map(s => s.id)),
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
 * False only when the catalog says for sure that the provider cannot run on `server`,
 * or another server lists the model while `server`'s list for that provider is complete (`more === 0`) and lacks it;
 * unknown or unlisted models can be tried wherever their provider can run.
 */
export function canRun(server: string | Pick<Server, "id">, modelStr: string): boolean {
  const serverId = typeof server === "string" ? server : server.id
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

/** Updates the owner's starred models in settings. Seeds from current server favourites on first edit. */
export function setStar(key: string, on: boolean): string[] {
  const cur = get("settings", "main")
  if (!cur) throw new Error("Settings are not ready.")
  const base = Array.isArray(cur.stars) ? [...cur.stars] : modelList().models.filter(m => m.star).map(m => m.key)
  const next = on ? [...new Set([...base, key])] : base.filter(k => k !== key)
  if (next.length > 200) throw new Error("Too many starred models.")
  save("settings", { ...cur, stars: next })
  return next
}
