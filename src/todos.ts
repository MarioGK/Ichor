/** The God's own to-do list: store, due scan, idempotent wakes, clean-up, God answer application, owner orders, and chat lines. */
import { createHash } from "node:crypto"
import { wish } from "./god.ts"
import { defaultZone } from "./habits.ts"
import { alike } from "./leaders.ts"
import { clean, list, tellChat } from "./quests.ts"
import { hide, looksSecret } from "./secret.ts"
import { all, get, newId, remove, save } from "./store.ts"
import { sayTodoDue, sayTodoLine, sayTodoWhen, sortTodos } from "./todowords.ts"
import type { Message, Project, Quest, Todo, TodoDueWhy, TodoLine, TodoWhen, TurnDone } from "./types.ts"
import { resolveLocal } from "./when.ts"

export const MAX_OPEN = 20
export const MAX_TEXT = 200
export const OLD_MS = 3 * 86_400_000
export const KEEP_ENDED_MS = 7 * 86_400_000
export const JOIN_LINE_MS = 10 * 60_000

/** Clock for to-do due checks and timestamps; replaceable in trials. */
export const todoClock = { now: () => Date.now() }

const ID = /^[\w.-]{1,80}$/
const DT = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})(?::\d{2})?$/

function no(why: string): never { throw new Error(why) }
const oneLine = (s: string) => s.replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim()
const freshAt = (p: Project | undefined) => p?.fresh?.at(-1)?.at ?? 0

/** Short 6-char tag shown to the God in prompts and accepted back in answers. */
export const todoTag = (id: string) => id.slice(-6)

/** Deterministic 24-hex message ID from to-do + occasion, so a wake never doubles across restarts. */
export function todoWakeId(todoId: string, occasion: string): string {
  return createHash("sha256").update(`todo:${todoId}:${occasion}`).digest("hex").slice(0, 24)
}

// --- Deduplication: same normalised text or alike(), while different numbers, names, or opposing instructions stay distinct ---

const normTodo = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim()
const todoNums = (s: string) => [...new Set(s.replace(/(\d),(?=\d{3}\b)/g, "$1").match(/\d+(?:\.\d+)?/g) ?? [])].sort().join(",")

const TOGGLE_EXPLICIT_ON = new Set(["enable", "enabled", "enabling", "activate", "activated", "activating"])
const TOGGLE_OFF = new Set(["off", "disable", "disabled", "disabling", "deactivate", "deactivated", "deactivating"])
const TOGGLE_ON_PREV = new Set([
  "turn", "turned", "turning", "switch", "switched", "switching", "flip", "flipped", "flipping",
  "toggle", "toggled", "toggling", "power", "powered", "powering", "set", "setting",
  "keep", "kept", "keeping", "leave", "left", "leaving", "stay", "stays", "stayed", "remain", "remains",
  "back", "to", "is", "are", "be", "was", "were",
])
const TOGGLE_ON_NEXT = new Set([
  "on", "off", "for", "in", "at", "to", "by", "with", "without", "during", "before", "after", "until", "till",
  "when", "if", "unless", "again", "now", "immediately", "today", "tomorrow", "tonight", "every", "only",
  "once", "first", "next", "soon", "later", "permanently", "temporarily", "automatically",
])
const PHRASAL_VERBS = new Set([
  "log", "logged", "logging", "sign", "signed", "signing", "opt", "opted", "opting",
  "check", "checked", "checking", "clock", "clocked", "clocking", "zoom", "zoomed", "zooming",
])
const OPPOSITE_WORDS: readonly [ReadonlySet<string>, ReadonlySet<string>][] = [
  [new Set(["up", "increase", "increased", "increasing", "raise", "raised", "raising"]), new Set(["down", "decrease", "decreased", "decreasing", "lower", "lowered", "lowering"])],
  [new Set(["start", "started", "starting", "resume", "resumed", "resuming", "unpause", "unpaused", "unpausing"]), new Set(["stop", "stopped", "stopping", "pause", "paused", "pausing", "halt", "halted", "halting"])],
  [new Set(["open", "opened", "opening", "reopen", "reopened", "reopening"]), new Set(["close", "closed", "closing"])],
  [new Set(["allow", "allowed", "allowing", "permit", "permitted", "grant", "granted", "granting"]), new Set(["block", "blocked", "blocking", "deny", "denied", "denying", "forbid", "revoke", "revoked", "revoking"])],
  [new Set(["add", "added", "adding", "include", "included", "including"]), new Set(["remove", "removed", "removing", "delete", "deleted", "deleting", "exclude", "excluded", "excluding"])],
  [new Set(["show", "shown", "showing", "unhide", "unhid"]), new Set(["hide", "hidden", "hiding"])],
  [new Set(["lock", "locked", "locking"]), new Set(["unlock", "unlocked", "unlocking"])],
  [new Set(["mute", "muted", "muting"]), new Set(["unmute", "unmuted", "unmuting"])],
  [new Set(["pin", "pinned", "pinning"]), new Set(["unpin", "unpinned", "unpinning"])],
  [new Set(["install", "installed", "installing"]), new Set(["uninstall", "uninstalled", "uninstalling"])],
  [new Set(["subscribe", "subscribed", "subscribing"]), new Set(["unsubscribe", "unsubscribed", "unsubscribing"])],
  [new Set(["connect", "connected", "connecting"]), new Set(["disconnect", "disconnected", "disconnecting"])],
  [new Set(["mount", "mounted", "mounting"]), new Set(["unmount", "unmounted", "unmounting"])],
  [new Set(["attach", "attached", "attaching"]), new Set(["detach", "detached", "detaching"])],
  [new Set(["archive", "archived", "archiving"]), new Set(["unarchive", "unarchived", "unarchiving", "restore", "restored", "restoring"])],
  [new Set(["online"]), new Set(["offline"])],
  [new Set(["public"]), new Set(["private"])],
  [new Set(["keep", "kept", "keeping"]), new Set(["drop", "dropped", "dropping"])],
  [new Set(["approve", "approved", "approving", "accept", "accepted", "accepting"]), new Set(["reject", "rejected", "rejecting", "decline", "declined", "declining"])],
]
const HYPHEN_PREFIX_PAIRS: readonly [string, string][] = [["on-", "off-"]]
const HYPHEN_SUFFIX_PAIRS: readonly [string, string][] = [["-on", "-off"], ["-in", "-out"], ["-up", "-down"]]
const TOPIC_SKIP = new Set((
  "a an and are as at be been being but by can could did do does for from had has have he her here him his how i if in into is it its just " +
  "may me more most my no not of off on only or our out over same she should so some such than that the their them then there these they this " +
  "those to too under up us very was we were what when where which while who why will with would you your " +
  "turn turned turning switch switched switching flip flipped flipping toggle toggled toggling power powered powering set setting " +
  "keep kept keeping leave left leaving make made making put get got let back all also still always please"
).split(" "))
const POLARITY_WORDS = new Set<string>([
  ...TOGGLE_EXPLICIT_ON,
  ...TOGGLE_OFF,
  ...OPPOSITE_WORDS.flatMap(([pos, neg]) => [...pos, ...neg]),
])

