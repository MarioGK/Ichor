import { deepStrictEqual, equal, ok } from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { deepSeekWork } from "../../src/deepseek.ts"
import type { Happened, Quest, Run, Task } from "../../src/types.ts"

const key = "opencode/go/deepseek/DeepSeek-V4-Flash"
const model = key + ":high"
const other = "codex/gpt-5"
const run: Run = { server: "east", model, started: 100, ended: 180, thread: "private-thread", link: "private-link" }
const task: Task = {
  id: "q-2", quest: "q", n: 2, title: "Private task", brief: "Private words", after: [],
  role: "builder", state: "done", model: other, tries: 3, run,
}
const begun: Happened = { what: "begun", n: 2, at: 102, server: "east", model }
const done: Happened = { what: "done", n: 2, at: 240, server: "east" }
const events: Happened[] = [
  { ...begun, at: 10, server: "west", model: other },
  { what: "lost", n: 2, at: 20, who: "task", cause: "limit" },
  { ...begun, at: 30, model: other },
  { what: "again", n: 2, at: 50 },
  begun, { ...begun, n: 3, at: 110, model: other }, done,
]
const quest: Quest = {
  id: "q", n: 1, project: "p", title: "Private quest", goal: "Private goal",
  state: "delivered", round: 1, at: 1, events,
}
const expected = { server: "east", model, ended: 180, elapsedMs: 80, tries: 3, result: "done" }
deepStrictEqual(deepSeekWork([task], [quest]), [expected])

// One latest result per server and provider-qualified key, regardless of input order or effort.
const west = { ...run, server: "west", started: 120, ended: 160 }
const old = { ...run, model: key + ":low", started: 20, ended: 60 }
const second = { ...run, model: "another/deepseek-v4", started: 50, ended: 90 }
function sample(r: Run, n: number) {
  const id = "sample-" + n
  const t = { ...task, id: id + "-2", quest: id, run: r, tries: 1 }
  const q = { ...quest, id, events: [
    { ...begun, server: r.server, model: r.model, at: r.started },
    { ...done, server: r.server, at: r.ended! },
  ] }
  return { t, q }
}
const samples = [west, old, second].map(sample)
const tasks = [task, ...samples.map(s => s.t)]
const quests = [quest, ...samples.map(s => s.q)]
const records = [
  expected,
  { ...expected, server: "west", ended: 160, elapsedMs: 40, tries: 1 },
  { ...expected, model: second.model, ended: 90, elapsedMs: 40, tries: 1 },
]
deepStrictEqual(deepSeekWork(tasks, quests), records)
deepStrictEqual(deepSeekWork(tasks.toReversed(), quests), records)

function reject(reason: string, change: Partial<Task>, history: Happened[] = events) {
  deepStrictEqual(deepSeekWork([{ ...task, ...change }], [{ ...quest, events: history }]), [], reason)
}
reject("no quest", { quest: "missing" })
reject("plan only", { run: undefined, model })
reject("unfinished", { state: "running" })
reject("failed", { state: "stuck" })
reject("no tries", { tries: 0 })
reject("no end", { run: { ...run, ended: undefined } })
reject("invalid duration", { run: { ...run, ended: 90 } })
reject("manual finish", { summary: "Finished by hand, together with the rest." })
reject("check only", { check: run, run: undefined }, [{ ...begun, what: "check" }, done])
reject("fallback ran instead", { model, run: { ...run, model: other, picked: model }, check: run }, [{ ...begun, model: other }, done])
reject("no recorded events", {}, [])
reject("check event cannot stand in for Party", {}, [{ ...begun, what: "check" }, done])
reject("previous completion before a failed retry", {}, [{ ...begun, at: 10 }, { ...done, at: 20 }, begun])
reject("unqualified model", { run: { ...run, model: "deepseek" } }, [{ ...begun, model: "deepseek" }, done])
reject("no start", {}, [done])
reject("no acceptance", {}, [begun])
reject("wrong task", {}, [begun, { ...done, n: 3 }])
reject("wrong start server", {}, [{ ...begun, server: "west" }, done])
reject("wrong finish server", {}, [begun, { ...done, server: "west" }])
reject("different model", {}, [{ ...begun, model: other }, done])
reject("stale attempt", {}, [{ ...begun, at: 20 }, done])
reject("premature acceptance", {}, [begun, { ...done, at: 150 }])
reject("stopped", {}, [begun, { what: "stopped", at: 175 }, done])
reject("lost before acceptance", {}, [begun, { what: "lost", n: 2, at: 170, who: "task" }, done])
reject("retry after acceptance", {}, [...events, { what: "again", n: 2, at: 250 }])
reject("ambiguous starts", {}, [begun, { ...begun, at: 110 }, done])

// Load the real store only after isolating the database and disabling remote storage.
const home = mkdtempSync("/tmp/ichor-deepseek-work-")
try {
  process.env.ICHOR_HOME = home
  process.env.ICHOR_TEST = "1"
  process.env.TS_KEY = ""
  const rentedKey = "opencode/cliproxy/opencode-go/deepseek-v4.1-flash"
  const now = Date.now()
  writeFileSync(home + "/models.json", JSON.stringify({ v: 1, servers: [{
    id: "rental", at: now, ok: true, more: 0,
    providers: [{ id: "opencode", driver: "opencode", canRun: true, more: 0, models: [{
      id: "cliproxy/opencode-go/deepseek-v4.1-flash", key: rentedKey, maker: "DeepSeek", name: "DeepSeek V4", levels: [], favorite: false,
    }] }],
  }] }))
  const { save } = await import("../../src/store.ts")
  const { modelsFor } = await import("../../src/model-view.ts")
  const { BALANCED } = await import("../../src/model-sets.ts")
  save("project", {
    id: "p", name: "Test", url: "", branch: "main", rule: "any", servers: [],
    push: "ask", models: BALANCED, members: ["member"],
  })
  save("quest", quest)
  save("task", task)
  save("server", { id: "east", on: true, ssh: null })
  const me = { id: "owner", owner: true }
  const owner = modelsFor(me)
  ok(owner)
  deepStrictEqual(owner.models, [])
  deepStrictEqual(owner.deepseekWork, [expected], "history survives removal of the offer")
  const member = modelsFor({ id: "member", owner: false })
  ok(member)
  equal("deepseekWork" in member, false)
  equal(modelsFor({ id: "guest", owner: false }), undefined)
  const { wished } = await import("../../src/rent-models.ts")
  for (const answer of [0, undefined, now]) {
    save("server", {
      id: "rental", on: true, ssh: null,
      rented: { instance: "private-instance", state: "awake", made: now, project: "p",
        answers: answer === undefined ? undefined : { [rentedKey]: answer } },
    })
    const view = modelsFor(me)
    const offer = view?.models.find(m => m.key === rentedKey)?.servers.find(s => s.id === "rental")
    ok(offer?.listed)
    equal(offer.can, answer === now, "only a positive rental answer makes this offer usable")
    equal(wished.has("p"), false, "viewing offers must never request a probe")
    deepStrictEqual(view?.deepseekWork, [expected], "a rental probe is never completed Party work")
    console.log("Rental answer", answer, JSON.stringify(offer))
  }
  console.log("Owner with no current offers:", JSON.stringify(owner.deepseekWork))
  console.log("Member response:", JSON.stringify(member))
} finally {
  rmSync(home, { recursive: true, force: true })
}
