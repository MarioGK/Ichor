/** Bryta quest 114: the main it began on did not compile, main was repaired, and each check of the quest failed again for minutes.
 * Real Git with Ichor's own clone, lock and queue, and the real check step. Only the compiler is played. Each case names one danger.
 * `bun deploy/tests/inherited-failure.ts 2/4` runs every fourth case from the second on, to run the parts side by side. */
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"

const home = mkdtempSync(join(tmpdir(), "inherited-failure-")), work = home + "/work", origin = home + "/origin.git"
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
const git = (...args: string[]) => {
  const r = Bun.spawnSync(["git", ...args], { cwd: work })
  assert.equal(r.exitCode, 0, args.join(" ") + r.stderr)
  return r.stdout.toString().trim()
}
const has = (head: string, file: string, word: string) => {
  const r = Bun.spawnSync(["git", "show", `${head}:${file}`], { cwd: work })
  return r.exitCode === 0 && r.stdout.toString().includes(word)
}
const tip = (branch: string) => git("ls-remote", origin, "refs/heads/" + branch).split("\t")[0]!
function commit(files: Record<string, string>, branch?: string) {
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(join(work, file, ".."), { recursive: true })
    writeFileSync(join(work, file), text)
  }
  git("add", "-A"); git("commit", "-qm", Object.keys(files).join(" "))
  if (branch) git("push", "-q", "origin", `HEAD:refs/heads/${branch}`)
  return git("rev-parse", "HEAD")
}
/** A commit of somebody else, on a branch as it is now. */
const push = (branch: string, files: Record<string, string>) => {
  git("fetch", "-q", "origin"); git("checkout", "-q", "--detach", "origin/" + branch)
  return commit(files, branch)
}

type Hook = () => unknown
const hooks: { beforeJoin?: Hook; afterJoin?: Hook; duringProbe?: Hook; lost?: boolean } = {}
let joins = 0, builds: string[] = [], told = (errors: string[], _commit: string) => dotnet(errors)
const dotnet = (errors: string[], total = errors.length) => errors.length
  ? `${errors.join("\n")}\n\nBuild FAILED.\n\n${errors.join("\n")}\n    0 Warning(s)\n    ${total} Error(s)\n` : "Build succeeded.\n    0 Warning(s)\n"

