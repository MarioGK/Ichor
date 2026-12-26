/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { mkdirSync, writeFileSync } from "node:fs"
import { dirname } from "node:path"
import { need, root } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { scenario, passCheck, TINY_PNG } from "../trial-kit.ts"

await scenario("pictures named by builder are taken over into quest.shots", async c => {
  const p = c.project({ push: "alone" })
  const shotPath = `${root}/ichor/shots/home.png`
  c.agent(byRole({
    leader: json({
      summary: "Update page and take screenshot.",
      hard: 1,
      tasks: [{ n: 1, title: "Update page", brief: "Write page.txt and take a screenshot", role: "builder", done_means: "page.txt exists", files: ["page.txt"], after: [] }],
      tests: ["page.txt exists"],
      ask: false,
    }),
    builder: t => {
      t.write("page.txt", "visible change\n")
      t.ship("Update page")
      mkdirSync(dirname(shotPath), { recursive: true })
      writeFileSync(shotPath, TINY_PNG)
      return json({
        done: true,
        summary: "Updated page",
        checks: [{ what: "cat page.txt", passed: true, saw: "visible change" }],
        shots: [
          { file: shotPath, what: "Home page after update" },
          { file: "/etc/passwd", what: "Must be skipped safely" },
        ],
      })
    },
    check: passCheck,
    judge: json({ passed: true, evidence: ["page.txt exists"], problems: [] }),
  }))
  const q = c.post(p, { title: "Visible change", goal: "page.txt exists with screenshot proof" })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
  need(done.shots?.length === 1, `Expected 1 valid shot in quest.shots, got ${JSON.stringify(done.shots)}.`)
  const shot = done.shots[0]!
  need(shot.by === "builder" && shot.n === 1 && shot.what === "Home page after update", `Unexpected shot metadata: ${JSON.stringify(shot)}`)
  const media = c.store.get("media", shot.id)
  need(media && media.type === "image/png" && media.project === p.id, `Expected stored PNG media for shot ${shot.id}.`)
})
