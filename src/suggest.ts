/**
 * Suggestions from nightly care: proposed model changes, server rules, and wishes for Ichor itself.
 * No new collection: each suggestion is a God message in the workspace's chat, for the owner only, with `asks: false`.
 * Suggestions never apply by themselves, are checked again when approved, and refused ones never come back.
 */
import { checkAngelModels } from "./angel-model.ts"
import { modelList } from "./catalog.ts"
import { angelAvailable, modelRouteAllowed } from "./model-list.ts"
import { worker } from "./server-role.ts"
import { godModelChanged, wish } from "./god.ts"
import * as home from "./home.ts"
import { alike, block, line, looksSecret, NOTE } from "./leaders.ts"
import { allowed } from "./servers.ts"
import { all, get, newId, save } from "./store.ts"
import { applyPassageEdit, matchesOnce, ruleKey, sameRule } from "./tighten.ts"
import type { Leader, Memory, Message, Project, Suggest, Tier } from "./types.ts"

export const TIERS: readonly Tier[] = ["god", "leader", "party", "judge", "helper"]
const RULES: readonly Project["rule"][] = ["any", "only", "but"]
const SKILL_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
const MAX_SKILL_TEXT = 10_000

export const tierName = (t: Tier): string =>
  t === "god" ? "God" : t === "leader" ? "Leader" : t === "party" ? "Party" : t === "judge" ? "Angel" : "Helpers"

export const isArchived = (p?: Project): boolean => Boolean((p as (Project & { archived?: unknown }) | undefined)?.archived)

/** Normalizes a Git repository address regardless of case, `.git`, trailing slash, or ssh vs https form. */
export function repoKey(url: string): string {
  const s = url.trim().replace(/\/+$/, "").replace(/\.git$/i, "")
  if (!s) return ""
  const scp = /^(?:[^@\s]+@)?([A-Za-z0-9.-]+):(.+)$/.exec(s)
  if (scp && !/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) {
    return `${scp[1]!.toLowerCase()}/${scp[2]!.replace(/^\/+/, "").toLowerCase()}`
  }
  try {
    const u = new URL(s)
    const path = u.pathname.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/i, "")
    return `${u.hostname.toLowerCase()}/${path.toLowerCase()}`
  } catch {
    return s.toLowerCase()
  }
}

export const ichorRepo = () => process.env.ICHOR_REPO ?? "https://github.com/MarioGK/Ichor"

/** Finds Ichor's own active workspace by matching ICHOR_REPO. */
export function ichorWorkspace(): Project | undefined {
  const want = repoKey(ichorRepo())
  if (!want) return undefined
  return all("project").find(p => !isArchived(p) && repoKey(p.url) === want)
}

/** All models currently used or allowed by any workspace of this Ichor. */
export function knownModels(): string[] {
  const set = new Set<string>()
  for (const p of all("project")) {
    for (const m of Object.values(p.models ?? {})) if (typeof m === "string" && m.trim()) set.add(m.trim())
    for (const list of Object.values(p.allowed ?? {})) {
      if (!Array.isArray(list)) continue
      for (const m of list) if (typeof m === "string" && m.trim()) set.add(m.trim())
    }
  }
  return [...set].filter(modelRouteAllowed).sort()
}

/** Own (non-rented) servers in sorted order, without the server reserved for Gods and Angels. */
export const ownServers = () => all("server").filter(s => !s.rented && worker(s)).sort((a, b) => a.id.localeCompare(b.id))

export function describeServers(rule: Project["rule"], servers: readonly string[]): string {
  const sorted = [...new Set(servers)].sort()
  if (rule === "any") return "any server"
  if (rule === "only") return sorted.length ? `only ${sorted.join(", ")}` : "no server"
  return sorted.length ? `any server except ${sorted.join(", ")}` : "any server"
}

// --- Meaningful words and fuzzy wish matching ---

const STOP = new Set((
  "the and for with that this from when where which while what whose whom into onto over under about after before " +
  "between through during without within along across behind beyond near above below around " +
  "have has had been being were was are will would could should shall might must can cannot cant dont doesnt didnt wont " +
  "not all any both each few more most other some such than too very just only also even still already always never often " +
  "they them their theirs there here then thus therefore because since until unless though although whether " +
  "our your you its his her hers him she who how why one two three four five " +
  "ichor system workspace workspaces project projects agent agents quest quests task tasks " +
  "make makes made making fix fixes fixed fixing add adds added adding change changes changed changing " +
  "improve improves improved improving update updates updated updating better instead avoid stop prevent allow handle handling support " +
  "increase decrease raise lower reduce keep use using used need needs want wants please issue problem error cause"
).split(" "))

