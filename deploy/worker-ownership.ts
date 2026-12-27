import type { Kept, KeptTask } from "../src/engine/kept.ts"
import { reconcileWriter } from "../src/engine/worker-ownership.ts"
import { hide } from "../src/secret.ts"
import { all, get, readWorkerStore } from "../src/store.ts"

const args = process.argv.slice(2)
const recover = args[0] === "--recover"
if (recover) args.shift()
const project = args[0] === "--project" ? args.splice(0, 2)[1] : undefined
if (!args.length || args.some(a => !/^[1-9]\d*:[1-9]\d*$/.test(a)) || (recover && (!project || args.length !== 1))) {
  console.error("bun deploy/worker-ownership.ts [--project ID] Q:T ... | --recover --project ID Q:T")
  process.exit(2)
}
try {
  for (const pair of args) {
    await readWorkerStore()
    const [qn, tn] = pair.split(":").map(Number)
    const quests = all("quest").filter(q => q.n === qn && (!project || q.project === project)) as Kept[]
    const q = quests.length === 1 ? quests[0] : undefined
    const p = q && get("project", q.project)
    const tasks = all("task").filter(t => t.quest === q?.id && t.n === tn) as KeptTask[]
    if (!q || !p || tasks.length !== 1) {
      console.error(pair, "Missing or ambiguous task. Specify the exact workspace ID with --project.")
      process.exitCode = 1
      continue
    }
    const report = await reconcileWriter(p, q, tasks[0]!, recover ? "recover" : "inspect", readWorkerStore)
    const activeWriters = report.evidence.filter(e => e.active).length
    console.log(hide(JSON.stringify({ pair, activeWriters, ...report })))
    if (report.state === "blocked") process.exitCode = 1
  }
} catch {
  console.error("Could not read worker records. No replacement is safe.")
  process.exitCode = 1
}
