/**
 * Pure rule for what needs the owner: work stands still until the owner answers, decides or repairs.
 * No store, no DOM; usable on the server and in the browser. Used by the page, icon badge, notifications and inbox.
 */
import { parseBlocks, plain } from "./blocks.ts"
import { can } from "./rights.ts"
import { openWait, rentWaitSentence, say, shownQuestions } from "./status.ts"
import type { Happened, Kind, Message, Project, Quest, QuestState, Settings, Task, User, WaitCause } from "./types.ts"

export type NeedKind = "plan" | "ready" | "stuck" | "model" | "owner" | "money" | "question" | "unread"
export type NeedAnswer = { label: string; do: "model" | "again" | "say"; text?: string }
export type Need = {
  key: string
  kind: NeedKind
  at: number
  project?: string
  quest?: string
  message?: string
  title: string
  body: string
  url: string
  answers: NeedAnswer[]
}

export type RuleEntry = { readonly yes: boolean; readonly why: string }

/**
 * Exhaustive decision tables over every quest state, wait cause, quest event, document kind and chat notice prefix.
 * Every entry is typed with `satisfies Record<...>` so TypeScript fails when a new kind is added without deciding it.
 */
export const RULE = {
  questState: {
    posted: { yes: false, why: "Waiting for a Leader to claim it." },
    planning: { yes: false, why: "A Leader is writing the plan." },
    asking: { yes: true, why: "The plan waits for the owner to approve." },
    working: { yes: false, why: "The team is building the quest." },
    judging: { yes: false, why: "The Angel is checking the finished work." },
    pushing: { yes: false, why: "Adding the finished work to the project." },
    "push?": { yes: true, why: "Finished work waits for the owner to approve." },
    going: { yes: false, why: "Waiting for the live site to update." },
    delivered: { yes: false, why: "Finished and delivered; stands in chat." },
    stopped: { yes: false, why: "Stopped; nothing waits for the owner." },
    stuck: { yes: true, why: "Work halted and needs the owner to step in." },
    paused: { yes: false, why: "Paused by the owner; resumes when they want." },
  } satisfies Record<QuestState, RuleEntry>,

  waitCause: {
    room: { yes: false, why: "Waits for a free server on its own (unless renting needs the owner)." },
    quest: { yes: false, why: "Waits for another quest to finish first." },
    owner: { yes: true, why: "Work cannot go on until the owner fixes or chooses something." },
    limit: { yes: false, why: "All allowed models hit their limit; retries on its own." },
    git: { yes: false, why: "Temporary project storage wait; retries on its own." },
  } satisfies Record<WaitCause, RuleEntry>,

  event: {
    posted: { yes: false, why: "Quest started; nothing needed from the owner." },
    taken: { yes: false, why: "A Leader claimed the quest." },
    planned: { yes: false, why: "Plan written; only asking state needs the owner." },
    go: { yes: false, why: "Owner approved the plan." },
    added: { yes: false, why: "Owner added words to the quest." },
    leader: { yes: false, why: "A Leader started planning." },
    begun: { yes: false, why: "A task started building." },
    check: { yes: false, why: "A helper started checking a task." },
    done: { yes: false, why: "A task finished." },
    again: { yes: false, why: "Ichor retries a failed or conflicting step itself." },
    lost: { yes: false, why: "Ichor recovers from a lost server, limit or empty answer itself." },
    judge: { yes: false, why: "The Angel started checking the quest." },
    back: { yes: false, why: "The Angel sent work back for Ichor to repair itself." },
    passed: { yes: false, why: "The Angel passed it; only push? state needs the owner." },
    pushing: { yes: false, why: "Work is being added to the project." },
    delivered: { yes: false, why: "Quest delivered; stands in chat." },
    stuck: { yes: true, why: "Quest halted and needs the owner." },
    paused: { yes: false, why: "Quest paused by the owner." },
    resumed: { yes: false, why: "Owner resumed or retried the quest." },
    stopped: { yes: false, why: "Quest stopped." },
    waits: { yes: false, why: "Wait recorded; only waitCause owner needs the owner." },
    on: { yes: false, why: "A wait ended and work continued." },
    step: { yes: false, why: "Internal progress step." },
    asks: { yes: false, why: "Question event in history; the open question on the quest creates any need." },
    answered: { yes: false, why: "Owner or God answered an agent question." },
  } satisfies Record<Happened["what"], RuleEntry>,

  doc: {
    server: { yes: false, why: "Server status changes are handled by Ichor; quest waits surface real blocks." },
    project: { yes: false, why: "Workspace configuration itself does not stop work." },
    message: { yes: true, why: "Can be an open God question or an unread failed note." },
    quest: { yes: true, why: "Can wait on the owner for a plan, approval, model, fix or stuck recovery." },
    task: { yes: false, why: "Task progress and retries are handled by Ichor until the quest needs the owner." },
    leader: { yes: false, why: "Leader level and memory are background state." },
    tavern: { yes: false, why: "Tavern notes are background conversation among Leaders." },
    user: { yes: false, why: "User profile or presence never stops work." },
    room: { yes: false, why: "What is left of the rooms never stops work." },
    media: { yes: false, why: "Uploaded files never stop work on their own." },
    routine: { yes: false, why: "Nightly care runs and suggestions stand in chat; work does not stop." },
    habit: { yes: false, why: "Scheduled routines run on their own." },
    settings: { yes: true, why: "Rented server billing or missing key can block waiting quests." },
  } satisfies Record<Kind, RuleEntry>,

  notice: {
    stuck: { yes: false, why: "Chat mirror of a stuck quest; the quest itself creates the stuck need." },
    fix: { yes: false, why: "Chat mirror of a stuck-quest repair or question; the quest itself creates the stuck need." },
    wait: { yes: false, why: "Chat mirror of a quest wait; the quest itself creates any model or owner need." },
    asking: { yes: false, why: "Chat mirror of plan review; the quest itself creates the plan need." },
    push: { yes: false, why: "Chat mirror of ready-to-finish; the quest itself creates the ready need." },
    done: { yes: false, why: "Delivery notice; stands in chat." },
    cut: { yes: false, why: "Says that a quest was cut into smaller parts or the finished part goes live and the rest is the next quest; stands in chat." },
    late: { yes: false, why: "Says that a quest starts again smaller after its hour; stands in chat." },
    takeback: { yes: false, why: "Says that a quest broke the live page and was taken back; it is open again by itself." },
    "backs-ask": { yes: true, why: "Two in a row broke the live page, so nothing goes live by itself until the owner says so." },
    told: { yes: false, why: "Cross-workspace delivery notice; stands in chat." },
    waits: { yes: true, why: "Needs the owner when saved with asks:true and about for an owner-blocked note; otherwise waits on its own." },
    missed: { yes: false, why: "Chat notice for a failed note; the failed note itself creates the unread need." },
    "habit-bad": { yes: false, why: "Routine schedule notice; stands in chat." },
    "habit-often": { yes: false, why: "Routine frequency notice; stands in chat." },
    "habit-limit": { yes: false, why: "Routine count limit notice; stands in chat." },
    hops: { yes: false, why: "Hop-limit notice between Gods; stands in chat." },
    tell: { yes: false, why: "Message passed to another God; stands in chat." },
    suggest: { yes: false, why: "Nightly care suggestion; stands in chat." },
    "save-bad": { yes: false, why: "Malformed folder save notice; stands in chat." },
    "save-refused": { yes: false, why: "Refused folder save notice; stands in chat." },
    "read-failed": { yes: false, why: "Folder read failure notice; stands in chat." },
    "may-not": { yes: false, why: "Says that somebody may not do this; stands in chat." },
    unanswered: { yes: false, why: "Failed follow-up answer notice; stands in chat." },
    ask: { yes: false, why: "Conversation mirror of an open agent question; the quest itself creates the question need." },
    decide: { yes: false, why: "Refusal or status notice for an answer or decision; stands in conversation." },
    settled: { yes: false, why: "One-line report of a question the God answered from the owner's words, folder or memory; stands in conversation." },
  } satisfies Record<string, RuleEntry>,
} as const