function stem(w: string): string {
  if (w.length <= 3) return w
  if (w.endsWith("ies") && w.length > 4) w = `${w.slice(0, -3)}y`
  else if (w.endsWith("ied") && w.length > 4) w = `${w.slice(0, -3)}y`
  else if (w.endsWith("es") && /(?:sh|ch|x|z|s)es$/.test(w) && w.length > 4) w = w.slice(0, -2)
  else if (w.endsWith("ing") && w.length > 5) {
    w = w.slice(0, -3)
    if (/([bcdfghjklmnpqrstvwxz])\1$/.test(w)) w = w.slice(0, -1)
  } else if (w.endsWith("ed") && w.length > 4) {
    w = w.slice(0, -2)
    if (/([bcdfghjklmnpqrstvwxz])\1$/.test(w)) w = w.slice(0, -1)
  } else if (w.endsWith("s") && !w.endsWith("ss") && w.length > 3) {
    w = w.slice(0, -1)
  }
  if (w.endsWith("e") && w.length > 4) w = w.slice(0, -1)
  return w
}

/** Extracts sorted, deduplicated meaningful stems from plain text. */
export function meaningfulWords(text: string): string[] {
  const folded = text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase()
  const raw = folded.match(/[\p{L}\p{N}]{3,}/gu) ?? []
  const out = new Set<string>()
  for (const w of raw) {
    if (STOP.has(w)) continue
    const s = stem(w)
    if (s.length >= 3 && !STOP.has(s)) out.add(s)
  }
  return [...out].sort()
}

export function keyOf(s: Pick<Suggest, "kind"> & Record<string, unknown>): string {
  if (s.kind === "model") return `model:${String(s.tier)}:${String(s.model)}`
  if (s.kind === "servers") {
    const rule = String(s.rule)
    const names = rule === "any" ? [] : [...new Set((Array.isArray(s.servers) ? s.servers : []).map(String))].sort()
    return `servers:${rule}:${names.join(",")}`
  }
  if (s.kind === "rule") {
    return ruleKey(String(s.place ?? ""), String(s.old ?? ""))
  }
  if (s.kind === "skill") {
    const name = String(s.name ?? "").trim().toLowerCase().replace(/\s+/g, " ").slice(0, 80)
    return `skill:${name}`
  }
  const words = meaningfulWords(String(s.text ?? ""))
  if (words.length) return `wish:${words.slice(0, 12).join("-")}`
  return `wish:${String(s.text ?? "").toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "").slice(0, 80)}`
}

/** True when two wishes ask for the same thing, even phrased in other words. */
export function sameWish(aText: string, bText: string): boolean {
  const wa = meaningfulWords(aText), wb = meaningfulWords(bText)
  if (!wa.length || !wb.length) return aText.trim().toLowerCase() === bText.trim().toLowerCase()
  const setB = new Set(wb)
  const shared = wa.filter(w => setB.has(w)).length
  const smaller = Math.min(wa.length, wb.length)
  if (smaller <= 2) return shared === smaller
  if (smaller === 3) return shared >= 2
  return (shared >= 3 && shared / smaller >= 0.5) || (shared >= 2 && shared / smaller >= 0.6)
}

/** True when two skill proposals cover the same working method, even under another name. */
export function sameSkill(
  a: Pick<Extract<Suggest, { kind: "skill" }>, "name" | "description" | "text">,
  b: Pick<Extract<Suggest, { kind: "skill" }>, "name" | "description" | "text">,
): boolean {
  if (a.name.trim().toLowerCase() === b.name.trim().toLowerCase()) return true
  if (alike(a.text, b.text) || sameWish(a.text, b.text)) return true
  if (alike(a.description, b.description) || sameWish(a.description, b.description)) return true
  const aFull = `${a.description}\n${a.text}`
  const bFull = `${b.description}\n${b.text}`
  return alike(aFull, bFull) || sameWish(aFull, bFull)
}

function yamlScalar(v: string): string {
  const clean = v.replace(/[\r\n]+/g, " ").trim()
  if (/^[A-Za-z0-9][A-Za-z0-9 .,()/_-]*$/.test(clean) && !/:\s/.test(clean) && !clean.endsWith(":")) {
    return clean
  }
  return JSON.stringify(clean)
}

