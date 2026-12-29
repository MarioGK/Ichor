/** Seraphim use idle allowed DeepSeek Flash capacity in Auto while keeping lead verdicts, no author self-review, stored choices and permissions intact. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept } from "../../src/engine/kept.ts"
import { API_FLASH, BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Check, Review } from "../../src/seraphim.ts"
import type { Project, Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-seraph-routing-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

let failed = 0
async function check(what: string, run: () => unknown) {
  try { await run(); console.log(`ok ${what}`) } catch (e) {
    failed++
    const msg = e instanceof Error ? e.message : String(e)
    console.log(`FAIL ${what}: ${msg.replace(/\s+/g, " ").slice(0, 260)}`)
  }
}

try {
  const now = Date.now()
  const other = "codex/gpt-6.3-astra:medium"
  const otherKey = "codex/gpt-6.3-astra"
  const flashId = FLASH_ANGEL.slice("opencode/".length)
  const apiFlashId = API_FLASH.slice("opencode/".length)
  void flashId
  void apiFlashId
  const catalogEntry = (id: string, keys: string[]) => ({
    id, at: now, ok: true, more: 0, providers: [{
      id: "opencode", driver: "opencode", canRun: true, more: 0,
      models: keys.filter(k => k.startsWith("opencode/")).map(key => ({
        id: key.slice("opencode/".length), key, name: key, maker: "DeepSeek", levels: [], favorite: false,
      })),
    }, {
      id: "codex", driver: "codex", canRun: true, more: 0,
      models: keys.includes(otherKey) ? [{ id: "gpt-6.3-astra", key: otherKey, name: "Astra", maker: "OpenAI", levels: ["medium"], favorite: false }] : [],
    }],
  })
  writeFileSync(join(home, "models.json"), JSON.stringify({
    v: 1,
    servers: [
      catalogEntry("worker", [FLASH_ANGEL, API_FLASH, otherKey]),
      catalogEntry("beta-gods", [FLASH_ANGEL, API_FLASH, otherKey]),
      catalogEntry("a37-rented", [FLASH_ANGEL, API_FLASH, otherKey]),
    ],
  }))

  await import("../../src/quests.ts")
  const { get, remove, save } = await import("../../src/store.ts")
  const { clearLimits, spent } = await import("../../src/models.ts")
  const { overloaded, clearCapacity } = await import("../../src/model-capacity.ts")
  const { quotaSource, forgetAdaptive } = await import("../../src/adaptive.ts")
  const { byAgent, crowd } = await import("../../src/servers.ts")
  const { routeAngel } = await import("../../src/task-routing.ts")
  const { reviewKey, stepReview, stopReview } = await import("../../src/engine/seraphim.ts")
  const { builtWith } = await import("../../src/engine/threads.ts")

  const makeLoad = (freeGb = 16, totalGb = 32) => ({ at: Date.now(), online: true, cores: 8, load1: 0, freeGb, totalGb, diskGb: 100 })
  const baseWorker: Server = { id: "worker", on: true, ssh: "worker", load: makeLoad() }
  const baseBeta: Server = { id: "beta-gods", on: true, only: "gods", ssh: "beta-gods", load: makeLoad() }
  const baseRented: Server = {
    id: "a37-rented", on: true, ssh: "rented.invalid", load: makeLoad(),
    rented: { instance: "a37-rented", project: "proj", made: now, state: "awake", shop: true, answers: { [FLASH_ANGEL]: now, [API_FLASH]: now, [other]: now } },
  }

  let permissions: Record<string, Record<string, "enabled" | "disabled">> = {}
  const starts: { server: string; model: string; branch: string; message: string }[] = []
  const { groupOf } = await import("../../src/groups.ts")
  const grouped = new Map<string, unknown>()
  byAgent.run = async (s, script, env, input) => {
    assert.notEqual(s.id, baseRented.id, "Rented machines must never host Seraphim.")
    if (script.includes("t3_thread_group")) {
      const req = JSON.parse(input)
      grouped.set(s.id + "/" + req.threadId, req.group)
      return { ok: true, out: '@ichor-mcp-ok {"ok":true}', err: "" }
    }
    if (env.INSTANCE) return { ok: true, out: permissions[s.id]?.[env.INSTANCE] ?? "enabled", err: "" }
    if (script.includes("thread list")) return { ok: true, out: "[]", err: "" }
    if (script.includes("thread show")) return { ok: true, out: JSON.stringify({ thread: { link: "fake-link" } }), err: "" }
    if (script.includes("thread stop") || script.includes("thread settle") || script.includes("thread retire")) return { ok: true, out: "", err: "" }
    if (script.includes("thread start")) {
      const fullModel = env.OPTIONS ? (() => {
        try {
          const opts = JSON.parse(env.OPTIONS)
          const level = opts?.reasoningEffort ?? opts?.effort ?? opts?.variant ?? opts?.thought_level
          return level ? `${env.PROVIDER}/${env.MODEL}:${level}` : `${env.PROVIDER}/${env.MODEL}`
        } catch { return `${env.PROVIDER}/${env.MODEL}` }
      })() : `${env.PROVIDER}/${env.MODEL}`
      starts.push({ server: s.id, model: fullModel, branch: env.BRANCH ?? "", message: env.MESSAGE ?? "" })
      return { ok: true, out: JSON.stringify({ threadId: `seraph-${starts.length}` }), err: "" }
    }
    return { ok: true, out: "", err: "" }
  }

  const commit = "a".repeat(40)
  const checkItem = (): Check => ({
    id: "S1", kind: "risk", what: "saved data", wishes: [], areas: ["data"], files: ["src/store.ts"],
    weight: 100, state: "waiting", tries: 0,
  })
  const baseProject = (over: Partial<Project> = {}): Project => ({
    id: "proj", name: "Shop", url: "https://example.invalid/shop", branch: "main", push: "ask",
    rule: "any", servers: [], fallback: "auto", partyOrder: "auto",
    models: { ...BALANCED, judge: other, party: FLASH_ANGEL },
    allowed: { judge: [FLASH_ANGEL] },
    ...over,
  })

  let seq = 0
  async function runOnce(pOver: Partial<Project> = {}, qOver: Partial<Kept> = {}, taskModel?: { model: string; role?: "builder" | "scout" }, servers?: { worker?: Server; beta?: Server; rented?: Server }) {
    clearLimits()
    clearCapacity()
    forgetAdaptive()
    quotaSource.read = () => ({ accounts: [] })
    permissions = {}
    starts.length = 0
    const qid = `q-${++seq}`
    const tid = `t-${seq}`
    const p = save("project", baseProject(pOver))
    save("server", servers?.worker ?? { ...baseWorker, load: makeLoad() })
    save("server", servers?.beta ?? { ...baseBeta, load: makeLoad() })
    save("server", servers?.rented ?? { ...baseRented, load: makeLoad() })
    if (taskModel) {
      save("task", {
        id: tid, quest: qid, n: 1, title: "Change store", brief: "Update store", role: taskModel.role ?? "builder",
        after: [], state: "done", tries: 0, run: { server: "worker", thread: `bt-${seq}`, model: taskModel.model, link: "", started: now, ended: now },
      } as never)
    }
    const qBase: Kept = {
      id: qid, n: 9 + seq, project: p.id, at: now, title: "Store check", goal: "Keep data safe.",
      state: "judging", round: 1, commit, provedCommit: commit,
      judge: { server: "beta-gods", thread: `lead-${seq}`, model: other, link: "", started: now },
      ...qOver,
    }
    const key = reviewKey(p, qBase)!
    const review: Review = {
      key, commit, round: 1, mine: [1], first: 100, started: now, files: 1, lines: 20,
      checks: [checkItem()],
    }
    grouped.clear()
    const q = save("quest", { ...qBase, review } as Kept) as Kept
    await stepReview(q.id)
    // `dispatch` fires `begin()` without awaiting inside `stepReview`; wait briefly for the async start to settle.
    for (let i = 0; i < 40; i++) {
      const cur = get("quest", q.id) as Kept | undefined
      if (cur?.review?.checks[0]?.state === "busy" || starts.length > 0) break
      await Bun.sleep(15)
    }
    await Bun.sleep(30)
    const after = get("quest", q.id) as Kept
    const launched = [...starts]
    for (const [i, start] of launched.entries())
      assert.deepEqual(grouped.get(start.server + "/seraph-" + (i + 1)), groupOf(q), "Seraph shares its quest group")
    const leadChoice = routeAngel(p, after, builtWith(after.id))
    stopReview(after)
    if (after.judge && !after.judge.ended) save("quest", { ...get("quest", q.id)!, judge: { ...after.judge, ended: Date.now() } } as Kept)
    remove("quest", q.id)
    remove("task", tid)
    assert.equal(crowd("worker").agents, 0, "worker reservation leaked")
    assert.equal(crowd("beta-gods").agents, 0, "beta-gods reservation leaked")
    return { after, launched, leadChoice }
  }

  await check("Auto uses idle allowed Flash for Seraph while lead Angel keeps stored model", async () => {
    const { after, launched, leadChoice } = await runOnce()
    assert.deepEqual(leadChoice, { model: other })
    assert.equal(launched.length, 1, `expected 1 launch, got ${launched.length}`)
    assert.equal(launched[0]!.model, FLASH_ANGEL, `expected ${FLASH_ANGEL}, got ${launched[0]!.model}`)
    assert.equal(launched[0]!.server, "worker")
    assert.equal(after.review?.checks[0]?.run?.model, FLASH_ANGEL)
    assert.ok(after.review?.checks[0]?.run?.branch?.includes("-judge-flash-"))
  })

  await check("Auto prefers next idle allowed Flash route when primary Flash is limited", async () => {
    clearLimits()
    const { launched, leadChoice } = await runOnce(
      { models: { ...BALANCED, judge: FLASH_ANGEL }, allowed: { judge: [other, API_FLASH] } },
      {},
    )
    // Sanity check before limiting.
    assert.equal(launched[0]?.model, FLASH_ANGEL)
    clearLimits()
    starts.length = 0
    const qid = `q-${++seq}`
    const p = save("project", baseProject({ models: { ...BALANCED, judge: FLASH_ANGEL }, allowed: { judge: [other, API_FLASH] } }))
    save("server", { ...baseWorker, load: makeLoad() })
    save("server", { ...baseBeta, load: makeLoad() })
    const qBase: Kept = { id: qid, n: 9 + seq, project: p.id, at: now, title: "Store check", goal: "Keep data safe.", state: "judging", round: 1, commit, provedCommit: commit }
    const key = reviewKey(p, qBase)!
    save("quest", { ...qBase, review: { key, commit, round: 1, mine: [1], first: 100, started: now, files: 1, lines: 20, checks: [checkItem()] } } as Kept)
    spent(FLASH_ANGEL, "try again in 10 minutes")
    assert.deepEqual(routeAngel(p, qBase, []), { model: other }, "lead Angel keeps saved fallback order")
    await stepReview(qid)
    for (let i = 0; i < 40; i++) {
      if ((get("quest", qid) as Kept | undefined)?.review?.checks[0]?.state === "busy") break
      await Bun.sleep(15)
    }
    const launchedModel = (get("quest", qid) as Kept | undefined)?.review?.checks[0]?.run?.model
    stopReview(get("quest", qid) as Kept)
    remove("quest", qid)
    assert.equal(starts.length, 1)
    assert.equal(launchedModel, API_FLASH, `expected ${API_FLASH}, got ${launchedModel}`)
    assert.ok("model" in leadChoice)
  })

  await check("Auto skips Flash at capacity and uses non-author fallback", async () => {
    clearLimits()
    clearCapacity()
    starts.length = 0
    const qid = `q-${++seq}`
    const p = save("project", baseProject())
    save("server", { ...baseWorker, load: makeLoad() })
    save("server", { ...baseBeta, load: makeLoad() })
    const qBase: Kept = { id: qid, n: 9 + seq, project: p.id, at: now, title: "Store check", goal: "Keep data safe.", state: "judging", round: 1, commit, provedCommit: commit }
    const key = reviewKey(p, qBase)!
    save("quest", { ...qBase, review: { key, commit, round: 1, mine: [1], first: 100, started: now, files: 1, lines: 20, checks: [checkItem()] } } as Kept)
    overloaded(FLASH_ANGEL)
    await stepReview(qid)
    for (let i = 0; i < 40; i++) {
      if ((get("quest", qid) as Kept | undefined)?.review?.checks[0]?.state === "busy") break
      await Bun.sleep(15)
    }
    const launchedModel = (get("quest", qid) as Kept | undefined)?.review?.checks[0]?.run?.model
    stopReview(get("quest", qid) as Kept)
    remove("quest", qid)
    assert.equal(starts.length, 1)
    assert.equal(launchedModel, other)
  })

  await check("no author self-review: Flash builder blocks Flash routes, Flash scout does not", async () => {
    const byFlash = await runOnce({}, {}, { model: FLASH_ANGEL, role: "builder" })
    assert.equal(byFlash.after.review?.checks[0]?.run?.model, other)

    const byApiFlash = await runOnce({}, {}, { model: API_FLASH, role: "builder" })
    assert.equal(byApiFlash.after.review?.checks[0]?.run?.model, other)

    const byScout = await runOnce({}, {}, { model: FLASH_ANGEL, role: "scout" })
    assert.equal(byScout.after.review?.checks[0]?.run?.model, FLASH_ANGEL)

    const byCodex = await runOnce({}, {}, { model: other, role: "builder" })
    assert.equal(byCodex.after.review?.checks[0]?.run?.model, FLASH_ANGEL)
  })

  await check("stored choices stay intact outside Auto or under overrides", async () => {
    assert.equal((await runOnce({ fallback: "ask" })).after.review?.checks[0]?.run?.model, other)
    assert.equal((await runOnce({ partyOrder: "configured" })).after.review?.checks[0]?.run?.model, other)
    assert.equal((await runOnce({}, { own: { judge: other } })).after.review?.checks[0]?.run?.model, other)
    assert.equal((await runOnce({}, { instead: { judge: other } })).after.review?.checks[0]?.run?.model, other)
    // Never borrow Flash from Party when judge does not allow it.
    assert.equal((await runOnce({ allowed: { judge: [] }, models: { ...BALANCED, judge: other, party: FLASH_ANGEL } })).after.review?.checks[0]?.run?.model, other)
    // Audio-only voice delivery route is never switched away from or switched onto.
    assert.equal((await runOnce({ voiceDelivery: { [otherKey]: "audio" } })).after.review?.checks[0]?.run?.model, other)
    assert.equal((await runOnce({ voiceDelivery: { [FLASH_ANGEL]: "audio" } })).after.review?.checks[0]?.run?.model, other)
  })

  await check("disabled Flash provider falls back to enabled stored Angel model", async () => {
    clearLimits()
    clearCapacity()
    forgetAdaptive()
    permissions = { worker: { opencode: "disabled", codex: "enabled" }, "beta-gods": { opencode: "disabled", codex: "enabled" } }
    starts.length = 0
    const qid = `q-${++seq}`
    const p = save("project", baseProject())
    save("server", { ...baseWorker, load: makeLoad() })
    save("server", { ...baseBeta, load: makeLoad() })
    const qBase: Kept = { id: qid, n: 9 + seq, project: p.id, at: now, title: "Store check", goal: "Keep data safe.", state: "judging", round: 1, commit, provedCommit: commit }
    const key = reviewKey(p, qBase)!
    save("quest", { ...qBase, review: { key, commit, round: 1, mine: [1], first: 100, started: now, files: 1, lines: 20, checks: [checkItem()] } } as Kept)
    await stepReview(qid)
    for (let i = 0; i < 40; i++) {
      if ((get("quest", qid) as Kept | undefined)?.review?.checks[0]?.state === "busy") break
      await Bun.sleep(15)
    }
    const launchedModel = (get("quest", qid) as Kept | undefined)?.review?.checks[0]?.run?.model
    stopReview(get("quest", qid) as Kept)
    remove("quest", qid)
    assert.equal(starts.length, 1)
    assert.equal(launchedModel, other)
  })

  await check("spare-room edge: 1 slot left refuses Seraph; 2 slots left starts Flash without self-cancelling", async () => {
    // 3.2 GB host reserve, 0.6 GB per agent => 4.0 GB free = 1 slot (fails spare), 4.6 GB free = 2 slots (passes spare).
    const oneSlot = await runOnce({}, {}, undefined, {
      worker: { ...baseWorker, load: makeLoad(4.0, 16) },
      beta: { ...baseBeta, on: false, load: makeLoad(0, 16) },
    })
    assert.equal(oneSlot.launched.length, 0, "Seraph must not steal the last slot")

    const twoSlots = await runOnce({}, {}, undefined, {
      worker: { ...baseWorker, load: makeLoad(4.6, 16) },
      beta: { ...baseBeta, on: false, load: makeLoad(0, 16) },
    })
    assert.equal(twoSlots.launched.length, 1, "Seraph must start on the 2-slot server without self-cancelling")
    assert.equal(twoSlots.launched[0]!.model, FLASH_ANGEL)
    assert.equal(twoSlots.launched[0]!.server, "worker")
  })
} finally {
  rmSync(home, { recursive: true, force: true })
}

if (failed) {
  console.log(`Failed: ${failed}`)
  process.exit(1)
}
console.log("Seraph routing verified.")
process.exit(0)
