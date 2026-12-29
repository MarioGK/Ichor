/**
 * Pure rule for what needs the owner: work stands still until the owner answers, decides or repairs.
 * No store, no DOM; usable on the server and in the browser. Used by the page, icon badge, notifications and inbox.
 */
import { secretQuestion } from "./ask-risk.ts"
import { parseBlocks, plain } from "./blocks.ts"
import { citePreview } from "./cite.ts"
import { awaitingLink } from "./pending-link.ts"
import { questionVersion } from "./question-version.ts"
import { isRecoveryReviewWait, recoveryTaskNumber } from "./recovery-hold.ts"
import { godChoices } from "./quick-answer.ts"
import { can } from "./rights.ts"
import { moneyTitle, oneLine, questionParts, reasonWithoutNumbers, utcMonth } from "./needs-words.ts"
import { openWait, rentWaitSentence, say, shownQuestions, whoLabel } from "./status.ts"
import type { Message, Project, Quest, QuestState, Question, Settings, Task, User } from "./types.ts"
import { type RuleEntry, RULE } from "./need-rules.ts"

export { type RuleEntry, RULE } from "./need-rules.ts"

export type NeedKind = "plan" | "ready" | "stuck" | "model" | "owner" | "money" | "question" | "unread"
export type NeedAnswer = { label: string; do: "model" | "again" | "say"; text?: string }
export type Need = {
  key: string
  kind: NeedKind
  at: number
  project?: string
  quest?: string
  message?: string
  question?: string
  title: string
  body: string
  url: string
  answers: NeedAnswer[]
  version?: string
  options?: Message["options"]
  multi?: boolean
}

export const inInbox = (n: Need) => n.kind === "question" && n.url.startsWith("/#inbox/")
const inboxUrl = (id: string) => `/#inbox/${encodeURIComponent(id)}`

export function settlesAsk(answer: Message, ask: Message, byId: ReadonlyMap<string, Message>): boolean {
  if (answer.project !== ask.project) return false
  // Private requests never use the shared project-answer receipt or implicit chat settlement.
  if (ask.notice) {
    return ask.notice.kind === "request" && answer.from === "you" && !answer.projectAnswerTo
      && !answer.hops && !answer.other && answer.at > ask.at && answer.re?.from === "god"
      && answer.re.message === ask.id && (answer.re.project === undefined || answer.re.project === ask.project)
  }
  if (answer.projectAnswerTo) return answer.projectAnswerTo === ask.id
  if (answer.at <= ask.at) return false
  const ref = answer.re?.message
  if (answer.re?.project && answer.re.project !== ask.project) return false
  if (!ref || ref === ask.id) return true
  const other = byId.get(ref)
  if (other && other.project !== ask.project) return false
  return other?.from !== "god" || other.asks !== true
}

const TITLE_MAX = 90
const BODY_MAX = 300
const ANSWER_MAX = 30
const NOTICE_PREFIXES = Object.keys(RULE.notice).sort((a, b) => b.length - a.length) as (keyof typeof RULE.notice)[]


function clipWord(text: string, max: number): string {
  const s = oneLine(text)
  if (!s || s.length <= max) return s
  if (max <= 1) return max === 1 ? "…" : ""
  const head = s.slice(0, max - 1)
  if (/\s/.test(s[max - 1]!)) return `${head.trimEnd()}…`
  const sp = head.lastIndexOf(" ")
  return `${(sp > 0 ? head.slice(0, sp) : head).trimEnd()}…`
}

