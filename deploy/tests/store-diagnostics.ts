import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { storeFaults } from "../store-faults.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-store-diagnostics-"))
const driver = await storeFaults()
Object.assign(process.env, driver.env, { ICHOR_HOME: home })
const store = await import("../../src/store.ts")
const { privateTable } = await import("../../src/private-store.ts")
const table = privateTable("secret_namespace")
const lines: string[] = []
const recovered: string[] = []
const info = console.info
console.info = (...args) => { recovered.push(args.join(" ")) }
const original = console.error
console.error = (...args) => { lines.push(args.join(" ")) }
try {
  await store.openStore()
  driver.hooks.before = ops => ops[0]!.collection === "private_kv" ? "unavailable" : "reset"
  for (const id of ["secret_a", "secret_b", "secret_a"]) {
    store.save("room", { id, name: "private payload", members: [], gods: [] })
    table.set("secret_key", { text: "secret value" })
  }
  // Both queues must actually retry. An outage must not log once per attempt or per key.
  const deadline = Date.now() + 3000
  for (const collection of ["rooms", "private_kv"]) {
    while (!driver.attempts.some(batch => batch.some(x => x.collection === collection && x.op === "Get"))) {
      assert.ok(Date.now() < deadline, "missing retry for " + collection)
      await Bun.sleep(10)
    }
  }
  assert.equal(store.state.ok, false)
  assert.equal(store.state.why, "TerraScale has unconfirmed writes.")
  driver.hooks.before = undefined
  await store.settled()
  assert.equal(store.state.ok, true)
  assert.deepEqual(lines.sort(), [
    "TerraScale has unconfirmed writes in the private store. class=http_503 pending=1",
    "TerraScale has unconfirmed writes in the public store. class=network_reset pending=2",
  ])
  // A later outage gets its own reason and current queue depth.
  driver.hooks.before = () => {
    driver.hooks.before = undefined
    return "unavailable"
  }
  store.save("room", { id: "secret_c", name: "private payload", members: [], gods: [] })
  await store.settled()
  assert.equal(store.state.ok, true)
  assert.deepEqual(lines.slice(2), ["TerraScale has unconfirmed writes in the public store. class=http_503 pending=1"])
  assert.deepEqual(driver.errors, [])
  assert.equal(recovered.filter(line => line.includes("public")).length, 2)
  assert.equal(recovered.filter(line => line.includes("private")).length, 1)
  for (const line of recovered) assert.match(line, /^TerraScale (public|private) queue recovered\. incident=\d+ elapsedMs=\d+ peakPending=\d+ mostAttempts=\d+ failures=[a-z0-9_:+=,-]+$/)
  assert.ok(recovered.some(line => line.includes("public") && /failures=.*network_reset=/.test(line)))
  assert.ok(recovered.some(line => line.includes("private") && /failures=.*http_503=/.test(line)))
  for (const line of [...lines, ...recovered]) console.log(line)
} finally {
  console.info = info
  console.error = original
  await driver.close()
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
