import { asksForSecret, secretQuestion } from "./ask-risk.ts"
import { dueReconnect } from "./recovery.ts"
import { repairAnswerActive } from "./repair-presence.ts"
import { looksSecret } from "./secret.ts"
import { all, automationPaused, get, manualOnly } from "./store.ts"
import type { Quest, Question, Run, Task } from "./types.ts"

export type RepairDiagnosis = { key: string; cause: string; evidence: string; action: string }

// Only retry failures for which repeating the same step is a bounded remedy.
// The canonical code is also the only diagnostic text copied into a response.
const failures = [
  ["ECONNRESET", /\b(?:ECONNRESET|connection reset by peer)\b/i],
  ["ETIMEDOUT", /\b(?:ETIMEDOUT|connection timed out|connect timeout)\b/i],
  ["EAI_AGAIN", /\b(?:EAI_AGAIN|temporary failure in name resolution)\b/i],
  ["ENETUNREACH", /\b(?:ENETUNREACH|network is unreachable)\b/i],
  ["ECONNREFUSED", /\b(?:ECONNREFUSED|connection refused)\b/i],
  ["server unavailable", /\bserver [\w.-]+ (?:is gone|did not answer for three minutes)\b/i],
  ["agent unavailable", /\b(?:the agent is gone|thread [\w.-]+ (?:is no longer available|was not found))\b/i],
] as const

function unsafe(text: string) {
  return looksSecret(text) || asksForSecret(text) || text.includes("(hidden)")
}