function agentNeed(q: Quest, question: Question, ws: string): Need {
  const parts = question.parts
  const full = oneLine(`${ws}: ${parts[0]?.text ?? ""}`)
  const title = clipWord(full, TITLE_MAX)
  const detail = parts.length > 1
    ? parts.map((part, i) => `${i + 1}. ${part.text}`).join(" ")
    : title !== full ? parts[0]?.text : ""
  const source = clipWord(`${whoLabel(question.who, question.task)} asks for '${q.title}'.`, BODY_MAX)
  const prefix = detail && clipWord(detail, BODY_MAX - source.length - 1)
  return {
    key: `${q.id}:question:${question.id}`,
    kind: "question",
    at: question.at,
    project: q.project,
    quest: q.id,
    question: question.id,
    title,
    body: prefix ? `${prefix} ${source}` : source,
    url: inboxUrl(question.id),
    answers: [],
  }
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

function behindStoppedNums(q: Pick<Quest, "state"> & Partial<Pick<Quest, "anyway" | "behind" | "behindStopped">>): number[] {
  if (q.state !== "planning" && q.state !== "working") return []
  if (q.anyway || !q.behind?.length || !q.behindStopped?.length) return []
  const behindSet = new Set(q.behind)
  return [...new Set(q.behindStopped)].filter(n => Number.isFinite(n) && behindSet.has(n)).sort((a, b) => a - b)
}

export function questNeedKind(
  q: Pick<Quest, "state" | "wants"> & Partial<Pick<Quest, "events" | "anyway" | "behind" | "behindStopped" | "questions" | "help">>,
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
  if (behindStoppedNums(q).length) return "owner"
  const w = openWait({ events: q.events })
  if (w.open && w.cause && RULE.waitCause[w.cause].yes) return "owner"
  if (shownQuestions({ questions: q.questions }, now).length > 0) return "question"
  return undefined
}

const NEEDED = { plan: "go", ready: "push", stuck: "again", model: "model" } as const
/** Whether this quest waits for the one who looks: for the owner, or for a member only when they may do what it waits for. */
export function needsYou(
  q: Pick<Quest, "state" | "wants"> & Partial<Pick<Quest, "events" | "anyway" | "behind" | "behindStopped" | "questions" | "help" | "may">>,
  now = Date.now(),
): boolean {
  const kind = questNeedKind(q, now)
  if (!kind || !q.may) return !!kind
  if (kind === "question") return shownQuestions(q, now).length > 0
  return kind !== "owner" && can(q, NEEDED[kind])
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
    const msg = q.help ? messageById?.get(`fix-${q.id}-${q.help.n}`) : undefined
    return (msg?.project === q.project ? msg.at : undefined) ?? q.help?.case?.since ?? q.at
  }
  const want = kind === "plan" ? "planned" : kind === "ready" ? "passed" : kind === "stuck" ? "stuck" : "waits"
  return q.events?.findLast(e => e.what === want)?.at ?? q.at
}

// Only an explicit end (as in openWait) proves time spent clear. Retries keep the last return marker.
function ownerCycle(q: Quest): string {
  let owner = false, cycle = ""
  let ended: number | undefined
  for (const e of q.events ?? []) {
    if (e.what === "waits") {
      // A change of cause continues the same wait until it explicitly ends.
      if (e.cause !== "owner") continue
      owner = true
      if (ended !== undefined && e.at - ended >= 8 * 60 * 60_000) cycle = `:${e.at}`
      ended = undefined
    } else if (e.what === "on" || e.what === "stopped" || e.what === "delivered" || e.what === "stuck" || e.what === "large") {
      if (owner) ended = e.at
      owner = false
    }
  }
  return cycle
}

