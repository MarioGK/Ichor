/** The dedicated container has to fit the provider process as well as T3. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Server } from "../../src/types.ts"

const dir = mkdtempSync(join(tmpdir(), "beta-memory-"))
process.env.ICHOR_HOME = dir
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { reserve, room, reserveAnswer } = await import("../../src/servers.ts")
  const beta: Server = { id: "beta-gods", only: "gods", on: true, ssh: null,
    load: { at: Date.now(), online: true, cores: 6, load1: 1, totalGb: 2.9, freeGb: 2.4, diskGb: 80 } }
  const { save } = await import("../../src/store.ts")
  save("server", beta)
  const first = reserveAnswer(beta, "first")
  assert(first)
  assert.equal(reserveAnswer(beta, "second"), undefined)
  first()
  const worker = { ...beta, id: "delta", only: undefined }
  assert(room(beta) > 0)
  assert.equal(room(beta, undefined, { agents: 1, fresh: 0, memoryPending: 0, siblings: 0 }), 0, "An older turn may still reach peak memory")
  const free = reserve(beta.id)
  assert.equal(room(beta), 0, "A second launch can exhaust the 3 GB review container")
  assert(room(worker) > 0)
  free()
  assert(room(beta) > 0)
  const tight = { ...beta, load: { ...beta.load!, freeGb: 1.5 } }
  assert.equal(room(tight), 0)
  assert(room({ ...worker, load: tight.load }) > 0)
  const deployed = { ...beta, load: { ...beta.load!, freeGb: 4.6, totalGb: 4.9 } }
  assert.equal(room(deployed, undefined, { agents: 1, fresh: 0, memoryPending: 0, siblings: 0 }), 0, "Two 2.1 GiB processes exhausted the 5 GiB home")
  assert.equal(room(deployed, undefined, { agents: 2, fresh: 0, memoryPending: 0, siblings: 0 }), 0)
  const larger = { ...beta, load: { ...beta.load!, freeGb: 5, totalGb: 8 } }
  const release = reserve(beta.id)
  assert.equal(room(larger), 0, "A second pending provider needs 3.5 GiB above the reserve")
  assert(room({ ...larger, load: { ...larger.load, freeGb: 5.2 } }) > 0)
  release()
  console.log("One pending review fits the 3 and 5 GiB homes. A larger home can run two. Worker capacity is unchanged.")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
