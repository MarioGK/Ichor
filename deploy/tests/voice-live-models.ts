import assert from "node:assert/strict"
import type { ModelList } from "../../src/model-list.ts"
import { liveCandidates, selectLiveModel } from "../voice/live-models.ts"

const neon = "antigravity/gemini-4-neon", relay = "opencode/cliproxy/gemini-4-neon-medium"
const opus = "claudeAgent/claude-opus-5-6", codex = "codex/gpt-6.3-astra"
const limited = "claudeAgent/claude-haiku-5-5"
const catalog: ModelList = {
  at: 1, servers: [{ id: "local", ok: true, at: 1, more: 0 }],
  models: [neon, relay, opus, limited, codex].map(key => ({
    key, name: key, maker: "", levels: [], star: false,
    servers: [{ id: "local", can: key !== neon, until: key === limited ? Date.now() + 60_000 : undefined }],
  })),
}
const flags = new Map([[neon, true], [opus, false]])
const maker = (key: string) => key.includes("gemini")
const sound = liveCandidates(neon, false, true, true, catalog, flags, maker)
const words = liveCandidates(opus, false, false, true, catalog, flags, maker)
assert.deepEqual(sound, [relay])
assert.deepEqual(words, [opus, codex])
assert.deepEqual(liveCandidates(neon, true, true, true, catalog, flags, maker), [neon])
const cold: ModelList = { at: 0, servers: [], models: [] }
assert.deepEqual(liveCandidates(neon, false, true, true, cold, flags, maker), [relay])
assert.deepEqual(liveCandidates(opus, false, false, true, cold, flags, maker), [opus, codex])
const probe = async (key: string) => ({ real: key === relay ? "heard" : key === codex ? "not" : "unknown" })
assert.equal(await selectLiveModel(sound, "heard", probe), relay)
assert.equal(await selectLiveModel(words, "not", probe), codex)
assert.equal(await selectLiveModel([opus], "not", probe), undefined)
assert.equal(await selectLiveModel([neon, codex], "heard", probe), undefined)
assert.equal(await selectLiveModel([relay], "not", probe), undefined)
console.log("Voice proof selects a verified relay and a verified words model, refusing unknown or mismatched probes.")
const exhausted = async () => ({ real: "unknown", why: "Model reached its limit during test" })
assert.equal(await selectLiveModel([opus], "not", exhausted), null)
assert.equal(await selectLiveModel([], "not", exhausted), undefined)
assert.equal(await selectLiveModel([opus, codex], "not", k => k === opus ? exhausted() : probe(k)), codex)
assert.equal(await selectLiveModel([opus, neon], "not", k => k === opus ? exhausted() : probe(k)), undefined)
