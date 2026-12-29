import assert from "node:assert/strict"
import type { Change } from "../../src/capabilities/types.ts"
import { adminFixture } from "../admin-fixture.ts"

const f = await adminFixture()
const id = "setting.ichor.you.enter"
const line: Change = { id, value: "line" }
const send: Change = { id, value: "send" }
const owner = f.context()

function call(changes: readonly unknown[], name = "ichor_execute") {
  return { name, arguments: { changes: [...changes] } }
}

try {
  const { adminPlan, adminRequest, requestedChanges } = await import("../../src/god/admin-intent.ts")
  const { catalogFor } = await import("../../src/admin/mcp-catalog.ts")
  const { writerHints } = await import("../../src/god/admin-catalog.ts")
  const { openAdminSocket, closeAdminSocket } = await import("../../src/admin/origin.ts")
  const { context } = await import("../../src/capabilities/access.ts")
  const memberSocket = {}
  openAdminSocket(memberSocket, f.member)
  try {
    const member = context(f.member, { project: f.sharedProject.id, audience: "private" }, memberSocket)
    const shared = context(f.owner, { project: f.sharedProject.id, audience: "shared" }, f.socket)
    const scope = { project: f.project.id, audience: "private" } as const
    assert.throws(() => context(f.owner, scope, {}), /Control unavailable/)
    const detached = context(f.owner, scope)
    const exact = "Set my Enter key to insert a new line"

    const rows = catalogFor(owner).filter(row => row.id === id)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]!.mode, "one-off")
    const hints = writerHints(owner, exact)
    assert.ok(hints.some(text => text.startsWith(id + "|") && text.includes('"line"')))

    for (const c of [owner, member]) {
      assert.ok(adminRequest(exact, c))
      assert.deepEqual(requestedChanges(exact, c), [line])
      for (const [changes, name, review] of [[[line], "ichor_preview", true], [[line], "ichor_execute", false]] as const) {
        const decision = call([...changes], name)
        const plan = adminPlan(exact, decision, undefined, undefined, c)
        assert.deepEqual(plan?.calls, [decision])
        assert.equal(!!plan?.review, review)
        assert.equal(plan?.id, id)
      }
      assert.equal(adminPlan(exact, call([send])), undefined)
      assert.equal(adminPlan(exact, call([send], "ichor_preview")), undefined)
    }

    const variants: [string, Change][] = [
      ["Set my Enter key to insert a new line", line],
      ["Set my Enter key to insert a new line on this phone", line],
      ["Set my Enter key to insert a new line on this browser", line],
      ["Set my Enter key to insert a newline on this device", line],
      ["Change my return key to add a new line", line],
      ["Set the Enter key to new line", line],
      ["Set the Enter key to line on this device", line],
      ["Set my Enter key to line", line],
      ["Set my Enter key to send", send],
      ["Set my Enter key to send on this device", send],
      ["Change my return key to send the message", send],
      ["Set the Enter key to submit on this browser", send],
    ]
    for (const [text, change] of variants) {
      for (const c of [owner, member]) {
        assert.ok(adminRequest(text, c), text)
        assert.deepEqual(requestedChanges(text, c), [change], text)
        for (const name of ["ichor_preview", "ichor_execute"]) {
          const decision = call([change], name)
          const plan = adminPlan(text, decision, undefined, undefined, c)
          assert.deepEqual(plan?.calls, [decision], text)
          assert.equal(!!plan?.review, name === "ichor_preview", text)
        }
        const wrong = change.value === "line" ? send : line
        assert.equal(adminPlan(text, call([wrong]), undefined, undefined, c), undefined, text)
        assert.equal(adminPlan(text, call([wrong], "ichor_preview"), undefined, undefined, c), undefined, text)
      }
    }

    for (const text of [
      "Set my Enter key to insert a new line?",
      '"Set my Enter key to insert a new line"',
      "“Set my Enter key to insert a new line”",
      "He wrote “Set my Enter key to insert a new line”",
      "Set my Enter key to insert a new line and send",
      "Set my Enter key to insert a new line or send",
      "Set my Enter key to send, not insert a new line",
      "Set my Enter key to insert a new line if possible",
      "Plan first: Set my Enter key to insert a new line",
      "Set my Enter key to insert a new line on this workspace",
      "Set my Enter key to insert a new line on another phone",
    ]) {
      assert.equal(requestedChanges(text, owner), undefined, text)
      for (const decision of [call([line], "ichor_preview"), call([line]), call([send], "ichor_preview"), call([send])])
        assert.equal(adminPlan(text, decision, undefined, undefined, owner), undefined, text)
    }

    for (const c of [shared, detached]) {
      assert.equal(requestedChanges(exact, c), undefined)
      assert.equal(adminPlan(exact, call([line], "ichor_preview"), undefined, undefined, c), undefined)
      assert.equal(adminPlan(exact, call([line]), undefined, undefined, c), undefined)
    }

    for (const forged of [
      call([send], "ichor_preview"),
      call([send]),
      call([{ ...line, target: f.project.id }], "ichor_preview"),
      call([{ ...line, scope: "workspace" }]),
      call([{ id: "setting.god.general.name", value: "line" }]),
      call([line, send]),
      call([line, send], "ichor_preview"),
      { name: "ichor_execute", arguments: { changes: [line], confirm: true } },
      { name: "ichor_execute", arguments: { changes: [line], compare: [send] } },
      { ...call([line]), actor: f.owner.id },
      [call([line], "ichor_preview")],
      [call([line])],
      call([line], "ichor_confirm"),
    ]) assert.equal(adminPlan(exact, forged, undefined, undefined, owner), undefined, "Accepted forged Enter proposal")

    console.log("Enter wording resolves to line or send and accepts only matching private proposals.")
  } finally {
    closeAdminSocket(memberSocket)
  }
} finally {
  f.close()
}
