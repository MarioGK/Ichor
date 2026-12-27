/** Local remotes with the first-parent merge sequences of Q6–21 and Q19–27. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { Kept } from "../../src/engine/kept.ts"

const home = mkdtempSync("/tmp/ichor-release-")
const env = {
  PATH: process.env.PATH, HOME: home,
  GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.invalid",
}
try {
  process.env.ICHOR_HOME = home
  process.env.ICHOR_TEST = "1"
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  const { save, get } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  await import("../../src/quests.ts")
  const { land, landed } = await import("../../src/engine/land.ts")
  save("server", { id: "own", ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
  let interrupt = ""
  byAgent.run = async (_, script, vars) => {
    const proc = Bun.spawn(["bash", "-c", script], { env: { ...env, ...vars }, stdout: "pipe", stderr: "pipe" })
    const [out, err, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
    if (interrupt && code === 0 && vars.COMMIT && script.includes("git push -q origin")) {
      const mode = interrupt
      interrupt = ""
      if (mode === "restart") throw new Error("restart after push")
      return { ok: false, out: "@ready", err: "lost acknowledgement" }
    }
    return { ok: code === 0, out, err }
  }

  for (const nums of [[6, 10, 17, 21], [19, 26, 27]]) {
    const id = "release-" + nums[0], work = home + "/" + id, bare = work + ".git"
    mkdirSync(work)
    const git = (...args: string[]) => {
      const r = Bun.spawnSync(["git", ...args], { cwd: work, env })
      assert.equal(r.exitCode, 0, r.stderr.toString())
      return r.stdout.toString().trim()
    }
    git("init", "--bare", "-b", "main", bare)
    git("init", "-b", "main")
    git("remote", "add", "origin", bare)
    git("commit", "--allow-empty", "-qm", "fork point")
    const fork = git("rev-parse", "HEAD")
    git("commit", "--allow-empty", "-qm", "target advanced")
    const base = git("rev-parse", "HEAD")
    git("push", "origin", "main")
    const p = save("project", { id, name: id, url: bare, branch: "main", rule: "any", servers: [], push: "alone",
      models: { god: "", leader: "", party: "", judge: "", helper: "" } })
    const make = (n: number) => {
      git("switch", "-qc", "q" + n, fork)
      writeFileSync(work + "/" + n, "change")
      git("add", String(n))
      git("commit", "-qm", "same subject")
      git("push", "origin", "HEAD")
      const commit = git("rev-parse", "HEAD")
      return save("quest", { id: "q" + n, project: id, n, title: "Change", goal: "Change", state: "pushing",
        round: 1, at: Date.now(), commit, passed: commit } as Kept) as Kept
    }
    const members = nums.map(make)
    const current = (q: Kept) => get("quest", q.id) as Kept
    const count = work + "/pushes"
    writeFileSync(count, "")
    writeFileSync(bare + "/hooks/update", `#!/bin/sh
if [ "$1" = refs/heads/main ]; then
  echo "$3" >> "${count}"
  [ ! -f "${work}/reject" ] || exit 1
fi
`, { mode: 0o755 })
    const pushes = () => readFileSync(count, "utf8").split("\n").filter(Boolean).length
    interrupt = "restart"
    await assert.rejects(land(p), /restart after push/)
    git("fetch", "origin")
    const commit = git("rev-parse", "origin/main")
    assert.equal(pushes(), 1)
    assert.deepEqual(git("log", "--reverse", "--first-parent", "--format=%P", base + ".." + commit)
      .split("\n").map(line => line.split(" ")[1]), members.map(q => q.commit))
    // Legacy tracking had no saved base. The other group was partly recorded.
    if (nums[0] === 6) {
      for (const q of members) {
        const now = current(q)
        save("quest", { ...now, tested: { ...now.tested!, base: undefined } } as Kept)
      }
    } else {
      landed(p, [members[0]!], commit, base)
      save("quest", { ...current(members[1]!), tested: undefined } as Kept)
    }
    git("switch", "-qC", "main", commit)
    git("commit", "--allow-empty", "-qm", "Quest 19")
    git("push", "origin", "main")
    const before = pushes()
    const twin = git("commit-tree", commit + "^{tree}", "-p", base, "-m", "Quest 19")
    git("push", "origin", twin + ":refs/heads/twin")
    await land(p)
    await land(p)
    assert.equal(pushes(), before)
    for (const q of members) {
      const now = current(q)
      assert.deepEqual([now.state, now.commit, now.base, now.tip], ["delivered", commit, base, q.commit])
    }

    // Exercise the existing landing path before loading the new helper on the comparison revision.
    const { recoverRelease } = await import("../../src/engine/release-inclusion.ts")
    // Without any tracking, the first containing merge is still recoverable.
    const last = members.at(-1)!
    const single = { ...last, n: 99, id: "untracked" }
    assert.deepEqual(await recoverRelease(p, single), { commit, base: git("rev-parse", commit + "^1"), tip: last.commit })
    assert.equal(await recoverRelease(p, { ...members[0]!, commit: twin, passed: twin }), undefined)
    for (const q of members) {
      const now = current(q)
      assert.deepEqual(await recoverRelease(p, now), { commit, base, tip: q.commit })
    }
    assert.equal(pushes(), before)
    console.log(nums, "recovered", base, commit, "additional target pushes", pushes() - before)
    if (nums[0] === 6) continue

    const lost = make(32)
    interrupt = "lost"
    await land(p)
    assert.equal(current(lost).state, "delivered")
    assert.equal(pushes(), before + 1)
    const included = members[1]!
    save("quest", { ...current(included), state: "pushing" })
    const rejected = make(33)
    writeFileSync(work + "/reject", "")
    await land(p)
    assert.equal(pushes(), before + 2)
    assert.equal(current(included).state, "delivered")
    assert.equal(current(included).commit, commit)
    assert.equal(current(rejected).state, "stuck")
    assert.match(current(rejected).why!, /could not be pushed/)
    assert.equal(await recoverRelease(p, current(rejected)), undefined)
    console.log("Lost acknowledgement recovered, included member retained, rejected member stuck.")
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