const TITLE_MAX = 90
const BODY_MAX = 300
const ANSWER_MAX = 30

const NOTICE_PREFIXES = Object.keys(RULE.notice).sort((a, b) => b.length - a.length) as (keyof typeof RULE.notice)[]

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

function clipWord(text: string, max: number): string {
  const s = oneLine(text)
  if (!s || s.length <= max) return s
  if (max <= 1) return max === 1 ? "…" : ""
  const head = s.slice(0, max - 1)
  if (/\s/.test(s[max - 1]!)) return `${head.trimEnd()}…`
  const sp = head.lastIndexOf(" ")
  return `${(sp > 0 ? head.slice(0, sp) : head).trimEnd()}…`
}

function shortModel(raw: string, max = ANSWER_MAX): string {
  const s = oneLine(raw)
  if (!s) return "another model"
  const last = s.slice(s.lastIndexOf("/") + 1)
  const colon = last.lastIndexOf(":")
  const clean = colon > 0 ? `${last.slice(0, colon)} (${last.slice(colon + 1)})` : last
  return clipWord(clean, max)
}

function framedTitle(prefix: string, quote: string, suffix: string, max = TITLE_MAX): string {
  const q = oneLine(quote)
  const full = `${prefix}${q}${suffix}`
  if (full.length <= max) return full
  const room = max - prefix.length - suffix.length
  if (room >= 8) return `${prefix}${clipWord(q, room)}${suffix}`
  return clipWord(full, max)
}

