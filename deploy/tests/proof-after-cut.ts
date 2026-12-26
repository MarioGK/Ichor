/** After a smaller cut only the checks of what stays are required. The quest is made like quest 38, and no command runs. */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { ProofScope } from "../../src/proof-scope.ts"
import type { Kept } from "../../src/quests.ts"
import type { Proof, Prove, Task } from "../../src/types.ts"

const root = mkdtempSync(join(tmpdir(), "ichor-proof-after-cut-"))
process.env.ICHOR_HOME = root
process.env.ICHOR_EMPTY = "1"
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const eq = (a: unknown, b: unknown, what: string) => need(JSON.stringify(a) === JSON.stringify(b), `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)
const reload = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T

try {
  const store = await import("../../src/store.ts")
  const quests = await import("../../src/quests.ts")
  const { checksAll, collectQuestProofs, mergeQuestProofs, startFirst } = await import("../../src/proving.ts")
  // Loaded softly, so that on the old code the first thing to fail is what it selects.
  const scopes = await import("../../src/proof-scope.ts").catch(() => undefined)

  const live = "bun deploy/voice-live.ts", proxy = "bun deploy/voice-proxy.ts", sound = "bun deploy/tests/sound.ts"
  const types = "bun node_modules/typescript/bin/tsc --noEmit"
  const ran = (run: string, code: number): Proof => ({ id: "P1", what: { run }, state: code ? "bad" : "ok", now: { key: `key ${run}`, commit: "c", tree: "t", code, ms: 1, at: 1, server: "s", last: `exit ${code}` } })
  const part = (quest: string, n: number, role: Task["role"], prove: Prove[], proofs?: Proof[]) =>
    ({ id: `${quest}-${n}`, quest, n, title: `Part ${n}`, brief: "", role, after: [], state: "done", tries: 0, ...(prove.length && { prove }), ...(proofs && { proofs: proofs.map(p => ({ ...p, n })) }) }) as Task
  const before = (quest: string) => [
    part(quest, 1, "builder", [{ run: sound }], [ran(sound, 0)]),
    part(quest, 2, "builder", [{ run: live }, { run: proxy }], [ran(live, 1), ran(proxy, 0)]),
  ]
  const before38 = [
    part("q38", 1, "builder", [{ run: sound }], [ran(sound, 0)]),
    part("q38", 2, "builder", [{ run: live }], [ran(live, 1)]),
  ]
  const put = (id: string, n: number, more: object, tasks: Task[]) => {
    store.save("quest", reload({ id, n, project: "p", title: id, goal: "g", state: "stuck", round: 8, merges: 0, at: 1, ...more } as unknown as Kept))
    for (const t of tasks) store.save("task", reload(t))
    return store.get("quest", id) as Kept
  }
  const tasksOf = (id: string) => reload(store.all("task").filter(t => t.quest === id).sort((a, b) => a.n - b.n))
  const chosen = (tasks: Task[], had: Proof[] | undefined, scope: ProofScope | undefined) => collectQuestProofs(tasks, had, scope).runWants.map(w => w.run!).sort()
  const govern = (quests as { governScope?: (q: never) => unknown }).governScope

  const deferred = put("rest", 126, { state: "paused", goal: "Send the sound itself to the model and compare it live. True when done: the comparison passes." }, [])
  const deferredWas = reload(deferred)
  const tasks38 = [
    ...before38,
    // A repair after the cut named the old command again, because it still ran and failed.
    part("q38", 3, "repair", [], [ran(live, 1)]),
    part("q38", 4, "tester", [{ run: types }], [ran(types, 0)]),
  ]
  const q38 = put("q38", 38, {
    plan: { summary: "Deliver recordings and transcripts", tests: [`\`${proxy}\``, "Recordings play in the chat"], risks: [], hard: 1 },
    rest: { quest: 126, what: ["Direct model audio. True when done: the live comparison passes."], movedFindings: [] },
    events: [{ at: 1, what: "planned" }, { at: 2, what: "done", n: 1 }, { at: 3, what: "done", n: 2 }, { at: 4, what: "planned" }, { at: 5, what: "done", n: 4 }, { at: 6, what: "done", n: 3 }],
    proofs: [{ ...ran(sound, 0), id: "P1", n: 1 }, { ...ran(live, 1), id: "P9", n: 2 }],
    findings: [{ n: 1, text: `$ ${live}\nNow: exit 1 in 54.0s`, weight: "must", rounds: [8], open: true }],
    provedCommit: "c",
  }, tasks38)
  const tasksWere = tasksOf("q38")

  govern?.(q38 as never)
  const after = reload(store.get("quest", "q38") as Kept)
  eq(chosen(tasksOf("q38"), after.proofs, after.scope), [proxy, types].sort(), "a restored quest 38 selects its current checks, each once, and not the superseded comparison")
  need(scopes, "the scope of the proofs has its own file")

  eq(tasksOf("q38"), tasksWere, "what the parts declared and what it said stays")
  need(after.scope!.history.some(p => p.what.run === live && p.now?.code === 1), "the failed live comparison is kept as evidence")
  need(!after.proofs!.some(p => p.what.run === live), "and is no proof of the quest any more")
  eq(after.findings!.map(f => f.open), [false], "its finding asks for no repair")
  eq(after.provedCommit, undefined, "what passed before has to pass again")
  eq(reload(store.get("quest", "rest")), deferredWas, "quest 126 keeps the comparison it owes")
  govern?.(after as never)
  eq(reload(store.get("quest", "q38")), after, "asked again, nothing changes")

  // Testing, then landing: with and without a command that shows that it starts.
  const plan = collectQuestProofs(tasksOf("q38"), after.proofs, after.scope)
  eq(startFirst(plan, undefined).runWants.map(w => w.run).sort(), [proxy, types].sort(), "landing runs the same")
  eq(startFirst(plan, "bun run starts").runWants.map(w => w.run).sort(), ["bun run starts", proxy, types].sort(), "that it starts stays mandatory")
  eq(startFirst(plan, "bun run starts", true).runWants.map(w => w.run), ["bun run starts"], "and alone right before going live")
  const failing = mergeQuestProofs(plan, plan.runWants.map((w): Proof => ran(w.run!, w.run === types ? 2 : 0)), after.proofs)
  eq(failing.filter(p => p.state === "bad").map(p => p.what.run), [types], "an active failure still blocks")

  // A repair that comes later may require any check again, and no result may hide another.
  store.save("task", part("q38", 5, "repair", [{ run: live }]))
  eq(chosen(tasksOf("q38"), after.proofs, after.scope), [live, proxy, types].sort(), "a later repair's own check is active")
  // The command of the plan has an ID that a part had given its own old result.
  const retained = [{ ...ran(proxy, 1), id: "P1" }]
  const restored = collectQuestProofs(tasksOf("q38"), retained, after.scope)
  eq(new Set(restored.entries.map(e => e.id)).size, restored.entries.length, "every active check has an ID of its own")
  const mixed = mergeQuestProofs(restored, restored.runWants.map((w): Proof => ran(w.run!, w.run === proxy ? 1 : 0)), retained)
  eq(mixed.filter(p => p.state === "bad").map(p => p.what.run), [proxy], "a restored command does not hide the failure of a retained one")
  eq(after.scope!.history.find(p => p.what.run === live)?.id, "P9", "the evidence keeps the quest's ID")
  eq(["Recordings play", `${proxy} prints both transcripts`, `\`${proxy}\` passes.`].map(scopes.planCommand), [undefined, undefined, proxy], "only a command alone runs")

  // A cut that is accepted now, with no new tasks, then another one.
  const old = before("new")
  need(scopes.keepProblem(old, undefined), "the Leader has to say what stays")
  need(scopes.keepProblem(old, ["bun deploy/voice"]), "a part of a command names nothing")
  eq(scopes.keepProblem(old, [`\`${proxy}\``]), undefined, "a declared command can stay")
  eq(scopes.keepProblem(old, []), undefined, "and so can none")
  const had = [{ ...ran(live, 1), n: 2 }]
  const first = reload(scopes.cutScope({ tasks: old, keep: [proxy], tests: [`Do not run ${live} any more`], had }))
  eq(chosen(old, had, first), [proxy], "with no new tasks only what was named stays, and prose names nothing")
  eq(chosen([...old, part("new", 3, "builder", [{ run: live }])], had, first), [live, proxy].sort(), "a new part's own declaration is active")
  const second = reload(scopes.cutScope({ tasks: old, keep: [proxy], tests: [], had: [], before: first }))
  eq([chosen(old, [], second), second.history.map(p => p.what.run).sort()], [[proxy], [live, sound].sort()], "a repeated cut keeps the choice and the evidence")
  eq(chosen(old, [], reload(scopes.cutScope({ tasks: old, keep: [], tests: [], before: second }))), [], "and can leave nothing")

  // A command of the plan alone, retired by a second cut and required again by a third, keeps what it said.
  const named = reload(scopes.cutScope({ tasks: [], keep: [], tests: [proxy] }))
  const dropped = reload(scopes.cutScope({ tasks: [], keep: [], tests: [], had: [ran(proxy, 1)], before: named }))
  store.save("quest", reload({ id: "again", n: 3, project: "p", title: "again", goal: "g", state: "paused", round: 1, merges: 0, at: 1, scope: reload(scopes.cutScope({ tasks: [], keep: [], tests: [proxy], before: dropped })) } as unknown as Kept))
  const again = reload(store.get("quest", "again") as Kept).scope!
  eq([chosen([], [], again), again.history.map(p => [p.what.run, p.now?.code])], [[proxy], [[proxy, 1]]], "a reinstated check is required and its old result is still there")

  // Every command that checks the whole project can be named by a smaller plan, and is scheduled as such.
  const whole = ["bun test", "bun check", "bun run check", "bun run phone", "bun ci", "bun verify", "npm test", "pnpm verify", "yarn check", "bun deploy/check.ts", "bun run ./deploy/tests.ts", "make", "make check", "cargo test", "go test ./...", "dotnet test", "pytest", "just ci"]
  eq(whole.filter(run => scopes.planCommand(run) !== run || !checksAll(run)), [], "each is a command of the plan and a whole check")
  const three = collectQuestProofs([], [], scopes.cutScope({ tasks: [], keep: [], tests: ["bun test", "bun run phone", proxy] }))
  eq(three.runWants.map(w => w.run), ["bun test", "bun run phone", proxy], "all three are required")
  const starting = startFirst(three, "bun run starts")
  eq([starting.runWants.map(w => w.run), starting.entries.filter(e => e.after).map(e => e.what.run)], [["bun run starts", proxy], ["bun test", "bun run phone"]], "the whole checks run after delivery")

  // No cut, or an old cut whose plan names no command exactly: everything stays.
  for (const [id, more] of [["plain", {}], ["unclear", { rest: { what: ["Later. True when done: it is there."], movedFindings: [] }, events: [{ at: 1, what: "done", n: 1 }, { at: 2, what: "done", n: 2 }, { at: 3, what: "planned" }], plan: { tests: [`${proxy} prints both transcripts`] } }]] as const) {
    const q = put(id, id === "plain" ? 1 : 2, more, before(id))
    govern?.(q as never)
    const now = reload(store.get("quest", id) as Kept)
    eq([now.scope, chosen(tasksOf(id), now.proofs, now.scope)], [undefined, [live, proxy, sound].sort()], `${id}: the intended checks stay`)
  }
  // The hour cuts by itself: the old plan is not a revised one, and what it named for the moved part stays away.
  store.save("project", { id: "p", name: "p", url: "", branch: "main", rule: "any", servers: [], push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  const late = put("hour", 40, {
    state: "working", clock: { from: Date.now() - 46 * 60_000 }, events: [{ at: 1, what: "planned" }, { at: 2, what: "done", n: 1 }],
    plan: { summary: "Both ways", tests: [`\`${proxy}\``, live], risks: [], hard: 1 },
  }, [part("hour", 1, "builder", [{ run: proxy }], [ran(proxy, 0)]), { ...part("hour", 2, "builder", [{ run: live }]), state: "waiting" }])
  eq(quests.keepHour(store.get("project", "p")!, late), false, "the hour does not cut automatically by default")
  eq(tasksOf("hour").map(t => t.n), [1, 2], "and keeps the unfinished part intact")
  try {
    quests.autoCut.on = true
    eq(quests.keepHour(store.get("project", "p")!, store.get("quest", "hour") as Kept), true, "opted-in hour cut moves the unfinished part away")
  } finally {
    quests.autoCut.on = false
  }
  const cut = reload(store.get("quest", "hour") as Kept)
  need(cut.rest?.quest, "and it is the next quest")
  govern?.(cut as never)
  const next = reload(store.get("quest", "hour") as Kept)
  eq(chosen(tasksOf("hour"), next.proofs, next.scope), [proxy], "after an automatic cut and a reload only the finished part's check is required")
  // As it was stored before scopes were kept.
  store.save("quest", reload({ ...next, scope: undefined }))
  govern?.(next as never)
  const stored = reload(store.get("quest", "hour") as Kept)
  eq([stored.scope, chosen(tasksOf("hour"), stored.proofs, stored.scope)], [undefined, [proxy]], "an automatic cut of before is not read as a revised plan")

  // Saved on main, where the unfinished part's words may look like the words of a plan. Only the order of the events tells.
  const saved = (id: string, n: number, events: object[]) => put(id, n, {
    state: "working", rest: { quest: 126, what: ["Compare live: True when done: both ways were heard."], movedFindings: [] }, events,
    plan: { summary: "Both ways", tests: [`\`${proxy}\``, live], risks: [], hard: 1 },
  }, [part(id, 1, "builder", [{ run: proxy }], [ran(proxy, 0)])])
  const moved = { what: "step", step: "cut", why: "Deferred to quest 126.\nCompare live", at: 3 }
  const selected = (id: string) => {
    govern?.(store.get("quest", id) as never)
    const now = reload(store.get("quest", id) as Kept), plan = collectQuestProofs(tasksOf(id), now.proofs, now.scope)
    return [plan.runWants.map(w => w.run).sort(), startFirst(plan, undefined).runWants.map(w => w.run).sort()]
  }
  saved("byhour", 41, [{ at: 1, what: "planned" }, { at: 2, what: "done", n: 1 }, moved])
  eq(selected("byhour"), [[proxy], [proxy]], "a saved automatic cut keeps the proxy alone at testing and landing")
  saved("byplan", 42, [{ at: 1, what: "planned" }, { at: 2, what: "done", n: 1 }, moved, { at: 4, what: "on" }, { at: 5, what: "planned" }])
  eq(selected("byplan"), [[live, proxy], [live, proxy]], "a saved cut of an accepted plan takes what that plan names")

  console.log(`After a smaller cut these run: ${chosen(tasksOf("q38").filter(t => t.n < 5), after.proofs, after.scope).join(" · ")}`)
} finally {
  rmSync(root, { recursive: true, force: true })
}
process.exit(0)
