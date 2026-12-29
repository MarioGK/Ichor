import { isDeepStrictEqual } from "node:util"
import { parseRequest } from "../admin/input.ts"
import { describeControl } from "../admin/mcp-catalog.ts"
import { model } from "../asked.ts"
import { registry } from "../capabilities/registry.ts"
import type { Change, Context, Entry } from "../capabilities/types.ts"
import { goodAddress } from "../going.ts"
import { MAX_EXTRA_REPOS, normalizeRepoUrl, repoSlug } from "../repos.ts"
import { requestedSpelling, voiceAddition, voiceWords } from "../voice-vocabulary.ts"
import { policyCandidate } from "./admin-policy-intent.ts"
import { allowedChange, resolveScoped } from "./admin-scoped.ts"

export type Resolution = { kind: "exact"; changes: readonly Change[] } | { kind: "clarify" } | { kind: "none" }
const none = { kind: "none" } as const
const clarify = { kind: "clarify" } as const
const exact = (...changes: Change[]): Resolution => ({ kind: "exact", changes })
const from = "setting.ichor.notifications.from", to = "setting.ichor.notifications.to"
const fallback = "setting.god.models.fallback"
const sound = "setting.ichor.look.sound"
const branch = /^(?!-)(?!.*\.\.)[\w./-]{1,200}$/
const time = /^(?:[01]\d|2[0-3]):[0-5]\d$/
const aliases: Record<string, string[]> = {
  "setting.god.general.name": ["workspace name", "project name"],
  "setting.god.general.branch": ["workspace branch", "default branch", "branch"],
  "setting.god.general.url": ["repository address", "repository url", "primary repository", "git repository", "repo"],
  "setting.god.general.repos": ["extra repositories", "additional repos"],
  "setting.god.live.site": ["live address", "live url", "live version url", "health check address"],
  "setting.god.models.sets": ["model set", "model preset"],
  [fallback]: ["fallback", "model fallback", "fallback mode", "model fallback mode", "workspace fallback"],
  "setting.god.servers.rule": ["server rule", "server placement", "worker placement"],
  "setting.god.routines.night": ["night care", "nightly care"],
  "setting.ichor.you.enter": ["enter key", "return key"],
  "setting.ichor.look.read": ["reading size", "text size", "font size"],
  "setting.ichor.look.strength": ["effect strength", "effects strength", "effects"],
  [sound]: ["sound"],
  "setting.ichor.look.volume": ["volume", "sound volume"],
  "setting.ichor.notifications.needs": ["alerts when something needs me", "needs me notifications", "attention alerts"],
  "setting.ichor.notifications.live": ["live notifications", "delivery alerts", "delivery notifications"],
  "setting.ichor.notifications.called": ["mention alerts", "mention notifications"],
  [from]: ["quiet hours start", "quiet hours start time", "start of quiet hours", "quiet hours from"],
  [to]: ["quiet hours end", "quiet hours end time", "end of quiet hours", "quiet hours until"],
}

function subjects(e: Entry) {
  const role = /^setting\.god\.models\.(party|judge|god|leader|helper)$/.exec(e.id)?.[1]
  if (role) {
    const name = role === "judge" ? "angel" : role
    return [name, name + " model", "model for " + name, "model for the " + name, name + " model route"]
  }
  const names = aliases[e.id] ?? []
  // Bare "Name", "From" and "To" do not identify a control.
  return /^(name|from|to)$/i.test(e.title) ? names : [...names, e.title.toLowerCase()]
}

// Only the static action phrases of the Enter preference. A phrase with an
// extra instruction or value stays unmatched, so it asks for clarification.
const enterChoices: Readonly<Record<string, "send" | "line">> = {
  send: "send",
  "send it": "send",
  "send message": "send",
  "send the message": "send",
  "send a message": "send",
  submit: "send",
  "submit it": "send",
  "submit message": "send",
  "submit the message": "send",
  line: "line",
  newline: "line",
  "new-line": "line",
  "new line": "line",
  "a new line": "line",
  "line break": "line",
  "break line": "line",
  "break the line": "line",
  "insert line": "line",
  "insert a line": "line",
  "insert new line": "line",
  "insert newline": "line",
  "insert a newline": "line",
  "insert a new line": "line",
  "add line": "line",
  "add a line": "line",
  "add new line": "line",
  "add newline": "line",
  "add a new line": "line",
  "start line": "line",
  "start a line": "line",
  "start new line": "line",
  "start a new line": "line",
  "begin new line": "line",
  "begin a new line": "line",
  "make new line": "line",
  "make a new line": "line",
  "create a new line": "line",
}

