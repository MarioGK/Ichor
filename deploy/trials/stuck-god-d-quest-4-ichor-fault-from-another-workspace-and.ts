/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { stuckMod, stuckFixtures, scenario, passCheck } from "../trial-kit.ts"

await scenario("stuck god d: quest 4 ichor fault from another workspace and inside ichor workspace without deadlock", async c => {
  stuckMod.stuckHelp.on = true
  const ichorProj = c.project({ name: "Ichor", push: "alone" }, { "src/secret.ts": "export const v = 0\n" })
  const otherProj = c.project({ name: "Other", push: "alone" }, { "src/app.ts": "export const app = 0\n" })
  process.env.ICHOR_REPO = ichorProj.url

  let otherJudge = 0
  let selfJudge = 0
  let phase: "other" | "self" = "other"

  c.agent(byRole({
    leader: t => {
      if (t.message.includes("Urgent:")) {
        return json({
          summary: "Fix secret hiding in src/secret.ts.",
          hard: 1,
          tasks: [{ n: 1, title: "Fix src/secret.ts", brief: "Do not hide non-secret link query ids.", role: "builder", done_means: "secret tests pass", files: ["src/secret.ts"], after: [] }],
          tests: ["secret tests pass"],
          ask: false,
        })
      }
      if (phase === "self") {
        return json({
          summary: "Update src/secret.ts link handling.",
          hard: 2,
          tasks: [{ n: 1, title: "Update secret links", brief: stuckFixtures.Q4.cutBrief, role: "builder", done_means: "tests pass", files: ["src/secret.ts"], after: [] }],
          tests: ["tests pass"],
          ask: false,
        })
      }
      return json({
        summary: "Update app links.",
        hard: 1,
        tasks: [{ n: 1, title: "Update app", brief: `${stuckFixtures.Q4.cutBrief}\n${stuckFixtures.Q4.hiddenNote}`, role: "builder", done_means: "tests pass", files: ["src/app.ts"], after: [] }],
        tests: ["tests pass"],
        ask: false,
      })
    },
    builder: t => {
      if (t.title.includes("Fix src/secret.ts")) {
        t.write("src/secret.ts", `export const v = ${phase === "other" ? 1 : 2}\n`)
        t.ship("Fix secret.ts")
        return json({ done: true, summary: "Fixed src/secret.ts" })
      }
      if (phase === "self") {
        t.write("src/secret.ts", "export const v = 10\n")
        t.ship("Edit secret.ts in self quest")
        return json({ done: true, summary: "Edited src/secret.ts" })
      }
      t.write("src/app.ts", "export const app = 1\n")
      t.ship("Update app")
      return json({ done: true, summary: "Updated app" })
    },
    repair: t => {
      if (phase === "self") {
        if (t.title.includes("Bring it together")) {
          try { t.git("merge", "--no-edit", "origin/main") } catch {}
          t.write("src/secret.ts", `export const v = "merged-${t.turn}"\n`)
          t.ship("Resolve merge with main")
          return json({ done: true, summary: "Merged origin/main into quest branch" })
        }
        t.write("src/secret.ts", `export const v = "self-${selfJudge}-${t.turn}-${Date.now()}"\n`)
        t.ship("Repair self quest")
        return json({ done: true, summary: "Repaired self quest" })
      }
      t.write("src/app.ts", `export const app = ${otherJudge + 2}\n`)
      t.ship("Repair other quest")
      return json({ done: true, summary: "Repaired app" })
    },
    check: passCheck,
    judge: t => {
      if (t.title.includes("Urgent:")) {
        return json({ passed: true, built: "Fixed Ichor secret hiding.", evidence: ["ok"], problems: [] })
      }
      if (phase === "other") {
        otherJudge++
        if (otherJudge <= 3) {
          return json({ passed: false, findings: [{ text: stuckFixtures.Q4.finding, stops: "must", was: otherJudge === 1 ? 0 : 1 }] })
        }
        return json({ passed: true, built: "Other quest delivered after Ichor fix.", evidence: ["ok"], problems: [] })
      }
      selfJudge++
      if (selfJudge <= 3) {
        return json({ passed: false, findings: [{ text: stuckFixtures.Q4.finding, stops: "must", was: selfJudge === 1 ? 0 : 1 }] })
      }
      return json({ passed: true, built: "Self quest delivered after urgent Ichor quest.", evidence: ["ok"], problems: [] })
    },
    god: () => json({
      reply: "Ichor truncated the repairer brief and hid non-secret query links in src/secret.ts.\nOpened an urgent quest in Ichor and waiting for it to land.",
      fix: {
        do: "ichor",
        text: phase === "other"
          ? "Ichor cut the repairer brief mid-word and hid non-secret query links in src/secret.ts."
          : "Ichor MIXED pattern in src/secret.ts still destroys shared document links.",
      },
    }),
  }))

  // Part 1: stuck quest in another workspace opens one urgent quest in Ichor workspace and waits for it.
  const qOther = c.post(otherProj, { title: "Quest 4 external", goal: "Preserve shared document links." })
  const urgent1 = await c.waitUntil("urgent ichor quest created for external quest", () =>
    c.store.all("quest").find(x => x.project === ichorProj.id && x.fault === qOther.id))
  need(urgent1.title.startsWith("Urgent:"), `Urgent quest title must start with Urgent:: ${urgent1.title}`)
  need(urgent1.anyway === true, "Urgent Ichor quest must have anyway set.")
  need(urgent1.by === otherProj.id, `Urgent quest from another workspace must set by=${otherProj.id}, got ${urgent1.by}`)
  const waitingOther = c.store.get("quest", qOther.id)!
  need(waitingOther.help?.state === "waiting" && waitingOther.help.after === urgent1.n,
    `Stuck quest must wait for urgent quest ${urgent1.n}: ${JSON.stringify(waitingOther.help)}`)

  // Duplicate alike fault quest must not be created.
  const qOther2 = c.store.save("quest", {
    id: c.store.newId(), n: 99, project: otherProj.id, title: "Dup fault", goal: "g", state: "stuck", round: 3, at: Date.now(),
    help: { state: "looking", n: 1, reasons: [], total: 0 },
  })
  const dupWake = c.store.save("message", {
    id: stuckMod.wakeNoteId(qOther2.id, 1), project: otherProj.id, from: "you", text: "w", at: Date.now(), note: "open", wake: { quest: qOther2.id, n: 1 },
  })
  const dupRes = stuckMod.applyWakeAnswer(otherProj, dupWake, {
    fix: { do: "ichor", text: "Ichor cut the repairer brief mid-word and hid non-secret query links in src/secret.ts." },
    reply: "Same fault.\nWaiting for existing urgent quest.",
  })
  need(dupRes.ok, "Duplicate ichor choice should wait on existing urgent quest.")
  need(c.store.get("quest", qOther2.id)?.help?.after === urgent1.n, "Duplicate fault quest must wait on the existing urgent quest.")
  need(c.store.all("quest").filter(x => x.project === ichorProj.id && !!x.fault).length === 1, "Urgent Ichor quest must exist only once.")
  // Clean up synthetic qOther2 so it doesn't interfere.
  c.act(c.store.get("quest", qOther2.id)!, "stop")

  await c.waitFor(qOther.id, x => x.state === "delivered")
  need(c.store.get("quest", urgent1.id)?.state === "delivered", "Urgent quest 1 must be delivered before external quest resumes.")

  // Part 2: stuck quest INSIDE the Ichor workspace itself with overlapping file src/secret.ts, without deadlock.
  phase = "self"
  const qSelf = c.post(ichorProj, { title: "Quest 4 inside Ichor", goal: "Fix link handling in src/secret.ts." })
  const urgent2 = await c.waitUntil("urgent ichor quest created for self quest", () =>
    c.store.all("quest").find(x => x.project === ichorProj.id && x.fault === qSelf.id))
  need(urgent2.anyway === true && urgent2.title.startsWith("Urgent:"), "Self-workspace urgent quest must have anyway:true and Urgent: title.")
  need(urgent2.by === undefined, `Same-workspace urgent quest should not set by, got ${urgent2.by}`)
  await c.waitFor(qSelf.id, x => x.state === "delivered")
  need(c.store.get("quest", urgent2.id)?.state === "delivered", "Self-workspace urgent quest must deliver without deadlock.")
})
