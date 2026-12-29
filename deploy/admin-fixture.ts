import assert from "node:assert/strict"
import type { Me } from "../src/auth.ts"
import type { Change } from "../src/capabilities/types.ts"
import type { Docs, Kind, Run } from "../src/types.ts"
import type { AdminRequest } from "../src/admin-protocol.ts"
import { capabilityFixture } from "./capability-fixture.ts"

export type AdminFixture = Awaited<ReturnType<typeof adminFixture>>
export type DeviceObserver = (read: () => unknown, records: import("../src/admin/journal.ts").AdminRecord[]) => void
export type AdminCase = { id: string, run: (fixture: AdminFixture, observe?: DeviceObserver) => Promise<void> }

/** One fresh process per case. No engine clock, provider, server, or real login. */
export async function adminFixture(id = "") {
  for (const key of Object.keys(process.env)) {
    if (/(?:^|_)(?:KEY|TOKEN|BEARER|SECRET|PASSWORD|OAUTH|CREDENTIALS)(?:_|$)/i.test(key)) delete process.env[key]
  }
  process.env.ICHOR_EMPTY = "1"
  Object.defineProperty(globalThis, "fetch", { configurable: true, writable: true,
    value: async () => { throw Error("External requests are disabled in the administration fixture") } })
  const base = await capabilityFixture()
  // Include the owner's conditional Voice writer in full administration catalogs.
  process.env.SPEECH = JSON.stringify({ url: "http://127.0.0.1:1" })
  const { store, owner } = base
  const { get, save, newId } = store
  const { defaults } = await import("../src/rent-sizes.ts")
  const { openAdminSocket, closeAdminSocket } = await import("../src/admin/origin.ts")
  const { captureAdminNote, acceptAdminTurn } = await import("../src/admin/intake.ts")
  const { bindAdminTurn, bindAdminPage, resolveAdmin, endAdminTurn } = await import("../src/admin/binding.ts")
  const { previewAdmin, confirmAdmin, executeAdmin, undoAdmin } = await import("../src/admin/execute.ts")
  const now = Date.now()
  save("settings", { id: "main", rent: { ...defaults, on: false } })
  const project = save("project", { ...base.project, id: "private", members: [], name: "Private",
    url: "https://example.invalid/private.git", memory: [], routing: undefined })
  const quest = save("quest", { ...base.quest, id: "local", project: project.id, by: owner.id, goal: "Isolated" })
  save("server", { id: "worker", ssh: null, on: true })
  const habit = save("habit", { id: "weekly", project: project.id, text: "Review", by: owner.id,
    on: false, when: { days: [1], at: "09:00" }, tz: "UTC", at: now })
  const todo = save("todo", { id: "priority", project: project.id, text: "Review", by: "you",
    state: "open", order: 1, at: now, changed: now })
  function read<K extends Kind>(kind: K, key: string): Docs[K] {
    const doc = get(kind, key)
    assert.ok(doc, "Missing fixture " + kind)
    return structuredClone(doc)
  }
  function bind(me: Me = owner, workspace = project.id, target?: string, socket = {}) {
    openAdminSocket(socket, me)
    const note = save("message", { id: newId(), project: workspace, by: me.id, from: "you",
      text: "Change my setting", note: "open", at: Date.now(),
      re: target ? { from: "quest", quest: target, text: "Quest" } : undefined })
    captureAdminNote(socket, me, note, note.text)
    const run: Run = { server: "worker", thread: newId(), link: "", model: project.models.god, started: Date.now() }
    const reading = [note.id]
    save("project", { ...get("project", workspace)!, [me.owner ? "god" : "memberGod"]: run, reading })
    acceptAdminTurn(workspace, !me.owner, [note], reading)
    return { binding: bindAdminTurn(run), socket, run, note }
  }
  const origin = bind(owner, project.id, /^(move\.|order\.quest\.model\.)/.test(id) ? quest.id : undefined)
  const { binding } = origin
  const human = bindAdminPage(origin.socket, owner, project.id, () => true)
  const changes = (x: Change | Change[]) => Array.isArray(x) ? x : [x]
  const preview = (x: Change | Change[]) => previewAdmin(binding, changes(x))
  const confirm = (previewId: string) => confirmAdmin(human, previewId)
  const undo = (operationId: string) => undoAdmin(human, operationId)
  async function execute(x: Change | Change[] | AdminRequest) {
    if ("requestId" in x) return executeAdmin(binding, x)
    const plan = await preview(x)
    assert.ok(plan.previewId, id + " missing preview")
    const result = plan.status === "confirmation" ? await confirm(plan.previewId) :
      await executeAdmin(binding, { requestId: plan.requestId, changes: changes(x), previewId: plan.previewId })
    assert.equal(result.status, "verified", id + " " + result.reason)
    return result
  }
  return { ...base, sharedProject: base.project, project: get("project", project.id)!, quest, habit, todo, now, ...origin, bind, human,
    context: () => resolveAdmin(binding), preview, confirm, execute, undo, read, get, save,
    close() { endAdminTurn(human); endAdminTurn(binding); closeAdminSocket(origin.socket); base.close() } }
}
