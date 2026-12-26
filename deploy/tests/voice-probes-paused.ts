/** Exercise the catalog and owner-triggered hearing order with a private store and only a fake SSH transport. */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { Order } from "../../src/orders.ts"

const model = "antigravity/gemini-4-neon"
const root = process.env.ICHOR_PAUSED_TEST
if (!root) {
  const tmp = mkdtempSync("/tmp/ichor-paused-")
  try {
    const provider = { providerInstanceId: "antigravity", canRunChildTask: true, models: [{ id: "gemini-4-neon", favorite: true }] }
    // Count every remote command, including cache reads and the initial copy of a probe recording.
    writeFileSync(`${tmp}/ssh`, `#!/bin/sh
echo call >> "$HOME/calls"
cat >/dev/null
cat <<'END'
@ichor-cap-begin
${JSON.stringify({ result: { providers: [provider] } })}
@ichor-cap-end
END
`, { mode: 0o700 })
    const evidence = JSON.stringify({ v: 1, servers: { alpha: { models: {
      [model]: { real: "heard", t3: true, maker: true, at: Date.now() },
    } } } })
    writeFileSync(`${tmp}/hearing.json`, evidence, { mode: 0o600 })
    const child = Bun.spawn([process.execPath, import.meta.path], {
      env: { HOME: tmp, ICHOR_HOME: tmp, ICHOR_PAUSED_TEST: tmp, PATH: `${tmp}:${process.env.PATH!}` },
      stdout: "inherit", stderr: "inherit",
    })
    assert.equal(await child.exited, 0)
    assert.equal(readFileSync(`${tmp}/calls`, "utf8"), "call\n", "Only the catalog request may reach the server")
    assert.equal(readFileSync(`${tmp}/hearing.json`, "utf8"), evidence)
    // Importing main would start the service. Check its loop registration directly.
    assert.doesNotMatch(readFileSync(new URL("../../src/main.ts", import.meta.url), "utf8"), /\bwatchHearing\b/)
    console.log("One catalog request, zero automatic hearing probes, cached evidence preserved, truthful sound shown, member refused.")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
} else {
  const { save } = await import("../../src/store.ts")
  save("server", { id: "alpha", ssh: "alpha", on: true })
  save("project", {
    id: "p", name: "Test", url: "", branch: "main", rule: "any", servers: [], push: "ask", members: ["member"],
    models: { god: model, leader: model, party: model, judge: model, helper: model },
  })
  const { soundSummary } = await import("../../src/hearing.ts")
  const { modelList, refreshModels, canRun } = await import("../../src/catalog.ts")
  const { allow } = await import("../../src/allow.ts")
  const { orders } = await import("../../src/orders/model.ts")
  assert.equal(soundSummary(model, ["alpha"]).way, "sound")
  const refreshed = await refreshModels()
  assert.equal(refreshed.servers[0]?.ok, true)
  assert.equal(canRun("alpha", model), true)
  assert.throws(() => allow({ id: "member" }, "model.hear", { model }), /Only the owner can do that/)
  const retry: Order = orders["model.hear"]
  await assert.rejects(
    async () => await retry({ model }, { id: "member", owner: false, session: "test" }),
    /Only the owner can do that/,
  )
  await assert.rejects(
    async () => await retry({ model, server: "missing" }, { id: "owner", owner: true, session: "test" }),
    /That server cannot check this model right now/,
  )
  for (const list of [refreshed, modelList()]) {
    assert.deepEqual(list.models.map(m => m.key), [model])
    assert.equal(list.models[0]!.star, true)
    assert.equal(list.models[0]!.sound?.way, "sound")
    assert.equal(list.models[0]!.sound?.real, "heard")
  }
}
