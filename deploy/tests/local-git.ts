/** Real Git repositories keep each God's file history and reject conflicting edits. */
import assert from "node:assert/strict"
import { lstat, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest } from "../../src/types.ts"

const root = await mkdtemp(join(tmpdir(), "ichor-god-files-"))
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = root
const { localFiles, localInstructions } = await import("../../src/home/local.ts")
const first = { id: "first" } as Project
const second = { id: "second" } as Project
const path = "Notes/Phone layout.md"

try {
  assert.deepEqual((await localFiles(first, { op: "list" })).files, [])
  assert.equal(await localInstructions(first), undefined)
  const initial = await localFiles(first, { op: "save", path, text: "# Phone layout\n", base: "" })
  assert.match(initial.commit!, /^[0-9a-f]{40}$/)
  assert.deepEqual((await localFiles(first, { op: "list" })).files, [path])
  assert.deepEqual((await localFiles(second, { op: "list" })).files, [])
  await assert.rejects(localFiles(second, { op: "read", path, commit: initial.commit }), /unavailable/)

  const attempts = await Promise.allSettled(["First change.\n", "Second change.\n"].map(text =>
    localFiles(first, { op: "save", path, text, base: initial.base! })))
  assert.equal(attempts.filter(attempt => attempt.status === "fulfilled").length, 1)
  const saved = await localFiles(first, { op: "read", path })
  const history = await localFiles(first, { op: "history", path })
  assert.deepEqual(history.history?.map(entry => entry.commit), [saved.commit, initial.commit])
  assert.equal((await localFiles(first, { op: "read", path, commit: initial.commit })).text, "# Phone layout\n")
  await assert.rejects(localFiles(first, { op: "save", path, text: "", base: initial.base! }), /changed/)
  await assert.rejects(localFiles(first, { op: "save", path: "Secrets.txt", text: "password: test12345", base: "" }), /secret/)
  await assert.rejects(localFiles(first, { op: "save", path: "folder/.git/config", text: "", base: "" }), /relative/)
  await assert.rejects(localFiles(first, { op: "save", path: "../Second.md", text: "", base: "" }), /relative/)

  const instructions = "Use short replies.\n"
  const instructionSave = await localFiles(first, { op: "save", path: "INSTRUCTIONS.md", text: instructions, base: "" })
  assert.equal(await localInstructions(first), instructions)
  assert.equal(await localInstructions(second), undefined)

  // Restart the reader in a fresh process against the same data directory.
  const restart = Bun.spawn([process.execPath, "-e", `
    import { localFiles, localInstructions } from "./src/home/local.ts"
    const p = { id: "first" }
    console.log(JSON.stringify([await localFiles(p, { op: "read", path: ${JSON.stringify(path)} }), await localInstructions(p)]))
  `], { env: { ...process.env, ICHOR_HOME: root }, stdout: "pipe", stderr: "inherit" })
  assert.deepEqual(JSON.parse(await new Response(restart.stdout).text()), [{ ...saved, commit: instructionSave.commit }, instructions])
  assert.equal(await restart.exited, 0)

  const { save } = await import("../../src/store.ts")
  save("quest", { id: "first-plan", n: 42, project: first.id, title: "Phone layout", state: "delivered",
    goal: "Keep the send button visible.", at: Date.now(), round: 1 } as Quest)
  const plan = "plans/42-phone-layout.md"
  const listed = await localFiles(first, { op: "list" })
  assert.ok(listed.files?.includes(plan))
  const initialPlan = await localFiles(first, { op: "read", path: plan })
  assert.match(initialPlan.text!, /Keep the send button visible/)
  const marked = await localFiles(first, { op: "save", path: plan, text: "Reviewed", base: initialPlan.base! })
  assert.equal((await localFiles(first, { op: "list" })).commit, marked.commit)
  assert.equal((await localFiles(first, { op: "read", path: plan })).text, "Reviewed")
  assert.deepEqual((await localFiles(second, { op: "list" })).files, [])
  await assert.rejects(localFiles(first, { op: "save", path: "plans", text: "", base: "" }), /directories/)
  const empty = await localFiles(second, { op: "save", path: "empty.md", text: "", base: "" })
  assert.ok(empty.base)
  assert.equal((await localFiles(second, { op: "read", path: "empty.md" })).text, "")

  for (const god of [first, second]) {
    const repo = join(root, "gods", god.id)
    assert.ok((await lstat(join(repo, "objects"))).isDirectory())
    const remote = Bun.spawnSync(["git", "-C", repo, "remote"])
    assert.equal(remote.exitCode, 0)
    assert.equal(remote.stdout.toString(), "")
  }
  console.log("Local Git history survived restart. God's repositories stayed isolated, with one winner for concurrent edits.")
} finally {
  await rm(root, { recursive: true, force: true })
}
