import { adminPrompt } from "./admin-prompt.ts"
import { choiceInstructions } from "../question-prompt.ts"
import { localReference } from "../conversation-target.ts"
import { talkHints } from "./talk-first.ts"
import { validSource } from "./targets.ts"
import { todoReview, todoScope } from "./todo-review.ts"
import { modelList } from "../catalog.ts"
import { formatCites } from "../cite.ts"
import { PRIORITY_RULE, projectFirstAuthor } from "./quest-priority.ts"
import { CHAT_RULE, questContext } from "./quest-chat.ts"
import { DELETE_RULE } from "./delete-quest.ts"
import { noticePrompt } from "./notice-prompt.ts"
import { decidePromptData, isOwnerTurn } from "../decide.ts"
import { defaultZone } from "../habits.ts"
import * as home from "../home.ts"
import { rolesLine } from "../note-author.ts"
import { memberCite, onlyOf, ownerOnlyMessage, publicQuest, replyTitle, safeQuestTitle } from "../member.ts"
import { allowedFor } from "../models.ts"
import * as prompts from "../prompts.ts"
import { formatWorkspaceRepos, isMultiRepo } from "../repos.ts"
import { proofLine } from "../proven.ts"
import { exact, snippet } from "../reply.ts"
import { nearLines, refinementStage } from "../same.ts"
import { ensureDefaults } from "../schedules.ts"
import { line as statusLine, say, stateWord } from "../status.ts"
import { all, get } from "../store.ts"
import { formatWakeNote } from "../stuck.ts"
import { rulesOf } from "../taught.ts"
import { fitting, teachText } from "../teach.ts"
import { buildTodoState, todoClock } from "../todos.ts"
import { formatNowWithZone } from "../todowords.ts"
import type { AbilityKey, Message, Project, Quest, RunTold, TeachRule } from "../types.ts"
import { sayWhen } from "../when.ts"
import {
  aboutQuestOf,
  canChangeSchedules,
  freshAt,
  guest,
  inOrder,
  isShared,
  noSavePromptLine,
  ofMembers,
  project,
  readForbiddenWhy,
  replyOrigin,
  SCHEDULE_NAMES,
  shortHash,
  tag,
  who,
  type BuiltTurn,
  type Note,
  type TurnCarry,
} from "./shared.ts"

function addSchedulesToRoutines(routineMap: Record<string, string>) {
  for (const s of ensureDefaults()) {
    routineMap[`schedule:${s.id}`] = `Schedule ${s.id} (${SCHEDULE_NAMES[s.id]}): ${sayWhen(s.when)} (${s.tz}, ${s.on ? "on" : "off"})`
  }
}

export function formatNote(p: Project, m: Note, wakeDir?: string): string {
  if (m.project !== p.id || (guest(m) && !validSource(p, m))) return "Unavailable message"
  const aq = m.wake ? undefined : aboutQuestOf(p, m)
  const rule = aq && refinementStage(aq) === "open"
    ? "; same topic: steer add; a topic of its own: new quest in quests[]"
    : ""
  const aboutLabel = aq ? ` (addition to quest ${aq.n}, "${guest(m) ? safeQuestTitle(aq) : aq.title}"${rule})` : ""
  const body = m.wake ? formatWakeNote(m, wakeDir, p.id) : m.text
  const head = `[${tag(m.id)}] ${who(m)}${aboutLabel}:${body ? ` ${body.replaceAll("\n", "\n    ")}` : ""}${m.media ? ` (with ${m.media.length} file${m.media.length > 1 ? "s" : ""}, media: ${m.media.join(", ")})` : ""}${m.missed ? " (you left this one out before: deal with it now)" : ""}`
  if (m.wake || (!m.re && !m.cites?.length)) return head
  const lines = [head]
  if (m.re) {
    const o = replyOrigin(p, m.re, guest(m))
    lines.push(`    Replying to (quoted, not a new wish) — ${o.who}${o.when ? `, ${o.when}` : ""}:`)
    const quoted = exact(o.rawText)
    if (quoted) lines.push(`    > ${quoted.replaceAll("\n", "\n    > ")}`)
    const offered = m.re.message ? get("message", m.re.message) : undefined
    if (offered?.project === p.id && offered.from === "god" && offered.asks && offered.answers?.length)
      lines.push(`    Choices offered: ${offered.answers.join("; ")}`)
    if (o.fileNames.length) lines.push(`    Quoted files: ${o.fileNames.join(", ")}`)
    if (!m.questChat && o.origQuest) lines.push("    Steer that quest or answer; a new quest only when they clearly ask for something separate.")
  }
  if (m.cites?.length) {
    const cites = m.cites.filter(c => localReference(p.id, c))
    lines.push(formatCites(guest(m) ? cites.map(memberCite) : cites, { indent: "    " }))
  }
  // Their own words stay as they are; what they reply to or cite may name what they do not see.
  return guest(m) ? [head, ...onlyOf(p, lines.slice(1))].join("\n") : lines.join("\n")
}

