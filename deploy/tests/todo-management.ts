/** Owner messages, scripted God decisions and real storage, including recovery without a model turn. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, RunTold } from "../../src/types.ts"

const tmp = mkdtempSync("/tmp/ichor-todo-management-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
try {
  const { all, get, save } = await import("../../src/store.ts")
  const { allOrders } = await import("../../src/orders.ts")
  const { writers } = await import("../../src/admin/writers.ts")
  const { todosDue } = await import("../../src/todos.ts")
  const { apply, buildTurn, wish } = await import("../../src/god.ts")
  const me = save("user", { id: "alex", name: "Alex", email: "alex@example.invalid", role: "owner", at: 1 })
  const models = { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" }
  const p = save("project", { id: "demo", name: "Demo", url: "https://example.invalid/demo.git",
    branch: "main", rule: "any", servers: [], push: "ask", models })
  let now = Date.now()
  let previous: RunTold | undefined
  const rows = () => all("todo").filter(t => t.project === p.id)
  function turn(text: string, todo?: object[]) {
    const note = wish(p, { by: me.id, text, at: ++now })
    const view = buildTurn(p, [note], "", { on: false, skills: [] }, previous, undefined, undefined, ++now)
    previous = view.told
    apply(p, [note], { reply: "Understood.", notes: [{ id: note.id, became: "answer" }], todo },
      { server: "local", thread: "test", link: "", model: models.god, started: now, told: view.told }, ++now)
    return view.message
  }

  turn("Keep track of the outstanding requests.", Array.from({ length: 8 }, (_, i) => ({ text: "Outstanding request " + i })))
  assert.equal(rows().length, 8)
  turn("Any news?")
  const later = turn("Which of our workspaces already have export enabled and which ones still need a rollout?")
  for (const t of rows()) assert.equal(later.split(t.text).length, 2, t.text)
  console.log("Later private turn includes all 8 open requests once.")

  const id = rows().find(t => t.text === "Outstanding request 7")!.id
  const item = () => get("todo", id)!
  const before = structuredClone(rows())
  const orders = await allOrders()
  for (const payload of [{ project: p.id, text: "New" }, { id, text: "Edited" }, { id, top: true },
    { id, when: null }, ...["done", "dropped", "open"].map(state => ({ id, state }))]) {
    assert.throws(() => orders.todo(payload, { id: me.id, owner: true, session: "test" }), /Only the God/)
  }
  assert.deepEqual(rows(), before)
  assert.equal(writers.has("order.todo"), false)
  console.log("All 7 direct order variants refused. No administration writer.")

  turn("Move Outstanding request 7 to the top", [{ id, do: "top" }])
  assert.equal(rows().sort((a, b) => a.order - b.order)[0]!.id, id)
  assert.match(turn("What should come first?"), /Outstanding request 7 \(priority 1\)/)
  turn("Rename Outstanding request 7 to Review invoices", [{ id, text: "Review invoices" }])
  turn("Reschedule Review invoices to January 2, 2099 at 10:00", [{ id, when: "2099-01-02 10:00" }])
  const when = item().when
  assert(when && "at" in when)
  turn("What is the schedule?", [{ id, when: null }])
  assert.deepEqual(item().when, when)
  turn("Clear the reminder for Review invoices", [{ id, when: null }])
  assert.equal(item().when, undefined)
  turn("Is Review invoices done?", [{ id, do: "done", why: "Looks old" }])
  assert.equal(item().state, "open")
  turn("Mark Review invoices done", [{ id, do: "done", why: "Owner confirmed" }])
  assert.equal(item().state, "done")
  turn("What is still open?", [{ id, do: "reopen" }])
  assert.equal(item().state, "done")
  const reopen = turn("Reopen Review invoices", [{ id: id.slice(-6), do: "reopen" }])
  assert(reopen.includes("Ended (done): [" + id.slice(-6) + "] Review invoices"))
  assert.equal(item().state, "open")
  turn("Cancel Review invoices", [{ id, do: "drop", why: "Owner cancelled" }])
  assert.equal(item().state, "dropped")
  assert.equal(rows().length, 8)
  console.log("One item kept its ID through priority, rename, scheduling, clearing, completion, reopening and cancellation.")

  const original = rows().find(t => t.state === "open")!
  const newer = save("todo", { ...original, id: "newer-copy", at: ++now, changed: now })
  const scheduled = save("todo", { ...original, id: "scheduled", at: ++now, changed: now, when })
  const other = save("todo", { ...original, id: "other-source", from: "elsewhere", at: ++now, changed: now })
  turn("How are things going?")
  assert.equal(get("todo", original.id)?.state, "done")
  for (const t of [newer, scheduled, other]) assert.deepEqual(get("todo", t.id), t)
  const pending = (asks: boolean) => {
    const m = wish(p, { by: me.id, text: asks ? "Wait for clarification" : "Explain the report", at: ++now })
    const reply = save("message", { id: "reply-" + m.id + "-" + now, project: p.id, from: "god", asks,
      text: asks ? "Which report?" : "The report totals daily sales.", at: ++now } satisfies Message)
    save("message", { ...m, note: "done", became: { kind: "answer", replyId: reply.id } })
    return m.id
  }
  const answered = pending(false), waiting = pending(true)
  assert(rows().some(t => t.from === answered))
  assert.deepEqual(todosDue(++now), [])
  assert.deepEqual(todosDue(++now), [])
  assert(!rows().some(t => t.from === answered))
  assert(rows().some(t => t.from === waiting && t.state === "open"))
  console.log("Ordinary reply reconciled exact duplicate. Scans recovered answered wish and kept clarification, separate request and reminder.")
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
