/** Step 1: the Leader plans. */
import { absentPrompt, findAbsentFiles, isOpenQuest, planPaths, readWaits, splitWaitable } from "../absent.ts"
import { closeQuestions, hear, unheard, wordsTotal } from "../ask.ts"
import { PARTS_MOST, canCut, hasSplit, isAutomatedQuest, readSplit, splitLimit, tooBig } from "../campaign.ts"
import { HOUR, replacedWhy } from "../clock.ts"
import { saidSoFar } from "../said-so-far.ts"
import { git } from "../git.ts"
import { brief, heroFor, known, overlap, setField, speak, tavernFor } from "../leaders.ts"
import { limitHit } from "../models.ts"
import * as prompts from "../prompts.ts"
import { planProofProblems } from "../proving.ts"
import { cutScope, keepProblem, scopeChange } from "../proof-scope.ts"
import { questsWait } from "../shop.ts"
import { lookOnly } from "../status.ts"
import { resumeScoutQueue } from "./scout-queue.ts"
import { WORKER_QUEUE } from "../status/shared.ts"
import { all, get, remove, save } from "../store.ts"
import { clockMayReplace, stepIsHeld } from "../stuck.ts"
import * as t3 from "../t3.ts"
import type { Project, Quest, QuestState } from "../types.ts"
import { isLeftover, LEFT, makesNone } from "../leftovers.ts"
import { isMultiRepo, scopedFile, taskRepo } from "../repos.ts"
import { buildsOnNumbers } from "../first.ts"
import { reviewDecision, reviewPlanProblem, scoutsOnly } from "../review-only.ts"
import { TRIES, WAITS_MOST, FINDING_MAX, FINDINGS_MAX, PLAN_TASKS_MAX, type Kept, type KeptTask, hash, message, clean, list, texts, tasksOf, branchOf, fresh, highestTask, unchanged, hasBegun, hasLiveAgent } from "./kept.ts"
import { writeQuest, move, stepEvent, alreadyTaken, closeWait, planned, withThread } from "./record.ts"
import { short, plainLine } from "./say.ts"
import { tellChat } from "../waits.ts"
import { readSigil, type Plan, planLimits, readTasks } from "./plan.ts"
import { intactPlan, ownerPlanFitsWorkers } from "./plan-parallel.ts"
import { sending, pauseTiming, looks, limitReason, runSince, tellRun, settle, halt, over, agent, unusable } from "./threads.ts"
import { taskWaits, wait, gitWait } from "./waits.ts"
import { attend, keepSlot, handleToolAsk, handleShorterAsking } from "./turn.ts"
import { restOf, isRestChild, campaignSiblings, applySplit, readCut, applyCut } from "./cut.ts"
import { canAutoCut } from "./hour.ts"
import { buildOnBlockers, buildsOnWhy, holdBehind } from "./builds-on.ts"
import { attemptKey, recoverWorker, workerSlot } from "./worker-start.ts"
import { wakeQuest } from "../quests.ts"