export function formatNotes(p: Project, notes: Note[], wakeDir?: string): string[] {
  return notes.map(m => formatNote(p, m, wakeDir))
}

function questEntries(p: Project, scope: ReturnType<typeof todoScope>) {
  const publicOnly = scope !== "private"
  const showCampaigns = scope !== "none"
  const mine = all("quest").filter(q => q.project === p.id).sort((a, b) => b.n - a.n)
  const ended = (q: Quest) => q.state === "delivered" || q.state === "stopped"
  const oneLine = (s?: string) => s?.replace(/\s+/g, " ").trim().slice(0, 200) ?? ""
  const open = mine.filter(q => !ended(q))
  const hasOpen = open.length > 0
  const byN = new Map(mine.map(q => [q.n, publicOnly ? safeQuestTitle(q) : q.title]))
  const campaignTotals = new Map<string, number>()
  if (showCampaigns) {
    for (const q of mine) {
      if (q.campaign?.id) campaignTotals.set(q.campaign.id, (campaignTotals.get(q.campaign.id) ?? 0) + 1)
    }
  }
  const tasksByQuest = Map.groupBy(all("task"), t => t.quest)
  const list = [...open.slice(0, 40), ...mine.filter(ended).slice(0, 6)]
    .map(q => {
      const tasks = tasksByQuest.get(q.id) ?? []
      const status = statusLine(say(publicOnly ? publicQuest(q) : q, tasks, {
        ask: p.push === "ask",
        live: !!p.live,
        archived: !!p.archived,
        title: n => byN.get(n),
      }))
      const detail = q.state === "asking" ? oneLine(q.plan?.summary)
        : ["push?", "going", "delivered"].includes(q.state) ? oneLine(q.built) : ""
      const proof = ["delivered", "going", "push?", "judging"].includes(q.state)
        ? proofLine(q, tasks)
        : ""
      const suggests = q.report?.suggests.map((s, i) => `${i + 1}. ${s.title.slice(0, 60)}${s.quest ? ` (quest ${s.quest})` : ""}`).join("; ")
      const camp = showCampaigns && q.campaign?.id
        ? ` [${q.campaign.name} ${q.campaign.order} of ${Math.max(q.campaign.order, campaignTotals.get(q.campaign.id) ?? 1)}]`
        : ""
      const priority = publicOnly ? "" : ` [priority ${q.priority ?? "normal"}${q.priorityReason ? " — " + q.priorityReason : ""}]`
      return { n: String(q.n), line: `${q.n}. ${byN.get(q.n)}${camp}: ${stateWord(q.state)} (${status})${detail ? ` — ${detail}` : ""}${suggests ? ` — suggests: ${suggests}` : proof ? ` — ${proof}` : ""}${priority}` }
    })
  return { hasOpen, open, list }
}

