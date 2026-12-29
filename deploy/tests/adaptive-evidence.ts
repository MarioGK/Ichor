/** What Auto may learn from, and how it leaves a provider with nothing left. Real store, real quota loop, invented numbers. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FAKE_QUOTA_PASS, FAKE_QUOTA_USER, startFakeQuota } from "../quota-fake.ts"
import type { Account } from "../../src/quota-member.ts"
import type { Happened, Project, Quest, Task } from "../../src/types.ts"
import { workerModels as m } from "../../src/worker-rules.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-evidence-")), fake = startFakeQuota()
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1", QUOTA_URL: fake.url, QUOTA_EVERY_MS: "1500" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
writeFileSync(join(home, "quota-login.json"), JSON.stringify({ user: FAKE_QUOTA_USER, password: FAKE_QUOTA_PASS }), { mode: 0o600 })

const now = Date.now(), MIN = 60_000, HOUR = 60 * MIN
const sonnet = "claudeAgent/claude-sonnet-5-6:medium"
let failed = 0
function check(what: string, f: () => void) {
  try { f(); console.log("ok   " + what) } catch (e) { failed++; console.log("FAIL " + what + ": " + (e instanceof Error ? e.message.split("\n").slice(0, 6).join(" ") : e)) }
}

try {
  const listing = (spec: string) => {
    const key = spec.split(":")[0]!, [driver, ...rest] = key.split("/")
    return { id: driver, driver, canRun: true, more: 0, models: [{ id: rest.join("/"), key, name: key, maker: driver, levels: ["medium"], favorite: false }] }
  }
  writeFileSync(join(home, "models.json"), JSON.stringify({ v: 1, servers: [
    { id: "one", at: now, ok: true, more: 0, providers: [m.astra, m.opus, m.flash, m.helium, sonnet].map(listing) }] }))
  const { all, remove, save, show } = await import("../../src/store.ts")
  const { adaptiveModel, forgetAdaptive, pickAdaptive, quotaSource } = await import("../../src/adaptive.ts")
  const { dispatchTask } = await import("../../src/engine/threads.ts")
  const { clearLimits } = await import("../../src/models.ts")
  const server = save("server", { id: "one", on: true, ssh: null })
  show("server", { ...server, load: { online: true, at: now, cores: 16, totalGb: 64, freeGb: 40, diskGb: 200, load1: 0 } })
  const p: Project = save("project", { id: "p", name: "Example", branch: "main", url: "https://example.invalid/p", rule: "any", servers: [], push: "ask",
    fallback: "auto", teach: [], allowed: { god: [m.opus], party: [m.flash, m.helium, m.opus] },
    models: { god: m.astra, party: m.astra, leader: m.astra, helper: m.helium, judge: m.flash } })
  const unread = quotaSource.read

  // --- Outcomes ---
  let serial = 0
  const reset = () => { for (const kind of ["task", "quest"] as const) for (const d of all(kind)) remove(kind, d.id); forgetAdaptive(); quotaSource.read = unread }
  const easy = { title: "Edit label", brief: "Update the short duration label" }
  const hard = { title: "Repair the scheduler", brief: "Resolve a race condition in the persistence layer" }
  /** One quest whose builders each finished once after five minutes. `after` are the events that followed. */
  function past(model: string, x: { quest?: Partial<Quest>; tasks?: number; minutes?: number; text?: typeof easy; after?: Happened[]; task?: Partial<Task> } = {}) {
    const id = "past-" + ++serial, start = now - 2 * HOUR + serial * 1000, end = start + (x.minutes ?? 5) * MIN
    const list = Array.from({ length: x.tasks ?? 1 }, (_, i) => i + 1)
    save("quest", { id, n: serial, project: p.id, by: "owner", title: "Past", goal: "", at: start, round: 1, state: "delivered", ended: now - HOUR,
      events: [...list.flatMap((n): Happened[] => [{ what: "begun", n, at: start, model }, { what: "done", n, at: end }]), ...(x.after ?? [])], ...x.quest } as Quest)
    for (const n of list) save("task", { id: id + "-" + n, quest: id, n, ...(x.text ?? easy), files: ["src/label.ts"], after: [], state: "done", tries: 1,
      run: { server: "one", thread: id + n, link: "", model, started: start, ended: end }, ...x.task } as Task)
  }
  const times = (n: number, f: () => void) => { for (let i = 0; i < n; i++) f() }
  const back = (extra: Partial<Happened> = {}): Happened => ({ what: "back", n: 1, at: now - 90 * MIN, cause: "fault", repairSource: "judge", why: "The label is wrong.", ...extra })
  const pickEasy = (saved: string, other: string) => { forgetAdaptive(); return adaptiveModel(p, "routine", { saved, models: [other] }).model }

  reset(); times(20, () => past(m.helium)); times(6, () => past(m.flash, { after: [back()], quest: { state: "stuck" } }))
  check("work that the Angel rejected alone counts against its builder, never as a success", () => assert.equal(pickEasy(m.flash, m.helium), m.helium))
  reset(); times(20, () => past(m.helium)); times(6, () => past(m.flash, { after: [back({ cause: "merge", repairSource: "merge" })] }))
  check("a merge conflict disputes nothing", () => assert.equal(pickEasy(m.flash, m.helium), m.flash))

  // Speed exists only for successes. A fast record without an accepted success must not attract work.
  const fast = (x: Parameters<typeof past>[1]) => { reset(); times(10, () => past(m.astra, { minutes: 40, text: hard })); times(10, () => past(m.opus, { minutes: 5, text: hard, ...x })) }
  const pickHard = () => { forgetAdaptive(); return adaptiveModel(p, "complex", { saved: m.astra, models: [m.opus] }).model }
  fast({}); check("accepted faster work attracts more", () => assert.equal(pickHard(), m.opus))
  fast({ quest: { state: "judging", ended: undefined } }); check("work still before the Angel is no success", () => assert.equal(pickHard(), m.astra))
  fast({ quest: { state: "stuck", ended: undefined } }); check("work of a stuck quest is no success", () => assert.equal(pickHard(), m.astra))
  fast({ quest: { undo: { state: "taken", at: now } } }); check("work that was taken back is no success", () => assert.equal(pickHard(), m.astra))
  fast({ tasks: 2, after: [back()] }); check("rejected shared work is no success of either builder", () => assert.equal(pickHard(), m.astra))
  fast({ task: { state: "waiting", run: undefined } }); check("a result that was opened again is no success", () => assert.equal(pickHard(), m.astra))
  fast({ quest: { state: "pushing", ended: undefined }, after: [{ what: "passed", at: now - HOUR }] }); check("work that the Angel passed is a success before delivery", () => assert.equal(pickHard(), m.opus))
  fast({ text: easy }); check("quick small edits do not make a model look fast at demanding work", () => assert.equal(pickHard(), m.astra))

  // A leader that ended without a usable plan did not succeed, whatever its thread says.
  reset()
  const led = (model: string, good: boolean) => { const at = now - HOUR + ++serial * 1000; save("quest", { id: "led-" + serial, n: serial, project: p.id, by: "owner", title: "Led", goal: "", at, round: 1, state: "delivered",
    agents: [{ thread: "led" + serial, role: "leader", server: "one", model, started: at, ended: at + MIN, state: "done" }],
    events: good ? [{ what: "planned", at: at + MIN + 1 }] : [{ what: "lost", who: "leader", at: at + MIN + 1, model, cause: "answer", why: "The Leader gave no usable plan" }] } as Quest) }
  times(10, () => led(m.astra, false)); times(10, () => led(m.opus, true))
  check("a Leader without a usable plan did not succeed", () => assert.equal(adaptiveModel(p, "leader", { saved: m.astra, models: [m.opus] }).model, m.opus))

  // --- Quota ---
  reset(); clearLimits()
  const account = (provider: Account["provider"], left: number, reset = now + 3 * HOUR): Account => ({ key: provider + left + reset, provider, now: { left, reset, hours: 5 } })
  const quota = (...accounts: Account[]) => { quotaSource.read = () => ({ at: Date.now(), accounts }) }
  const working = save("quest", { id: "work", n: 900, project: p.id, by: "owner", title: "Labels", goal: "Update the labels", at: now, state: "working", round: 1 } as Quest)
  const route = (x: Partial<Task> & Pick<Task, "title" | "brief">, project = p, q: Quest = working) => { const r = dispatchTask(project, { n: 1, after: [], files: ["src/label.ts"], ...x }, q); assert("model" in r, JSON.stringify(r)); return r.model }
  // Opus has many failures. An empty Astra account must still not be tried first.
  const failures = Array.from({ length: 20 }, (_, i) => ({ started: now - (i + 2) * HOUR, ended: now - (i + 2) * HOUR + MIN, thread: "t" + i, server: "one", model: m.opus, state: "failed", why: "The answer could not be read." }))
  save("project", { ...p, godTurns: failures } as Project); forgetAdaptive()
  quota(account("codex", 0), account("claude", 90))
  check("an exhausted God model is skipped even for one with a worse record", () => assert.deepEqual(pickAdaptive(p, "god"), { model: m.opus }))
  check("a turn does not stay on an exhausted model", () => assert.deepEqual(pickAdaptive(p, "god", {}, m.astra), { model: m.opus }))
  save("project", p); forgetAdaptive()
  check("demanding Party work skips the exhausted account at once", () => assert.equal(route(hard), m.opus))
  times(20, () => past(m.opus, { text: hard, after: [back()] })); forgetAdaptive()
  check("it is skipped even for one with a worse record", () => assert.equal(route(hard), m.opus))
  check("an empty account gives way to any allowed model, as a limit does", () => assert.equal(route(hard, { ...p, allowed: { party: [m.helium] } }), m.helium))
  forgetAdaptive()
  quota(account("antigravity", 0), account("codex", 90))
  check("small work skips the exhausted lightweight account", () => assert.equal(route({ ...easy, n: 2 }, { ...p, allowed: { party: [m.helium] } }), m.astra))
  quota(account("codex", 0), account("claude", 0))
  check("when all are exhausted the saved model is kept and nothing waits", () => { assert.deepEqual(pickAdaptive(p, "god"), { model: m.astra }); assert.equal(route(hard, { ...p, allowed: { party: [m.flash, m.opus] } }), m.astra) })
  quota(account("codex", 0), account("codex", 80), account("claude", 90))
  check("one account with room keeps the provider in use", () => assert.deepEqual(pickAdaptive(p, "god"), { model: m.astra }))
  quota(account("codex", 0, now - 1), account("claude", 90))
  check("a window that is over says nothing", () => assert.deepEqual(pickAdaptive(p, "god"), { model: m.astra }))
  quotaSource.read = () => ({ at: now - HOUR, accounts: [account("codex", 0), account("claude", 90)] })
  check("an old reading skips nobody", () => assert.deepEqual(pickAdaptive(p, "god"), { model: m.astra }))
  quota(account("codex", 0), account("claude", 90))
  check("a pin stays on its account", () => { assert.equal(route(hard, p, { ...working, own: { party: m.astra } }), m.astra); assert.deepEqual(pickAdaptive(p, "god", { own: { god: m.astra } }), { model: m.astra }) })
  check("Configured order stays in order", () => assert.equal(route(hard, { ...p, partyOrder: "configured" }), m.astra))
  check("Ask me never leaves the saved model by itself", () => assert.equal(route(hard, { ...p, fallback: "ask" }), m.astra))
  quota()
  check("small work does not move to a large model because no small one is allowed", () =>
    assert.equal(route(easy, { ...p, models: { ...p.models, party: sonnet }, allowed: { party: [m.astra] } }), sonnet))
  check("demanding work does", () => assert.equal(route(hard, { ...p, models: { ...p.models, party: sonnet }, allowed: { party: [m.astra] } }), m.astra))

  // The real loop reads the (fake) gateway by itself and Auto sees it.
  quotaSource.read = unread
  const { quotas } = await import("../../src/quota-live.ts")
  const { quotaNow } = await import("../../src/quota.ts")
  assert.equal(quotaSource.read().accounts.length, 0)
  void quotas()
  for (const end = Date.now() + 10_000; quotaSource.read().at === undefined && Date.now() < end;) await Bun.sleep(20)
  check("the quota is loaded without anybody opening a page", () => { assert(quotaSource.read().accounts.length > 0); assert.equal(quotaSource.read().at, quotaNow().at) })
} finally { rmSync(home, { recursive: true, force: true }) }
console.log(failed ? `FAIL: ${failed} wrong` : "Auto learned only from accepted work and skipped every exhausted account without waiting.")
process.exit(failed ? 1 : 0)
