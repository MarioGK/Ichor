/**
 * How much each account still has: what to ask its provider through the gateway, and the two numbers in the answer.
 * Everything else that the providers say is on quota.mariogk.com. No name, mail, plan or id of an account leaves this file.
 */
import { createHash } from "node:crypto"
import { PROVIDERS, type Account, type Provider, type Room } from "./quota-member.ts"

export type Ask = { authIndex: string; method: "GET" | "POST"; url: string; header: Record<string, string>; data?: string }
/** An account as the gateway lists it. Stays on the server and only in memory. */
export type Listed = Pick<Account, "key" | "provider" | "off"> & { index: string; raw: Json }
type Json = Record<string, unknown>

const HOUR = 3_600_000
const isObj = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v)
const obj = (v: unknown): Json => isObj(v) ? v : {}
/** The gateway passes answers on as text. */
export function json(v: unknown): Json {
  if (typeof v !== "string") return obj(v)
  try { return obj(JSON.parse(v)) } catch { return {} }
}
const str = (v: unknown) => typeof v === "string" ? v.trim() : typeof v === "number" ? String(v) : ""
const num = (v: unknown) => { const n = typeof v === "number" ? v : typeof v === "string" && v.trim() ? Number(v) : NaN; return Number.isFinite(n) ? n : undefined }
const camel = (name: string) => name.replace(/_(\w)/g, (_, c: string) => c.toUpperCase())
/** Providers write the same field as `reset_at` or `resetAt`. */
const at = (o: Json, name: string) => o[name] ?? o[camel(name)]
/** A time as text, in seconds or in milliseconds. */
function time(v: unknown) {
  const n = num(v)
  if (n !== undefined) return n > 0 ? (n < 1e11 ? n * 1000 : n) : undefined
  const ms = typeof v === "string" ? Date.parse(v.replace(/(\.\d{3})\d+/, "$1")) : NaN
  return Number.isFinite(ms) ? ms : undefined
}
const room = (used: number | undefined, reset: number | undefined, hours: number): Room | undefined =>
  used === undefined || reset === undefined ? undefined : { left: Math.min(100, Math.max(0, 100 - used)), reset, hours }
const both = (now?: Room, week?: Room) => ({ ...(now && { now }), ...(week && { week }) })

// --- The accounts ---

const KINDS: Record<string, Provider> = { anthropic: "claude", claude: "claude", openai: "codex", codex: "codex", antigravity: "antigravity", xai: "xai", grok: "xai" }
const keyOf = (provider: Provider, id: string) => createHash("sha256").update(`ichor-quota:${provider}:${id}`).digest("hex").slice(0, 24)

export function accounts(answer: unknown): Listed[] {
  const files = json(answer).files, all: Listed[] = []
  for (const raw of Array.isArray(files) ? files : []) {
    if (!isObj(raw) || at(raw, "runtime_only") === true) continue
    const provider = KINDS[(str(raw.provider) || str(raw.type)).toLowerCase()], index = str(at(raw, "auth_index"))
    if (!provider) continue
    const off = raw.disabled === true || str(raw.status).toLowerCase() === "disabled"
    all.push({ key: keyOf(provider, index || str(raw.name)), provider, index, raw, ...(off && { off }) })
  }
  // The GLM plan has a key of its own at the gateway and is in no list.
  all.push({ key: keyOf("zai", "coding-plan"), provider: "zai", index: "", raw: {} })
  return all.sort((a, b) => PROVIDERS.indexOf(a.provider) - PROVIDERS.indexOf(b.provider))
}

/** The same field may stand in the account itself, in its metadata or in its attributes. */
const places = (raw: Json) => [raw, obj(raw.metadata), obj(raw.attributes)]
const first = (raw: Json, ...names: string[]) => { for (const o of places(raw)) for (const n of names) { const s = str(at(o, n)); if (s) return s } return "" }
function openaiAccount(raw: Json) {
  const direct = first(raw, "chatgpt_account_id")
  if (direct) return direct
  for (const { id_token } of places(raw)) {
    const claims = isObj(id_token) ? id_token : typeof id_token === "string" ? json(Buffer.from(id_token.split(".")[1] ?? "", "base64url").toString()) : {}
    const id = str(at(claims, "chatgpt_account_id")) || str(at(obj(claims["https://api.openai.com/auth"]), "chatgpt_account_id"))
    if (id) return id
  }
  return ""
}