function reHint(p: Project, m: Message, member: boolean): string {
  if (!m.re || !localReference(p.id, m.re)) return ""
  let target: string
  if (m.re.quest) {
    const q = get("quest", m.re.quest)
    target = q && q.project === p.id ? `quest ${q.n}` : "a quest"
  } else if (m.re.from === "god") {
    target = m.re.project && m.re.project !== p.id ? `The God of ${project(m.re.project)?.name ?? "another workspace"}` : "You"
  } else {
    target = get("user", m.re.by ?? "")?.name || (m.re.by && project(m.re.by) ? `The God of ${project(m.re.by)!.name}` : "Person")
  }
  const bit = snippet(member && m.re.quest ? replyTitle(m.re.quest, m.re.text) : m.re.text, 60)
  return ` (re ${target}${bit ? `: "${bit}"` : m.re.files ? ` [${m.re.files} file${m.re.files > 1 ? "s" : ""}]` : ""})`
}

function citeHint(m: Message, member: boolean): string {
  if (!m.cites?.length || !localReference(m.project, m.cites[0]!)) return ""
  const first = member ? memberCite(m.cites[0]!) : m.cites[0]!
  const bit = snippet(first.text, 50)
  const extra = m.cites.length > 1 ? ` +${m.cites.length - 1} more` : ""
  return ` (cited ${first.where}${bit ? `: "${bit}"` : ""}${extra})`
}

/** Whether the God's own answer was made in its thread for members. */
function answeredMembers(m: Message): boolean {
  const note = /^reply-(.+)-\d+$/.exec(m.id)?.[1]
  const first = note ? get("message", note) : undefined
  return first?.project === m.project && guest(first)
}
/** The last lines of the chat. In a turn for members without what only the owner may read. With `after`, only what others wrote since, not what this thread knows already. */
function chatOf(p: Project, theirs: boolean, notes: Note[], after?: number) {
  const from = freshAt(p), shared = isShared(p)
  const privateList = todoScope(p, notes) === "private"
  const list = all("message")
    .filter(m => m.questChat === notes[0]?.questChat && !m.wake && !m.todos && m.project === p.id && m.at >= from && (privateList || !ownerOnlyMessage(m)) && !notes.some(n => n.id === m.id)
      && !m.id.startsWith("status-") && !(m.from === "you" && get("message", "status-" + m.id)?.from === "god")
      && (m.note !== "open" || (!m.questChat && shared && guest(m) !== theirs))
      && (!theirs || (!m.other && !m.suggest))
      && (after === undefined || (m.at > after && !m.quest && (m.from === "god" ? answeredMembers(m) !== theirs : guest(m) !== theirs))))
    .sort(inOrder).slice(-30)
  return { lines: list.map(m => `${who(m)}${reHint(p, m, theirs)}${citeHint(m, theirs)}: ${m.text.slice(0, 1_000)}`).map(l => theirs ? onlyOf(p, l) : l), last: Math.max(after ?? 0, list.at(-1)?.at ?? 0, ...notes.map(m => m.at)) }
}

function formatTurnCarry(carry: TurnCarry | undefined): string {
  if (!carry) return ""
  const parts: string[] = []
  if (carry.toolAsks) parts.push('Your question tool cannot reach the owner. Recheck context and prior answers in scope. Only if human input is still required, use the God JSON reply with asks:true and answers for the Inbox. Do not use any question or approval tool. ' + choiceInstructions("answers"))
  if (carry.done) parts.push(`Already done (do not repeat these):\n${carry.done}`)
  if (carry.refused?.length) {
    parts.push(`Not saved:\n${carry.refused.map(r => `- ${r.path || "(missing path)"}: ${r.error}`).join("\n")}`)
  }
  if (carry.readContents !== undefined) {
    const head = carry.readLast
      ? "Requested files from the folder (last read for these notes; now answer and close every open note):"
      : "Requested files from the folder:"
    parts.push(`${head}\n${carry.readContents}`)
  }
  if (carry.cutForm) {
    parts.push(prompts.CUT_FORM)
  }
  if (carry.readStopped) {
    parts.push(`No more folder reads are left for these notes (${carry.readStopped}). Answer from what you already have.`)
  }
  if (carry.saveStopped) {
    parts.push('No more folder saves are allowed for these notes. Do not include "save".')
  } else if (carry.fixableSave) {
    parts.push('Fix only what was not saved (add "replaces":"<old path>" when moving a refused path) or reply without claiming it was saved.')
  }
  if (carry.near?.length) parts.push(`Not done yet:\n${carry.near.map(w => `- ${w}`).join("\n")}`)
  else if (carry.allClosed) {
    parts.push("The quest or steer for these notes is already done. Answer any remaining question without repeating it.")
  }
  return parts.length ? `\n${parts.join("\n\n")}\n` : ""
}

