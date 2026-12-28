/** Each phase starts with empty memory against the same isolated TerraScale fixture. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Me } from "../../src/auth.ts"
import { ORDERS } from "../../src/rights.ts"
import { fakeTs } from "../fake-ts.ts"

const phase = process.argv[2]
const id = "pier", deadlineAt = 1_900_000_000_000
const empty = { watching: false, deadlineAt: null }, watching = { ...empty, watching: true }
if (!phase) {
  assert.equal(ORDERS["quest.watch"]?.who, "member", "Workspace members must be able to watch a visible quest")
  const db = fakeTs()
  try {
    for (const user of ["alex", "sam"]) {
      const email = user + "@example.invalid"
      db.seed("user", { id: user, name: user, email, role: user === "alex" ? "owner" : "guest", at: 1 })
      db.seedSession({ user, email, token: user })
    }
    db.seedSession({ user: "sam", email: "sam@example.invalid", token: "reconnected" })
    const harbor = { id: "harbor", name: "Harbor", members: ["sam"], url: "", branch: "main", rule: "any",
      servers: [], push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } }
    db.seed("project", harbor)
    db.seed("project", { ...harbor, id: "hill", name: "Hill", members: [] })
    const q = { id, project: harbor.id, n: 1, state: "asking", round: 1, title: "Pier", goal: "Paint", at: 2, by: "alex" }
    db.seed("quest", q)
    db.seed("quest", { ...q, id: "tower", project: "hill" })
    async function run(step: string) {
      const home = mkdtempSync("/tmp/ichor-quest-watch-")
      try {
        const child = Bun.spawn([process.execPath, import.meta.path, step], {
          env: { ...db.env, PATH: process.env.PATH, HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1",
            ICHOR_OWNER: "alex@example.invalid" }, stdout: "inherit", stderr: "inherit",
        })
        assert.equal(await child.exited, 0, step)
      } finally { rmSync(home, { recursive: true, force: true }) }
    }
    await run("write")
    const saved = db.privateRows("quest_watch")
    assert.equal(saved.length, 2)
    await run("read")
    assert.deepEqual(db.privateRows("quest_watch"), saved)
    await run("revoke")
    assert.equal(db.privateRows("quest_watch").length, 1)
    db.seed("project", { ...harbor, members: [] })
    await run("startup")
    assert.deepEqual(db.privateRows("quest_watch"), [])
    console.log("Private watches survived restart. Removal while offline was reconciled before reinvitation.")
  } finally { await db.close() }
} else {
  assert.match(process.env.TS_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/)
  const { openStore, settled, get, save, remove, listen } = await import("../../src/store.ts")
  const { live, sha } = await import("../../src/auth.ts")
  const { removePerson, invitePerson, setProjectRole } = await import("../../src/access.ts")
  const { allow } = await import("../../src/allow.ts")
  const { docsFor } = await import("../../src/shared.ts")
  const { orders } = await import("../../src/orders/quest-watch.ts")
  const { reconcileWatches, watchEntries, watchView } = await import("../../src/quest-watch.ts")
  await openStore()
  reconcileWatches()
  const alex = live(sha("alex"))!, sam = live(sha("sam"))!
  const request = (me: Me, fields: Record<string, unknown> = {}) => {
    const body = { id, ...fields }
    if (!me.owner) allow(me, "quest.watch", body)
    return orders["quest.watch"](body, me)
  }
  const row = () => watchEntries(id).find(entry => entry.user === sam.id)!
  const project = get("project", "harbor")!, q = get("quest", id)!
  const invite = () => invitePerson(alex, project.id, "sam@example.invalid")
  if (phase === "write") {
    assert.equal(q.by, alex.id)
    assert.notEqual(q.by, sam.id)
    assert.deepEqual(request(sam), empty)
    assert.throws(() => request({ ...sam, owner: true }, { deadlineAt }))
    assert.throws(() => request({ ...alex, trying: true }, { watching: true }))
    assert.throws(() => request(sam, { id: "tower", watching: true }))
    assert.throws(() => orders["quest.watch"]({ id: "tower" }, sam))
    assert.throws(() => request(alex, { id: "missing" }))
    assert.throws(() => request(sam, { deadlineAt }))
    assert.throws(() => orders["quest.watch"]({ id, deadlineAt: null }, sam))
    for (const bad of [{ id: 1 }, { id: "" }, { watching: 1 }, { watching: null }, { user: "sam" },
      { project: "hill" }, { since: 1 }, { generation: "fake" }, { owner: true }]) assert.throws(() => request(alex, bad))
    for (const bad of [0, -1, 1.1, NaN, Infinity, "123", Number.MAX_SAFE_INTEGER, 2 ** 53])
      assert.throws(() => request(alex, { deadlineAt: bad, watching: true }))
    assert.deepEqual(watchEntries(), [])
    const snapshots = () => JSON.stringify([docsFor(alex), docsFor(sam)])
    const before = snapshots(), changes: string[] = []
    const off = listen(c => changes.push(c.kind))
    const start = Date.now()
    assert.deepEqual(request(sam, { watching: true }), watching)
    const first = row()
    assert.ok(first.generation && first.since >= start && first.since <= Date.now())
    assert.deepEqual(request(live(sha("reconnected"))!, { watching: true }), watching)
    assert.deepEqual(row(), first)
    assert.deepEqual(request(alex), empty)
    assert.deepEqual(request(alex, { deadlineAt }), { ...empty, deadlineAt })
    request(alex, { watching: true })
    const generation = () => watchEntries().find(r => r.user === alex.id)!.generation
    const active = generation()
    request(alex, { deadlineAt: deadlineAt + 1 })
    assert.equal(generation(), active)
    assert.deepEqual(request(alex, { watching: false }), { ...empty, deadlineAt: deadlineAt + 1 })
    request(alex, { watching: true })
    assert.notEqual(generation(), active)
    assert.deepEqual(request(alex, { deadlineAt: null }), watching)
    request(alex, { deadlineAt })
    assert.deepEqual(request(sam), watching)
    off()
    assert.deepEqual(changes, [])
    assert.equal(snapshots(), before)
    console.log("Sam watched Alex's Q1. Reconnect preserved activation. No shared document changed.")
  } else if (phase === "read") {
    assert.deepEqual(request(sam), watching)
    assert.deepEqual(request(alex), { watching: true, deadlineAt })
    assert.equal(watchEntries("tower").length, 0)
  } else if (phase === "revoke") {
    const first = row()
    request(sam, { watching: false })
    assert.equal(row(), undefined)
    request(sam, { watching: true })
    assert.notEqual(row().generation, first.generation)
    setProjectRole(alex, project.id, sam.id, "owner", project.peopleRev ?? 0)
    assert.throws(() => request(sam, { deadlineAt }))
    removePerson(alex, project.id, sam.id)
    assert.throws(() => request(sam))
    invite()
    assert.deepEqual(request(sam), empty)
    assert.deepEqual(watchView(alex.id, id), { watching: true, deadlineAt })
    save("project", { ...project, archived: Date.now() })
    assert.throws(() => request(alex))
    save("project", project)
    assert.deepEqual(request(alex), empty)
    save("quest", { ...q, state: "paused" })
    assert.throws(() => request(alex, { deadlineAt }))
    request(sam, { watching: true })
    remove("quest", id)
    save("quest", q)
    assert.deepEqual(request(sam), empty)
    request(sam, { watching: true })
    console.log("Unwatch, removal and reinvitation, archive and quest deletion each cleared the affected watch.")
  } else {
    assert.equal(phase, "startup")
    invite()
    assert.deepEqual(request(sam), empty)
  }
  await settled()
  process.exit(0)
}
