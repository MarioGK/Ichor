/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, leaders, defaultModels, scenario, passCheck } from "../trial-kit.ts"

await scenario("leaders name their field and remember once", async c => {
  const p1a = "With a changed HOME the mise shim of bun fails; start Ichor with the real binary from process.execPath."
  const p1b = "On this machine `bun` is a mise shim that fails when HOME is changed. For an isolated start, call the real binary that process.execPath names."
  const p2a = "To look at the Ichor page with made-up data, write rows into the docs table (kind, id, json) of $ICHOR_HOME/ichor.db before the start, run src/main.ts with ICHOR_EMPTY=1 and no TS_KEY, and sign in at /open/<contents of $ICHOR_HOME/key>."
  const p2b = "Test the CLI without touching anything real: put documents into $ICHOR_HOME/ichor.db (table docs: kind, id, json), then start src/main.ts with ICHOR_EMPTY=1, which leaves the engine and measuring loops off. The key is in $ICHOR_HOME/key."

  // Direct checks on alike(): pairs match, cross-pairs / differing numbers / differing 'not' do not.
  need(leaders.alike(p1a, p1b), "Pair one must be alike.")
  need(leaders.alike(p2a, p2b), "Pair two must be alike.")
  need(!leaders.alike(p1a, p2a) && !leaders.alike(p1a, p2b) && !leaders.alike(p1b, p2a) && !leaders.alike(p1b, p2b), "Cross-pairs must not be alike.")
  need(!leaders.alike("Wait 5 minutes before retrying the server.", "Wait 10 minutes before retrying the server."), "Notes differing in a number must never be alike.")
  need(!leaders.alike("Use the mise bun shim when HOME is changed.", "Do not use the mise bun shim when HOME is changed."), "Notes differing in 'not' must never be alike.")
  need(!leaders.alike("Keep error messages short.", "Keep error messages detailed."), "Short notes with different words must not be alike.")
  need(leaders.alike("Always run bun run check", "Run bun run check"), "Nearly equal short notes must be alike.")
  // Long notes about different subjects (e.g. quest page vs history page) must NOT join, even with >= 8 shared stems.
  need(!leaders.alike(
    "On the quest page, keep the header, status band, and task list visible on desktop and phone screens in light and dark mode.",
    "On the history page, keep the header, summary cards, and retry breakdown visible on desktop and phone screens in light and dark mode.",
  ), "Long notes sharing 8+ stems about quest page vs history page must not be alike.")
  need(!leaders.alike(
    "The quest page stays readable in light and dark mode on desktop and phone without horizontal overflow.",
    "The history page stays readable in light and dark mode on desktop and phone without horizontal overflow.",
  ), "Long notes differing only in quest page vs history page must not be alike.")
  need(!leaders.alike(
    "To test src/web/questpage.tsx with fake data, seed ichor.db, start the local server, and inspect desktop and phone views.",
    "To test src/web/history.tsx with fake data, seed ichor.db, start the local server, and inspect desktop and phone views.",
  ), "Long notes naming different source files must not be alike.")
  need(!leaders.alike(
    "To test the quest page, seed fake data in ichor.db, start the local server, open the browser in light and dark mode, and take screenshots.",
    "To test the history page, seed fake data in ichor.db, start the local server, open the browser in light and dark mode, and take screenshots.",
  ), "Long notes differing only in quest page vs history page with shared ichor.db must not be alike.")

  const p = c.project({ push: "alone" })
  let leaderPrompt1 = ""
  let judgePrompt2 = ""
  let questIdx = 0

  c.agent(byRole({
    leader: t => {
      questIdx++
      if (questIdx === 1) {
        leaderPrompt1 = t.message
        return json({
          summary: "Add notify.txt.",
          field: "notifications",
          hard: 1,
          tasks: [{ n: 1, title: "Add notify", brief: "Create notify.txt", role: "builder", done_means: "notify.txt exists", files: ["notify.txt"], after: [] }],
          tests: ["notify.txt exists"],
          ask: false,
        })
      }
      if (questIdx === 2) {
        // Unusable field (four words) must leave existing field untouched and never fail the plan.
        return json({
          summary: "Add badge.txt.",
          field: "This field has four words",
          hard: 1,
          tasks: [{ n: 1, title: "Add badge", brief: "Create badge.txt", role: "builder", done_means: "badge.txt exists", files: ["badge.txt"], after: [] }],
          tests: ["badge.txt exists"],
          ask: false,
          helped: [leaders.tag(firstNoteId)],
        })
      }
      if (questIdx === 3) {
        return json({
          summary: "Add page.txt.",
          field: "quest page",
          hard: 1,
          tasks: [{ n: 1, title: "Add page", brief: "Create page.txt", role: "builder", done_means: "page.txt exists", files: ["page.txt"], after: [] }],
          tests: ["page.txt exists"],
          ask: false,
        })
      }
      return json({
        summary: "Add deploy.txt.",
        field: "Something else",
        hard: 1,
        tasks: [{ n: 1, title: "Add deploy", brief: "Create deploy.txt", role: "builder", done_means: "deploy.txt exists", files: ["deploy.txt"], after: [] }],
        tests: ["deploy.txt exists"],
        ask: false,
      })
    },
    builder: t => {
      const file = `f-${questIdx}.txt`
      t.write(file, `ok ${questIdx}\n`)
      t.ship(`Add ${file}`)
      return json({ done: true, summary: `Created ${file}`, checks: [{ what: `cat ${file}`, passed: true, saw: `ok ${questIdx}` }] })
    },
    check: passCheck,
    judge: t => {
      if (questIdx === 1) {
        return json({
          passed: true,
          evidence: ["f-1.txt exists"],
          problems: [],
          learned: {
            memory: [p1a, p2a],
            skills: [{ name: "Bun isolation", text: "Always start isolated runs with process.execPath instead of the mise bun shim." }],
          },
        })
      }
      if (questIdx === 2) {
        judgePrompt2 = t.message
        return json({
          passed: true,
          evidence: ["f-2.txt exists"],
          problems: [],
          learned: {
            memory: [p1b, p2b],
            skills: [{ name: "Direct bun binary", text: "Always start isolated runs with process.execPath instead of the mise bun shim." }],
          },
        })
      }
      return json({ passed: true, evidence: [`f-${questIdx}.txt exists`], problems: [] })
    },
  }))

  // 1. A new Leader starts as General and gets its field from the plan.
  const q1 = c.post(p, { title: "Add push notifications", goal: "Notify the owner on delivery" })
  const hero1Before = c.store.get("leader", q1.hero!)!
  need(hero1Before.field === "General" && hero1Before.named === undefined, `New Leader must start with field General, got ${hero1Before.field} (${hero1Before.named}).`)
  const done1 = await c.waitFor(q1.id, x => x.state === "delivered" && !!x.cleaned)
  need(leaderPrompt1.includes('"field":""') && leaderPrompt1.includes("your lasting field of work"), "Leader prompt must ask for field in PLAN_JSON.")
  const hero1After1 = c.store.get("leader", done1.hero!)!
  need(hero1After1.field === "Notifications" && hero1After1.named === "leader", `Expected field Notifications (leader), got ${hero1After1.field} (${hero1After1.named}).`)
  need(hero1After1.memory.length === 2, `Expected 2 notes after q1, got ${hero1After1.memory.length}.`)
  const firstNoteId = hero1After1.memory[0]!.id
  const secondNoteId = hero1After1.memory[1]!.id

  // Seed God memory with one note alike to p1a (must not be duplicated in Judge prompt) and one distinct note.
  const distinctGodNote = "Owner prefers terse one-line delivery notes."
  c.store.save("project", {
    ...c.store.get("project", p.id)!,
    memory: [
      { id: c.store.newId(), text: p1b, from: "the owner", at: Date.now() },
      { id: c.store.newId(), text: distinctGodNote, from: "the owner", at: Date.now() },
    ],
  })

  // 2. A second fitting quest gets the same Leader; Judge prompt shows known notes once; four notes become two.
  const q2 = c.post(c.store.get("project", p.id)!, { title: "Notification badge count", goal: "Show unread notification badge" })
  need(q2.hero === done1.hero, `Expected second fitting quest to pick the same Leader (${done1.hero}), got ${q2.hero}.`)
  const done2 = await c.waitFor(q2.id, x => x.state === "delivered" && !!x.cleaned)
  need(judgePrompt2.includes("The Leader knows this already, do not say it again:"), "Judge prompt must include the Leader's known section.")
  need(judgePrompt2.includes("Never take this as proof."), "Judge prompt must tell the Judge not to take known notes as proof.")
  need(judgePrompt2.includes(p1a) && judgePrompt2.includes(p2a) && judgePrompt2.includes("Bun isolation"), "Judge prompt must list the Leader's notes and skill names.")
  need(judgePrompt2.split(p1a).length - 1 === 1 && judgePrompt2.split(p2a).length - 1 === 1, "Judge prompt must not send any Leader note twice.")
  need(!judgePrompt2.includes(p1b), "Judge prompt must not send a God note that is alike to a Leader note already listed.")
  need(judgePrompt2.includes(distinctGodNote), "Judge prompt must still include distinct God memory.")

  const hero1After2 = c.store.get("leader", done2.hero!)!
  need(hero1After2.field === "Notifications", `Unusable plan field must not overwrite Notifications, got ${hero1After2.field}.`)
  need(hero1After2.memory.length === 2, `Liv's four notes must become two, got ${hero1After2.memory.length}: ${JSON.stringify(hero1After2.memory.map(m => m.text))}`)
  const m1 = hero1After2.memory.find(m => m.id === firstNoteId)
  const m2 = hero1After2.memory.find(m => m.id === secondNoteId)
  need(m1 && m1.text === p1b && !!m1.used, `Pair one must keep the longer text with old id and used, got ${JSON.stringify(m1)}.`)
  need(m2 && m2.text === (p2b.length > p2a.length ? p2b : p2a), `Pair two must keep the longer text with old id, got ${JSON.stringify(m2)}.`)
  need(hero1After2.skills.length === 1, `Alike skill under another name must not duplicate, got ${hero1After2.skills.length}.`)

  // Existing doubles already stored on a Leader are joined on delivered() too.
  const dupHero = c.store.save("leader", {
    id: c.store.newId(), project: p.id, name: "Liv", field: "General", avatar: 2, xp: 0, level: 1, delivered: 0,
    memory: [
      { id: "old-1", text: p1a, from: "quest 1", at: 100, used: 500 },
      { id: "old-2", text: p2a, from: "quest 2", at: 200 },
      { id: "old-3", text: p1b, from: "quest 3", at: 300 },
      { id: "old-4", text: p2b, from: "quest 4", at: 400 },
    ],
    skills: [], at: 100,
  })
  const fakeDoneQ = c.store.save("quest", { id: c.store.newId(), n: 901, project: p.id, title: "Join doubles", goal: "Join existing doubles", hero: dupHero.id, state: "delivered", round: 1, at: Date.now(), closed: true, cleaned: true })
  leaders.delivered(fakeDoneQ, { memory: [] })
  const joinedHero = c.store.get("leader", dupHero.id)!
  need(joinedHero.memory.length === 2 && joinedHero.memory[0]!.id === "old-1" && joinedHero.memory[0]!.text === p1b && joinedHero.memory[0]!.used === 500,
    `Existing doubles on a Leader must be joined keeping longer text, old id and used: ${JSON.stringify(joinedHero.memory)}`)

  // God's memory uses alike() in god.apply().
  const godNote = god.wish(c.store.get("project", p.id)!, { text: "Remember the bun shim rule." })
  const godRun = { server: "alpha", thread: "thr-god-mem", link: "t3://trial/thr-god-mem", model: defaultModels.god, started: Date.now() }
  god.apply(c.store.get("project", p.id)!, [godNote], {
    reply: "Noted.", asks: false, notes: [{ id: godNote.id.slice(-6), became: "answer" }],
    remember: [p1a, "Never push straight to production without checks."],
  }, godRun)
  const projMem = c.store.get("project", p.id)!.memory ?? []
  need(projMem.filter(m => leaders.alike(m.text, p1a)).length === 1, `God memory must dedupe alike notes, got ${JSON.stringify(projMem)}.`)
  need(projMem.some(m => m.text === "Never push straight to production without checks."), "God memory must keep distinct notes.")

  // 3. A wrong old field (e.g. Nothing) is corrected with the Leader's next quest.
  const wrongOld = c.store.save("leader", {
    id: c.store.newId(), project: p.id, name: "Oldfield", field: "Nothing", avatar: 3, xp: 0, level: 1, delivered: 1, memory: [], skills: [], at: 100,
  })
  const q3 = c.post(c.store.get("project", p.id)!, { title: "Improve quest page", goal: "Show timeline on quest page", hero: wrongOld.name })
  need(q3.hero === wrongOld.id, `Expected the Leader with the old field, got ${q3.hero}.`)
  await c.waitFor(q3.id, x => x.state === "delivered" && !!x.cleaned)
  const wrongFixed = c.store.get("leader", wrongOld.id)!
  need(wrongFixed.field === "Quest page" && wrongFixed.named === "leader", `Wrong old field must be corrected to Quest page, got ${wrongFixed.field} (${wrongFixed.named}).`)

  // 4. A field named by the owner stays untouched by the plan.
  const ownerNamed = c.store.save("leader", {
    id: c.store.newId(), project: p.id, name: "Ownerpick", field: "Deployments", named: "owner", avatar: 4, xp: 0, level: 1, delivered: 1, memory: [], skills: [], at: 100,
  })
  const q4 = c.post(c.store.get("project", p.id)!, { title: "Fix deploy script", goal: "Harden deployment rollout", hero: ownerNamed.name })
  need(q4.hero === ownerNamed.id, `Expected the named Leader, got ${q4.hero}.`)
  await c.waitFor(q4.id, x => x.state === "delivered" && !!x.cleaned)
  const ownerKept = c.store.get("leader", ownerNamed.id)!
  need(ownerKept.field === "Deployments" && ownerKept.named === "owner", `Owner-named field must stay Deployments, got ${ownerKept.field} (${ownerKept.named}).`)

  // 5. heroFor order: short field words (CLI, God, web), multi-word field, busy-1 clear fit, fresh General vs new, common words do not match.
  const p2 = c.project({ push: "alone" })
  const lCli = c.store.save("leader", { id: c.store.newId(), project: p2.id, name: "Ada", field: "CLI", named: "leader", avatar: 1, xp: 0, level: 1, delivered: 1, memory: [], skills: [], at: 10 })
  const lPage = c.store.save("leader", { id: c.store.newId(), project: p2.id, name: "Elin", field: "Quest page", named: "leader", avatar: 2, xp: 0, level: 1, delivered: 1, memory: [], skills: [], at: 20 })
  const lGen = c.store.save("leader", { id: c.store.newId(), project: p2.id, name: "Faro", field: "General", avatar: 3, xp: 0, level: 1, delivered: 0, memory: [], skills: [], at: 30 })

  // Short field word "CLI" matches free CLI Leader, and a second CLI quest while busy with 1 quest also goes to CLI Leader.
  const qCli1 = c.store.save("quest", { id: c.store.newId(), n: 910, project: p2.id, title: "Fix CLI state", goal: "CLI prints active quests", state: "posted", round: 1, at: Date.now() })
  const hCli1 = leaders.heroFor(p2, qCli1)
  c.store.save("quest", { ...qCli1, hero: hCli1.id, state: "working" })
  need(hCli1.id === lCli.id, `Expected CLI Leader for CLI quest, got ${hCli1.name} (${hCli1.field}).`)

  const qCli2 = c.store.save("quest", { id: c.store.newId(), n: 911, project: p2.id, title: "Add CLI flag", goal: "CLI accepts --json", state: "posted", round: 1, at: Date.now() })
  const hCli2 = leaders.heroFor(p2, qCli2)
  c.store.save("quest", { ...qCli2, hero: hCli2.id, state: "working" })
  need(hCli2.id === lCli.id, `Busy CLI Leader holding 1 quest must take a second CLI quest, got ${hCli2.name}.`)

  // A third CLI quest must NOT overload the CLI Leader holding 2 quests; it uses the free fresh General Leader instead.
  const qCli3 = c.store.save("quest", { id: c.store.newId(), n: 912, project: p2.id, title: "CLI help text", goal: "Update CLI help", state: "posted", round: 1, at: Date.now() })
  const hCli3 = leaders.heroFor(p2, qCli3)
  c.store.save("quest", { ...qCli3, hero: hCli3.id, state: "working" })
  need(hCli3.id === lGen.id, `Third CLI quest must pick free General with nothing learned, got ${hCli3.name}.`)

  // Multi-word "Quest page" matches when both words appear, NOT when only "quest" appears.
  const qUnrelated = c.store.save("quest", { id: c.store.newId(), n: 913, project: p2.id, title: "Deliver a quest faster", goal: "Make each quest finish sooner", state: "posted", round: 1, at: Date.now() })
  const hUnrelated = leaders.heroFor(p2, qUnrelated)
  c.store.save("quest", { ...qUnrelated, hero: hUnrelated.id, state: "working" })
  need(hUnrelated.id !== lPage.id && hUnrelated.field === "General", `Generic word 'quest' must not fit Quest page; expected a newly recruited General, got ${hUnrelated.name} (${hUnrelated.field}).`)

  const qPage = c.store.save("quest", { id: c.store.newId(), n: 914, project: p2.id, title: "Quest page layout", goal: "Show duration on the quest page", state: "posted", round: 1, at: Date.now() })
  const hPage = leaders.heroFor(p2, qPage)
  need(hPage.id === lPage.id, `Expected Quest page Leader when both words appear, got ${hPage.name} (${hPage.field}).`)
  c.store.save("project", { ...p2, archived: Date.now() })
})