export function ownerWaitKind(q: Quest): string {
  const stopped = behindStoppedNums(q)
  if (stopped.length) return `behind-stopped/${stopped.join(",")}`
  const raw = oneLine(q.why || q.events?.findLast(e => e.what === "waits")?.why || "")
  if (isRecoveryReviewWait(raw)) {
    const taskN = recoveryTaskNumber(raw)
    return taskN ? `recovery-hold/${taskN}` : "recovery-hold"
  }
  const w = raw.toLowerCase()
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
  if (reason.startsWith("behind-stopped/")) return framedTitle(`${ws}: '`, qt, "' waits on a stopped quest")
  if (reason === "recovery-hold" || reason.startsWith("recovery-hold/")) {
    const taskN = reason.startsWith("recovery-hold/") ? reason.slice("recovery-hold/".length) : ""
    return framedTitle(`${ws}: review recovery for '`, qt, taskN ? `' (task ${taskN})` : "'")
  }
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
  if (kind === "ready") return live ? framedTitle(`${ws}: put '`, qt, "' live?") : framedTitle(`${ws}: update the repository for '`, qt, "'?")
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

  const isArchivedPlace = (projectId: string) => !projectById.has(projectId) || Boolean(projectById.get(projectId)?.archived)
  const isOwnerUser = (by?: string) => !by || by === "owner" || userById.get(by)?.role === "owner"
  const isPerson = (m: Message) =>
    m.from === "you" && !m.wake && !m.habit && !m.todo && !m.back && !(m.by && projectById.has(m.by))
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
      const place = projectById.get(q.project)
      if (isArchivedPlace(q.project) || (x.member && !place)) continue
      if (q.state !== "paused" && q.state !== "delivered" && q.state !== "stopped") {
        if (!x.member || (place?.projectOwner && q.may)) {
          for (const question of shownQuestions(q)) out.push(agentNeed(q, question, wsName(q.project)))
        }
        const ow = openWait(q)
        if (ow.open && ow.cause === "room") {
          const at = q.events?.findLast(e => e.what === "waits")?.at ?? q.at
          roomWaitQuestAts.push(at)
          roomWaitOf.set(q.project, Math.min(roomWaitOf.get(q.project) ?? Infinity, at))
        }
      }

      const kind = questNeedKind(q)
      if (!kind || !needsYou(q)) continue
      if (x.member && (!q.may || kind === "question" || kind === "owner" || (kind === "ready" && !place?.projectOwner))) continue
      const isHelpCase = kind === "question" && CASE_STATES.has(q.state) && !!q.help?.case && q.help.state === "asked"
      const url = `/#w/${q.project}/quest/${q.id}`
      if (kind === "question" && !isHelpCase) continue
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
      const title = questTitle(ws, q, kind, !!p?.live)
      const detail = kind === "model" && q.wants
        ? `${q.wants.tier}/${q.wants.model}`
        : kind === "owner"
          ? ownerWaitKind(q)
          : isHelpCase
            ? String(q.help?.n ?? "")
            : ""
      const cycle = kind === "owner" && !detail.startsWith("behind-stopped/") ? ownerCycle(q) : ""
      const key = `${q.id}:${kind}:${detail}:${personAt(q)}${cycle}`
      const bodyRaw = kind === "plan"
        ? (oneLine(q.plan?.summary ?? "") || st.now)
        : kind === "ready"
          ? (oneLine(q.built ?? "") || st.now)
          : kind === "owner"
            ? `${st.now} ${st.you}`
            : isHelpCase
              ? (oneLine(q.help?.question ?? "") || st.now)
              : st.now
      const body = kind === "owner" && (isRecoveryReviewWait(q.why) || isRecoveryReviewWait(st.now)) && st.you
        ? (() => {
            const youText = clipWord(st.you, BODY_MAX)
            const room = BODY_MAX - youText.length - 1
            if (room <= 0) return youText
            const nowText = clipWord(st.now, room)
            return nowText ? `${nowText} ${youText}` : youText
          })()
        : clipWord(bodyRaw, BODY_MAX)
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
    for (const m of messageById.values()) {
      const status = messageById.get("status-" + m.id)
      if (m.notice || !isPerson(m) || (!m.projectAnswerTo && status?.project === m.project && status.from === "god")) continue
      const ck = m.project
      const list = personByChat.get(ck)
      if (list) list.push(m)
      else personByChat.set(ck, [m])
    }
    for (const list of personByChat.values()) list.sort(inOrder)

    const emittedNotes = new Set<string>()
    const waitsByNote = new Map<string, { firstAt: number; latest: Message }>()

    for (const m of messageById.values()) {
      if (isArchivedPlace(m.project)) continue
      if (x.member && (m.ownerOnly || !projectById.has(m.project))) continue
      if (m.notice && (m.from !== "god" || m.ownerOnly !== true || m.notice.kind !== "request"
        || m.asks !== true || m.to || m.about || m.other)) continue

      // The God read a complete wish. Linking it to saved work is a technical task.
      if (awaitingLink(m)) continue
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
          body: clipWord(m.text || citePreview(m.cites, BODY_MAX), BODY_MAX),
          url,
          answers: [],
        })
        continue
      }

      if (m.from !== "god" || m.asks !== true || m.suggest || m.todos || m.question) continue
      const ruleNotice = noticeEntry(m.id)
      if (ruleNotice && !ruleNotice.yes) continue

      // Unread owner wait about an open note
      if (m.about) {
        if (x.member) continue
        const target = messageById.get(m.about)
        if (!target || target.project !== m.project || target.note !== "open" || target.state === "failed") continue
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

      // Start fresh retires ordinary questions, while open notes above still need attention.
      const fresh = projectById.get(m.project)?.fresh?.at(-1)?.at
      if (fresh !== undefined && m.at < fresh) continue
      const chatPeople = personByChat.get(m.project) ?? []
      // What the God asks a member waits for that member. A scoped answer remains accepted across role changes.
      const to = m.to && !isOwnerUser(m.to) ? m.to : undefined
      if (to ? to !== x.member : x.member && !projectById.get(m.project)?.projectOwner) continue
      if (chatPeople.some(o => settlesAsk(o, m, messageById) && (to ? o.by === to : o.projectAnswerTo === m.id || isOwnerUser(o.by)))) continue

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
      const url = x.member && to ? `/#w/${m.project}/chat/${m.id}` : inboxUrl(m.id)
      const secret = secretQuestion({ about: "other", parts: [{ text: m.text, choices: m.answers ?? [] }] })
      const { answers: labels, options, multi } = secret ? {} : godChoices(m.text, m, !m.notice && !m.question)
      const answers = (labels ?? []).map((label): NeedAnswer => ({ label, do: "say", text: label }))

      out.push({
        key: `ask:${m.id}`, kind: "question", at: m.at, project: m.project, message: m.id,
        ...(answers.length > 2 || options || multi ? { version: questionVersion(m) } : {}),
        title, body, url, answers, ...(options && { options }), ...(multi && { multi }),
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