function stripFrontMatter(text: string): string {
  const norm = text.replace(/\r\n/g, "\n").trim()
  if (!norm.startsWith("---\n")) return norm
  const rest = norm.slice(4)
  const end = rest.search(/^---[ \t]*(?:\n|$)/m)
  if (end < 0) return norm
  return rest.slice(end).replace(/^---[ \t]*\n?/, "").trim()
}

/** Formats a skill suggestion into a valid SKILL.md document with front matter and source at the end. */
export function formatSkillMd(
  s: Pick<Extract<Suggest, { kind: "skill" }>, "name" | "description" | "text" | "from">,
): string {
  const body = stripFrontMatter(s.text)
  const sources = (s.from ?? []).map(x => x.replace(/\s+/g, " ").trim()).filter(Boolean)
  const footer = sources.length ? `\n\nSource: ${sources.join("; ")}\n` : "\n"
  return `---\nname: ${s.name}\ndescription: ${yamlScalar(s.description)}\n---\n\n${body}${footer}`
}

/** Existing suggestion messages relevant to a workspace (its own suggestions, Ichor-wide wishes, folder skills, and shared-instructions rules). */
export function existingSuggestions(projectId: string): Message[] {
  return all("message")
    .filter(m =>
      !!m.suggest
      && (m.project === projectId
        || m.suggest.kind === "wish"
        || m.suggest.kind === "skill"
        || (m.suggest.kind === "rule" && m.suggest.place === "god/INSTRUCTIONS.md")),
    )
    .sort((a, b) => b.at - a.at || b.id.localeCompare(a.id))
}

/** True when a candidate suggestion duplicates any open, done or refused suggestion. */
export function alreadySeen(candidate: Suggest, prior: readonly Suggest[]): boolean {
  for (const old of prior) {
    if (old.key === candidate.key) return true
    if (candidate.kind === "wish" && old.kind === "wish" && sameWish(candidate.text, old.text)) return true
    if (candidate.kind === "rule" && old.kind === "rule" && sameRule(candidate, old)) return true
    if (candidate.kind === "skill" && old.kind === "skill" && sameSkill(candidate, old)) return true
  }
  return false
}

const sentence = (s: string) => /[.!?]$/.test(s) ? s : `${s}.`
const short = (s: string, max = 90) => s.length > max ? `${s.slice(0, max - 1)}…` : s

/** Plain-language chat text for a suggestion, readable even without the card. */
export function plainText(s: Suggest): string {
  const why = sentence(s.why)
  if (s.kind === "model") {
    return `Suggestion: change the ${tierName(s.tier)} model from ${s.was || "none"} to ${s.model}. ${why}`
  }
  if (s.kind === "servers") {
    return `Suggestion: change servers from ${describeServers(s.wasRule ?? "any", s.wasServers ?? [])} to ${describeServers(s.rule, s.servers)}. ${why}`
  }
  if (s.kind === "rule") {
    const change = s.text ? `to "${s.text}"` : "by removing it"
    return `Suggestion: change rule in ${s.place} from "${s.old}" ${change}. ${why}`
  }
  if (s.kind === "skill") {
    return `Suggestion: add skill "${s.name}" (${s.description}). ${why}`
  }
  return `Suggestion: send a wish to ${s.target || "Ichor"}: "${s.text}". ${why}`
}

/** Summary line for the routine's `changes` list under Care in workspace settings. */
export function careLine(s: Suggest): string {
  if (s.kind === "model") return `Suggested: ${tierName(s.tier)} model ${s.was || "none"} → ${s.model} (${s.why})`
  if (s.kind === "servers") return `Suggested: servers ${describeServers(s.wasRule ?? "any", s.wasServers ?? [])} → ${describeServers(s.rule, s.servers)} (${s.why})`
  if (s.kind === "rule") return `Suggested: rule in ${s.place} — "${short(s.old)}"${s.text ? ` → "${short(s.text)}"` : " → remove"} (${s.why})`
  if (s.kind === "skill") return `Suggested: skill "${short(s.name, 60)}" (${s.why})`
  return `Suggested: wish for ${s.target || "Ichor"} — "${short(s.text)}" (${s.why})`
}

/**
 * Validates one untrusted agent suggestion against workspace state and prior/batch suggestions.
 * Returns a clean `Suggest` (with `state: "open"`) or `undefined` if invalid, unsafe, redundant or duplicate.
 */
