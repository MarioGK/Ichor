/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, quests, scenario, passCheck, deployDir } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("restart in the middle of going finishes delivery cleanly", async c => {
  quests.liveTiming.pollMs = 20
  quests.liveTiming.waitMs = 30_000
  const p = c.project({ push: "alone", live: "https://self.example.com/health" })
  const oldCommit = c.mainCommit(p)
  c.probe.running = async () => ({ commit: oldCommit })

  c.agent(byRole({
    leader: json({
      summary: "Write restart.txt.",
      hard: 1,
      tasks: [{ n: 1, title: "Write restart", brief: "Write restart.txt", role: "builder", done_means: "restart.txt exists", files: ["restart.txt"], after: [] }],
      tests: ["restart.txt exists"],
      ask: false,
    }),
    builder: t => {
      t.write("restart.txt", "survived\n")
      t.ship("Write restart.txt")
      return json({ done: true, summary: "Wrote restart.txt", checks: [{ what: "cat restart.txt", passed: true, saw: "survived" }] })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["restart.txt exists"], problems: [] }),
  }))

  const q = c.post(p, { title: "Restart while going", goal: "restart.txt is live after restart" })
  const g = await c.waitFor(q.id, x => x.state === "going" && !!x.commit && !!x.pushed)
  const commit = g.commit!

  // A new engine must load the in-flight release through the TerraScale adapter.
  const childScript = `${root}/restart-check.ts`
  writeFileSync(childScript, `import * as store from ${JSON.stringify(join(deployDir, "../src/store.ts"))}
import * as quests from ${JSON.stringify(join(deployDir, "../src/quests.ts"))}
import * as going from ${JSON.stringify(join(deployDir, "../src/going.ts"))}

import { trying } from ${JSON.stringify(join(deployDir, "../src/tryout.ts"))}

await store.openStore()
trying.page = async () => ({ at: Date.now(), how: "browser", checks: [{ what: "page", ok: true, saw: "Page opened." }] })
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() })
const loaded = store.get("quest", ${JSON.stringify(q.id)})
if (!loaded || loaded.state !== "going" || loaded.commit !== ${JSON.stringify(commit)} || !loaded.pushed) {
  throw new Error("Persisted going quest missing after restart: " + JSON.stringify(loaded))
}
quests.liveTiming.pollMs = 20
going.probe.running = async () => ({ commit: ${JSON.stringify(commit)} })
for (const end = Date.now() + 20_000; Date.now() < end;) {
  quests.tick()
  const cur = store.get("quest", ${JSON.stringify(q.id)})
  if (cur?.state === "delivered" && cur.cleaned) { await store.settled(); process.exit(0) }
  await Bun.sleep(40)
}
throw new Error("Restarted engine did not deliver going quest: " + JSON.stringify(store.get("quest", ${JSON.stringify(q.id)})))
`)
  const ts = (await import("../fake-ts.ts")).fakeTs()
  try {
    for (const kind of ["project", "server", "quest", "task", "leader"] as const)
      for (const doc of c.store.all(kind)) ts.seed(kind, doc)
    const proc = Bun.spawn([process.execPath, childScript], {
      env: { ...process.env, ...ts.env }, stdout: "pipe", stderr: "pipe",
    })
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    need(code === 0, `Restarted child failed: ${err || out}`)
    const saved = ts.get<typeof g>("quest", q.id)
    need(saved?.state === "delivered" && saved.cleaned && saved.commit === commit, "Restarted delivery was not persisted.")
    c.store.show("quest", saved)
  } finally { await ts.close() }
  const refs = gitCmd(["--git-dir", p.url, "for-each-ref", "--format=%(refname)", `refs/heads/ichor/q${q.n}*`]).trim()
  need(!refs, `Expected quest branches cleaned up after restart, still found: ${refs}`)
})
