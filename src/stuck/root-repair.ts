/** A repair is ordinary planned work. Post and persist its cause in the same
 * synchronous write. A restart before linking the source reuses that record. */
import { type Kept, type KeptTask, tasksOf } from "../engine/kept.ts"
import { post, reopenQuest } from "../quests.ts"
import { finishRepair, repairExhausted, repairHistory, reserveRepair } from "../repair-ledger.ts"
import { repairDependenciesReady, withinRepairScope } from "../repair-policy.ts"
import { all, automationPaused, get, manualOnly, save } from "../store.ts"
import type { Project, QuestHelp } from "../types.ts"
import { checkWaitChain, resolveWaitDependency } from "../wait-chain.ts"
import { allowedRepairModels } from "./answer.ts"
import { bumpExactReason } from "./reasons.ts"
import { repairBlocked } from "./repair.ts"
import { diagnoseDefect, type Defect, verifiedRepair } from "./root-diagnosis.ts"
import {
  closeWakeNote, fixChatId, matchesWake, nextWakeN, plainCause, repairScope, RETRY_CHOICE, saveFixChat,
  storeWaitLookup, TOTAL_MAX_TRIES, wakeNoteId,
} from "./shared.ts"

function eligible(p: Project, q: Kept, h: QuestHelp) {
  if (automationPaused || manualOnly || p.archived || get("project", p.id) !== p || get("quest", q.id) !== q
    || q.state !== "stuck" || q.fault || q.repairFor || q.workerStart || q.backWanted || q.pushed !== undefined
    || q.joined || q.closed || q.ended !== undefined || q.short || q.before || q.wait || q.reviewOnly
    || h.mustAsk || h.blocked || h.total >= TOTAL_MAX_TRIES || h.until !== undefined || h.then
    || repairBlocked(q) || !allowedRepairModels(p, q)) return false
  const note = get("message", wakeNoteId(q.id, h.n))
  if (note && !matchesWake(note, q, h.n)) return false
  const id = fixChatId(q.id, h.n)
  const chat = get("message", id)
  if (chat && (chat.project !== p.id || chat.quest !== q.id || chat.from !== "god" || chat.to || chat.answers
    || all("message").some(m => m.project === p.id && m.from === "you" && !m.wake
      && (m.projectAnswerTo === id || m.re?.message === id)))) return false
  if (h.state === "waiting") return !!h.repairKey && !h.question
  if (h.after !== undefined || h.afterId !== undefined || h.forIchor || h.repairKey) return false
  if (h.state === "looking") return !h.question && !chat
  const cause = q.events?.findLast(e => e.what === "stuck")?.cause
  return !!h.question && (/^(?:Should I (?:fix|repair|retry) (?:this|it|the failed step)\?|Try once more\? Yes or no\.)$/i.test(h.question)
    || (cause === "rounds" || cause === "error") && h.question === `Quest ${q.n} "${q.title}" is stuck: ${plainCause[cause]}. ${RETRY_CHOICE}`
    || h.question === `Quest ${q.n} may hit an Ichor fault; no quest was opened. Ask in chat to fix Ichor, or try quest ${q.n} again? Yes or no.`)
}

function retire(q: Kept, h: QuestHelp) {
  const chat = get("message", fixChatId(q.id, h.n))
  if (chat?.asks && chat.from === "god" && chat.project === q.project && chat.quest === q.id && !chat.to) {
    save("message", { ...chat, asks: false })
  }
  closeWakeNote(wakeNoteId(q.id, h.n), q.id, "dropped", "Following the repair quest")
}

function escalate(p: Project, q: Kept, h: QuestHelp, why: string, d?: Defect) {
  const n = nextWakeN(q)
  const question = `Quest ${q.n} — ${why}. ${RETRY_CHOICE}`
  const text = [d?.evidence, ...(d ? repairHistory(q, d) : []), question].filter(Boolean).join("\n")
  saveFixChat(p, q, n, text, true)
  if (get("quest", q.id) !== q) return
  save("quest", { ...q, help: { ...h, n, state: "asked", mustAsk: true, afterId: undefined,
    after: undefined, forIchor: undefined, repairKey: undefined, question } })
  retire(q, h)
}

