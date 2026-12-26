import { writeFileSync } from "node:fs"
import type { Agent, Trial } from "../trial.ts"

export default async function undoRepaired(t: Trial) {
  const { scenario, byRole, json, passCheck, gitCmd } = t
  const need: Trial["need"] = t.need

  await scenario("undo repaired quest keeps earlier work known", async c => {
    const { liveTiming } = await import("../../src/quests.ts")
    const { trying } = await import("../../src/tryout.ts")
    liveTiming.pollMs = 20
    const file = "prices.txt"
    const p = c.project({ push: "alone", live: "https://app.example.com/health" }, { [file]: "original\n" })
    c.probe.running = async () => ({ commit: c.mainCommit(p) })
    trying.own = () => true
    trying.page = async () => {
      const ok = c.mainFile(p, file) !== "broken\n"
      return { at: Date.now(), how: "browser", checks: [{ what: "page", ok, saw: ok ? "All is well." : "The page stayed empty." }] }
    }

    // The second owner repair breaks the page, so the engine takes it back once more by itself.
    const versions = ["spring", "summer", "repaired", "broken", "mended"]
    const write: Agent = turn => {
      const version = versions.shift()
      need(version, "Unexpected extra write.")
      turn.write(file, version + "\n")
      turn.ship(version)
      return json({ done: true, summary: "Written", checks: [{ what: "read it", passed: true, saw: version }] })
    }
    c.agent(byRole({
      leader: json({ summary: "Change prices", hard: 1, tasks: [{ n: 1, title: "Change prices", brief: "Write prices", role: "builder", done_means: "Prices changed", files: [file], after: [] }], tests: ["Prices changed"], ask: false }),
      builder: write, repair: write, check: passCheck,
      judge: json({ passed: true, evidence: ["Prices changed"], problems: [] }),
    }))

    const live = (id: string) => c.waitFor(id, q => q.state === "delivered" && !q.undo && !!q.cleaned)
    const deliver = (title: string) => live(c.post(p, { title, goal: title }).id)
    const first = await deliver("Spring prices"), second = await deliver("Summer prices")
    const ask = (id: string) => {
      c.act(c.store.get("quest", id)!, "back")
      return c.waitFor(id, q => q.undo?.state === "asks")
    }
    const check = async (expected: (number | undefined)[]) => {
      const q = await ask(first.id), found = q.undo!.found!
      need(!found.more && found.newer.length === expected.length && found.newer.every((x, i) =>
        x.n === expected[i] && x.title === (x.n === undefined ? "A change made outside of a quest" : second.title)),
        `Expected ${JSON.stringify(expected)} but found ${JSON.stringify(found.newer)}`)
      c.act(q, "back", "no")
    }
    for (const version of ["repaired", "mended"]) {
      const asked = await ask(second.id)
      need(asked.undo?.found?.can === "yes", `Cannot take back: ${JSON.stringify(asked.undo)}`)
      c.act(asked, "back", "yes")
      const gone = await c.waitFor(second.id, q => q.undo?.state === "taken" && !!q.undo.seen && !!q.cleaned)
      await check([])
      c.act(gone, "back", "repair\nImprove the summer prices")
      await live(second.id)
      need(c.mainFile(p, file) === version + "\n", `Expected ${version} on main.`)
      await check([second.n])
    }

    const dir = p.url + "-manual"
    gitCmd(["clone", "-q", p.url, dir])
    writeFileSync(`${dir}/${file}`, "manual\n")
    gitCmd(["commit", "-qam", "Edit prices by hand"], dir)
    gitCmd(["push", "-q", "origin", "main"], dir)
    await check([second.n, undefined])
  })
}
