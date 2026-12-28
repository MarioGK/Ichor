/** Faults go back to be repaired, or it is said that it does not get on. */
import type { Finding, MergeFrom, Quest, Run } from "../types.ts"
import { scoutsOnly } from "../review-only.ts"
import { ROUNDS, type Kept, tasksOf, fresh } from "./kept.ts"
import { type Event, move } from "./record.ts"
import { stuck, mainFrom } from "./say.ts"
import { lastTryBranch, leaveLane } from "./lane.ts"
import { addRepairTask } from "./orders.ts"
import { clearReposTransient } from "./quest-repos.ts"
import type { Fix } from "./together.ts"

export const ROUNDS_MOST = 6
/** A single slow test of one quest held up the workshop for all the others for minutes (25 December 2026). */
export const TEST_MOST = { seconds: 240 }
/** So often the shared test may fail before it is said that it does not get on. */
export const TEST_ROUNDS = 6

/** Back to the party, three rounds (up to six while every must finding is new), and then stuck with what is left. */
export function repair(
  from: Kept,
  problems: string[],
  judge?: Run,
  merge = false,
  extra: { files?: string[]; repo?: string; other?: string; from?: MergeFrom; roundBump?: boolean; title?: string; findings?: Finding[]; findingNums?: number[]; allNew?: boolean; asked?: Quest["asked"]; fixes?: Fix[]; tested?: boolean } = {},
) {
  const now = fresh(from)
  if (now?.state !== from.state) return
  if (now.reviewOnly) return stuck(now, scoutsOnly, "plans")
  const roundBump = extra.roundBump ?? !merge
  if (now.small && roundBump && now.round >= 2) {
    return void leaveLane(now, `Second quick look still found problems: ${problems.join(" ")}`, lastTryBranch(now))
  }
  const merges = (now.merges ?? 0) + (merge ? 1 : 0)
  const found = merge ? now.found : [...(now.found ?? []), `Round ${now.round}: ${problems.join(" ")}`.slice(0, 1_500)]
  const back: Event = {
    what: "back", n: now.round, server: judge?.server, model: judge?.model,
    cause: merge ? "merge" : "fault", ...(merge && { from: extra.from ?? mainFrom(now) }),
    repairSource: merge ? "merge" : extra.tested ? "check" : judge ? "judge" : undefined,
    why: problems.join(" "),
  }
  const testRounds = (now.testRounds ?? 0) + (roundBump && extra.tested ? 1 : 0)
  const judged = now.round - testRounds + (roundBump && extra.tested ? 1 : 0)
  if (roundBump && (extra.tested ? testRounds > TEST_ROUNDS : judged >= ROUNDS_MOST || (judged >= ROUNDS && !extra.allNew))) {
    const left = extra.findingNums?.length
      ? { findings: extra.findingNums, tested: !!extra.tested, ...(extra.files?.length ? { files: extra.files.slice(0, 40) } : {}) }
      : undefined
    return stuck(
      from,
      `It did not pass in ${now.round} rounds. Tried: ${tasksOf(now).map(t => t.summary ? `${t.title} (${t.summary.slice(0, 120)})` : t.title).join("; ").slice(0, 600)}. Still wrong: ${problems.join(" ")}`,
      "rounds",
      { found, ...(extra.findings && { findings: extra.findings }), ...(extra.asked && { asked: extra.asked }), left, judge, short: undefined },
      back,
    )
  }
  const nextRepos = clearReposTransient(now.repos, merge ? ["provedCommit", "moved"] : ["provedCommit", "passed"])
  if (move(from, {
    state: "working",
    resuming: true,
    round: now.round + (roundBump ? 1 : 0),
    ...(testRounds && { testRounds }),
    merges,
    found,
    ...(extra.findings && { findings: extra.findings }),
    ...(extra.asked && { asked: extra.asked }),
    left: undefined,
    judge: undefined,
    short: undefined,
    provedCommit: undefined,
    ...(nextRepos && { repos: nextRepos }),
    alone: undefined,
    trying: undefined,
    clash: undefined,
    ...(!merge && { passed: undefined }),
    ...(merge && { moved: undefined }),
    ...(now.godNote?.step === "judge" && { godNote: undefined }),
    tries: 0,
    why: undefined,
  }, back)) {
    if (!merge && extra.fixes?.length) for (const f of extra.fixes) addRepairTask(now, f.problems, { title: extra.title, files: f.files ?? extra.files, repo: f.repo ?? extra.repo, tested: extra.tested, owner: f.owner })
    else addRepairTask(now, problems, { title: extra.title, files: extra.files, repo: extra.repo, merge, other: extra.other, tested: extra.tested })
  }
}
