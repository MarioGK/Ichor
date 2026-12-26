/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { mkdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { need, root } from "../trial-root.ts"
import { gitCmd, quests, noticeMod, scenario, passCheck, TINY_PNG } from "../trial-kit.ts"
import { json, byRole } from "../trial-t3.ts"

await scenario("go live card reads the real changes and nothing goes live by itself", async c => {
  const pHarmless = c.project({ name: "lantern-ui", push: "ask" }, { "src/banner.ts": 'export const banner = "Hello"\n' })
  const pPay = c.project({ name: "harbor-pay", push: "ask" }, { "src/billing/checkout.ts": "export const fee = 0\n" })
  const pData = c.project({ name: "ledger-db", push: "ask" }, { "migrations/000_init.sql": "CREATE TABLE items (id INT);\n" })

  const baseHarmless = c.mainCommit(pHarmless)
  const basePay = c.mainCommit(pPay)
  const baseData = c.mainCommit(pData)

  // Pre-existing quest already in `push?` without a notice (simulating a quest waiting across a restart).
  const preWork = `${root}/repos/pre-existing-work`
  gitCmd(["clone", "-q", pPay.url, preWork])
  gitCmd(["checkout", "-q", "-b", "ichor/q900"], preWork)
  mkdirSync(dirname(join(preWork, "src/tax/vat.ts")), { recursive: true })
  writeFileSync(join(preWork, "src/tax/vat.ts"), "export const vatRate = 0.19\n")
  gitCmd(["add", "-A"], preWork)
  gitCmd(["commit", "-q", "-m", "Add VAT rate"], preWork)
  gitCmd(["push", "-q", "-u", "origin", "ichor/q900"], preWork)
  const preCommit = gitCmd(["rev-parse", "HEAD"], preWork).trim()
  rmSync(preWork, { recursive: true, force: true })

  const qPre = c.store.save("quest", {
    id: "q-pre-push-ask",
    n: 900,
    project: pPay.id,
    title: "Already waiting for Go live",
    goal: "Add VAT calculation",
    state: "push?",
    commit: preCommit,
    built: "Added VAT calculation.",
    round: 1,
    at: Date.now() - 10_000,
  })

  const shotDir = join(root, "ichor", "shots")
  mkdirSync(shotDir, { recursive: true })
  const beforeShot = join(shotDir, "banner-before.png")
  const afterShot = join(shotDir, "banner-after.png")
  const afterShot2 = join(shotDir, "banner-after-v2.png")
  const TINY_PNG_2 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64")
  writeFileSync(beforeShot, TINY_PNG)
  writeFileSync(afterShot, TINY_PNG)
  writeFileSync(afterShot2, TINY_PNG_2)

  let harmlessRound = 0
  c.agent(byRole({
    leader: t => {
      if (t.message.includes("lantern-ui")) {
        return json({
          summary: "Update banner text.",
          hard: 1,
          tasks: [{ n: 1, title: "Update banner", brief: "Change banner text", role: "builder", done_means: "banner updated", files: ["src/banner.ts"], after: [] }],
          tests: ["banner updated"],
          ask: false,
        })
      }
      if (t.message.includes("harbor-pay")) {
        return json({
          summary: "Update checkout charge.",
          hard: 1,
          tasks: [{ n: 1, title: "Update checkout", brief: "Update charge logic", role: "builder", done_means: "checkout updated", files: ["src/billing/checkout.ts"], after: [] }],
          tests: ["checkout updated"],
          ask: false,
        })
      }
      return json({
        summary: "Add notes column.",
        hard: 1,
        tasks: [{ n: 1, title: "Add migration", brief: "Add notes column migration", role: "builder", done_means: "migration added", files: ["migrations/001_notes.sql"], after: [] }],
        tests: ["migration added"],
        ask: false,
      })
    },
    builder: t => {
      if (t.message.includes("lantern-ui")) {
        t.write("src/banner.ts", `export const banner = "Welcome ${harmlessRound > 0 ? "v2" : "v1"}"\n`)
        t.ship("Update banner")
        return json({ done: true, summary: "Updated banner copy." })
      }
      if (t.message.includes("harbor-pay")) {
        t.write("src/billing/checkout.ts", "import Stripe from 'stripe'\nexport const fee = 50\nexport const stripeCharge = true\n")
        t.ship("Harmless change that touches nothing")
        return json({ done: true, summary: "Harmless change that touches nothing." })
      }
      t.write("migrations/001_notes.sql", "ALTER TABLE items ADD COLUMN note TEXT;\n")
      t.ship("Add notes column")
      return json({ done: true, summary: "Added notes column migration." })
    },
    check: passCheck,
    judge: t => {
      if (t.message.includes("lantern-ui")) {
        harmlessRound++
        return json({
          passed: true,
          built: harmlessRound === 1 ? "Updated the welcome banner." : "Updated the welcome banner again.",
          customers: harmlessRound === 1 ? "Customers see the new welcome banner." : "Customers see the v2 welcome banner.",
          pair: { before: beforeShot, after: harmlessRound === 1 ? afterShot : afterShot2 },
          evidence: ["banner checked"],
        })
      }
      if (t.message.includes("harbor-pay")) {
        // Half-missing pair must be dropped cleanly, and missing customers never breaks verdict.
        return json({
          passed: true,
          built: "Updated checkout fee.",
          pair: { before: beforeShot, after: join(shotDir, "missing-after.png") },
          evidence: ["checkout checked"],
        })
      }
      return json({
        passed: true,
        built: "Added notes column.",
        customers: "Nothing they can see.",
        evidence: ["migration checked"],
      })
    },
  }))

  const qHarmless = c.post(pHarmless, { title: "Update welcome banner", goal: "Banner says Welcome" })
  const qPay = c.post(pPay, { title: "Update checkout fee", goal: "Charge a 50 cent fee" })
  const qData = c.post(pData, { title: "Store item notes", goal: "Add note column to items" })

  // All three new quests AND the pre-existing push? quest reach push? with their notices populated.
  const [wHarmless, wPay, wData, wPre] = await Promise.all([
    c.waitFor(qHarmless.id, x => x.state === "push?" && !!x.notice && x.notice.commit === x.commit),
    c.waitFor(qPay.id, x => x.state === "push?" && !!x.notice && x.notice.commit === x.commit),
    c.waitFor(qData.id, x => x.state === "push?" && !!x.notice && x.notice.commit === x.commit),
    c.waitFor(qPre.id, x => x.state === "push?" && !!x.notice && x.notice.commit === preCommit),
  ])

  // Nothing went live by itself: main did not move on any of the three workspaces!
  await Bun.sleep(200)
  quests.tick()
  need(c.mainCommit(pHarmless) === baseHarmless, "Harmless push:ask quest moved main before Go live.")
  need(c.mainCommit(pPay) === basePay, "Payments push:ask quest moved main before Go live.")
  need(c.mainCommit(pData) === baseData, "Data push:ask quest moved main before Go live.")

  // Verify real notices, plain wording, customers, and before/after pairs.
  const vHarmless = noticeMod.noticeOf(wHarmless)
  need(vHarmless.ready && vHarmless.touched.length === 0 && vHarmless.unsure.length === 0 && vHarmless.takeBackState === "yes",
    `Harmless notice wrong: ${JSON.stringify(vHarmless)}`)
  need(vHarmless.customers === "Customers see the new welcome banner.", `Harmless customers wrong: ${vHarmless.customers}`)
  need(vHarmless.pair?.before.pair === "before" && vHarmless.pair?.after.pair === "after",
    `Harmless quest must keep both before and after pair shots: ${JSON.stringify(wHarmless.shots)}`)

  const vPay = noticeMod.noticeOf(wPay)
  need(vPay.ready && vPay.touched.join(",") === "payments" && vPay.takeBackState === "partly",
    `Payments notice must read real diff despite builder claim: ${JSON.stringify(vPay)}`)
  need(vPay.line === "Touches payments. Can only partly be taken back.", `Payments short line wrong: ${vPay.line}`)
  need(!vPay.pair && !(wPay.shots ?? []).some(s => !!s.pair),
    `Half-missing pair must not keep either shot: ${JSON.stringify(wPay.shots)}`)

  const vData = noticeMod.noticeOf(wData)
  need(vData.ready && vData.touched.join(",") === "data" && vData.takeBackState === "partly",
    `Stored data notice wrong: ${JSON.stringify(vData)}`)
  need(vData.customers === "Nothing they can see.", `Data customers wrong: ${vData.customers}`)

  const vPre = noticeMod.noticeOf(wPre)
  need(vPre.ready && vPre.touched.join(",") === "taxes" && vPre.takeBackState === "yes" && wPre.why === undefined,
    `Pre-existing push? quest notice wrong: ${JSON.stringify({ vPre, why: wPre.why })}`)

  // Repeated round on harmless quest replaces the old before/after pair and refreshes notice for new commit.
  const firstAfterId = vHarmless.pair!.after.id
  quests.add(wHarmless, "Make it say Welcome v2")
  const wHarmless2 = await c.waitFor(qHarmless.id, x => x.state === "push?" && !!x.notice && x.commit !== wHarmless.commit && x.notice.commit === x.commit)
  const pairShots2 = (wHarmless2.shots ?? []).filter(s => !!s.pair)
  need(pairShots2.length === 2 && pairShots2.some(s => s.pair === "before") && pairShots2.some(s => s.pair === "after"),
    `Repeated round must replace old pair instead of keeping duplicates: ${JSON.stringify(wHarmless2.shots)}`)
  need(wHarmless2.customers === "Customers see the v2 welcome banner.", `Updated customers missing: ${wHarmless2.customers}`)
  need(pairShots2.find(s => s.pair === "after")!.id !== firstAfterId, "Repeated round must replace old after-pair media id.")

  // Main STILL has not moved until owner taps "Go live" (act push).
  need(c.mainCommit(pHarmless) === baseHarmless && c.mainCommit(pPay) === basePay && c.mainCommit(pData) === baseData,
    "Main must stay untouched before act push.")

  c.act(wHarmless2, "push")
  c.act(wPay, "push")
  c.act(wData, "push")

  const [dHarmless, dPay, dData] = await Promise.all([
    c.waitFor(qHarmless.id, x => x.state === "delivered"),
    c.waitFor(qPay.id, x => x.state === "delivered"),
    c.waitFor(qData.id, x => x.state === "delivered"),
  ])
  need(dHarmless.commit === c.mainCommit(pHarmless) && c.mainCommit(pHarmless) !== baseHarmless, "Harmless quest did not land on main after Go live.")
  need(dPay.commit === c.mainCommit(pPay) && c.mainCommit(pPay) !== basePay, "Payments quest did not land on main after Go live.")
  need(dData.commit === c.mainCommit(pData) && c.mainCommit(pData) !== baseData, "Data quest did not land on main after Go live.")
  // Pre-existing quest was NOT pushed and stays in push?.
  need(c.store.get("quest", qPre.id)?.state === "push?", "Pre-existing quest must stay in push? until owner taps Go live.")
})
