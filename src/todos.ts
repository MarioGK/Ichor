/** The God's own to-do list: store, due scan, idempotent wakes, clean-up, God answer application, owner orders, and chat lines. */
import { questName } from "./member-privacy.ts"
import { createHash } from "node:crypto"
import { wish } from "./god.ts"
import { close } from "./god/shared.ts"
import { defaultZone } from "./habits.ts"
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

// Only an absent record gets the existing missing-target reminder. A foreign ID must stay inert.
function localQuest(projectId: string, questId: string): Quest | null | undefined {
  const q = get("quest", questId)
  return q && q.project !== projectId ? null : q
}

function targetId(t: Todo) {
  return t.when && ("with" in t.when ? t.when.with : "after" in t.when ? t.when.after : undefined)
}

function validSchedule(t: Todo): boolean {
  const id = targetId(t)
  if (id && localQuest(t.project, id) === null) return false
  const d = t.due
  if (!d) return true
  if (d.why !== "live" && d.why !== "stopped") return !d.quest && !id
  if (!d.quest || (t.when && id !== d.quest)) return false
  const q = localQuest(t.project, d.quest)
  if (d.why === "live") return q?.state === "delivered" && !(t.when && "with" in t.when)
  return q?.state === "stopped" || (q === undefined && id === d.quest)
}

