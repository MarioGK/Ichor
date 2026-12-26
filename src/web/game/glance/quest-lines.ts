// --- Quest left & done task line projections ---
import type { Quest, QuestState, Task } from "../../../types.ts"
import type { Line } from "../types.ts"
import type { QuestAnalysis } from "./analyze-runs.ts"
import { isJoinTask } from "./quest-text.ts"
import { type FindingWithPlain, MAX_LINE } from "./shared.ts"
import {
  cleanPlain,
  endPunct,
  fitCompleteSentence,
  fitLabel,
  hasCodeWords,
  NEEDS_CLEAN_REST,
  oneLine,
  plural,
  stripEndDots,
} from "./text.ts"

function plainTaskLine(t: Task, q: Quest): string {
  if (t.role === "repair" && isJoinTask(t, q)) return "Join with what went live meanwhile"
  if (t.plain) {
    const noCode = !hasCodeWords(t.plain)
    if (noCode) {
      const p = stripEndDots(NEEDS_CLEAN_REST.test(t.plain) ? cleanPlain(t.plain) : oneLine(t.plain))
      if (p && p.length <= MAX_LINE) return p
    }
  }
  const title = fitLabel(t.title, MAX_LINE)
  if (title) return title
  return fitLabel(t.plain || t.title, MAX_LINE) || `Part ${t.n}`
}

export function buildLeft(
  q: Quest,
  qTasks: readonly Task[],
  opts: { ask?: boolean; live?: boolean; archived?: boolean; guest?: boolean },
): Line[] {
  if (q.state === "delivered" || q.state === "stopped") return []
  const liveLabel = opts.ask ? "You put it live" : "Goes live"
  const eff: QuestState = q.state === "paused" ? (q.before ?? "working") : q.state

  if (eff === "posted" || eff === "planning") {
    if (q.small) {
      return [
        { key: "step-build", text: "Make this small change", state: "now" },
        { key: "step-judge", text: "The Angel looks at it once", state: "next" },
        { key: "step-live", text: liveLabel, state: "next" },
      ]
    }
    return [
      { key: "step-plan", text: "Write the plan", state: eff === "planning" ? "now" : "next" },
      { key: "step-build", text: "Build the planned parts", state: "next" },
      { key: "step-judge", text: "The Angel verifies the change", state: "next" },
      { key: "step-live", text: liveLabel, state: "next" },
    ]
  }

  if (eff === "push?") {
    return [
      { key: "step-live", text: "You put it live", state: "now" },
    ]
  }

  if (eff === "pushing" || eff === "going") {
    return [{ key: "step-live", text: "Goes live", state: "now" }]
  }

  if (eff === "judging") {
    const out: Line[] = []
    if (!opts.guest && q.short) {
      out.push({ key: "step-short", text: "Quick check after other work went live", state: "now" })
    } else {
      out.push({
        key: "step-judge",
        text: q.small
          ? "The Angel looks at this small change"
          : q.round > 1
            ? `The Angel verifies the change, round ${q.round}`
            : "The Angel verifies the change",
        state: "now",
      })
    }
    out.push({ key: "step-live", text: liveLabel, state: "next" })
    return out.slice(0, 5)
  }

  const tail: Line[] = [
    { key: "step-judge", text: q.small ? "The Angel looks at it once" : "The Angel verifies the change", state: "next" },
    { key: "step-live", text: liveLabel, state: "next" },
  ]
  const head: Line[] = []
  if (eff === "asking") {
    head.push({ key: "step-approve-plan", text: "Approve the plan", state: "now" })
  }

  const openTasks = qTasks
    .filter(t => t.state !== "done")
    .sort((a, b) => (a.state === "running" ? 0 : 1) - (b.state === "running" ? 0 : 1) || a.n - b.n)

  const openMustFindings: FindingWithPlain[] = !opts.guest
    ? ((q.findings ?? []) as FindingWithPlain[]).filter(f => f.open && f.weight === "must")
    : []

  const workItems: Line[] = []
  const onlyRepairs = openTasks.length > 0 && openTasks.every(t => t.role === "repair")
  if (onlyRepairs && openMustFindings.length > 0) {
    const joinTasks = openTasks.filter(t => isJoinTask(t, q))
    for (let i = 0; i < joinTasks.length; i++) {
      workItems.push({ key: `join-${joinTasks[i]!.n}`, text: "Join with what went live meanwhile", state: "repair" })
    }
    const codeFindings: FindingWithPlain[] = []
    for (let i = 0; i < openMustFindings.length; i++) {
      const f = openMustFindings[i]!
      if (f.plain?.trim()) {
        const text = fitLabel(f.plain, MAX_LINE) || "Repair what the Angel found"
        workItems.push({ key: `finding-${f.n}`, text, state: "repair", proof: f.text })
      } else if (!hasCodeWords(f.text)) {
        const text = fitLabel(f.text.replace(/^Asked for and not there:\s*/i, "Missing: "), MAX_LINE) || "Repair what the Angel found"
        workItems.push({ key: `finding-${f.n}`, text, state: "repair", proof: f.text })
      } else {
        codeFindings.push(f)
      }
    }
    if (codeFindings.length) {
      const count = codeFindings.length
      workItems.push({
        key: `findings-code-${codeFindings[0]!.n}`,
        text: count === 1 ? "Repair what the Angel found" : `Repair what the Angel found (${count} things)`,
        state: "repair",
        proof: codeFindings.map(f => f.text).join("\n"),
      })
    }
  } else {
    for (let i = 0; i < openTasks.length; i++) {
      const t = openTasks[i]!
      const isRepair = t.role === "repair"
      workItems.push({
        key: `open-${t.n}`,
        text: plainTaskLine(t, q),
        state: isRepair ? "repair" : t.state === "running" ? "now" : "next",
      })
    }
  }

  const budget = Math.max(0, 5 - head.length - tail.length)
  const visibleWork: Line[] = []
  if (workItems.length <= budget) {
    visibleWork.push(...workItems)
  } else if (budget >= 2) {
    visibleWork.push(...workItems.slice(0, budget - 1))
    const hidden = workItems.length - (budget - 1)
    visibleWork.push({ key: "open-more", text: `${plural(hidden, "more part")} to build`, state: "next" })
  } else if (budget === 1) {
    visibleWork.push({ key: "open-more", text: `${plural(workItems.length, "part")} left to build`, state: "next" })
  }

  return [...head, ...visibleWork, ...tail].slice(0, 5)
}

