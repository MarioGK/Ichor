/** Isolated owner order, real Git history, synthetic archive and loopback Agent 37 + TerraScale. */
import assert from "node:assert/strict"
import { chmodSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Order } from "../../src/orders.ts"
import type { KeptTask } from "../../src/engine/kept.ts"
import { rentalFixture } from "../rental-archive-fixture.ts"
import { storeFaults } from "../store-faults.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-archive-"))
const storage = await storeFaults()
const now = Date.now(), made = 1798283584884, asleep = 1798528731368
const project = "fixture", id = "a37-f57684", instance = "fixture-37"
const target = { id, instance, made, asleep }
const box = { id: instance, metadata: { server: id, project, ichor: "ichor-rent" }, status: "sleeping", updated_at: new Date(asleep).toISOString() }
const writes: string[] = []
let visible = true, exists = true, reads = 0, detail = box
let onRead = () => {}, onDelete = () => {}
let outcome = "deleted", status = 200, duplicate = false, badMissing = false
let redirected = 0
const provider = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(r) {
  const path = new URL(r.url).pathname
  if (r.method === "GET") { ++reads; onRead() }
  if (path === "/wrong") { redirected++; return Response.json(box) }
  if (r.method === "GET" && path === "/v1/instances") return Response.json({ data: visible ? duplicate ? [box, { ...box, id: "alias" }] : [box] : [] })
  if (status === 307) return Response.redirect(new URL("/wrong", r.url), 307)
  if (!exists && badMissing) return Response.json(null)
  if (r.method === "GET" && path === "/v1/instances/" + instance) return exists
    ? Response.json(detail, { status }) : Response.json({ error: "not_found" }, { status: 404 })
  writes.push(r.method + " " + path)
  if (r.method === "DELETE" && path === "/v1/instances/" + instance) {
    onDelete()
    if (outcome === "redirect") return Response.redirect(new URL("/wrong", r.url), 307)
    if (outcome === "accepted") return Response.json({ id: instance, status: "deleted" }, { status: 202 })
    visible = exists = false
    return new Response(null, { status: 204 })
  }
  return new Response(null, { status: 400 })
} })
try {
  Object.assign(process.env, { ...storage.env, TS_KEY_FILE: "", HOME: home, T3CODE_HOME: home, ICHOR_HOME: home,
    ICHOR_TEST: "1", ICHOR_RENT_NAME: "ichor-rent", ICHOR_OWNER: "owner@example.invalid", AGENT37_KEY: "synthetic-provider",
    AGENT37_URL: provider.url.origin + "/v1", AGENT37_EXEC_URL: provider.url.origin + "/x" })
  const { all, get, save, openStore, settled } = await import("../../src/store.ts")
  await import("../../src/god.ts")
  await openStore()
  const { privateTable } = await import("../../src/private-store.ts")
  const { live, sha } = await import("../../src/auth.ts")
  const { allOrders } = await import("../../src/orders.ts")
  const orders = await allOrders() as Record<string, Order>
  const login = { hash: sha("fixture-cookie"), via: "ts", user: "operator", email: "owner@example.invalid", until: now + 120_000 }
  privateTable<typeof login>("sessions").set(login.hash, login)
  const owner = live(login.hash)!
  const fixture = rentalFixture(home, target, project)
  save("project", { id: project, name: "Test", url: fixture.remote, branch: "main", rule: "any",
    servers: [], push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  save("server", { id, ssh: null, on: false, rented: { instance, state: "asleep", project, made, idle_since: asleep } })
  save("server", { id: "owned", ssh: "owned.invalid", on: true, load: { at: now, online: true, cores: 4, load1: 0, freeGb: 5, totalGb: 10 } })
  for (const q of fixture.quests) save("quest", q)
  for (const t of fixture.tasks) save("task", t)
  await settled()
  await assert.rejects(async () => orders["rent.retire"]!({ id, instance, made }, owner), /retained/)
  assert.deepEqual(writes, [])
  console.log("Routine rent.retire refused all three retained checkouts, zero provider changes.")
  assert.equal(typeof orders["rent.archive"], "function", "A separately authorized archive order is required for this sleeping disk.")
  const { sha256, stamp } = await import("../../src/rental-archive-proof.ts")
  const { inventory, seal } = await import("../verify-rental-archive.ts")
  const { byAgent, reserve } = await import("../../src/servers.ts")
  const { wanted } = await import("../../src/agent37.ts")
  const { collectStoreThreads } = await import("../../src/threads.ts")
  const { retainedWork, protectedDisk } = await import("../../src/worker-backup.ts")
  let gitReads = 0
  byAgent.run = async (server, script, env) => {
    assert.equal(server.id, "owned")
    ++gitReads
    assert.ok(!JSON.stringify(env).includes(fixture.remote))
    const r = Bun.spawnSync(["bash", "-c", script], { env: { HOME: home, PATH: process.env.PATH!, GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null", ...env }, cwd: home })
    return { ok: r.success, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  const call = async (data: object, me = owner) => (await orders["rent.archive"]!({ ...target, ...data }, me) as any).rentalArchive
  const inspect = { action: "inspect" }
  for (const who of [{ ...owner, owner: false }, { ...owner, trying: true as const }, { ...owner, id: "guest" },
    { ...owner, session: "wrong" }]) await assert.rejects(call(inspect, who), /owner/)
  for (const bad of [{ id: "*" }, { instance: "other" }, { action: "end" }, { force: true }, { made: 1 }, { asleep: asleep + 1 },
    { action: "retire", digest: "a".repeat(64) }]) await assert.rejects(call({ ...inspect, ...bad }))
  assert.equal(reads, 0)
  assert.equal(gitReads, 0)
  console.log("Members, read-only sessions, stale identity, malformed and unconfirmed orders refused before I/O.")
  const original = (await call(inspect)).target
  assert.equal(original.members.length, 3)
  const manifest = join(home, "rental-archive.json"), snapshot = join(home, "snapshot.json")
  writeFileSync(snapshot, JSON.stringify(original))
  const build = (originOnly = false) => inventory(snapshot, join(home, "fixture-"), join(home, "verified-laptop.log"), originOnly)
  const data = build()
  const offline = (name: string, ...args: string[]) => Bun.spawnSync([process.execPath,
    join(import.meta.dir, "../verify-rental-archive.ts"), name, snapshot, join(home, "fixture-"), join(home, "verified-laptop.log"), ...args],
    { env: { HOME: home, PATH: process.env.PATH!, TMPDIR: home }, stdout: "pipe", stderr: "pipe" })
  assert.deepEqual(JSON.parse(offline("inspect").stdout.toString()), data.summary)
  const review = { checked: now, decision: "retire-this-disk-and-keep-queued-turns-archived", snapshot: data.summary.snapshot, inventory: data.digest,
    encrypted: data.summary.encrypted, plain: data.summary.plain, bundle: data.summary.bundle,
    ownerDecision: sha256("approval"), uninterruptedSleep: sha256("continuity"), writerCheck: sha256("writers"),
    coverageCheck: sha256("other files"), active: 0, dispatchable: 0, background: 0, requests: 0, unpreserved: 0,
    launches: data.summary.launches.map(record => ({ record, inactiveEvidence: sha256("inactive") })) }
  const proof = seal(data, review)
  const reviewPath = join(home, "review.json")
  writeFileSync(reviewPath, JSON.stringify(review))
  assert.equal(offline("seal", reviewPath).stdout.toString(), JSON.stringify(proof) + "\n")
  writeFileSync(reviewPath, JSON.stringify({ ...review, ownerDecision: "private-token" }))
  const denied = offline("seal", reviewPath)
  assert.equal(denied.exitCode, 1)
  assert.equal(denied.stdout.length, 0)
  assert.ok(!denied.stderr.toString().includes("private-token"))
  const install = (value: unknown) => {
    const bytes = JSON.stringify(value) + "\n"
    writeFileSync(manifest, bytes, { mode: 0o600 })
    return sha256(bytes)
  }
  let digest = install(proof)
  const verify = (d = digest) => call({ action: "verify", digest: d })
  const retire = (confirmation: string) => call({ action: "retire", digest, confirmation })
  const receipt = () => call({ action: "receipt", digest })
  const safe = (x: unknown) => {
    const json = JSON.stringify(x)
    for (const marker of ["private-title", "private-attempt", "private-token", "not-for-logs", "Private fixture",
      "synthetic-provider", "synthetic ciphertext", "fixture-cookie", "mcp:", fixture.remote]) assert.equal(json.includes(marker), false, marker)
  }
  safe(original)
  assert.equal(proof.queue.length, 9)
  assert.equal(proof.checkouts.length, 80)
  assert.equal(proof.target.members[0]!.launch?.branch, fixture.separate)
  const approved = await verify()
  assert.equal(approved.status, "verified")
  assert.deepEqual(writes, [])
  console.log("80 clean checkouts restored and checked, 9 queued turns, 3 retained tasks, 1 unresolved launch. Verification made zero changes.")

  const file = (name: string) => join(home, name)
  const corrupt = (name: string, change: (s: string) => string) => {
    const path = file(name), bytes = readFileSync(path)
    writeFileSync(path, change(bytes.toString()))
    try { assert.throws(() => build(), name) } finally { writeFileSync(path, bytes) }
  }
  corrupt("fixture-80-checkouts-0710.txt", s => s.replace("edits=0", "edits=1"))
  corrupt("fixture-second-check-0713.txt", s => s.replace("other=0", "other=1"))
  corrupt("fixture-disk-0710.txt", s => s.replace("queued false false", "queued true false"))
  corrupt("fixture-disk-0710.txt", s => s.replace("@pending ", "@ignored "))
  corrupt("fixture-disk-0710.txt", s => s.replace("failed", "running"))
  corrupt("fixture-turns-0709.txt", s => s.replace("active=false", "active=true"))
  corrupt("fixture-names-0715.txt", s => s.replace("refs|heads|ichor|", "refs|heads|other|"))
  corrupt("fixture-proof-check-0714.txt", s => s + "@allref " + sha256("missing") + "\n")
  corrupt("fixture-export-meta-0711.txt", s => s.replace("105", "104"))
  corrupt("fixture-work-metadata-0711.txt", s => s.replace("@tip ", "@ignored "))
  corrupt("verified-laptop.log", s => s.replace("exit=0", "exit=1"))
  corrupt("complete.bundle", () => "not a bundle")
  for (const patch of [{ dispatchable: 1 }, { active: 1 }, { requests: 1 }, { unpreserved: 1 }, { launches: [] }, { background: 1 },
    { snapshot: sha256("other") }, { inventory: sha256("other") }, { force: true }]) assert.throws(() => seal(data, { ...review, ...patch }))
  writeFileSync(file("thread-history.json.gz.age"), "age-encryption.org/v1\nchanged")
  assert.throws(() => seal(build(), review))
  writeFileSync(file("thread-history.json.gz.age"), "age-encryption.org/v1\nsynthetic ciphertext")
  for (const patch of [{ review: { ...review, checked: now - 4_000_000 } }, { review: { ...review, checked: now + 10_000_000 } },
    { checkouts: proof.checkouts.map((x, i) => i ? x : { ...x, tip: sha256("substitute") }) },
    { review: { ...review, requests: 1 } }, { review: { ...review, launches: [] } }, { force: true }, { encrypted: "bad" },
    { queue: proof.queue.slice(1) }, { queue: proof.queue.map(x => ({ ...x, thread: sha256("substitution") })) },
    { checkouts: proof.checkouts.slice(0, 1) }, { target: { ...original, members: original.members.slice(1) } },
    { target: { ...original, version: original.version + 1 } }, { target: { ...original, provider: sha256("swapped") } },
    { target: { ...original, members: original.members.map((m: object) => ({ ...m, launch: undefined })) } }]) {
    await assert.rejects(verify(install({ ...proof, ...patch })))
  }
  install(proof)
  await assert.rejects(verify(sha256("other")))
  chmodSync(manifest, 0o644)
  await assert.rejects(verify())
  unlinkSync(manifest)
  symlinkSync(snapshot, manifest)
  await assert.rejects(verify())
  unlinkSync(manifest)
  install(proof)
  assert.deepEqual(writes, [])
  console.log("Dirty, missing, duplicate, active, altered, expired and incomplete evidence refused. File digest and permissions enforced.")

  // Verify remote-only preservation with the intended Git server. The missing diverging commit blocks it.
  const external = build(true)
  const only = seal(external, { ...review, inventory: external.digest, bundle: null })
  await assert.rejects(verify(install(only)), /Git remote/)
  fixture.local("push", "-q", "origin", "refs/heads/ichor/q7-1-older:refs/heads/ichor/q7-1-older")
  const remote = (...args: string[]) => fixture.git("-C", fixture.remote, ...args)
  remote("update-ref", "refs/heads/main", fixture.divergent)
  await assert.rejects(verify(install(only)), /Git remote/)
  remote("update-ref", "refs/heads/main", fixture.delivered)
  // All source commits are now on their intended refs, including the older divergent checkout.
  assert.equal((await verify(install(only))).status, "verified")
  // The owned clone still has this tree and ls-remote still advertises both commits.
  const tree = remote("rev-parse", "main^{tree}")
  const object = join(fixture.remote, "objects", tree.slice(0, 2), tree.slice(2))
  const bytes = readFileSync(object)
  unlinkSync(object)
  try { await assert.rejects(verify(install(only)), /Git remote/) }
  finally { writeFileSync(object, bytes) }
  assert.deepEqual(writes, [])
  console.log("Advertised refs with a missing remote tree and an intact local cache blocked. Zero DELETEs.")
  install(proof)
  for (const name of [fixture.separate, fixture.separate + "-parked"]) {
    remote("update-ref", "refs/heads/" + name, fixture.delivered)
    await assert.rejects(verify(), /Git remote/)
    remote("update-ref", "-d", "refs/heads/" + name)
  }
  fixture.local("remote", "set-url", "--push", "origin", join(home, "wrong.git"))
  await assert.rejects(verify(), /Git remote/)
  fixture.local("config", "--unset", "remote.origin.pushurl")
  console.log("Remote-only history accepted without a second copy. Wrong origin, lost commit and either extra launch ref blocked.")

  const heldTask = fixture.tasks[0]!, machine = get("server", id)!
  const current = () => JSON.stringify([all("quest"), all("task")])
  const allBefore = current()
  const release = reserve(id)
  await assert.rejects(verify())
  release()
  wanted.add(instance)
  await assert.rejects(verify())
  wanted.clear()
  visible = false
  await assert.rejects(verify())
  visible = true
  duplicate = true
  await assert.rejects(verify())
  duplicate = false
  for (status of [202, 307]) await assert.rejects(verify())
  status = 200
  assert.equal(redirected, 0)
  for (const other of [{ ...box, status: "running" }, { ...box, id: "other" }, { ...box, updated_at: new Date().toISOString() },
    ...["server", "project", "ichor", "key"].map(k => ({ ...box, metadata: { ...box.metadata, [k]: "wrong" } }))]) {
    detail = other
    await assert.rejects(verify())
  }
  detail = box
  onRead = () => { wanted.add(instance) }
  await assert.rejects(verify())
  wanted.clear()
  onRead = () => {}
  const sessionTable = privateTable<typeof login>("sessions")
  onRead = () => { sessionTable.del(owner.session) }
  await assert.rejects(verify(), /owner/)
  onRead = () => {}
  sessionTable.set(owner.session, login)
  await settled()
  const check = await verify()
  await assert.rejects(retire(sha256("different")))
  await assert.rejects(retire(check.confirmation))
  const liveWork = await verify()
  onRead = () => { wanted.add(instance) }
  await assert.rejects(retire(liveWork.confirmation))
  onRead = () => {}
  wanted.clear()
  const pin = await verify()
  onRead = () => { install({ ...proof, source: sha256("different") }) }
  await assert.rejects(retire(pin.confirmation))
  onRead = () => {}
  install(proof)
  await assert.rejects(receipt())
  const old = await verify()
  save("task", { ...heldTask, workerStart: { ...heldTask.workerStart!, token: "other" } } as KeptTask)
  await settled()
  await assert.rejects(retire(old.confirmation))
  save("task", heldTask)
  await settled()
  await assert.rejects(verify(), /changed/, "a changed-and-restored member must invalidate the old proof")
  assert.deepEqual(writes, [])
  assert.equal(current(), allBefore)
  assert.ok(protectedDisk(machine.id))
  console.log("Pending wake, reservation, signed-out owner, changed version and roster, replay and provider mismatches made zero DELETEs.")
  // A real change followed by restoration still needs a fresh snapshot and an independent approval.
  writeFileSync(snapshot, JSON.stringify((await call(inspect)).target))
  const fresh = build()
  digest = install(seal(fresh, { ...review, snapshot: fresh.summary.snapshot, inventory: fresh.digest }))
  const requestWrite = (op: { collection: string; id: string }) => op.collection === "private_kv" && op.id.startsWith("rental_archive_requests__")
  const resultWrite = (op: { collection: string; id: string }) => op.collection === "private_kv" && op.id.startsWith("rental_archive_removals__")
  storage.hooks.before = ops => ops.some(requestWrite) ? "reject" : undefined
  await assert.rejects(retire((await verify()).confirmation), /unconfirmed/)
  assert.equal(storage.committed.filter(requestWrite).length, 0)
  assert.equal(writes.length, 0)
  storage.hooks.before = undefined
  const mode = process.argv[2] ?? "normal"
  const diskFile = file("disk.json")
  writeFileSync(diskFile, JSON.stringify(target))
  const cli = async (action: string) => {
    const socket = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(req, server) {
      if (req.headers.get("cookie") === "ichor=fixture-cookie" && req.headers.get("origin") === new URL(req.url).origin &&
        new URL(req.url).pathname === "/live" && server.upgrade(req)) return
      return new Response("Refused", { status: 403 })
    }, websocket: {
      open(ws) { ws.send(JSON.stringify({ hello: "test", messages: ["not-for-logs"] })) },
      async message(ws, message) {
        const { ack, order, ...input } = JSON.parse(String(message))
        try {
          assert.equal(order, "rent.archive")
          ws.send(JSON.stringify(await orders[order]!(input, owner)))
          ws.send(JSON.stringify({ ack }))
        } catch { ws.send(JSON.stringify({ ack, wrong: "private-token" })) }
      },
    } })
    try {
      const command = Bun.spawn([process.execPath, join(import.meta.dir, "../rental-archive.ts"), action, diskFile,
        ...action === "inspect" ? [] : [digest]], { env: { HOME: home, PATH: process.env.PATH!, ICHOR_COOKIE: "ichor=fixture-cookie",
          ICHOR_URL: socket.url.origin }, stdout: "pipe", stderr: "pipe" })
      const [out, err, code] = await Promise.all([new Response(command.stdout).text(), new Response(command.stderr).text(), command.exited])
      safe([out, err])
      assert.equal(code, 0, err)
      return JSON.parse(out)
    } finally { socket.stop(true) }
  }
  assert.deepEqual(await cli("inspect"), fresh.target)
  assert.equal((await cli("verify")).status, "verified")
  assert.deepEqual(writes, [])
  let durable = false
  onDelete = () => { durable = storage.committed.some(requestWrite) && protectedDisk(id) && current() === allBefore }
  let expected = "deleted"
  if (mode === "accepted" || mode === "redirect") {
    outcome = mode
    await assert.rejects(retire((await verify()).confirmation), /unconfirmed/)
    assert.equal((await receipt()).status, "unconfirmed")
    assert.ok(get("server", id))
    await assert.rejects(orders["rent.wake"]!({ id }, owner) as Promise<unknown>, /pending archive/)
    await assert.rejects(verify(), /already requested/)
    visible = false
    await assert.rejects(call({ action: "reconcile", digest }), /unconfirmed/)
    assert.ok(get("server", id))
    exists = false
    badMissing = true
    await assert.rejects(call({ action: "reconcile", digest }), /unconfirmed/)
    badMissing = false
    assert.equal(redirected, 0)
    expected = "absent"
    assert.equal((await call({ action: "reconcile", digest })).status, expected)
    console.log(mode, "DELETE, replay, partial list and null success kept the disk. Named 404 plus absence reconciled without retry.")
  } else if (mode === "during-delete") {
    const observe = onDelete
    onDelete = () => { observe(); wanted.add(instance) }
    await assert.rejects(retire((await verify()).confirmation))
    assert.equal((await receipt()).status, "unconfirmed")
    assert.ok(get("server", id))
    wanted.clear()
    expected = "absent"
    assert.equal((await call({ action: "reconcile", digest })).status, expected)
    console.log("Work arriving during DELETE retained the record. Reconciliation only read the provider.")
  } else if (mode === "lost-receipt") {
    storage.hooks.before = ops => ops.some(resultWrite) ? "reject" : undefined
    await assert.rejects(retire((await verify()).confirmation), /unconfirmed/)
    assert.equal((await receipt()).status, "unconfirmed")
    assert.ok(get("server", id))
    storage.hooks.before = undefined
    expected = "absent"
    assert.equal((await call({ action: "reconcile", digest })).status, expected)
    console.log("A refused removal receipt kept the original record until fresh proof of absence.")
  } else if (mode === "changed") {
    storage.hooks.after = ops => {
      if (ops.some(requestWrite)) wanted.add(instance)
      return undefined
    }
    await assert.rejects(retire((await verify()).confirmation))
    assert.equal((await receipt()).status, "unconfirmed")
    assert.equal(writes.length, 0)
    wanted.clear()
    await assert.rejects(verify(), /already requested/)
    assert.ok(get("server", id))
    console.log("Wake demand during the durable write blocked deletion. No replay.")
  } else if (mode === "socket") {
    assert.equal((await cli("retire")).status, "deleted")
    console.log("The operator CLI used the authenticated socket order and returned only the receipt.")
  } else {
    const enter = Promise.withResolvers<void>(), proceed = Promise.withResolvers<void>()
    storage.hooks.before = async ops => {
      if (ops.some(requestWrite)) { enter.resolve(); await proceed.promise }
      return undefined
    }
    const auth = await verify()
    const first = retire(auth.confirmation)
    await enter.promise
    assert.ok(get("server", id))
    assert.equal(writes.length, 0)
    await assert.rejects(retire(auth.confirmation), /changing/)
    proceed.resolve()
    assert.equal((await first).status, expected)
    console.log("A refused or blocked durable intent sent zero DELETEs. Concurrent confirmation sent one named DELETE.")
  }
  if (mode !== "changed") {
    assert.equal(durable, true)
    assert.deepEqual(writes, ["DELETE /v1/instances/" + instance])
    assert.equal(get("server", id), undefined)
    assert.equal(storage.ts.get("server", id), undefined)
    assert.equal((await cli("receipt")).status, expected)
    assert.equal((await receipt()).status, expected)
    assert.equal(storage.committed.filter(requestWrite).length, 1)
    assert.equal(storage.committed.filter(resultWrite).length, 1)
    await assert.rejects(retire(approved.confirmation))
    await assert.rejects(call({ action: "receipt", digest: sha256("other") }))
  }
  const index = collectStoreThreads({ projects: all("project"), quests: all("quest"), tasks: all("task"), routines: [] })
  assert.ok(index.blocked.has(heldTask.run!.thread) && index.activeBranchesByProject.get(project)?.has(fixture.separate + "-parked"))
  assert.ok(retainedWork(fixture.quests[0]!).branches.has(fixture.separate))
  assert.equal(current(), allBefore)
  const stored = [...storage.ts.rawCollection("private_kv").values()].filter(x => String(x.ns).startsWith("rental_archive"))
  safe(stored)
  const returned = await receipt()
  safe(returned)
  assert.equal(returned.request.digest, digest)
  assert.equal(returned.request.proof.queue.length, 9)
  assert.equal(storage.errors.length, 0)
  const reload = Bun.spawn([process.execPath, join(import.meta.dir, "../rental-archive-reload.ts")], {
    env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_OWNER: login.email, ...storage.ts.env,
      ICHOR_TEST: "1", EXPECTED: stamp(returned), TARGET: JSON.stringify(target), DIGEST: digest }, stdout: "inherit", stderr: "inherit" })
  assert.equal(await reload.exited, 0)
  const requests = privateTable<Record<string, any>>("rental_archive_requests")
  const storedRequest = requests.all()[0]!
  const { seal: prior, ...intent } = storedRequest
  intent.proof.review.writerCheck = sha256("tamper")
  storedRequest.seal = stamp(intent)
  await assert.rejects(receipt(), /receipt/)
  console.log("Receipt verified after restart. All retained branches, thread reservations and launch records unchanged. No history or session data in receipts.")
} finally {
  provider.stop(true)
  await storage.close()
  rmSync(home, { recursive: true, force: true })
}
if (!process.argv[2]) {
  for (const mode of ["accepted", "redirect", "changed", "during-delete", "lost-receipt", "socket"]) {
    const child = Bun.spawnSync([process.execPath, import.meta.path, mode], { env: { PATH: process.env.PATH!,
      TMPDIR: tmpdir(), ICHOR_TEST: "1" }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
    assert.equal(child.exitCode, 0, mode + "\n" + child.stderr.toString())
    console.log(child.stdout.toString().trimEnd().split("\n").at(-2))
  }
}
process.exit(0)
