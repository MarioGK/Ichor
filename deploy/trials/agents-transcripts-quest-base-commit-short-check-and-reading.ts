/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { t3Home, gitCmd, store, agentsMod, SERVERS, freshLoad, scenario, passCheck } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("agents transcripts, quest base/commit, short check, and reading after thread and server removal", async c => {
  const p = c.project({ push: "alone" }, { "a.txt": "initial\n", "other.txt": "base\n" })
  const initialMain = c.mainCommit(p)
  let pushedMainDuringJudge = false

  c.agent(byRole({
    leader: json({
      summary: "Update a.txt with a feature and add b.txt.",
      hard: 1,
      tasks: [
        { n: 1, title: "Write feature", brief: "Write feature into a.txt", role: "builder", done_means: "a.txt has feature", files: ["a.txt"], after: [] },
        { n: 2, title: "Write note", brief: "Create b.txt", role: "builder", done_means: "b.txt exists", files: ["b.txt"], after: [1] },
      ],
      tests: ["a.txt has feature and b.txt exists"],
      ask: false,
    }),
    builder: t => {
      if (t.title.includes("Write note")) {
        t.write("b.txt", "note\n")
        t.ship("Add note")
        return json({ done: true, result: "Added b.txt.", summary: "Added b.txt", checks: [{ what: "cat b.txt", passed: true, saw: "note" }] })
      }
      t.write("a.txt", "initial\nfeature line\n")
      t.ship("Add feature line")
      return `Built the feature without leaking sk_${"live_"}BuilderSecretKey1234567890.\n\n${json({ done: true, result: "Added feature line to a.txt.", summary: "Updated a.txt", checks: [{ what: "cat a.txt", passed: true, saw: "feature line" }] })}`
    },
    check: passCheck,
    judge: () => {
      if (!pushedMainDuringJudge) {
        pushedMainDuringJudge = true
        const dir = `${root}/repos/side-main-${Date.now()}`
        gitCmd(["clone", "-q", p.url, dir])
        writeFileSync(join(dir, "other.txt"), "changed on main\n")
        gitCmd(["commit", "-qam", "Unrelated main commit"], dir)
        gitCmd(["push", "-q", "origin", "main"], dir)
        rmSync(dir, { recursive: true, force: true })
      }
      return `Verified everything.\n\n${json({ passed: true, built: "Added feature line to a.txt.", evidence: ["a.txt has feature line"], problems: [] })}`
    },
  }))

  const q = c.post(p, { title: "Agents full lifecycle", goal: "a.txt has feature line" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  await agentsMod.flushCaptures(10_000)

  // Delivered quest has base and commit, and git diff base..commit works after branches are gone!
  need(done.base && /^[0-9a-f]{40}$/.test(done.base), `Delivered quest missing base SHA: ${done.base}`)
  need(done.commit && /^[0-9a-f]{40}$/.test(done.commit), `Delivered quest missing commit SHA: ${done.commit}`)
  need(done.base !== done.commit && done.base !== initialMain, `Expected base to reflect pre-push main, got base=${done.base} initial=${initialMain} commit=${done.commit}`)
  const questDiff = gitCmd(["--git-dir", p.url, "diff", `${done.base}..${done.commit}`])
  need(questDiff.includes("+feature line") && !questDiff.includes("changed on main"), `Quest diff base..commit wrong:\n${questDiff}`)

  const [task1] = c.tasks(q.id)
  need(task1?.base && /^[0-9a-f]{40}$/.test(task1.base) && task1.commit && /^[0-9a-f]{40}$/.test(task1.commit), `Task missing base/commit: ${JSON.stringify({ base: task1?.base, commit: task1?.commit })}`)
  const taskDiff = gitCmd(["--git-dir", p.url, "diff", `${task1.base}..${task1.commit}`])
  need(taskDiff.includes("+feature line"), `Task diff base..commit wrong:\n${taskDiff}`)

  // /agents/quest/<id> lists leader, builder and Angel in start order
  const ownerMe = { id: "owner", owner: true, session: "trial" }
  const guestMe = { id: "guest-1", owner: false, session: "trial-g" }
  const askRoute = async (path: string, me = ownerMe) => {
    const u = new URL(`http://127.0.0.1${path}`)
    return agentsMod.agentsRoute(new Request(u, { method: "GET" }), u, me)
  }

  const listRes = await askRoute(`/agents/quest/${q.id}`)
  need(listRes.status === 200 && listRes.headers.get("cache-control") === "no-store", "Bad /agents/quest list status/headers")
  const listData = await listRes.json() as { agents: any[] }
  const roles = listData.agents.map(a => a.role)
  for (const r of ["leader", "builder", "judge"]) {
    need(roles.includes(r), `Missing role "${r}" in Quest.agents: ${JSON.stringify(roles)}`)
  }
  for (let i = 1; i < listData.agents.length; i++) {
    need(listData.agents[i]!.started >= listData.agents[i - 1]!.started, "Agents not sorted by start time.")
  }
  // Guest gets 404 on every address!
  need((await askRoute(`/agents/quest/${q.id}`, guestMe)).status === 404, "Guest got non-404 on quest agents list.")
  need((await askRoute(`/agents/quest/${q.id}/${listData.agents[0].thread}`, guestMe)).status === 404, "Guest got non-404 on agent thread.")

  // Delete EVERY make-believe thread file AND remove servers alpha & beta from the store!
  for (const a of listData.agents) rmSync(`${t3Home}/threads/${a.thread}.json`, { force: true })
  const savedServers = SERVERS.map(id => store.get("server", id)).filter(Boolean)
  try {
    for (const id of SERVERS) store.remove("server", id)
    const builderRec = listData.agents.find(a => a.role === "builder")
    const bRes = await askRoute(`/agents/quest/${q.id}/${builderRec.thread}`)
    need(bRes.status === 200, `Builder transcript failed after server removal: ${bRes.status}`)
    const bData = await bRes.json() as any
    need(bData.live === false && typeof bData.gone === "string" && bData.gone.length > 0 && !/t3 code/i.test(bData.gone), `Expected plain gone notice, got ${JSON.stringify(bData.gone)}`)
    need(bData.messages.length >= 2 && bData.messages[0].who === "told", `Missing saved builder messages: ${JSON.stringify(bData.messages)}`)
    const assistant = bData.messages.at(-1)
    need(assistant.who === "agent" && assistant.result?.done === true && !assistant.text.includes('"done":true'), `Result not extracted cleanly: ${JSON.stringify(assistant)}`)
    need(!JSON.stringify(bData).includes("BuilderSecretKey"), "Secret leaked into saved builder transcript!")
  } finally {
    for (const s of savedServers) if (s) { store.save("server", s); store.show("server", { ...s, load: freshLoad() }) }
  }
})
