/** Signed webhook delivery through the actual TerraScale SDK. No external service or live credentials. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeGithub } from "../github-fake.ts"
import { fakeTs } from "../fake-ts.ts"

if (process.argv[2] === "--claim") {
  assert.match(process.env.TS_URL!, /^http:\/\/127\.0\.0\.1:\d+$/)
  const { claimDelivery } = await import("../../src/github-delivery.ts")
  console.log(await claimDelivery("delivery-process"))
  process.exit(0)
}

const home = mkdtempSync(join(tmpdir(), "ichor-delivery-"))
const github = fakeGithub()
const marker = "fixture-private-value"
let fault = "", writes = 0, reads = 0, held = false
const gate = Promise.withResolvers<void>()
const race = Promise.withResolvers<void>()
const unavailable = (status = 503) => Response.json({ error: { code: "busy", message: marker } }, { status })
const ts = fakeTs({
  trackMutations: true,
  async intercept(path, send) {
    if (path.endsWith("/transactions")) {
      writes++
      if (fault === "race") {
        if (writes === 2) race.resolve()
        await race.promise
      }
      if (fault === "refused") return unavailable(403)
      if (fault === "throttled") return unavailable(429)
      if (fault === "offline") return unavailable()
      if (fault === "held") { held = true; await gate.promise }
      const answer = await send()
      if (fault === "lost" || fault === "unreadable") return unavailable()
      if (fault === "malformed") return Response.json({ results: [] })
      if (fault === "truncated") return new Response("{", { headers: { "content-type": "application/json" } })
      return answer
    }
    if (path.includes("/private_kv/documents/")) {
      reads++
      if (fault === "unreadable" || fault === "duplicate-offline") return unavailable()
    }
    return send()
  },
})
Object.assign(process.env, ts.env, { ICHOR_HOME: home, ICHOR_EMPTY: "1", ICHOR_TEST: "1",
  ICHOR_ORIGIN: "http://127.0.0.1", ICHOR_GITHUB_API: github.url, ICHOR_GITHUB_URL: github.url })
const origin = new URL("http://127.0.0.1/github/hook")
const app = await import("../../src/github-app.ts")
const { keepApp } = await import("../../src/github.ts")
const store = await import("../../src/store.ts")
const priv = await import("../../src/private-store.ts")
const original = console.error, lines: string[] = []
console.error = (...values) => { lines.push(values.join(" ")) }
let exit = 0
try {
  await store.openStore()
  keepApp({ id: 1, client: "fixture", slug: "fixture", name: "Fixture", owner: "Owner", made: 1,
    pem: github.pem, hook: github.hook })
  store.save("project", { id: "p", name: "P", url: "https://github.com/Owner/Test", branch: "main",
    rule: "any", servers: [], push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  await store.settled()
  const push = { repository: { full_name: "Owner/Test" }, after: "a".repeat(40), ref: "refs/heads/main", head_commit: { message: marker } }
  const valid = JSON.stringify(push)
  let moved = 0
  app.onMoved(() => { moved++ })
  const post = (id: string, text = valid, event = "push", form = false) => {
    const body = form ? new URLSearchParams({ payload: text }).toString() : text
    const r = new Request(origin, { method: "POST", body, headers: {
      "x-github-event": event, "x-github-delivery": id, "x-hub-signature-256": github.sign(body),
      "content-type": form ? "application/x-www-form-urlencoded" : "application/json",
    } })
    return app.route(r, origin, "hook", false, false, "127.0.0.1")
  }
  const receipts = (id: string) => ts.privateRows<{ id: string }>("github_events").filter(r => r.id === id).length
  const retry = async (r: Response) => {
    assert.equal(r.status, 503)
    assert.match(r.headers.get("retry-after") ?? "", /^[1-9]\d*$/)
    assert.ok(!(await r.text()).includes(marker))
  }
  const invalid = ["{", "null", "[]", "42", "{}", JSON.stringify({ ...push, repository: {} }),
    JSON.stringify({ ...push, ref: "" }), JSON.stringify({ ...push, after: ["a".repeat(40)] }),
    JSON.stringify({ ...push, after: "0".repeat(40) }), JSON.stringify({ ...push, head_commit: { message: {} } })]
  writes = 0
  for (const text of invalid) assert.equal((await post("delivery-fixed", text)).status, 400)
  assert.equal((await post("delivery-fixed", "{}", "installation")).status, 400)
  assert.equal((await post("delivery-fixed", valid, "")).status, 400)
  assert.equal(writes, 0)
  assert.equal(receipts("delivery-fixed"), 0)
  assert.equal((await post("delivery-fixed", valid, "push", true)).status, 202)
  assert.equal(moved, 1)
  assert.equal(receipts("delivery-fixed"), 1)
  console.log("12 invalid signed payloads wrote no receipt. A corrected form with the same ID was dispatched once.")

  writes = reads = 0
  fault = "held"
  const group = Promise.all(Array.from({ length: 24 }, () => post("delivery-parallel")))
  for (let i = 0; i < 200 && !held; i++) await Bun.sleep(5)
  assert(held)
  assert.equal(moved, 1)
  assert.equal(priv.privateWritesPending(), true)
  const started = performance.now()
  await store.settled(80)
  assert.ok(performance.now() - started >= 65)
  assert.equal(priv.privateWritesPending(), true)
  gate.resolve()
  const replies = await group
  fault = ""
  assert.equal(replies.filter(r => r.status === 202).length, 1)
  assert.equal(replies.filter(r => r.status === 200).length, 23)
  assert.equal(writes, 1)
  assert.equal(moved, 2)
  assert.equal(receipts("delivery-parallel"), 1)
  assert.equal(priv.privateWritesPending(), false)
  console.log("24 simultaneous deliveries, one transaction, one dispatch, 23 duplicates. Shutdown waited on the held Create.")

  const claim = async () => {
    const child = Bun.spawn([process.execPath, import.meta.path, "--claim"], {
      env: { ...ts.env, ICHOR_HOME: home, HOME: home, PATH: process.env.PATH! },
      stdout: "pipe", stderr: "inherit",
    })
    const timer = setTimeout(() => child.kill("SIGKILL"), 8_000)
    try {
      const result = (await new Response(child.stdout).text()).trim()
      assert.equal(await child.exited, 0)
      return result
    } finally { clearTimeout(timer) }
  }
  writes = reads = 0
  fault = "race"
  assert.deepEqual((await Promise.all([claim(), claim()])).sort(), ["false", "true"])
  fault = ""
  assert.equal(receipts("delivery-process"), 1)
  assert.equal(await claim(), "false")
  assert.equal(receipts("delivery-process"), 1)
  console.log("Two separate processes raced the same ID. One won and a fresh third process recognized the duplicate.")

  for (const mode of ["refused", "throttled", "offline", "lost", "malformed", "truncated", "unreadable"]) {
    const id = "delivery-" + mode, before: number = moved
    writes = reads = 0
    fault = mode
    const r = await post(id)
    assert.equal(writes, 1, mode + " replayed the transaction")
    const recovered = ["lost", "malformed", "truncated"].includes(mode)
    assert.equal(receipts(id), recovered || mode === "unreadable" ? 1 : 0)
    if (recovered) {
      assert.equal(r.status, 202)
      assert.equal(reads, 1)
    } else await retry(r)
    assert.equal(moved, before + Number(recovered))
    assert.equal(priv.privateWritesPending(), false)
    console.log(mode, JSON.stringify({ status: r.status, writes, reads, dispatched: moved - before }))
    fault = ""
    assert.equal((await post(id)).status, recovered ? 200 : 202)
    assert.equal((await post(id)).status, 200)
    assert.equal(moved, before + 1, mode + " lost or repeated a delivery")
    assert.equal(receipts(id), 1)
  }

  const before: number = moved
  ts.seedPrivate("github_events", "delivery-legacy", { id: "delivery-legacy", at: Date.now() })
  fault = "duplicate-offline"
  await retry(await post("delivery-legacy"))
  fault = ""
  assert.equal((await post("delivery-legacy")).status, 200)
  assert.equal(moved, before)
  ts.seedPrivate("github_events", "delivery-corrupt", { id: "something-else", at: Date.now() })
  await retry(await post("delivery-corrupt"))
  assert.equal(moved, before)
  const off = app.onMoved(() => { throw new Error(marker) })
  assert.equal((await post("delivery-listener")).status, 202)
  off()
  assert(!lines.some(l => l.includes(marker) || l.includes("delivery-") || l.includes(github.hook)))
  console.log("Existing receipt preserved. Unreadable and corrupt receipts returned 503. No event data or SDK messages logged.")
} catch (e) {
  original(e)
  exit = 1
} finally {
  gate.resolve()
  race.resolve()
  console.error = original
  github.stop()
  await ts.close()
  rmSync(home, { recursive: true, force: true })
}
process.exit(exit)
