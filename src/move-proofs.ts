/** Existing Ichor plans added a corrected proof without replacing the earlier commands.
 * Run once in the writer, after opening the store. Match only these plans and exact commands. */
import { fixLine, withCommands, type CommandFix } from "./command-fix.ts"
import type { Kept, KeptTask } from "./quests.ts"
import type { Proof } from "./types.ts"
import { all, save } from "./store.ts"

const train = 'bun deploy/trial.ts "a change that two of a train both made stays for the other"'
const question = 'bun deploy/trial.ts "t3.send no-repeat"'
const oldOwner = "ICHOR_TRIAL_JOBS=4 bun deploy/trial.ts 'owner answers'"
const ownerFile = "deploy/trials/owner-answers.ts"
const broad = 'bun deploy/trial.ts "the train: finished quests that wait are joined"'
const checkout = "git fetch -q origin ichor/q96 && git checkout -q FETCH_HEAD -- deploy/trials/the-train-finished-quests-that-wait-are-joined-tested-looked-at.ts && "
const routing = "bun deploy/tests/quest-task-routing.ts"
const plans: Record<string, { n: number; target: string; fixes: CommandFix[] }> = {
  "01a2b09aa4216fe788acd38c": { n: 118, target: routing, fixes: [
    ...["bun deploy/tests/task-assessment.ts", "bun deploy/tests/task-routing.ts", "bun deploy/routing-share.ts",
      "bun deploy/tests/teach-routing.ts", "bun deploy/tests/task-assessment.ts && bun deploy/tests/task-routing.ts"].map(was => ({
      was, use: routing, files: ["deploy/tests/quest-task-routing.ts"],
      why: "The owner replaced text classification and model-share targets with role selection, explicit everyday opt-in, Teach agreement and limit recovery.",
    })),
    { was: "bun deploy/tests/teach-choice.ts && bun deploy/tests/teach-routing.ts && bun deploy/tests/teach-try.ts",
      use: "bun deploy/tests/teach-choice.ts && bun deploy/tests/quest-task-routing.ts && bun deploy/tests/teach-try.ts",
      why: "The combined dispatch and Teach check replaces the deleted routing-by-word test. Keep both other Teach checks." },
  ] },
  "01a2b04290c14b5904d7b96f": { n: 96, target: train, fixes: [
    broad, broad.replaceAll('"', "'"), checkout + broad,
    train.replace('"a change', '"take it back: a change'), "bun deploy/trial.ts 'a change that two of a train both made'",
  ].map(was => ({ was, use: train, files: ["deploy/trials/takeback-shared.ts"],
    why: "Run the shared-change regression against both versions. The earlier filters selected an existing train scenario or a retired name." })) },
  "01a2ace86e29e1225c630e2b": { n: 14, target: question, fixes: [
    { was: oldOwner, use: "ICHOR_TRIAL_JOBS=4 bun deploy/trial.ts 'owner answers:'", files: [ownerFile],
      why: "Compare immediate owner notifications on both versions with the new regression. The old filter also selected an unrelated existing scenario. The full group still runs separately." },
    { was: "bun deploy/ask-real.ts --cases 4 --providers", use: question,
      why: "Exercise approval, retry and delivery to the same agent with simulated T3. Real providers are measured separately." },
    ...["bun deploy/notes.ts", "bun deploy/notes.ts --src ."].map(was => ({ was,
      use: question,
      why: "The corrected plan requires simulated question delivery. The real-model notes benchmark is optional." })),
  ] },
}

type History = { retiredProofs?: Proof[] }
export function correctedProofs(q: Kept & History, tasks: (KeptTask & History)[]) {
  const plan = plans[q.id]
  if (!plan || q.project !== "01a2aa13fb9b396f1200307f" || q.n !== plan.n || !["working", "judging", "stuck"].includes(q.state)) return
  const parts = tasks.filter(t => t.quest === q.id)
  if (!parts.some(t => t.state === "done" && t.proofs?.some(p => p.what.run === plan.target))) return
  if (q.n === 118 && !parts.some(t => t.n === 16 && t.state === "done" && t.proofs?.some(p => p.what.run === routing))) return
  const fixes = plan.fixes.filter(f => f.was !== oldOwner || parts.some(t => t.state === "done"
    && t.proofs?.some(p => p.what.run === oldOwner && p.what.files?.includes(ownerFile))))
    .filter(f => parts.some(t => withCommands(t, [f]) || t.agentProve?.some(w => w.run === f.was))
    || q.proofs?.some(p => p.what.run === f.was))
  if (!fixes.length) return
  const replaced = (p: Proof) => fixes.some(f => f.was === p.what.run)
  const history = (doc: History & { proofs?: Proof[] }) => [...(doc.retiredProofs ?? []), ...(doc.proofs?.filter(replaced) ?? [])]
  const changed: (KeptTask & History)[] = []
  for (const t of parts) {
    const next = withCommands(t, fixes)
    const agent = withCommands({ prove: t.agentProve }, fixes)
    if (next || agent) changed.push({ ...(next ?? t), retiredProofs: history(t), agentProve: agent?.prove ?? t.agentProve })
  }
  const quest: Kept & History = { ...q, provedCommit: undefined, retiredProofs: history(q),
    proofs: q.proofs?.filter(p => !replaced(p)),
    testsRighted: [...(q.testsRighted ?? []), ...fixes.map(fixLine)] }
  return { quest, changed }
}

export function moveProofs() {
  for (const q of all("quest")) {
    if (!Object.hasOwn(plans, q.id)) continue
    const update = correctedProofs(q, all("task"))
    if (!update) continue
    for (const t of update.changed) save("task", t)
    save("quest", update.quest)
  }
}