function noticeEntry(id: string): RuleEntry | undefined {
  for (const p of NOTICE_PREFIXES) {
    if (id.startsWith(`${p}-`)) return RULE.notice[p]
  }
  return undefined
}

const CASE_STATES: ReadonlySet<QuestState> = new Set(["posted", "planning", "working", "judging", "pushing"])
type QuestNeedKind = "plan" | "ready" | "stuck" | "model" | "owner" | "question"

function questNeedKind(
  q: Pick<Quest, "state" | "wants"> & Partial<Pick<Quest, "events" | "questions" | "help">>,
  now = Date.now(),
): QuestNeedKind | undefined {
  if (q.state === "paused" || q.state === "delivered" || q.state === "stopped") return undefined
  if (RULE.questState[q.state].yes) {
    if (q.state === "asking") return "plan"
    if (q.state === "push?") return "ready"
    if (q.state === "stuck") {
      if (q.help && q.help.state !== "asked") return undefined
      return RULE.event.stuck.yes ? "stuck" : undefined
    }
  }
  if (q.wants) {
    return q.wants.models.some(m => m.until === undefined) ? "model" : undefined
  }
  if (CASE_STATES.has(q.state) && q.help?.case && q.help.state === "asked") {
    return "question"
  }
  const w = openWait({ events: q.events })
  if (w.open && w.cause && RULE.waitCause[w.cause].yes) return "owner"
  if (shownQuestions({ questions: q.questions }, now).length > 0) return "question"
  return undefined
}

const NEEDED = { plan: "go", ready: "push", stuck: "again", model: "model" } as const
/** Whether this quest waits for the one who looks: for the owner, or for a member only when they may do what it waits for. */
export function needsYou(
  q: Pick<Quest, "state" | "wants"> & Partial<Pick<Quest, "events" | "questions" | "help" | "may">>,
  now = Date.now(),
): boolean {
  const kind = questNeedKind(q, now)
  return kind !== undefined && (!q.may || (kind !== "owner" && kind !== "question" && can(q, NEEDED[kind])))
}

function personAt(q: Quest): number {
  let best = -1
  for (const e of q.events ?? []) {
    if (e.what === "go" || e.what === "added" || e.what === "resumed") {
      if (e.at > best) best = e.at
    }
  }
  return best >= 0 ? best : q.at
}

function questNeedAt(q: Quest, kind: QuestNeedKind, messageById?: Map<string, Message>): number {
  if (kind === "question") {
    if (CASE_STATES.has(q.state) && q.help?.case && q.help.state === "asked") {
      const msg = messageById?.get(`fix-${q.id}-${q.help.n}`)
      return msg?.at ?? q.help.case.since ?? q.at
    }
    const open = shownQuestions(q)
    if (open.length) return Math.min(...open.map(x => x.at))
    const msg = q.help ? messageById?.get(`fix-${q.id}-${q.help.n}`) : undefined
    return msg?.at ?? q.help?.case?.since ?? q.at
  }
  const events = q.events ?? []
  const want = kind === "plan" ? "planned" : kind === "ready" ? "passed" : kind === "stuck" ? "stuck" : "waits"
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.what === want) return events[i]!.at
  }
  return q.at
}