// --- What to ask, and what the answer says. The gateway lets only these addresses through, and puts the key in for $TOKEN$. ---

const TOKEN = { Authorization: "Bearer $TOKEN$" }, SENDS = { ...TOKEN, "Content-Type": "application/json" }
const get = (a: Listed, url: string, header: Record<string, string>): Ask => ({ authIndex: a.index, method: "GET", url, header })
/** Asks one thing and gives the body of a good answer. */
export type Asker = (ask: Ask) => Promise<unknown>

async function claude(a: Listed, ask: Asker) {
  const u = json(await ask(get(a, "https://api.anthropic.com/api/oauth/usage?cedar_ember=1&skip_spend=1", { ...SENDS, Accept: "application/json", "User-Agent": "claude-cli/2.1.280 (external, cli)", "anthropic-beta": "oauth-2025-04-20" })))
  const of = (name: string, hours: number) => { const w = obj(u[name]); return room(num(w.utilization), time(w.resets_at), hours) }
  return both(of("five_hour", 5), of("seven_day", 168))
}

async function codex(a: Listed, ask: Asker, now: number) {
  const id = openaiAccount(a.raw)
  const u = json(await ask(get(a, "https://chatgpt.com/backend-api/wham/usage", { ...SENDS, "User-Agent": "codex-tui/0.149.1 (Mac OS 26.5.2; arm64) iTerm.app/3.6.11 (codex-tui; 0.149.1)", ...(id && { "Chatgpt-Account-Id": id }) })))
  const l = obj(at(u, "rate_limit")), full = at(l, "limit_reached") === true || l.allowed === false
  const [one, two] = [at(l, "primary_window"), at(l, "secondary_window")].map(w => isObj(w) ? w : undefined)
  const secs = (w?: Json) => w && num(at(w, "limit_window_seconds"))
  const long = (w?: Json) => (secs(w) ?? 0) >= 604_800
  // Usually the first is of five hours and the second of a week, but an account may have only the long one.
  const week = [one, two].find(long) ?? (secs(two) === 18_000 ? undefined : two), short = [one, two].find(w => w && w !== week)
  const of = (w: Json | undefined, hours: number) => {
    if (!w) return
    const after = num(at(w, "reset_after_seconds"))
    return room(num(at(w, "used_percent")) ?? (full ? 100 : undefined), time(at(w, "reset_at")) ?? (after ? now + after * 1000 : undefined), (secs(w) ?? hours * 3600) / 3600)
  }
  return both(of(short, 5), of(week, 168))
}

