import { defaultAngelModels } from "../../src/angel-model.ts"
import { FLASH_ANGEL } from "../../src/model-sets.ts"
import { need } from "../trial-root.ts"
import { byRole, json } from "../trial-t3.ts"
import { catalogMod, defaultModels, freshLoad, models, scenario, setPause, TRIAL_CAPABILITIES, world } from "../trial-kit.ts"

await scenario("Flash Angel skips unsupported rejection and repairs a verified blocker", async c => {
  setPause(150, 40)
  const server = c.store.get("server", "beta-gods")!
  c.store.save("server", { ...server, ssh: "beta-gods" })
  c.store.show("server", { ...server, ssh: "beta-gods", load: freshLoad() })
  world.serverCapabilities = {
    "beta-gods": {
      providers: TRIAL_CAPABILITIES.providers.map(p => p.providerInstanceId !== "opencode" ? p : {
        ...p, models: [{ id: FLASH_ANGEL.slice("opencode/".length), label: "DeepSeek V4.1 Flash" }],
      }),
    },
  }
  await catalogMod.refreshModels()
  const legacy = c.project({ models: { ...defaultModels, judge: "" }, allowed: { judge: [defaultModels.party] }, rule: "only", servers: ["alpha"] })
  defaultAngelModels()
  const p = c.store.get("project", legacy.id)!
  need(p.models.judge === FLASH_ANGEL && p.allowed?.judge?.[0] === defaultModels.party, "A blank Angel choice should default to Flash and keep approved alternatives.")
  let reviews = 0, repairs = 0, firstThread = ""
  c.agent(byRole({
    leader: json({
      summary: "Set the greeting.",
      tasks: [{ n: 1, title: "Write greeting", role: "builder", brief: "Write hello.txt", files: ["hello.txt"], after: [] }],
    }),
    builder: t => {
      t.write("hello.txt", "Hello\n")
      t.ship("Add greeting")
      return json({ done: true, summary: "Greeting written." })
    },
    repair: t => {
      repairs++
      need(t.message.includes("The closing period is missing") && !t.message.includes("Unverified concern"),
        "Only the observed blocker should reach the repairer.")
      t.write("hello.txt", "Hello.\n")
      t.ship("Complete the requested greeting")
      return json({ done: true, summary: "Added the period." })
    },
    judge: t => {
      need(t.model === FLASH_ANGEL && (reviews === 1 ? t.thread === firstThread && t.message.includes('"must"') : t.message.includes("material regression")), "Expected the bounded Flash review.")
      reviews++
      if (reviews === 1) {
        firstThread = t.thread
        return json({ passed: false, notes: ["Unverified concern"] })
      }
      if (reviews === 2) {
        need(repairs === 0, "An unsupported rejection should not start a repair.")
        return json({
          passed: false, evidence: ["Read hello.txt."],
          asked: [{ of: 1, what: "Write Hello.", there: false, saw: "The closing period is missing." }],
        })
      }
      need(t.message.includes("Recheck the prior blockers"), "The follow-up should focus on the verified failure.")
      return json({
        passed: true, evidence: ["hello.txt reads Hello."],
        findings: [{ text: "An optional follow-up could offer a translated greeting.", stops: "later" }],
      })
    },
  }))
  const q = c.post(p, { title: "Write greeting", goal: "Write Hello. in hello.txt." })
  const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned, 45_000)
  need(done.judge?.server === "beta-gods" && done.events?.filter(e => e.what === "judge").every(e => e.server === "beta-gods"), "Every review must run on beta.")
  need(c.tasks(q.id).every(t => t.run?.server === "alpha"), "Builders and repairs must stay on workers.")
  need(reviews === 3 && repairs === 1 && done.round === 2, "Expected three reviews, one material repair, and delivery despite optional feedback.")
  need(c.mainFile(p, "hello.txt") === "Hello.\n", "The requested greeting should be on main.")
})

await scenario("Flash Angel quota uses the chosen alternative and its full review prompt", async c => {
  const p = c.project({
    models: { ...defaultModels, judge: FLASH_ANGEL }, fallback: "auto", allowed: { judge: [defaultModels.judge] },
  })
  c.agent(byRole({
    leader: json({ summary: "Add greeting.", tasks: [{ n: 1, title: "Write greeting", role: "builder", brief: "Write hello.txt", files: ["hello.txt"], after: [] }] }),
    builder: t => {
      t.write("hello.txt", "Hello\n")
      t.ship("Add greeting")
      return json({ done: true, summary: "Added greeting." })
    },
    judge: t => {
      need(t.model === defaultModels.judge, `Unexpected Angel model ${t.model}`)
      need(t.message.includes("Tasks & Done means:") && t.message.includes("Write greeting"), "The selected reviewer needs the full task list.")
      return json({ passed: true, evidence: ["Verified the greeting."] })
    },
  }))
  try {
    models.spent(FLASH_ANGEL, "usage limit")
    const q = c.post(p, { title: "Write greeting", goal: "Write Hello in hello.txt." })
    const done = await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    need(done.judge?.server === "beta-gods" && done.judge.model === defaultModels.judge, "The alternate Angel should finish on beta.")
    need(c.store.get("project", p.id)?.models.judge === FLASH_ANGEL, "A fallback must preserve the preferred reviewer.")
  } finally { models.clearLimits() }
})