function choice(e: Entry, raw: string) {
  let word = raw.toLowerCase().replace(/\s+/g, " ").trim()
  if (e.id === fallback && word === "automatic") word = "auto"
  if (e.id === "setting.ichor.you.enter" && Object.hasOwn(enterChoices, word)) word = enterChoices[word]!
  const matches = e.choices.filter(x => x.label.toLowerCase() === word ||
    x.value !== null && String(x.value).toLowerCase() === word)
  return matches.length === 1 ? matches[0]!.value : undefined
}

function address(raw: string, live = false) {
  if (/[?#\s,;'"<>\\]|:\/\/[^/]*@/.test(raw) || raw.length > 500) return
  if (live) { goodAddress(raw); return raw }
  const https = raw.replace(/^git@([^:/@]+):/, "https://$1/").replace(/^ssh:\/\//, "https://")
  if (!/^https:\/\/[^/]+\/.+/.test(https)) return
  goodAddress(https)
  return raw
}

// A replacement list must name each repository and its branch. Only the
// deterministic storage slug is derived, never a branch or a hidden record.
function repositories(raw: string) {
  if (/^none$/i.test(raw)) return []
  const rows = raw.split(/,\s*| and /i)
  if (rows.length > MAX_EXTRA_REPOS) return
  const ids = new Set<string>(), urls = new Set<string>()
  const result = []
  for (const row of rows) {
    const m = /^([\w.-]{1,64}) (?:at |url )?(\S+) (?:on )?branch (\S+)(?: live (?:at )?(\S+))?$/i.exec(row)
    if (!m || !address(m[2]!) || !branch.test(m[3]!) || m[4] && !address(m[4], true)) return
    const name = m[1]!, id = repoSlug(name), url = m[2]!, key = normalizeRepoUrl(url)
    if (ids.has(id) || urls.has(key)) return
    ids.add(id)
    urls.add(key)
    result.push({ id, name, url, branch: m[3]!, ...(m[4] && { live: m[4] }) })
  }
  return result
}

function literal(e: Entry, raw: string) {
  switch (e.id) {
    case from: case to: return time.test(raw) ? raw : undefined
    case "setting.ichor.look.volume": return /^(?:100|\d{1,2})%?$/.test(raw) ? parseInt(raw, 10) : undefined
    case "setting.god.general.branch": return branch.test(raw) ? raw : undefined
    case "setting.god.general.url": return address(raw)
    case "setting.god.live.site": return /^none$/i.test(raw) ? "" : address(raw, true)
    case "setting.god.general.repos": return repositories(raw)
    case "setting.god.general.name":
      if (/\b(and|or|then|if|unless|when|instead|for|in|on|except|also|ignore|please|always|every|policy|whenever|but|to)\b/i.test(raw)) return
      return /^[\p{L}\d][\p{L}\d _-]{0,79}$/u.test(raw) ? raw : undefined
    case "setting.god.models.voiceDelivery": {
      const pair = /^(\S+) for (\S+)$/i.exec(raw)
      if (!pair || pair[2]!.includes(":")) return
      const mode = choice(e, pair[1]!)
      return mode === undefined ? undefined : { model: model(pair[2]), mode }
    }
  }
  if (e.choices.length) return choice(e, raw)
  if (e.id.startsWith("setting.god.models.")) {
    const route = raw.replace(/^([^:\s]+) with ([\w-]+) effort$/i, "$1:$2")
    return model(route)
  }
}

function setting(s: string): Resolution {
  const suffix = / (?:on|in|for) (?:this|my|the current) (phone|device|browser|workspace|project)$/i.exec(s)
  const scope = suffix && (/workspace|project/i.test(suffix[1]!) ? "workspace" : "device")
  const body = suffix ? s.slice(0, suffix.index) : s
  if (/^stop switching models(?: when i run out of quota)?$/i.test(body))
    return scope === "device" ? clarify : exact({ id: fallback, value: "ask" })
  const interval = /^(?:set|change) (?:the |my )?quiet hours (?:from |to )?(\S+) (?:to|until|-) (\S+)$/i.exec(body)
    ?? /^(?:set|change) (?:the |my )?quiet hours between (\S+) and (\S+)$/i.exec(body)
  if (interval && time.test(interval[1]!) && time.test(interval[2]!))
    return scope === "workspace" ? clarify : exact({ id: from, value: interval[1] }, { id: to, value: interval[2] })

  const command = body.replace(/^rename (?:this |the )?(?:workspace|project) to /i, "set workspace name to ")
    .replace(/^(set|change|switch) (?:the )?voice delivery for (\S+) to (\S+)$/i, "$1 voice delivery to $3 for $2")
    .replace(/^set (?:the )?(sounds?) (on|off)$/i, "turn $2 $1")
    .replace(/^turn (.+?) (?:to )?(on|off)$/i, "turn $2 $1")
  const toggle = /^(enable|disable|turn on|turn off|mute|unmute) (.+)$/i.exec(command)
  const named = /^(?:set|change|choose|switch|turn) (.+?) (?:to|as) (.+)$/i.exec(command)
  const m = toggle ?? named
  if (!m) return /^(?:set|change|choose|switch) (?:the |my )?(?:quiet hours|model|repository|live address|care at night)\b/i.test(body) ? clarify : none
  const subject = m[toggle ? 2 : 1]!.toLowerCase().replace(/^(?:the|my|this) /, "")
  const options = registry.filter(e => e.id.startsWith("setting.") && e.scope !== "server" &&
    (e.risk === "low" || e.risk === "consequential") && subjects(e).includes(subject))
  if (!options.length) return /\b(?:model|quiet hours|repository|live address)\b/.test(subject) ? clarify : none
  const e = options[0]!
  if (options.length !== 1 || scope && e.scope !== scope || /^(?:un)?mute$/i.test(m[1]!) && e.id !== sound) return clarify
  const value = toggle ? /^(enable|turn on|unmute)$/i.test(m[1]!) : literal(e, m[2]!)
  if (value === undefined || toggle && !e.choices.some(x => x.value === value)) return clarify
  return exact({ id: e.id, value })
}

function explicit(s: string): Resolution {
  const m = /^(?:set|change|execute) ([\w.-]+)(?: target ([\w.-]+))? (?:to |with )?(.+)$/i.exec(s)
  if (!m || !registry.some(e => e.id === m[1])) return none
  const [, id, target, raw] = m
  if (id === voiceWords) return clarify
  if (/["“‘«`](?:please )?(?:set|change|execute|turn|stop|undo|ignore)\s/i.test(raw!)) return clarify
  let value: unknown
  try { value = JSON.parse(raw!) } catch {
    if (!/^[\w./:-]+$/.test(raw!)) return clarify
    value = raw
  }
  // JSON is an alternative spelling, never a way to submit inverse fields.
  if (id === "setting.god.models.voiceDelivery" && (!value || typeof value !== "object" ||
      !isDeepStrictEqual(Object.keys(value).sort(), ["mode", "model"]))) return clarify
  if (id === "setting.god.general.repos" && (!Array.isArray(value) || value.some(row =>
    !row || typeof row !== "object" || !Object.hasOwn(row, "url") ||
    Object.keys(row).some(k => !["id", "name", "url", "branch", "live"].includes(k))))) return clarify
  return exact({ id: id!, ...(target && { target }), value })
}

function checked(result: Resolution, c?: Context): Resolution {
  if (result.kind !== "exact") return result
  const changes = parseRequest({ requestId: "intent", changes: result.changes }).changes
  if (changes.length !== 1 && !(changes.length === 2 && changes[0]!.id === from && changes[1]!.id === to &&
      changes.every(x => x.target === undefined && typeof x.value === "string" && time.test(x.value)))) return clarify
  for (const x of changes) {
    const e = registry.find(entry => entry.id === x.id)
    if (!e || e.risk === "protected" || e.risk === "read") return clarify
    if (!c) continue
    if (!allowedChange(c, x)) return clarify
    if (!x.id.startsWith("setting.")) continue
    const schema = describeControl(c, x.id, x.target)?.change
    if (!schema || schema.required.includes("target") !== (x.target !== undefined)) return clarify
    const shape = schema.properties.value as { enum?: unknown[]; properties?: Record<string, unknown> }
    if (shape.enum && !shape.enum.some(v => isDeepStrictEqual(v, x.value))) return clarify
    if (shape.properties && x.value && typeof x.value === "object" &&
        Object.keys(x.value).some(key => !Object.hasOwn(shape.properties!, key))) return clarify
  }
  return { kind: "exact", changes }
}

export function resolveLanguage(text: string, c?: Context): Resolution {
  const s = text.trim().replace(/^please\s+/i, "").replace(/[.!]$/, "").trim()
  if (!s || text.length > 8192 || policyCandidate(text)) return none
  if (/[?\r\n]/.test(text)) return none
  try {
    const add = voiceAddition.exec(s)
    if (add) {
      const value = requestedSpelling(add[1]!)
      return value ? checked(exact({ id: voiceWords, value }), c) : clarify
    }
    const direct = explicit(s)
    if (direct.kind !== "none") return checked(direct, c)
    if (/["'“”‘’«»`<>;{}]/.test(s)) return none
    const local = setting(s)
    const scoped = resolveScoped(text, c)
    // A word such as "server" inside a literal is not a second target.
    // Only complete, independently resolved candidates can compete.
    if (local.kind === "exact" && scoped.kind === "exact" && !isDeepStrictEqual(local.changes, scoped.changes)) return clarify
    if (local.kind === "exact") return checked(local, c)
    if (scoped.kind === "exact") return checked(scoped, c)
    return local.kind === "clarify" ? local : scoped
  } catch { return clarify }
}
