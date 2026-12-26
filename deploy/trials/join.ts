/**
 * Trials for Quest 58, join once at the end: five quests at the same time, and a part that needs
 * what reached main while its quest is still being built, also two parts at the same time.
 */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import type * as questsType from "../../src/quests.ts"
import type { Kept } from "../../src/quests.ts"
import type * as storeType from "../../src/store.ts"
import type { Project, Quest, Task } from "../../src/types.ts"
import type { Agent, byRole as byRoleFn, json as jsonFn, Turn } from "../trial.ts"

type ScenarioCtx = {
  project: (overrides?: Partial<Project>, seedFiles?: Record<string, string>) => Project
  post: typeof questsType.post
  agent: (fn: Agent) => void
  waitFor: (questId: string, pred: (q: Quest) => boolean, ms?: number) => Promise<Quest>
  waitUntil: <T>(what: string, pred: () => T, ms?: number) => Promise<NonNullable<T>>
  mainFile: (p: Project, relPath: string) => string
  tasks: (questId: string) => Task[]
  store: typeof storeType
}

export type JoinTrialDeps = {
  scenario: (name: string, run: (c: ScenarioCtx) => Promise<void>) => Promise<void>
  need: (ok: unknown, what: string) => asserts ok
  json: typeof jsonFn
  byRole: typeof byRoleFn
  passCheck: string
  gitCmd: (args: string[], cwd?: string) => string
  finishFakeThread: (threadId: string, text: string) => void
}

