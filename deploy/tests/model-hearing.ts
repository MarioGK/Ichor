/**
 * Focused synthetic tests for owner-triggered hearing checks and truthful per-server model sound metadata:
 * - Truthful aggregation across servers (all heard vs mixed heard/not vs heard/unknown vs stale version/age vs t3 flag).
 * - Synthetic disabled-provider rows (`listed: false, can: false`) never downgrade another server's sound status.
 * - Member privacy: `modelsFor(member)` recomputes `model.sound` using only visible servers.
 * - Owner DeepSeek rented offers: flipping `can` to false recomputes `model.sound` without mutating `wished`.
 * - Owner-only `model.hear` validation, `ICHOR_EMPTY` refusal, no `wished` mutation on rented servers,
 *   targeted `{ model, server }`, and sequential all-eligible `{ model }` via a fake `t3` module (zero real calls).
 */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const root = process.env.ICHOR_MODEL_HEARING_TEST_ROOT
if (!root) {
  const tmp = mkdtempSync("/tmp/ichor-model-hearing-")
  try {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: {
        PATH: process.env.PATH!,
        HOME: tmp,
        ICHOR_HOME: tmp,
        T3CODE_HOME: join(tmp, "t3"),
        ICHOR_TEST: "1",
        ICHOR_MODEL_HEARING_TEST_ROOT: tmp,
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    const code = await child.exited
    assert.equal(code, 0)
    // Confirm no background hearing loop is registered in src/main.ts.
    assert.doesNotMatch(readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8"), /\bwatchHearing\b/)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
  process.exit(0)
}

const model = "antigravity/gemini-4-neon"
const deepseek = "opencode/cliproxy/deepseek-v4"
const now = Date.now()
const THIRTY_ONE_DAYS_MS = 31 * 86_400_000

// Write synthetic catalog snapshot before importing catalog.ts.
writeFileSync(join(root, "models.json"), JSON.stringify({
  v: 1,
  servers: [
    {
      id: "alpha",
      at: now,
      ok: true,
      more: 0,
      providers: [
        {
          id: "antigravity",
          driver: "antigravity",
          canRun: true,
          more: 0,
          models: [{ id: "gemini-4-neon", key: model, maker: "Google", name: "Gemini 4 Neon", levels: ["low", "high"], favorite: true }],
        },
        {
          id: "opencode",
          driver: "opencode",
          canRun: true,
          more: 0,
          models: [{ id: "cliproxy/deepseek-v4", key: deepseek, maker: "DeepSeek", name: "DeepSeek V4", levels: [], favorite: false }],
        },
      ],
    },
    {
      id: "east",
      at: now,
      ok: true,
      more: 0,
      providers: [
        {
          id: "antigravity",
          driver: "antigravity",
          canRun: true,
          more: 0,
          models: [{ id: "gemini-4-neon", key: model, maker: "Google", name: "Gemini 4 Neon", levels: ["low", "high"], favorite: true }],
        },
      ],
    },
    {
      id: "gamma",
      at: now,
      ok: true,
      more: 0,
      providers: [
        // Disabled provider with empty model list -> synthetic row (listed: false, can: false).
        { id: "antigravity", driver: "antigravity", canRun: false, why: "Not signed in", more: 0, models: [] },
      ],
    },
    {
      id: "rental",
      at: now,
      ok: true,
      more: 0,
      providers: [
        {
          id: "opencode",
          driver: "opencode",
          canRun: true,
          more: 0,
          models: [{ id: "cliproxy/deepseek-v4", key: deepseek, maker: "DeepSeek", name: "DeepSeek V4", levels: [], favorite: false }],
        },
      ],
    },
  ],
}))

// Mock t3 and servers before importing hearing/orders so zero real processes or network calls run.
const probeCalls: Array<{ server: string; model: string }> = []
const probeAnswers = new Map<string, { state: "done" | "failed"; text: string; why?: string }>()
let seq = 0

const realServers = await import("../../src/servers.ts")
mock.module("../../src/servers.ts", () => ({
  ...realServers,
  run: async (_s: unknown, _script: string, _env: Record<string, string>, _input: string) => ({
    ok: true,
    out: "@probe_path /synthetic/probe.wav\n",
    err: "",
  }),
  running: () => [],
}))

mock.module("../../src/t3.ts", () => ({
  cli: async () => ({ ok: false, out: "", err: "unused in synthetic test" }),
  startScratch: async (s: { id: string }, opts: { model: string }) => {
    probeCalls.push({ server: s.id, model: opts.model })
    const thread = `synth-${++seq}`
    return { server: s.id, thread, link: `mcp:${thread}`, model: opts.model, started: Date.now() }
  },
  look: async (r: { server: string; model: string; link: string }) => {
    const ans = probeAnswers.get(`${r.server} ${r.model}`) ?? { state: "done" as const, text: "I cannot hear audio." }
    return { state: ans.state, text: ans.text, link: r.link, ...(ans.why && { why: ans.why }) }
  },
  settle: async () => {},
}))

const { openStore, save } = await import("../../src/store.ts")
const { getHearing, setHearingRecord, soundSummary } = await import("../../src/hearing.ts")
const { modelList } = await import("../../src/catalog.ts")
const { modelsFor } = await import("../../src/model-view.ts")
const { orders } = await import("../../src/orders/model.ts")
const { wished } = await import("../../src/rent-models.ts")
const { BALANCED } = await import("../../src/model-sets.ts")

await openStore()

save("project", {
  id: "shared-proj", name: "Shared", url: "", branch: "main", rule: "any", servers: [],
  push: "ask", models: BALANCED, members: ["member"],
})
save("project", {
  id: "private-proj", name: "Private", url: "", branch: "main", rule: "any", servers: [],
  push: "ask", models: BALANCED, members: [],
})
save("server", {
  id: "alpha", ssh: "alpha", on: true,
  load: { at: now, online: true, cores: 4, load1: 0.1, freeGb: 8, totalGb: 16, diskGb: 50 },
  rented: undefined,
})
save("server", {
  id: "east", ssh: "east", on: true,
  load: { at: now, online: true, cores: 4, load1: 0.1, freeGb: 8, totalGb: 16, diskGb: 50 },
})
save("server", {
  id: "gamma", ssh: "gamma", on: true,
  load: { at: now, online: true, cores: 4, load1: 0.1, freeGb: 8, totalGb: 16, diskGb: 50 },
})
save("server", {
  id: "rental", ssh: "rental", on: true,
  load: { at: now, online: true, cores: 4, load1: 0.1, freeGb: 8, totalGb: 16, diskGb: 50 },
  rented: { instance: "priv-inst", state: "awake", made: now, project: "private-proj" },
})

const ownerMe = { id: "owner", owner: true, session: "s-owner" }
const memberMe = { id: "member", owner: false, session: "s-member" }

// 1. Truthful soundSummary matrix.
assert.equal(soundSummary(model, []).way, "words")
assert.equal(soundSummary(model, []).real, "unknown")

// alpha heard, east untested -> must NOT claim way="sound".
setHearingRecord("alpha", model, { real: "heard", t3: true, at: now - 1000, ms: 200 }, "1.0.0")
const heardAndUntested = soundSummary(model, ["alpha", "east"], now)
assert.equal(heardAndUntested.way, "words")
assert.equal(heardAndUntested.real, "unknown")
assert.equal(heardAndUntested.why, "Not tested on every server yet")
assert.equal(heardAndUntested.t3, undefined)

// alpha heard, east not -> must report words/not, not heard.
setHearingRecord("east", model, { real: "not", t3: false, at: now - 500, ms: 300 }, "1.0.0")
const heardAndNot = soundSummary(model, ["alpha", "east"], now)
assert.equal(heardAndNot.way, "words")
assert.equal(heardAndNot.real, "not")
assert.equal(heardAndNot.why, "Did not hear on every server")
assert.equal(heardAndNot.at, now - 500)
assert.equal(heardAndNot.ms, 300)
assert.equal(heardAndNot.t3, undefined)

// both not -> all-not wording, t3=false.
setHearingRecord("alpha", model, { real: "not", t3: false, at: now - 800, ms: 210 }, "1.0.0")
const allNot = soundSummary(model, ["alpha", "east"], now)
assert.equal(allNot.way, "words")
assert.equal(allNot.real, "not")
assert.equal(allNot.why, "Did not hear the test recording")
assert.equal(allNot.t3, false)

// both heard -> sound/heard with newest timestamp and t3=true.
setHearingRecord("alpha", model, { real: "heard", t3: true, at: now - 400, ms: 180 }, "1.0.0")
setHearingRecord("east", model, { real: "heard", t3: true, at: now - 100, ms: 220 }, "1.0.0")
const allHeard = soundSummary(model, ["alpha", "east"], now)
assert.equal(allHeard.way, "sound")
assert.equal(allHeard.real, "heard")
assert.equal(allHeard.why, "Hears sound directly")
assert.equal(allHeard.at, now - 100)
assert.equal(allHeard.ms, 220)
assert.equal(allHeard.t3, true)

// Synthetic disabled-provider row (gamma: listed=false, can=false) must NOT downgrade alpha+east.
const cat = modelList(now)
const geminiRow = cat.models.find(m => m.key === model)!
assert.equal(geminiRow.servers.find(s => s.id === "gamma")?.listed, false)
assert.equal(geminiRow.sound?.way, "sound")
assert.equal(geminiRow.sound?.real, "heard")

// Stale t3Version invalidates stored heard record.
setHearingRecord("alpha", model, { real: "heard", t3: true, at: now - 100, t3Version: "0.9.0" }, "1.0.0")
assert.equal(soundSummary(model, ["alpha"], now).way, "words")
assert.equal(soundSummary(model, ["alpha"], now).real, "unknown")

// Stale age (>= 30 days) invalidates stored heard record.
setHearingRecord("alpha", model, { real: "heard", t3: true, at: now - THIRTY_ONE_DAYS_MS, t3Version: "1.0.0" }, "1.0.0")
assert.equal(soundSummary(model, ["alpha"], now).way, "words")
assert.equal(soundSummary(model, ["alpha"], now).real, "unknown")

// 2. Member privacy: hidden server evidence must never leak into member's model.sound.
// Make alpha hidden (rented for private-proj) temporarily while east is visible (shared).
save("server", {
  id: "alpha", ssh: "alpha", on: true,
  load: { at: now, online: true, cores: 4, load1: 0.1, freeGb: 8, totalGb: 16, diskGb: 50 },
  rented: { instance: "priv-alpha", state: "awake", made: now, project: "private-proj", answers: { [model]: now } },
})
setHearingRecord("alpha", model, { real: "not", t3: false, at: now - 200, ms: 999, t3Version: "1.0.0" }, "1.0.0")
setHearingRecord("east", model, { real: "heard", t3: true, at: now - 50, ms: 123, t3Version: "1.0.0" }, "1.0.0")

const ownerView = modelsFor(ownerMe)!
const memberView = modelsFor(memberMe)!
assert.equal(modelsFor({ id: "guest", owner: false }), undefined)
const ownerGemini = ownerView.models.find(m => m.key === model)!
const memberGemini = memberView.models.find(m => m.key === model)!
assert.equal(ownerGemini.sound?.way, "words")
assert.equal(ownerGemini.sound?.real, "not")
assert.equal(ownerGemini.sound?.at, now - 200)
assert.equal(memberGemini.servers.map(s => s.id).join(","), "east,gamma")
assert.equal(memberGemini.servers.find(s => s.id === "gamma")?.listed, false)
assert.equal(memberGemini.sound?.way, "sound")
assert.equal(memberGemini.sound?.real, "heard")
assert.equal(memberGemini.sound?.at, now - 50)
assert.equal(memberGemini.sound?.ms, 123)
assert.equal(memberGemini.sound?.t3, true)

// Flip: hidden alpha is heard, visible east is untested -> member sees pure untested (no alpha metadata).
setHearingRecord("alpha", model, { real: "heard", t3: true, at: now - 10, ms: 444, t3Version: "1.0.0" }, "1.0.0")
setHearingRecord("east", model, { real: "unknown" }, "1.0.0")
const memberUntested = modelsFor(memberMe)!.models.find(m => m.key === model)!
assert.equal(memberUntested.sound?.way, "words")
assert.equal(memberUntested.sound?.real, "unknown")
assert.equal(memberUntested.sound?.why, "Not tested for sound yet")
assert.equal(memberUntested.sound?.at, undefined)
assert.equal(memberUntested.sound?.ms, undefined)
assert.equal(memberUntested.sound?.t3, undefined)

// 3. Owner DeepSeek rented offer: untried rental flipped to can=false recomputes sound & never mutates wished.
save("server", {
  id: "alpha", ssh: "alpha", on: true,
  load: { at: now, online: true, cores: 4, load1: 0.1, freeGb: 8, totalGb: 16, diskGb: 50 },
})
setHearingRecord("alpha", deepseek, { real: "heard", t3: true, at: now - 20, ms: 150 }, "1.0.0")
setHearingRecord("rental", deepseek, { real: "not", t3: false, at: now - 10, ms: 250 }, "1.0.0")
wished.clear()
const ownerDeepSeek = modelsFor(ownerMe)!.models.find(m => m.key === deepseek)!
assert.equal(ownerDeepSeek.servers.find(s => s.id === "rental")?.can, false)
assert.equal(ownerDeepSeek.sound?.way, "sound")
assert.equal(ownerDeepSeek.sound?.real, "heard")
assert.equal(wished.size, 0, "modelsFor must never queue rental probes")

// 4. Owner-triggered model.hear order + validation + no rented wished mutation.
await assert.rejects(
  async () => await orders["model.hear"]!({ model }, memberMe, undefined),
  /Only the owner can do that/,
)
await assert.rejects(
  async () => await orders["model.hear"]!({ model: "bad-key" }, ownerMe, undefined),
  /provider\/model/,
)
await assert.rejects(
  async () => await orders["model.hear"]!({ model, server: "../bad" }, ownerMe, undefined),
  /That is no server/,
)
await assert.rejects(
  async () => await orders["model.hear"]!({ model: deepseek, server: "rental" }, ownerMe, undefined),
  /cannot check this model/,
)
assert.equal(wished.size, 0, "model.hear eligibility check must never queue rental probes")

// ICHOR_EMPTY blocks probes.
process.env.ICHOR_EMPTY = "1"
await assert.rejects(
  async () => await orders["model.hear"]!({ model }, ownerMe, undefined),
  /empty mode/,
)
delete process.env.ICHOR_EMPTY
assert.equal(probeCalls.length, 0)

// Targeted retry checks only east, overriding east's retryAfter without touching alpha.
setHearingRecord("alpha", model, { real: "not", at: now - 500, t3Version: "1.0.0" }, "1.0.0")
setHearingRecord("east", model, { real: "unknown", retryAfter: now + 60 * 60_000, t3Version: "1.0.0" }, "1.0.0")
probeAnswers.set(`east ${model}`, { state: "done", text: "Copper pelicans juggle seven velvet compasses." })
await orders["model.hear"]!({ model, server: "east" }, ownerMe, undefined)
assert.deepEqual(probeCalls, [{ server: "east", model }])
assert.equal(getHearing("east", model)?.real, "heard")
assert.equal(getHearing("alpha", model)?.real, "not")

// Untargeted retry checks all eligible online servers (alpha and east) sequentially.
probeCalls.length = 0
probeAnswers.set(`alpha ${model}`, { state: "done", text: "Copper pelicans juggle seven velvet compasses." })
probeAnswers.set(`east ${model}`, { state: "done", text: "Copper pelicans juggle seven velvet compasses." })
await orders["model.hear"]!({ model }, ownerMe, undefined)
assert.deepEqual(probeCalls, [
  { server: "alpha", model },
  { server: "east", model },
])
assert.equal(getHearing("alpha", model)?.real, "heard")
assert.equal(getHearing("east", model)?.real, "heard")
assert.equal(modelsFor(ownerMe)!.models.find(m => m.key === model)?.sound?.way, "sound")

console.log("model-hearing: ok")