export function prepare(p: Project, raw: any, batch: readonly Suggest[] = [], routineId?: string): Suggest | undefined {
  if (!raw || typeof raw !== "object") return undefined
  if (typeof raw.why === "string" && looksSecret(raw.why)) return undefined
  const why = line(raw.why, 240)
  if (!why) return undefined

  // Ignore messages created by this same routine on replay after a crash so idempotent replay still works.
  const prefix = routineId ? `suggest-${routineId}-` : undefined
  const prior = [
    ...existingSuggestions(p.id).filter(m => !prefix || !m.id.startsWith(prefix)).map(m => m.suggest!),
    ...batch,
  ]

  if (raw.kind === "model") {
    const tier = TIERS.includes(raw.tier) ? (raw.tier as Tier) : undefined
    const model = line(raw.model, 120)
    if (!tier || !model) return undefined
    if (!knownModels().includes(model) || (tier === "judge" && !angelAvailable(modelList(), model))) return undefined
    const was = p.models[tier] ?? ""
    if (was === model) return undefined
    const s: Suggest = { key: keyOf({ kind: "model", tier, model }), kind: "model", tier, model, was, why, state: "open" }
    return alreadySeen(s, prior) ? undefined : s
  }

  if (raw.kind === "servers") {
    const rule = RULES.includes(raw.rule) ? (raw.rule as Project["rule"]) : undefined
    if (!rule) return undefined
    if (raw.servers !== undefined && !Array.isArray(raw.servers)) return undefined
    const rawNames = Array.isArray(raw.servers) ? raw.servers : []
    const own = ownServers()
    const ownIds = new Set(own.map(s => s.id))
    const checked: string[] = []
    for (const item of rawNames) {
      if (typeof item !== "string" || looksSecret(item)) return undefined
      const name = item.trim()
      if (!name || !ownIds.has(name)) return undefined
      checked.push(name)
    }
    const servers = rule === "any" ? [] : [...new Set(checked)].sort()
    if (rule !== "any" && !servers.length) return undefined
    // Never allow a rule that leaves no enabled own server.
    const left = own.filter(s => s.on && allowed({ ...p, rule, servers }, s))
    if (!left.length) return undefined
    const curServers = p.rule === "any" ? [] : [...new Set(p.servers)].sort()
    if (rule === p.rule && servers.join(",") === curServers.join(",")) return undefined
    const s: Suggest = {
      key: keyOf({ kind: "servers", rule, servers }),
      kind: "servers",
      rule,
      servers,
      wasRule: p.rule,
      wasServers: curServers,
      why,
      state: "open",
    }
    return alreadySeen(s, prior) ? undefined : s
  }

  if (raw.kind === "wish") {
    const target = ichorWorkspace()
    if (!target) return undefined
    const text = line(raw.text, 600)
    if (!text) return undefined
    const s: Suggest = {
      key: keyOf({ kind: "wish", text }),
      kind: "wish",
      text,
      target: target.name,
      why,
      state: "open",
    }
    return alreadySeen(s, prior) ? undefined : s
  }

  if (raw.kind === "skill" || raw.kind === "folder-skill") {
    if (typeof raw.name !== "string" || looksSecret(raw.name)) return undefined
    const name = home.slugify(raw.name, 64, "")
    if (!name || !SKILL_SLUG.test(name) || looksSecret(name)) return undefined
    const description = line(raw.description, 1_024)
    const rawBody = block(raw.text, MAX_SKILL_TEXT)
    if (!description || !rawBody) return undefined
    const text = stripFrontMatter(rawBody)
    if (!text || looksSecret(text)) return undefined
    const rawFrom = Array.isArray(raw.from) ? raw.from : []
    const from: string[] = []
    for (const item of rawFrom.slice(0, 12)) {
      const clean = line(item, 200)
      if (!clean) return undefined
      if (!from.includes(clean)) from.push(clean)
    }
    if (!from.length) return undefined
    const md = formatSkillMd({ name, description, text, from })
    if (looksSecret(md)) return undefined
    if (!home.parseSkill(`skills/${name}/SKILL.md`, md).ok) return undefined
    const s: Suggest = {
      key: keyOf({ kind: "skill", name }),
      kind: "skill",
      name,
      description,
      text,
      from,
      why,
      state: "open",
    }
    return alreadySeen(s, prior) ? undefined : s
  }

  return undefined
}

