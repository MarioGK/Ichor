import assert from "node:assert/strict"
import type { ModelList } from "../../src/model-list.ts"
import { assertLiveComparison, assertLiveDeliveryRoute, judgeLiveDelivery, liveCandidates, selectLiveModel } from "../voice/live-models.ts"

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
const unrelated = "opencode/cliproxy/gemini-unlisted"
const other = { ...catalog.models[1]!, key: unrelated }
for (const entry of [{ can: false }, { can: true, until: Date.now() + 60_000 }]) {
  const blocked = { ...catalog, models: [other, { ...catalog.models[1]!, servers: [{ id: "local", ...entry }] }] }
  assert.deepEqual(liveCandidates(neon, false, true, true, blocked, flags, maker), [],
    "Neither an unavailable mapped route nor an arbitrary relay can run the sound probe")
}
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

// Strict finding 21 checks: quota limits, unknown routes, failed turns, wrong answers, and missing timings fail.
assert.equal(judgeLiveDelivery({ lang: "en", way: "sound", model: null, answer: "", wordsMs: "-", answerMs: "-" }).ok, false)
assert.equal(judgeLiveDelivery({ lang: "en", way: "sound", model: undefined, answer: "", wordsMs: "-", answerMs: "-" }).ok, false)
assert.equal(judgeLiveDelivery({ lang: "en", way: "sound", model: relay, answer: null, wordsMs: "-", answerMs: "-" }).ok, false)
assert.equal(judgeLiveDelivery({ lang: "en", way: "words", model: opus, answer: "FAILED: Workspace preparation failed", wordsMs: "500", answerMs: "1200" }).ok, false)
assert.equal(judgeLiveDelivery({ lang: "pt", way: "sound", model: relay, answer: "TIMEOUT", wordsMs: "-", answerMs: "90000" }).ok, false)
assert.equal(judgeLiveDelivery({ lang: "en", way: "sound", model: relay, answer: "", wordsMs: "-", answerMs: "1000" }).ok, false)
assert.equal(judgeLiveDelivery({ lang: "en", way: "sound", model: relay, answer: "The red boat docked at pier 10.", wordsMs: "-", answerMs: "1000" }).ok, false)
assert.equal(judgeLiveDelivery({ lang: "pt", way: "words", model: opus, answer: "O farol azul acendeu na ilha 2.", wordsMs: "500", answerMs: "1000" }).ok, false)
assert.equal(judgeLiveDelivery({ lang: "en", way: "sound", model: relay, answer: "The emerald submarine docked at pier 42.", wordsMs: "-", answerMs: "-" }).ok, false)
assert.equal(judgeLiveDelivery({ lang: "en", way: "words", model: opus, answer: "The emerald submarine docked at pier 42.", wordsMs: "-", answerMs: "1000" }).ok, false)
assert.equal(judgeLiveDelivery({ lang: "en", way: "sound", model: relay, answer: "The emerald submarine docked at pier 42.", wordsMs: "-", answerMs: "1200" }).ok, true)
assert.equal(judgeLiveDelivery({ lang: "en", way: "words", model: opus, answer: "The emerald submarine docked at pier 42.", wordsMs: "450", answerMs: "1200" }).ok, true)
assert.equal(judgeLiveDelivery({ lang: "pt", way: "sound", model: relay, answer: "O farol dourado acendeu na ilha 19.", wordsMs: "-", answerMs: "1200" }).ok, true)
assert.equal(judgeLiveDelivery({ lang: "pt", way: "words", model: opus, answer: "O farol dourado acendeu na ilha 19.", wordsMs: "450", answerMs: "1200" }).ok, true)

// Negated and contradictory answers must fail in both languages.
for (const answer of [
  "It was not emerald and not pier 42.",
  "It wasn’t emerald or pier forty-two.",
  "It was neither emerald nor pier 42.",
  "The emerald submarine did not dock at pier 42.",
  "Emerald was not mentioned, and pier 42 was not mentioned.",
  "It was emerald, not pier 42.",
  "It was emerald, not emerald, and docked at pier 42.",
  "It was non-emerald and docked at pier 42.",
]) {
  assert.equal(judgeLiveDelivery({ lang: "en", way: "sound", model: relay, answer, wordsMs: "-", answerMs: "1200" }).ok, false, answer)
}
for (const answer of [
  "Nao foi dourado nem ilha 19.",
  "Não foi dourado nem ilha 19.",
  "Não era dourada nem ilha dezanove.",
  "O farol dourado não acendeu na ilha 19.",
  "O farol era dourado mas não acendeu na ilha 19.",
  "O farol era dourado, não na ilha 19.",
  "A ilha 19 nao foi mencionada e o farol nao era dourado.",
  "Sem farol dourado e sem ilha 19.",
]) {
  assert.equal(judgeLiveDelivery({ lang: "pt", way: "sound", model: relay, answer, wordsMs: "-", answerMs: "1200" }).ok, false, answer)
}

