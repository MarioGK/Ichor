import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Fresh, Message, Project } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-fresh-notes-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { save, get, newId } = await import("../../src/store.ts")
  const { startFresh } = await import("../../src/god.ts")
  const { docsFor } = await import("../../src/shared.ts")
  const { orders } = await import("../../src/orders/fresh.ts")
  const { FreshDialog, FreshLine } = await import("../../src/web/fresh.tsx")
  const owner = { id: "owner", owner: true, session: "test" }
  const workspace = (id: string) => save("project", {
    id, name: id, url: "", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "test", leader: "test", party: "test", judge: "test", helper: "test" },
    memory: [{ id: "fact", text: "Keep me", at: 1 }],
  })
  const note = (p: Project, extra: Partial<Message> = {}) => save("message", {
    id: newId(), project: p.id, at: 1, from: "you", text: "Question", note: "open", missed: 2, ...extra,
  })
  const dialog = (project: Project, openNotes: Message[]) => renderToStaticMarkup(createElement(FreshDialog, {
    open: true, project, openNotes, onClose() {}, currentFreshId: "", factCount: 1,
  }))
  const markup = (line: Fresh) => renderToStaticMarkup(createElement(FreshLine, { line, guest: false }))
  const other = note(workspace("other"))

  for (const action of ["keep", "drop"]) {
    const p = workspace(action)
    const old = note(p, { state: "failed" })
    for (let i = 0; i < 301; i++) note(p, { at: i + 2, note: "done" })
    const wake = note(p, { wake: { quest: "q", n: 1 } })
    const todo = note(p, { todo: { id: "t", why: "now" } })
    const excluded = [wake, todo, other]
    // Exercise the existing dialog before importing any new helper on the old revision.
    const mixed = [old, ...excluded, old]
    assert.match(dialog(p, mixed), /1 open message is not dealt with yet/)
    assert.doesNotMatch(dialog(p, excluded), /Drop them instead/)
    const messages = docsFor(owner).message
    const html = dialog(p, messages)
    assert.match(html, /1 open message is not dealt with yet/)
    assert.match(html, /Drop them instead/)
    assert.match(html, /Also forget what it remembers \(1 fact\)/)
    assert.doesNotMatch(html, /\bchecked\b/)

    const { freshNoteIds } = await import("../../src/fresh-notes.ts")
    const ids = freshNoteIds(p.id, messages)
    assert.deepEqual(ids, [old.id])
    assert.deepEqual(freshNoteIds(p.id, mixed), ids)
    const dropping = action === "drop"
    const line = startFresh({ project: p.id, after: "", ...(dropping && { drop: [...ids, ...excluded.map(m => m.id)] }) })
    assert.ok(line)
    const stored = get("project", p.id)!
    assert.deepEqual(stored.fresh, [line])
    assert.deepEqual(stored.memory, p.memory)
    const saved = get("message", old.id)!
    if (dropping) {
      assert.equal(saved.note, "done")
      assert.equal(saved.became?.kind, "dropped")
      assert.equal(line.kept ?? 0, 0)
      assert.doesNotMatch(markup(line), /kept/)
    } else {
      assert.equal(saved.note, "open")
      assert.equal(saved.missed, 0)
      assert.equal(saved.state, undefined)
      assert.equal(line.kept, 1)
      assert.match(markup(line), /1 open message kept/)
    }
    for (const m of excluded) assert.deepEqual(get("message", m.id), m)
    assert.equal(startFresh({ project: p.id, after: "", drop: ids, forget: true }), undefined)
    assert.deepEqual(get("message", old.id), saved)
    assert.deepEqual(get("project", p.id), stored)
    console.log(action, "older than 301 messages, kept", line.kept ?? 0)
  }

  const p = workspace("many")
  const chosen = Array.from({ length: 501 }, () => note(p))
  const { freshNoteIds } = await import("../../src/fresh-notes.ts")
  const drop = freshNoteIds(p.id, docsFor(owner).message)
  assert.equal(drop.length, chosen.length)
  assert.match(dialog(p, chosen), /501 open messages are not dealt with yet/)
  const later = note(p, { at: 2 })
  const request = { project: p.id, after: "", drop }
  assert.throws(() => orders.fresh({ ...request, drop: [...drop, "invalid id"] }))
  assert.throws(() => orders.fresh({ ...request, drop: Array(4000).fill("a".repeat(80)) }))
  assert.equal(get("project", p.id)?.fresh, undefined)
  for (const m of chosen) assert.deepEqual(get("message", m.id), m)
  orders.fresh(request)
  for (const m of chosen) {
    const saved = get("message", m.id)!
    assert.equal(saved.note, "done")
    assert.equal(saved.became?.kind, "dropped")
  }
  assert.equal(get("message", later.id)?.note, "open")
  const line = get("project", p.id)!.fresh!.at(-1)!
  assert.equal(line.kept, 1)
  assert.match(markup(line), /1 open message kept/)
  console.log("Dropped", drop.length, "selected messages, kept", line.kept, "later message")
} finally {
  rmSync(home, { recursive: true, force: true })
}