/** If the last ```json fence contains an object whose JSON.parse throws a SyntaxError, return its exact message. */
export function jsonFenceSyntaxError(text: string): string | undefined {
  const starts = [...text.matchAll(/^[ \t]*```json[ \t]*\r?\n/gim)]
    .map(m => m.index + m[0].length)
    .slice(-20)
    .reverse()
  for (const from of starts) {
    const rest = text.slice(from)
    const close = /^[ \t]*```[ \t]*\r?$/m.exec(rest)
    const body = (close ? rest.slice(0, close.index) : rest).trim()
    if (!body.startsWith("{")) continue
    try {
      JSON.parse(body)
    } catch (e) {
      if (e instanceof SyntaxError) return e.message
    }
  }
}

export function jsonErrorPrompt(err: string): string {
  return `Your last JSON plan could not be parsed (JSON.parse error: ${err}). Fix the JSON syntax and resend the whole plan in a single \`\`\`json block.`
}

/** Quest numbers referenced in `waits` that already exist in this project and are delivered or closed. */
export function closedWaits(
  raw: unknown,
  selfN: number,
  quests: readonly Pick<Quest, "n" | "state" | "pushed">[],
): { n: number; status: "delivered" | "stopped" | "pushed" }[] {
  if (!Array.isArray(raw)) return []
  const byN = new Map<number, Pick<Quest, "n" | "state" | "pushed">>()
  for (const o of quests) if (o.n !== selfN && !isOpenQuest(o)) byN.set(o.n, o)
  const seen = new Set<number>()
  const out: { n: number; status: "delivered" | "stopped" | "pushed" }[] = []
  for (const v of raw.slice(0, 50)) {
    const n = typeof v === "number" ? v : typeof v === "string" && /^\d+$/.test(v.trim()) ? Number(v.trim()) : NaN
    if (!Number.isInteger(n) || n <= 0 || n === selfN || seen.has(n)) continue
    const o = byN.get(n)
    if (!o) continue
    seen.add(n)
    out.push({ n, status: o.state === "delivered" ? "delivered" : o.state === "stopped" ? "stopped" : "pushed" })
  }
  return out.sort((a, b) => a.n - b.n)
}

export function closedWaitsPrompt(closed: readonly { n: number; status: string }[]): string {
  const items = closed.map(c => `quest ${c.n} (${c.status})`)
  const list = items.length === 1 ? items[0]! : `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
  return `Cannot wait for ${list}: already finished/closed. Return the full plan now in the same JSON block without waiting on them.`
}

export function planBlockers(q: Kept) {
  if (q.anyway) {
    const first = restOf(q)
    return first ? [first] : []
  }
  const fromWords = !tasksOf(q).length && !q.replanned && !q.advice
  return buildOnBlockers(q, { afterOnly: !fromWords }).filter(o => (q.after ?? []).includes(o.n) || !o.plan)
}

export async function planning(p: Project, q: Kept) {
  if (get("project", p.id)?.archived) return
  const B = branchOf(q)
  if (!q.leader) {
    if (q.state !== "planning" || q.resuming || stepIsHeld(q, "leader")) return
    let token = q.workerStart?.token
    const adopt = (r: Awaited<ReturnType<typeof agent>>, had: number) => {
      const now = fresh(q)
      if (!("wait" in r) && (now?.leader?.thread === r.thread || now?.threads?.includes(r.thread))) return
      const pending = now?.workerStart
      // A proven empty lookup clears its own intent before reporting the queue.
      if (pending?.token !== token && (pending || !("wait" in r) || r.wait !== WORKER_QUEUE)) return
      if (!now || !workerSlot(p, q).current() || planBlockers(now).length) {
        if (!("wait" in r) && !pending && !token) return halt(r)
        return
      }
      if (pending && (pending.key !== attemptKey(now) || (!("wait" in r) &&
          (!token || pending.server !== r.server || pending.branch !== r.branch)))) return
      if ("wait" in r) return wait(now, r)
      const leaderRun = hear(r, r.heard ?? pending?.had ?? had)
      if (get("project", p.id)?.archived || !move(q, { leader: leaderRun, workerStart: undefined, starts: (now.starts ?? 0) + 1, absentAsked: undefined, cutAsked: undefined, retryShorter: undefined, threads: withThread(now, r.thread), why: undefined }, ...closeWait(now), { what: "leader", who: now.hero, server: r.server, model: r.model, why: limitReason(p, now, "leader", r.model) })) return halt(r)
      const afterStart = fresh(q)
      if (afterStart && unheard(afterStart, leaderRun).length > 0) wakeQuest(q.id)
    }
    if (q.workerStart) {
      if (planBlockers(q).length) return
      if (await resumeScoutQueue(p, q)) return
      return adopt(await recoverWorker(p, q, q.workerStart), q.workerStart.had)
    }
    const existing = tasksOf(q)
    if (isLeftover(q) && !existing.length && questsWait() && Date.now() - q.at < 2 * LEFT.everyMs)
      return void wait(q, { wait: "Small things left over begin when no wish of a person waits for a workshop.", cause: "quest" })
    const doneTasks = existing.filter(t => t.state === "done")
    const keepBranch = !!q.replanned || !!q.advice || doneTasks.length > 0
    const blockers = planBlockers(q)
    if (blockers.length) return void holdBehind(q, blockers, { why: buildsOnWhy(blockers) })
    const waitedBeforePlan = !!q.behind?.length
    if (waitedBeforePlan) {
      const cleared = move(q, { behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, why: undefined }, ...closeWait(q))
      if (!cleared) return
      q = cleared
    }
    // Before there are tasks, nothing on this branch counts. When replanning, keep the finished work on the quest branch.
    stepEvent(q, "branch")
    const mergeMain = keepBranch && (waitedBeforePlan || !!q.after?.length)
    const made = await git(p, keepBranch
      ? `if ! git rev-parse -q --verify "refs/remotes/origin/$B" >/dev/null; then
  git push -q origin "refs/remotes/origin/$MAIN:refs/heads/$B"
elif [ "\${MERGE_MAIN:-0}" = "1" ]; then
  git checkout -q -B plan "origin/$B"
  if ! git merge-base --is-ancestor "origin/$MAIN" HEAD; then
    if git merge -q --no-edit -m "Merge $MAIN into $B" "origin/$MAIN" >/dev/null 2>&1; then
      git push -q origin "HEAD:refs/heads/$B"
    else
      git merge --abort 2>/dev/null || true
    fi
  fi
fi`
      : `git push -q -f origin "refs/remotes/origin/$MAIN:refs/heads/$B"`, { B, ...(mergeMain && { MERGE_MAIN: "1" }) })
    if (get("project", p.id)?.archived) return
    if (!made.ready) return wait(q, gitWait(made.err))
    if (!made.ok) throw new Error(`The branch of the quest could not be made: ${made.err}`)
    const afterGit = fresh(q)
    if (!afterGit || afterGit.state !== "planning") return
    if (afterGit.wait || afterGit.why) {
      const cleared = move(afterGit, { why: undefined }, ...closeWait(afterGit))
      if (!cleared) return
      q = cleared
    }
    let hero = q.hero ? get("leader", q.hero) : undefined
    if (!hero) {
      hero = heroFor(p, q)
      const now = fresh(q) ?? q
      move(q, { hero: hero.id }, ...(alreadyTaken(now, hero.id) ? [] : [{ what: "taken" as const, who: hero.id }]))
    }
    const starts = ((fresh(q) ?? q).starts ?? 0) + 1
    const had = wordsTotal(q)
    const base = keepBranch ? `origin/${B}` : `origin/${p.branch}`
    const startAt = highestTask(q, existing) + 1
    const remembered = known(p, q, { leader: hero, godOnly: true })
    const siblings = campaignSiblings(q)
    const maxParts = splitLimit(q.id, siblings)
    const allowCut = maxParts > 1 && !q.reviewOnly && !keepBranch && canCut({ ...q, isRest: isRestChild(q) }, doneTasks.length)
    const godNote = q.godNote?.step === "plan" ? q.godNote.text : undefined
    const r = await agent(p, "leader", q.id, { onIntent: id => { token = id }, title: t3.titles.leader(q, hero), base, had, branch: `${B}-plan-${starts}`, media: q.media, instead: q.instead, noteText: (q.words ?? []).join("\n"), forceWords: !!q.soundFailed?.leader,
      message: files => keepBranch
        ? prompts.replan(p, q, { earlier: q.slow?.said, brief: brief(hero, q), remembered, godNote, tavern: tavernFor(p, q), files, questBranch: B, done: doneTasks, failed: existing.filter(t => t.state === "stuck"), left: existing.filter(t => t.state !== "done" && t.state !== "stuck"), startAt, siblings, autoCut: canAutoCut(q) })
        : prompts.leader(p, q, { earlier: q.slow?.said, on: buildOnBlockers(q), brief: brief(hero, q), remembered, godNote, tavern: tavernFor(p, q), files, siblings, maxParts, canCut: allowCut }) })
    return adopt(r, had)
  }
  if (q.leader.absentRetry && Date.now() < q.leader.absentRetry.at) return
  const att = await attend(p, { who: "leader", questId: q.id })
  if (att.handled) return
  const { q: now, run: r, look: l } = att
  if (l.state === "busy") {
    const cur = l.link && l.link !== r.link ? save("quest", { ...now, leader: { ...r, link: l.link } }) as Kept : now
    const overMs = Date.now() - runSince(r) - HOUR.plan
    if (!cur.slow?.leader && overMs > 0 && clockMayReplace(cur, "plan", r, overMs)) {
      const why = replacedWhy("leader"), said = await saidSoFar(r)
      if (!fresh(q)?.leader || !unchanged(fresh(q)!.leader!, r)) return
      if (move(cur, { leader: undefined, slow: { ...cur.slow, leader: true, ...(said && { said }) }, why }, { what: "lost", who: "leader", server: r.server, model: r.model, cause: "answer", why })) void halt(r)
    }
    return
  }
  const askLeaderOnce = async (cur: Kept, prompt: () => string, failLabel: string, markAsked = false): Promise<boolean> => {
    const current = () => {
      const latest = fresh(cur)
      if (get("project", p.id)?.archived || !latest || latest.absentAsked || !unchanged(latest.leader, r)) return
      if (latest.state === "planning" || (latest.state === "paused" && latest.before === "planning")) return latest
    }
    if (sending.has(r.thread) || current()?.state !== "planning") return true
    try {
      await tellRun(r, () => {
        if (current()?.state !== "planning") throw new Error("The Leader is no longer planning.")
        return prompt()
      }, next => {
        const latest = current()
        if (!latest) return
        const leader = {
          ...next, absentRetry: undefined,
          ...(markAsked && { asked: { state: "sent" as const, count: l.runCount, since: next.started } }),
          seen: next.seen ?? hash(l.text),
          seenCount: next.seenCount ?? l.runCount,
        }
        move(latest, { leader, absentAsked: true, why: undefined })
      })
    } catch (e) {
      const latest = current()
      if (!latest?.leader) return true
      if (e instanceof t3.Asking) {
        looks.delete(r.thread)
        await handleToolAsk(p, latest, { who: "leader", questId: latest.id }, latest.leader, e)
        return true
      }
      const at = Date.now(), since = latest.leader.absentRetry?.since ?? at
      const why = `Could not ask the Leader for a new plan: ${message(e)}`
      if (latest.state === "planning" && at - since >= pauseTiming.lostMs)
        unusable(latest, "leader", r, { ...l, state: "failed", why }, failLabel)
      else move(latest, { leader: { ...latest.leader, absentRetry: { since, at: at + pauseTiming.lookMs } }, why })
    }
    return true
  }
  const a = l.state === "done" && !limitHit(l) ? t3.answer<Plan>(l.text) : undefined
  if (!a) {
    const jsonErr = l.state === "done" && !limitHit(l) ? jsonFenceSyntaxError(l.text) : undefined
    if (jsonErr && !now.absentAsked && (now.tries ?? 0) < TRIES) {
      await askLeaderOnce(now, () => jsonErrorPrompt(jsonErr), "The request for corrected JSON failed", true)
      return
    }
    return unusable(now, "leader", r, l, "The Leader made no plan")
  }
  if (now.reviewOnly) {
    const problem = reviewPlanProblem(a, hasSplit(a))
    if (problem) return unusable(now, "leader", r, { ...l, why: problem }, scoutsOnly)
  }
  const named = new Set([...buildsOnNumbers(now), ...(now.after ?? [])])
  const handleAbsent = async (cur: Kept, hits: { quest: number; files: string[] }[], explicit = false): Promise<boolean> => {
    const projectQuests = all("quest").filter(o => o.project === p.id)
    const openNow = new Set(projectQuests.filter(o => o.id !== cur.id && isOpenQuest(o)).map(o => o.n))
    const active = hits.filter(h => openNow.has(h.quest))
    if (!active.length) return false
    const excessive = explicit && active.filter(h => !named.has(h.quest)).length > WAITS_MOST
    const { wait: waitNums, cannot } = excessive ? { wait: [], cannot: active } : splitWaitable(cur, active, projectQuests, buildsOnNumbers)
    // The queue already holds builders for named work. Keep a plan that acknowledges it.
    if (explicit && !cannot.length && waitNums.every(n => named.has(n)) && Array.isArray(a.tasks) && a.tasks.length) return false
    if (waitNums.length) {
      // A waits-only answer must also hold the next Leader, even if the prerequisite has a plan.
      const after = [...new Set([...(cur.after ?? []), ...waitNums])].sort((a, b) => a - b)
      const putAside = move(cur, { after, leader: undefined, absentAsked: undefined, cutAsked: undefined, retryShorter: undefined, state: "planning", why: undefined })
      if (putAside) void settle(r)
      return true
    }
    if (cannot.length && !cur.absentAsked) {
      return askLeaderOnce(cur, () => absentPrompt(cannot), "The request for a new plan failed")
    }
    return false
  }
  // absentAsked limits correction messages, not the waits a corrected answer can name.
  if (Array.isArray(a.waits)) {
    const projectQuests = all("quest").filter(o => o.project === p.id)
    const openSet = new Set(projectQuests.filter(o => o.id !== now.id && isOpenQuest(o)).map(o => o.n))
    const waitNums = readWaits(a.waits, now.n, openSet)
    if (waitNums.length && await handleAbsent(now, waitNums.map(quest => ({ quest, files: [] })), true)) return
    if (!waitNums.length && a.waits.length > 0 && !hasSplit(a) && !(Array.isArray(a.tasks) && a.tasks.length) && !now.absentAsked && (now.tries ?? 0) < TRIES) {
      const closed = closedWaits(a.waits, now.n, projectQuests)
      if (closed.length && await askLeaderOnce(now, () => closedWaitsPrompt(closed), "The request for a new plan failed")) return
    }
  }
  const existing = tasksOf(now)
  const doneTasks = existing.filter(t => t.state === "done")
  const keepBranch = !!now.replanned || !!now.advice || doneTasks.length > 0
  const maxParts = splitLimit(now.id, campaignSiblings(now))
  const allowCut = maxParts > 1 && !now.reviewOnly && !keepBranch && canCut({ ...now, isRest: isRestChild(now) }, doneTasks.length)
  if (hasSplit(a)) {
    if (!allowCut) {
      const why = now.part
        ? "This quest is already a part of a cut and cannot be cut again."
        : isAutomatedQuest(now) || isRestChild(now)
          ? "This quest is automated or a follow-up from an earlier cut and cannot be cut."
          : now.rest?.quest !== undefined || now.rest?.pageOnly
            ? "This quest already had work moved out and cannot be cut."
            : "Keep this quest together. Return one plan with all required tasks."
      return unusable(now, "leader", r, { ...l, why }, "The Leader tried to cut when no cut is allowed")
    }
    const splitRes = readSplit(a, now.campaign?.name || now.title, maxParts)
    if (!splitRes.ok) {
      const detail = splitRes.problems.join("; ")
      const label = "The cut needs changes"
      const nextTries = (now.tries ?? 0) + 1
      if (nextTries >= TRIES) return unusable(now, "leader", r, { ...l, why: detail }, label)
      try {
        await tellRun(r, () => prompts.badSplit(splitRes.problems), keepSlot({ who: "leader", questId: now.id }, r.thread))
      } catch {
        if (get("project", p.id)?.archived) return
        const cur = fresh(now)
        if (cur?.state === "planning" && cur.leader && unchanged(cur.leader, r))
          return unusable(cur, "leader", r, { ...l, why: detail }, label)
        return
      }
      if (get("project", p.id)?.archived) return
      const cur = fresh(now)
      if (cur?.state === "planning" && cur.leader?.thread === r.thread) {
        const why = `${label}: ${detail}`
        move(cur, { tries: nextTries, why }, { what: "lost", who: "leader", server: r.server, model: r.model, cause: "answer", why })
      }
      return
    }
    applySplit(p, now, r, a, splitRes.split)
    return
  }
  const tooLong = planLimits(a)
  const badProof = planProofProblems(a.tasks, PLAN_TASKS_MAX, a.tests)
  if (tooLong.length || badProof.length) {
    const detail = [...tooLong, ...badProof].join("; ")
    const label = tooLong.length && badProof.length ? "The plan needs changes" : tooLong.length ? "The plan was too long" : "The plan had no usable proof"
    const nextTries = (now.tries ?? 0) + 1
    if (nextTries >= TRIES) return unusable(now, "leader", r, { ...l, why: detail }, label)
    try {
      await tellRun(r, () => prompts.shorter(tooLong, badProof), keepSlot({ who: "leader", questId: now.id }, r.thread, { toolAsking: undefined }))
    } catch (e) {
      if (e instanceof t3.Asking) return handleShorterAsking(p, now, r, { tooLong, badProof }, e)
      if (get("project", p.id)?.archived) return
      const cur = fresh(now)
      if (cur?.state === "planning" && cur.leader && unchanged(cur.leader, r))
        return unusable(cur, "leader", r, { ...l, why: detail }, label)
      return
    }
    if (get("project", p.id)?.archived) return
    const cur = fresh(now)
    if (cur?.state === "planning" && cur.leader?.thread === r.thread) {
      const why = `${label}: ${detail}`
      move(cur, { tries: nextTries, why }, { what: "lost", who: "leader", server: r.server, model: r.model, cause: "answer", why })
    }
    return
  }
  const tasks = readTasks(a.tasks, p, keepBranch ? { after: highestTask(now, existing), done: doneTasks.map(t => t.n) } : {})
  const requestedCut = !now.reviewOnly && now.advice?.startsWith(prompts.SMALLER)
  const smaller = requestedCut && (canAutoCut(now) || makesNone(now) || !!now.rest?.pageOnly || now.rest?.quest !== undefined)
  if (requestedCut && !smaller && (a.rest || (Array.isArray(a.movedFindings) && a.movedFindings.length)))
    return unusable(now, "leader", r, { ...l, why: "Keep all remaining work on this quest." }, "The plan moved work to a new quest")
  // A retry of a failed implementation can still cover the whole wish with replacement tasks.
  const retry = smaller && now.replanned && existing.some(t => t.state === "stuck") && tasks.length &&
    !now.findings?.some(f => f.open) && a.rest === undefined && a.movedFindings === undefined && a.restWait === undefined
  const cut = smaller ? readCut(now, a) : undefined
  if (smaller && !retry && (!cut || !Array.isArray(a.tasks) || tasks.length !== a.tasks.length))
    return unusable(now, "leader", r, l, "The smaller plan needs a goal with True when done, open must numbers and a prerequisite or empty string")
  const kept = cut ? keepProblem(existing, a.keep) : undefined
  if (kept) return unusable(now, "leader", r, { ...l, why: kept }, kept)
  if (!tasks.length && !(cut && doneTasks.some(t => t.role === "builder" || (t.role === "repair" && !(t as KeptTask).merge))))
    return unusable(now, "leader", r, l, "The Leader made no plan")
  const big = allowCut && !now.cutAsked && !lookOnly(tasks) ? tooBig(tasks) : undefined
  if (allowCut && !now.cutAsked && !lookOnly(tasks) && Array.isArray(a.tasks) && a.tasks.length > PARTS_MOST && !intactPlan(a.tasks, tasks))
    return unusable(now, "leader", r, l, "Give every task a unique positive number, title and brief. Check all dependencies for missing tasks or cycles.")
  const parallel = big && a.ask !== true && ownerPlanFitsWorkers(p, now, tasks)
  if (big && !parallel) {
    const marked = move(now, { cutAsked: true })
    if (!marked) return
    try {
      await tellRun(r, () => prompts.askCut(big, maxParts), keepSlot({ who: "leader", questId: marked.id }, r.thread))
    } catch {}
    return
  }
  const all_ = [...(keepBranch ? doneTasks : []), ...tasks]
  const reviewOnly = reviewDecision(now, all_) ?? false
  // Several looked side by side: one more reads all of it and gives one answer.
  if (reviewOnly && all_.filter(t => !all_.some(o => o.after.includes(t.n))).length > 1) {
    const join = {
      n: Math.max(highestTask(now, existing), ...tasks.map(t => t.n)) + 1,
      title: "Join the answers", role: "scout" as const, after: all_.map(t => t.n), files: [], held: undefined,
      brief: "Join the reports of the earlier tasks into one short answer. Say where they disagree, and merge suggestions that are the same. Look again only where they disagree.",
      done_means: "One answer covers every report.",
    }
    tasks.push(join)
  }
  let latest = now
  if (!now.absentAsked) {
    const paths = reviewOnly ? [] : planPaths(tasks)
    const openNums = all("quest").filter(o => o.project === p.id && o.id !== now.id && isOpenQuest(o) && !named.has(o.n)).map(o => o.n)
    if (paths.length && openNums.length) {
      const found = await findAbsentFiles(p, now, paths, openNums, { keepBranch })
      if (get("project", p.id)?.archived) return
      if ("wait" in found) return wait(fresh(now), gitWait(found.wait.replace(/^Git waits:\s*/, "")))
      const cur = fresh(now)
      if (cur?.state !== "planning" || !cur.leader || !unchanged(cur.leader, r)) return
      if (found.hits.length && await handleAbsent(cur, found.hits)) return
      latest = cur
    }
  }
  latest = fresh(latest) ?? latest
  if (latest.state !== "planning" || !latest.leader || !unchanged(latest.leader, r) || unheard(latest, latest.leader).length > 0) return
  const hourRest = !reviewOnly && !smaller && latest.clock?.again && typeof a.rest === "string" ? clean(a.rest, a.rest.length) : ""
  if (hourRest && !canAutoCut(latest) && latest.rest?.quest === undefined && !latest.rest?.pageOnly && !makesNone(latest))
    return unusable(latest, "leader", r, { ...l, why: 'Automatic "Rest of quest" follow-ups are off; plan the full remaining wish here without "rest".' }, 'The plan moved work to "rest"')
  if (cut) applyCut(p, latest, cut, all_.map(t => t.title))
  // A restart between individual task saves must never classify a partial mixed plan.
  if (latest.reviewOnly === undefined) latest = writeQuest(fresh(latest) ?? latest, { reviewOnly })
  const existingNow = tasksOf(latest)
  // Before the unfinished parts go: what their checks said is kept with the cut.
  const scope = cut ? cutScope({ tasks: existingNow, keep: texts(a.keep, 200, 2_000), tests: texts(a.tests, FINDINGS_MAX, FINDING_MAX), had: fresh(latest)?.proofs, before: latest.scope }) : undefined
  const scoped = scope ? scopeChange(fresh(latest) ?? latest, scope, existingNow) : undefined
  for (const t of existingNow) if (t.state !== "done") {
    if (t.run) void (t.run.ended ? settle(t.run) : halt(t.run))
    if (t.check) void (t.check.ended ? settle(t.check) : halt(t.check))
    taskWaits.delete(t.id)
    closeQuestions(latest, "The task was removed.", x => x.task === t.n)
    remove("task", t.id)
  }
  for (const t of tasks) save("task", { id: `${q.id}-${t.n}`, quest: q.id, ...t, files: t.files.length ? t.files : undefined, state: "waiting", tries: 0 })
  const gets = plainLine(a.gets)
  const sigil = readSigil(a.sigil)
  const plan: NonNullable<Quest["plan"]> = {
    summary: clean(a.summary) || q.title,
    ...(gets && { gets }),
    ...(sigil && { sigil }),
    tests: texts(a.tests, FINDINGS_MAX, FINDING_MAX),
    risks: texts(a.risks, 8, 300),
    assumed: texts(a.assumed, FINDINGS_MAX, FINDING_MAX),
    hard: Math.min(5, Math.max(1, Math.round(Number(a.hard)) || 1)),
  }
  const ask = a.ask === true
  // Scouts change nothing, so their files hold up nobody.
  const multi = isMultiRepo(p)
  const files = reviewOnly ? [] : [...new Set([...(keepBranch ? latest.files ?? [] : []), ...tasks.flatMap(t => t.role === "scout" ? [] : t.files.map(f => scopedFile(taskRepo(p, t), f, multi)))])]
  const nextState: QuestState = ask ? "asking" : "working"
  const nextLeader = over(r, l.link)
  const storedTasks = tasksOf(latest)
  const resuming = nextState === "working" && (latest.began !== undefined || hasBegun(latest, storedTasks)) && !hasLiveAgent({ ...latest, leader: nextLeader }, storedTasks)
  // Use the answer before task renumbering and moving findings change what a replay sees.
  const planId = hash(JSON.stringify([r.thread, r.started, a.tasks, a.summary, a.tests, a.ask, a.judge, a.rest, a.movedFindings, a.restWait]))
  const next = move(latest, { ...scoped, leader: nextLeader, absentAsked: undefined, cutAsked: undefined, plan, files, helped: texts(a.helped, 8, 60), advice: undefined, ...(latest.godNote?.step === "plan" && { godNote: undefined }), state: nextState, ...(nextState === "working" && latest.ready === undefined && { ready: Date.now() }), ...(resuming && { resuming: true }), why: undefined, tries: 0 }, ...closeWait(latest), ...planned(latest, planId))
  if (!next) return
  if (next.hero) setField(next.hero, a.field)
  if (hourRest) applyCut(p, next, { items: [hourRest], moved: [], wait: "" }, tasks.map(t => t.title))
  overlap(next)
  for (const m of list(a.tavern, 4)) {
    const text = clean(typeof m === "string" ? m : m?.text, 600)
    if (text && next.hero) speak(p.id, { quest: q.id, from: next.hero, kind: "leader", text })
  }
  void settle(r)
  if (ask) tellChat(`asking-${next.id}-${planId}`, next.project, short(next), { quest: next.id })
}
