/** The God's own to-do list: store, due scan, idempotent wakes, clean-up, God answer application, owner orders, and chat lines. */
import { questName } from "./member-privacy.ts"
import { createHash } from "node:crypto"
import { isOwnerNote } from "./decide.ts"
import { wish } from "./god.ts"
import { close, isGodTidy } from "./god/shared.ts"
import { defaultZone } from "./habits.ts"
import { confirmed, delivered, dependency, localMessage, localQuest, ownerNotes, reminded, requestedEdit, trigger } from "./todo-progress.ts"
import { clean, tellChat } from "./quests.ts"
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

// A different wording needs its own entry unless the God supplied an id.
// Keep symbols and combining marks, including emoji, distinct.
const normTodo = (s: string) => s.normalize("NFC").toLowerCase().replace(/[\p{P}\s]+/gu, " ").trim()

export function sameTodo(a: string, b: string): boolean {
  return normTodo(a) === normTodo(b)
}

// --- Order & store helpers ---

function projectTodos(projectId: string): Todo[] {
  return all("todo").filter(t => t.project === projectId)
}

function openMatchFor(todos: Todo[], text: string, excludeId?: string): Todo | undefined {
  return todos.find(t => t.state === "open" && t.id !== excludeId && sameTodo(t.text, text))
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

// Stage a concrete owner wish before duplicate review or posting. Until a
// quest actually exists this is recoverable work, even on an interrupted turn.
// No chat lines for the ordinary immediate handoff.
export function stageQuestWish(p: Project, source: Message, title?: string, now = source.at) {
  const incoming = title === undefined
  const text = incoming ? oneLine(source.text).slice(0, MAX_TEXT) : cleanGodTodoText(title)
  const note = get("message", source.id)
  if (!text || !note || note.project !== p.id || note.note !== "open" || note.other || !isOwnerNote(note)) return
  const todos = projectTodos(p.id)
  if (todos.some(t => (t.state === "open" && sameTodo(t.text, text)) ||
      (t.from === source.id && (t.pendingWish || sameTodo(t.sourceText ?? t.text, text) || sameTodo(t.text, note.text))))) return
  if (!incoming && postedWish(p.id, source.id, text)) return
  if (todos.filter(t => t.state === "open").length >= MAX_OPEN) {
    recordTodoMissed(p.id, text, undefined, "To-do not saved (20 open limit reached)")
    return
  }
  save("todo", { id: newId(), project: p.id, text, from: source.id, state: "open", by: "god",
    ...(incoming && { pendingWish: true as const }),
    order: highestOpenOrder(p.id) + 1, at: now, changed: now })
}

// Only discard the temporary copy. An owner edit makes it independent.
export function pendingWish(t: Todo) {
  return t.pendingWish && t.state === "open" && t.touched === undefined && !t.when
}

// A quest or a direct answer can resolve a whole chain of clarifications.
function includeClarifiedWishes(project: string, sources: Set<string>) {
  for (const id of sources) {
    const m = get("message", id)
    const question = m?.re?.message && get("message", m.re.message)
    if (!m || m.project !== project || !isOwnerNote(m) || !question || question.project !== project ||
        question.from !== "god" || !question.asks) continue
    const original = /^reply-(.+)-\d+$/.exec(question.id)?.[1]
    if (original) sources.add(original)
  }
}

export function releaseWishes(project: string, sources: Set<string>) {
  if (!sources.size) return
  const answered = new Set<string>()
  for (const id of sources) {
    const outcome = get("message", id)?.became
    if (outcome?.kind === "answer" && outcome.replyId && get("message", outcome.replyId)?.asks === false) answered.add(id)
  }
  includeClarifiedWishes(project, answered)
  for (const t of projectTodos(project)) {
    if (pendingWish(t) && t.from && (sources.has(t.from) || answered.has(t.from))) {
      closeTodoWakeNotes(t.id, "Wish handled")
      remove("todo", t.id)
    }
  }
}

// One source can also contain separate requests. A source id by itself
// never transfers the other promises, scheduled work or owner corrections.
function postedWish(project: string, from: string, text: string, quests = all("quest")) {
  const m = get("message", from)
  if (m?.project !== project || m.other || !isOwnerNote(m)) return false
  return quests.some(q => q.project === project && q.notes?.includes(from) &&
    (sameTodo(text, q.title) || sameTodo(text, q.goal) || sameTodo(text, m.text)))
}

export function handOffQuestWishes(project: string, posted?: readonly Quest[]) {
  const quests = posted ? posted.flatMap(q => localQuest(project, q.id) ?? []) : all("quest").filter(q => q.project === project)
  if (!quests.length) return
  const todos = projectTodos(project)
  const sources = new Set(todos.some(pendingWish) ? quests.flatMap(q => q.notes ?? []) : [])
  includeClarifiedWishes(project, sources)
  for (const t of todos) {
    if (t.state !== "open" || t.by !== "god" || !t.from || t.touched !== undefined || t.when) continue
    if (!(t.pendingWish && sources.has(t.from)) && !postedWish(project, t.from, t.text, quests)) continue
    closeTodoWakeNotes(t.id, "Moved to a quest")
    remove("todo", t.id)
  }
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

function targetId(t: Todo) {
  return t.when && ("with" in t.when ? t.when.with : "after" in t.when ? t.when.after : undefined)
}

function validSchedule(t: Todo): boolean {
  const id = targetId(t)
  const target = id && get("quest", id)
  if (target && target.project !== t.project) return false
  const d = t.due
  if (!d) return true
  if (d.why !== "live" && d.why !== "stopped") return !d.quest && !id
  if (!d.quest || (t.when && id !== d.quest)) return false
  const q = localQuest(t.project, d.quest)
  if (d.why === "live") return q?.state === "delivered" && !(t.when && "with" in t.when)
  return q?.state === "stopped" || (q === undefined && id === d.quest)
}

function matchesWake(t: Todo, m: Message, why: TodoDueWhy): boolean {
  return m.from === "you" && m.todo?.id === t.id && m.todo.why === why && localMessage(t.project, m)
}

function buildWakeText(t: Todo, why: TodoDueWhy, quest?: Quest): string {
  const reason = why === "now" ? "due now"
    : why === "time" ? "time reached"
    : why === "live" ? (quest ? `${questName(quest)} is live` : "quest is live")
    : why === "stopped" ? (quest ? `${questName(quest)} was stopped` : "the quest it depended on was stopped or is gone")
    : "open for 3 days without a date — do it, keep it, or drop it"
  const orig = t.from ? get("message", t.from) : undefined
  const fromSnippet = orig?.text && localMessage(t.project, orig) ? oneLine(orig.text).slice(0, 200) : ""
  const lines = [
    `To-do [${todoTag(t.id)}]: ${t.text}`,
    `Why now: ${reason}.`,
  ]
  if (t.pickup) lines.push(
    "Start this owner's work now. Match an existing quest first and reuse it, or create one concrete quest if none matches.",
    "Respect dependencies and approvals. Resolve routine issues from evidence and prior answers in scope. If blocked, keep the to-do open. Ask one focused question only if the owner must supply a missing fact, decision or approval.",
  )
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
    if (!t || !m || m.note !== "open" || m.todo?.id !== t.id || !localMessage(t.project, m)) continue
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
  wake: Message,
  opts: { now: number; asks?: boolean; explicit?: boolean; fromScan?: boolean; turnStarted?: number },
): TodoLine | undefined {
  const cur = get("todo", t.id)
  const wakeMsg = get("message", wake.id)
  if (!cur || cur.state !== "open" || !wakeMsg) return undefined
  if (cur.project !== p.id || cur.due?.note !== wakeMsg.id || wakeMsg.note !== "done"
    || !validSchedule(cur) || !matchesWake(cur, wakeMsg, cur.due.why)) return undefined

  if (cur.pickup) {
    const became = wakeMsg.became
    const id = became?.quest ?? wakeMsg.quest
    const q = id && localQuest(p.id, id)
    const settled = { ...cur, pickup: undefined, due: undefined, changed: opts.now }
    if (q && q.state !== "stopped"
      && (became?.kind === "quest" || became?.kind === "same" || became?.kind === "steer")) {
      save("todo", { ...settled, when: { with: q.id } })
      return { what: "changed", text: cur.text }
    }
    // A question or an inconclusive close is not completion. Don't ask again at three days.
    save("todo", { ...settled, when: undefined, asked: opts.now })
    return undefined
  }

  const stale = cur.touched !== undefined && cur.touched > Math.min(opts.turnStarted ?? Infinity, cur.due.at)
  const became = stale || opts.explicit ? undefined : wakeMsg.became
  const qid = became?.quest ?? wakeMsg.quest
  const q = qid && localQuest(p.id, qid)
  const linked = became?.kind === "quest" || (became?.kind === "steer" && q && q.better?.some(b => b.notes?.includes(wakeMsg.id)))
  if (linked && q && cur.due.why !== "stopped") {
    save("todo", { ...cur, when: { with: q.id }, due: undefined, changed: opts.now })
    return { what: "changed", text: cur.text }
  }

  // A failed "same" lookup drops the wake note only. It is not a cancellation.
  if (became?.kind === "dropped" && became.why && !became.quest &&
      !became.why.endsWith("no new quest was posted.") && became.why !== "To-do is no longer due") {
    save("todo", { ...cur, state: "dropped", due: undefined, ended: opts.now, changed: opts.now,
      closed: hide(became.why) })
    return { what: "dropped", text: cur.text }
  }
  if (became?.kind === "answer" && !opts.asks && reminded(cur, wakeMsg)) {
    save("todo", { ...cur, state: "done", due: undefined, ended: opts.now, changed: opts.now,
      closed: "Reminder sent" })
    return { what: "done", text: cur.text }
  }

  // Consume the occasion, not the obligation. A stopped dependency can
  // still be resumed and delivered. Keep its identity across restarts.
  save("todo", { ...cur, when: dependency(cur.when), due: undefined, changed: opts.now, asked: cur.asked ?? opts.now })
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
): { wake: Message; created: boolean } | undefined {
  const msgId = todoWakeId(t.id, occasion)
  const prior = get("message", msgId)
  if (prior && !matchesWake(t, prior, why)) return undefined
  if (prior?.note === "done" && !t.due && !t.pickup) return { wake: prior, created: false }
  const wakeText = buildWakeText(t, why, quest)
  const msg = wish(p, { id: msgId, text: wakeText, todo: { id: t.id, why }, at: now })
  const order = t.due || t.pickup ? t.order : lowestOpenOrder(p.id, t.id) - 1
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
  return { wake: msg, created: !prior }
}

/**
 * Scans all non-archived workspaces strictly from stored documents:
 * picks up new owner requests, closes `with` on delivery, makes due & wakes (`after` live, `stopped`, `at`, `now`, 3-day `old`),
 * finishes crash-interrupted wake closes, and removes ended to-dos after 7 days.
 */
export function todosDue(now = todoClock.now()): Message[] {
  const wakes: Message[] = []
  for (const p of all("project")) {
    if (p.archived) continue
    const lines: TodoLine[] = []
    reconcile(p, now, lines, wakes)
    if (lines.length) emitTodoLine(p.id, lines, now)
  }
  return wakes
}

// On application only reconcile stored outcomes and deliveries. The clock
// scan still owns new timed wakes and history expiry.
function reconcile(p: Project, now: number, lines: TodoLine[], wakes?: Message[], active = new Set<string>()) {
  handOffQuestWishes(p.id)
  for (const t of sortTodos(projectTodos(p.id))) {
    if (t.state !== "open") {
      if (wakes) {
        closeTodoWakeNotes(t.id, "To-do is closed", "dropped", t.due?.note)
        if (now - (t.ended ?? t.changed) >= KEEP_ENDED_MS) remove("todo", t.id)
      }
      continue
    }

    if (pendingWish(t) && t.from && get("message", t.from)?.note === "open") continue
    const live = delivered(t)
    if (live) {
      const closed = `Quest ${live.n} is live`
      save("todo", { ...t, state: "done", due: undefined, ended: now, changed: now, closed })
      closeTodoWakeNotes(t.id, closed, "dropped", t.due?.note)
      lines.push({ what: "done", text: t.text })
      continue
    }

    const event = trigger(t, now, OLD_MS)
    const deliveredAfterStop = t.when && event?.why === "live" && t.due?.why === "stopped" && t.due.quest === event.id
    if (!deliveredAfterStop && !validSchedule(t)) continue
    // The current turn may already have closed a note but not saved its reply.
    if (t.due?.note && active.has(t.due.note)) continue
    // The note, its due pointer and the quest can reach storage separately.
    if (t.pickup && !t.when && t.by === "you") {
      if (!wakes) continue
      const occasion = `pickup:${t.id}`
      const id = todoWakeId(t.id, occasion)
      let wake = get("message", id)
      const fresh = !wake
      if (wake && !matchesWake(t, wake, "now")) continue
      if (!wake || t.due?.note !== id) {
        wake = makeDueAndWake(p, t, "now", occasion, now)?.wake
        if (!wake) continue
      }
      if (wake.note === "open") {
        const linked = all("quest").filter(q => q.project === p.id &&
          (q.notes?.includes(id) || q.better?.some(b => b.notes?.includes(id))))
        if (linked.length === 1) wake = close(wake, "quest", linked[0])
        else if (t.changed >= wake.at) {
          // An owner edit can outlive the turn that read the previous wording.
          const text = hide(buildWakeText(t, "now"))
          if (text !== wake.text) wake = save("message", { ...wake, text })
        }
      }
      if (wake.note === "done") {
        const line = settleClosedTodoWake(p, t, wake, { now, fromScan: true })
        if (line) lines.push(line)
      } else if (fresh) {
        wakes.push(wake)
        if (!t.due) lines.push({ what: "due", text: t.text })
      }
      continue
    }

    const note = t.due?.note ? get("message", t.due.note) : undefined
    if (note && t.due && !matchesWake(t, note, t.due.why)) continue
    if (note && !deliveredAfterStop) {
      if (note.note === "done") {
        const line = settleClosedTodoWake(p, t, note, { now, fromScan: true })
        if (line) lines.push(line)
      }
      if (note.note) continue
    }
    if (!event) {
      if (wakes && !t.due) closeTodoWakeNotes(t.id, "To-do is no longer due")
      continue
    }
    if (!wakes && event.why !== "live") continue
    const result = makeDueAndWake(p, t, event.why, event.occasion, now,
      "quest" in event ? event.quest : undefined, "id" in event ? event.id : undefined)
    if (!result) continue
    const { wake, created } = result
    closeTodoWakeNotes(t.id, "To-do is no longer due", "answer", t.due?.note, wake.id)
    if (created) {
      wakes?.push(wake)
      lines.push({ what: "due", text: t.text })
    }
  }
}

// --- Prompt formatting & owner news ---

export function formatTodoPromptLine(t: Todo, tz: string): string {
  const quest = (id: string) => localQuest(t.project, id)
  const when = sayTodoWhen(t.when, { tz, quest })
  const due = t.due && validSchedule(t) ? sayTodoDue(t.due, { quest }) : ""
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
    // The God already receives the incoming note in full.
    if (pendingWish(t) && t.from && get("message", t.from)?.note === "open") continue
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
    const notice = get("message", missedId(p.id, missed))
    news.push(notice?.project === p.id && notice.todoOnly && !notice.text.startsWith("To-do not saved (20 open limit reached)")
      ? notice.text : `Not noted (20 open limit reached): ${missed}`)
    heardMissed.push(missed)
  }
  return { map, lines, news, heardNews, heardMissed }
}

/** Clears owner news and missed-todo notices that were included in a turn that gave a usable answer. */
export function clearHeardTodoNews(projectId: string, heardNews?: Record<string, string>, heardMissed?: string[]) {
  if (heardNews) {
    for (const [id, sent] of Object.entries(heardNews)) {
      const cur = get("todo", id)
      if (cur?.project === projectId && cur.news === sent) save("todo", { ...cur, news: undefined })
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
  if (fromNew) return localQuest(p.id, fromNew.id)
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
  const s = oneLine(raw)
  return s && s.length <= MAX_TEXT ? s : undefined
}

export function findTodoById(projectId: string, rawId: unknown): Todo | undefined {
  if (typeof rawId !== "string") return undefined
  const trimmed = rawId.trim().replace(/^\[([^\[\]]+)\]$/, "$1").trim()
  if (!trimmed) return undefined
  const direct = get("todo", trimmed)
  if (direct) return direct.project === projectId ? direct : undefined
  // Only the complete short tag shown in the prompt can stand in for an id.
  if (trimmed.length !== 6) return undefined
  const tag = trimmed.toLowerCase()
  const matches = projectTodos(projectId).filter(t => todoTag(t.id).toLowerCase() === tag)
  const open = matches.filter(t => t.state === "open")
  if (open.length) return open.length === 1 ? open[0] : undefined
  return matches.length === 1 ? matches[0] : undefined
}

const missedId = (project: string, item: string) => "todo-limit-" + todoWakeId(project, normTodo(item))

function recordTodoMissed(projectId: string, text: string, when: unknown, reason: string) {
  const schedule = typeof when === "string" && when.trim() ? ` (${oneLine(hide(when))})` : ""
  const item = oneLine(hide(text)) + schedule
  const id = missedId(projectId, item)
  const cur = get("project", projectId)
  if (!cur || get("message", id)) return
  const prev = cur.todoMissed ?? []
  if (!prev.includes(item)) save("project", { ...cur, todoMissed: [...prev, item] })
  tellChat(id, projectId, `${reason}: ${item}`, { todoOnly: true })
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
    asks?: boolean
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
  const entries = Array.isArray(rawTodo) ? rawTodo : []
  const now = opts.now ?? todoClock.now()
  const ownerId = opts.notes.find(m => m.by && !get("project", m.by))?.by ?? all("user").find(u => u.role === "owner")?.id
  const tz = opts.tz ?? defaultZone(ownerId)
  const lines: TodoLine[] = []
  const explicitIds = new Set<string>()
  const doneTodos = [...opts.doneTodos]
  let applied = 0

  // Nightly tidy has its own evidence checks. Even reconciliation here can
  // remove pending wishes or settle unrelated wakes.
  if (opts.notes.some(isGodTidy)) return { lines, explicitIds, doneTodos, applied }

  const wakeParent = opts.wakeTodoId ? get("todo", opts.wakeTodoId) : undefined

  if (opts.wakeTodoId && (!wakeParent || wakeParent.project !== p.id || !validSchedule(wakeParent)
    || !opts.notes.some(m => m.id === wakeParent.due?.note && matchesWake(wakeParent, m, wakeParent.due.why)))) {
    return { lines, explicitIds, doneTodos, applied }
  }

  // Make room for the actual commitments extracted from each incoming note.
  const replaced = new Set<string>()
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue
    const source = opts.noteOf(entry.note) ?? opts.firstNote
    if (source.project !== p.id || source.note !== "open") continue
    if (!opts.asks || (typeof entry.text === "string" && sameTodo(entry.text, source.text))) replaced.add(source.id)
  }
  if (replaced.size) releaseWishes(p.id, replaced)
  const active = new Set(opts.notes.filter(m => m.todo).map(m => m.id))
  reconcile(p, now, lines, undefined, active)
  const owners = ownerNotes(p.id, opts.notes)
  // Attaching already shipped work would close the item immediately. A
  // model suggestion alone cannot establish that it was the same work.
  const canLink = (t: Todo, when?: TodoWhen) => {
    if (!when || !("with" in when)) return true
    const target = localQuest(p.id, when.with)
    return target?.state !== "delivered" || sameTodo(target.title, t.text) ||
      (t.from && target.notes?.includes(t.from)) || requestedEdit(t, owners)
  }

  // Close by text or id before adds so a full list can reuse a slot.
  const priority = (x: { do?: unknown; id?: unknown } | null) => x?.do === "done" || x?.do === "drop" ? 0 : x?.id ? 1 : 2
  const ordered = [...entries].sort((a, b) => priority(a) - priority(b))

  for (const x of ordered) {
    if (!x || typeof x !== "object" || Array.isArray(x)) continue
    if (x.id !== undefined && typeof x.id !== "string") continue
    const rawId = x.id?.trim()
    const action = typeof x.do === "string" ? x.do.trim().toLowerCase() : ""
    const parsedText = x.text !== undefined ? cleanGodTodoText(x.text) : undefined
    const parsedWhen = parseGodWhen(x.when, p, { tz, now, newQuests: opts.newQuests })
    const rawWhy = typeof x.why === "string" && !looksSecret(x.why) ? oneLine(clean(x.why, 160)) : undefined

    const closing = action === "done" || action === "drop"
    if (!closing && typeof x.text === "string" && !parsedText && oneLine(x.text)) {
      recordTodoMissed(p.id, x.text, x.when, looksSecret(x.text) ? "To-do not saved (secret hidden)" : "To-do not saved (over 200 characters)")
      continue
    }
    const todosNow = projectTodos(p.id)
    const matches = parsedText ? todosNow.filter(t => t.state === "open" && sameTodo(t.text, parsedText)) : []
    const existing = rawId ? findTodoById(p.id, rawId) : matches.length === 1 ? matches[0] : undefined
    if (rawId || closing) {
      if (!existing) {
        if (!closing && parsedText && !matches.length) recordTodoMissed(p.id, parsedText, x.when, "To-do not saved (unknown id)")
        continue
      }
      if (existing.touched !== undefined && existing.touched > opts.turnStarted) continue
      if (existing.state !== "open") {
        if (doneTodos.some(d => d.id === existing.id)) applied++
        continue
      }
      if (closing) {
        const unique = todosNow.filter(t => t.state === "open" && sameTodo(t.text, existing.text)).length === 1
        if (action === "done" && !confirmed(existing, owners, unique)) continue
        explicitIds.add(existing.id)
        const what = action === "done" ? "done" as const : "dropped" as const
        const closed = action === "done" ? "Confirmed by the owner" : rawWhy || "Dropped by the God"
        save("todo", { ...existing, state: what, pickup: undefined, due: undefined, ended: now, changed: now, closed })
        if (!opts.inWakeTurn || opts.wakeTodoId !== existing.id) {
          closeTodoWakeNotes(existing.id, closed, "dropped", existing.due?.note)
        }
        lines.push({ what, text: existing.text })
        doneTodos.push({ id: existing.id, what, text: existing.text })
        applied++
        continue
      }

      // `keep` or edit (text and/or when).
      const nextText = parsedText ?? existing.text
      if (nextText !== existing.text && openMatchFor(projectTodos(p.id), nextText, existing.id)) continue
      const requested = parsedWhen.when
      const immediate = requested && "now" in requested
      if (!canLink(existing, requested)) continue
      const reschedule = requested && !(immediate && (opts.inWakeTurn || existing.when)) &&
        (!existing.when || requestedEdit(existing, owners) || (existing.due && !dependency(existing.when)))
      const nextWhen = reschedule ? requested : action === "keep" && existing.due ? dependency(existing.when) : existing.when
      const contentChanged = nextText !== existing.text || !sameWhen(nextWhen, existing.when)
      const clearDue = !!existing.due && (action === "keep" || !sameWhen(nextWhen, existing.when))
      if (existing.touched !== undefined && contentChanged && !requestedEdit(existing, owners)) continue
      if (clearDue) explicitIds.add(existing.id)
      if (contentChanged || clearDue) {
        const oldNote = existing.due?.note
        save("todo", {
          ...existing,
          pendingWish: undefined,
          text: nextText,
          ...(existing.from && nextText !== existing.text && { sourceText: existing.sourceText ?? existing.text }),
          when: nextWhen,
          ...(clearDue || nextWhen ? { pickup: undefined } : {}),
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

    if (!parsedText) continue
    const fromNote = opts.noteOf(x.note) ?? opts.firstNote
    if (!localMessage(p.id, fromNote)) continue
    const parent = fromNote.todo ? get("todo", fromNote.todo.id) : wakeParent
    const origin = parent?.project === p.id && parent.from ? get("message", parent.from) : undefined
    const fromId = origin && localMessage(p.id, origin) ? origin.id : fromNote.id
    let when = parsedWhen.when
    if (opts.inWakeTurn && when && "now" in when) when = undefined

    if (!when && postedWish(p.id, fromId, parsedText)) continue

    // Replay by source and schedule. Identical words on two distinct dates
    // can be two commitments. An omitted date never erases a schedule.
    if (todosNow.some(t => t.from === fromId && t.sourceText && sameTodo(t.sourceText, parsedText))) continue
    if (todosNow.some(t => t.state !== "open" && sameTodo(t.text, parsedText) &&
        (t.from === fromId || (t.touched !== undefined && fromNote.at <= t.touched)))) continue
    const replay = matches.find(t => (t.from === fromId && (t.asked !== undefined || t.touched !== undefined)) ||
      (t.when && "after" in t.when && when && "now" in when && localQuest(p.id, t.when.after)?.state === "delivered"))
    if (replay) continue
    const match = matches.find(t => sameWhen(t.when, when)) ??
      matches.find(t => !when || !t.when || requestedEdit(t, owners) ||
        (t.touched !== undefined && !owners.some(m => m.id === fromId && m.at > t.touched! && /\b(?:also|again|another|second)\b/i.test(m.text))))
    if (match) {
      if (match.touched !== undefined && match.touched > opts.turnStarted) continue
      if (when && "now" in when && (match.when || match.asked !== undefined)) continue
      if (!canLink(match, when)) continue
      if (when && !sameWhen(match.when, when) && !match.due &&
          ((!match.when && match.touched === undefined) || requestedEdit(match, owners))) {
        save("todo", { ...match, when, pickup: undefined, changed: now })
        lines.push({ what: "changed", text: match.text })
        doneTodos.push({ id: match.id, what: "changed", text: match.text })
      }
      applied++
      continue
    }

    // Enforce max 20 open to-dos.
    const openCount = todosNow.filter(t => t.state === "open").length
    if (openCount >= MAX_OPEN) {
      recordTodoMissed(p.id, parsedText, x.when, "To-do not saved (20 open limit reached)")
      continue
    }

    if (typeof x.when === "string" && x.when.trim() && !parsedWhen.when) {
      recordTodoMissed(p.id, parsedText, x.when, "Schedule not recognized, kept without a date")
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

  reconcile(p, now, lines, undefined, active)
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

export function parseOwnerWhen(v: unknown, projectId: string, now: number): TodoWhen {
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
  const q = localQuest(projectId, x.after)
  if (!q || q.state === "delivered" || q.state === "stopped") {
    return no("Choose an open quest of this workspace.")
  }
  return { after: q.id }
}

function whenAlreadyFired(projectId: string, when: TodoWhen | undefined, now: number): boolean {
  if (!when) return false
  if ("now" in when) return true
  if ("at" in when) return when.at <= now
  const q = localQuest(projectId, "after" in when ? when.after : when.with)
  return !q || q.state === "delivered" || q.state === "stopped"
}

/** Creates or changes a to-do from the owner's `"todo"` order. Sets `news` and `touched` and never starts a turn. */
export function setOwnerTodo(x: Record<string, unknown>, now = todoClock.now()): Todo {
  const tz = defaultZone()
  const questLookup = (project: string) => (id: string) => localQuest(project, id)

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
      const conflict = openMatchFor(projectTodos(old.project), nextText, old.id)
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
      if (!whenChanged && whenAlreadyFired(old.project, nextWhen, now)) nextWhen = undefined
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
        const w = sayTodoWhen(nextWhen, { tz, quest: questLookup(old.project) })
        parts.push(w ? `Owner set when on "${nextText}" to ${w}` : `Owner cleared date on "${nextText}"`)
      }
      if (movedTop) parts.push(`Owner moved to top: "${nextText}"`)
    }
    const news = (parts.length ? parts.join("; ") : old.news ?? `Owner updated: "${nextText}"`).slice(0, 240)

    const saved = save("todo", {
      ...old,
      text: nextText,
      ...(old.from && renaming && { sourceText: old.sourceText ?? old.text }),
      when: nextWhen,
      state: nextState,
      pickup: closeWake ? undefined : old.pickup,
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
  const existing = openMatchFor(todosNow, text)
  if (existing) {
    const nextWhen = x.when !== undefined ? when : existing.when
    const resched = x.when !== undefined && !sameWhen(nextWhen, existing.when)
    const oldNote = existing.due?.note
    const w = sayTodoWhen(nextWhen, { tz, quest: questLookup(p.id) })
    const saved = save("todo", {
      ...existing,
      text,
      when: nextWhen,
      ...(resched ? { due: undefined, pickup: undefined } : {}),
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

  const w = sayTodoWhen(when, { tz, quest: questLookup(p.id) })
  const saved = save("todo", {
    id: newId(),
    project: p.id,
    text,
    by: "you",
    state: "open",
    ...(when ? { when } : { pickup: true as const }),
    order: highestOpenOrder(p.id) + 1,
    at: now,
    changed: now,
    touched: now,
    news: `Owner added: "${text}"${w ? ` (${w})` : ""}`.slice(0, 240),
  })
  emitTodoLine(p.id, [{ what: "added", text: saved.text }], now)
  return saved
}