export function buildDone(q: Quest, qTasks: readonly Task[], an: QuestAnalysis): Line[] {
  const finished: Task[] = []
  for (let i = 0; i < qTasks.length; i++) if (qTasks[i]!.state === "done") finished.push(qTasks[i]!)
  if (!finished.length) return []

  const finishedAt = (t: Task) => an.doneAtByN?.get(t.n) ?? t.check?.ended ?? t.run?.ended ?? 0
  if (finished.length > 1) finished.sort((a, b) => finishedAt(b) - finishedAt(a) || b.n - a.n)

  let shotTasks: Set<number> | undefined
  if (q.shots?.length) {
    shotTasks = new Set()
    for (let i = 0; i < q.shots.length; i++) {
      const s = q.shots[i]!
      if (s.by === "builder" && s.n !== undefined) shotTasks.add(s.n)
    }
  }

  const out: Line[] = []
  let joinBatch: { key: string; count: number; ms: number; proofs: string[] } | undefined
  let repairBatch: { key: string; count: number; ms: number; proofs: string[] } | undefined
  const flushBatches = () => {
    if (joinBatch) {
      out.push({
        key: joinBatch.key,
        text: joinBatch.count === 1
          ? "Joined with what went live meanwhile."
          : `Joined with what went live meanwhile (${joinBatch.count} times).`,
        state: "done",
        ...(joinBatch.ms > 0 && { ms: joinBatch.ms }),
        ...(joinBatch.proofs.length > 0 && { proof: joinBatch.proofs.join("\n") }),
      })
      joinBatch = undefined
    }
    if (repairBatch) {
      out.push({
        key: repairBatch.key,
        text: repairBatch.count === 1
          ? "Repaired what the Angel found."
          : `Repaired what the Angel found (${repairBatch.count} times).`,
        state: "done",
        ...(repairBatch.ms > 0 && { ms: repairBatch.ms }),
        ...(repairBatch.proofs.length > 0 && { proof: repairBatch.proofs.join("\n") }),
      })
      repairBatch = undefined
    }
  }

  for (let i = 0; i < finished.length; i++) {
    const t = finished[i]!
    let ms = 0
    if (t.run?.ended !== undefined) {
      const endT = t.check?.ended !== undefined ? Math.max(t.run.ended, t.check.ended) : t.run.ended
      ms = Math.max(0, endT - t.run.started)
    }

    if (t.role === "repair" && isJoinTask(t, q)) {
      if (repairBatch) flushBatches()
      const pText = t.result || (t.checked ? "Verified by another checker" : "")
      if (joinBatch) {
        joinBatch.count++
        joinBatch.ms += ms
        if (pText) joinBatch.proofs.push(pText)
      } else {
        joinBatch = { key: `done-${t.n}`, count: 1, ms, proofs: pText ? [pText] : [] }
      }
      continue
    }

    if (t.role === "repair" && (!t.result || hasCodeWords(t.result))) {
      if (joinBatch) flushBatches()
      const pText = t.result || t.summary || (t.checked ? "Verified by another checker" : "")
      if (repairBatch) {
        repairBatch.count++
        repairBatch.ms += ms
        if (pText) repairBatch.proofs.push(pText)
      } else {
        repairBatch = { key: `done-${t.n}`, count: 1, ms, proofs: pText ? [pText] : [] }
      }
      continue
    }

    flushBatches()
    let text = ""
    if (t.result && !hasCodeWords(t.result)) {
      const r = t.result
      if (r.length <= MAX_LINE && !r.includes("\n") && !r.includes(". ") && !NEEDS_CLEAN_REST.test(r)) {
        text = endPunct(r.trim())
      } else {
        text = fitCompleteSentence(r, MAX_LINE, true, true)
      }
    }
    if (!text) {
      text = (t.plain && !hasCodeWords(t.plain) ? fitCompleteSentence(t.plain, MAX_LINE, true, true) : "")
        || (t.summary && !hasCodeWords(t.summary) ? fitCompleteSentence(t.summary, MAX_LINE, true, true) : "")
        || fitCompleteSentence(t.title, MAX_LINE, false)
        || `Finished part ${t.n}.`
    }
    let proof: string | undefined
    if (t.result && text !== t.result) proof = t.result
    else if (shotTasks?.has(t.n)) proof = "Verified with proof picture"
    else if (t.checked) proof = "Verified by another checker"

    out.push({
      key: `done-${t.n}`,
      text,
      state: "done",
      ...(ms > 0 && { ms }),
      ...(proof && { proof }),
    })
  }
  flushBatches()
  return out
}