function localMessage(projectId: string, m: Message): boolean {
  return m.project === projectId && (!m.quest || !!localQuest(projectId, m.quest))
    && (!m.became?.quest || !!localQuest(projectId, m.became.quest))
    && !m.became?.also?.some(a => !localQuest(projectId, a.quest))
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
    "Respect dependencies and approvals. If blocked or unsure, keep the to-do open and ask the owner for the missing decision.",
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
  wakeMsg: Message,
  opts: { now: number; asks?: boolean; explicit?: boolean; fromScan?: boolean; turnStarted?: number },
): TodoLine | undefined {
  const cur = get("todo", t.id)
  if (!cur || cur.state !== "open") return undefined
  if (opts.explicit) return undefined
  if (cur.project !== p.id || cur.due?.note !== wakeMsg.id || wakeMsg.note !== "done"
    || !validSchedule(cur) || !matchesWake(cur, wakeMsg, cur.due.why)) return undefined
  if (opts.turnStarted !== undefined && cur.touched !== undefined && cur.touched > opts.turnStarted) return undefined

  const became = wakeMsg.became
  const why = cur.due.why
  const id = became?.quest ?? wakeMsg.quest
  const q = id ? localQuest(cur.project, id) : undefined

  if (cur.pickup) {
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

  if (became?.kind === "quest") {
    if (q) {
      save("todo", { ...cur, when: { with: q.id }, due: undefined, changed: opts.now })
      return { what: "changed", text: cur.text }
    }
    save("todo", { ...cur, when: undefined, due: undefined, changed: opts.now })
    return undefined
  }

  if (became?.kind === "steer") {
    if (!q) return undefined
    save("todo", {
      ...cur,
      state: "done",
      due: undefined,
      ended: opts.now,
      changed: opts.now,
      closed: `Steered quest ${q.n}`,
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
    if (became.replyId || (asks === undefined && opts.fromScan)) {
      const reply = all("message").find(r => r.from === "god" && r.id.startsWith(`reply-${wakeMsg.id}-`)
        && (!became.replyId || r.id === became.replyId) && localMessage(p.id, r))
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
): { wake: Message; created: boolean } | undefined {
  const msgId = todoWakeId(t.id, occasion)
  const existed = get("message", msgId)
  if (existed && !matchesWake(t, existed, why)) return undefined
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
  return { wake: msg, created: !existed }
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
    const listTodos = sortTodos(projectTodos(p.id))

    for (const raw of listTodos) {
      const t = get("todo", raw.id)
      if (!t) continue

      // 1. Ended to-dos: keep for 7 days under "Done", then remove.
      if (t.state !== "open") {
        closeTodoWakeNotes(t.id, "To-do is closed", "dropped", t.due?.note)
        if (now - (t.ended ?? t.changed) >= KEEP_ENDED_MS) remove("todo", t.id)
        continue
      }

      const target = targetId(t)
      const q = target ? localQuest(p.id, target) ?? undefined : undefined

      // 2. If `with` quest is delivered, close immediately (also closes any open wake note).
      if (t.when && "with" in t.when) {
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

      if (!validSchedule(t)) continue

      // The note, its due pointer and the quest can reach storage separately.
      if (t.pickup && !t.when && t.by === "you") {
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

      // 3. Already due: check wake note state & crash recovery.
      if (t.due) {
        if (t.due.note) {
          const m = get("message", t.due.note)
          if (m && !matchesWake(t, m, t.due.why)) continue
          if (m && m.note === "done") {
            const line = settleClosedTodoWake(p, t, m, { now, fromScan: true })
            if (line) lines.push(line)
            continue
          }
          if (m && m.note === "open") continue
        }
        // Wake note missing (crash between marking due and wish): recreate deterministically.
        const q = t.due.quest ? localQuest(p.id, t.due.quest) ?? undefined : undefined
        const occasion = t.due.why === "now" ? `now:${t.changed}`
          : t.due.why === "time" && t.when && "at" in t.when ? `time:${t.when.at}`
          : t.due.why === "live" && t.due.quest ? `live:${t.due.quest}`
          : t.due.why === "stopped" && t.due.quest ? `stopped:${t.due.quest}:${q?.ended ?? 0}`
          : `old:${t.id}`
        const replay = makeDueAndWake(p, t, t.due.why, occasion, now, q, t.due.quest)
        if (replay?.created) wakes.push(replay.wake)
        continue
      }

      // 4. Open and not yet due: check triggers from `when` or 3-day undated age, then close any orphaned wake note.
      let result: ReturnType<typeof makeDueAndWake>
      if (target) {
        if (!q || q.state === "stopped") {
          result = makeDueAndWake(p, t, "stopped", `stopped:${target}:${q?.ended ?? 0}`, now, q, target)
        } else if (q.state === "delivered") {
          result = makeDueAndWake(p, t, "live", `live:${q.id}`, now, q, q.id)
        }
      } else if (t.when && "at" in t.when && t.when.at <= now) {
        result = makeDueAndWake(p, t, "time", `time:${t.when.at}`, now)
      } else if (t.when && "now" in t.when) {
        result = makeDueAndWake(p, t, "now", `now:${t.changed}`, now)
      } else if (!t.when && t.asked === undefined && now - t.changed >= OLD_MS) {
        result = makeDueAndWake(p, t, "old", `old:${t.id}`, now)
      }
      if (result?.created) {
        wakes.push(result.wake)
        lines.push({ what: "due", text: t.text })
      }
      closeTodoWakeNotes(t.id, "To-do is no longer due", "answer", undefined, result?.wake.id)
    }

    if (lines.length) emitTodoLine(p.id, lines, now)
  }
  return wakes
}

// --- Prompt formatting & owner news ---

export function formatTodoPromptLine(t: Todo, tz: string): string {
  const quest = (id: string) => localQuest(t.project, id) ?? undefined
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

  if (opts.wakeTodoId && (!wakeParent || wakeParent.project !== p.id || !validSchedule(wakeParent)
    || !opts.notes.some(m => m.id === wakeParent.due?.note && matchesWake(wakeParent, m, wakeParent.due.why)))) {
    return { lines, explicitIds, doneTodos, applied }
  }

  for (const { x, idx } of ordered) {
    if (!x || typeof x !== "object" || Array.isArray(x)) continue
    if (x.id !== undefined && typeof x.id !== "string") continue
    const rawId = x.id?.trim()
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
          pickup: undefined,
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
      if (nextText !== existing.text && openMatchFor(projectTodos(p.id), nextText, existing.id)) continue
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

    // Case 2: No id -> add (or close by text if do is done/drop).
    if (!parsedText) continue
    const fromNote = opts.noteOf(x.note) ?? opts.firstNote
    const parent = fromNote.todo ? get("todo", fromNote.todo.id) : undefined
    const origin = parent?.project === p.id && parent.from ? get("message", parent.from) : undefined
    const fromId = localMessage(p.id, fromNote)
      ? (origin && localMessage(p.id, origin) ? origin.id : fromNote.id) : undefined

    const todosNow = projectTodos(p.id)
    const openMatch = openMatchFor(todosNow, parsedText)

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
        pickup: undefined,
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
          ...(clearDue || nextWhen ? { pickup: undefined } : {}),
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
  const questLookup = (project: string) => (id: string) => localQuest(project, id) ?? undefined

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