/** Saves a validated suggestion as a God message in the workspace's own chat with fixed id and `asks: false`. */
export function postSuggestion(p: Project, routineId: string, index: number, suggest: Suggest): Message {
  const id = `suggest-${routineId}-${index}`
  const old = get("message", id)
  if (old) return old
  return save("message", {
    id,
    project: p.id,
    from: "god",
    text: plainText(suggest),
    asks: false,
    at: Date.now(),
    suggest,
  })
}

/** Describes one suggestion in a compact line for the nightly improve prompt. */
export function promptLine(s: Suggest): string {
  const status = s.state === "no" ? "refused" : s.state
  if (s.kind === "model") return `- [${status}] model ${s.tier} -> ${s.model} (${s.why})`
  if (s.kind === "servers") return `- [${status}] servers ${describeServers(s.rule, s.servers)} (${s.why})`
  if (s.kind === "rule") return `- [${status}] rule ${s.place} "${short(s.old, 120)}" (${s.why})`
  if (s.kind === "skill") return `- [${status}] skill "${short(s.name, 80)}" (${s.why})`
  return `- [${status}] wish "${short(s.text, 140)}" (${s.why})`
}

const FOLDER_RULE_PATH = /^god\/(?:[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?\/)?INSTRUCTIONS\.md$/
const inFlightRules = new Map<string, Promise<Message>>()
const inFlightSkills = new Map<string, Promise<Message>>()

async function applyFolderSkill(
  m: Message,
  p: Project,
  s: Suggest & { kind: "skill" },
  path: string,
  md: string,
): Promise<Message> {
  const existingRun = inFlightSkills.get(m.id)
  if (existingRun) return existingRun
  const run = (async () => {
    const freshMsg = get("message", m.id) ?? m
    if (!freshMsg.suggest || freshMsg.suggest.state !== "open") return freshMsg

    const curProj = get("project", p.id)
    if (!curProj) throw new Error("This workspace no longer exists.")
    if (isArchived(curProj)) throw new Error("This workspace is archived.")
    if (home.status().state === "off") throw new Error("The God's folder is turned off.")

    const existing = await home.read(path)
    if (existing && existing.text.trim() !== md.trim()) {
      throw new Error(`A skill named "${s.name}" already exists in the God's folder with different text.`)
    }

    const saveId = `skill-${m.id}`
    const queued = home.queueSave(
      [{ op: "write", path, text: md }],
      `Add skill "${s.name}"`,
      "the owner",
      saveId,
    )
    if (!queued.ok) throw new Error(queued.error)
    home.homeTick()

    const cur = get("message", m.id) ?? m
    return save("message", {
      ...cur,
      suggest: {
        ...s,
        state: "done",
        at: Date.now(),
        result: `Added skill "${s.name}" (${path}) to the God's folder.`,
      },
    })
  })()
  inFlightSkills.set(m.id, run)
  try {
    return await run
  } finally {
    inFlightSkills.delete(m.id)
  }
}

async function applyFolderRule(m: Message, p: Project, s: Suggest & { kind: "rule" }): Promise<Message> {
  const existing = inFlightRules.get(m.id)
  if (existing) return existing
  const run = (async () => {
    const freshMsg = get("message", m.id) ?? m
    if (!freshMsg.suggest || freshMsg.suggest.state !== "open") return freshMsg

    const curProj = get("project", p.id)
    if (!curProj) throw new Error("This workspace no longer exists.")
    if (isArchived(curProj)) throw new Error("This workspace is archived.")

    const st0 = home.status()
    if (st0.state === "off") throw new Error("The God's folder is turned off.")
    if (st0.pending > 0) throw new Error("The God's folder has unsent saves. Wait for them to finish first.")

    const st = await home.refresh()
    if (st.state === "off") throw new Error("The God's folder is turned off.")
    if (st.state === "offline") throw new Error("The God's folder did not answer.")
    if (st.pending > 0) throw new Error("The God's folder has unsent saves. Wait for them to finish first.")

    const file = await home.read(s.place)
    if (!file) throw new Error(`${s.place} no longer exists.`)
    if (!file.text.includes(s.old)) throw new Error(`The old words are no longer in ${s.place}.`)
    if (!matchesOnce(file.text, s.old)) throw new Error(`The old words appear more than once in ${s.place}.`)

    const nextText = applyPassageEdit(file.text, s.old, s.text ?? "")!
    if (looksSecret(nextText)) throw new Error("Refused: this looks like a key or secret.")

    const routineId = newId()
    const saveId = `care-${routineId}`
    const saveWhy = s.text ? `Apply approved rule change in ${s.place}` : `Remove approved rule from ${s.place}`
    const saved = await home.save(
      [{ op: "write", path: s.place, text: nextText, base: file.version ?? "" }],
      saveWhy,
      "Ichor's care",
      saveId,
      { strict: true },
    )
    if (!saved.ok) throw new Error(saved.error)
    if (!saved.pushed) throw new Error(saved.offline || "The God's folder did not answer.")

    const nowAt = Date.now()
    const changeLine = s.text
      ? `${s.place}: "${short(s.old, 80)}" → "${short(s.text, 80)}"`
      : `${s.place}: removed "${short(s.old, 90)}"`
    save("routine", {
      id: routineId,
      project: curProj.id,
      kind: "tidy",
      state: "done",
      at: nowAt,
      ended: nowAt,
      changes: [changeLine],
      folder: { save: saveId },
    })

    const result = s.text ? `Updated rule in ${s.place}.` : `Removed rule from ${s.place}.`
    const cur = get("message", m.id) ?? m
    return save("message", {
      ...cur,
      suggest: { ...s, state: "done", at: nowAt, result },
    })
  })()
  inFlightRules.set(m.id, run)
  try {
    return await run
  } finally {
    inFlightRules.delete(m.id)
  }
}

function findRuleMemoryTarget(p: Project, s: Suggest & { kind: "rule" }):
  | { kind: "project"; doc: Project; memory: Memory[]; note: Memory }
  | { kind: "leader"; doc: Leader; memory: Memory[]; note: Memory }
  | undefined {
  const leaders = all("leader").filter(l => l.project === p.id && !l.archived)
  if (s.note) {
    const pMem = p.memory ?? []
    const hitP = pMem.find(n => n.id === s.note)
    if (hitP) return { kind: "project", doc: p, memory: pMem, note: hitP }
    for (const l of leaders) {
      const hitL = l.memory.find(n => n.id === s.note)
      if (hitL) return { kind: "leader", doc: l, memory: l.memory, note: hitL }
    }
    return undefined
  }
  if (s.place === "memory") {
    const pMem = p.memory ?? []
    const hitP = pMem.find(n => n.text === s.old)
    if (hitP) return { kind: "project", doc: p, memory: pMem, note: hitP }
    return undefined
  }
  for (const l of leaders) {
    if (`${l.name}'s memory` !== s.place) continue
    const hitL = l.memory.find(n => n.text === s.old)
    if (hitL) return { kind: "leader", doc: l, memory: l.memory, note: hitL }
  }
  return undefined
}

/**
 * Answers an open suggestion with "do" or "no".
 * Idempotent: if already answered (double click, two pages open), returns the message unchanged without repeating the action.
 * If "do" is no longer possible (archived workspace, missing server, changed rule, etc.), throws a plain Error and leaves it open.
 * Synchronous for all non-folder suggestions; returns a Promise<Message> when applying a "rule" card in the God's folder.
 */
export function answer(id: string, what: "do" | "no"): Message {
  if (what !== "do" && what !== "no") throw new Error("Choose Do it or No.")
  const m = get("message", id)
  if (!m || !m.suggest) throw new Error("There is no such suggestion.")
  const s = m.suggest
  if (s.state !== "open") return m

  if (what === "no") {
    return save("message", {
      ...m,
      suggest: { ...s, state: "no", at: Date.now(), result: "Declined. Ichor will not suggest this again." },
    })
  }

  const p = get("project", m.project)
  if (!p) throw new Error("This workspace no longer exists.")
  if (isArchived(p)) throw new Error("This workspace is archived.")

  let result: string
  if (s.kind === "model") {
    if (!TIERS.includes(s.tier)) throw new Error("That tier does not exist.")
    if (!knownModels().includes(s.model)) throw new Error(`The model ${s.model} is not used or allowed in any workspace anymore.`)
    if (s.tier === "judge") checkAngelModels([s.model])
    const oldModel = p.models[s.tier] ?? ""
    const saved = save("project", { ...p, models: { ...p.models, [s.tier]: s.model } })
    if (s.tier === "god") godModelChanged(saved, oldModel, s.model)
    result = `Changed ${tierName(s.tier)} model from ${oldModel || "none"} to ${s.model}.`
  } else if (s.kind === "servers") {
    if (!RULES.includes(s.rule)) throw new Error("That server rule is not known.")
    const own = ownServers()
    const ownIds = new Set(own.map(sv => sv.id))
    const servers = s.rule === "any" ? [] : [...new Set(s.servers)].sort()
    const missing = servers.filter(name => !ownIds.has(name))
    if (missing.length) throw new Error(`Server ${missing.join(", ")} is no longer available.`)
    if (s.rule !== "any" && !servers.length) throw new Error("That server rule leaves no server.")
    const left = own.filter(sv => sv.on && allowed({ ...p, rule: s.rule, servers }, sv))
    if (!left.length) throw new Error("That server rule would leave no server that is on.")
    const oldDesc = describeServers(p.rule, p.servers)
    const newDesc = describeServers(s.rule, servers)
    save("project", { ...p, rule: s.rule, servers })
    result = `Changed servers from ${oldDesc} to ${newDesc}.`
  } else if (s.kind === "rule") {
    if (looksSecret(s.old) || (s.text && looksSecret(s.text))) throw new Error("Refused: this looks like a key or secret.")
    if (FOLDER_RULE_PATH.test(s.place)) {
      const wsPath = `god/${home.workspaceFolder(p)}/INSTRUCTIONS.md`
      if (s.place !== "god/INSTRUCTIONS.md" && s.place !== wsPath) {
        throw new Error("That file does not belong to this workspace.")
      }
      return applyFolderRule(m, p, s) as unknown as Message
    }
    const target = findRuleMemoryTarget(p, s)
    if (!target || target.note.text !== s.old) {
      throw new Error("The old words are no longer there.")
    }
    let nextText: string | undefined
    if (s.text !== undefined) {
      nextText = line(s.text, NOTE)
      if (!nextText) throw new Error("The new words are empty or look like a secret.")
    }
    const nowAt = Date.now()
    const before = [...target.memory]
    const after = nextText !== undefined
      ? before.map(n => n.id === target.note.id ? { ...n, text: nextText!, at: nowAt } : n)
      : before.filter(n => n.id !== target.note.id)
    if (target.kind === "project") save("project", { ...target.doc, memory: after })
    else save("leader", { ...target.doc, memory: after })

    const ownerName = target.doc.name
    const changeLine = nextText !== undefined
      ? `${ownerName}: "${short(s.old, 80)}" → "${short(nextText, 80)}"`
      : `${ownerName}: dropped "${short(s.old, 90)}"`
    save("routine", {
      id: newId(),
      project: p.id,
      kind: "tidy",
      state: "done",
      at: nowAt,
      ended: nowAt,
      changes: [changeLine],
      undo: [{ kind: target.kind, doc: { id: target.doc.id, memory: { before, after } } }],
    })
    result = nextText !== undefined
      ? `Changed "${short(s.old)}" to "${short(nextText)}".`
      : `Removed "${short(s.old)}" from ${s.place}.`
  } else if (s.kind === "skill") {
    if (home.status().state === "off") throw new Error("The God's folder is turned off.")
    if (!SKILL_SLUG.test(s.name)) throw new Error("That skill name is not valid.")
    const path = `skills/${s.name}/SKILL.md`
    const md = formatSkillMd(s)
    if (looksSecret(md)) throw new Error("Refused: this looks like a key or secret.")
    const parsed = home.parseSkill(path, md)
    if (!parsed.ok) throw new Error(parsed.error)
    return applyFolderSkill(m, p, s, path, md) as unknown as Message
  } else {
    const want = repoKey(ichorRepo())
    const matches = all("project").filter(x => repoKey(x.url) === want)
    const target = matches.find(x => !isArchived(x))
    if (!target) {
      if (matches.length) throw new Error("Ichor's own workspace is archived.")
      throw new Error("Ichor's own workspace does not exist.")
    }
    const ownerId = all("user").find(u => u.role === "owner")?.id
    wish(target, { id: `wish-${m.id}`, text: s.text, by: ownerId })
    result = `Sent wish to ${target.name} (was not sent before).`
  }

  // Re-read message right before saving to preserve any concurrent fields.
  const cur = get("message", m.id) ?? m
  return save("message", {
    ...cur,
    suggest: { ...s, state: "done", at: Date.now(), result },
  })
}
