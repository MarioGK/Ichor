/** An accepted picture should not keep the worker alive for the rest of the 25-second fetch budget. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { KeptTask } from "../../src/engine/kept.ts"

if (!process.env.ICHOR_PROOF_WAITS_CHILD) {
  const home = mkdtempSync(join(tmpdir(), "ichor-proof-waits-"))
  try {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      stdout: "pipe", stderr: "pipe", timeout: 35_000,
      env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_PROOF_WAITS_CHILD: "1",
        ICHOR_TEST: "1", ICHOR_EMPTY: "1", T3CODE_HOME: join(home, ".t3") },
    })
    const [code, out, err] = await Promise.all([
      child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
    ])
    assert.equal(code, 0, err)
    const idle = Date.now() - Number(out.match(/^proof kept (\d+)$/m)?.[1])
    console.log("Bun exit after a verified picture (ms)", idle)
    assert.ok(idle >= 0 && idle < 8_000, "An unused screenshot deadline kept Bun alive")
  } finally { rmSync(home, { recursive: true, force: true }) }
} else {
  await import("../../src/quests.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const { takeShots } = await import("../../src/engine/part.ts")
  const model = "codex/test"
  const p = save("project", { id: "p", name: "Paint", branch: "main", rule: "any", servers: [], push: "ask",
    url: "https://example.invalid/paint", models: { god: model, leader: model, judge: model, party: model, helper: model } })
  const q = save("quest", { id: "q", n: 1, title: "Test", goal: "Test", project: p.id, state: "working", round: 1, at: 1 })
  const server = save("server", { id: "one", ssh: "one.invalid", on: true })
  const t: KeptTask = { id: "t", quest: q.id, n: 1, title: "Paint", role: "builder", brief: "Show",
    after: [], tries: 1, state: "done", run: { thread: "one", server: server.id, model, link: "", started: 1 },
    shots: [{ file: "/tmp/picture.png", what: "Result" }] }
  save("task", t)
  const pixel = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="
  let reads = 0
  byAgent.run = async (_, _script, env) => {
    reads++
    assert.equal(env.FILE, "/tmp/picture.png")
    return { ok: true, err: "", out: `\n@real ${env.FILE}\n@size ${Buffer.from(pixel, "base64").length}\n@begin\n${pixel}\n@end\n` }
  }
  await takeShots(q, p, t)
  await takeShots(q, p, t)
  const shots = get("quest", q.id)?.shots
  assert.equal(shots?.length, 1)
  assert.equal(shots![0]!.what, "Result")
  assert.equal(get("media", shots![0]!.id)?.project, p.id)
  assert.equal(reads, 1)
  console.log("proof kept", Date.now())
}
