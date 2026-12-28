import assert from "node:assert/strict"
import type { AdminResult } from "../../src/admin-protocol.ts"
import type { Change } from "../../src/capabilities/types.ts"
import type { PushPrefs } from "../../src/device-preferences.ts"
import { isolatedPush } from "../admin-device-cases.ts"
import { adminFixture } from "../admin-fixture.ts"

// Separate stores and real rate limits for each scenario.
const scenarios = ["save", "validation", "single", "conflict", "undo", "lost", "interrupted", "edited-start"]
if (!process.argv[2]) {
  for (const name of scenarios) {
    const child = Bun.spawnSync([process.execPath, import.meta.path, name], { stdout: "inherit", stderr: "inherit" })
    assert.equal(child.exitCode, 0, name)
  }
} else await exercise(process.argv[2])

async function exercise(name: string) {
  assert.ok(scenarios.includes(name))
  const f = await adminFixture()
  const { adminReceipt, executeAdmin, undoAdmin } = await import("../../src/admin/execute.ts")
  const { getAdmin } = await import("../../src/admin/journal.ts")
  const { bindAdminPage, resolveAdmin } = await import("../../src/admin/binding.ts")
  const { openAdminSocket, closeAdminSocket } = await import("../../src/admin/origin.ts")
  const { handleDeviceReply } = await import("../../src/admin/device.ts")
  const { openAdmin } = await import("../../src/admin/transport.ts")
  const { adminConnected, adminDisconnected, receiveAdmin } = await import("../../src/web/admin-socket.ts")
  const { useLiveStore } = await import("../../src/web/live.ts")
  // Load storage listeners before installing the minimal notification window.
  const { handleAdminDevice } = await import("../../src/web/admin-device.ts")
  const me = f.read("user", f.owner.id)
  const snap = { ...useLiveStore.getState().snap, state: "open" as const, me }
  useLiveStore.setState({ ...snap, snap })
  const writes: Partial<PushPrefs>[] = []
  let beforeRoute: (() => void) | undefined
  const push = await isolatedPush(f, f.owner, true, patch => {
    writes.push(patch)
    beforeRoute?.()
  })
  push.edit({ needs: false, live: true })
  const initial = push.saved()
  const from = "setting.ichor.notifications.from", to = "setting.ichor.notifications.to"
  const times = { from: "23:10", to: "06:30" }
  const pair = [{ id: from, value: times.from }, { id: to, value: times.to }]
  const execute = (changes: Change[] = pair) => executeAdmin(f.binding, { requestId: crypto.randomUUID(), changes })
  const other = {}
  openAdminSocket(other, f.owner)
  const second = bindAdminPage(other, f.owner, f.project.id, () => true)
  const rejected: boolean[] = []
  let dropped = 0, readsAfterDrop = 0
  let applyFrame: unknown
  const page = Object.assign(f.socket, { send(raw: string) {
    const { adminDevice } = JSON.parse(raw)
    if (adminDevice?.kind === "apply") applyFrame = adminDevice
    if (adminDevice) receiveAdmin(browser, raw)
    return 1
  } })
  const channel = openAdmin(page, f.owner, () => true)
  const browser = { readyState: 1, send(raw: string) {
    const { admin } = JSON.parse(raw)
    const { reply } = admin
    rejected.push(handleDeviceReply(other, reply))
    rejected.push(handleDeviceReply(page, { ...reply, expires: 0 }))
    rejected.push(handleDeviceReply(page, { ...reply, operation: crypto.randomUUID() }))
    if (reply.kind === "ack" && name === "edited-start") push.edit({ from: "21:35" })
    if (reply.kind === "ack" && (name === "lost" || name === "interrupted")) {
      dropped++
      if (name === "interrupted") {
        // Another tab edits just one endpoint before the independent reread.
        push.edit({ to: "05:55" })
      }
      return
    }
    if (dropped && reply.kind === "readback") readsAfterDrop++
    void channel.receive(admin, Buffer.byteLength(raw))
    rejected.push(handleDeviceReply(page, reply))
  } } as unknown as WebSocket
  adminConnected(browser)

  function receipt(result: AdminResult, before: PushPrefs, after: PushPrefs) {
    assert.equal(result.status, "verified", result.reason)
    assert.equal(result.items.length, 2)
    for (const [id, field] of [[from, "from"], [to, "to"]] as const) {
      const item = result.items.find(i => i.id === id)
      assert.equal(item?.status, "verified", id)
      assert.equal(item?.before, before[field], id)
      assert.equal(item?.after, after[field], id)
    }
  }
  function refused(result: AdminResult) {
    assert.ok(["blocked", "conflict", "uncertain"].includes(result.status), result.status)
    assert.ok(!result.undo && !result.items.some(i => i.status === "verified"))
  }
  try {
    if (name === "save") {
      const plan = await f.preview(pair)
      assert.equal(plan.status, "preview", "Quiet-hour start and end must preview together")
      assert.ok(plan.previewId)
      assert.equal(writes.length, 0)
      const request = { requestId: plan.requestId, changes: pair }
      const result = await executeAdmin(f.binding, { ...request, previewId: plan.previewId })
      const expected = { ...initial, ...times }
      receipt(result, initial, expected)
      assert.ok(result.operationId && result.undo)
      assert.deepEqual(writes, [times])
      assert.deepEqual(push.saved(), expected)
      assert.ok(applyFrame)
      assert.equal(await handleAdminDevice(applyFrame), undefined)
      const fresh = await push.reload()
      assert.equal(fresh.from, "23:10")
      assert.equal(fresh.to, "06:30")
      const record = getAdmin(f.context(), result.operationId)!
      receipt(adminReceipt(f.context(), record), initial, expected)
      assert.equal(getAdmin(resolveAdmin(second), result.operationId), undefined)
      assert.throws(() => adminReceipt(resolveAdmin(second), record))
      refused(await undoAdmin(second, result.operationId))
      assert.equal((await executeAdmin(f.binding, request)).operationId, result.operationId)
      assert.equal(writes.length, 1)
      receipt(await f.undo(result.operationId), expected, initial)
      refused(await f.undo(result.operationId))
      assert.deepEqual(writes, [times, { from: initial.from, to: initial.to }])
      assert.deepEqual(push.saved(), initial)
    } else if (name === "validation") {
      for (const id of [from, to]) {
        for (const value of ["24:00", "06:60", null, undefined]) {
          // A missing JSON property is distinct from an explicit null.
          const invalid: Change[] = JSON.parse(JSON.stringify(pair.map(x => x.id === id ? { id, value } : x)))
          assert.equal((await f.preview(invalid)).status, "blocked", id + " " + value)
          refused(await execute(invalid))
          assert.deepEqual(push.saved(), initial)
        }
      }
      refused(await execute([pair[0]!, pair[0]!]))
      refused(await execute([...pair, { id: "setting.ichor.notifications.live", value: false }]))
      push.edit({ quiet: false })
      refused(await execute())
      assert.deepEqual(push.saved(), { ...initial, quiet: false })
      push.edit({ quiet: true }, "expired")
      refused(await execute())
      push.edit({})
      push.getPushState().on = false
      refused(await execute())
      assert.deepEqual(push.saved(), initial)
      assert.equal(writes.length, 0)
    } else if (name === "single") {
      await f.execute({ id: from, value: "21:15" })
      await f.execute(pair[1]!)
      const prior = { ...initial, from: "21:15", to: times.to }
      assert.deepEqual(push.saved(), prior)
      const result = await execute()
      receipt(result, prior, { ...initial, ...times })
      assert.ok(result.operationId)
      assert.equal(writes.length, 3)
      assert.deepEqual(push.saved(), { ...initial, ...times })
      refused(await execute())
      assert.equal(writes.length, 3)
      receipt(await f.undo(result.operationId), { ...initial, ...times }, prior)
      assert.deepEqual(push.saved(), prior)
      assert.equal(writes.length, 4)
    } else if (name === "conflict") {
      const plan = await f.preview(pair)
      assert.ok(plan.previewId)
      push.edit({ from: "20:30" })
      refused(await executeAdmin(f.binding, { requestId: plan.requestId, previewId: plan.previewId, changes: pair }))
      assert.deepEqual(push.saved(), { ...initial, from: "20:30" })
      assert.equal(writes.length, 0)
      beforeRoute = () => push.edit({ to: "08:45" })
      refused(await execute())
      assert.equal(writes.length, 1)
      const latest = { ...initial, from: "20:30", to: "08:45" }
      assert.deepEqual(push.saved(), latest)
    } else if (name === "undo") {
      const result = await execute()
      receipt(result, initial, { ...initial, ...times })
      assert.ok(result.operationId)
      push.edit({ from: "22:05" })
      refused(await f.undo(result.operationId))
      assert.deepEqual(push.saved(), { ...initial, ...times, from: "22:05" })
      assert.equal(writes.length, 1)
      const next = await f.preview([{ id: from, value: "22:45" }, { id: to, value: "08:15" }])
      assert.ok(next.previewId)
      adminDisconnected(browser)
      closeAdminSocket(page)
      openAdminSocket(page, f.owner)
      const reconnected = bindAdminPage(page, f.owner, f.project.id, () => true)
      refused(await executeAdmin(reconnected, { requestId: next.requestId, previewId: next.previewId,
        changes: [{ id: from, value: "22:45" }, { id: to, value: "08:15" }] }))
      assert.equal(getAdmin(resolveAdmin(reconnected), result.operationId), undefined)
      refused(await undoAdmin(reconnected, result.operationId))
      assert.equal(writes.length, 1)
    } else if (name === "edited-start") {
      refused(await execute())
      assert.deepEqual(writes, [times])
      assert.deepEqual(push.saved(), { ...initial, ...times, from: "21:35" })
    } else {
      const result = await execute()
      assert.equal(dropped, 1)
      assert.deepEqual(writes, [times])
      if (name === "interrupted") {
        refused(result)
        assert.deepEqual(push.saved(), { ...initial, ...times, to: "05:55" })
      } else {
        assert.deepEqual(push.saved(), { ...initial, ...times })
        if (result.status === "verified") {
          assert.ok(readsAfterDrop > 0)
          receipt(result, initial, { ...initial, ...times })
        } else refused(result)
      }
    }
    assert.ok(rejected.length && !rejected.some(Boolean))
    console.log("Quiet hours (simulated browser, isolated push routes)", name, "prefs requests", writes.length)
  } finally {
    adminDisconnected(browser)
    channel.close()
    closeAdminSocket(other)
    f.close()
  }
}