function openWaitAt(q: Quest): number {
  const events = q.events ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.what === "waits") return e.at
    if (e.what === "on" || e.what === "stopped" || e.what === "delivered" || e.what === "stuck") break
  }
  return q.at
}

function openWaitWhy(q: Quest): string {
  if (q.why) return q.why
  const events = q.events ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.what === "waits") return e.why ?? ""
    if (e.what === "on" || e.what === "stopped" || e.what === "delivered" || e.what === "stuck") break
  }
  return ""
}

function ownerWaitKind(q: Quest): string {
  const w = oneLine(openWaitWhy(q)).toLowerCase()
  const modelTier = w.match(/no model is chosen for the ([a-z]+)/)?.[1]
  if (w.includes("no model is chosen")) return modelTier ? `no-model/${modelTier}` : "no-model"
  if (w.includes("allows no server")) return "no-server"
  if (w.includes("disk is full")) return "disk"
  if (w.includes("renting is off") || w.includes("rented server cannot wake")) return "rent-off"
  if (/permission denied|authentication failed|could not read username|repository not found/.test(w)) return "git-access"
  return "other"
}

function ownerWaitTitle(ws: string, q: Quest): string {
  const reason = ownerWaitKind(q)
  const qt = oneLine(q.title) || "this work"
  if (reason === "no-model" || reason.startsWith("no-model/")) return framedTitle(`${ws}: choose a model for '`, qt, "'")
  if (reason === "no-server") return framedTitle(`${ws}: allow a server for '`, qt, "'")
  if (reason === "disk") return framedTitle(`${ws}: free disk space for '`, qt, "'")
  if (reason === "rent-off") return framedTitle(`${ws}: turn renting back on for '`, qt, "'")
  if (reason === "git-access") return framedTitle(`${ws}: fix project access for '`, qt, "'")
  return framedTitle(`${ws}: '`, qt, "' is waiting on you")
}

function questTitle(ws: string, q: Quest, kind: QuestNeedKind, live: boolean): string {
  const qt = oneLine(q.title) || "this work"
  if (kind === "plan") return framedTitle(`${ws}: may the team start '`, qt, "'?")
  if (kind === "ready") return live ? framedTitle(`${ws}: put '`, qt, "' live?") : framedTitle(`${ws}: add '`, qt, "' to the project?")
  if (kind === "stuck") return framedTitle(`${ws}: '`, qt, "' is stuck. Try again?")
  if (kind === "model") return framedTitle(`${ws}: which model goes on with '`, qt, "'?")
  if (kind === "question") {
    if (CASE_STATES.has(q.state) && q.help?.case && q.help.state === "asked") {
      const qText = oneLine(q.help.question ?? "")
      if (qText) return clipWord(`${ws}: ${qText}`, TITLE_MAX)
    }
    return framedTitle(`${ws}: question on '`, qt, "'")
  }
  return ownerWaitTitle(ws, q)
}

function moneyTitle(why: string): string {
  const w = oneLine(why).toLowerCase()
  if (w.includes("github does not know")) return "Ichor: GitHub does not know its key any more"
  if (w.includes("missing") || w.includes("still needs")) return "Ichor: rented servers need a missing key"
  if (w.includes("past due")) return "Ichor: rented server account is past due"
  if (w.includes("balance")) return "Ichor: rented server balance is too low"
  if (w.includes("month")) return "Ichor: monthly rented server limit reached"
  return "Ichor: rented servers need your attention"
}

function reasonWithoutNumbers(raw: string): string {
  const cleaned = raw.replace(/\d+(?:[.,]\d+)?/g, "").replace(/\s+/g, " ").trim().toLowerCase()
  return cleaned || "renting"
}

