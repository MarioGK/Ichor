import assert from "node:assert/strict"
import { adminFixture } from "../admin-fixture.ts"
import type { ProjectRepo } from "../../src/types.ts"

const id = "setting.god.general.repos"
const docs = { id: "docs", name: "docs", url: "https://example.org/docs.git", branch: "main" }
const f = await adminFixture(id)
const { preview } = await import("../../src/capabilities/preview.ts")
const { context } = await import("../../src/capabilities/access.ts")
const { getAdmin } = await import("../../src/admin/journal.ts")
const { adminReceipt } = await import("../../src/admin/execute.ts")
const { MAX_EXTRA_REPOS } = await import("../../src/repos.ts")
const project = f.project.id
const current = () => f.get("project", project)!
const saved = () => current().repos ?? []

async function change(value: unknown, expected: ProjectRepo[]) {
  const x = { id, value }
  const old = structuredClone(saved())
  const before = current()
  const item = preview(f.context(), [x]).items[0]!
  assert.deepEqual(item.before.current, old)
  assert.deepEqual(item.after.current, expected)
  assert.equal(item.status, "changed")
  assert.equal(item.noOp, false)
  const plan = await f.preview(x)
  assert.equal(plan.status, "confirmation", plan.reason)
  assert.ok(plan.previewId)
  assert.strictEqual(current(), before)
  const result = await f.confirm(plan.previewId)
  assert.equal(result.status, "verified", result.reason)
  assert.ok(result.operationId && result.undo)
  assert.deepEqual(saved(), expected)
  if (!expected.length) assert.ok(!Object.hasOwn(current(), "repos"))
  assert.deepEqual(f.inspect(f.context(), id)?.current, expected)
  const record = getAdmin(f.context(), result.operationId)!
  const receipt = adminReceipt(f.context(), record).items[0]!
  assert.deepEqual(receipt.before, old)
  assert.deepEqual(receipt.after, expected)
  assert.deepEqual(record.items[0]!.inverse, old)
  const unchanged = current()
  const repeat = preview(f.context(), [x]).items[0]!
  assert.equal(repeat.status, "unchanged")
  assert.equal(repeat.noOp, true)
  assert.equal((await f.preview(x)).status, "blocked")
  assert.strictEqual(current(), unchanged)
  return result.operationId
}

async function undo(operation: string, expected: ProjectRepo[]) {
  const before = current()
  const plan = await f.undo(operation)
  assert.equal(plan.status, "confirmation", plan.reason)
  assert.ok(plan.previewId)
  assert.strictEqual(current(), before)
  const result = await f.confirm(plan.previewId)
  assert.equal(result.status, "verified", result.reason)
  assert.deepEqual(saved(), expected)
  assert.deepEqual(f.inspect(f.context(), id)?.current, expected)
}

async function reject(value: unknown, target?: string) {
  const before = current()
  const result = await f.preview({ id, value, ...(target && { target }) })
  assert.equal(result.status, "blocked")
  assert.equal(result.previewId, undefined)
  assert.strictEqual(current(), before)
  assert.ok(!JSON.stringify(result).includes(f.canary))
}

try {
  assert.deepEqual(saved(), [])
  const first = await change([docs], [docs])
  const privateTurn = f.context()
  assert.equal(privateTurn.project!.url, "")
  assert.ok(!JSON.stringify(privateTurn).includes(docs.url))
  assert.ok(!JSON.stringify(privateTurn).includes(current().url))
  assert.equal(f.inspect(context(f.owner, { project, audience: "shared" }), id), undefined)
  assert.equal(f.inspect(context(f.manager, { project: f.sharedProject.id, audience: "private" }), id), undefined)
  assert.equal(getAdmin(context(f.owner, { project: "foreign", audience: "private" }), first), undefined)
  await undo(first, [])
  console.log("docs: [] to verified private repository and back, repeat unchanged")

  const second = "git@example.org:team/manual.git"
  const third = "https://example.org/other.git"
  const normalized = [docs,
    { id: "private-2", name: "Manual", url: second, branch: "stable", live: "https://example.org/" },
    { id: "private-3", name: "Private", url: third, branch: "main" }]
  const operation = await change([{ url: docs.url },
    { id: " PRIVATE ", name: " Manual ", url: second, branch: "stable", live: " https://EXAMPLE.org " },
    { name: "Private", url: third, branch: "" }], normalized)
  await undo(operation, [])
  await change(normalized, normalized)
  await undo(await change([], []), normalized)
  console.log("Canonical defaults, primary and repeated ID collisions, live address, clear and exact Undo")

  const rows = Array.from({ length: MAX_EXTRA_REPOS + 1 }, (_, i) => ({ url: "https://example.org/r" + i }))
  const limit = rows.slice(0, MAX_EXTRA_REPOS)
  const full = await change(limit, limit.map(({ url }, i) => ({
    id: "r" + i, name: "r" + i, url, branch: "main",
  })))
  await undo(full, normalized)
  for (const value of [
    null, {}, [null], [{}], rows, [{ ...docs, extra: true }], [{ ...docs, id: 2 }],
    [{ ...docs, branch: "../main" }], [{ ...docs, name: f.canary }],
    [{ url: "git@example.invalid:PRIVATE.git" }], [docs, { url: "git@example.org:DOCS" }],
    [{ url: "file:///local" }], [{ url: "https://user:pass@example.org/docs" }],
    [{ url: docs.url + "?key=value" }], [{ url: docs.url + "#private" }],
    [{ url: "https://127.0.0.1/docs" }], [{ url: "git@invalid" }],
    [{ ...docs, live: "https://localhost/status" }], [{ ...docs, live: "https://example.org/?q=x" }],
    [{ ...docs, id: "a".repeat(64) }, { url: third, id: "a".repeat(64) }],
  ]) await reject(value)
  await reject([], "foreign")
  for (const row of [{ ...docs, id: "UPPER" }, { ...docs, url: docs.url + "?private=value" }]) {
    f.save("project", { ...current(), repos: [row] })
    await reject([])
    assert.ok(!JSON.stringify(f.inspect(f.context(), id)).includes("?private"))
  }
  f.save("project", { ...current(), repos: normalized })
  const stale = await f.preview({ id, value: [] })
  assert.ok(stale.previewId)
  f.save("project", { ...current(), branch: "develop" })
  assert.equal((await f.confirm(stale.previewId)).status, "blocked")
  assert.deepEqual(saved(), normalized)
  const pending = await f.preview({ id, value: [] })
  assert.ok(pending.previewId)
  f.sessions.del(f.owner.session)
  assert.equal((await f.confirm(pending.previewId)).status, "blocked")
  assert.equal(f.inspect(privateTurn, id), undefined)
  assert.deepEqual(saved(), normalized)
  console.log("Invalid, unsafe, non-restorable, wrong-scope, stale and revoked edits refused")
} finally {
  f.close()
}