// Treat unrecognized clauses as additional decisions, even if a transport
// code appears somewhere in them. Permit only ordinary diagnostic context.
function identify(text: string, codes: Set<string>) {
  if (typeof text !== "string" || unsafe(text) || /\b(?:40[123]|429)\b/.test(text)) return false
  let rest = text
  for (const [code, pattern] of failures) {
    if (pattern.test(text)) {
      codes.add(code)
      rest = rest.replace(new RegExp(pattern, "gi"), "")
    }
  }
  return !rest
    .replace(/\b\d{4}-\d\d-\d\dT[\d:.]+Z\b/g, "")
    .replace(/\b(?:the|a|an|at|on|to|in|for|during|after|by|with|from|while|of|and|is|was|has|failed|failure|errors?|fetch|fetching|git|clone|remote|origin|read|write|socket|connect|connecting|connection|reset|interrupted|dropped|network|transport|dns|getaddrinfo|request|timeout|timed out|server|worker|thread|agent|task|step|run|build|tests?|check|quest|leader|angel|planning|plan|both plans|first|second|attempts?|times?|tries|ms|seconds?|minutes?|code|syscall|errno|address|port)\b/gi, "")
    .replace(/[\s\d.,:#()[\]{}"'-]/g, "")
}

// Match the complete request, including any alternatives. A recommendation
// can narrow a choice but cannot make an unrecognized operation safe.
const request = /^(?:(?:should|shall|can|may) (?:i|we) )?(?:retry|try again|try once more|fix|repair|reconnect|resume|continue)(?: (?:it|this|that|(?:the |this )?(?:failed |same |current )?(?:step|task|check|build|connection|network error|failure|issue|problem|error|quest|run|test|tests)))?(?: (?:once|again|once more|and (?:retry|continue|resume)))?[?.!]?(?: yes or no\.)?$/i
const affirmative = /^(?:yes|go ahead|go on)[.!]?$/i
const negative = /^(?:no|stop|wait|cancel|ask me)[.!]?$/i

function routine(text: string, code: string) {
  if (typeof text !== "string" || unsafe(text)) return false
  const value = text.trim().replace(/\s+/g, " ")
  const reason = failures.find(([name]) => name === code)?.[1]
  const prefix = value.split(/[.:] /, 1)[0]!
  if (reason?.test(prefix) && !failures.some(([name, re]) => name !== code && re.test(prefix)) && identify(prefix, new Set()))
    return request.test(value.slice(prefix.length + 2))
  return request.test(value)
}

function delegated(x: Question, code: string) {
  if (!x.id || !Number.isSafeInteger(x.n) || x.n < 1 || x.kind !== "asked" || x.about !== "other" || x.answer !== undefined
    || x.by || x.sent || x.ended !== undefined || x.correction || x.ownerAction || x.repeat
    || !Array.isArray(x.parts) || !x.parts.length) return false
  for (const part of x.parts) {
    if (!part || typeof part !== "object" || ("about" in part && part.about !== "other") || !routine(part.text, code) || part.multi || !Array.isArray(part.choices)) return false
    const positive = (s: string) => routine(s, code) || affirmative.test(s.trim())
    if (part.choices.some(s => typeof s !== "string" || (!positive(s) && !negative.test(s.trim())))) return false
    if (part.choices.length && !part.choices.some(positive)) return false
    if (part.recommended !== undefined && (!part.choices.includes(part.recommended) || !positive(part.recommended))) return false
  }
  return !secretQuestion(x)
}

// recordQuestion evaluates a draft before publishing it. A replaced or
// already answered question must never be mistaken for the next draft.
function currentRequest(q: Quest, x?: Question) {
  const list = q.questions ?? []
  const open = list.filter(item => item.state === "open")
  if (!x) return !open.length
  if (open.length) return open.length === 1 && open[0] === x
  // Delivery rechecks the stored request after reservation. A detached copy,
  // a different closure or a new open decision cannot authorize a send.
  if (x.state !== "open") return x.state === "closed" && x.why === "System repair pending" && list.includes(x)
  const next = 1 + Math.max(0, ...list.map(item => item.n))
  return x.n === next && x.id === `${q.id}-q${next}` && !list.some(item => item.id === x.id)
    && "atRunCount" in x && typeof x.atRunCount === "number" && Number.isSafeInteger(x.atRunCount) && x.atRunCount >= 0
}

function recoveryRequest(q: Quest, code: string, text = q.help?.question) {
  if (!text) return false
  if (routine(text, code)) return true
  // Older fallbackAsk cards include a title and a fixed description. Match
  // only an intact local template, never a free-form prefix ending in Retry.
  if (!/^[a-z0-9 _.-]{1,70}$/i.test(q.title) || unsafe(text) || /delet|wipe|spend|pay|key|token|access|permission|deploy|release|live|model|scope|migrat|approv/i.test(q.title)) return false
  const cause = q.events?.findLast(e => e.what === "stuck")?.cause
  const reason = cause === "error" ? "something went wrong" : cause === "plans" ? "two plans failed" : undefined
  return !!reason && text === `Quest ${q.n} "${q.title}" is stuck: ${reason}. Try once more? Yes or no.`
}

function ready(q: Quest, tasks: Task[], task?: Task) {
  const h = q.help
  // A saved wait belongs to the wait resolver, even when its target has just
  // delivered. Never infer permission from a missing or circular link.
  if (q.wait || q.wants || h?.afterId !== undefined || h?.after !== undefined
    || ((h?.state === "waiting" || h?.until !== undefined) && !dueReconnect(q))
    || h?.forIchor || h?.then || h?.pending || h?.blocked || h?.mustAsk
    || "workerStart" in q && q.workerStart || tasks.some(t => "workerStart" in t && t.workerStart)) return false
  return repairDependenciesReady(q, tasks, task)
}

export function repairDependenciesReady(q: Quest, tasks: Task[], task?: Task) {
  const deps = [...q.after ?? [], ...q.behind ?? [], ...q.behindOwner ?? [], ...q.behindStopped ?? [], ...q.behindStuck ?? []]
  for (const n of new Set(deps)) {
    const matches = all("quest").filter(o => o.project === q.project && o.n === n)
    if (matches.length !== 1 || matches[0]?.state !== "delivered") return false
  }
  if (task) {
    if (!Array.isArray(task.after)) return false
    for (const n of [...task.after, ...task.held?.map(lock => lock.n) ?? []]) {
      const matches = tasks.filter(t => t.n === n)
      if (matches.length !== 1 || matches[0]?.state !== "done") return false
    }
  }
  return true
}

export function withinRepairScope(q: Quest, task?: Task, question?: Question) {
  const n = task?.n
  // Past replies can constrain this step, never authorize a new action.
  // A bare "No" on another task is not an instruction to stop this one.
  const replies = q.questions?.filter(x => x.by === "owner" && x.state === "answered" && x.task === n
    && (!question || x.who === question.who)).map(x => x.correction?.text ?? x.answer) ?? []
  if (replies.some(s => !s || negative.test(s.trim()) || /^(?:no|wait|cancel)\b/i.test(s.trim()))) return false
  const instructions = [...q.words ?? [], q.advice, q.godNote?.text, ...task?.notes ?? [], ...replies]
  if (instructions.some(s => s && /\b(?:do not|don[’']t|never|avoid|stop|pause|hold off|ask (?:me|first)|wait for|only (?:i|the owner))\b/i.test(s))) return false
  const conflict = /\b(?:do not|don[’']t|never|avoid|must not|ask (?:me|first) before|no)\s+(?:automatically )?(?:retry|retries|repair|restart|continue|resume|fix)\b/i
  if ([q.goal, task?.brief, ...instructions].some(s => s && conflict.test(s))) return false
  return true
}

function currentRun(q: Quest, task: Task | undefined, x: Question): Run | undefined {
  if (x.who === "leader" && x.task === undefined && q.state === "planning") return q.leader
  if (x.who === "judge" && x.task === undefined && q.state === "judging") return q.judge
  if (q.state !== "working" || task?.state !== "running") return
  if (x.who === "check") return task.check
  if (x.who === "task" && (!task.check || task.check.ended !== undefined)) return task.run
}

export function diagnoseRepair(q: Quest, question?: Question): RepairDiagnosis | undefined {
  // Store documents are replaced on write. Reject stale snapshots, including
  // an old request whose thread or contents were replaced under the same id.
  if (automationPaused || manualOnly || get("quest", q.id) !== q || repairAnswerActive(q.id)) return
  const p = get("project", q.project)
  if (!p || p.archived !== undefined || q.pushed !== undefined || q.broke || q.undo || q.backWanted
    || q.joined || q.closed || q.ended !== undefined || q.short || q.before || q.left) return
  // A wake has no agent thread. Validate its entire draft against the help
  // template below, keeping the stored quest and all its open decisions intact.
  const h = q.help, c = h?.case
  let draft: string | undefined
  if (q.state === "stuck" && h && question?.id === `wake-${q.id}-${h.n}`) {
    const part = question.parts[0]
    if (c || h.state === "waiting" || question.n !== h.n || question.kind !== "asked" || question.about !== "other"
      || question.state !== "open" || question.answer !== undefined || question.ownerAction || secretQuestion(question)
      || question.parts.length !== 1 || !part?.text || part.choices.length || part.multi || part.recommended
      || (h.state === "asked" && h.question !== part.text)) return
    draft = part.text
    question = undefined
  }
  if (!currentRequest(q, question)) return
  if (q.questions?.some(x => (x.state === "answered" && !x.sent) || (x.correction && !x.correction.sent)
    || (x !== question && x.state === "closed" && !x.sent && x.why === "System repair pending")
    || (x !== question && question && x.id === question.id))) return

  const tasks = all("task").filter(t => t.quest === q.id)
  const failed = tasks.filter(t => t.state === "stuck")
  const n = question ? question.task : c ? c.n : failed[0]?.n
  const matching = tasks.filter(t => t.n === n)
  const task = matching[0]
  if (n !== undefined && (!Number.isSafeInteger(n) || n < 1 || matching.length !== 1)) return
  if (!ready(q, tasks, task) || failed.some(t => t !== task)) return
  const runs = [q.leader, q.judge, c?.run, ...tasks.flatMap(t => [t.run, t.check])]
  if (runs.some(r => r?.toolAsking || r?.toolAsked?.length)) return

  if (!withinRepairScope(q, task, question)) return
  const diagnostics = [q.why, task?.why]
  let step: string
  if (question) {
    if (c || h?.state === "asked" || h?.question) return
    const r = currentRun(q, task, question)
    if (!r || !r.thread || !r.server || !r.model || r.ended !== undefined || r.thread !== question.thread
      || r.server !== question.server || !(r.started <= question.at)
      || (r.heard !== undefined && r.heard < (q.wordsCut ?? 0) + (q.words?.length ?? 0))) return
    step = question.who
    const event = q.events?.findLast(e => e.at >= r.started && e.n === n && (e.who ?? "task") === step
      && (e.what === "lost" || e.what === "again"))
    if (event) {
      if (event.at > question.at || event.server && event.server !== r.server || event.cause !== "server") return
      diagnostics.push(event.why)
    }
  } else {
    if (!h || !Number.isSafeInteger(h.n) || h.n < 1) return
    if (h.state === "asked" ? !h.question : c || h.question || !q.why) return
    if (c) {
      if (c.line !== "stopped twice without a result (server, server)") diagnostics.push(c.line)
      if (c.what !== "twice" || !Array.isArray(c.causes) || c.causes.length !== 2 || !c.causes.every(x => x === "server")
        || !Array.isArray(c.reasons) || c.reasons.length !== 2 || !c.reasons.every(reason => typeof reason === "string" && failures.some(([, re]) => re.test(reason)))
        || c.run && (c.run.ended === undefined || c.run.thread !== c.thread || c.run.server !== c.server)) return
      if (c.step === "leader" && q.state === "planning" && !q.leader && !task) step = "leader"
      else if (c.step === "judge" && q.state === "judging" && !q.judge && !task) step = "judge"
      else if (c.step === "task" && q.state === "working" && task && ["waiting", "stuck"].includes(task.state)
        && (!task.run || task.run.thread === c.thread && task.run.ended !== undefined)) step = "task"
      else return
      diagnostics.push(...c.reasons)
    } else {
      if (q.state !== "stuck" || tasks.some(t => t.state === "running") || runs.some(r => r && r.ended === undefined)) return
      const last = q.events?.findLast(e => ["stuck", "resumed", "pushing", "delivered", "stopped"].includes(e.what))
      if (last && (last.what !== "stuck" || !["error", "plans"].includes(last.cause ?? ""))) return
      diagnostics.push(last?.why)
      if (task) diagnostics.push(task.tried?.at(-1))
      step = task ? "task" : "quest"
    }
  }

  const run = step === "task" ? task?.run : step === "check" ? task?.check : step === "leader" ? q.leader : step === "judge" ? q.judge : undefined
  if (run) {
    const agent = q.agents?.findLast(a => a.thread === run.thread && a.server === run.server && a.started === run.started)
    if (agent && agent.state !== "running") {
      if (question || agent.n !== n || (agent.state !== "lost" && agent.state !== "failed")) return
      diagnostics.push(agent.why)
    }
  }
  // Only the current checkout's infrastructure error is evidence. Never
  // turn a failed assertion, prior baseline or old commit into a retry.
  const target = task ?? q
  for (const proof of target.proofs ?? []) {
    if (proof.state === "ok") continue
    if (proof.state !== "bad" || !target.commit || !proof.now || proof.now.commit !== target.commit
      || !proof.now.error || proof.now.late || proof.now.code !== null) return
    diagnostics.push(proof.now.error)
  }
  const codes = new Set<string>()
  for (const text of diagnostics) {
    if (text === undefined) continue
    if (!identify(text, codes)) return
  }
  const [code] = codes
  if (!code || codes.size !== 1) return
  if (question ? !delegated(question, code) : (draft || h?.question) && !recoveryRequest(q, code, draft)) return
  const label = step === "judge" ? "Angel" : step
  const where = n === undefined ? label : `${label} ${n}`
  return {
    key: `transport:${step}:${n ?? "-"}:${code}`,
    cause: code,
    evidence: `Stored failure for ${where} — ${code}.`,
    action: `Check connectivity. If restored, retry ${where} once with the same model and saved work.`,
  }
}