/** At most three of the owner's examples that share words with the open notes, each with the name of its rule. */
function fittingExamples(rules: TeachRule[], text: string): string | undefined {
  const lines: string[] = []
  for (const r of fitting(rules, text)) {
    for (const example of r.examples) {
      // The same matching as for rules, on this one example alone.
      if (lines.length < 3 && fitting([{ ...r, name: "", for: "", examples: [example] }], text).length)
        lines.push(`${JSON.stringify(example.replace(/\s+/g, " ").trim())} -> ${r.name}`)
    }
  }
  return lines.join("\n") || undefined
}

/** Builds either a full prompt (new thread, legacy thread, or after miss) or a delta prompt for a later turn. */
export function buildTurn(
  p: Project,
  notes: Note[],
  files: string,
  folder: home.FolderSnapshot,
  prevTold: RunTold | undefined,
  carry?: TurnCarry,
  wakeDir?: string,
  now = todoClock.now(),
): BuiltTurn {
  if (notes.some(m => m.project !== p.id)) throw new Error("That message is not here.")
  const first = notes[0]
  if (prevTold?.questChat !== first?.questChat) prevTold = undefined
  if (notes.some(m => m.questChat)) {
    if (!first?.questChat || notes.length !== 1 || !isOwnerTurn(notes) || first.project !== p.id) throw new Error("Invalid quest chat turn.")
    const context = questContext(p, first)
    const full = !prevTold || !!prevTold.recoveryOnly
    const chat = full ? chatOf(p, false, notes) : undefined
    const instructions = folder.on || folder.local !== undefined ? prompts.formatFolder(folder) : ""
    const reposText = isMultiRepo(p) ? formatWorkspaceRepos(p) : ""
    const reposHash = reposText ? shortHash(reposText) : ""
    const rules = shortHash(prompts.GOD_RULES)
    const folderHash = instructions ? shortHash(instructions) : ""
    const state = { notes: formatNotes(p, notes), quests: [context], files: files || undefined }
    const body = full ? prompts.god({
      ...state, name: p.name, url: p.url, branch: p.branch, repos: reposText || undefined, instructions,
      memory: [], leaders: [], gods: [],
    }, chat!.lines) : prompts.godOn({
      ...state, rules: prevTold?.rules !== rules ? prompts.GOD_RULES : undefined,
      repos: reposHash !== (prevTold?.repos ?? "") ? (reposText || "(primary repository only)") : undefined,
      instructions: (prevTold?.folder ?? "") !== folderHash ? instructions || "(instructions cleared)" : undefined,
    })
    return {
      full, message: body + formatTurnCarry(carry) + "\n" + CHAT_RULE,
      told: { questChat: first.questChat, rules, repos: reposHash, folder: folderHash, chat: chat?.last ?? first.at,
        abilities: [], quests: {}, memory: {}, routines: {}, leaders: {}, gods: {}, routing: "" },
    }
  }
  // A recovery has its own files, rules and reply format. Nothing on the ordinary
  // board has been sent, so the next owner turn still needs every pending change.
  if (notes.length === 1 && notes[0]!.wake) {
    const message = [
      prompts.FIX,
      `Ichor: ${formatWakeNote(notes[0]!, wakeDir, p.id)}`,
      carry?.toolAsks ? "Do not use question or approval tools. Use only the fix JSON above." : "",
    ].filter(Boolean).join("\n")
    return {
      full: !prevTold, message,
      told: prevTold ?? { recoveryOnly: true, abilities: [], quests: {}, memory: {}, routines: {}, leaders: {}, gods: {}, routing: "", folder: "" },
    }
  }
  if (prevTold?.recoveryOnly) prevTold = undefined
  // Discovery belongs to this signed message, even when the last turn had identical hints.
  const admin = carry ? "" : adminPrompt(notes, !!p.members?.length || ofMembers(notes))
  const notice = noticePrompt(notes)
  const theirs = ofMembers(notes)
  // A member may read out of the God whatever it knows.
  const safe = <T>(v: T): T => theirs ? onlyOf(p, v) : v
  const scope = todoScope(p, notes)
  const qInfo = safe(questEntries(p, scope))
  const questMap: Record<string, string> = {}
  for (const e of qInfo.list) questMap[e.n] = shortHash(e.line)

  // What is about another God is left out as a whole, and so are the owner's own words about models.
  const others = all("project").filter(x => x.id !== p.id && !x.archived)
  const namesOther = (text: string) => { const low = text.toLowerCase(); return others.some(o => low.includes(o.name.trim().toLowerCase())) }
  const memMap: Record<string, string> = {}
  for (const m of p.memory ?? []) if (!theirs || !namesOther(m.text)) memMap[m.id] = safe(m.text)

  const routineMap: Record<string, string> = {}
  if (!theirs) addSchedulesToRoutines(routineMap)
  for (const h of all("habit").filter(h => h.project === p.id)) {
    if (!theirs || !namesOther(h.text)) routineMap[h.id] = safe(`${sayWhen(h.when)} (${h.tz}${h.on ? "" : ", off"}): ${h.text.slice(0, 200)}`)
  }

  const routing = theirs ? "" : (p.routing ?? "").trim()
  const routingHash = routing ? shortHash(routing) : ""
  // The owner's rules for models, told like the owner's words: once, and again when they change.
  const modelRules = theirs ? [] : rulesOf(p)
  const models = theirs ? [] : modelList().models, party = allowedFor(p, "party")
  const teach = theirs ? "" : teachText(modelRules, models, party)
  const teachHash = teach ? shortHash(teach) : ""

  const activeLeaders = all("leader").filter(l => l.project === p.id && !l.archived)
  const leaderMap: Record<string, string> = {}
  for (const l of activeLeaders) {
    leaderMap[l.id] = `${l.name} (${l.field})`
  }

  const godMap: Record<string, string> = {}
  if (!theirs) for (const o of others) godMap[o.id] = o.name

  const folderOn = folder.on
  const instructions = (folderOn || folder.local !== undefined) ? prompts.formatFolder(folder) : ""
  const folderHash = instructions ? shortHash(instructions) : ""
  const reposText = !theirs && isMultiRepo(p) ? formatWorkspaceRepos(p) : ""
  const reposHash = reposText ? shortHash(reposText) : ""

  // Decide abilities strictly from state, never by guessing at words of the note (sent at most once per thread).
  const showTodos = scope === "private"
  const ownerId = notes.find(m => m.by && !project(m.by))?.by ?? all("user").find(u => u.role === "owner")?.id
  const tz = defaultZone(ownerId)
  const todoState = showTodos ? buildTodoState(p, tz) : undefined
  const todoMap = todoState?.map ?? {}
  const nowText = scope !== "none" ? formatNowWithZone(now, tz) : undefined
  const heardNews = todoState && Object.keys(todoState.heardNews).length ? todoState.heardNews : undefined
  const heardMissed = todoState?.heardMissed.length ? todoState.heardMissed : undefined

  const noSave = noSavePromptLine(notes, folder.on)
  const maySave = !noSave
  const mayRead = folderOn && !readForbiddenWhy(notes, folder.on)
  const hasCutSkill = mayRead && folder.skills.some(s => s.name === "cut-a-wish")
  const possible: AbilityKey[] = []
  if (qInfo.hasOpen) possible.push("steer")
  if (activeLeaders.length > 0) possible.push("leader")
  possible.push("small")
  if (Object.keys(godMap).length > 0) possible.push("tell")
  if (canChangeSchedules(notes)) possible.push("routines")
  if (!theirs) possible.push("remember")
  if (maySave) possible.push("folder")
  if (hasCutSkill) possible.push("cut")
  if (scope !== "none") possible.push("todo")
  if (isShared(p)) possible.push("shared")

  const dec = decidePromptData(p, notes, qInfo.hasOpen)
  const noteLines = formatNotes(p, notes, wakeDir)
  if (theirs) noteLines.unshift(projectFirstAuthor(p.id, notes)
    ? "Only put work first in this workspace on explicit request. For a new quest with first:true, include firstRequest quoting the exact queue instruction from the note."
    : "Create requested quests normally. Omit first and priority for this turn.")
  const roles = rolesLine(p, notes)
  if (roles) noteLines.unshift(roles)
  const priorityRule = isOwnerTurn(notes) ? shortHash(PRIORITY_RULE) : prevTold?.priorityRule
  if (priorityRule !== prevTold?.priorityRule) noteLines.unshift(PRIORITY_RULE)
  if (isOwnerTurn(notes) && notes.some(m => /\bdelete\b/i.test(m.text))) noteLines.unshift(DELETE_RULE)
  noteLines.unshift(...talkHints(p, notes))
  const examples = theirs ? undefined : fittingExamples(modelRules, notes.map(m => m.text).join("\n"))
  const near = safe(nearLines(p, notes))
  const rules = shortHash(prompts.GOD_RULES), lines = shortHash(prompts.abilitiesText(prompts.ABILITIES_ORDER))

  if (!prevTold) {
    const chat = chatOf(p, theirs, notes)
    const told: RunTold = {
      rules, lines, priorityRule,
      abilities: [...possible],
      quests: questMap,
      memory: memMap,
      routines: routineMap,
      leaders: leaderMap,
      gods: godMap,
      todos: showTodos ? todoMap : undefined,
      routing: routingHash,
      teach: teachHash,
      repos: reposHash,
      folder: folderHash,
      chat: chat.last,
    }
    const message = prompts.god({
      name: p.name, url: p.url, branch: p.branch,
      repos: reposText || undefined,
      folder: folderOn ? folder.folder : undefined,
      abilities: possible,
      decide: dec.decide,
      waiting: dec.waiting,
      noDecide: dec.noDecide,
      instructions: instructions || undefined,
      notice,
      notes: noteLines,
      near,
      quests: qInfo.list.map(e => e.line),
      todoReview: todoReview(scope, notes, todoMap),
      todos: todoState?.lines.length ? todoState.lines : undefined,
      todoNews: todoState?.news.length ? todoState.news : undefined,
      now: nowText,
      memory: Object.values(memMap),
      routines: Object.values(routineMap),
      routing: routing || undefined,
      teach: teach || undefined,
      examples,
      leaders: Object.values(leaderMap),
      gods: Object.values(godMap),
      noSave,
      files: files || undefined,
    }, chat.lines) + formatTurnCarry(carry) + admin
    return { full: true, message, told, ...(heardNews && { heardNews }), ...(heardMissed && { heardMissed }) }
  }

  // A thread keeps the words it began with. When they are other ones now, it gets the new ones once, with its next message.
  const newRules = prevTold.rules !== rules, newLines = prevTold.lines !== lines
  const prevAbilities = new Set(newLines ? [] : prevTold.abilities)
  const newAbilities = possible.filter(k => !prevAbilities.has(k))
  const nextAbilities: AbilityKey[] = [...new Set([...prevTold.abilities, ...newAbilities])].filter(k => k !== "todo" || scope !== "none")

  const changedQuests: string[] = []
  for (const e of qInfo.list) {
    if (prevTold.quests[e.n] !== questMap[e.n]) changedQuests.push(e.line)
  }
  for (const n of Object.keys(prevTold.quests)) {
    if (!(n in questMap)) changedQuests.push(`${n}. (no longer on the board)`)
  }

  const changedTodos: string[] = []
  if (showTodos) {
    const prevTodos = prevTold.todos ?? {}
    for (const [id, line] of Object.entries(todoMap)) {
      if (prevTodos[id] !== line) changedTodos.push(line)
    }
    for (const [id, oldLine] of Object.entries(prevTodos)) {
      if (!(id in todoMap)) {
        const cur = get("todo", id)
        if (cur?.state === "done") changedTodos.push(`Done: ${oldLine}${cur.closed ? ` (${cur.closed})` : ""}`)
        else if (cur?.state === "dropped") changedTodos.push(`Dropped: ${oldLine}${cur.closed ? ` (${cur.closed})` : ""}`)
        else changedTodos.push(`Closed: ${oldLine}`)
      }
    }
  }

  const changedMemory: string[] = []
  for (const [id, text] of Object.entries(memMap)) {
    if (prevTold.memory[id] !== text) changedMemory.push(text)
  }
  for (const [id, oldText] of Object.entries(prevTold.memory)) {
    if (!(id in memMap)) changedMemory.push(`Forgotten: ${oldText}`)
  }

  const changedRoutines: string[] = []
  for (const [id, line] of Object.entries(routineMap)) {
    if (prevTold.routines[id] !== line) changedRoutines.push(line)
  }
  for (const [id, oldLine] of Object.entries(prevTold.routines)) {
    if (!(id in routineMap)) changedRoutines.push(`Removed: ${oldLine}`)
  }

  const changedRouting = routingHash !== prevTold.routing ? (routing || "(cleared)") : undefined
  // A thread from before the rules has no mark, so it gets them once.
  const changedTeach = teachHash !== (prevTold.teach ?? "") ? (teach || "(cleared)") : undefined

  const changedLeaders: string[] = []
  for (const [id, label] of Object.entries(leaderMap)) {
    if (prevTold.leaders[id] !== label) changedLeaders.push(label)
  }
  for (const [id, oldLabel] of Object.entries(prevTold.leaders)) {
    if (!(id in leaderMap)) changedLeaders.push(`Removed: ${oldLabel}`)
  }

  const changedGods: string[] = []
  for (const [id, name] of Object.entries(godMap)) {
    if (prevTold.gods[id] !== name) changedGods.push(name)
  }
  for (const [id, oldName] of Object.entries(prevTold.gods)) {
    if (!(id in godMap)) changedGods.push(`Removed: ${oldName}`)
  }

  const changedInstructions = folderHash !== (prevTold.folder ?? "")
    ? (instructions || "(none — instructions cleared or folder turned off)")
    : undefined
  const changedRepos = reposHash !== (prevTold.repos ?? "")
    ? (reposText || "(primary repository only)")
    : undefined

  // What others wrote in the meantime, and what the God answered them in its other thread.
  const since = isShared(p) ? chatOf(p, theirs, notes, prevTold.chat ?? 0) : undefined

  const told: RunTold = {
    priorityRule,
    rules: newRules ? rules : prevTold.rules,
    lines: newLines ? lines : prevTold.lines,
    abilities: nextAbilities,
    quests: questMap,
    memory: memMap,
    routines: routineMap,
    leaders: leaderMap,
    gods: godMap,
    todos: showTodos ? todoMap : undefined,
    routing: routingHash,
    teach: teachHash,
    repos: reposHash,
    folder: folderHash,
    chat: Math.max(since?.last ?? 0, prevTold.chat ?? 0, ...notes.map(m => m.at)),
  }

  const message = prompts.godOn({
    rules: newRules ? prompts.GOD_RULES : undefined,
    repos: changedRepos,
    near,
    abilities: newAbilities.length ? newAbilities : undefined,
    decide: dec.decide,
    waiting: dec.waiting,
    instructions: changedInstructions,
    notice,
    quests: changedQuests.length ? changedQuests : undefined,
    todoReview: todoReview(scope, notes, todoMap, prevTold),
    todos: changedTodos.length ? changedTodos : undefined,
    todoNews: todoState?.news.length ? todoState.news : undefined,
    now: nowText,
    memory: changedMemory.length ? changedMemory : undefined,
    routines: changedRoutines.length ? changedRoutines : undefined,
    routing: changedRouting,
    teach: changedTeach,
    examples,
    leaders: changedLeaders.length ? changedLeaders : undefined,
    gods: changedGods.length ? changedGods : undefined,
    chat: since?.lines.length ? since.lines : undefined,
    noSave,
    noDecide: dec.noDecide,
    notes: noteLines,
    files: files || undefined,
  }) + formatTurnCarry(carry) + admin
  return { full: false, message, told, ...(heardNews && { heardNews }), ...(heardMissed && { heardMissed }) }
}
