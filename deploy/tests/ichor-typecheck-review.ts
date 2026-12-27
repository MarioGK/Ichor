/** Real proof receipts, Angel placement and verdict handling with isolated worker and beta transports. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Kept } from "../../src/engine/kept.ts"
import type { Project } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-typecheck-review-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
process.env.ICHOR_REPO = "https://github.com/MarioGK/Ichor"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const at = Date.now()
  writeFileSync(home + "/models.json", JSON.stringify({ v: 1, servers: ["beta-gods", "worker"].map(id => ({
    id, at, ok: true, more: 0, providers: [{
      id: "opencode", driver: "opencode", canRun: true, more: 0,
      models: [{ id: FLASH_ANGEL.slice("opencode/".length), key: FLASH_ANGEL, name: "Flash", maker: "DeepSeek", levels: [], favorite: false }],
    }],
  })) }))
  await import("../../src/quests.ts")
  const { judging } = await import("../../src/engine/judging.ts")
  const { proofText } = await import("../../src/proving.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { get, save } = await import("../../src/store.ts")
  const p: Project = {
    id: "isolated", name: "Ichor", url: process.env.ICHOR_REPO!, branch: "main", push: "ask",
    rule: "only", servers: ["worker"], fallback: "auto", models: { ...BALANCED, judge: FLASH_ANGEL },
  }
  save("project", p)
  // Exercise the old review path before loading the compiler helper absent on the comparison base.
  const commit = "a".repeat(64)
  const legacy: Kept = { id: "legacy", n: 13, project: p.id, title: "Review", goal: "Review", state: "judging",
    round: 1, at, commit, provedCommit: commit, short: { judged: commit } }
  save("quest", legacy)
  await judging(p, legacy)
  assert.equal(get("quest", legacy.id)?.state, "judging", "A legacy pass without compiler proof must not advance to pushing")

  const { runIchorTypecheck } = await import("../../src/ichor-typecheck.ts")
  const beta = save("server", { id: "beta-gods", on: true, only: "gods", ssh: "beta-gods",
    load: { at, online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 },
  })
  const worker = save("server", { ...beta, id: "worker", only: undefined, ssh: "worker" })
  const prompts: string[] = []
  for (const width of [40, 64]) {
    const commit = "a".repeat(width), combined = "b".repeat(width), tree = "c".repeat(width), broken = "d".repeat(width)
    const mixed = "e".repeat(width === 40 ? 64 : 40)
    const initial = prompts.length
    let elapsed = 125
    let onList: (() => void) | undefined
    let onShow: (() => void) | undefined
    const diagnostic = "deploy/tests/only.ts(7,3): error TS2322: Type 'string' is not assignable to type 'number'."
    const ok = (out = "") => ({ ok: true, out, err: "" })
    byAgent.run = async (s, script, env, input) => {
      if (s.id === worker.id) {
        if (env.COMMIT) return ok(`@commit-sha ${env.COMMIT}\n@commit-tree ${tree}\n@prep-ok\n`)
        assert.equal(env.CMD, "bun x tsc --noEmit")
        const body = Buffer.from(env.CHECKOUT === broken ? diagnostic : "")
        return ok(`@prepared ${env.KEY}\n@executed ${env.KEY}\n@prov 3\n@commit ${env.CHECKOUT}\n@tree ${tree}\n` +
          `@code ${body.length ? 2 : 0}\n@late 0\n@ms ${elapsed}\n@size ${body.length}\n@all ${body.toString("base64")}\n@proof-done\n`)
      }
      assert.equal(s.id, beta.id)
      if (env.INSTANCE) return ok("enabled")
      if (script.includes("git clone") || script.includes("thread settle")) return ok()
      if (script.includes("thread list")) {
        onList?.()
        return ok("[]")
      }
      if (script.includes("thread show")) onShow?.()
      if (script.includes("thread show")) return ok(JSON.stringify({
        thread: { link: "fake-link", status: "completed", runCount: 1 },
        messages: [{ role: "assistant", text: JSON.stringify({ passed: true, evidence: ["ichor-tsc exited 0"] }) }],
      }))
      if (script.includes("thread start")) {
        assert.equal(`${env.PROVIDER}/${env.MODEL}`, "opencode/cliproxy/opencode-go/deepseek-v4.1-flash")
        if (env.ID === p.id) assert.equal(env.BASE, combined)
        console.log("Flash", env.PROVIDER, env.MODEL, "base", env.BASE)
        prompts.push(input)
        return ok(JSON.stringify({ threadId: "review-" + prompts.length }))
      }
      if (input.includes("interrupt")) return ok()
      throw Error("Unexpected transport command " + script)
    }
    const bad = await runIchorTypecheck(p, worker, broken, tree)
    const good = await runIchorTypecheck(p, worker, combined, tree)
    assert.ok("state" in bad && bad.state === "bad")
    assert.ok("state" in good && good.state === "ok")
    assert.ok(good.now)
    const cached = { ...good, now: { ...good.now, reused: true } }
    const fabricated = { ...good, now: { ...good.now, key: "forged" } }
    const earlier = await proofText(bad)
    const base: Kept = { id: "quest-" + width, n: 14, project: p.id, title: "Review", goal: "Review", state: "judging",
      round: 2, at, commit, provedCommit: commit, tested: { commit: combined, tree, ref: "batch", with: [14, 15] } }
    const tick = async (q: Kept, project = p) => {
      save("quest", q)
      await judging(project, q)
      return get("quest", q.id) as Kept
    }
    const invalid: Partial<Kept>[] = [
      {}, { proofs: [bad] }, { proofs: [good, good] }, { proofs: [cached] }, { proofs: [fabricated] },
      { proofs: [good], tested: undefined }, { proofs: [good], provedCommit: broken },
      { proofs: [good], tested: { ...base.tested!, with: [15] } },
      { proofs: [good], commit: mixed, provedCommit: mixed },
      ...[broken, mixed, "g".repeat(width), "a".repeat(41), ""].flatMap(id => [
        { proofs: [good], tested: { ...base.tested!, commit: id } },
        { proofs: [good], tested: { ...base.tested!, tree: id } },
      ]),
      { proofs: [good], short: { judged: commit } },
    ]
    const blocked = async (q: Kept) => {
      const count = prompts.length
      const waiting = await tick(q)
      assert.equal(waiting.state, "judging")
      assert.equal(waiting.passed, undefined)
      assert.equal(waiting.provedCommit, undefined)
      assert.equal(waiting.tested, undefined)
      assert.equal(waiting.judge, undefined)
      assert.equal(prompts.length, count)
    }
    await blocked({ ...base, provedCommit: undefined, tested: undefined })
    for (const patch of invalid) await blocked({ ...base, ...patch })
    await blocked({ ...base, proofs: [good], judge: { server: beta.id, thread: "legacy",
      branch: "ichor/q14-judge-flash-1", model: FLASH_ANGEL, started: at, ended: at, link: "fake-link" } })
    const ready: Kept = { ...base, smallChecked: commit,
      findings: [{ n: 1, text: earlier, weight: "must", open: false, rounds: [1] }],
      proofs: [{ id: "P1", state: "ok", what: { run: "bun other.ts" } }, good] }
    const replace = () => {
      const current = get("quest", base.id) as Kept
      save("quest", { ...current, proofs: [cached] })
    }
    onList = replace
    const cancelled = await tick(ready)
    onList = undefined
    assert.equal(cancelled.judge, undefined)
    assert.equal(prompts.length, initial)
    await blocked(cancelled)
    const started = await tick({ ...ready, small: true })
    assert.equal(started.judge?.model, FLASH_ANGEL)
    assert.equal(prompts.length, initial + 1)
    for (const patch of invalid) await blocked({ ...started, ...patch, proofs: patch.proofs })
    await blocked({ ...started, judge: { ...started.judge!, thread: "different-review" } })
    await blocked({ ...started, commit: broken, provedCommit: broken })
    // The same compiler receipt cannot carry Flash approval across a different batch.
    await blocked({ ...started, tested: { ...started.tested!, with: [14, 16] } })
    await blocked({ ...started, tested: { ...started.tested!, base: broken } })
    await blocked({ ...started, judge: { ...started.judge!, model: "codex/other" } })
    await blocked({ ...started, judge: { ...started.judge!, asked: { state: "sent" } }, proofs: [cached] })
    // A second authentic receipt for identical Git objects supersedes the first.
    elapsed++
    const replacement = await runIchorTypecheck(p, worker, combined, tree)
    assert.ok("state" in replacement && replacement.state === "ok")
    assert.notEqual(replacement.now?.key, good.now.key)
    await blocked({ ...started, proofs: [replacement] })
    const switched = await tick({ ...ready, starts: started.starts })
    assert.ok(switched.judge)
    onShow = replace
    const returned = await tick(switched)
    onShow = undefined
    assert.equal(returned.passed, undefined)
    assert.equal(returned.state, "judging")
    await blocked(returned)
    console.log("Blocked before dispatch and at verdict", width, "branch", commit, "combined", combined, "tree", tree)
    for (const small of [true, false]) {
      const review = await tick({ ...ready, small, starts: prompts.length })
      assert.equal(review.judge?.model, FLASH_ANGEL)
      const prompt = prompts.at(-1)!
      for (const part of [combined, tree, "[ichor-tsc]", "bun x tsc --noEmit", "exit 0", "Current TypeScript diagnostics: none",
        "Earlier TypeScript failures", diagnostic, "[P1]", "bun other.ts"]) assert.ok(prompt.includes(part), part)
      const passed = await tick(review)
      assert.equal(passed.state, "push?")
      assert.equal(passed.passed, commit)
      console.log(small ? "small" : "full", review.state, "->", passed.state, "passed", passed.passed)
    }
    const other = save("project", { ...p, id: "other", url: "https://example.invalid/other" })
    const ordinary = await tick({ ...base, id: "other-quest", project: other.id, provedCommit: undefined, tested: undefined }, other)
    assert.equal(ordinary.judge?.model, FLASH_ANGEL)
    assert.equal(prompts.length, initial + 5)
    assert.ok(!prompts.at(-1)!.includes("ichor-tsc"))
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
