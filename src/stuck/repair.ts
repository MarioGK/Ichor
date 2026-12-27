import { secretQuestion } from "../ask-risk.ts"
import { buildOnBlockers } from "../engine/builds-on.ts"
import { hasLiveAgent, tasksOf } from "../engine/kept.ts"
import { claimEscalation, repairExhausted, repairHistory } from "../repair-ledger.ts"
import { diagnoseRepair, type RepairDiagnosis } from "../repair-policy.ts"
import { repairAnswerActive } from "../repair-presence.ts"
import { hide, looksSecret } from "../secret.ts"
import { inferStuckCause } from "../status.ts"
import { all, get, save } from "../store.ts"
import type { Quest, Question } from "../types.ts"
import { onQuestStuck } from "./reasons.ts"
import {
  closeWakeNote, cutWord, fixChatId, freshAt, matchesWake, QUESTION_MAX, RETRY_CHOICE, stuckHelp,
  wakeNoteId, wakeSummaryText,
} from "./shared.ts"

export function repairBlocked(q: Quest): boolean {
  return !!(repairAnswerActive(q.id) || q.wants || q.broke || q.undo || q.help?.pending || q.help?.case
    || q.questions?.some(x => x.state === "open" || (x.state === "answered" && !x.sent)
      || (x.correction && !x.correction.sent) || (x.state === "closed" && !x.sent && x.why === "System repair pending"))
    || hasLiveAgent(q, tasksOf(q)) || buildOnBlockers(q).length)
}

export function openInvestigation(q: Quest) {
  const p = get("project", q.project)
  const h = q.help
  if (!p || p.archived || !h || h.state !== "looking" || get("quest", q.id) !== q) return
  const id = wakeNoteId(q.id, h.n)
  if (get("message", id)) return
  save("message", {
    id, project: q.project, from: "you",
    text: wakeSummaryText(q, inferStuckCause(q), !!h.mustAsk, `$HOME/ichor/stuck/${id}`),
    at: Math.max(Date.now(), freshAt(p)), note: "open", missed: 0,
    wake: { quest: q.id, n: h.n },
  })
}

function helpChat(q: Quest) {
  if (q.help?.state !== "asked") return
  const m = get("message", fixChatId(q.id, q.help.n))
  if (m?.asks && m.from === "god" && m.project === q.project && m.quest === q.id && !m.to) return m
}

function retireHelpChat(q: Quest) {
  const m = helpChat(q)
  if (m) save("message", { ...m, asks: false })
}

// Keep the publication receipt on the same saved request. A restart between the
// quest and chat writes can complete publication even if policy has changed.
function publishEscalation(q: Quest): boolean {
  const h = q.help
  const receipt = h?.tried?.at(-1)
  if (h?.state !== "asked" || receipt?.do !== "escalate" || receipt.n !== h.n
    || !receipt.key || !receipt.text || !h.question || !receipt.text.endsWith(h.question)) return false
  if (!/^repair-[a-f0-9]{40}$/.test(receipt.key)) return false
  retireHelpChat(q)
  closeWakeNote(wakeNoteId(q.id, h.n), q.id, "dropped", "Automatic attempts exhausted")
  if (get("quest", q.id) !== q) return false
  if (!get("message", receipt.key)) {
    save("message", {
      id: receipt.key, project: q.project, from: "god", quest: q.id, asks: true,
      at: Math.max(receipt.at, freshAt(get("project", q.project))), text: receipt.text,
    })
  }
  return true
}

export function escalateStuckRepair(q: Quest, d: RepairDiagnosis): void {
  const p = get("project", q.project)
  if (!p || p.archived || q.state !== "stuck" || get("quest", q.id) !== q || publishEscalation(q)
    || q.help?.state === "waiting" || repairBlocked(q) || !repairExhausted(q, d)) return
  const h = q.help
  if (!h) return
  const id = claimEscalation(q, d)
  const current = diagnoseRepair(q)
  if (!id || !current || current.key !== d.key) return
  const question = cutWord(`Quest ${q.n} stopped after 3 automatic attempts. ${RETRY_CHOICE}`, QUESTION_MAX)
  const text = [
    cutWord(hide(current.cause), 160), cutWord(hide(current.evidence), 320),
    ...repairHistory(q, d).map((line, i) => `${i + 1}. ${cutWord(hide(line), 200)}`), question,
  ].join("\n")
  const receipt = { n: h.n, do: "escalate", key: id, text, at: Date.now() }
  const saved = save("quest", { ...q, help: {
    ...h, state: "asked", mustAsk: true, question, blocked: undefined,
    tried: [...h.tried ?? [], receipt],
  } })
  if (get("quest", q.id) === saved) publishEscalation(saved)
}