export default async function runJoinTrials(deps: JoinTrialDeps) {
  const { scenario, json, byRole, passCheck, gitCmd, finishFakeThread } = deps
  const need: (ok: unknown, what: string) => asserts ok = deps.need

  /** Which quest and which part a thread works on, from its title. */
  const questOf = (t: Turn) => Number(/\[Q(\d+)\]/.exec(t.title)?.[1])
  const partOf = (t: Turn) => Number(/\[T(\d+)\]/.exec(t.title)?.[1])

  const done = (summary: string) => json({ done: true, result: summary, summary, checks: [{ what: "ok", passed: true, saw: "ok" }] })

  const plan = (summary: string, parts: { files: string[]; after: number[] }[]) => json({
    summary,
    hard: 1,
    tasks: parts.map((x, i) => ({ n: i + 1, title: `Part ${i + 1}`, brief: `Write ${x.files.join(" and ")}`, role: "builder", done_means: "ok", files: x.files, after: x.after })),
    tests: ["ok"],
    ask: false,
  })

  const joins = (c: ScenarioCtx, q: Quest) => c.tasks(q.id).filter(t => t.title.includes("Bring it together"))

  /** Solves the clash in shared.txt: what is on main stays, and the own line comes after it. */
  const keepBoth = (t: Turn, own: string) => {
    t.git("fetch", "-q", "origin")
    try { t.git("merge", "-q", "--no-edit", "origin/main") } catch {}
    const onMain = gitCmd(["show", "origin/main:shared.txt"], t.worktree)
    t.write("shared.txt", onMain.split("\n").includes(own) ? onMain : `${onMain}${own}\n`)
    t.ship("Keep both sides of shared.txt")
    return done("Joined shared.txt")
  }

  const append = (t: Turn, line: string) => t.write("shared.txt", `${readFileSync(join(t.worktree, "shared.txt"), "utf8")}${line}\n`)

  const onMainToo = (p: Project, commit: string) => {
    try {
      gitCmd(["--git-dir", p.url, "merge-base", "--is-ancestor", commit, p.branch])
      return true
    } catch {
      return false
    }
  }

  // A part that is held open answers "running" at once and is finished later. A start that did not return would leave the part not begun.
  const running = { status: "running" as const, text: "" }

  const gate = () => {
    let open!: () => void
    const shut = new Promise<void>(r => { open = r })
    return { open, shut }
  }

  await scenario("join once: five quests at the same time lose no work of either side", async c => {
    const p = c.project({ push: "alone" }, { "shared.txt": "base\n" })
    const atPartTwo = new Map<number, Turn>()
    const pushed: string[] = []

    c.agent(byRole({
      leader: t => plan("Add an own line to shared.txt, then a second file.", [
        { files: [`q${questOf(t)}-a.txt`, "shared.txt"], after: [] },
        { files: [`q${questOf(t)}-b.txt`], after: [1] },
      ]),
      builder: t => {
        const n = questOf(t)
        if (partOf(t) === 2) {
          atPartTwo.set(n, t)
          return running
        }
        t.write(`q${n}-a.txt`, `a from q${n}\n`)
        append(t, `from-q${n}`)
        pushed.push(t.ship(`Quest ${n} part 1`))
        return done(`Part 1 of quest ${n}`)
      },
      check: passCheck,
      repair: t => keepBoth(t, `from-q${questOf(t)}`),
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    const quests = [1, 2, 3, 4, 5].map(i => c.post(p, { title: `Five at once ${i}`, goal: `Five at once ${i} writes two files and a line in shared.txt` }))
    await c.waitUntil("all five have part 1 done and are at part 2 together", () =>
      quests.every(q => atPartTwo.has(q.n) && c.tasks(q.id)[0]?.state === "done" && c.tasks(q.id)[1]?.state === "running"))

    for (const [i, q] of quests.entries()) {
      const open = quests.slice(i)
      // Each open quest knows what landed and keeps it for the end: none of them joins while it is being built.
      if (i) await c.waitUntil("the open quests know of the new main", () => open.every(o => (c.store.get("quest", o.id) as Kept).moved))
      need(open.every(o => !joins(c, o).length), `A join was made before all parts were done: ${open.filter(o => joins(c, o).length).map(o => o.n).join(", ")}.`)
      const two = atPartTwo.get(q.n)!
      two.write(`q${q.n}-b.txt`, `b from q${q.n}\n`)
      pushed.push(two.ship(`Quest ${q.n} part 2`))
      finishFakeThread(two.thread, done(`Part 2 of quest ${q.n}`))
      await c.waitFor(q.id, x => x.state === "delivered" && !!x.cleaned)
    }

    for (const q of quests) {
      need(c.mainFile(p, `q${q.n}-a.txt`) === `a from q${q.n}\n`, `q${q.n}-a.txt is wrong on main.`)
      need(c.mainFile(p, `q${q.n}-b.txt`) === `b from q${q.n}\n`, `q${q.n}-b.txt is wrong on main.`)
    }
    const lines = c.mainFile(p, "shared.txt").split("\n").filter(Boolean)
    const wanted = ["base", ...quests.map(q => `from-q${q.n}`)]
    need([...lines].sort().join(",") === [...wanted].sort().join(","), `shared.txt must hold each line exactly once, got ${JSON.stringify(lines)}.`)
    need(pushed.length === 10, `Expected 10 builder commits, got ${pushed.length}.`)
    for (const commit of pushed) need(onMainToo(p, commit), `Builder commit ${commit} is not on main.`)

    const all = quests.map(q => c.store.get("quest", q.id)!)
    for (const q of all) {
      const events = q.events ?? []
      const built = events.filter(e => e.what === "done" && (e.n === 1 || e.n === 2))
      need(built.length >= 2, `Quest ${q.n} has no record of both parts being done.`)
      const lastPart = Math.max(...built.map(e => e.at))
      need(events.filter(e => e.what === "back" && e.cause === "merge").every(e => e.at >= lastPart), `Quest ${q.n} was sent to join before its last part was done.`)
      const others = all.filter(o => o.id !== q.id)
      const before = others.filter(o => o.ended! < lastPart).length
      const after = others.filter(o => o.ended! >= lastPart && o.ended! < q.ended!).length
      const count = joins(c, q).length
      console.log(`joins: quest ${q.n}: ${count} (landed before its last part was done: ${before}, after: ${after})`)
      // All that landed while it was built is solved in one join.
      need(count <= (before ? 1 : 0) + after, `Quest ${q.n} joined ${count} times, with ${before} landed before its last part and ${after} after it.`)
    }
  })

  await scenario("join once: a part that needs the new work gets it at once, also with a clash", async c => {
    const p = c.project({ push: "alone" }, { "shared.txt": "base\n" })
    const solve = gate()
    let two: Turn | undefined, three: Turn | undefined
    const threads: string[] = []
    // A call, so that what was seen once does not narrow the next look for the type check.
    const turns = () => threads.length
    let unfinished = "", second = { order: "", joined: false, tool: false, wip: "" }
    let x!: Quest

    c.agent(byRole({
      leader: t => questOf(t) === x.n
        ? plan("Change shared.txt, then use the new tool, and one more file.", [
          { files: ["shared.txt"], after: [] },
          { files: ["x-two.txt"], after: [1] },
          { files: ["x-three.txt"], after: [1] },
        ])
        : plan("Change shared.txt and bring the new tool.", [{ files: ["shared.txt", "new-tool.txt"], after: [] }]),
      builder: async t => {
        if (questOf(t) !== x.n) {
          append(t, "from-other")
          t.write("new-tool.txt", "tool\n")
          t.ship("Other quest brings the tool")
          return done("Brought the tool")
        }
        if (partOf(t) === 1) {
          append(t, "from-x")
          t.ship("X part 1")
          return done("Part 1")
        }
        if (partOf(t) === 3) {
          three = t
          return running
        }
        threads.push(t.thread)
        if (threads.length === 1) {
          two = t
          return running
        }
        const branch = `origin/ichor/q${x.n}`
        const joined = joins(c, x).length === 1 && joins(c, x)[0]!.state === "done"
        t.git("fetch", "-q", "origin")
        t.git("merge", "-q", "--no-edit", branch)
        const wip = join(t.worktree, "x-two.txt")
        second = {
          order: t.message,
          joined,
          tool: existsSync(join(t.worktree, "new-tool.txt")),
          wip: existsSync(wip) ? readFileSync(wip, "utf8") : "",
        }
        t.write("x-two.txt", `${second.wip}whole\n`)
        t.ship("X part 2, finished")
        return done("Part 2")
      },
      check: passCheck,
      repair: async t => {
        await solve.shut
        return keepBoth(t, "from-x")
      },
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    x = c.post(p, { title: "Needs the tool", goal: "Needs the tool changes shared.txt and uses new-tool.txt" })
    await c.waitUntil("parts 2 and 3 are being built", () => two && three && c.tasks(x.id)[1]?.state === "running" && c.tasks(x.id)[2]?.state === "running")
    const other = c.post(p, { title: "Brings the tool", goal: "Brings the tool changes shared.txt and adds new-tool.txt" })
    await c.waitFor(other.id, q => q.state === "delivered" && !!q.cleaned)
    need(!joins(c, x).length, "Nothing asked for the new work yet, so no join may be made.")
    two!.write("x-two.txt", "half\n")
    unfinished = two!.ship("X part 2, unfinished")
    finishFakeThread(two!.thread, json({ done: false, needs_main: "new-tool.txt", summary: "needs the new tool" }))

    await c.waitUntil("the join is made, or part 2 is started again without it", () => joins(c, x).length || turns() > 1)
    need(joins(c, x).length === 1 && turns() === 1, `One join must come before part 2 goes on, got ${joins(c, x).length} joins and ${turns()} turns of part 2.`)
    need(c.tasks(x.id)[2]?.state === "running", "The join must be made while part 3 still runs.")
    solve.open()
    await c.waitUntil("part 2 goes on", () => turns() === 2 || c.tasks(x.id)[1]?.state === "stuck")
    need(turns() === 2 && threads[1] === threads[0], `Part 2 must go on in the same thread, got ${threads.join(", ")}.`)
    await c.waitUntil("part 2 is done", () => c.tasks(x.id)[1]?.state === "done")
    need(second.joined, "Part 2 was sent back before the join was done.")
    need(new RegExp(`origin/ichor/q${x.n}(?![\\d-])`).test(second.order), `Part 2 must be told to merge origin/ichor/q${x.n}:\n${second.order}`)
    need(second.tool, "new-tool.txt is not there after the merge.")
    need(second.wip === "half\n", `The unfinished file was lost, got ${JSON.stringify(second.wip)}.`)
    need(c.tasks(x.id)[1]!.tries === 1, `Needing new work is no failed try, got tries ${c.tasks(x.id)[1]!.tries}.`)
    need(c.tasks(x.id)[2]?.state === "running", "Part 3 must not be waited for.")

    three!.write("x-three.txt", "three\n")
    three!.ship("X part 3")
    finishFakeThread(three!.thread, done("Part 3"))
    await c.waitFor(x.id, q => q.state === "delivered" && !!q.cleaned)
    need(joins(c, x).length === 1, `Exactly one join, got ${joins(c, x).length}.`)
    const lines = c.mainFile(p, "shared.txt").split("\n").filter(Boolean)
    need([...lines].sort().join(",") === "base,from-other,from-x", `Both sides must be in shared.txt once, got ${JSON.stringify(lines)}.`)
    need(c.mainFile(p, "x-two.txt") === "half\nwhole\n" && c.mainFile(p, "new-tool.txt") === "tool\n" && c.mainFile(p, "x-three.txt") === "three\n", "A file of one side is wrong on main.")
    need(onMainToo(p, unfinished), "The unfinished commit is not on main.")
  })

  await scenario("join once: a part that needs the new work gets it without a join when nothing clashes", async c => {
    const p = c.project({ push: "alone" })
    let two: Turn | undefined
    const threads: string[] = []
    let unfinished = "", tool = false, wip = ""
    let x!: Quest

    c.agent(byRole({
      leader: t => questOf(t) === x.n
        ? plan("Write one file, then use the new tool.", [{ files: ["y-one.txt"], after: [] }, { files: ["y-two.txt"], after: [1] }])
        : plan("Bring the new tool.", [{ files: ["new-tool.txt"], after: [] }]),
      builder: async t => {
        if (questOf(t) !== x.n) {
          t.write("new-tool.txt", "tool\n")
          t.ship("Other quest brings the tool")
          return done("Brought the tool")
        }
        if (partOf(t) === 1) {
          t.write("y-one.txt", "one\n")
          t.ship("Y part 1")
          return done("Part 1")
        }
        threads.push(t.thread)
        if (threads.length === 1) {
          two = t
          return running
        }
        t.git("fetch", "-q", "origin")
        t.git("merge", "-q", "--no-edit", `origin/ichor/q${x.n}`)
        tool = existsSync(join(t.worktree, "new-tool.txt"))
        const file = join(t.worktree, "y-two.txt")
        wip = existsSync(file) ? readFileSync(file, "utf8") : ""
        t.write("y-two.txt", `${wip}whole\n`)
        t.ship("Y part 2, finished")
        return done("Part 2")
      },
      check: passCheck,
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    x = c.post(p, { title: "Waits for no join", goal: "Waits for no join writes two files and uses new-tool.txt" })
    await c.waitUntil("part 2 is being built", () => two && c.tasks(x.id)[1]?.state === "running")
    const other = c.post(p, { title: "Adds the tool", goal: "Adds the tool writes new-tool.txt" })
    await c.waitFor(other.id, q => q.state === "delivered" && !!q.cleaned)
    two!.write("y-two.txt", "half\n")
    unfinished = two!.ship("Y part 2, unfinished")
    finishFakeThread(two!.thread, json({ done: false, needs_main: "new-tool.txt", summary: "needs the new tool" }))

    await c.waitFor(x.id, q => q.state === "delivered" && !!q.cleaned)
    need(!c.tasks(x.id).some(t => t.role === "repair"), `No join is needed without a clash, got ${c.tasks(x.id).map(t => t.title).join(", ")}.`)
    need(threads.length === 2 && threads[1] === threads[0], `Part 2 must be sent back once, in the same thread, got ${threads.join(", ")}.`)
    need(tool, "new-tool.txt is not there after the merge.")
    need(wip === "half\n", `The unfinished file was lost, got ${JSON.stringify(wip)}.`)
    need(c.tasks(x.id)[1]!.tries === 1, `Needing new work is no failed try, got tries ${c.tasks(x.id)[1]!.tries}.`)
    need(c.mainFile(p, "y-two.txt") === "half\nwhole\n" && c.mainFile(p, "new-tool.txt") === "tool\n", "A file of one side is wrong on main.")
    need(onMainToo(p, unfinished), "The unfinished commit is not on main.")
  })

  await scenario("join once: two parts that need the new work at the same time share one join", async c => {
    const p = c.project({ push: "alone" }, { "shared.txt": "base\n" })
    const solve = gate()
    const held = new Map<number, Turn>()
    const threads: Record<number, string[]> = { 2: [], 3: [] }
    const seen: Record<number, { joined: boolean; tool: boolean; wip: string }> = {}
    const files: Record<number, string> = { 2: "x-two.txt", 3: "x-three.txt" }
    let repairs = 0
    let x!: Quest

    c.agent(byRole({
      leader: t => questOf(t) === x.n
        ? plan("Change shared.txt, then use the new tool in two files.", [
          { files: ["shared.txt"], after: [] },
          { files: ["x-two.txt"], after: [1] },
          { files: ["x-three.txt"], after: [1] },
        ])
        : plan("Change shared.txt and bring the new tool.", [{ files: ["shared.txt", "new-tool.txt"], after: [] }]),
      builder: async t => {
        if (questOf(t) !== x.n) {
          append(t, "from-other")
          t.write("new-tool.txt", "tool\n")
          t.ship("Other quest brings the tool")
          return done("Brought the tool")
        }
        const part = partOf(t)
        if (part === 1) {
          append(t, "from-x")
          t.ship("X part 1")
          return done("Part 1")
        }
        threads[part]!.push(t.thread)
        if (threads[part]!.length === 1) {
          held.set(part, t)
          return running
        }
        const joined = joins(c, x).length === 1 && joins(c, x)[0]!.state === "done"
        t.git("fetch", "-q", "origin")
        t.git("merge", "-q", "--no-edit", `origin/ichor/q${x.n}`)
        const file = join(t.worktree, files[part]!)
        const wip = existsSync(file) ? readFileSync(file, "utf8") : ""
        seen[part] = { joined, tool: existsSync(join(t.worktree, "new-tool.txt")), wip }
        t.write(files[part]!, `${wip}whole\n`)
        t.ship(`X part ${part}, finished`)
        return done(`Part ${part}`)
      },
      check: passCheck,
      repair: async t => {
        repairs++
        await solve.shut
        return keepBoth(t, "from-x")
      },
      judge: json({ passed: true, evidence: ["ok"], problems: [] }),
    }))

    x = c.post(p, { title: "Two need the tool", goal: "Two need the tool changes shared.txt and uses new-tool.txt in two files" })
    await c.waitUntil("parts 2 and 3 are being built", () => held.size === 2 && c.tasks(x.id)[1]?.state === "running" && c.tasks(x.id)[2]?.state === "running")
    const other = c.post(p, { title: "Brings the tool", goal: "Brings the tool changes shared.txt and adds new-tool.txt" })
    await c.waitFor(other.id, q => q.state === "delivered" && !!q.cleaned)
    need(!joins(c, x).length, "Nothing asked for the new work yet, so no join may be made.")
    const unfinished = [2, 3].map(part => {
      const t = held.get(part)!
      t.write(files[part]!, "half\n")
      return t.ship(`X part ${part}, unfinished`)
    })
    for (const part of [2, 3]) finishFakeThread(held.get(part)!.thread, json({ done: false, needs_main: "new-tool.txt", summary: "needs the new tool" }))

    await c.waitUntil("parts 2 and 3 wait", () => c.tasks(x.id)[1]?.state === "waiting" && c.tasks(x.id)[2]?.state === "waiting")
    need(joins(c, x).length === 1, `Both parts must share one join, got ${joins(c, x).length} joins.`)
    const one = joins(c, x)[0]!.n
    need(c.tasks(x.id).slice(1, 3).every(t => t.after.includes(one)), `Both parts must wait for join ${one}, got ${JSON.stringify(c.tasks(x.id).map(t => [t.n, t.after]))}.`)
    solve.open()
    await c.waitFor(x.id, q => q.state === "delivered" && !!q.cleaned)

    need(joins(c, x).length === 1 && repairs === 1, `Exactly one join and one start of the repair agent, got ${joins(c, x).length} joins and ${repairs} starts.`)
    for (const part of [2, 3]) {
      const turns = threads[part]!
      need(turns.length === 2 && turns[1] === turns[0], `Part ${part} must be sent back once, in the same thread, got ${turns.join(", ")}.`)
      need(seen[part]!.joined, `Part ${part} was sent back before the join was done.`)
      need(seen[part]!.tool, `new-tool.txt is not there after the merge of part ${part}.`)
      need(seen[part]!.wip === "half\n", `The unfinished file of part ${part} was lost, got ${JSON.stringify(seen[part]!.wip)}.`)
      need(c.tasks(x.id)[part - 1]!.tries === 1, `Needing new work is no failed try, got tries ${c.tasks(x.id)[part - 1]!.tries} of part ${part}.`)
      need(c.mainFile(p, files[part]!) === "half\nwhole\n", `${files[part]} is wrong on main.`)
    }
    const lines = c.mainFile(p, "shared.txt").split("\n").filter(Boolean)
    need([...lines].sort().join(",") === "base,from-other,from-x", `Both sides must be in shared.txt once, got ${JSON.stringify(lines)}.`)
    for (const commit of unfinished) need(onMainToo(p, commit), `The unfinished commit ${commit} is not on main.`)
  })
}
