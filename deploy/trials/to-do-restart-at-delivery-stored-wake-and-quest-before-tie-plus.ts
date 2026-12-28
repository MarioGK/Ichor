/** A trial of the engine. What it uses is in deploy/trial-kit.ts. */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { need, root } from "../trial-root.ts"
import { t3Home, defaultModels, makeBareRepo, scenario, deployDir } from "../trial-kit.ts"
import { json, byRole, type RecordedTurn } from "../trial-t3.ts"
import { lookPlan, scoutTask, scoutSays } from "../trial-help.ts"

await scenario("to-do: restart at delivery, stored wake, and quest-before-tie, plus thread/model change and Start fresh", async c => {
  const repoUrl = makeBareRepo()
  const isoIchor = `${root}/iso-todo-restart`
  mkdirSync(isoIchor, { recursive: true })
  const pId = "proj-todo-restart"
  const ownerId = "owner-todo-restart"
  let wakeAnswersA = 0, wakeAnswersB = 0, wakeAnswersC = 0
  const modelTurns: RecordedTurn[] = []

  c.agent(byRole({
    god: t => {
      const openSection = t.message.split("Open notes (handle every one):")[1] ?? t.message
      const tags = [...openSection.matchAll(/^\[([0-9a-f]{6})\]/gm)].map(m => m[1]!)
      if (openSection.includes("Promise after delivery A")) {
        wakeAnswersA++
        return json({ reply: "Reminder: Promise after delivery A.", asks: false, notes: tags.map(id => ({ id, became: "answer" })) })
      }
      if (openSection.includes("Stored wake B")) {
        wakeAnswersB++
        return json({ reply: "Reminder: Stored wake B.", asks: false, notes: tags.map(id => ({ id, became: "answer" })) })
      }
      if (openSection.includes("Quest before tie C")) {
        wakeAnswersC++
        return json({
          reply: "Starting quest C.",
          asks: false,
          notes: tags.map(id => ({ id, became: "quest" })),
          quests: [{ title: "Quest C from wake", goal: "Create c.txt", notes: tags }],
        })
      }
      modelTurns.push(t)
      return json({ reply: `Answered on ${t.model}.`, asks: false, notes: tags.map(id => ({ id, became: "answer" })) })
    },
    leader: t => {
      const isC = t.message.includes("Quest C from wake")
      return lookPlan(scoutTask(1, isC ? "check C" : "check A"))
    },
    scout: scoutSays("Checked.", "All good."),
  }))

  // The trial defaults to memory-only storage. Share a test database across processes.
  const ts = (await import("../fake-ts.ts")).fakeTs()
  ts.seedPrivate("gods_home_ready", "beta-gods " + pId, { at: Date.now() })
  const runIso = async (name: string, body: string) => {
    const path = `${root}/${name}.ts`
    writeFileSync(path, body)
    const proc = Bun.spawn([process.execPath, path], {
      env: { ...process.env, ...ts.env, ICHOR_HOME: isoIchor },
      stdout: "pipe",
      stderr: "pipe",
    })
    const [code, out, err] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    need(code === 0, `${name} exited ${code}:\n${out}\n${err}`)
    return out
  }

  const header = `import * as store from ${JSON.stringify(join(deployDir, "../src/store.ts"))}
import * as quests from ${JSON.stringify(join(deployDir, "../src/quests.ts"))}
import * as god from ${JSON.stringify(join(deployDir, "../src/god.ts"))}
import * as todos from ${JSON.stringify(join(deployDir, "legacy-todos.ts"))}
import * as stuck from ${JSON.stringify(join(deployDir, "../src/stuck.ts"))}
await store.openStore()
stuck.stuckHelp.on = false
const freshLoad = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
const syncLoads = () => { for (const s of store.all("server")) store.show("server", { ...s, load: freshLoad() }) }
const renewLoads = setInterval(syncLoads, 5_000)
renewLoads.unref()
async function waitUntil(what: string, pred: () => unknown) {
  for (const end = Date.now() + 180_000; Date.now() < end;) {
    quests.tick()
    if (pred()) return
    await Bun.sleep(40)
  }
  throw new Error("Timed out: " + what + " | quests=" + JSON.stringify(store.all("quest").map(q => ({ n: q.n, state: q.state, closed: q.closed, cleaned: q.cleaned, cleanup: q.cleanup, why: q.why }))) + " | todos=" + JSON.stringify(store.all("todo")))
}
`

  try {
    // Process 1: deliver & clean qA, then store open promise tA (after qA) WITHOUT waking yet -> stop (case a)!
    await runIso("todo-restart-1", `${header}
store.save("server", { id: "alpha", ssh: null, on: true })
store.save("server", { id: "beta-gods", ssh: null, on: true, only: "gods" })
syncLoads()
store.save("user", { id: ${JSON.stringify(ownerId)}, name: "Alex", email: "alex5@test.invalid", role: "owner", at: 1 })
const p = store.save("project", {
  id: ${JSON.stringify(pId)}, name: "TodoRestartWS", url: ${JSON.stringify(repoUrl)}, branch: "main",
  rule: "any", servers: [], push: "alone", models: ${JSON.stringify(defaultModels)},
})
const qA = quests.post(p, { title: "Quest A", goal: "Create a.txt", by: ${JSON.stringify(ownerId)} })
await waitUntil("qA delivered and cleaned", () => {
  const q = store.get("quest", qA.id)
  return q?.state === "delivered" && !!q.cleaned
})
// Persist exact post-delivery, pre-wake state: qA is delivered, tA is open with after:qA and no due/wake yet.
store.save("todo", {
  id: "td-restart-a", project: p.id, text: "Remind me about Promise after delivery A", by: "god", state: "open",
  when: { after: qA.id }, order: 1, at: Date.now(), changed: Date.now(),
})
await store.settled()
process.exit(0)
`)

    // Process 2: recovers case (a), verifies 1 wake and done, then sets up case (b): wake note stored before answered!
    await runIso("todo-restart-2", `${header}
syncLoads()
await waitUntil("tA woken and done after restart", () =>
  store.get("todo", "td-restart-a")?.state === "done" && !!store.get("project", ${JSON.stringify(pId)})?.god?.ended)
for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(20) }
const wakesA = store.all("message").filter(m => m.todo?.id === "td-restart-a")
if (wakesA.length !== 1) throw new Error("Expected 1 wake for tA, got " + wakesA.length)

// Set up case (b): store wake note via todosDue() and stop BEFORE godStep answers it!
store.save("todo", {
  id: "td-restart-b", project: ${JSON.stringify(pId)}, text: "Remind me about Stored wake B", by: "god", state: "open",
  when: { now: true }, order: 2, at: Date.now(), changed: Date.now(),
})
const wakesB = todos.todosDue()
if (wakesB.length !== 1 || store.get("todo", "td-restart-b")?.due?.note !== wakesB[0]!.id) {
  throw new Error("Expected stored open wake for tB before crash.")
}
await store.settled()
process.exit(0)
`)

    // Process 3: recovers case (b), verifies no second wake, then sets up case (c): quest posted before to-do tied!
    await runIso("todo-restart-3", `${header}
syncLoads()
await waitUntil("tB answered and done after restart", () =>
  store.get("todo", "td-restart-b")?.state === "done" && !!store.get("project", ${JSON.stringify(pId)})?.god?.ended)
for (let i = 0; i < 4; i++) { quests.tick(); await Bun.sleep(20) }
const wakesB = store.all("message").filter(m => m.todo?.id === "td-restart-b")
if (wakesB.length !== 1) throw new Error("Expected 1 wake for tB, got " + wakesB.length)

// Set up case (c): store wake note for tC, send it to God so T3 has answered with Quest C,
// persist exact crash point AFTER post(qC) & close(wC, "quest", qC) and BEFORE settleClosedTodoWake tied tC!
const tC = store.save("todo", {
  id: "td-restart-c", project: ${JSON.stringify(pId)}, text: "Quest before tie C", by: "god", state: "open",
  when: { now: true }, order: 3, at: Date.now(), changed: Date.now(),
})
const wakesC = todos.todosDue()
if (wakesC.length !== 1) throw new Error("Expected wake for tC.")
const wC = wakesC[0]!
// Start the God turn (sends wC to fake T3, which completes with Quest C answer) without running reading() yet.
await god.godStep(store.get("project", ${JSON.stringify(pId)})!)
const pMid = store.get("project", ${JSON.stringify(pId)})!
if (!pMid.reading?.includes(wC.id)) throw new Error("Expected p.reading to hold wC.")
const qC = quests.post(pMid, { title: "Quest C from wake", goal: "Create c.txt", by: ${JSON.stringify(ownerId)}, notes: [wC.id] })
store.save("message", { ...store.get("message", wC.id)!, note: "done", became: { kind: "quest", quest: qC.id }, quest: qC.id })
// Note: tC STILL has due.note === wC.id and when === { now: true } (not tied yet!), and p.reading still has [wC.id].
await store.settled()
process.exit(0)
`)

    // Process 4: recovers case (c) -> ties tC without second wake or duplicate quest -> delivers qC -> closes tC!
    // Then tests removing God's thread + changing God's model, and Start fresh!
    await runIso("todo-restart-4", `${header}
syncLoads()
const qC = store.all("quest").find(q => q.project === ${JSON.stringify(pId)} && q.title === "Quest C from wake")
if (!qC) throw new Error("Quest C missing after restart.")
await waitUntil("tC tied to qC and p.reading cleared", () => {
  const td = store.get("todo", "td-restart-c")
  const proj = store.get("project", ${JSON.stringify(pId)})
  return td?.when && "with" in td.when && td.when.with === qC.id && !td.due && !proj?.reading?.length && !!proj?.god?.ended
})
await waitUntil("qC delivered and cleaned, tC closed done", () => {
  const q = store.get("quest", qC.id)
  return q?.state === "delivered" && !!q.cleaned && store.get("todo", "td-restart-c")?.state === "done"
})
const qCs = store.all("quest").filter(q => q.project === ${JSON.stringify(pId)} && q.title === "Quest C from wake")
if (qCs.length !== 1) throw new Error("Duplicate Quest C created after restart: " + qCs.length)
const wakesC = store.all("message").filter(m => m.todo?.id === "td-restart-c")
if (wakesC.length !== 1) throw new Error("Expected 1 wake for tC, got " + wakesC.length)

// Add an open to-do and an owner change, remove God's thread (from T3 and project) and change God's model.
const tSurv = todos.setOwnerTodo({ project: ${JSON.stringify(pId)}, text: "Survive thread and model switch", when: { at: Date.now() + 3_600_000 } })
const curP = store.get("project", ${JSON.stringify(pId)})!
const oldThread = curP.god?.thread
if (oldThread) {
  const { rmSync } = await import("node:fs")
  rmSync(${JSON.stringify(`${t3Home}/threads/`)} + oldThread + ".json", { force: true })
}
const newModel = "claudeAgent/claude-sonnet-5-5:medium"
store.save("project", { ...curP, god: undefined, models: { ...curP.models, god: newModel } })
const mModel = god.wish(store.get("project", ${JSON.stringify(pId)})!, { text: "Check after model switch", by: ${JSON.stringify(ownerId)} })
await waitUntil("model switch turn answered", () =>
  store.get("message", mModel.id)?.note === "done" && !!store.get("project", ${JSON.stringify(pId)})?.god?.ended)
const afterSwitch = store.get("project", ${JSON.stringify(pId)})!
if (!afterSwitch.god || afterSwitch.god.thread === oldThread || afterSwitch.god.model !== newModel) {
  throw new Error("Expected new God thread on new model: " + JSON.stringify(afterSwitch.god))
}

// Now make another owner change and use Start fresh -> fresh thread must get open list AND unheard owner change!
todos.setOwnerTodo({ id: tSurv.id, text: "Survive Start fresh too" })
const freshLine = god.startFresh({ project: ${JSON.stringify(pId)}, after: "" })
if (!freshLine) throw new Error("startFresh returned undefined.")
const mFresh = god.wish(store.get("project", ${JSON.stringify(pId)})!, { text: "Check after Start fresh", by: ${JSON.stringify(ownerId)} })
await waitUntil("Start fresh turn answered", () =>
  store.get("message", mFresh.id)?.note === "done" && !!store.get("project", ${JSON.stringify(pId)})?.god?.ended)
if (store.get("todo", tSurv.id)?.news !== undefined) throw new Error("Owner news should clear after fresh thread hears it.")
await store.settled()
process.exit(0)
`)

  } finally { await ts.close() }

  need(wakeAnswersA === 1 && wakeAnswersB === 1 && wakeAnswersC === 1,
    `Expected exactly 1 wake answer for each of A, B, C (got A=${wakeAnswersA}, B=${wakeAnswersB}, C=${wakeAnswersC})`)
  need(modelTurns.length === 2, `Expected 2 post-switch/fresh turns, got ${modelTurns.length}`)
  const [switchTurn, freshTurn] = modelTurns
  need(switchTurn!.model === "claudeAgent/claude-sonnet-5-5:medium", `Expected new model on switchTurn, got ${switchTurn!.model}`)
  need(switchTurn!.message.includes("To-do:") && switchTurn!.message.includes("Survive thread and model switch") && switchTurn!.message.includes('Owner added: "Survive thread and model switch"'),
    `Model-switched thread must receive full open list and unheard owner changes:\n${switchTurn!.message}`)
  need(freshTurn!.thread !== switchTurn!.thread, "Start fresh must open a brand new thread.")
  need(freshTurn!.message.includes("To-do:") && freshTurn!.message.includes("Survive Start fresh too") && freshTurn!.message.includes('Owner renamed "Survive thread and model switch" to "Survive Start fresh too"'),
    `Start fresh thread must receive full open list and unheard owner changes:\n${freshTurn!.message}`)
})
