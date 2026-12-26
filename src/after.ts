/**
 * After it is live: the whole check of a repository runs once in the background, on the newest version that Ichor brought to the main
 * branch, and only while no quest waits for the workshop. What it finds becomes one repair. No engine here, only what to run and to say.
 */
import type { Project, Prove } from "./types.ts"

export type After = {
  /** The version on the main branch that still has to be checked, or was. */
  commit: string
  run: Prove
  at: number
  state: "waits" | "ok" | "bad"
  /** The quest that repairs what the last one found. While it is open, no second one is made. */
  quest?: number
  /** Where it runs now. */
  on?: { server: string; since: number }
}

/** What stands on the project once new work is on its main branch. */
export function afterLanding(p: Pick<Project, "after">, commit: string, checks: readonly Prove[], now = Date.now()): After | undefined {
  // Without a whole check in these quests, the one that is known goes on.
  const run = checks[0] ?? p.after?.run
  if (!run) return
  const { before: _b, files: _f, ...only } = run
  return { commit, run: only, at: now, state: "waits", ...(p.after?.quest !== undefined && { quest: p.after.quest }) }
}

export const REPAIR_TITLE = "Repair what the whole check found after going live"

export const repairGoal = (what: string, commit: string) => `The whole check of the repository fails on the main branch at ${commit.slice(0, 9)}. This is live already, so repair it with the smallest change, and never by loosening or removing a test.

${what}

True when done: the same check passes.`
