import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeTs } from "../fake-ts.ts"
import type { AdminIntent } from "../../src/admin/journal.ts"

const role = process.argv[2]
const secret = "Bearer sk_live_1234567890abcdefgh"
const email = "root@example.invalid"
if (!role) {
  const home = mkdtempSync(join(tmpdir(), "admin-recovery-"))
  let refuse = "admin_claim"
  const server = fakeTs({
    async beforeCreate(_, id) {
      if (refuse && id.startsWith(refuse + "__")) {
        refuse = ""
        return Response.json({ error: { code: "forbidden", message: secret } }, { status: 403 })
      }
    },
  })
  async function run(name: string) {
    const child = Bun.spawn([process.execPath, import.meta.path, name], {
      env: { HOME: home, ICHOR_HOME: join(home, name), ICHOR_OWNER: email, PATH: process.env.PATH, ...server.env },
      stdout: "inherit", stderr: "pipe",
    })
    const timer = setTimeout(() => child.kill(), 25_000)
    try {
      const errors = await new Response(child.stderr).text()
      assert.ok(!errors.includes(secret), "storage error leaked")
      assert.equal(await child.exited, 0, name + " " + errors)
    } finally { clearTimeout(timer) }
  }
  try {
    for (const id of ["root", "other"]) {
      const address = id + "@example.invalid"
      server.seed("user", { id, name: id, email: address, role: id === "root" ? "owner" : "guest", at: 1 })
      server.seedSession({ user: id, token: id + secret, email: address })
    }
    for (const id of ["one", "two"]) server.seed("project", {
      id, name: id, url: "", branch: "main", models: {}, rule: "any", servers: [], push: "ask",
      members: ["other"], fallback: "auto",
    })
    // Both versions can load a claim left by an interrupted writer. Without
    // operation-specific evidence, startup must mark it uncertain.
    server.seedPrivate("admin_intent", "interrupted", {
      operationId: "interrupted", actor: "other", workspace: "two",
      items: [{ id: "setting.god.models.fallback", resource: "two", revision: 1 }],
    })
    server.seedPrivate("admin_claim", "interrupted.0", { nonce: "prior-process" })
    await run("interrupted")
    assert.equal(server.privateRows("admin_uncertain").length, 1, "Restart must flag the interrupted claim as uncertain")
    assert.equal(server.get("project", "two")?.fallback, "auto")
    await run("refused")
    assert.equal(refuse, "")
    assert.equal(server.get("project", "one")?.fallback, "auto")
    refuse = "admin_receipt"
    await run("lost")
    assert.equal(refuse, "")
    assert.equal(server.get("project", "one")?.fallback, "ask")
    assert.equal(server.privateRows("admin_evidence").length, 1)
    assert.equal(server.privateRows("admin_receipt").length, 0)
    await run("restart")
    assert.equal(server.get("project", "one")?.fallback, "auto")
    await run("ambiguous")
    await run("again")
    assert.equal(server.get("project", "one")?.fallback, "ask")
    for (const row of server.rawCollection("private_kv").values()) {
      if (String(row.ns).startsWith("admin_")) assert.ok(!JSON.stringify(row).includes(secret))
    }
    assert.ok(!JSON.stringify(server.docs("project")).includes("operationId"))
    console.log("Administration claims, lost receipts, restart, undo, manual edits, privacy and recovery limits passed")
  } finally {
    await server.close()
    rmSync(home, { recursive: true, force: true })
  }
} else {
  assert.match(process.env.TS_URL ?? "", /^http:\/\/127\.0\.0\.1:\d+$/)
  const { openStore, save, get, confirmWrite } = await import("../../src/store.ts")
  await openStore()
  if (role === "interrupted") {
    if (await Bun.file(new URL("../../src/admin/journal.ts", import.meta.url)).exists()) {
      const { startAdminRecovery } = await import("../../src/admin/journal.ts")
      await startAdminRecovery()
    }
    process.exit(0)
  }
  const { live, sha } = await import("../../src/auth.ts")
  const { context } = await import("../../src/capabilities/access.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { beginAdmin, advanceAdmin, getAdmin, listAdmin, adminRevision, startAdminRecovery } =
    await import("../../src/admin/journal.ts")
  const account = (id: string) => live(sha(id + secret))!
  const here = { audience: "private", project: "one" } as const
  const c = context(account("root"), here)
  const resource = { kind: "project", id: "one" } as const
  const project = () => get("project", "one")!
  const write = (fallback: "auto" | "ask") => { save("project", { ...project(), fallback }) }
  const intent = (name: string, after: "auto" | "ask" = "ask", undoOf?: string): AdminIntent => ({
    requestId: name + secret, identity: sha(name), turn: secret, origin: secret, source: "god", undoOf,
    items: [{ resource, revision: adminRevision(resource), id: "setting.god.models.fallback",
      before: project().fallback, after, reversible: true }],
  })
  let calls = 0
  const effect = (after: "auto" | "ask" = "ask") => ({
    resource, ready: () => true,
    apply() {
      assert.ok(privateTable("admin_claim").all().length)
      calls++
      write(after)
    },
    verify: () => project().fallback === after,
  })
  const history = () => listAdmin(c)
  if (role === "refused" || role === "lost") {
    const request = intent("change")
    const op = await beginAdmin(c, request)
    assert.deepEqual(await beginAdmin(c, request), op)
    await assert.rejects(beginAdmin(c, { ...request, identity: sha("different") }))
    await assert.rejects(advanceAdmin(c, op.operationId, 0, effect()), /unavailable/)
    assert.equal(calls, role === "lost" ? 1 : 0)
    assert.equal(history()[0]?.items[0]?.phase, role === "lost" ? "uncertain" : "prepared")
  } else if (role === "restart") {
    await startAdminRecovery()
    const op = history()[0]!
    assert.equal(op.items[0]?.phase, "verified")
    assert.equal(op.items[0]?.result?.revision, adminRevision(resource))
    assert.equal((await advanceAdmin(c, op.operationId, 0, effect())).items[0]?.phase, "verified")
    assert.equal(calls, 0)
    assert.equal(getAdmin(context(account("other"), here), op.operationId), undefined)
    assert.deepEqual(listAdmin(context(account("root"), { ...here, project: "two" })), [])
    assert.deepEqual(listAdmin(context(account("root"), { ...here, audience: "shared" })), [])
    assert.ok(!JSON.stringify(op).includes(c.me.session))
    const undo = await beginAdmin(c, intent("undo", "auto", op.operationId))
    const competing = await beginAdmin(c, intent("competing", "auto", op.operationId))
    const results = await Promise.all([undo, competing].map(r => advanceAdmin(c, r.operationId, 0, effect("auto"))))
    assert.deepEqual(results.map(r => r.items[0]?.phase).sort(), ["conflicted", "verified"])
    assert.equal(calls, 1)
    assert.equal(getAdmin(c, op.operationId)?.items[0]?.phase, "reversed")
    const winner = results.find(r => r.items[0]?.phase === "verified")!
    const rev = adminRevision(resource)
    write("ask")
    write("auto")
    await confirmWrite("project", "one")
    assert.ok(adminRevision(resource) > rev)
    const stale = await beginAdmin(c, intent("stale", "ask", winner.operationId))
    assert.equal((await advanceAdmin(c, stale.operationId, 0, effect())).items[0]?.phase, "conflicted")
    assert.equal(calls, 1)
    // A concurrent save of the exact same value is still a different write.
    const other = context(account("root"), { ...here, project: "two" })
    const second = { ...resource, id: "two" }
    const race = intent("race")
    const pending = await beginAdmin(other, { ...race, items: [{
      ...race.items[0]!, resource: second, revision: adminRevision(second),
    }] })
    const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
    const replace = () => save("project", { ...get("project", "two")!, fallback: "ask" })
    const applying = advanceAdmin(other, pending.operationId, 0, {
      resource: second, ready: () => true,
      async apply() { replace(); started.resolve(); await release.promise },
      verify: () => get("project", "two")?.fallback === "ask",
    })
    await started.promise
    replace()
    release.resolve()
    await assert.rejects(applying, /unavailable/)
    assert.equal(getAdmin(other, pending.operationId)?.items[0]?.phase, "uncertain")
    privateTable("sessions").del(c.me.session)
    assert.deepEqual(history(), [])
  } else if (role === "ambiguous") {
    const op = await beginAdmin(c, intent("ambiguous"))
    await assert.rejects(advanceAdmin(c, op.operationId, 0, { ...effect(), verify: () => false }))
    assert.equal(calls, 1)
    await startAdminRecovery()
  } else {
    for (let n = 0; n < 5; n++) await startAdminRecovery()
    const op = history()[0]!
    assert.equal(op.items[0]?.phase, "uncertain")
    assert.equal(op.items[0]?.attempts, 3)
    await advanceAdmin(c, op.operationId, 0, effect())
    assert.equal(calls, 0)
  }
  process.exit(0)
}
