// Script model output only. The prompt, stored notes, quests and answer path are real.
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Project, Run, RunTold } from "../../src/types.ts"

const tmp = mkdtempSync("/tmp/ichor-todo-conversation-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
let code = 0
try {
  const god = await import("../../src/god.ts")
  const { save, get, all, savePeople } = await import("../../src/store.ts")
  const { setOwnerTodo } = await import("../../src/todos.ts")
  const owner = save("user", { id: "alex", name: "Alex", role: "owner", at: 1, email: "alex@example.invalid" })
  const guest = save("user", { id: "sam", name: "Sam", role: "guest", at: 2, email: "sam@example.invalid" })
  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }
  const p: Project = save("project", { id: "demo", name: "Demo", url: "https://example.invalid/demo.git",
    branch: "main", rule: "any", servers: [], push: "ask", models })
  const peer = save("project", { ...p, id: "peer", name: "Harbor" })
  const project = () => get("project", p.id)!
  let now = Date.now()
  const note = (text: string, by = owner.id) => god.wish(project(), { text, by, at: ++now })
  const tag = (m: Message) => m.id.slice(-6)
  const answer = (m: Message) => ({ id: tag(m), became: "answer" })
  let told: RunTold | undefined
  function prompt(notes: Message[], previous = told) {
    const built = god.buildTurn(project(), notes, "", { on: false, skills: [] }, previous, undefined, undefined, ++now)
    const run: Run = { started: now, server: "local", thread: "demo", link: "t3://test/demo", model: models.god,
      told: built.told, heardNews: built.heardNews, heardMissed: built.heardMissed }
    told = built.told
    return { ...built, run }
  }
  const privateText = "Reconcile private ledger"
  const other = setOwnerTodo({ project: p.id, text: privateText }, ++now)
  const a = note("Build CSV export. Once live, send me usage instructions.")
  const first = prompt([a])
  assert(first.full && first.message.includes(privateText))
  assert.match(first.message, /Capture concrete unfinished/)
  const scripted = {
    reply: "I’ll send the instructions when export ships.",
    notes: [{ id: tag(a), became: "quest" }],
    quests: [{ title: "Build CSV export", goal: "Export records to CSV", notes: [tag(a)] }],
    todo: [{ note: tag(a), text: "Send usage instructions", when: "after Build CSV export" }],
  }
  assert.equal(god.apply(project(), [a], scripted, first.run, ++now).length, 0)
  const q = all("quest").find(x => x.project === p.id)!
  const task = all("todo").find(t => t.from === a.id)!
  assert.deepEqual(task.when, { after: q.id })
  const b = note("What format is the export?")
  const delta = prompt([b])
  assert(delta.message.includes(task.text))
  god.apply(project(), [b], { reply: "CSV.", notes: [answer(b)] }, delta.run, ++now)
  assert.equal(all("todo").length, 2)

  // Rehydrate the continuation snapshot. The task is unchanged, its quest and owner news changed.
  told = JSON.parse(JSON.stringify(told))
  save("quest", { ...q, state: "working", title: "CSV download" })
  setOwnerTodo({ id: other.id, text: privateText + " Friday" }, ++now)
  const c = note("Instead, send a short guide on January 2, 2099 at 09:00.")
  const d = note("What does CSV mean?")
  const resumed = prompt([c, d])
  assert(!resumed.full && resumed.message.includes("CSV download"))
  assert(resumed.message.includes("Still open:") && resumed.message.includes(task.id.slice(-6)))
  assert(resumed.message.includes("To-do updates:") && resumed.message.includes("Friday"))
  const edit = { reply: "I’ll defer it.", notes: [answer(c)],
    todo: [{ note: tag(c), id: task.id.slice(-6), text: "Send a short guide", when: "2099-01-02 09:00" }] }
  assert.deepEqual(god.apply(project(), [c, d], edit, resumed.run, ++now).map(m => m.id), [d.id])
  assert(get("todo", other.id)?.news)
  const revised = get("todo", task.id)!
  assert.equal(revised.text, "Send a short guide")
  assert(revised.when && "at" in revised.when)
  told = undefined // read.ts requests a full resend after a partial answer.
  const retry = prompt([d])
  assert(retry.message.includes(revised.text) && retry.message.includes("To-do updates:"))
  god.apply(project(), [d], { reply: "Comma-separated values.", notes: [answer(d)] }, retry.run, ++now)
  assert(!get("todo", other.id)?.news)

  const check = note("Is the guide ready?")
  const inquiry = prompt([check])
  god.apply(project(), [check], { reply: "Still pending.", notes: [answer(check)], todo: [
    { note: tag(check), id: task.id, do: "done" },
    { note: tag(check), text: revised.text, do: "drop" },
    { note: "foreign-note", id: other.id, do: "drop" },
  ] }, inquiry.run, ++now)
  assert.equal(get("todo", task.id)?.state, "open")
  assert.equal(get("todo", other.id)?.state, "open")
  const cancel = note("Cancel the short guide.")
  const last = prompt([cancel])
  assert(last.message.includes(revised.text) && !last.message.includes(privateText))
  god.apply(project(), [cancel], { reply: "Cancelled.", notes: [answer(cancel)],
    todo: [{ note: tag(cancel), id: task.id.slice(-6), do: "drop" }] }, last.run, ++now)
  assert.equal(get("todo", task.id)?.state, "dropped")
  const before = all("message").filter(m => m.todos).length
  god.apply(project(), [a], scripted, first.run, ++now)
  assert.equal(all("message").filter(m => m.todos).length, before)
  assert.equal(all("todo").length, 2)
  assert.equal(all("quest").length, 1)

  // Reply to the God’s promise after a newer commitment has taken its place in the conversation.
  const layout = note("Send the print preview once I supply the layout.")
  god.apply(project(), [layout], { reply: "I’ll send it then.", notes: [answer(layout)],
    todo: [{ note: tag(layout), text: "Send print preview" }] }, prompt([layout]).run, ++now)
  const preview = all("todo").find(t => t.from === layout.id)!
  const promise = get("message", get("message", layout.id)!.became!.replyId!)!
  const later = note("Wait for my figures before preparing the budget.")
  god.apply(project(), [later], { reply: "I’ll wait.", notes: [answer(later)],
    todo: [{ note: tag(later), text: "Prepare budget" }] }, prompt([later]).run, ++now)
  const status = note("How is the export going?")
  god.apply(project(), [status], { reply: "In progress.", notes: [answer(status)] }, prompt([status]).run, ++now)
  const defer = god.wish(project(), { text: "Defer that until March 1, 2099 at 09:00.", by: owner.id, at: ++now,
    re: { from: "god", message: promise.id, text: promise.text } })
  const continuation = prompt([defer])
  assert(!continuation.full)
  assert(continuation.message.includes(preview.id.slice(-6)) && continuation.message.includes(preview.text), continuation.message)
  god.apply(project(), [defer], { reply: "Deferred.", notes: [answer(defer)],
    todo: [{ note: tag(defer), id: preview.id.slice(-6), when: "2099-03-01 09:00" }] }, continuation.run, ++now)
  const schedule = get("todo", preview.id)?.when
  assert(schedule && "at" in schedule)
  assert.equal(all("todo").find(t => t.from === later.id)!.when, undefined)

  savePeople(p.id, [guest.id], [])
  for (const by of [owner.id, guest.id, peer.id]) {
    const m = note("Any news?", by)
    const view = prompt([m])
    assert(!view.message.includes(privateText) && !view.heardNews && !view.told.todos)
    told = undefined
    const fresh = prompt([m])
    assert(!fresh.message.includes(privateText))
    if (by !== owner.id) assert(!fresh.message.includes("- todo:"))
    god.apply(project(), [m], { reply: "No.", notes: [answer(m)],
      todo: [{ id: other.id, note: tag(m), do: "drop" }] }, fresh.run, ++now)
    assert.equal(get("todo", other.id)?.state, "open")
    assert.equal(get("todo", other.id)?.text, privateText + " Friday")
  }
  console.log("Owner prompts, linked follow-up, resumed edit, partial retry, cancellation, replay and private list boundaries passed.")
} catch (err) {
  console.error(err)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
  process.exit(code)
}
