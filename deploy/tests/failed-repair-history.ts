import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { rmSync, writeFileSync } from "node:fs"
import { branch, runId, withRepairFixture } from "../failed-repair-fixture.ts"

// Each worker needs its own store and module cache.
const format = process.env.ICHOR_FIXTURE_FORMAT
if (format !== "sha1" && format !== "sha256") {
  for (const f of ["sha1", "sha256"]) execFileSync(process.execPath, [import.meta.path], {
    env: { ...process.env, ICHOR_FIXTURE_FORMAT: f }, stdio: "inherit",
  })
} else await withRepairFixture(async ({ db, git, tree, url, base, saved, read, step, get }) => {
  const { cleanRepair, receiptSeal, beforeRepairSleep } = await import("../../src/failed-repair-backup.ts")
  await step()
  const t = read(), r = t.run!, f = t.failedRepair!
  assert.ok(f?.turns)
  const s = get("server", r.server)!, p = get("project", "demo")!
  const probe = () => cleanRepair(s, p, r, f.author, f.authorEnd, f.runId, JSON.parse(JSON.stringify(f.turns)))
  const expected = { turnsVersion: 1, checkout: f.checkout, history: f.history, saved }
  assert.equal(saved.length, format === "sha1" ? 40 : 64)
  assert.deepEqual(await probe(), expected)
  assert.equal(receiptSeal(f), f.seal)
  assert.notEqual(receiptSeal({ ...f, turns: undefined }), f.seal)
  assert.notEqual(receiptSeal({ ...f, turnsVersion: undefined }), f.seal)
  assert.notEqual(receiptSeal({ ...f, turns: [...f.turns].reverse() }), f.seal)
  assert.equal(await cleanRepair(s, p, r, f.author, f.authorEnd, f.runId), undefined)
  assert.equal(await cleanRepair(s, p, r, f.author, f.authorEnd, f.runId, [...f.turns].reverse()), undefined)
  assert.equal((await beforeRepairSleep(s)).length, 1)
  const runs = "orchestration_v2_projection_runs", messages = "orchestration_v2_projection_messages"
  const threads = "orchestration_v2_projection_threads"
  const tables = [runs, messages, threads, "orchestration_v2_projection_provider_threads", "orchestration_v2_projection_runtime_requests"]
  for (const table of tables) db.exec(`CREATE TEMP TABLE original_${table} AS SELECT * FROM ${table}`)
  for (const change of [
    `DELETE FROM ${runs} WHERE ordinal=2`,
    `UPDATE ${runs} SET ordinal=1 WHERE ordinal=2`,
    `UPDATE ${runs} SET ordinal=4-ordinal`,
    `UPDATE ${runs} SET run_id='other:ordinal:2' WHERE ordinal=2`,
    `UPDATE ${runs} SET status='failed' WHERE ordinal=2`,
    `UPDATE ${runs} SET requested_at=(SELECT requested_at FROM ${runs} WHERE ordinal=1) WHERE ordinal=2`,
    `INSERT INTO ${runs} SELECT thread_id,4,'${runId(4)}','completed',requested_at,completed_at,payload_json FROM ${runs} WHERE ordinal=3`,
    `UPDATE ${runs} SET payload_json=json_set(payload_json,'$.userMessageId','user-1') WHERE ordinal=2`,
    `INSERT INTO ${messages} SELECT * FROM ${messages} LIMIT 1`,
    `DELETE FROM ${messages} WHERE role='user'`,
    `UPDATE ${messages} SET streaming=1 WHERE role='assistant'`,
    `UPDATE ${messages} SET payload_json=json_set(payload_json,'$.threadId','foreign')`,
    ...["user", "assistant"].map(role => `UPDATE ${messages} SET payload_json=json_set(payload_json,'$.text','changed')
      WHERE role='${role}' AND run_id='${runId(2)}'`),
    `UPDATE ${threads} SET payload_json=json_set(payload_json,'$.worktreePath','${tree}/.git')`,
    `UPDATE ${threads} SET payload_json=json_set(payload_json,'$.queuedMessages',json('[{}]'))`,
    "UPDATE orchestration_v2_projection_provider_threads SET status='running'",
    "INSERT INTO orchestration_v2_projection_runtime_requests SELECT thread_id,'pending' FROM orchestration_v2_projection_threads",
    `UPDATE ${messages} SET payload_json=json_set(payload_json,'$.text','changed') WHERE run_id='${runId(3)}' AND role='assistant'`,
    `DELETE FROM orchestration_v2_projection_provider_threads`,
  ]) {
    db.exec(change)
    assert.equal(await probe(), undefined, change)
    for (const table of tables) db.exec(`DELETE FROM ${table}; INSERT INTO ${table} SELECT * FROM original_${table}`)
  }
  const work = (...args: string[]) => git("-C", tree, ...args)
  writeFileSync(tree + "/loose", "untracked")
  assert.equal(await probe(), undefined)
  rmSync(tree + "/loose")
  for (const flag of ["assume-unchanged", "skip-worktree"]) {
    work("update-index", "--" + flag, "repair")
    assert.equal(await probe(), undefined)
    work("update-index", "--no-" + flag, "repair")
  }
  writeFileSync(tree + "/repair", "dirty")
  assert.equal(await probe(), undefined)
  work("add", "repair")
  assert.equal(await probe(), undefined)
  work("restore", "--staged", "--worktree", "repair")
  const ref = "refs/heads/" + branch
  git("--git-dir", url, "update-ref", ref, base)
  assert.equal(await probe(), undefined)
  assert.deepEqual(await beforeRepairSleep(s), [])
  git("--git-dir", url, "update-ref", "-d", ref)
  assert.equal(await probe(), undefined)
  git("--git-dir", url, "update-ref", ref, saved)
  assert.deepEqual(await probe(), expected)
  db.exec(`DROP TABLE ${messages}`)
  assert.equal(await probe(), undefined)
  console.log(format, "unchanged ordered history and pushed checkout verified twice, conflicting projections, files and refs rejected")
})
