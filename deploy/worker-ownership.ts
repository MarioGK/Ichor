import type { Kept, KeptTask } from "../src/engine/kept.ts"
import { reconcileWriter } from "../src/engine/worker-ownership.ts"
import { hide } from "../src/secret.ts"
import { all, get, readWorkerStore } from "../src/store.ts"
import { observeAttempt } from "./provider-diagnostics.ts"

export async function workerOwnership(args: string[], refresh = readWorkerStore, output: Pick<Console, "log" | "error"> = console) {
  const recover = args[0] === "--recover"
  if (recover) args.shift()
  const scoped = args[0] === "--project"
  const project = scoped ? args.splice(0, 2)[1] : undefined
  if (!args.length || (scoped && !project?.trim()) || (recover && (!project || args.length !== 1)) ||
      args.some(a => !/^[1-9]\d*:[1-9]\d*$/.test(a) || !a.split(":").every(n => Number.isSafeInteger(Number(n))))) {
    output.error("bun deploy/worker-ownership.ts [--project ID] Q:T ... | --recover --project ID Q:T")
    return 2
  }
  let exit = 0
  for (const pair of args) {
    try {
      await refresh()
      const [qn, tn] = pair.split(":").map(Number)
      const quests = all("quest").filter(q => q.n === qn && (!project || q.project === project)) as Kept[]
      const q = quests.length === 1 ? quests[0] : undefined
      const p = q && get("project", q.project)
      const tasks = all("task").filter(t => t.quest === q?.id && t.n === tn) as KeptTask[]
      const t = tasks.length === 1 ? tasks[0] : undefined
      if (!q || !p || !t) {
        output.error(pair, "Missing or ambiguous task. Specify the exact workspace ID with --project.")
        exit = 1
        continue
      }
      const report = await reconcileWriter(p, q, t, recover ? "recover" : "inspect", refresh)
      const evidence = []
      for (const item of report.evidence) {
        if (recover) {
          evidence.push(item)
          continue
        }
        const observation = await observeAttempt(p, item)
        const { server, thread, branch, started, status, ownership, saved, blocker } = item
        evidence.push({ server, thread, branch, started, status, ownership, saved, blocker,
          ...observation, ownershipActive: item.active ?? null, turnActive: observation.active,
          active: item.active || observation.active === true ? true : observation.active ?? item.active ?? null })
      }
      const activeWriters = evidence.filter(e => e.active).length
      output.log(hide(JSON.stringify({ pair, activeWriters, pendingLaunch: !!t.workerStart,
        state: report.state, why: report.why, evidence })))
      if (report.state === "blocked") exit = 1
    } catch {
      output.error(pair, "Could not read worker records. No replacement is safe.")
      exit = 1
    }
  }
  return exit
}

if (import.meta.main) process.exitCode = await workerOwnership(process.argv.slice(2))
