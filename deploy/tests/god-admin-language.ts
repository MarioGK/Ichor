import assert from "node:assert/strict"
import type { Change, Context } from "../../src/capabilities/types.ts"
import { adminFixture } from "../admin-fixture.ts"

const f = await adminFixture()
const { adminPlan, adminRequest, requestedChanges } = await import("../../src/god/admin-intent.ts")
const { catalogFor } = await import("../../src/admin/mcp-catalog.ts")
const { writers } = await import("../../src/admin/writers.ts")
const { openAdminSocket, closeAdminSocket } = await import("../../src/admin/origin.ts")
const socket = {}
openAdminSocket(socket, f.member)
const owner = f.context()
const { context } = await import("../../src/capabilities/access.ts")
const member = context(f.member, { project: f.sharedProject.id, audience: "private" }, socket)
const route = "codex/gpt-6.3-astra"
const start = { id: "setting.ichor.notifications.from", value: "23:10" }
const end = { id: "setting.ichor.notifications.to", value: "06:30" }
const docs = { id: "docs", name: "Docs", url: "https://example.org/docs.git", branch: "Main" }
const cases: [Change[], string, string][] = [
  [[{ id: "setting.ichor.voice.words", value: "OpenTofu" }],
    "Add OpenTofu to my voice dictionary", "Remember “OpenTofu” for dictation"],
  [[{ id: "setting.god.models.party", value: route }],
    "Set the Party model to codex/gpt-6.3-astra", "Change the model for the Party to codex/gpt-6.3-astra"],
  [[{ id: "setting.god.models.judge", value: route }],
    "Set the Angel model to codex/gpt-6.3-astra", "Choose the Angel model route as codex/gpt-6.3-astra"],
  [[{ id: "setting.god.models.god", value: route + ":high" }],
    "Set the God model to codex/gpt-6.3-astra with high effort", "Change the God model to codex/gpt-6.3-astra:high"],
  [[{ id: "setting.god.models.leader", value: route }],
    "Switch the Leader model to codex/gpt-6.3-astra", "Set the model for Leader to codex/gpt-6.3-astra"],
  [[{ id: "setting.god.models.helper", value: route }],
    "Choose the Helper model as codex/gpt-6.3-astra", "Change the model for the Helper to codex/gpt-6.3-astra"],
  [[{ id: "setting.god.models.sets", value: "balanced" }],
    "Set the model preset to Balanced", "Change the model set to balanced"],
  [[{ id: "setting.god.models.voiceDelivery", value: { model: route, mode: "automatic" } }],
    "Set voice delivery for codex/gpt-6.3-astra to automatic", "Change voice delivery to automatic for codex/gpt-6.3-astra"],
  [[{ id: "setting.god.models.fallback", value: null }],
    "Set fallback to Only with a rule", "Change model fallback to Only with a rule in this workspace"],
  [[{ id: "setting.god.models.fallback", value: "ask" }],
    "Stop switching models when I run out of quota", "Switch fallback mode to Ask me"],
  [[{ id: "setting.god.general.name", value: "North Pier" }],
    "Rename this workspace to North Pier", "Change the project name to North Pier"],
  [[{ id: "setting.god.general.branch", value: "develop" }],
    "Set the main branch to develop", "Change the default branch to develop for this workspace"],
  [[{ id: "setting.god.general.branch", value: "Release/V2" }],
    "Change the workspace branch to Release/V2", "Set the branch to Release/V2"],
  [[{ id: "setting.god.general.url", value: "https://example.org/repo.git" }],
    "Set the repository to https://example.org/repo.git", "Change the repository URL to https://example.org/repo.git"],
  [[{ id: "setting.god.general.repos", value: [docs] }],
    "Set additional repositories to Docs at https://example.org/docs.git on branch Main",
    "Change extra repositories to Docs https://example.org/docs.git branch Main"],
  [[{ id: "setting.god.general.repos", value: [docs, { id: "api", name: "API", url: "https://example.org/api.git", branch: "dev", live: "https://example.org/version" }] }],
    "Set additional repositories to Docs at https://example.org/docs.git branch Main and API at https://example.org/api.git branch dev live at https://example.org/version",
    "Change additional repos to Docs https://example.org/docs.git branch Main, API https://example.org/api.git branch dev live https://example.org/version"],
  [[{ id: "setting.god.live.site", value: "https://example.org/health" }],
    "Set the live version address to https://example.org/health", "Change the live URL to https://example.org/health"],
  [[{ id: "setting.god.servers.rule", value: "but" }],
    "Change the server rule to Not on these", "Set worker placement to Not on these"],
  [[{ id: "setting.god.servers.servers", value: ["worker"] }],
    "Set workspace workers to worker", "Change the workspace servers to worker"],
  [[{ id: "setting.ichor.servers.use", target: "worker", value: false }],
    "Disable server worker", "Turn off the server worker"],
  [[{ id: "setting.god.routines.night", value: false }],
    "Turn off care at night", "Disable nightly care"],
  [[{ id: "setting.ichor.you.enter", value: "line" }],
    "Set my Enter key to new line", "Change the return key to line on this device"],
  [[{ id: "setting.ichor.look.read", value: "largest" }],
    "Set reading size to largest", "Change the text size to largest on this phone"],
  [[{ id: "setting.ichor.look.strength", value: "none" }],
    "Set strength of effects to None", "Change effects strength to none"],
  [[{ id: "setting.ichor.look.volume", value: 0 }],
    "Set the volume to 0%", "Change loudness to 0 on this browser"],
  [[{ id: "setting.ichor.look.sound", value: false }],
    "Please mute the sounds on this phone", "Turn sounds off"],
  [[{ id: "setting.ichor.notifications.needs", value: false }],
    "Turn off alerts when something needs me", "Disable attention alerts"],
  [[{ id: "setting.ichor.notifications.live", value: false }],
    "Disable live notifications", "Turn off delivery alerts on this device"],
  [[{ id: "setting.ichor.notifications.called", value: false }],
    "Turn off mention alerts", "Disable mention notifications on this phone"],
  [[{ id: "setting.ichor.notifications.quiet", value: false }],
    "Turn off quiet hours", "Disable quiet hours on this phone"],
  [[start], "Set the quiet hours start time to 23:10", "Change the start of quiet hours to 23:10"],
  [[end], "Set the quiet hours end time to 06:30", "Change the end of quiet hours to 06:30"],
  [[start, end], "Set quiet hours from 23:10 to 06:30 on this phone", "Change quiet hours between 23:10 and 06:30 on this device"],
]