const GOOGLE = { ...SENDS, "User-Agent": "antigravity/hub/2.23.0 darwin/arm64" }
const SPANS: Record<string, number> = { "5h": 5, "five-hour": 5, daily: 24, day: 24, "24h": 24, "1d": 24, weekly: 168, week: 168, "7d": 168 }
async function antigravity(a: Listed, ask: Asker) {
  const post = (url: string, data: object): Ask => ({ authIndex: a.index, method: "POST", url, header: GOOGLE, data: JSON.stringify(data) })
  const project = first(a.raw, "project_id", "gemini_virtual_project")
    || str(at(json(await ask(post("https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist", { metadata: { ideType: "ANTIGRAVITY" } }))), "cloudaicompanion_project"))
  let failed: unknown
  for (const host of ["daily-cloudcode-pa.googleapis.com", "daily-cloudcode-pa.sandbox.googleapis.com", "cloudcode-pa.googleapis.com"]) {
    try {
      const said = json(await ask(post(`https://${host}/v1internal:retrieveUserQuotaSummary`, { project }))), groups = said.groups ?? json(said.body).groups
      // The models of others that Google lends have limits of their own, which Ichor does not use.
      const rooms = (Array.isArray(groups) ? groups : []).flatMap(g => (Array.isArray(obj(g).buckets) ? obj(g).buckets as unknown[] : []).map(obj))
        .filter(b => str(at(b, "bucket_id")).toLowerCase().startsWith("gemini-"))
        .map(b => { const part = num(at(b, "remaining_fraction")); return room(part === undefined ? undefined : 100 - Math.round(part * 100), time(at(b, "reset_time")), SPANS[str(b.window).toLowerCase().replace("_", "-")] ?? 0) })
        .filter(r => r !== undefined).sort((x, y) => x.left - y.left || x.reset - y.reset)
      if (rooms.length) return both(rooms.find(r => r.hours === 5), rooms.find(r => r.hours === 168) ?? (rooms.some(r => r.hours === 5) ? undefined : rooms[0]))
    } catch (e) { failed ??= e }
  }
  if (failed) throw failed
  return {}
}

async function xai(a: Listed, ask: Asker) {
  const user = first(a.raw, "sub", "subject", "user_id"), v = "1.0.70"
  const header = { ...TOKEN, accept: "*/*", "x-xai-token-auth": "xai-grok-cli", "x-grok-client-version": v, "user-agent": `grok-pager/${v} grok-shell/${v} (macos; aarch64)`, ...(user && { "x-userid": user }) }
  const read = async (query: string) => { const b = json(await ask(get(a, `https://cli-chat-proxy.grok.com/v1/billing${query}`, header))); return isObj(b.config) ? b.config : b }
  const span = (used: number | undefined, from: unknown, to: unknown, hours: number) => {
    const start = time(from), end = time(to)
    return room(used, end, start !== undefined && end !== undefined && end > start ? (end - start) / HOUR : hours)
  }
  // The credits of the week, else the money of the month.
  const c = await read("?format=credits"), p = obj(at(c, "current_period"))
  const week = span(num(at(c, "credit_usage_percent")), p.start ?? at(c, "billing_period_start"), p.end ?? at(c, "billing_period_end"), 168)
  if (week) return { week }
  const m = await read(""), cents = (v: unknown) => num(isObj(v) ? v.val : v), most = cents(at(m, "monthly_limit")), used = cents(m.used)
  return both(undefined, span(most && used !== undefined ? used / most * 100 : undefined, at(m, "billing_period_start"), at(m, "billing_period_end"), 720))
}

/** The answer of the gateway's own address for the GLM plan. */
export function glm(answer: unknown) {
  const root = json(answer), limits = (isObj(root.quota) ? root.quota : root).limits, found: { now?: Room; week?: Room } = {}
  for (const l of Array.isArray(limits) ? limits.map(obj) : []) {
    const type = str(l.type).toUpperCase(), unit = num(l.unit), most = num(l.usage)
    if (type !== "TOKENS_LIMIT" && type !== "CREDIT_LIMIT") continue
    const which = unit === 3 ? "now" : unit === 6 || num(l.number) === 1 ? "week" : undefined
    const used = num(l.percentage) ?? (most ? num(l.currentValue) !== undefined ? num(l.currentValue)! / most * 100 : num(l.remaining) !== undefined ? 100 - num(l.remaining)! / most * 100 : undefined : undefined)
    if (which) found[which] ??= room(used, time(l.nextResetTime), which === "now" ? 5 : 168)
  }
  return both(found.now, found.week)
}

/** The two numbers of one account. */
export const readAccount = (a: Listed, ask: Asker, now = Date.now()): Promise<{ now?: Room; week?: Room }> =>
  a.provider === "claude" ? claude(a, ask) : a.provider === "codex" ? codex(a, ask, now) : a.provider === "antigravity" ? antigravity(a, ask) : a.provider === "xai" ? xai(a, ask) : Promise.resolve({})
