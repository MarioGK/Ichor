import assert from "node:assert/strict"
import { mock } from "bun:test"
import type { Me } from "../src/auth.ts"
import type { Project, Server } from "../src/types.ts"
import type { AdminEvent } from "../src/web/admin-socket.ts"
import type { AdminResult } from "../src/admin-protocol.ts"
import type { JourneyCase } from "./god-admin-cases.ts"
import { journeyFixture } from "./god-admin-fixtures.ts"

export function evidence(row: JourneyCase, source: string, undo: boolean) {
  return [row.id, row.source, source, row.origin, "effect+reread+private-history", undo ? "restored" : "no-undo"].join(" ")
}

// The process owns one store, one browser profile and one provider replacement.
export async function runCase(row: JourneyCase): Promise<void> {
  const f = await journeyFixture(row)
  const { actor, project, store: { get, save, newId, all }, memberOnly } = f
  const { changes, id, text } = row
  const pair = changes.length === 2
  const device = row.origin === "device"
  const { writers } = await import("../src/admin/writers.ts")
  const { registry } = await import("../src/capabilities/registry.ts")
  const { getAdmin, listAdmin } = await import("../src/admin/journal.ts")
  const { docsFor } = await import("../src/shared.ts")
  const { handleDeviceReply } = await import("../src/admin/device.ts")
  const ids = changes.map(x => x.id)
  const consequential = ids.some(id => registry.find(e => e.id === id)?.risk === "consequential")
  const initial = structuredClone(f.read()), unrelated = f.unrelated()
  const quests = all("quest").map(q => q.id)
  assert.notDeepEqual(initial, row.expected, row.setup)
  // Observe actual SDK frames in both directions, retaining only method/tool names.
  const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js")
  const send = InMemoryTransport.prototype.send
  const trace: string[] = []
  InMemoryTransport.prototype.send = async function (...args) {
    const [frame] = args
    if ("method" in frame) trace.push(frame.method === "tools/call" ? String((frame.params as { name?: string } | undefined)?.name) : frame.method)
    return send.apply(this, args)
  }

  let nextAnswer = "", answer = "", count = 0
  const prompts: string[] = []
  function infer(prompt: string) {
    prompts.push(prompt)
    answer = nextAnswer
    count++
  }
  const t3 = await import("../src/t3.ts")
  mock.module("../src/t3.ts", () => ({ ...t3,
    start: async (s: Server, _p: Project, opts: { model: string; message: string }) => {
      infer(opts.message)
      return { server: s.id, thread: newId(), model: opts.model, link: "", started: Date.now() }
    },
    look: async () => ({ state: "done", text: answer, link: "", runCount: count }),
    send: async (_run: unknown, message: string) => { infer(message) },
    refresh: async () => true, settle: async () => {}, stop: async () => {},
  }))
  const { godStep } = await import("../src/god.ts")
  const { runWithOwnerSocket } = await import("../src/owner-action.ts")
  const { orders } = await import("../src/orders/say.ts")
  const { openAdminSocket, closeAdminSocket } = await import("../src/admin/origin.ts")
  const { openAdmin } = await import("../src/admin/transport.ts")
  const { adminConnected, adminDisconnected, receiveAdmin } = await import("../src/web/admin-socket.ts")
  const { useLiveStore } = await import("../src/web/live.ts")
  const outbox = await import("../src/web/outbox.ts")
  let interrupt = false, interrupted = false
  const snap = { ...useLiveStore.getState().snap, me: get("user", actor.id), state: "open" as const }
  useLiveStore.setState({ ...snap, snap })
  const wrongOrigin: boolean[] = []
  function connect(me: Me, foreground = false) {
    const events: AdminEvent[] = []
    const frames: string[] = []
    const acknowledgements: string[] = []
    const socket = { send(data: string) {
      frames.push(data)
      const { admin } = JSON.parse(data)
      if (admin) events.push(admin)
      if (foreground) receiveAdmin(client, data)
      return data.length
    } }
    openAdminSocket(socket, me)
    const channel = openAdmin(socket, me, () => true)
    const client = { readyState: 1, send(text: string) {
      const { admin } = JSON.parse(text)
      if (admin.kind === "device") {
        wrongOrigin.push(handleDeviceReply(laptop.socket, admin.reply))
        acknowledgements.push(admin.reply.kind + "/" + admin.reply.field)
        if (interrupt && admin.reply.kind === "ack") {
          interrupted = true
          f.push!.edit({ to: "05:55" })
          return // Lose the real receipt and change one endpoint before recovery.
        }
      }
      void channel.receive(admin, Buffer.byteLength(text))
    } } as unknown as WebSocket
    if (foreground) adminConnected(client)
    async function request(fields: object) {
      const start = events.length
      const data = { project, requestId: newId(), ...fields }
      await channel.receive(data, Buffer.byteLength(JSON.stringify(data)))
      return events.slice(start).filter(e => "requestId" in e && e.requestId === data.requestId)
    }
    return { me, socket, events, frames, acknowledgements, request, close() {
      if (foreground) adminDisconnected(client)
      closeAdminSocket(socket)
      channel.close()
    } }
  }
  const laptop = connect(actor), peer = connect(f.guest), phone = connect(actor, true)
  const results = (events: AdminEvent[]) => events.flatMap(e => e.kind === "result" ? [e.result] : [])
  // The model proposes only user-visible fields. Resolve named records on the host.
  const proposal = changes.map(({ id, value }) => {
    if ((id === "order.habit" || id === "order.schedule") && value && typeof value === "object") {
      const { id: record, ...fields } = value as Record<string, unknown>
      return { id, value: fields }
    }
    return { id, value }
  })
  const execute = (changes: readonly unknown[]) => ({ admin: { name: "ichor_execute", arguments: { changes } } })
  async function turn(words = text, decision = execute(proposal)) {
    const { socket, events, me } = phone
    const workspace = project
    const start = events.length, before = trace.length, prior = prompts.length
    const p = () => get("project", workspace)!
    const outgoing: Record<string, unknown>[] = []
    outbox.attach(payload => { outgoing.push({ ...payload }); return true }, why => assert.fail(why))
    outbox.onHello(me.id)
    assert.equal(outbox.enqueue({ person: me.id, chat: workspace, target: () => ({ project: workspace }), text: words, files: [] }).ok, true)
    const input = outgoing[0]!
    assert.equal(input.order, "say")
    const id = String(input.id)
    const dispatch = () => orders.say(input, me, socket)
    const ack = await (me.owner ? runWithOwnerSocket(me, "say", { project: workspace, text: words }, dispatch) : dispatch())
    assert.equal(ack?.got, id)
    outbox.onGot(id)
    assert.equal(get("message", id)?.note, "open")
    nextAnswer = JSON.stringify(decision)
    await godStep(p())
    assert.deepEqual(p().reading, [id], words)
    assert.ok(prompts.length > prior && prompts.at(-1)!.includes(words), "God received the submitted request")

    await godStep(p())
    assert.ok(!p().reading?.length, words)
    assert.equal(get("message", id)?.note, "done", words)
    const calls = trace.slice(before)
    const rows = results(events.slice(start))
    assert.deepEqual(all("quest").map(q => q.id), quests)
    return { calls, rows }
  }
  const context = () => f.context(actor, { project, audience: "private" }, phone.socket)
  async function confirm(review: AdminResult) {
    assert.ok(review.previewId, review.reason)
    const input = { kind: "confirm", previewId: review.previewId }
    const before = structuredClone(f.read())
    for (const other of [peer, laptop]) assert.deepEqual(await other.request(input), [])
    assert.deepEqual(await phone.request({ ...input, project: "foreign" }), [])
    assert.deepEqual(f.read(), before)
    const [first, competing] = await Promise.all([phone.request(input), phone.request(input)])
    assert.deepEqual(competing, [])
    const result = results(first)
    assert.equal(result.length, 1)
    assert.deepEqual(await phone.request(input), [])
    return result[0]!
  }
  async function history(page: typeof phone) {
    const event = (await page.request({ kind: "history" })).at(-1)
    assert.ok(event?.kind === "history")
    return event.history
  }
  function refused(rows: AdminResult[]) {
    assert.ok(rows.length, "Expected a private refusal")
    assert.ok(rows.every(r => !r.previewId && !r.operationId && r.status !== "verified"))
    assert.deepEqual(f.read(), initial)
    assert.equal(listAdmin(context()).length, 0)
  }
  async function inspect(receipt: AdminResult) {
    for (const x of changes) {
      const quest = /^(move\.|order\.quest\.model\.)/.test(x.id) ? f.quest : undefined
      const target = quest ?? (["order.server.quiet", "setting.ichor.servers.use"].includes(x.id) ? f.server : x.target)
      const c = f.context(actor, { project, quest, audience: "private" }, phone.socket)
      const read = await writers.get(x.id)!.read(c, x)
      assert.deepEqual(JSON.parse(JSON.stringify(read.value)), receipt.items.find(i => i.id === x.id)?.after, x.id)
      if (device) assert.deepEqual(read.value, x.value)
      const info = f.inspect(c, x.id, target)
      assert.ok(info && info.id === x.id, "Private inspection " + x.id)
      if (device) assert.deepEqual(info.current, x.value)
    }
  }
  function privacy() {
    const shared = JSON.stringify([docsFor(peer.me), all("message"), peer.frames, prompts])
    const projected = JSON.stringify(docsFor(f.member))
    const privateIds = results(phone.events).flatMap(r => [r.operationId, r.previewId])
    for (const frame of phone.frames) {
      const request = JSON.parse(frame).adminDevice
      if (request) privateIds.push(request.challenge, request.operation)
    }
    for (const secret of [...privateIds, actor.session, f.canary, f.push?.endpoint, '"adminDevice"', '"kind":"progress"'])
      if (secret) {
        assert.ok(!shared.includes(secret), "Private administration data escaped")
        // This member can already see the seeded Harbor quest goal.
        if (secret !== f.canary) assert.ok(!projected.includes(secret), "Private data in member projection")
      }
    for (const secret of [actor.session, f.canary, f.push?.endpoint])
      if (secret) assert.ok(!phone.frames.join("").includes(secret))
    assert.ok(wrongOrigin.every(accepted => !accepted))
    assert.equal(peer.frames.length, 0)
    assert.ok(!laptop.frames.join("").includes("adminDevice"))
  }
  try {
    if (pair) {
      refused((await turn("Set quiet hours from 23:10 to 26:30 on this phone", execute(changes.slice(0, 1)))).rows)
      refused((await turn(text, execute(changes.slice(0, 1)))).rows)
      assert.equal(f.writes.length, 0)
    }
    if (id === "move.pause" || id === "setting.god.models.fallback") {
      const target = id === "move.pause" ? "q1" : "foreign"
      refused((await turn(text, execute([{ ...changes[0], target }]))).rows)
    }
    if (id === "setting.god.routines.night") {
      const stale = (await turn()).rows.at(-1)
      assert.ok(stale?.previewId)
      save("project", { ...f.p(), care: false })
      save("project", { ...f.p(), care: true })
      const rejected = await confirm(stale)
      assert.equal(rejected.status, "blocked")
      refused([rejected])
    }
    const { calls, rows } = await turn()
    let receipt: AdminResult
    const hints = prompts.at(-1)!.split("\n")
    for (const key of ids) assert.equal(hints.some(line => line.startsWith(key + "|")), !memberOnly, "Discovery " + key)
    if (memberOnly) {
      // A member belongs only to a shared chat. Its God cannot authorize a
      // private device write. Exercise the private human page separately.
      refused(rows)
      assert.ok(!calls.includes("ichor_execute"))
      const review = results(await phone.request({ kind: "preview", changes })).at(-1)
      assert.ok(review?.previewId)
      receipt = await confirm(review)
    } else {
      for (const name of ["initialize", "notifications/initialized", "tools/list"])
        assert.ok(calls.includes(name), id + " " + name + " " + rows.at(-1)?.reason)
      assert.deepEqual(calls.filter(c => c.startsWith("ichor_")), ["ichor_execute"])
      assert.equal(rows.length, 1)
      const response = rows[0]!
      if (consequential) assert.equal(response.status, "confirmation", response.reason)
      if (response.status === "confirmation") {
        assert.deepEqual(f.read(), initial)
        assert.deepEqual(response.items.map(i => i.id), ids)
        assert.equal(listAdmin(context()).length, 0)
        receipt = await confirm(response)
      } else receipt = response
    }
    assert.equal(receipt.status, "verified", id + " " + receipt.reason)
    assert.deepEqual(receipt.items.map(i => [i.id, i.status]), ids.map(id => [id, "verified"]))
    const operationId = receipt.operationId
    assert.ok(operationId)
    assert.deepEqual(f.read(), row.expected, id)
    const saved = JSON.stringify(f.read())
    assert.deepEqual(f.unrelated(), unrelated)
    const record = getAdmin(context(), operationId)
    assert.ok(record && record.workspace === project && record.actor === actor.id)
    assert.equal(record.source, memberOnly ? "human" : "god")
    assert.deepEqual(record.items.map(i => [i.id, i.target, i.result?.evidence]),
      changes.map(x => [x.id, x.target, "confirmed-write-and-readback"]))
    assert.equal(listAdmin(context()).length, 1)
    assert.equal(laptop.frames.length, 0)
    if (device) {
      const field = pair ? "quietHours" : id.split(".").at(-1)!
      assert.deepEqual(phone.acknowledgements.filter(s => s.startsWith("ack/")), ["ack/" + field])
      assert.equal(phone.acknowledgements.at(-1), "readback/" + field)
      assert.deepEqual(receipt.items.map(i => i.after), changes.map(x => x.value))
      if (f.push) {
        assert.deepEqual(f.writes, [Object.fromEntries(changes.map(x => [x.id.split(".").at(-1), x.value]))])
        await f.push.reload()
      }
    }
    await inspect(receipt)
    assert.ok((await history(phone)).some(r => r.operationId === operationId && r.status === "verified"))
    const reload = connect(actor)
    try {
      assert.equal((await history(reload)).some(r => r.operationId === operationId), !device)
      if (device) {
        const denied = results(await reload.request({ kind: "undo", operationId }))
        assert.equal(denied.at(-1)?.status, "blocked")
      }
      assert.deepEqual(f.read(), row.expected)
    } finally { reload.close() }
    assert.equal(getAdmin(f.context(actor, { project: memberOnly ? "harbor" : "foreign", audience: "private" }), operationId), undefined)
    if (id === "setting.god.models.fallback") {
      const retry = await turn()
      assert.ok(retry.calls.includes("ichor_execute"))
      assert.equal(retry.rows.at(-1)?.status, "blocked")
      assert.equal(listAdmin(context()).length, 1)
      assert.deepEqual(f.read(), row.expected)
    }
    // Fleet arrays and objects have an inverse function but cannot be
    // represented in the scalar journal. They have manual recovery only.
    const manual = id === "setting.god.servers.servers" || id === "order.server.quiet"
    if (row.undo && !manual) assert.ok(receipt.undo, id)
    if (receipt.undo) {
      const plan = results(await phone.request({ kind: "undo", operationId })).at(-1)
      assert.ok(plan)
      const restored = plan.status === "confirmation" ? await confirm(plan) : plan
      assert.equal(restored.status, "verified", id + " Undo " + restored.reason)
      assert.ok(restored.operationId)
      assert.equal(getAdmin(context(), restored.operationId)?.undoOf, operationId)
      assert.ok(getAdmin(context(), operationId)?.items.every(i => i.reversedBy === restored.operationId))
      assert.deepEqual(f.read(), initial)
      assert.deepEqual(f.unrelated(), unrelated)
    }
    if (id === "move.model") assert.equal(f.q().wants, undefined)
    if (id.startsWith("move.")) assert.ok(f.q().events?.some(e =>
      e.decision?.action === id.slice(5) && e.decision.actor.id === actor.id))
    for (const key of quests) assert.ok(get("quest", key))
    const created = all("quest").filter(q => !quests.includes(q.id))
    assert.equal(created.length, id === "move.later" ? 1 : 0)
    if (id === "move.later") {
      assert.equal(created[0]!.project, project)
      assert.equal(created[0]!.n, f.q().laterQuest)
      assert.equal(f.q().findings?.[0]?.quest, created[0]!.n)
    }
    if (pair) {
      assert.ok(receipt.undo)
      interrupt = true
      const lost = await turn()
      assert.ok(interrupted && lost.calls.includes("ichor_execute"))
      const uncertain = lost.rows.at(-1)
      assert.ok(uncertain && ["blocked", "conflict", "uncertain"].includes(uncertain.status) && !uncertain.undo)
      assert.ok(!uncertain.items.some(i => i.status === "verified"))
      assert.equal(f.writes.length, 3)
      assert.deepEqual(f.read(), { from: "23:10", to: "05:55" })
    }
    if (id === "setting.god.models.helper" || id === "setting.god.general.name") {
      const review = (await turn()).rows.at(-1)
      assert.ok(review?.previewId)
      const now = Date.now
      try {
        if (id.endsWith(".helper")) {
          const session = f.sessions.get(actor.session)!
          f.sessions.set(actor.session, { ...session, until: now() + 30 * 60_000 })
          Date.now = () => now() + 16 * 60_000
          assert.ok((await import("../src/auth.ts")).live(actor.session))
        } else f.store.savePeople(project, [f.member.id], [], [], f.p().peopleRev ?? 0)
        const events = await phone.request({ kind: "confirm", previewId: review.previewId })
        assert.ok(!results(events).some(r => r.status === "verified"))
        assert.deepEqual(f.read(), initial)
      } finally { Date.now = now }
    }
    assert.equal(all("quest").length, quests.length + created.length)
    // Reopen the page after the original connection has actually gone away.
    phone.close()
    const reconnect = connect(actor, true)
    try {
      const recent = await history(reconnect)
      assert.equal(recent.some(r => r.operationId === operationId), !device)
      if (device) assert.ok(!recent.length)
    } finally { reconnect.close() }
    privacy()
    console.log(evidence(row, memberOnly ? "shared-denied+private-page" : "God/MCP", receipt.undo), saved)
  } finally {
    outbox.onClose()
    for (const page of [phone, laptop, peer]) page.close()
    InMemoryTransport.prototype.send = send
    f.close()
  }
}