const seen = new Set<string>()
const call = (changes: Change[], name = "ichor_execute") => ({ name, arguments: { changes } })
function verify(c: Context, changes: Change[], text: string) {
  assert.ok(adminRequest(text, c), text)
  assert.deepEqual(requestedChanges(text, c), changes, text)
  const plan = (proposal: unknown) => adminPlan(text, proposal, undefined, undefined, c)
  const x = changes[0]!
  for (const op of ["ichor_preview", "ichor_execute"]) {
    const expected = call(changes, op)
    const result = plan(expected)
    assert.deepEqual(result?.calls, [expected], text)
    assert.equal(!!result?.review, op === "ichor_preview", text)
    const replace = (patch: object) => call([{ ...x, ...patch }, ...changes.slice(1)], op)
    for (const forged of [
      replace({ id: x.id.endsWith(".party") ? "setting.god.models.judge" : "setting.god.models.party" }),
      replace({ value: typeof x.value === "boolean" ? !x.value : "other" }),
      replace({ target: "foreign" }), replace({ scope: "global" }), replace({ role: "owner" }),
      { ...expected, arguments: { changes, confirm: true } }, { ...expected, actor: f.owner.id },
      call([...changes, end], op), [expected], call(changes, "ichor_confirm"),
    ]) assert.equal(plan(forged), undefined, text)
    if (changes.length === 2) for (const partial of [[start], [end], [start, { ...end, value: "06:31" }], [end, start]])
      assert.equal(plan(call(partial, op)), undefined, text)
  }
}

try {
  for (const c of [owner, member]) {
    const eligible = new Set(catalogFor(c).filter(r => r.mode === "one-off" && r.id.startsWith("setting.")).map(r => r.id))
    assert.ok(eligible.size, "No setting schemas in private catalog")
    for (const [changes, ...phrases] of cases) {
      if (!changes.every(x => eligible.has(x.id))) continue
      for (const text of phrases) verify(c, changes, text)
      for (const x of changes) seen.add(x.id)
    }
    for (const id of eligible) assert.ok(seen.has(id), "Missing wording for " + id)
  }
  assert.deepEqual([...seen].sort(), [...writers.keys()].filter(id => id.startsWith("setting.")).sort())
  for (const text of [
    'Set setting.god.models.voiceDelivery to {"model":"codex/gpt-6.3-astra","mode":"audio","restore":true}',
    'Set setting.god.general.repos to [{"url":"https://example.org/docs.git","owner":true}]',
    "Set the model to codex/gpt-6.3-astra", "Set the Party and Angel model to codex/gpt-6.3-astra",
    "Set the Party model to codex/gpt-6.3-astra if available", "Set the main branch to develop or main",
    "Set the main branch to develop and build a page", "Set the main branch to develop in another workspace",
    "Set the main branch to develop on this phone", "Set the repository to https://me@example.org/repo.git",
    "Set the live address to https://example.org/health?token=x", "Set voice delivery to audio",
    "Set additional repositories to Docs at https://example.org/docs.git",
    "Set additional repositories to Docs at https://example.org/docs.git branch main restore true",
    "Set quiet hours from 23:10 to 26:30 on this phone", "Set quiet hours from 23:10",
    "Set quiet hours from 23:10 to 06:30 on another phone", "Turn off care at night and turn off sounds",
    "Turn off care at night?", "“Turn off care at night”", "If possible turn off care at night",
  ]) {
    assert.equal(requestedChanges(text, owner), undefined, text)
    assert.equal(adminPlan(text, call([start, end]), undefined, undefined, owner), undefined, text)
  }
  assert.equal(requestedChanges("Turn off sounds", context(f.owner, { project: f.sharedProject.id, audience: "shared" })), undefined)
  assert.equal(requestedChanges("Turn off mention alerts", owner), undefined)
  assert.equal(requestedChanges("Set the repository to https://example.org/repo.git", member), undefined)
  closeAdminSocket(socket)
  assert.equal(requestedChanges("Turn off mention alerts", member), undefined)
  console.log("Exact private wording, paraphrases and forged calls checked for", seen.size, "setting writers.")
} finally {
  closeAdminSocket(socket)
  f.close()
}