let bad = 0
try {
  mkdirSync(work)
  Bun.spawnSync(["git", "init", "-q", "--bare", "-b", "main", origin])
  git("init", "-q", "-b", "main")
  git("config", "user.email", "t@example.invalid"); git("config", "user.name", "T")
  git("remote", "add", "origin", origin)
  commit({ "readme.md": "first\n" }, "main")

  const { save, get } = await import("../../src/store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const { git: ichorGit } = await import("../../src/git.ts")
  const { busy } = await import("../../src/quests.ts")
  const { tasksOf } = await import("../../src/engine/kept.ts")
  const { judging } = await import("../../src/engine/judging.ts")
  const { testTick, testing } = await import("../../src/engine/together.ts")

  const p = save("project", { id: "bryta", name: "Bryta", url: origin, branch: "main", rule: "any", servers: [], push: "alone",
    models: { god: "god", leader: "leader", party: "worker", judge: "angel", helper: "helper" } } as never)
  save("server", { id: "delta", on: true, ssh: "delta", load: { at: Date.now(), online: true, cores: 16, load1: 0, freeGb: 20, totalGb: 32, diskGb: 100 } } as never)
  const now = (n: number) => get("quest", "q" + n) as Kept & { mainRefresh?: any[] }

  byAgent.run = async (_, script, env) => {
    const ok = (out: string) => ({ ok: true, out, err: "" })
    const tree = (c: string) => git("rev-parse", c + "^{tree}")
    if (script.includes("/ichor/git")) {
      const joining = !!env.JOINED || script.includes("git checkout -q -B need")
      if (joining) { joins++; await hooks.beforeJoin?.() }
      if (env.PAIRS || env.FILES) await hooks.duringProbe?.()
      const r = Bun.spawn(["bash", "-c", script], { env: { ...process.env, HOME: home, ...env }, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
      const [out, err, code] = await Promise.all([new Response(r.stdout).text(), new Response(r.stderr).text(), r.exited])
      if (joining) {
        await hooks.afterJoin?.()
        if (hooks.lost) { hooks.lost = false; return { ok: false, out: "", err: "Connection closed.", lost: true } }
      }
      return { ok: code === 0, out, err }
    }
    if (env.COMMIT) {
      git("fetch", "-q", "origin")
      const bases = (env.BASES ?? "").split(" ").filter(Boolean).map(b => `@base-sha ${b} ${git("rev-parse", b)}\n@base-tree ${b} ${tree(b)}\n`).join("")
      return ok(`@commit-sha ${env.COMMIT}\n@commit-tree ${tree(env.COMMIT)}\n${bases}@prep-ok\n`)
    }
    if (!env.CHECKOUT) return ok("")
    const c = env.CHECKOUT, shop = `/srv/shop/wt-${builds.push(c)}`
    const errors = [
      ...(has(c, "ui/Lists.cs", "Missing") ? [`${shop}/ui/Lists.cs(9,3): error CS0117: 'PatchMode' has no 'Missing' [${shop}/ui/Ui.csproj]`] : []),
      ...(has(c, "app/Own.cs", "broken") ? [`${shop}/app/Own.cs(1,1): error CS1002: ; expected [${shop}/app/App.csproj]`] : []),
    ]
    // The regression: without the work of the quest the check fails by itself, also when everything compiles.
    const log = Buffer.from(errors.length ? told(errors, c) : has(c, "app/Own.cs", "") ? dotnet([]) : "Build succeeded.\nThe commission is not there.\n")
    const code = errors.length || !has(c, "app/Own.cs", "") ? 1 : 0
    return ok(`@prov 3\n@commit ${c}\n@tree ${tree(c)}\n@code ${code}\n@late 0\n@ms 10\n@size ${log.length}\n@all ${log.toString("base64")}\n@proof-done\n`)
  }
  const settle = async () => {
    for (const end = Date.now() + 15_000; (testing.size || busy.size) && Date.now() < end;) await Bun.sleep(3)
    assert(!testing.size && !busy.size, "The check did not end.")
  }
  const check = async (n: number) => { await judging(p, now(n)); testTick(p); await settle() }
  const repairs = (n: number) => (tasksOf(now(n)) as KeptTask[]).filter(t => t.role === "repair")

  let count = 0
  /** A new main that does not compile, and a quest that starts from it. */
  const start = (own: Record<string, string> = { "app/Own.cs": "own\n" }, broken = "PatchMode.Missing") => {
    const n = ++count
    joins = 0; builds = []; told = errors => dotnet(errors)
    for (const k of Object.keys(hooks) as (keyof typeof hooks)[]) delete hooks[k]
    const base = push("main", { "ui/Lists.cs": `${broken}; // ${n}\n`, "app/Book.cs": `book ${n}\n` })
    const head = commit(own, `ichor/q${n}`)
    save("quest", { id: "q" + n, n, project: p.id, title: "Commission", goal: "Commission", state: "judging", round: 1, at: Date.now(), base } as Kept)
    save("task", { id: `q${n}-1`, quest: "q" + n, n: 1, title: "Part", brief: "Part", role: "builder", state: "done", tries: 1, after: [], base, commit: head,
      prove: [{ run: `dotnet build # ${n}`, before: true, minutes: 12 }] } as never)
    return { n, base, head, B: `ichor/q${n}` }
  }
  const fix = (n: number) => push("main", { "ui/Lists.cs": `PatchMode.Remove; // ${n}\n` })
  /** The failure went the ordinary way, and nobody touched the branch. */
  const ordinary = (n: number, branch: string, round = 2) => {
    assert.equal(tip(`ichor/q${n}`), branch, "The branch must stay as it was")
    assert.equal(repairs(n).length, 1, "It must be repaired as always")
    assert.equal(!!repairs(n)[0]!.merge, false)
    assert.deepEqual([now(n).state, now(n).round, now(n).provedCommit], ["working", round, undefined])
  }
  const pause = (n: number) => save("quest", { ...now(n), state: "paused", before: "judging" } as Kept)
  const resume = (n: number) => save("quest", { ...now(n), state: "judging", before: undefined } as Kept)

  const cases: [string, () => Promise<unknown>][] = [
    ["inherited fault: exactly that main is joined once, and only a new check proves it", async () => {
      const { n, base, head, B } = start(), fixed = fix(n)
      await check(n)
      assert.equal(repairs(n).length, 0, "A repair was made for a fault that main has already repaired")
      const joined = tip(B)
      assert.deepEqual(git("fetch", "-q", "origin") + git("rev-parse", joined + "^1", joined + "^2").split("\n").join(" "), `${head} ${fixed}`)
      assert.deepEqual([now(n).state, now(n).round, now(n).commit, now(n).provedCommit, now(n).tested], ["judging", 1, joined, undefined, undefined])
      assert(!builds.includes(joined), "Nothing has checked it yet")
      const kept = now(n).mainRefresh!
      assert.deepEqual([kept.length, kept[0].commit, kept[0].main, kept[0].joined], [1, head, fixed, joined])
      assert(kept[0].failed[0].now && kept[0].failed[0].before, "Both failed logs stay")
      await check(n)
      const done = now(n).proofs![0]!
      assert.deepEqual([now(n).provedCommit, done.state, done.now!.commit, done.now!.code], [joined, "ok", joined, 0])
      assert.deepEqual([done.before!.commit, done.before!.code], [fixed, 1], "The old side must fail on a main that compiles, not on the broken one")
      assert.notEqual(fixed, base)
      assert.equal(joins, 1)
    }],
    ["own fault beside the inherited one: ordinary repair", async () => {
      const { n, head } = start({ "app/Own.cs": "broken\n" }); fix(n)
      await check(n); ordinary(n, head); assert.equal(joins, 0)
    }],
    ["the quest changed the named file too: ordinary repair", async () => {
      const { n, head } = start({ "app/Own.cs": "own\n", "ui/Lists.cs": "PatchMode.Missing; // quest\n" }); fix(n)
      await check(n); ordinary(n, head); assert.equal(joins, 0)
    }],
    ["main moved but left the named file alone: ordinary repair", async () => {
      const { n, head } = start(); push("main", { "notes.md": `${n}\n` })
      await check(n); ordinary(n, head); assert.equal(joins, 0)
    }],
    ["main did not move: ordinary repair", async () => {
      const { n, head } = start()
      await check(n); ordinary(n, head); assert.equal(joins, 0)
    }],
    ["conflict: one merge repair with the files, branch untouched", async () => {
      const { n, head, B } = start({ "app/Own.cs": "own\n", "app/Book.cs": "quest side\n" }); push("main", { "app/Book.cs": "main side\n" }); fix(n)
      await check(n)
      assert.equal(tip(B), head)
      assert.deepEqual(repairs(n).map(t => [!!t.merge, t.files]), [[true, ["app/Book.cs"]]])
      assert.deepEqual([now(n).round, now(n).provedCommit], [1, undefined])
    }],
    ["race: main moves after the look: that other main is not joined", async () => {
      const { n, head } = start(); fix(n)
      hooks.beforeJoin = () => { hooks.beforeJoin = undefined; push("main", { "notes.md": `unseen ${n}\n` }) }
      await check(n); ordinary(n, head)
    }],
    ["race: somebody pushes to the branch after the look: it stays and is no join", async () => {
      const { n, B } = start(); fix(n)
      let theirs = ""
      hooks.beforeJoin = () => { hooks.beforeJoin = undefined; theirs = push(B, { "app/Theirs.cs": "theirs\n" }) }
      await check(n); ordinary(n, theirs)
    }],
    ["race: somebody else brings main to the branch: a branch that has main already is no join", async () => {
      const { n, B } = start(); fix(n)
      let theirs = ""
      hooks.beforeJoin = () => {
        hooks.beforeJoin = undefined
        git("fetch", "-q", "origin"); git("checkout", "-q", "--detach", "origin/" + B); git("merge", "-q", "--no-edit", "origin/main")
        theirs = commit({ "app/Theirs.cs": "theirs\n" }, B)
      }
      await check(n); ordinary(n, theirs)
    }],
    ["race: somebody pushes while Ichor pushes: the lease refuses and theirs stays", async () => {
      const { n, B } = start(); fix(n)
      git("checkout", "-q", "--detach", "origin/" + B)
      const theirs = commit({ "app/Theirs.cs": "theirs\n" }), hook = `${home}/ichor/git/bryta/.git/hooks/pre-push`
      hooks.beforeJoin = () => {
        mkdirSync(join(hook, ".."), { recursive: true })
        writeFileSync(hook, `#!/bin/sh\nrm -f "$0"\nenv -u GIT_DIR git -C ${work} push -q origin ${theirs}:refs/heads/${B}\n`)
        chmodSync(hook, 0o755)
      }
      await check(n); ordinary(n, theirs)
    }],
    ["lost answer after the push: the same join is found again, not made twice", async () => {
      const { n, head, B } = start(); fix(n); hooks.lost = true
      await check(n)
      const joined = tip(B)
      assert.equal(repairs(n).length, 0)
      assert.deepEqual([now(n).commit, now(n).mainRefresh!.length, joins], [joined, 1, 2])
      git("fetch", "-q", "origin")
      assert.equal(git("rev-parse", joined + "^1"), head)
      await check(n); assert.equal(now(n).provedCommit, joined)
    }],
    ["pause while the join waits in the queue: it never starts", async () => {
      const { n, head, B } = start(); fix(n)
      hooks.duringProbe = () => { hooks.duringProbe = undefined; void ichorGit(p, "sleep 0.3").then(() => pause(n)) }
      await check(n)
      assert.deepEqual([joins, tip(B), now(n).state, repairs(n).length], [0, head, "paused", 0])
    }],
    ["a new owner decision in the queue leaves the branch and decision untouched", async () => {
      const { n, head, B } = start(); fix(n)
      hooks.duringProbe = () => {
        hooks.duringProbe = undefined
        void ichorGit(p, "sleep 0.15").then(() => save("quest", { ...now(n), wait: { owner: true, key: "decision", n: 1, at: Date.now() } } as Kept))
      }
      await check(n)
      assert.deepEqual([joins, tip(B), now(n).wait?.key, repairs(n).length], [0, head, "decision", 0])
      pause(n)
    }],
    ["a change to server permissions in the queue cancels the push", async () => {
      const { n, head, B } = start(); fix(n)
      hooks.duringProbe = () => {
        hooks.duringProbe = undefined
        void ichorGit(p, "sleep 0.15").then(() => save("project", { ...p, rule: "but", servers: ["delta"] }))
      }
      try {
        await check(n)
        assert.deepEqual([joins, tip(B), repairs(n).length], [0, head, 0])
      } finally { pause(n); save("project", p) }
    }],
    ["pause during the push: nothing is written, and going on finds exactly that join", async () => {
      const { n, head, B } = start(); fix(n)
      let paused = ""
      hooks.afterJoin = () => { hooks.afterJoin = undefined; paused = JSON.stringify(pause(n)) }
      await check(n)
      const joined = tip(B)
      assert.notEqual(joined, head)
      assert.equal(JSON.stringify(now(n)), paused)
      const seen = builds.length
      await check(n)
      assert.equal(builds.length, seen, "Nothing runs while it is paused")
      resume(n); await check(n)
      assert.deepEqual([now(n).commit, now(n).provedCommit, tip(B), repairs(n).length], [joined, undefined, joined, 0])
      await check(n); assert.equal(now(n).provedCommit, joined)
    }],
    ["pause, and somebody pushes on top of the join: going on does not take it for the join", async () => {
      const { n, B } = start(); fix(n)
      hooks.afterJoin = () => { hooks.afterJoin = undefined; pause(n) }
      await check(n)
      const theirs = push(B, { "app/Theirs.cs": "theirs\n" })
      resume(n); await check(n); ordinary(n, theirs)
    }],
    ...([
      ["a log that Ichor cut", errors => "x".repeat(90).concat("\n").repeat(100) + dotnet(errors), "both"],
      ["an old log that Ichor cut", errors => "x".repeat(90).concat("\n").repeat(100) + dotnet(errors), "old"],
      ["fewer errors than the compiler counted", errors => dotnet(errors, errors.length + 1), "both"],
      ["no count of the compiler", errors => errors.join("\n") + "\nBuild FAILED.\n", "both"],
      ["two counts", errors => dotnet(errors) + dotnet(errors), "both"],
      ["an error without a place", errors => dotnet([...errors, "MSBUILD : error MSB1009: Project file does not exist."]), "both"],
      ["another error on the old main", errors => dotnet(errors.map(e => e.replace("CS0117", "CS0999"))), "old"],
      ["extra old diagnostic", errors => dotnet([...errors, "ui/Other.cs(1,1): error CS0117: Additional failure"]), "old"],
    ] as [string, (errors: string[]) => string, "both" | "old"][]).map(([what, say, side]): [string, () => Promise<unknown>] =>
      ["unclear evidence, " + what + ": ordinary repair", async () => {
        const { n, head, base } = start(); fix(n)
        told = (errors, c) => side === "both" || c === base ? say(errors) : dotnet(errors)
        await check(n); ordinary(n, head); assert.equal(joins, 0)
      }]),
    ["main changes the file but does not repair it: two joins for the whole quest, then a repair", async () => {
      const { n, B } = start()
      for (let i = 0; i < 5 && !repairs(n).length; i++) { push("main", { "ui/Lists.cs": `PatchMode.Missing; // ${n} ${i}\n` }); await check(n) }
      assert.equal(joins, 2)
      ordinary(n, tip(B))
      assert.equal(new Set(builds.filter(c => has(c, "app/Own.cs", ""))).size, 3)
    }],
    ["the join shows a fault of the quest: it is not proven and goes to repair", async () => {
      const { n, head, B } = start(); fix(n)
      await check(n)
      const joined = tip(B)
      assert.notEqual(joined, head)
      const run = byAgent.run!
      byAgent.run = async (...a) => { const r = await run(...a); return a[2].CHECKOUT === joined && r ? { ...r, out: r.out.replace("@code 0", "@code 1") } : r }
      try { await check(n) } finally { byAgent.run = run }
      ordinary(n, joined); assert.equal(joins, 1)
    }],
    ["nothing fails: main is not joined", async () => {
      const { n, head } = start(undefined, "PatchMode.Remove"); push("main", { "notes.md": `green ${n}\n` })
      await check(n)
      assert.deepEqual([joins, now(n).provedCommit, now(n).mainRefresh], [0, head, undefined])
    }],
  ]
  const [part, parts] = (process.argv[2] ?? "1/1").split("/").map(Number) as [number, number]
  assert(part >= 1 && part <= parts, "Which part?")
  for (const [i, [name, run]] of cases.entries()) if (i % parts === part - 1) {
    try { await run(); console.log("ok    " + name) }
    catch (e) { bad++; console.log("FAIL  " + name + "\n      " + (e instanceof Error ? e.message : String(e)).split("\n").slice(0, 12).join("\n      ")) }
  }
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(bad ? 1 : 0)
