import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { spyOn } from "bun:test"
import type { Run } from "../../src/types.ts"
import { capabilityFixture } from "../capability-fixture.ts"

assert.ok(existsSync(new URL("../../src/admin/mcp.ts", import.meta.url)),
  "God needs an isolated Ichor MCP server for an independent client to negotiate the five tools.")
const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
const { store, owner, canary } = await capabilityFixture()
const { openAdminSocket } = await import("../../src/admin/origin.ts")
const { captureAdminNote, acceptAdminTurn } = await import("../../src/admin/intake.ts")
const { bindAdminTurn, resolveAdmin } = await import("../../src/admin/binding.ts")
const { listAdmin } = await import("../../src/admin/journal.ts")
const { setTurn } = await import("../../src/god/shared.ts")
const { openIchorMcp } = await import("../../src/admin/mcp.ts")
const project = "foreign" // The fixture's private workspace.
const current = () => store.get("project", project)!
const rank = () => store.get("user", owner.id)!.inboxPriority?.[project] ?? 0
const socket = {}
openAdminSocket(socket, owner)
function turn() {
  const note = store.save("message", { id: store.newId(), project, from: "you", by: owner.id,
    note: "open", text: "Set my inbox priority to 1", at: Date.now() })
  captureAdminNote(socket, owner, note, note.text)
  const run: Run = { thread: store.newId(), server: "beta-gods", link: "", model: current().models.god, started: Date.now() }
  const reading = [note.id]
  setTurn(current(), false, run, reading)
  acceptAdminTurn(project, false, [note], reading)
  return bindAdminTurn(run)
}

const binding = turn()
let allowed = false
const host = await openIchorMcp(binding, call => allowed || call.name !== "ichor_execute")
const independent = new Client({ name: "independent", version: "1" })
const wire = await host.transport()
await independent.connect(wire)
assert.equal(independent.getServerVersion()?.name, "ichor")
assert.deepEqual((await independent.listTools()).tools.map(t => t.name).sort(),
  ["ichor_execute", "ichor_explain", "ichor_inspect", "ichor_preview", "ichor_search"])
const id = "setting.god.models.fallback"
const changes = [{ id: "order.inbox.priority", value: 1 }]
const execute = { name: "ichor_execute", arguments: { changes } } as const
async function invoke(name: string, args: Record<string, unknown>, denied = false) {
  const reply = await independent.callTool({ name, arguments: args })
  assert.equal(!!reply.isError, denied, name)
  assert.ok(!JSON.stringify(reply).includes(canary))
  assert.ok(!JSON.stringify(reply).includes(owner.session))
  assert.equal(reply._meta?.result, undefined)
  const content = reply.content
  assert.ok(Array.isArray(content) && content[0]?.type === "text")
  return content[0].text as string
}

assert.ok((await invoke("ichor_search", { query: "stop switching models when out of quota" })).includes(id))
assert.match(await invoke("ichor_explain", { id }), /Ask me/)
assert.equal(JSON.parse(await invoke("ichor_inspect", { id })).current, "ask")
await invoke("ichor_inspect", { id, target: "harbor" }, true)
const proposal = [{ id, value: "auto" }]
assert.match(await invoke("ichor_preview", { changes: proposal }), /confirmation/)
assert.match(await invoke("ichor_preview", { changes: proposal, compare: [{ id, value: "ask" }] }), /differences/)
await invoke("ichor_execute", { changes }, true)
allowed = true
await invoke("ichor_order", { changes }, true)
for (const args of [
  {}, { changes: [] }, { changes: Array(33).fill(changes[0]) }, { changes, undoOperationId: "x" },
  { changes, previewId: "fake" }, { changes, confirm: true }, { changes, actor: owner.id },
  { changes, policy: {} }, { changes, requestId: "reuse" }, { changes, compare: changes },
  { changes: [{ ...changes[0], actor: owner.id }] }, { changes: [{ ...changes[0], target: "harbor" }] },
]) await invoke("ichor_execute", args, true)
const envelope = { jsonrpc: "2.0", id: 900, method: "tools/call", params: execute }
let getter = false
for (const bad of [
  { ...envelope, jsonrpc: "1.0" }, { ...envelope, id: null }, { ...envelope, actor: owner.id },
  { ...envelope, params: { ...execute, policy: true } }, { ...envelope, params: { ...execute, _meta: { confirm: true } } },
  { ...envelope, params: { ...execute, arguments: { changes, token: canary } } },
  { ...envelope, get params() { getter = true; return execute } },
]) await assert.rejects(wire.send(bad as Parameters<typeof wire.send>[0]))
assert.equal(getter, false)
assert.equal(current().fallback, "ask")
assert.equal(rank(), 0)
assert.equal(listAdmin(resolveAdmin(binding)).length, 0)

const [written, duplicate] = await Promise.all([invoke("ichor_execute", { changes }), host.call(execute)])
assert.match(written, /verified/)
assert.equal(duplicate.result?.status, "verified")
assert.equal(rank(), 1)
const replay = await host.call({ name: "ichor_execute", arguments: { changes: [{ value: 1, id: "order.inbox.priority" }] } })
assert.equal(replay.result?.status, "verified")
const operation = replay.result?.operationId
assert.ok(operation && !replay.text.includes(operation))
assert.equal(duplicate.result?.operationId, operation)
assert.deepEqual(listAdmin(resolveAdmin(binding)).map(r => r.operationId), [operation])
const next = turn()
await invoke("ichor_execute", { undoOperationId: operation }, true)
assert.equal(rank(), 1)
const second = await openIchorMcp(next, () => true)
const back = await second.call({ name: "ichor_execute", arguments: { undoOperationId: operation } })
assert.equal(back.result?.status, "verified")
assert.equal(rank(), 0)
const clock = spyOn(Date, "now").mockReturnValue(Date.now() + 16 * 60_000)
try {
  assert.ok((await second.client.callTool(execute)).isError)
  assert.equal(rank(), 0)
} finally { clock.mockRestore() }
await second.close()
await host.close()
await assert.rejects(host.transport())
await assert.rejects(independent.listTools())
await assert.rejects(wire.send(envelope as Parameters<typeof wire.send>[0]))
console.log("Independent MCP client negotiated five tools, rejected injection and stale turns, verified one write, replay and undo.")
