import type { Kept } from "../../src/quests.ts"
import { writeFileSync } from "node:fs"
import { need, root } from "../trial-root.ts"
import { gitCmd, scenario } from "../trial-kit.ts"

await scenario("independent small quests use separate available proof workers", async c => {
  const { testTick, testing } = await import("../../src/engine/together.ts")
  const p = c.project({}, { "first.txt": "old\n", "second.txt": "old\n" })
  function ready(file: string, run: string) {
    const q = c.post(p, { title: file, goal: "Change " + file, small: true })
    const dir = root + "/repos/proof-" + q.n
    gitCmd(["clone", "-q", p.url, dir])
    writeFileSync(dir + "/" + file, "new\n")
    gitCmd(["commit", "-qam", file], dir)
    gitCmd(["push", "-q", "origin", "HEAD:refs/heads/ichor/q" + q.n], dir)
    const commit = gitCmd(["rev-parse", "HEAD"], dir).trim()
    c.store.save("task", { ...c.tasks(q.id)[0]!, state: "done", prove: [{ run }] })
    return c.store.save("quest", { ...q, state: "judging" as const, commit, smallChecked: commit, files: [file] } as Kept)
  }
  const slow = ready("first.txt", "sleep 1.5 && grep -qx new first.txt")
  const fast = ready("second.txt", "grep -qx new second.txt")
  const start = Date.now()
  testTick(p)
  const ms = new Map<string, number>()
  for (const end = start + 30_000; Date.now() < end && ms.size < 2;) {
    for (const q of [fast, slow]) if (!ms.has(q.id) && !testing.has(q.id)) ms.set(q.id, Date.now() - start)
    await Bun.sleep(10)
  }
  const workers = [fast, slow].map(q => {
    const result = c.store.get("quest", q.id) as Kept
    need(result.provedCommit === q.commit && result.proofs?.[0]?.state === "ok", "Missing proof for " + q.title)
    return result.proofs[0].now?.server
  })
  console.log("Small proofs", JSON.stringify({ fastMs: ms.get(fast.id), slowMs: ms.get(slow.id), workers }))
  need(ms.size === 2 && workers.every(Boolean) && new Set(workers).size === 2, "The fast quest shared a slow proof batch despite a second worker")
  for (const q of [fast, slow]) need((c.store.get("quest", q.id) as Kept)?.tested?.commit === q.commit, "The Angel should receive this quest's own tested commit")
})