// Only ordinary answers about this step belong in this investigation. They
// constrain a repair but cannot grant a new permission or replace fresh proof.
function scopedReplies(q: Quest): string[] {
  const failed = tasksOf(q).filter(t => t.state === "stuck")
  if (failed.length > 1) return []
  const task = failed[0]?.n
  return (q.questions ?? []).flatMap(x => {
    if (x.task !== task || x.state !== "answered" || x.by !== "owner" || !x.sent
      || x.kind !== "asked" || x.about !== "other" || secretQuestion(x)) return []
    const answer = x.correction?.text ?? x.answer
    const prompt = x.parts.map(part => part.text).join(" ")
    if (!answer || !prompt || looksSecret(answer) || looksSecret(prompt)) return []
    return [`Earlier question ${x.n}: ${cutWord(prompt, 160)} Reply: ${cutWord(answer, 240)}`]
  }).slice(-3)
}

export function reviewStuckRepair(q: Quest, question: string): boolean {
  const h = q.help
  const p = get("project", q.project)
  if (!stuckHelp.on || !p || p.archived || get("quest", q.id) !== q || q.state !== "stuck"
    || !h || h.state === "waiting" || !question.trim() || (h.state === "asked" && h.question !== question)
    || h.case || h.pending || q.broke) return false
  if (publishEscalation(q)) return true
  // A stopped or unverified urgent dependency always needs an owner decision.
  if (/^Quest \d+: (?:urgent quest \d+ was stopped|the urgent quest could not be verified)/.test(question)) return false
  const old = get("message", wakeNoteId(q.id, h.n))
  if ((old && !matchesWake(old, q, h.n)) || h.after !== undefined || h.afterId !== undefined
    || h.forIchor || h.until !== undefined || q.pushed || repairBlocked(q)) return false
  // The card may hold only the retry line of a longer owner decision.
  // Validate its chat mirror before retiring the card or starting any work.
  const chat = helpChat(q)
  if (get("message", fixChatId(q.id, h.n)) && (!chat ||
    (chat.text !== question && chat.text !== `Quest ${q.n}: ${question}`))) return false
  const request: Question = {
    id: wakeNoteId(q.id, h.n), n: h.n, who: "leader", thread: "", server: "", at: q.at,
    kind: "asked", state: "open", about: "other", parts: [{ text: question, choices: [] }],
  }
  const d = diagnoseRepair(q, request)
  if (!d) return false
  if (chat && all("message").some(m => m.project === q.project && m.from === "you" && !m.wake
    && (m.projectAnswerTo === chat.id || m.re?.message === chat.id))) return false
  if (repairExhausted(q, d)) {
    escalateStuckRepair(q, d)
    return get("quest", q.id)?.help?.tried?.at(-1)?.do === "escalate"
  }
  // The ledger imports earlier attempts by reason key. Investigation does not spend one.
  const key = "investigate:" + new Bun.CryptoHasher("sha256").update(d.key).digest("hex")
  const progress = q.events?.findLast(e => e.what === "passed")?.at ?? 0
  if (h.mustAsk || (old?.missed ?? 0) >= 3 || h.blocked?.n === h.n || question.includes("the God could not look")
    || h.tried?.some(t => t.do === "investigate" && (t.n === h.n || (t.key === key && t.at >= progress)))) return false
  const next = onQuestStuck(q, inferStuckCause(q))
  if (next.mustAsk) return false
  const entry = {
    n: next.n, do: "investigate", key, at: Date.now(),
    text: [cutWord(hide([question, d.cause, d.evidence, d.action].join(" ")), 600), ...scopedReplies(q)].join(" "),
  }
  const saved = save("quest", { ...q, help: { ...next, tried: [...h.tried ?? [], entry] } })
  if (get("quest", q.id) !== saved) return false
  retireHelpChat(q)
  closeWakeNote(wakeNoteId(q.id, h.n), q.id, "dropped", "Investigating the repair")
  openInvestigation(saved)
  return true
}
