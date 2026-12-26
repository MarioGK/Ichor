// --- Quest active work (Doing) projection ---
import type { Leader, Quest, Run, Task } from "../../../types.ts"
import type { Doing } from "../types.ts"
import type { QuestAnalysis } from "./analyze-runs.ts"
import { isJoinTask, lastBackIsMerge } from "./quest-text.ts"
import { MAX_LINE } from "./shared.ts"
import { fitLabel, hasCodeWords, shortModel } from "./text.ts"

export function buildDoing(
  q: Quest,
  qTasks: readonly Task[],
  an: QuestAnalysis,
  leader: Leader | undefined,
  opts: { live?: boolean; archived?: boolean; guest?: boolean },
): Doing[] {
  if (opts.archived) return []
  if (q.state === "delivered" || q.state === "stopped" || q.state === "stuck" || q.state === "asking" || q.state === "push?") {
    return []
  }

  const out: Doing[] = []
  const meta = (r?: Run) => opts.guest || !r ? {} : { ...(shortModel(r.model) && { model: shortModel(r.model) }), server: r.server, ...((r.from || r.here) && { here: `${r.from ? `Moved here from ${r.from}. ` : ""}${r.here ?? ""}`.trim() }) }
  const leaderName = leader?.name || "The Leader"
  const portrait = leader && { sigil: leader.avatar, wearer: leader.id, level: leader.level }

  if (q.state === "planning") {
    if (q.leader && !q.leader.ended) {
      out.push({
        key: `leader-${q.leader.thread || q.id}`,
        who: leaderName,
        ...portrait,
        kind: "leader",
        does: q.replanned ? `${leaderName} writes a second plan` : `${leaderName} writes the plan`,
        since: q.leader.started,
        ...meta(q.leader),
      })
    } else if (!an.openWait.open) {
      out.push({
        key: `prep-plan-${q.id}`,
        who: "Ichor",
        kind: "ichor",
        does: "Preparing the workspace for planning",
        since: an.lastEvent?.at ?? q.at,
      })
    }
    return out
  }

  if (q.state === "working" || q.state === "paused") {
    for (let i = 0; i < qTasks.length; i++) {
      const t = qTasks[i]!
      if (t.state !== "running") continue
      if (t.check && !t.check.ended) {
        const does = isJoinTask(t, q)
          ? "Verifies the joined work"
          : `Checks: ${fitLabel(t.title, MAX_LINE - 8) || `Part ${t.n}`}`
        out.push({
          key: `check-${t.id}`,
          wearer: t.id,
          who: "Checker",
          kind: "checker",
          does,
          since: t.check.started,
          ...meta(t.check),
        })
      } else if (t.run && !t.run.ended) {
        let who = "Builder"
        let does: string
        if (t.role === "repair") {
          if (isJoinTask(t, q)) {
            if (leader) {
              who = leaderName
              does = `${leaderName} joins it with what went live meanwhile`
            } else {
              does = "Joins it with what went live meanwhile"
            }
          } else {
            const plainFix = t.plain && !hasCodeWords(t.plain) ? fitLabel(t.plain, MAX_LINE - 9) : ""
            does = plainFix
              ? `Repairs: ${plainFix}`
              : "Repairs what the Angel found"
          }
        } else if (t.role === "scout") {
          who = "Scout"
          does = fitLabel(t.title, MAX_LINE) || `Part ${t.n}`
        } else if (t.role === "tester") {
          who = "Tester"
          does = fitLabel(t.title, MAX_LINE) || `Part ${t.n}`
        } else {
          does = fitLabel(t.title, MAX_LINE) || `Part ${t.n}`
        }
        out.push({
          key: `task-${t.id}`,
          who,
          ...(who === leaderName && portrait ? portrait : { wearer: t.id }),
          kind: who === leaderName && leader ? "leader" : "builder",
          does,
          since: t.run.started,
          ...meta(t.run),
        })
      } else if (q.state === "working") {
        out.push({
          key: `ichor-${t.id}`,
          who: "Ichor",
          kind: "ichor",
          does: t.checked
            ? `Putting in finished part: ${fitLabel(t.title, MAX_LINE - 26) || `Part ${t.n}`}`
            : `Preparing check for: ${fitLabel(t.title, MAX_LINE - 21) || `Part ${t.n}`}`,
          since: t.run?.ended ?? an.lastEvent?.at ?? q.at,
        })
      }
    }

    if (!out.length && q.state === "working" && !an.openWait.open && !(!q.anyway && q.behind?.length)) {
      const allDone = qTasks.length > 0 && qTasks.every(t => t.state === "done")
      if (
        (an.lastEvent?.what === "step" && an.lastEvent.step === "join" && an.lastEvent.n === undefined)
        || (allDone && lastBackIsMerge(q))
      ) {
        out.push({
          key: `join-${q.id}`,
          who: leader ? leaderName : "Ichor",
          ...portrait,
          kind: leader ? "leader" : "ichor",
          does: `${leader ? leaderName : "Ichor"} joins it with what went live meanwhile`,
          since: an.lastEvent?.at ?? q.at,
        })
      } else if (qTasks.some(t => t.role === "repair" && t.state === "waiting" && isJoinTask(t, q))) {
        out.push({
          key: `join-${q.id}`,
          who: "Ichor",
          kind: "ichor",
          does: "Preparing to join it with what went live meanwhile",
          since: an.lastEvent?.at ?? q.at,
        })
      } else if (allDone) {
        out.push({
          key: `prep-judge-${q.id}`,
          who: "Ichor",
          kind: "ichor",
          does: "Preparing the finished work for the Angel",
          since: an.lastEvent?.at ?? q.at,
        })
      }
    }
    return out
  }

  if (q.state === "judging") {
    if (q.judge && !q.judge.ended) {
      if (!opts.guest && q.short) {
        out.push({
          key: `short-${q.judge.thread || q.id}`,
          wearer: q.id,
          who: "Checker",
          kind: "checker",
          does: "Quick check after other work went live",
          since: q.judge.started,
          ...meta(q.judge),
        })
      } else {
        out.push({
          key: `judge-${q.judge.thread || q.id}`,
          who: "Angel",
          kind: "judge",
          does: q.small
            ? "The Angel is looking at this small change"
            : q.round > 1
              ? `The Angel verifies the change, round ${q.round}`
              : "The Angel verifies the change",
          since: q.judge.started,
          ...meta(q.judge),
        })
      }
    } else if (!an.openWait.open) {
      const joining = an.lastEvent?.what === "step" && an.lastEvent.step === "join" && an.lastEvent.n === undefined
      if (an.lastEvent?.what === "step" && an.lastEvent.step === "test") {
        out.push({ key: `test-${q.id}`, who: "Ichor", kind: "ichor", does: "All parts together: compiled and tested once", since: an.lastEvent.at })
        return out
      }
      out.push({
        key: `prep-judge-${q.id}`,
        who: joining && leader ? leaderName : "Ichor",
        ...(joining && portrait),
        kind: joining && leader ? "leader" : "ichor",
        does: joining
          ? `${leader ? leaderName : "Ichor"} joins it with what went live meanwhile`
          : "Preparing the Angel",
        since: an.lastEvent?.at ?? q.at,
      })
    }
    return out
  }

  if (q.state === "pushing" && !an.openWait.open) {
    out.push({
      key: `ship-${q.id}`,
      who: "Ichor",
      kind: "ichor",
      does: "Sending the finished work to go live",
      since: an.lastEvent?.at ?? q.at,
    })
    return out
  }

  if (q.state === "going") {
    out.push({
      key: `live-${q.id}`,
      who: "Ichor",
      kind: "ichor",
      does: "Waiting for the live site to update",
      since: q.pushed ?? an.lastEvent?.at ?? q.at,
    })
    return out
  }

  return out
}
