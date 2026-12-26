/** A stale worker preference, a direct proof request or a busy pool cannot reserve beta. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import type { Project, Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-beta-workers-"))
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
try {
  const { save } = await import("../../src/store.ts")
  const { forGods, worker } = await import("../../src/server-role.ts")
  const { byAgent, place, agentsFitOn, shopFits, agentCapacity } = await import("../../src/servers.ts")
  const { takeShop, takeAgain, takeOwnShop } = await import("../../src/shop.ts")
  const { prove } = await import("../../src/proving.ts")
  const { setProject } = await import("../../src/orders/project.ts")
  const { imageTick } = await import("../../src/rent-image.ts")
  const { countSlots } = await import("../../src/web/game/glance/shared.ts")
  const load = { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 8, totalGb: 10, diskGb: 30 }
  const p = save("project", {
    id: "forge", name: "Forge", branch: "main", url: "https://example.invalid/forge.git", push: "ask",
    rule: "any", servers: [], models: { god: "", leader: "", party: "", judge: "", helper: "" },
  } satisfies Project)
  const beta = save("server", {
    id: "beta-gods", ssh: "ssh://god@10.10.10.106:18422", on: true, only: "gods", load,
  } satisfies Server)
  assert.ok(forGods(beta))
  const requests: string[] = []
  byAgent.run = async s => {
    requests.push(s.id)
    return { ok: false, err: "isolated test", out: "" }
  }
  const test = (on: Server) => prove(p, { on, commit: "a".repeat(40), wants: [{ run: "bun test" }] })
  assert.ok("wait" in await test(beta))
  assert.deepEqual(requests, [], "A pinned command reached beta")
  imageTick(Date.now(), [undefined], async () => [])
  await Bun.sleep(10)
  assert.deepEqual(requests, [], "A rental image was prepared on beta")
  assert.ok("full" in place(p, "q"))
  assert.equal(agentsFitOn(beta), 0)
  assert.equal(shopFits(beta), false)
  assert.equal(takeOwnShop(p, "test", undefined, beta.id), undefined)
  assert.equal(takeAgain(p), undefined)
  console.log("Beta alone accepted no worker slots, proof commands, retries or rental image preparation.")

  for (const ssh of ["user@beta", "beta.local", "ssh://user@BETA-GODS.:18422", "beta.tailnet.ts.net.", "ssh://god@10.10.10.106:18422"]) {
    assert.equal(worker({ id: "spare", ssh, on: true }), false, ssh)
  }
  assert.ok(worker({ id: "beta-tools", ssh: "beta-tools.example", on: true }))
  for (const id of ["beta", "beta-gods"]) {
    assert.throws(() => setProject({ id: p.id, rule: "only", servers: [id] }), /Gods and Angels/)
  }
  const a = save("server", { id: "delta", ssh: "delta", on: true, load })
  const b = save("server", { id: "husk", ssh: "husk", on: true, load })
  assert.equal(countSlots([a, beta, b]), 2)
  assert.deepEqual(agentCapacity(p).workers, new Set(["delta", "husk"]))
  const shop = takeShop(p, "build", "own", beta.id)
  assert.ok(shop && [a.id, b.id].includes(shop.server.id))
  shop.leave()
  console.log("Beta aliases and manual worker selection were refused. Worker capacity and restart placement used delta and husk.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
