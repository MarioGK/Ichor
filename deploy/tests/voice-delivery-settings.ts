/** Two fresh stores against one isolated TerraScale fixture, with the real project order. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Project } from "../../src/types.ts"
import { fakeTs } from "../fake-ts.ts"

const opus = "claudeAgent/claude-opus-5-6"
const proxy = "cliProxy/claude-opus-5-6"
const astra = "codex/gpt-astra"
const stored = { "future/voice": "audio" } as const
const initial: Project = {
  id: "shared", name: "Shared", url: "https://example.invalid/shared.git", branch: "main",
  rule: "any", servers: [], push: "ask", members: ["editor"], models: BALANCED,
  allowed: { party: [astra, proxy] }, fallback: "ask", routing: "Owner instructions",
  voiceDelivery: stored,
}
const legacy: Project = {
  ...initial, id: "other", name: "Other", members: ["another"], url: "https://example.invalid/other.git",
}
delete legacy.voiceDelivery
const both = { ...stored, [opus]: "transcript", [astra]: "audio" }
const remaining = { ...stored, [astra]: "audio" }

const phase = process.env.ICHOR_VOICE_SETTINGS_PHASE
if (!phase) {
  const ts = fakeTs()
  const home = mkdtempSync(join(tmpdir(), "ichor-voice-settings-"))
  try {
    ts.seed("project", initial)
    ts.seed("project", legacy)
    for (const step of ["write", "reset"]) {
      const child = Bun.spawn([process.execPath, import.meta.path, step], {
        env: { ICHOR_VOICE_SETTINGS_PHASE: step, PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, T3CODE_HOME: join(home, ".t3"), ...ts.env },
        stderr: "inherit", stdout: "inherit",
      })
      assert.equal(await child.exited, 0, step)
      assert.deepEqual(ts.get("project", initial.id), { ...initial, voiceDelivery: step === "write" ? both : remaining })
      assert.deepEqual(ts.get("project", legacy.id), legacy)
    }
  } finally {
    await ts.close()
    rmSync(home, { recursive: true, force: true })
  }
  console.log("Reopened Transcript only and Audio without transcription and reset only Opus. Other settings and the second workspace stayed intact.")
  process.exit(0)
}

const { get, openStore, settled } = await import("../../src/store.ts")
await openStore()
const { orders } = await import("../../src/orders/project.ts")
const { allow } = await import("../../src/allow.ts")
const { member, seen } = await import("../../src/member.ts")
const { id } = initial
const read = () => get("project", id)!
const editor = { id: "editor" }
const edit = (model: string, mode = "transcript") => ({ id, voiceDelivery: { model, mode } })
const first = edit(opus + ":high")
if (phase === "write") {
  assert.deepEqual(read(), initial)
  orders.project(first)
  assert.deepEqual(read().voiceDelivery, { ...stored, [opus]: "transcript" })
}
const { voiceDeliveryFor } = await import("../../src/voice-delivery.ts")
assert.equal(voiceDeliveryFor(read(), opus + ":low"), "transcript")
assert.equal(voiceDeliveryFor(read(), proxy), "automatic")
assert.equal(voiceDeliveryFor(read(), "future/voice"), "audio")
assert.equal(voiceDeliveryFor(get("project", legacy.id)!, opus), "automatic")

if (phase === "write") {
  const second = edit(astra + ":high", "audio")
  allow(editor, "project", second)
  assert.doesNotThrow(() => orders.project(second), "The workspace must accept Audio without transcription")
  assert.deepEqual(read().voiceDelivery, both)
  orders.project(edit(opus + ":medium"))
  orders.project(edit(proxy, "audio"))
  assert.equal(voiceDeliveryFor(read(), proxy + ":max"), "audio")
  assert.equal(voiceDeliveryFor(read(), opus), "transcript")
  orders.project(edit(proxy, "automatic"))
  for (const change of [first, second]) {
    assert.throws(() => allow(editor, "project", { ...change, id: legacy.id }))
    assert.throws(() => allow({ id: "guest" }, "project", change))
    assert.throws(() => allow(editor, "project", { ...change, routing: "change" }))
  }
  assert.throws(() => orders.project({ ...first, id: "missing" }))
  assert.throws(() => orders.project({ url: legacy.url, voiceDelivery: first.voiceDelivery }))
  assert.throws(() => orders.project({ ...first, name: "Mixed edit" }))
  assert.throws(() => orders.project({ id, models: { judge: "openrouter/deepseek/deepseek-chat" } }), /Angel/)
  for (const voiceDelivery of [
    null, undefined, [], "transcript", {}, { model: opus }, { mode: "automatic" },
    { [opus]: "transcript" }, { ...first.voiceDelivery, extra: true },
    { ...second.voiceDelivery, extra: true }, { model: "a/../b", mode: "audio" },
    ...["Audio", "audio ", "default", "", null, 1].map(mode => ({ model: opus, mode })),
    ...[null, 1, "", "opus", "/opus", "a/", "a//b", "a/../b", "a/.", "a/b:", "a/b:c:d",
      "__proto__", "a/__proto__", "constructor/a", "a/prototype", "a/b c", "a/" + "x".repeat(120)]
      .map(model => ({ model, mode: "transcript" })),
  ]) assert.throws(() => orders.project({ id, voiceDelivery }), JSON.stringify({ voiceDelivery }))
} else {
  assert.deepEqual(read(), { ...initial, voiceDelivery: both })
  assert.equal(voiceDeliveryFor(read(), astra + ":low"), "audio")
  const view = seen(editor)
  const shared = member(view, "project", read()) as Project
  assert.deepEqual(shared.voiceDelivery, both)
  assert.equal(shared.routing, undefined)
  assert.equal(member(view, "project", get("project", legacy.id)!), undefined)
  const reset = edit(opus + ":low", "automatic")
  allow(editor, "project", reset)
  orders.project(reset)
  assert.equal(voiceDeliveryFor(read(), opus + ":high"), "automatic")
  assert.equal(voiceDeliveryFor(read(), astra), "audio")
}
assert.equal(read().models.judge, FLASH_ANGEL)
assert.deepEqual(read().allowed, initial.allowed)
assert.deepEqual(read().voiceDelivery, phase === "write" ? both : remaining)
await settled()
process.exit(0)
