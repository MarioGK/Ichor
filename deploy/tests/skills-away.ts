import { strict as assert } from "node:assert"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { SkillRow, SkillsView } from "../../src/skills.ts"
import { groupSkills, SkillComparison, SkillsContent } from "../../src/web/skills.tsx"

const idle = ["Asleep.", "Starting...", "Off.", "Offline.", undefined].map((why, i) =>
  ({ id: `a37-${i}`, online: false, rented: true, why }))
const active = { id: "gamma", online: true, rented: false }
const error = { id: "delta", online: false, rented: false, why: "Connection timed out.", at: 1000 }
const skill: SkillRow = {
  name: "shared-style", description: "", accepted: true, library: true,
  on: [
    { server: active.id, state: "same", ours: true },
    ...idle.map(s => ({ server: s.id, state: "unknown" as const, ours: false, why: s.why })),
  ],
}

for (const layout of ["cards", "table"] as const) {
  const render = (servers: SkillsView["servers"], skills: SkillRow[]) =>
    renderToStaticMarkup(createElement(SkillsContent, { layout, view: { state: "ok", servers, skills } }))
    + renderToStaticMarkup(createElement(SkillComparison, { layout, view: { state: "ok", servers, skills }, grouped: groupSkills(skills, "", servers) }))
  const quiet = render([active, ...idle], [skill])
  assert(!quiet.includes("sk-away-item"), `${layout}: routine server states must not show error banners`)
  assert(!quiet.includes("Differs or needs attention"), `${layout}: no problems on known servers`)
  assert(quiet.includes("No known differences") && quiet.includes("shared-style"))
  assert(!quiet.includes("Same everywhere"), "Unknown copies must not be reported as verified")

  const mixed = render([active, ...idle, error], [{
    ...skill, on: [...skill.on, { server: error.id, state: "unknown", ours: false, why: error.why }],
  }])
  assert.equal(mixed.match(/sk-away-item/g)?.length, 1)
  assert(mixed.includes("Connection timed out.") && mixed.includes("last looked"))
  assert(!mixed.includes("Differs or needs attention"), "Report the server failure once, not per skill")

  for (const state of ["missing", "different", "unknown", "waiting"] as const) {
    const issue = { ...skill, on: [{ server: active.id, state, ours: false }, ...skill.on.slice(1)] }
    assert(render([active, ...idle], [issue]).includes("Differs or needs attention"), `Keep ${state} on an online server`)
  }
  const proposal = { ...skill, waiting: { hash: "pending", at: 1, who: "God", why: "New version", changed: true } }
  assert(render([active, ...idle], [proposal]).includes("Update pending"))
  assert(render([active, ...idle], [{ ...skill, bad: "Unsafe link" }]).includes("Differs or needs attention"))
  assert(render(idle, [{ ...skill, on: skill.on.slice(1) }]).includes("No known differences"))
  assert(render([active], [{ ...skill, on: skill.on.slice(0, 1) }]).includes("Same everywhere"))
  console.log(`${layout}: five routine states stayed quiet. Timeout, last check and online discrepancies stayed visible.`)
}