type Polarity = "+" | "-" | "both"
type ParsedClause = { tokens: string[]; topics: Set<string> }

const todoTokens = (s: string): string[] =>
  s.toLowerCase().match(/[\p{L}\p{N}]+(?:[-'’][\p{L}\p{N}]+|:\d+)*/gu) ?? []

function effectiveClauseTokens(tokens: readonly string[]): string[] {
  if (!tokens.includes("from") || !tokens.includes("to")) return [...tokens]
  const out: string[] = []
  for (let i = 0; i < tokens.length; i++) {
    if (i > 0 && tokens[i - 1] === "from") continue
    out.push(tokens[i]!)
  }
  return out
}

function clauseTopics(tokens: readonly string[]): Set<string> {
  const out = new Set<string>()
  for (const w of tokens) {
    if (!w || TOPIC_SKIP.has(w) || POLARITY_WORDS.has(w)) continue
    out.add(w.includes("-") || w.includes(":") ? w : w.slice(0, 6))
  }
  return out
}

function parseTodoClauses(s: string): ParsedClause[] {
  return s.split(/[,;\n|—–]+|[.!?]+(?:\s+|$)|\s+[/-]\s+|(?:\s+&\s*|\s*&\s+)|\b(?:and|but|while|then|whereas)\b/iu)
    .map(todoTokens)
    .filter(c => c.length > 0)
    .map(raw => {
      const tokens = effectiveClauseTokens(raw)
      return { tokens, topics: clauseTopics(tokens) }
    })
}

function isToggleOn(tokens: readonly string[], i: number): boolean {
  if (i === tokens.length - 1) return true
  const prev = tokens[i - 1]
  if (prev && TOGGLE_ON_PREV.has(prev)) return true
  const next = tokens[i + 1]
  if (next && TOGGLE_ON_NEXT.has(next)) return true
  return false
}

function togglePolarity(tokens: readonly string[]): Polarity | undefined {
  let hasExplicitOn = false
  let hasToggleOn = false
  let hasBareOn = false
  let hasOff = false
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i]!
    if (TOGGLE_OFF.has(w)) hasOff = true
    else if (TOGGLE_EXPLICIT_ON.has(w)) { hasExplicitOn = true; hasToggleOn = true }
    else if (w === "on") {
      hasBareOn = true
      if (isToggleOn(tokens, i)) hasToggleOn = true
    }
  }
  if (hasOff && hasToggleOn) return "both"
  if (hasOff) return "-"
  if (hasExplicitOn || hasBareOn) return "+"
  return undefined
}

function phrasalInOutPolarity(tokens: readonly string[]): Polarity | undefined {
  let hasIn = false
  let hasOut = false
  for (let i = 0; i < tokens.length; i++) {
    const w = tokens[i]!
    const next = tokens[i + 1]
    if (PHRASAL_VERBS.has(w) && next === "in") hasIn = true
    else if (PHRASAL_VERBS.has(w) && next === "out") hasOut = true
    else if (w.endsWith("-in") && PHRASAL_VERBS.has(w.slice(0, -3))) hasIn = true
    else if (w.endsWith("-out") && PHRASAL_VERBS.has(w.slice(0, -4))) hasOut = true
  }
  if (hasIn && hasOut) return undefined
  if (hasIn) return "+"
  if (hasOut) return "-"
  return undefined
}

function wordGroupPolarity(
  tokens: readonly string[],
  pos: ReadonlySet<string>,
  neg: ReadonlySet<string>,
): Polarity | undefined {
  let hasPos = false
  let hasNeg = false
  for (const w of tokens) {
    if (pos.has(w)) hasPos = true
    else if (neg.has(w)) hasNeg = true
  }
  if (hasPos && hasNeg) return undefined
  if (hasPos) return "+"
  if (hasNeg) return "-"
  return undefined
}

function topicOverlap(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  let n = 0
  for (const w of a) if (b.has(w)) n++
  return n
}

function opposingGroup(
  clausesA: readonly ParsedClause[],
  clausesB: readonly ParsedClause[],
  getPolarity: (tokens: readonly string[]) => Polarity | undefined,
): boolean {
  const polA = clausesA.map(c => getPolarity(c.tokens))
  const polB = clausesB.map(c => getPolarity(c.tokens))

  const aPos = polA.some(p => p === "+"), aNeg = polA.some(p => p === "-"), aBoth = polA.some(p => p === "both")
  const bPos = polB.some(p => p === "+"), bNeg = polB.some(p => p === "-"), bBoth = polB.some(p => p === "both")
  if (!aBoth && !bBoth) {
    if ((aPos && !aNeg && bNeg && !bPos) || (bPos && !bNeg && aNeg && !aPos)) return true
  }

  const checkDir = (
    src: readonly ParsedClause[],
    srcPol: readonly (Polarity | undefined)[],
    dst: readonly ParsedClause[],
    dstPol: readonly (Polarity | undefined)[],
  ): boolean => {
    for (let i = 0; i < src.length; i++) {
      const p = srcPol[i]
      if (!p || src[i]!.topics.size === 0) continue
      let bestOverlap = 0
      const bestMatches: Polarity[] = []
      for (let j = 0; j < dst.length; j++) {
        const dp = dstPol[j]
        if (!dp) continue
        const ov = topicOverlap(src[i]!.topics, dst[j]!.topics)
        if (ov > bestOverlap) {
          bestOverlap = ov
          bestMatches.length = 0
          bestMatches.push(dp)
        } else if (ov > 0 && ov === bestOverlap) {
          bestMatches.push(dp)
        }
      }
      if (bestOverlap > 0 && !bestMatches.includes(p)) return true
    }
    return false
  }
  if (checkDir(clausesA, polA, clausesB, polB) || checkDir(clausesB, polB, clausesA, polA)) return true

  if (clausesA.length === 1 && clausesB.length === 1 && polA[0] && polB[0] && polA[0] !== polB[0]) return true

  return false
}

function opposingHyphenated(tokensA: readonly string[], tokensB: readonly string[]): boolean {
  const setA = new Set(tokensA)
  const setB = new Set(tokensB)
  const check = (src: ReadonlySet<string>, dst: ReadonlySet<string>): boolean => {
    for (const w of src) {
      if (!w.includes("-") || dst.has(w)) continue
      for (const [p1, p2] of HYPHEN_PREFIX_PAIRS) {
        if (w.startsWith(p1)) {
          const opp = p2 + w.slice(p1.length)
          if (dst.has(opp) && !src.has(opp)) return true
        } else if (w.startsWith(p2)) {
          const opp = p1 + w.slice(p2.length)
          if (dst.has(opp) && !src.has(opp)) return true
        }
      }
      for (const [s1, s2] of HYPHEN_SUFFIX_PAIRS) {
        if (w.endsWith(s1)) {
          const opp = w.slice(0, -s1.length) + s2
          if (dst.has(opp) && !src.has(opp)) return true
        } else if (w.endsWith(s2)) {
          const opp = w.slice(0, -s2.length) + s1
          if (dst.has(opp) && !src.has(opp)) return true
        }
      }
    }
    return false
  }
  return check(setA, setB) || check(setB, setA)
}

function opposingTodo(a: string, b: string): boolean {
  const clausesA = parseTodoClauses(a)
  const clausesB = parseTodoClauses(b)
  if (!clausesA.length || !clausesB.length) return false
  if (opposingHyphenated(clausesA.flatMap(c => c.tokens), clausesB.flatMap(c => c.tokens))) return true
  if (opposingGroup(clausesA, clausesB, togglePolarity)) return true
  if (opposingGroup(clausesA, clausesB, phrasalInOutPolarity)) return true
  for (const [pos, neg] of OPPOSITE_WORDS) {
    if (opposingGroup(clausesA, clausesB, tokens => wordGroupPolarity(tokens, pos, neg))) return true
  }
  return false
}

function properNames(s: string): string[] {
  const out = new Set<string>()
  for (const m of s.matchAll(/@([\p{L}\p{N}_-]+)/gu)) out.add(m[1]!.toLowerCase())
  for (const m of s.matchAll(/["'“”‘’]([^"'“”‘’]{2,40})["'“”‘’]/gu)) {
    const w = normTodo(m[1]!)
    if (w) out.add(w)
  }
  const tokens = [...s.matchAll(/[\p{L}\p{N}_'-]+/gu)]
  for (let i = 1; i < tokens.length; i++) {
    const w = tokens[i]![0]
    if (/^\p{Lu}[\p{L}\p{N}_'-]+$/u.test(w)) {
      const low = w.toLowerCase().replace(/'s$/, "")
      if (low.length >= 2) out.add(low)
    }
  }
  return [...out]
}

/** True when two to-dos describe the same thing; different numbers, names, or opposing instructions are always distinct. */
export function sameTodo(a: string, b: string): boolean {
  const na = normTodo(a), nb = normTodo(b)
  if (!na || !nb) return false
  if (na === nb) return true
  if (todoNums(a) !== todoNums(b)) return false
  const namesA = properNames(a), namesB = properNames(b)
  for (const n of namesA) if (!nb.includes(n)) return false
  for (const n of namesB) if (!na.includes(n)) return false
  if (opposingTodo(a, b)) return false
  return alike(a, b)
}

// --- Order & store helpers ---

function projectTodos(projectId: string): Todo[] {
  return all("todo").filter(t => t.project === projectId)
}

function lowestOpenOrder(projectId: string, excludeId?: string): number {
  let min: number | undefined
  for (const t of projectTodos(projectId)) {
    if (t.state !== "open" || t.id === excludeId) continue
    if (min === undefined || t.order < min) min = t.order
  }
  return min ?? 1
}

function highestOpenOrder(projectId: string): number {
  let max = 0
  for (const t of projectTodos(projectId)) {
    if (t.state === "open" && t.order > max) max = t.order
  }
  return max
}

function sameWhen(a: TodoWhen | undefined, b: TodoWhen | undefined): boolean {
  if (!a && !b) return true
  if (!a || !b) return false
  if ("now" in a && "now" in b) return true
  if ("at" in a && "at" in b) return a.at === b.at
  if ("after" in a && "after" in b) return a.after === b.after
  if ("with" in a && "with" in b) return a.with === b.with
  return false
}

// --- Chat line (joined if last message is a to-do line under 10 min old) ---

export function emitTodoLine(projectId: string, items: readonly TodoLine[], now = todoClock.now()): Message | undefined {
  if (!items.length) return undefined
  const p = get("project", projectId)
  if (!p) return undefined
  const after = freshAt(p)
  const msgs = all("message")
    .filter(m => m.project === projectId && !m.wake && m.at >= after)
    .sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  const last = msgs.at(-1)
  if (last && last.from === "god" && last.todos?.length && now - last.at < JOIN_LINE_MS) {
    const merged = [...last.todos]
    for (const it of items) {
      if (!merged.some(x => x.what === it.what && x.text === it.text)) merged.push(it)
    }
    return save("message", { ...last, todos: merged, text: sayTodoLine(merged) })
  }
  const deduped: TodoLine[] = []
  for (const it of items) {
    if (!deduped.some(x => x.what === it.what && x.text === it.text)) deduped.push(it)
  }
  return save("message", {
    id: newId(),
    project: projectId,
    from: "god",
    text: sayTodoLine(deduped),
    todos: deduped,
    at: Math.max(now, after),
  })
}

// --- Wake notes ---

function buildWakeText(t: Todo, why: TodoDueWhy, quest?: Quest): string {
  const reason = why === "now" ? "due now"
    : why === "time" ? "time reached"
    : why === "live" ? (quest ? `quest ${quest.n} ("${quest.title}") is live` : "quest is live")
    : why === "stopped" ? (quest ? `quest ${quest.n} ("${quest.title}") was stopped` : "the quest it depended on was stopped or is gone")
    : "open for 3 days without a date — do it, keep it, or drop it"
  const orig = t.from ? get("message", t.from) : undefined
  const fromSnippet = orig?.text ? oneLine(orig.text).slice(0, 200) : ""
  const lines = [
    `To-do [${todoTag(t.id)}]: ${t.text}`,
    `Why now: ${reason}.`,
  ]
  if (fromSnippet) lines.push(`From message: "${fromSnippet}"`)
  return lines.join("\n")
}

/** Closes any open wake message belonging to this to-do (except `keepNoteId`). Call AFTER saving the to-do update so a crash never mis-settles it. */
export function closeTodoWakeNotes(
  todoId: string,
  why: string,
  kind: "answer" | "dropped" = "answer",
  extraNoteId?: string,
  keepNoteId?: string,
) {
  const t = get("todo", todoId)
  const noteIds = new Set<string>()
  if (extraNoteId) noteIds.add(extraNoteId)
  if (t?.due?.note) noteIds.add(t.due.note)
  for (const m of all("message")) {
    if (m.todo?.id === todoId && m.note === "open") noteIds.add(m.id)
  }
  for (const id of noteIds) {
    if (id === keepNoteId) continue
    const m = get("message", id)
    if (!m || m.note !== "open") continue
    save("message", { ...m, note: "done", state: undefined, became: { kind, why } })
  }
}

/**
 * Settles an open to-do after its wake note closed without an explicit `todo` entry in the God's answer.
 * Used both at the end of `applyStep` and during scan crash-recovery.
 */
export function settleClosedTodoWake(
  p: Project,
  t: Todo,
  wakeMsg: Message,
  opts: { now: number; asks?: boolean; explicit?: boolean; fromScan?: boolean; turnStarted?: number },
): TodoLine | undefined {
  const cur = get("todo", t.id)
  if (!cur || cur.state !== "open") return undefined
  if (opts.explicit) return undefined
  if (cur.due?.note !== wakeMsg.id) return undefined
  if (opts.turnStarted !== undefined && cur.touched !== undefined && cur.touched > opts.turnStarted) return undefined

  const became = wakeMsg.became
  const why = wakeMsg.todo?.why ?? cur.due.why

  if (became?.kind === "quest") {
    const qid = became.quest ?? wakeMsg.quest
    if (qid && get("quest", qid)) {
      save("todo", { ...cur, when: { with: qid }, due: undefined, changed: opts.now })
      return { what: "changed", text: cur.text }
    }
    save("todo", { ...cur, when: undefined, due: undefined, changed: opts.now })
    return undefined
  }

  if (became?.kind === "steer") {
    const qid = became.quest ?? wakeMsg.quest
    const q = qid ? get("quest", qid) : undefined
    save("todo", {
      ...cur,
      state: "done",
      due: undefined,
      ended: opts.now,
      changed: opts.now,
      closed: q ? `Steered quest ${q.n}` : "Handled in chat",
    })
    return { what: "done", text: cur.text }
  }

  if (became?.kind === "dropped") {
    save("todo", {
      ...cur,
      state: "dropped",
      due: undefined,
      ended: opts.now,
      changed: opts.now,
      closed: became.why?.trim() || "Dropped by the God",
    })
    return { what: "dropped", text: cur.text }
  }

  if (became?.kind === "answer") {
    let asks = opts.asks
    let doubtful = false
    if (asks === undefined && opts.fromScan) {
      const reply = all("message").find(r => r.project === p.id && r.from === "god" && r.id.startsWith(`reply-${wakeMsg.id}-`))
      if (!reply) doubtful = true
      else asks = reply.asks === true
    }
    if (asks === true || why === "old" || doubtful) {
      save("todo", { ...cur, when: undefined, due: undefined, changed: opts.now })
      return undefined
    }
    save("todo", {
      ...cur,
      state: "done",
      due: undefined,
      ended: opts.now,
      changed: opts.now,
      closed: "Done by the God",
    })
    return { what: "done", text: cur.text }
  }

  // If in doubt, keep it open without date.
  save("todo", { ...cur, when: undefined, due: undefined, changed: opts.now })
  return undefined
}

// --- Scan (runs from quests.tick(), decides strictly from stored documents) ---

function makeDueAndWake(
  p: Project,
  t: Todo,
  why: TodoDueWhy,
  occasion: string,
  now: number,
  quest?: Quest,
  questId?: string,
): { wake: Message; created: boolean } {
  const msgId = todoWakeId(t.id, occasion)
  const existed = !!get("message", msgId)
  const wakeText = buildWakeText(t, why, quest)
  const msg = wish(p, { id: msgId, text: wakeText, todo: { id: t.id, why }, at: now })
  const order = t.due ? t.order : lowestOpenOrder(p.id, t.id) - 1
  const next: Todo = {
    ...t,
    order,
    due: {
      at: t.due?.at ?? now,
      why,
      ...(questId && { quest: questId }),
      note: msg.id,
    },
    ...(why === "old" && t.asked === undefined && { asked: now }),
  }
  save("todo", next)
  return { wake: msg, created: !existed }
}

/**
 * Scans all non-archived workspaces strictly from stored documents:
 * closes `with` on delivered, makes due & wakes (`after` live, `stopped`, `at`, `now`, 3-day `old`),
 * finishes crash-interrupted wake closes, and removes ended to-dos after 7 days.
 */
export function todosDue(now = todoClock.now()): Message[] {
  const wakes: Message[] = []
  for (const p of all("project")) {
    if (p.archived) continue
    const lines: TodoLine[] = []
    const listTodos = projectTodos(p.id)

    for (const raw of listTodos) {
      const t = get("todo", raw.id)
      if (!t) continue

      // 1. Ended to-dos: keep for 7 days under "Done", then remove.
      if (t.state !== "open") {
        closeTodoWakeNotes(t.id, "To-do is closed", "dropped", t.due?.note)
        if (now - (t.ended ?? t.changed) >= KEEP_ENDED_MS) remove("todo", t.id)
        continue
      }

      // 2. If `with` quest is delivered, close immediately (also closes any open wake note).
      if (t.when && "with" in t.when) {
        const q = get("quest", t.when.with)
        if (q && q.state === "delivered") {
          const oldNote = t.due?.note
          save("todo", {
            ...t,
            state: "done",
            due: undefined,
            ended: now,
            changed: now,
            closed: `Quest ${q.n} is live`,
          })
          closeTodoWakeNotes(t.id, `Quest ${q.n} is live`, "dropped", oldNote)
          lines.push({ what: "done", text: t.text })
          continue
        }
      }

      // 3. Already due: check wake note state & crash recovery.
      if (t.due) {
        if (t.due.note) {
          const m = get("message", t.due.note)
          if (m && m.note === "done") {
            const line = settleClosedTodoWake(p, t, m, { now, fromScan: true })
            if (line) lines.push(line)
            continue
          }
          if (m && m.note === "open") continue
        }
        // Wake note missing (crash between marking due and wish): recreate deterministically.
        const q = t.due.quest ? get("quest", t.due.quest) : undefined
        const occasion = t.due.why === "now" ? `now:${t.changed}`
          : t.due.why === "time" && t.when && "at" in t.when ? `time:${t.when.at}`
          : t.due.why === "live" && t.due.quest ? `live:${t.due.quest}`
          : t.due.why === "stopped" && t.due.quest ? `stopped:${t.due.quest}:${q?.ended ?? 0}`
          : `old:${t.id}`
        const { wake, created } = makeDueAndWake(p, t, t.due.why, occasion, now, q, t.due.quest)
        if (created) wakes.push(wake)
        continue
      }

      // 4. Open and not yet due: check triggers from `when` or 3-day undated age, then close any orphaned wake note.
      let wokeId: string | undefined
      if (t.when && "with" in t.when) {
        const q = get("quest", t.when.with)
        if (!q || q.state === "stopped") {
          const { wake, created } = makeDueAndWake(p, t, "stopped", `stopped:${t.when.with}:${q?.ended ?? 0}`, now, q, t.when.with)
          wokeId = wake.id
          if (created) wakes.push(wake)
          lines.push({ what: "due", text: t.text })
        }
      } else if (t.when && "after" in t.when) {
        const q = get("quest", t.when.after)
        if (q && q.state === "delivered") {
          const { wake, created } = makeDueAndWake(p, t, "live", `live:${q.id}`, now, q, q.id)
          wokeId = wake.id
          if (created) wakes.push(wake)
          lines.push({ what: "due", text: t.text })
        } else if (!q || q.state === "stopped") {
          const { wake, created } = makeDueAndWake(p, t, "stopped", `stopped:${t.when.after}:${q?.ended ?? 0}`, now, q, t.when.after)
          wokeId = wake.id
          if (created) wakes.push(wake)
          lines.push({ what: "due", text: t.text })
        }
      } else if (t.when && "at" in t.when) {
        if (t.when.at <= now) {
          const { wake, created } = makeDueAndWake(p, t, "time", `time:${t.when.at}`, now)
          wokeId = wake.id
          if (created) wakes.push(wake)
          lines.push({ what: "due", text: t.text })
        }
      } else if (t.when && "now" in t.when) {
        const { wake, created } = makeDueAndWake(p, t, "now", `now:${t.changed}`, now)
        wokeId = wake.id
        if (created) wakes.push(wake)
        lines.push({ what: "due", text: t.text })
      } else if (!t.when && t.asked === undefined && now - t.changed >= OLD_MS) {
        // No date (`when` undefined): ask once after 3 days unchanged.
        const { wake, created } = makeDueAndWake(p, t, "old", `old:${t.id}`, now)
        wokeId = wake.id
        if (created) wakes.push(wake)
        lines.push({ what: "due", text: t.text })
      }
      closeTodoWakeNotes(t.id, "To-do is no longer due", "answer", undefined, wokeId)
    }

    if (lines.length) emitTodoLine(p.id, lines, now)
  }
  return wakes
}

// --- Prompt formatting & owner news ---

export function formatTodoPromptLine(t: Todo, tz: string): string {
  const quest = (id: string) => get("quest", id)
  const when = sayTodoWhen(t.when, { tz, quest })
  const due = t.due ? sayTodoDue(t.due, { quest }) : ""
  const extra = [when, due ? `due: ${due}` : ""].filter(Boolean).join("; ")
  return `[${todoTag(t.id)}] ${t.text}${extra ? `, ${extra}` : ""}`
}

export function buildTodoState(p: Project, tz: string): {
  map: Record<string, string>
  lines: string[]
  news: string[]
  heardNews: Record<string, string>
  heardMissed: string[]
} {
  const todos = projectTodos(p.id)
  const open = sortTodos(todos.filter(t => t.state === "open"))
  const map: Record<string, string> = {}
  const lines: string[] = []
  for (const t of open) {
    const line = formatTodoPromptLine(t, tz)
    map[t.id] = line
    lines.push(line)
  }
  const news: string[] = []
  const heardNews: Record<string, string> = {}
  for (const t of todos.sort((a, b) => (a.touched ?? a.changed) - (b.touched ?? b.changed) || a.id.localeCompare(b.id))) {
    if (!t.news) continue
    news.push(t.news)
    heardNews[t.id] = t.news
  }
  const heardMissed: string[] = []
  for (const missed of p.todoMissed ?? []) {
    news.push(`Not noted (20 open limit reached): ${missed}`)
    heardMissed.push(missed)
  }
  return { map, lines, news, heardNews, heardMissed }
}

/** Clears owner news and missed-todo notices that were included in a turn that gave a usable answer. */
export function clearHeardTodoNews(projectId: string, heardNews?: Record<string, string>, heardMissed?: string[]) {
  if (heardNews) {
    for (const [id, sent] of Object.entries(heardNews)) {
      const cur = get("todo", id)
      if (cur && cur.news === sent) save("todo", { ...cur, news: undefined })
    }
  }
  if (heardMissed?.length) {
    const curProj = get("project", projectId)
    if (curProj?.todoMissed?.length) {
      const drop = new Set(heardMissed)
      const left = curProj.todoMissed.filter(x => !drop.has(x))
      if (left.length !== curProj.todoMissed.length) {
        save("project", { ...curProj, todoMissed: left.length ? left : undefined })
      }
    }
  }
}

// --- Parsing `when` in God's answer ---

function resolveQuestRef(ref: string, p: Project, newQuests: readonly Quest[]): Quest | undefined {
  const trimmed = ref.trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim()
  if (!trimmed) return undefined
  const numMatch = /^(?:quest\s+)?#?(\d+)$/i.exec(trimmed)
  if (numMatch) {
    const n = Number(numMatch[1])
    return all("quest").find(q => q.project === p.id && q.n === n)
  }
  const low = trimmed.toLowerCase()
  const fromNew = newQuests.find(q => q.project === p.id && q.title.trim().toLowerCase() === low)
  if (fromNew) return fromNew
  return all("quest")
    .filter(q => q.project === p.id && q.title.trim().toLowerCase() === low)
    .sort((a, b) => b.n - a.n)[0]
}

export function parseGodWhen(
  raw: unknown,
  p: Project,
  opts: { tz: string; now: number; newQuests?: readonly Quest[] },
): { specified: boolean; when?: TodoWhen } {
  if (raw === undefined) return { specified: false }
  if (raw === null) return { specified: true, when: undefined }
  if (typeof raw !== "string") return { specified: false }
  const s = raw.trim()
  if (!s) return { specified: true, when: undefined }

  if (/^now$/i.test(s)) return { specified: true, when: { now: true } }

  const dt = DT.exec(s)
  if (dt) {
    const y = Number(dt[1]), mo = Number(dt[2]), d = Number(dt[3]), h = Number(dt[4]), mi = Number(dt[5])
    if (mo >= 1 && mo <= 12 && d >= 1 && d <= 31 && h >= 0 && h <= 23 && mi >= 0 && mi <= 59) {
      const check = new Date(Date.UTC(y, mo - 1, d))
      if (check.getUTCFullYear() === y && check.getUTCMonth() + 1 === mo && check.getUTCDate() === d) {
        const ts = resolveLocal(y, mo, d, h, mi, opts.tz)
        return { specified: true, when: ts <= opts.now ? { now: true } : { at: ts } }
      }
    }
    return { specified: true, when: undefined }
  }

  const afterM = /^after\s+(.+)$/i.exec(s)
  if (afterM) {
    const q = resolveQuestRef(afterM[1]!, p, opts.newQuests ?? [])
    if (!q) return { specified: true, when: undefined }
    if (q.state === "delivered") return { specified: true, when: { now: true } }
    return { specified: true, when: { after: q.id } }
  }

  const withM = /^with\s+(.+)$/i.exec(s)
  if (withM) {
    const q = resolveQuestRef(withM[1]!, p, opts.newQuests ?? [])
    if (!q) return { specified: true, when: undefined }
    return { specified: true, when: { with: q.id } }
  }

  // Unreadable when: keep without date.
  return { specified: true, when: undefined }
}

function cleanGodTodoText(raw: unknown): string | undefined {
  if (typeof raw !== "string" || looksSecret(raw)) return undefined
  const s = oneLine(clean(raw, MAX_TEXT))
  return s || undefined
}

function findTodoById(projectId: string, rawId: unknown): Todo | undefined {
  if (typeof rawId !== "string") return undefined
  const trimmed = rawId.trim().replace(/^\[|\]$/g, "").trim()
  if (!trimmed) return undefined
  const direct = get("todo", trimmed)
  if (direct && direct.project === projectId) return direct
  const todos = projectTodos(projectId)
  const low = trimmed.toLowerCase()
  const byExactTag = todos.find(t => t.state === "open" && todoTag(t.id).toLowerCase() === low)
    ?? todos.find(t => todoTag(t.id).toLowerCase() === low)
  if (byExactTag) return byExactTag
  const hex = trimmed.replace(/[^0-9a-f]/gi, "").slice(-6).toLowerCase()
  if (hex.length < 4) return undefined
  return todos.find(t => t.state === "open" && todoTag(t.id).toLowerCase() === hex)
    ?? todos.find(t => todoTag(t.id).toLowerCase() === hex)
}

function recordTodoMissed(projectId: string, text: string, firstNoteId: string, idx: number) {
  tellChat(`todo-limit-${firstNoteId}-${idx}`, projectId, `To-do list is full (${MAX_OPEN} open); not noted: ${text}`, { todoOnly: true })
  const cur = get("project", projectId)
  if (!cur) return
  const prev = cur.todoMissed ?? []
  if (prev.some(x => sameTodo(x, text))) return
  save("project", { ...cur, todoMissed: [...prev, text].slice(-10) })
}

/** Applies the God's `"todo":[...]` array after quests and steers. Never called in rooms or for guests. */
export function applyGodTodos(
  p: Project,
  rawTodo: unknown,
  opts: {
    notes: readonly Message[]
    firstNote: Message
    turnStarted: number
    inWakeTurn: boolean
    wakeTodoId?: string
    newQuests: readonly Quest[]
    doneTodos: NonNullable<TurnDone["todos"]>
    now?: number
    tz?: string
    noteOf: (x: unknown) => Message | undefined
  },
): {
  lines: TodoLine[]
  explicitIds: Set<string>
  doneTodos: NonNullable<TurnDone["todos"]>
  applied: number
} {
  const entries = list(rawTodo, 25)
  const now = opts.now ?? todoClock.now()
  const ownerId = opts.notes.find(m => m.by && !get("project", m.by))?.by ?? all("user").find(u => u.role === "owner")?.id
  const tz = opts.tz ?? defaultZone(ownerId)
  const lines: TodoLine[] = []
  const explicitIds = new Set<string>()
  const doneTodos = [...opts.doneTodos]
  let applied = 0

  if (!entries.length) return { lines, explicitIds, doneTodos, applied }

  // Process entries that reference an existing id (done/drop/keep/edit) before adds so freeing a slot at 20 works.
  const indexed = entries.map((x, idx) => ({ x, idx }))
  const withId = indexed.filter(({ x }) => typeof x?.id === "string" && x.id.trim().length > 0)
  const withoutId = indexed.filter(({ x }) => !(typeof x?.id === "string" && x.id.trim().length > 0))
  const ordered = [...withId, ...withoutId]

  const wakeParent = opts.wakeTodoId ? get("todo", opts.wakeTodoId) : undefined

  for (const { x, idx } of ordered) {
    if (!x || typeof x !== "object" || Array.isArray(x)) continue
    const rawId = typeof x.id === "string" ? x.id.trim() : ""
    const action = typeof x.do === "string" ? x.do.trim().toLowerCase() : ""
    const parsedText = x.text !== undefined ? cleanGodTodoText(x.text) : undefined
    const parsedWhen = parseGodWhen(x.when, p, { tz, now, newQuests: opts.newQuests })
    const rawWhy = typeof x.why === "string" && !looksSecret(x.why) ? oneLine(clean(x.why, 160)) : undefined

    // Case 1: Entry names an existing id.
    if (rawId) {
      const existing = findTodoById(p.id, rawId)
      if (!existing) continue
      explicitIds.add(existing.id)
      // Skip a God's change when the owner touched that to-do after the turn began.
      if (existing.touched !== undefined && existing.touched > opts.turnStarted) continue
      if (existing.state !== "open") {
        // Already closed (e.g. in an earlier step of this turn).
        if (doneTodos.some(d => d.id === existing.id)) applied++
        continue
      }

      if (action === "done" || action === "drop") {
        const nextState = action === "done" ? "done" as const : "dropped" as const
        const what = action === "done" ? "done" as const : "dropped" as const
        const oldNote = existing.due?.note
        save("todo", {
          ...existing,
          state: nextState,
          due: undefined,
          ended: now,
          changed: now,
          closed: rawWhy || (action === "done" ? "Done by the God" : "Dropped by the God"),
        })
        if (!opts.inWakeTurn || opts.wakeTodoId !== existing.id) {
          closeTodoWakeNotes(existing.id, action === "done" ? "Done by the God" : "Dropped by the God", "dropped", oldNote)
        }
        lines.push({ what, text: existing.text })
        if (!doneTodos.some(d => d.id === existing.id && d.what === what)) doneTodos.push({ id: existing.id, what, text: existing.text })
        applied++
        continue
      }

      // `keep` or edit (text and/or when).
      const nextText = parsedText ?? existing.text
      let nextWhen = parsedWhen.specified ? parsedWhen.when : existing.when
      // If `keep` without a new `when` on a due item, clear the fired `when` so it does not re-trigger immediately.
      if (action === "keep" && !parsedWhen.specified && existing.due) {
        nextWhen = undefined
      }
      // Circle guard: setting `now` during a wake turn must not re-wake immediately.
      if (opts.inWakeTurn && nextWhen && "now" in nextWhen) {
        nextWhen = undefined
      }
      const contentChanged = nextText !== existing.text || !sameWhen(nextWhen, existing.when)
      const clearDue = !!existing.due && (action === "keep" || parsedWhen.specified)
      if (contentChanged || clearDue) {
        const oldNote = existing.due?.note
        save("todo", {
          ...existing,
          text: nextText,
          when: nextWhen,
          ...(clearDue ? { due: undefined } : {}),
          changed: now,
        })
        if (clearDue && (!opts.inWakeTurn || opts.wakeTodoId !== existing.id)) {
          closeTodoWakeNotes(existing.id, "To-do updated by the God", "answer", oldNote)
        }
        if (contentChanged) {
          lines.push({ what: "changed", text: nextText })
          if (!doneTodos.some(d => d.id === existing.id && d.what === "changed" && d.text === nextText)) {
            doneTodos.push({ id: existing.id, what: "changed", text: nextText })
          }
        }
      }
      applied++
      continue
    }

    // Case 2: No id -> add (or close by text if do is done/drop).
    if (!parsedText) continue
    const fromNote = opts.noteOf(x.note)
    const fromId = fromNote
      ? (fromNote.todo ? (get("todo", fromNote.todo.id)?.from ?? fromNote.id) : fromNote.id)
      : (opts.inWakeTurn ? (wakeParent?.from ?? opts.firstNote.id) : opts.firstNote.id)

    const todosNow = projectTodos(p.id)
    const openMatch = todosNow.find(t => t.state === "open" && sameTodo(t.text, parsedText))

    if (action === "done" || action === "drop") {
      if (!openMatch) continue
      explicitIds.add(openMatch.id)
      if (openMatch.touched !== undefined && openMatch.touched > opts.turnStarted) continue
      const nextState = action === "done" ? "done" as const : "dropped" as const
      const what = action === "done" ? "done" as const : "dropped" as const
      const oldNote = openMatch.due?.note
      save("todo", {
        ...openMatch,
        state: nextState,
        due: undefined,
        ended: now,
        changed: now,
        closed: rawWhy || (action === "done" ? "Done by the God" : "Dropped by the God"),
      })
      if (!opts.inWakeTurn || opts.wakeTodoId !== openMatch.id) {
        closeTodoWakeNotes(openMatch.id, action === "done" ? "Done by the God" : "Dropped by the God", "dropped", oldNote)
      }
      lines.push({ what, text: openMatch.text })
      if (!doneTodos.some(d => d.id === openMatch.id && d.what === what)) doneTodos.push({ id: openMatch.id, what, text: openMatch.text })
      applied++
      continue
    }

    // Multi-step turn dedup: already added this same to-do in an earlier step of this turn.
    if (doneTodos.some(d => d.what === "added" && sameTodo(d.text, parsedText))) {
      applied++
      continue
    }

    // Never re-add one that already ended from the same message.
    if (fromId && todosNow.some(t => t.state !== "open" && t.from === fromId && sameTodo(t.text, parsedText))) {
      applied++
      continue
    }

    // Circle guard: a "now" to-do added in a wake turn does not wake again.
    let when = parsedWhen.specified ? parsedWhen.when : undefined
    if (opts.inWakeTurn && when && "now" in when) {
      when = undefined
    }

    // Deduplicate against open to-dos: update the existing open one instead of creating a duplicate.
    if (openMatch) {
      explicitIds.add(openMatch.id)
      if (openMatch.touched !== undefined && openMatch.touched > opts.turnStarted) continue
      const nextWhen = parsedWhen.specified ? when : openMatch.when
      const nextText = parsedText
      const changed = nextText !== openMatch.text || !sameWhen(nextWhen, openMatch.when)
      if (changed) {
        const clearDue = parsedWhen.specified && !!openMatch.due
        const oldNote = openMatch.due?.note
        save("todo", {
          ...openMatch,
          text: nextText,
          when: nextWhen,
          ...(clearDue ? { due: undefined } : {}),
          changed: now,
        })
        if (clearDue && (!opts.inWakeTurn || opts.wakeTodoId !== openMatch.id)) {
          closeTodoWakeNotes(openMatch.id, "To-do updated by the God", "answer", oldNote)
        }
        lines.push({ what: "changed", text: nextText })
        if (!doneTodos.some(d => d.id === openMatch.id && d.what === "changed" && d.text === nextText)) {
          doneTodos.push({ id: openMatch.id, what: "changed", text: nextText })
        }
      }
      applied++
      continue
    }

    // Enforce max 20 open to-dos.
    const openCount = todosNow.filter(t => t.state === "open").length
    if (openCount >= MAX_OPEN) {
      recordTodoMissed(p.id, parsedText, opts.firstNote.id, idx + 1)
      continue
    }

    const created = save("todo", {
      id: newId(),
      project: p.id,
      text: parsedText,
      by: "god",
      ...(fromId && { from: fromId }),
      state: "open",
      ...(when && { when }),
      order: highestOpenOrder(p.id) + 1,
      at: now,
      changed: now,
    })
    lines.push({ what: "added", text: created.text })
    doneTodos.push({ id: created.id, what: "added", text: created.text })
    applied++
  }

  return { lines, explicitIds, doneTodos, applied }
}

// --- Owner order (`"todo"` in main.ts, never in GUESTS) ---

function cleanOwnerTodoText(v: unknown): string {
  if (typeof v !== "string") return no("Write what to do.")
  const raw = oneLine(v)
  if (!raw || raw.length > MAX_TEXT) return no(`A to-do must be 1 to ${MAX_TEXT} characters.`)
  const safe = oneLine(hide(raw)).slice(0, MAX_TEXT).trim()
  if (!safe) return no("Write what to do.")
  return safe
}

function parseOwnerWhen(v: unknown, projectId: string, now: number): TodoWhen {
  if (!v || typeof v !== "object" || Array.isArray(v)) return no("Choose a time in the future or an open quest.")
  const x = v as Record<string, unknown>
  const hasAt = x.at !== undefined
  const hasAfter = x.after !== undefined
  const extraKeys = Object.keys(x).filter(k => k !== "at" && k !== "after")
  if (extraKeys.length || hasAt === hasAfter) return no("Choose a time in the future or an open quest.")
  if (hasAt) {
    if (typeof x.at !== "number" || !Number.isFinite(x.at) || x.at <= now) {
      return no("Choose a time in the future.")
    }
    return { at: Math.floor(x.at) }
  }
  if (typeof x.after !== "string" || !ID.test(x.after)) return no("Choose an open quest of this workspace.")
  const q = get("quest", x.after)
  if (!q || q.project !== projectId || q.state === "delivered" || q.state === "stopped") {
    return no("Choose an open quest of this workspace.")
  }
  return { after: q.id }
}

function whenAlreadyFired(when: TodoWhen | undefined, now: number): boolean {
  if (!when) return false
  if ("now" in when) return true
  if ("at" in when) return when.at <= now
  if ("after" in when) {
    const q = get("quest", when.after)
    return !q || q.state === "delivered" || q.state === "stopped"
  }
  const q = get("quest", when.with)
  return !q || q.state === "delivered" || q.state === "stopped"
}

/** Creates or changes a to-do from the owner's `"todo"` order. Sets `news` and `touched` and never starts a turn. */
export function setOwnerTodo(x: Record<string, unknown>, now = todoClock.now()): Todo {
  const tz = defaultZone()
  const questLookup = (id: string) => get("quest", id)

  if (x.id !== undefined) {
    if (typeof x.id !== "string" || !ID.test(x.id)) return no("There is no such to-do.")
    const old = get("todo", x.id) ?? no("There is no such to-do.")
    if (!get("project", old.project)) return no("There is no such workspace.")

    const nextText = x.text !== undefined ? cleanOwnerTodoText(x.text) : old.text
    let nextWhen = old.when
    const whenChanged = x.when !== undefined
    if (x.when === null) nextWhen = undefined
    else if (x.when !== undefined) nextWhen = parseOwnerWhen(x.when, old.project, now)

    let nextState = old.state
    if (x.state !== undefined) {
      if (x.state !== "done" && x.state !== "dropped" && x.state !== "open") return no("That is none of the choices.")
      nextState = x.state
    }
    const reopening = old.state !== "open" && nextState === "open"
    const renaming = nextText !== old.text
    if (nextState === "open" && (renaming || reopening)) {
      const conflict = projectTodos(old.project).find(
        t => t.id !== old.id && t.state === "open" && sameTodo(t.text, nextText),
      )
      if (conflict) return no(`An open to-do already covers this: "${conflict.text}".`)
    }
    if (reopening) {
      const openCount = projectTodos(old.project).filter(t => t.state === "open").length
      if (openCount >= MAX_OPEN) return no(`This workspace already has ${MAX_OPEN} open to-dos. Finish or drop one first.`)
    }

    let nextOrder = old.order
    let movedTop = false
    if (x.top !== undefined) {
      if (typeof x.top !== "boolean") return no("That is a yes or a no.")
      if (x.top) {
        nextOrder = lowestOpenOrder(old.project, old.id) - 1
        movedTop = true
      }
    }

    let due = old.due
    let ended = old.ended
    let closed = old.closed
    let closeWake: { why: string; kind: "answer" | "dropped"; note?: string } | undefined
    if (nextState === "done" || nextState === "dropped") {
      closeWake = {
        why: nextState === "done" ? "Owner marked to-do done" : "Owner dropped to-do",
        kind: "dropped",
        note: old.due?.note,
      }
      due = undefined
      ended = now
      closed = nextState === "done" ? "Done by the owner" : "Dropped by the owner"
    } else if (old.state !== "open") {
      due = undefined
      ended = undefined
      closed = undefined
      if (!whenChanged && whenAlreadyFired(nextWhen, now)) nextWhen = undefined
    } else if (whenChanged && !sameWhen(nextWhen, old.when)) {
      closeWake = { why: "Owner changed to-do schedule", kind: "answer", note: old.due?.note }
      due = undefined
    }

    const parts: string[] = []
    if (nextState !== old.state) {
      parts.push(nextState === "done" ? `Owner marked done: "${nextText}"`
        : nextState === "dropped" ? `Owner dropped: "${nextText}"`
        : `Owner reopened: "${nextText}"`)
    } else {
      if (nextText !== old.text) parts.push(`Owner renamed "${old.text}" to "${nextText}"`)
      if (whenChanged && !sameWhen(nextWhen, old.when)) {
        const w = sayTodoWhen(nextWhen, { tz, quest: questLookup })
        parts.push(w ? `Owner set when on "${nextText}" to ${w}` : `Owner cleared date on "${nextText}"`)
      }
      if (movedTop) parts.push(`Owner moved to top: "${nextText}"`)
    }
    const news = (parts.length ? parts.join("; ") : old.news ?? `Owner updated: "${nextText}"`).slice(0, 240)

    const saved = save("todo", {
      ...old,
      text: nextText,
      when: nextWhen,
      state: nextState,
      order: nextOrder,
      due,
      ended,
      closed,
      changed: now,
      touched: now,
      news,
    })
    if (closeWake) closeTodoWakeNotes(old.id, closeWake.why, closeWake.kind, closeWake.note)

    const lineWhat: TodoLine["what"] = nextState !== old.state
      ? (nextState === "done" ? "done" : nextState === "dropped" ? "dropped" : "changed")
      : "changed"
    emitTodoLine(old.project, [{ what: lineWhat, text: saved.text }], now)
    return saved
  }

  // Add branch.
  if (typeof x.project !== "string" || !ID.test(x.project)) return no("There is no such workspace.")
  const p = get("project", x.project) ?? no("There is no such workspace.")
  const text = cleanOwnerTodoText(x.text)
  const when = x.when === undefined || x.when === null ? undefined : parseOwnerWhen(x.when, p.id, now)

  const todosNow = projectTodos(p.id)
  const existing = todosNow.find(t => t.state === "open" && sameTodo(t.text, text))
  if (existing) {
    const nextWhen = x.when !== undefined ? when : existing.when
    const resched = x.when !== undefined && !sameWhen(nextWhen, existing.when)
    const oldNote = existing.due?.note
    const w = sayTodoWhen(nextWhen, { tz, quest: questLookup })
    const saved = save("todo", {
      ...existing,
      text,
      when: nextWhen,
      ...(resched ? { due: undefined } : {}),
      changed: now,
      touched: now,
      news: `Owner updated: "${text}"${w ? ` (${w})` : ""}`.slice(0, 240),
    })
    if (resched) closeTodoWakeNotes(existing.id, "Owner changed to-do schedule", "answer", oldNote)
    emitTodoLine(p.id, [{ what: "changed", text: saved.text }], now)
    return saved
  }

  const openCount = todosNow.filter(t => t.state === "open").length
  if (openCount >= MAX_OPEN) return no(`This workspace already has ${MAX_OPEN} open to-dos. Finish or drop one first.`)

  const w = sayTodoWhen(when, { tz, quest: questLookup })
  const saved = save("todo", {
    id: newId(),
    project: p.id,
    text,
    by: "you",
    state: "open",
    ...(when && { when }),
    order: highestOpenOrder(p.id) + 1,
    at: now,
    changed: now,
    touched: now,
    news: `Owner added: "${text}"${w ? ` (${w})` : ""}`.slice(0, 240),
  })
  emitTodoLine(p.id, [{ what: "added", text: saved.text }], now)
  return saved
}