function utcMonth(ms: number): string {
  const d = new Date(Number.isFinite(ms) ? ms : 0)
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`
}

function questionParts(text: string): { head: string; rest: string } {
  const lines = text.split(/\r?\n/).map(l => l.trim()).filter(Boolean)
  if (!lines.length) return { head: "", rest: "" }

  type Segment = { text: string; lineIdx: number }
  const segments: Segment[] = []
  for (let i = 0; i < lines.length; i++) {
    const parts = lines[i]!.split(/(?<=[.!?])\s+|(?<=[。！？])\s*/).map(s => s.trim()).filter(Boolean)
    for (const part of parts) segments.push({ text: part, lineIdx: i })
  }

  let qIdx = -1
  for (let i = segments.length - 1; i >= 0; i--) {
    if (/[?？]["')\]»”’]*$/.test(segments[i]!.text)) {
      qIdx = i
      break
    }
  }
  if (qIdx >= 0) {
    const head = segments[qIdx]!.text
    const rest = segments.filter((_, i) => i !== qIdx).map(s => s.text).join(" ")
    return { head, rest }
  }
  return { head: lines[0]!, rest: lines.slice(1).join(" ") }
}

const inOrder = (a: Message, b: Message) => a.at - b.at || a.id.localeCompare(b.id)

export type OpenNeedsInput = {
  quests: readonly Quest[]
  tasks?: readonly Task[]
  messages: readonly Message[]
  projects: readonly Project[]
  users: readonly User[]
  settings?: Settings
  /** Somebody who is not the owner: then only what waits for them, their own wishes and what the God asks them. */
  member?: string
}

/**
 * All open items that currently need the owner, or with `member` that one, oldest first.
 * Excludes archived workspaces, and what the God asks a member. Reads every yes/no decision from RULE.
 */
export function openNeeds(x: OpenNeedsInput): Need[] {
  const out: Need[] = []
  const projectById = new Map(x.projects.map(p => [p.id, p]))
  const userById = new Map(x.users.map(u => [u.id, u]))
  const messageById = new Map(x.messages.map(m => [m.id, m]))
  const tasks = x.tasks ?? []

  const isArchivedPlace = (projectId: string) => Boolean(projectById.get(projectId)?.archived)
  const isOwnerUser = (by?: string) => !by || by === "owner" || userById.get(by)?.role === "owner"
  const isPerson = (m: Message) =>
    m.from === "you" && !m.wake && !m.habit && !m.back && !(m.by && projectById.has(m.by))
  const wsName = (projectId: string) => oneLine(projectById.get(projectId)?.name ?? "") || "Ichor"

  // 1. Quests: plan, ready, stuck, model, owner
  const roomWaitQuestAts: number[] = []
  const roomWaitOf = new Map<string, number>()
  const titleMaps = new Map<string, Map<number, string>>()
  for (const q of x.quests) {
    let byN = titleMaps.get(q.project)
    if (!byN) { byN = new Map(); titleMaps.set(q.project, byN) }
    byN.set(q.n, q.title)
  }
  if (RULE.doc.quest.yes) {
    const tasksByQuest = new Map<string, Task[]>()
    for (const t of tasks) {
      const list = tasksByQuest.get(t.quest)
      if (list) list.push(t)
      else tasksByQuest.set(t.quest, [t])
    }

    for (const q of x.quests) {
      if (isArchivedPlace(q.project)) continue
      if (q.state !== "paused" && q.state !== "delivered" && q.state !== "stopped") {
        const ow = openWait(q)
        if (ow.open && ow.cause === "room") {
          roomWaitQuestAts.push(openWaitAt(q))
          roomWaitOf.set(q.project, Math.min(roomWaitOf.get(q.project) ?? Infinity, openWaitAt(q)))
        }
      }

      const kind = questNeedKind(q)
      if (!kind || !needsYou(q) || (x.member && kind === "question")) continue
      const p = projectById.get(q.project)
      const ws = wsName(q.project)
      const qTasks = tasksByQuest.get(q.id) ?? []
      const byN = titleMaps.get(q.project)
      const st = say(q, qTasks, {
        ask: p?.push === "ask",
        live: !!p?.live,
        archived: !!p?.archived,
        title: n => byN?.get(n),
      })
      const detail = kind === "model" && q.wants
        ? `${q.wants.tier}/${q.wants.model}`
        : kind === "owner"
          ? ownerWaitKind(q)
          : kind === "question"
            ? (CASE_STATES.has(q.state) && q.help?.case && q.help.state === "asked"
              ? String(q.help.n)
              : shownQuestions(q).map(x => x.id).join(","))
            : ""
      const key = `${q.id}:${kind}:${detail}:${personAt(q)}`
      const title = questTitle(ws, q, kind, !!p?.live)
      const bodyRaw = kind === "plan"
        ? (oneLine(q.plan?.summary ?? "") || st.now)
        : kind === "ready"
          ? (oneLine(q.built ?? "") || st.now)
          : kind === "owner"
            ? `${st.now} ${st.you}`
            : kind === "question"
              ? (CASE_STATES.has(q.state) && q.help?.case && q.help.state === "asked"
                ? (oneLine(q.help.question ?? "") || st.now)
                : (oneLine(shownQuestions(q)[0]?.parts[0]?.text ?? "") || st.now))
              : st.now
      const body = clipWord(bodyRaw, BODY_MAX)
      const url = `/#w/${q.project}/quest/${q.id}`
      const answers: NeedAnswer[] = kind === "stuck"
        ? [{ label: "Try again", do: "again" }]
        : kind === "model" && q.wants
          ? q.wants.models
            .filter(m => m.until === undefined)
            .slice(0, 2)
            .map(m => ({ label: shortModel(m.model, ANSWER_MAX), do: "model" as const, text: m.model }))
          : []
      out.push({
        key,
        kind,
        at: questNeedAt(q, kind, messageById),
        project: q.project,
        quest: q.id,
        title,
        body,
        url,
        answers,
      })
    }
  }

  // 2. Money: rented servers need owner action while renting is on, not halted, and a quest waits for a server
  if (!x.member && RULE.doc.settings.yes && x.settings?.rent.on && !x.settings.rent_state?.halted && x.settings.rent_state?.owner === true && roomWaitQuestAts.length > 0) {
    const rs = x.settings.rent_state
    const why = oneLine(rs.why ?? "")
    const period = rs.since !== undefined ? String(rs.since) : utcMonth(rs.at)
    const key = `money:${reasonWithoutNumbers(why)}:${period}`
    const at = Math.min(...roomWaitQuestAts)
    out.push({
      key,
      kind: "money",
      at,
      title: clipWord(moneyTitle(why), TITLE_MAX),
      body: clipWord(rentWaitSentence(why, { owner: true }), BODY_MAX),
      url: "/#servers",
      answers: [],
    })
  }

  // The same for one workspace: its own limit of a month, or its own key that Agent 37 refuses.
  if (!x.member && RULE.doc.settings.yes && x.settings?.rent.on && !x.settings.rent_state?.halted) {
    for (const [project, at] of roomWaitOf) {
      const s = x.settings.rents?.[project]?.state
      if (!s?.owner) continue
      const name = projectById.get(project)?.name ?? "Workspace"
      out.push({
        key: `money:${project}:${reasonWithoutNumbers(oneLine(s.why ?? ""))}:${s.since ?? utcMonth(s.at)}`,
        kind: "money",
        at,
        title: clipWord(s.limit === "month" || /month/i.test(s.why ?? "") ? `${name}: its limit for rented machines this month is reached` : /key/i.test(s.why ?? "") ? `${name}: Agent 37 refuses its key` : `${name}: rented machines need your attention`, TITLE_MAX),
        body: clipWord(oneLine(s.why ?? ""), BODY_MAX),
        url: `/#w/${project}/setup`,
        answers: [],
      })
    }
  }

  // 3. Messages: open God questions (asks === true) and unread notes (failed open notes + owner waits with about)
  if (RULE.doc.message.yes && x.messages.length > 0) {
    // Group person messages per chat in chronological order for fast settling & last-person checks.
    const personByChat = new Map<string, Message[]>()
    for (const m of x.messages) {
      if (!isPerson(m)) continue
      const ck = m.project
      const list = personByChat.get(ck)
      if (list) list.push(m)
      else personByChat.set(ck, [m])
    }
    for (const list of personByChat.values()) list.sort(inOrder)

    const emittedNotes = new Set<string>()
    const waitsByNote = new Map<string, { firstAt: number; latest: Message }>()

    for (const m of x.messages) {
      if (isArchivedPlace(m.project)) continue

      // Unread failed person note
      if (isPerson(m) && m.note === "open" && m.state === "failed") {
        if (x.member && m.by !== x.member) continue
        const ws = wsName(m.project), whose = x.member || isOwnerUser(m.by) ? "your message" : "a message"
        const url = `/#w/${m.project}/chat/${m.id}`
        emittedNotes.add(m.id)
        out.push({
          key: `note:${m.id}`,
          kind: "unread",
          at: m.at,
          project: m.project,
          message: m.id,
          title: clipWord(`${ws}: could not read ${whose}`, TITLE_MAX),
          body: clipWord(m.text, BODY_MAX),
          url,
          answers: [],
        })
        continue
      }

      if (m.from !== "god" || m.asks !== true || m.suggest || m.question) continue
      const ruleNotice = noticeEntry(m.id)
      if (ruleNotice && !ruleNotice.yes) continue

      // Unread owner wait about an open note
      if (m.about) {
        if (x.member) continue
        const target = messageById.get(m.about)
        if (!target || target.note !== "open" || target.state === "failed") continue
        if (isArchivedPlace(target.project)) continue
        const prev = waitsByNote.get(m.about)
        if (!prev) {
          waitsByNote.set(m.about, { firstAt: m.at, latest: m })
        } else {
          const firstAt = Math.min(prev.firstAt, m.at)
          const latest = inOrder(prev.latest, m) <= 0 ? m : prev.latest
          waitsByNote.set(m.about, { firstAt, latest })
        }
        continue
      }

      // Open God question
      const chatPeople = personByChat.get(m.project) ?? []
      // What the God asks a member waits for that member. What it asks the owner is answered only by the owner.
      const to = m.to && !isOwnerUser(m.to) ? m.to : undefined
      if (to !== x.member) continue
      if (chatPeople.some(o => o.at > m.at && (to ? o.by === to : isOwnerUser(o.by)))) continue

      const ws = wsName(m.project)
      const parsed = parseBlocks(m.text, { brackets: true })
      const hasBlocks = parsed.some(b => b.kind !== "text")
      let head: string, bodyText: string
      if (!hasBlocks) {
        const parts = questionParts(m.text)
        head = parts.head
        bodyText = parts.rest || m.text
      } else {
        const textOnly = parsed.filter(b => b.kind === "text").map(b => b.text).join("\n")
        head = questionParts(textOnly).head
        const plainAll = plain(m.text, {
          brackets: true,
          questTitle: n => titleMaps.get(m.project)?.get(n),
          workspace: ws,
        })
        const trimmed = head && plainAll.startsWith(head) ? plainAll.slice(head.length).trim() : plainAll
        bodyText = trimmed || plainAll
      }
      const title = clipWord(head ? `${ws}: ${head}` : `${ws}: question for you`, TITLE_MAX)
      const body = clipWord(bodyText, BODY_MAX)
      const url = `/#w/${m.project}/chat/${m.id}`
      const answers: NeedAnswer[] = [...new Set(
        (m.answers ?? []).map(a => clipWord(a, ANSWER_MAX)).filter(Boolean),
      )].slice(0, 2).map(a => ({ label: a, do: "say" as const, text: a }))

      out.push({
        key: `ask:${m.id}`,
        kind: "question",
        at: m.at,
        project: m.project,
        message: m.id,
        title,
        body,
        url,
        answers,
      })
    }

    for (const [noteId, { firstAt, latest }] of waitsByNote) {
      if (emittedNotes.has(noteId)) continue
      const ws = wsName(latest.project)
      const url = `/#w/${latest.project}/chat/${latest.id}`
      out.push({
        key: `note:${noteId}`,
        kind: "unread",
        at: firstAt,
        project: latest.project,
        message: latest.id,
        title: clipWord(`${ws}: cannot read your message yet`, TITLE_MAX),
        body: clipWord(latest.text, BODY_MAX),
        url,
        answers: [],
      })
    }
  }

  out.sort((a, b) => a.at - b.at || a.key.localeCompare(b.key))
  return out
}
