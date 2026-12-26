/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { quests, statusMod, scenario, passCheck } from "../trial-kit.ts"

await scenario("a wish that builds on an open quest is planned at once and written when that one is live, or anyway", async c => {
  // 1. "Build on quest N" waits before planning; once N lands, Leader's checkout has N's change.
  {
    const p = c.project({ push: "alone" }, { "base.txt": "v0\n" })
    let release1!: () => void
    const gate1 = new Promise<void>(r => { release1 = r })
    let q1BuilderStarted = false, q2Prompt = "", q2BuilderSawQ1 = false

    c.agent(byRole({
      leader: t => {
        if (t.title.includes("Base quest one")) {
          return json({
            summary: "Base quest writes base.txt.",
            hard: 1,
            tasks: [{ n: 1, title: "Write base", brief: "Write from-q1 to base.txt", role: "builder", done_means: "ok", files: ["base.txt"], after: [] }],
            tests: ["ok"],
            ask: false,
          })
        }
        q2Prompt = t.message
        return json({
          summary: "Follow-up builds on base.txt.",
          hard: 1,
          tasks: [{ n: 1, title: "Extend base", brief: "Append from-q2 to base.txt", role: "builder", done_means: "ok", files: ["base.txt"], after: [] }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("Write base")) {
          q1BuilderStarted = true
          await gate1
          t.write("base.txt", "from-q1\n")
          t.ship("q1 base")
          return json({ done: true, summary: "Wrote from-q1", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        }
        q2BuilderSawQ1 = readFileSync(join(t.worktree, "base.txt"), "utf8") === "from-q1\n"
        t.write("base.txt", `${readFileSync(join(t.worktree, "base.txt"), "utf8")}from-q2\n`)
        t.ship("q2 extend")
        return json({ done: true, summary: "Appended from-q2", checks: [{ what: "ok", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const q1 = c.post(p, { title: "Base quest one", goal: "Base quest one writes base.txt" })
    await c.waitUntil("Q1 builder starts", () => q1BuilderStarted)

    const q2 = c.post(p, { title: "Dependent quest", goal: `Build on quest ${q1.n}: read origin/ichor/q${q1.n} and extend base.txt` })
    const waiting = await c.waitFor(q2.id, x => x.state === "working" && !!x.behind?.includes(q1.n))
    need(waiting.why === `Comes after quest ${q1.n}, which it builds on.`, `Unexpected builds-on why: ${waiting.why}`)
    need(q2Prompt.includes("Base quest writes base.txt.") && q2Prompt.includes(`origin/ichor/q${q1.n}`), `The Leader must know what it builds on:\n${q2Prompt}`)
    need(c.tasks(q2.id).length === 1 && c.tasks(q2.id)[0]!.tries === 0, "It is planned, and nothing is written yet.")
    const st = statusMod.say(waiting, c.tasks(q2.id), { title: n => c.store.all("quest").find(o => o.project === p.id && o.n === n)?.title })
    need(st.now === `Comes after quest ${q1.n}.` && st.act?.what === "first" && st.act.label === "This one first" && statusMod.badge(waiting) === "Waiting", `Unexpected status: ${JSON.stringify(st)}`)

    let extraSaves = 0
    const off = c.store.listen(ch => { if (ch.kind === "quest" && "doc" in ch && ch.doc.id === q2.id) extraSaves++ })
    for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(25) }
    off()
    need(extraSaves === 0 && !c.tasks(q2.id)[0]!.run, `Expected 0 saves and no builder while waiting, saw saves=${extraSaves}.`)

    release1()
    await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(q2BuilderSawQ1, "The builder's checkout must have the built-on quest's change.")
    need(!done2.behind?.length && !done2.behindStuck?.length, "behind must clear once delivered.")
    need(c.mainFile(p, "base.txt") === "from-q1\nfrom-q2\n", `Unexpected base.txt on main: ${c.mainFile(p, "base.txt")}`)
  }

  // 2. Start anyway frees a quest waiting before planning (also tests Portuguese phrasing).
  {
    const p = c.project({ push: "alone" }, { "a.txt": "0\n", "b.txt": "0\n" })
    let release1!: () => void
    const gate1 = new Promise<void>(r => { release1 = r })
    let q1Started = false, q2LeaderStarted = false
    c.agent(byRole({
      leader: t => {
        const is1 = t.title.includes("Open base PT")
        if (!is1) q2LeaderStarted = true
        return json({
          summary: is1 ? "Base PT." : "Child PT.",
          hard: 1,
          tasks: [{ n: 1, title: is1 ? "PT1" : "PT2", brief: "Edit", role: "builder", done_means: "ok", files: [is1 ? "a.txt" : "b.txt"], after: [] }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("PT1")) {
          q1Started = true
          await gate1
          t.write("a.txt", "1\n")
          t.ship("pt1")
          return json({ done: true, summary: "pt1", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        }
        t.write("b.txt", "2\n")
        t.ship("pt2")
        return json({ done: true, summary: "pt2", checks: [{ what: "ok", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))
    const q1 = c.post(p, { title: "Open base PT", goal: "Open base PT writes a.txt" })
    await c.waitUntil("PT1 starts", () => q1Started)
    const q2 = c.post(p, { title: "PT child", goal: `Faz em cima da quest ${q1.n}: escreve b.txt` })
    const waiting = await c.waitFor(q2.id, x => x.state === "working" && !!x.behind?.includes(q1.n))
    need(q2LeaderStarted && !c.tasks(q2.id)[0]!.run, "PT child must be planned and wait before Start anyway.")
    c.act(waiting, "anyway")
    await c.waitUntil("PT child is written after anyway", () => c.tasks(q2.id)[0]?.run)
    need(c.store.get("quest", q1.id)?.state === "working", "Base quest must still be running when Start anyway runs Leader.")
    release1()
    await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  }

  // 3. Plain mention ("quest N started when quest M got stuck") does not wait.
  {
    const p = c.project({ push: "alone" }, { "m1.txt": "0\n", "m2.txt": "0\n" })
    let release1!: () => void
    const gate1 = new Promise<void>(r => { release1 = r })
    let q1Started = false, q2LeaderStarted = false
    c.agent(byRole({
      leader: t => {
        const is1 = t.title.includes("Mentioned open quest")
        if (!is1) q2LeaderStarted = true
        return json({
          summary: is1 ? "Q1." : "Q2.",
          hard: 1,
          tasks: [{ n: 1, title: is1 ? "M1" : "M2", brief: "Edit", role: "builder", done_means: "ok", files: [is1 ? "m1.txt" : "m2.txt"], after: [] }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("M1")) {
          q1Started = true
          await gate1
          t.write("m1.txt", "1\n")
          t.ship("m1")
          return json({ done: true, summary: "m1", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        }
        t.write("m2.txt", "2\n")
        t.ship("m2")
        return json({ done: true, summary: "m2", checks: [{ what: "ok", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))
    const q1 = c.post(p, { title: "Mentioned open quest", goal: "Mentioned open quest writes m1.txt" })
    await c.waitUntil("M1 starts", () => q1Started)
    const q2 = c.post(p, { title: "Plain mention", goal: `Seen today: quest ${q1.n} started when quest 1 got stuck; write m2.txt` })
    await c.waitUntil("Plain mention Leader starts immediately", () => q2LeaderStarted)
    need(c.store.get("quest", q1.id)?.state === "working", "Q1 must still be open when plain mention starts.")
    need(!c.store.get("quest", q2.id)?.behind?.length, "Plain mention must not set behind.")
    release1()
    await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  }

  // 4. Plural, articles/extra words, #N alone, upon, depends on, and Portuguese wordings all wait; plain mentions do not.
  {
    const same = (a: number[], b: number[]) => a.length === b.length && a.every((v, i) => v === b[i])
    const checkParse = (goal: string, want: number[], title = "Follow-up") => {
      const got = quests.buildsOnNumbers({ n: 20, title, goal })
      need(same(got, want), `buildsOnNumbers(${JSON.stringify(goal)}) expected ${JSON.stringify(want)}, got ${JSON.stringify(got)}`)
    }
    checkParse("Build on quests 1 and 2", [1, 2])
    checkParse("Build on quest 1 and quest 2", [1, 2])
    checkParse("Build on quests 1, 2, and 3", [1, 2, 3])
    checkParse("Build on the quest 1", [1])
    checkParse("builds upon quest 1", [1])
    checkParse("Build on the work of quest 1", [1])
    checkParse("depends on quest 1", [1])
    checkParse("depends upon quests 1 and 2", [1, 2])
    checkParse("build on #1", [1])
    checkParse("build on #1 and #2", [1, 2])
    checkParse("com base na quest 1", [1])
    checkParse("com base nas quests 1 e 2", [1, 2])
    checkParse("com base na quest 1 e na quest 2", [1, 2])
    checkParse("construir sobre a quest 1", [1])
    checkParse("construir sobre as quests 1 e 2", [1, 2])
    checkParse("constrói sobre o trabalho da quest 1", [1])
    checkParse("a partir da quest 1", [1])
    checkParse("a partir das quests 1 e 2", [1, 2])
    checkParse("depende da quest 1", [1])
    checkParse("depende das quests 1 e 2", [1, 2])
    checkParse("em cima das quests 1 e 2", [1, 2])
    checkParse("baseado nas quests 1 e 2", [1, 2])
    checkParse("com base na #1", [1])
    checkParse("a partir da #1", [1])
    checkParse("construir sobre a #1", [1])
    // Plain mentions and non-quest references must NOT wait.
    checkParse("quest 1 got stuck", [])
    checkParse("Seen today: quest 1 started when quest 2 got stuck", [])
    checkParse("nota sobre a quest 1: ela travou", [])
    checkParse("based on issue #1, update the docs", [])
    checkParse("depends on PR #1 and task #2", [])
    checkParse("depends on the network, and quest 1 got stuck", [])
    checkParse("depends on whether quest 1 got stuck", [])
    checkParse("build on 2 columns and 3 rows", [])
    checkParse("quest 1 got stuck", [], "Build on mobile")

    // End-to-end: open q1 and q2; verify all judge wordings wait before planning, and "Build on quests 1 and 2" waits for BOTH to land.
    const p = c.project({ push: "alone" }, { "one.txt": "0\n", "two.txt": "0\n", "both.txt": "0\n" })
    let release1!: () => void, release2!: () => void
    const gate1 = new Promise<void>(r => { release1 = r })
    const gate2 = new Promise<void>(r => { release2 = r })
    let q1Started = false, q2Started = false, qBothLeaderStarted = false, qBothLeaderSawBoth = false
    const unexpectedLeaders: string[] = []

    c.agent(byRole({
      leader: t => {
        if (t.title.includes("Multi base one")) {
          return json({
            summary: "Write one.txt.",
            hard: 1,
            tasks: [{ n: 1, title: "MB1", brief: "Write one.txt", role: "builder", done_means: "ok", files: ["one.txt"], after: [] }],
            tests: ["ok"],
            ask: false,
          })
        }
        if (t.title.includes("Multi base two")) {
          return json({
            summary: "Write two.txt.",
            hard: 1,
            tasks: [{ n: 1, title: "MB2", brief: "Write two.txt", role: "builder", done_means: "ok", files: ["two.txt"], after: [] }],
            tests: ["ok"],
            ask: false,
          })
        }
        if (t.title.includes("Multi follow-up")) {
          qBothLeaderStarted = true
          qBothLeaderSawBoth = readFileSync(join(t.worktree, "one.txt"), "utf8") === "from-1\n"
            && readFileSync(join(t.worktree, "two.txt"), "utf8") === "from-2\n"
          return json({
            summary: "Write both.txt.",
            hard: 1,
            tasks: [{ n: 1, title: "MBBoth", brief: "Write both.txt", role: "builder", done_means: "ok", files: ["both.txt"], after: [] }],
            tests: ["ok"],
            ask: false,
          })
        }
        unexpectedLeaders.push(t.title)
        return json({
          summary: "Unexpected.",
          hard: 1,
          tasks: [{ n: 1, title: "Unexpected", brief: "Noop", role: "builder", done_means: "ok", files: ["both.txt"], after: [] }],
          tests: ["ok"],
          ask: false,
        })
      },
      builder: async t => {
        if (t.title.includes("MB1")) {
          q1Started = true
          await gate1
          t.write("one.txt", "from-1\n")
          t.ship("mb1")
          return json({ done: true, summary: "mb1", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        }
        if (t.title.includes("MB2")) {
          q2Started = true
          await gate2
          t.write("two.txt", "from-2\n")
          t.ship("mb2")
          return json({ done: true, summary: "mb2", checks: [{ what: "ok", passed: true, saw: "ok" }] })
        }
        t.write("both.txt", `${readFileSync(join(t.worktree, "one.txt"), "utf8")}${readFileSync(join(t.worktree, "two.txt"), "utf8")}`)
        t.ship("mbboth")
        return json({ done: true, summary: "mbboth", checks: [{ what: "ok", passed: true, saw: "ok" }] })
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const q1 = c.post(p, { title: "Multi base one", goal: "Multi base one writes one.txt" })
    const q2 = c.post(p, { title: "Multi base two", goal: "Multi base two writes two.txt" })
    await c.waitUntil("MB1 and MB2 both running", () => q1Started && q2Started)

    const qBoth = c.post(p, { title: "Multi follow-up", goal: `Build on quests ${q1.n} and ${q2.n}: combine one.txt and two.txt` })
    const waitBoth = await c.waitFor(qBoth.id, x => x.state === "planning" && same(x.behind ?? [], [q1.n, q2.n]))
    need(waitBoth.why === `Comes after quests ${q1.n} and ${q2.n}, which it builds on.`, `Unexpected multi builds-on why: ${waitBoth.why}`)
    need(!waitBoth.leader && !qBothLeaderStarted, "Multi follow-up must not start Leader while quests 1 and 2 are open.")

    const probes: [string, number[]][] = [
      [`Build on quest ${q1.n} and quest ${q2.n}`, [q1.n, q2.n]],
      [`Build on the quest ${q1.n}`, [q1.n]],
      [`builds upon quest ${q1.n}`, [q1.n]],
      [`Build on the work of quest ${q1.n}`, [q1.n]],
      [`depends on quest ${q1.n}`, [q1.n]],
      [`build on #${q1.n}`, [q1.n]],
      [`com base na quest ${q1.n}`, [q1.n]],
      [`construir sobre a quest ${q1.n}`, [q1.n]],
      [`a partir da quest ${q1.n}`, [q1.n]],
    ]
    for (const [goal, want] of probes) {
      const qp = c.post(p, { title: `Probe ${goal}`, goal })
      const held = await c.waitFor(qp.id, x => x.state === "planning" && same(x.behind ?? [], want))
      need(!held.leader, `Probe "${goal}" must not start Leader while open quest waits.`)
      c.act(held, "stop")
      await c.waitFor(qp.id, x => x.state === "stopped")
    }
    need(unexpectedLeaders.length === 0, `No probe may start a Leader, saw: ${unexpectedLeaders.join(", ")}`)

    // Release q1 only: qBoth must STILL wait for q2.
    release1()
    await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    const waitSecond = await c.waitFor(qBoth.id, x => x.state === "planning" && same(x.behind ?? [], [q2.n]))
    need(waitSecond.why === `Comes after quest ${q2.n}, which it builds on.`, `Unexpected narrowed why: ${waitSecond.why}`)
    for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(25) }
    need(!qBothLeaderStarted, "Multi follow-up must still wait until quest 2 also lands.")

    // Release q2: now qBoth plans on top of BOTH q1 and q2 and delivers.
    release2()
    await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    await c.waitFor(qBoth.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
    need(qBothLeaderStarted && qBothLeaderSawBoth, "Multi follow-up Leader must see both q1 and q2 changes.")
    need(c.mainFile(p, "both.txt") === "from-1\nfrom-2\n", `Unexpected both.txt on main: ${c.mainFile(p, "both.txt")}`)
  }
})