// Positive answers with unrelated negations must continue to pass.
for (const answer of [
  "I did not use any tools. The emerald submarine docked at pier 42.",
  "The submarine was emerald, not red, and docked at pier 42.",
  "The emerald submarine docked at pier 42, not pier 43.",
  "The submarine was not red; it was emerald and docked at pier forty two.",
  "The emerald submarine docked at pier No. 42.",
]) {
  assert.equal(judgeLiveDelivery({ lang: "en", way: "sound", model: relay, answer, wordsMs: "-", answerMs: "1200" }).ok, true, answer)
}
for (const answer of [
  "Não usei nenhuma ferramenta. O farol dourado acendeu na ilha 19.",
  "O farol era dourado, não vermelho, e acendeu na ilha 19.",
  "O farol dourado acendeu na ilha 19, não na ilha 20.",
  "O farol não era vermelho, mas dourado na ilha dezenove.",
  "O farol dourado acendeu na ilha 19 sem demora.",
]) {
  assert.equal(judgeLiveDelivery({ lang: "pt", way: "words", model: opus, answer, wordsMs: "450", answerMs: "1200" }).ok, true, answer)
}

// Route validation must not throw misleading "Sent as sound" on wrong attachment or route counts.
assert.doesNotThrow(() => assertLiveDeliveryRoute({ went: [{ way: "sound", why: "Sent as sound" }], attachments: [{}] }, "sound"))
assert.doesNotThrow(() => assertLiveDeliveryRoute({ went: [{ way: "words", why: "Transcribed by the speech proxy" }], attachments: [] }, "words"))
assert.throws(
  () => assertLiveDeliveryRoute({ went: [{ way: "sound", why: "Sent as sound" }], attachments: [] }, "sound"),
  /^Error: Expected 1 attachment for sound delivery, got 0$/,
)
assert.throws(
  () => assertLiveDeliveryRoute({ went: [{ way: "sound", why: "Sent as sound" }], attachments: [{}, {}] }, "sound"),
  /^Error: Expected 1 attachment for sound delivery, got 2$/,
)
assert.throws(
  () => assertLiveDeliveryRoute({ went: [{ way: "words", why: "Transcribed by the speech proxy" }], attachments: [{}] }, "words"),
  /^Error: Expected 0 attachments for words delivery, got 1$/,
)
assert.throws(
  () => assertLiveDeliveryRoute({ went: [{ way: "sound", why: "Sent as sound" }, { way: "words", why: "Extra" }], attachments: [{}] }, "sound"),
  /^Error: Expected 1 delivery route for sound, got 2$/,
)
assert.throws(
  () => assertLiveDeliveryRoute({ went: [], attachments: [] }, "sound"),
  /^Error: Expected 1 delivery route for sound, got 0$/,
)
assert.throws(
  () => assertLiveDeliveryRoute({ went: [{ way: "words", why: "Model does not hear sound" }], attachments: [] }, "sound"),
  /^Error: Expected sound delivery route, got words: Model does not hear sound$/,
)
assert.throws(
  () => assertLiveDeliveryRoute({ went: [{ way: "sound", why: "Sent as sound" }], attachments: [{}] }, "words"),
  /^Error: Expected words delivery route, got sound: Sent as sound$/,
)
assert.throws(
  () => assertLiveDeliveryRoute({ went: [{ way: "words", why: "" }], attachments: [] }, "sound"),
  /^Error: Expected sound delivery route, got words$/,
)

assert.doesNotThrow(() => assertLiveComparison([true, true, true, true, true, true, true, true]))
assert.throws(() => assertLiveComparison([undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined]), /8 of 8 voice deliveries not proven/)
assert.throws(() => assertLiveComparison([true, true, true, true, true, true, true, false]), /1 of 8 voice deliveries not proven/)
assert.throws(() => assertLiveComparison([true, true, true, true, true, true, true, undefined]), /1 of 8 voice deliveries not proven/)
assert.throws(() => assertLiveComparison([true, true, true, true]), /4 of 8 voice deliveries not proven/)
assert.throws(() => assertLiveComparison([true, true, true, true, true, true, true, true, true]), /^Error: Expected 8 voice deliveries, got 9\. See the results above\.$/)
assert.throws(() => assertLiveComparison([true, true, true, true, true, true, true, true, false]), /^Error: Expected 8 voice deliveries, got 9 \(1 not proven\)\. See the results above\.$/)
assert.throws(() => assertLiveComparison([true, true, true, true, true, true, true, false, false]), /^Error: Expected 8 voice deliveries, got 9 \(2 not proven\)\. See the results above\.$/)
console.log("Strict 8-delivery failure check rejects quota limits, missing routes, failures, wrong answers, and missing timings.")