function follow(p: Project, q: Kept, h: QuestHelp, d: Defect) {
  const matches = all("quest").filter(r => r.project === d.target.id && r.repairFor?.key === d.key)
  const open = matches.filter(r => r.state !== "delivered" && r.state !== "stopped")
  const recent = matches.filter(r => (r.state === "delivered" || r.state === "stopped") && (r.ended ?? 0) >= d.at
    && !h.tried?.some(t => t.key === d.key && t.text === r.id)).sort((a, b) => b.at - a.at)[0]
  if (open.length > 1) return escalate(p, q, h, "multiple repairs match", d)
  const sameProject = p.id === d.target.id
  const repair = open[0] ?? recent ?? post(d.target, {
    title: d.cause, repairFor: { key: d.key, sources: [q.id] },
    goal: [
      "Investigate and repair only the following blocker." + (sameProject ? ` See the saved evidence on quest ${q.n}.` : ""),
      d.evidence, "Reproduce the original failure. Add a regression command with before=true that fails on the old code and passes on the fix.",
      "Keep the original assertions and obtain independent Angel verification. Leave workspace models unchanged.",
      "This system repair grants no owner approval. Ask before spending, deleting data, changing access, using credentials or expanding scope.",
    ].join("\n"),
  })
  // Posting and saving notify listeners synchronously. Reload before appending
  // so an interleaved second report or owner action always wins.
  const r = get("quest", repair.id)
  if (!r?.repairFor || r.repairFor.key !== d.key || r.project !== d.target.id || !eligible(p, q, h)) return
  if (!checkWaitChain(q, r, storeWaitLookup).ok || r.after?.includes(q.n) || r.behind?.includes(q.n))
    return escalate(p, q, h, "the repair would create a circular wait", d)
  if (!r.repairFor.sources.includes(q.id)) {
    save("quest", { ...r, repairFor: { ...r.repairFor, sources: [...r.repairFor.sources, q.id] } })
  }
  if (!eligible(p, q, h)) return
  save("quest", { ...q, help: { ...h, state: "waiting", after: r.n, afterId: r.id, forIchor: !sameProject || undefined,
    repairKey: d.key, question: undefined } })
  retire(q, h)
}

function resume(p: Project, q: Kept, h: QuestHelp, d: Defect, repair: Kept) {
  const token = `root:${q.id}:${h.n}:${repair.id}`
  if (!reserveRepair(q, d, token)) return escalate(p, q, h, "the prior recovery could not be confirmed", d)
  let outcome: "sent" | "uncertain" | "cancelled" = "cancelled"
  try {
    if (!eligible(p, q, h) || get("quest", repair.id) !== repair || !verifiedRepair(repair, d)) return
    const tried = [...h.tried ?? [], { n: h.n, do: "root-repair", key: d.key, at: Date.now(), text: repair.id }]
    const help: QuestHelp = { state: "looking", n: h.n, reasons: bumpExactReason(h.reasons, d.key), total: h.total + 1, tried: tried.slice(-12) }
    outcome = "uncertain"
    reopenQuest(p, q, { keepReplanned: true, parkStuck: true, afterDispatchRepair: !d.command, help,
      repairText: d.command ? `Repair ${repair.n} was delivered. Integrate it and recheck ${d.command}. ${repairScope}` : undefined })
    outcome = "sent"
  } finally {
    finishRepair(q, d, token, outcome)
  }
}

/** A saved repair wait always belongs to this resolver, including after
 * restarts or when its target disappears. Never fall through to a blind retry. */
export function rootRepairTick(p: Project, q: Kept): boolean {
  const h = q.help
  if (!h || (h.state === "waiting" && !h.repairKey)) return false
  const waiting = h.state === "waiting"
  if (!eligible(p, q, h)) return waiting
  const tasks = tasksOf(q) as KeptTask[]
  const failed = tasks.filter(t => t.state === "stuck")
  const task = failed[0]
  if (failed.length > 1 || task?.commit || task?.proofTarget || task?.proofs?.some(pr => pr.state !== "ok")
    || tasks.some(t => t.workerStart || t.run && !t.run.ended || t.check && !t.check.ended)
    || [q.leader, q.judge, ...tasks.flatMap(t => [t.run, t.check])].some(r => r?.toolAsking || r?.toolAsked?.length)
    || !repairDependenciesReady(q, tasks, task) || !withinRepairScope(q, task)) return waiting
  const d = diagnoseDefect(p, q, task)
  if (!d || waiting && h.repairKey !== d.key) {
    if (waiting) escalate(p, q, h, "the original failure could not be verified")
    return waiting
  }
  if (repairExhausted(q, d)) escalate(p, q, h, "3 automatic attempts exhausted", d)
  else if (!waiting) follow(p, q, h, d)
  else {
    retire(q, h)
    if (get("quest", q.id) !== q) return true
    const r = resolveWaitDependency(q, storeWaitLookup) as Kept | undefined
    if (!r || r.project !== d.target.id || r.state === "stopped") escalate(p, q, h, "the repair stopped or its link is missing", d)
    else if (r.state === "delivered") {
      if (verifiedRepair(r, d)) resume(p, q, h, d, r)
      else escalate(p, q, h, "the repair lacks verified regression evidence", d)
    }
  }
  return true
}
