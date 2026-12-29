/** Disjoint Angel findings become parallel repair tasks; conflicts, unknown scope,
 * command failures, media paths and shared threads stay safe and checks stay required. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Project, Run, Server } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-repair-split-")
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", T3CODE_HOME: home })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { get, save } = await import("../../src/store.ts")
  const { tasksOf } = await import("../../src/engine/kept.ts")
  const { applyFindings } = await import("../../src/engine/findings.ts")
  const { sendBack, addLate } = await import("../../src/engine/review-back.ts")

  const model = "codex/gpt-6.3-astra:medium"
  const at = Date.now()
  const serverId = "worker-one"
  const load = { at, online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 }
  save("server", { id: serverId, ssh: "worker.invalid", on: true, load } as Server)

  const project: Project = save("project", {
    id: "demo",
    name: "Demo",
    url: "https://example.invalid/demo",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: { god: model, leader: model, party: model, judge: model, helper: model },
  })

  const multiProject: Project = save("project", {
    ...project,
    id: "multi",
    name: "Multi",
    repos: [
      { id: "web", name: "Web", url: "https://example.invalid/web", branch: "main", primary: true },
      { id: "api", name: "Api", url: "https://example.invalid/api", branch: "main" },
    ],
  })

  const judge: Run = { server: serverId, thread: "judge-1", link: "", model, started: at - 1_000, ended: at - 500, branch: "ichor/q1-judge-1" }

  let seq = 0
  function makeQuest(opts: {
    p?: Project
    state?: Kept["state"]
    round?: number
    tasks?: { n: number; files?: string[]; thread?: string; repo?: string; role?: KeptTask["role"] }[]
  } = {}) {
    const id = `q-${++seq}`
    const p = opts.p ?? project
    const q = save("quest", {
      id,
      project: p.id,
      n: seq,
      title: `Quest ${seq}`,
      goal: "Fix Angel issues",
      state: opts.state ?? "judging",
      round: opts.round ?? 1,
      at,
      commit: "a".repeat(40),
      provedCommit: "a".repeat(40),
      passed: "b".repeat(40),
      judge,
      files: opts.tasks?.flatMap(t => t.files ?? []),
    } as Kept) as Kept
    for (const t of opts.tasks ?? []) {
      save("task", {
        id: `${id}-${t.n}`,
        quest: id,
        n: t.n,
        title: `Part ${t.n}`,
        brief: `Build ${t.n}`,
        role: t.role ?? "builder",
        done_means: "Done",
        after: [],
        state: "done",
        tries: 1,
        files: t.files,
        ...(t.repo && { repo: t.repo }),
        run: {
          server: serverId,
          thread: t.thread ?? `thread-${id}-${t.n}`,
          link: "",
          model,
          started: at - 2_000,
          ended: at - 1_500,
          branch: `ichor/q${seq}-${t.n}-abcde`,
          ...(t.repo && { repo: t.repo }),
        },
      } as KeptTask)
    }
    return { p, q }
  }

  async function reject(p: Project, q: Kept, texts: string[]) {
    const applied = applyFindings(q.findings, texts.map(text => ({ text, weight: "must" as const, was: 0 })), q.round, new Set(), true)
    const ok = await sendBack(p, q, applied, judge, undefined, () => ({}), () => get("quest", q.id) as Kept | undefined)
    assert.equal(ok, true)
    const after = get("quest", q.id) as Kept
    assert.equal(after.state, "working")
    assert.equal(after.round, q.round + 1)
    assert.equal(after.provedCommit, undefined, "checks must rerun after repair")
    assert.equal(after.passed, undefined, "prior pass must be cleared")
    assert.equal(after.judge, undefined, "prior Angel run must be cleared")
    const repairs = (tasksOf(after) as KeptTask[]).filter(t => t.role === "repair")
    const threads = repairs.map(r => r.run?.thread).filter((t): t is string => !!t)
    assert.equal(new Set(threads).size, threads.length, `double writer on thread: ${threads.join(", ")}`)
    assert.ok(repairs.every(r => r.state === "waiting" && r.after.length === 0))
    return repairs
  }

  // 1. One builder wrote 3 files; Angel rejects with 3 disjoint file-scoped issues.
  {
    const { p, q } = makeQuest({ tasks: [{ n: 1, files: ["src/a.ts", "src/b.ts", "src/c.ts"] }] })
    const repairs = await reject(p, q, [
      "src/a.ts: button label is clipped on 360px",
      "src/b.ts: empty state copy is missing",
      "src/c.ts: retry count is off by one",
    ])
    assert.equal(repairs.length, 3, `expected 3 parallel repairs, got ${repairs.length}`)
    assert.deepEqual(repairs.map(r => r.files), [["src/a.ts"], ["src/b.ts"], ["src/c.ts"]])
    assert.equal(repairs.filter(r => r.run?.thread).length, 1, "at most one repair reuses the single builder thread")
  }

  // 2. One builder thread wrote 2 separate parts; both have disjoint findings.
  {
    const { p, q } = makeQuest({
      tasks: [
        { n: 1, files: ["src/part-one.ts"], thread: "shared-thread" },
        { n: 2, files: ["src/part-two.ts"], thread: "shared-thread" },
      ],
    })
    const repairs = await reject(p, q, [
      "src/part-one.ts: missing guard",
      "src/part-two.ts: wrong default value",
    ])
    assert.equal(repairs.length, 2, `expected 2 parallel repairs, got ${repairs.length}`)
    assert.deepEqual(repairs.map(r => r.files), [["src/part-one.ts"], ["src/part-two.ts"]])
    assert.equal(repairs.filter(r => r.run?.thread === "shared-thread").length, 1)
    assert.equal(repairs.filter(r => !r.run).length, 1)
  }

  // 3. Two builders; 1 owned finding + 2 disjoint unowned findings must not batch onto biggest.
  {
    const { p, q } = makeQuest({
      tasks: [
        { n: 1, files: ["src/a.ts", "src/x.ts"] },
        { n: 2, files: ["src/b.ts"] },
      ],
    })
    const repairs = await reject(p, q, [
      "src/a.ts: header wraps",
      "src/c.ts: missing aria-label",
      "src/d.ts: timeout not retried",
    ])
    assert.equal(repairs.length, 3, `expected 3 parallel repairs, got ${repairs.length}`)
    assert.deepEqual(repairs.map(r => r.files), [["src/a.ts"], ["src/c.ts"], ["src/d.ts"]])
    assert.equal(repairs[0]!.run?.thread, `thread-${q.id}-1`)
    assert.equal(repairs[1]!.run, undefined)
    assert.equal(repairs[2]!.run, undefined)
  }

  // 4. Single unowned finding gets its own file scope instead of biggest's thread and files.
  {
    const { p, q } = makeQuest({
      tasks: [
        { n: 1, files: ["src/a.ts", "src/x.ts"] },
        { n: 2, files: ["src/b.ts"] },
      ],
    })
    const repairs = await reject(p, q, ["src/unowned.ts: wrong status code"])
    assert.equal(repairs.length, 1)
    assert.deepEqual(repairs[0]!.files, ["src/unowned.ts"])
    assert.equal(repairs[0]!.run, undefined)
  }

  // 5. Two builders: builder 1 has 2 disjoint findings, builder 2 has 1 finding -> 3 repairs.
  {
    const { p, q } = makeQuest({
      tasks: [
        { n: 1, files: ["src/a.ts", "src/b.ts"] },
        { n: 2, files: ["src/c.ts"] },
      ],
    })
    const repairs = await reject(p, q, [
      "src/a.ts: typo A",
      "src/b.ts: typo B",
      "src/c.ts: typo C",
    ])
    assert.equal(repairs.length, 3)
    assert.deepEqual(repairs.map(r => r.files), [["src/a.ts"], ["src/b.ts"], ["src/c.ts"]])
    assert.equal(repairs[0]!.run?.thread, `thread-${q.id}-1`)
    assert.equal(repairs[1]!.run, undefined)
    assert.equal(repairs[2]!.run?.thread, `thread-${q.id}-2`)
  }

  // 6. addLate splits disjoint unowned issues into parallel fresh repairs.
  {
    const { p, q } = makeQuest({ state: "working", tasks: [{ n: 1, files: ["src/a.ts"] }] })
    const ok = await addLate(p, q, [
      { text: "src/late-one.ts: missing check", weight: "must", was: 0 },
      { text: "src/late-two.ts: stale label", weight: "must", was: 0 },
    ], q.round, () => ({}), () => get("quest", q.id) as Kept | undefined)
    assert.equal(ok, true)
    const repairs = (tasksOf(get("quest", q.id) as Kept) as KeptTask[]).filter(t => t.role === "repair")
    assert.equal(repairs.length, 2, `expected 2 late repairs, got ${repairs.length}`)
    assert.deepEqual(repairs.map(r => r.files), [["src/late-one.ts"], ["src/late-two.ts"]])
    assert.ok(repairs.every(r => !r.run))
  }

  // 7. Same-file findings stay batched (do not split conflicts).
  {
    const { p, q } = makeQuest({ tasks: [{ n: 1, files: ["src/a.ts", "src/b.ts"] }] })
    const repairs = await reject(p, q, [
      "src/a.ts:10 missing label",
      "src/a.ts (line 20): wrong color",
    ])
    assert.equal(repairs.length, 1)
    assert.ok(repairs[0]!.brief.includes("missing label") && repairs[0]!.brief.includes("wrong color"))
  }

  // 8. Transitive overlap stays batched while disjoint file splits off.
  {
    const { p, q } = makeQuest({ tasks: [{ n: 1, files: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"] }] })
    const repairs = await reject(p, q, [
      "src/a.ts and src/b.ts: mismatch",
      "src/b.ts and src/c.ts: mismatch",
      "src/d.ts: unrelated typo",
    ])
    assert.equal(repairs.length, 2)
    assert.deepEqual(repairs.map(r => r.files), [["src/a.ts", "src/b.ts", "src/c.ts"], ["src/d.ts"]])
  }

  // 9. Directory + file prefix overlap stays batched.
  {
    const { p, q } = makeQuest({ tasks: [{ n: 1, files: ["src/web/app.tsx", "src/web/card.tsx"] }] })
    const repairs = await reject(p, q, [
      "src/web/: dark mode contrast wrong",
      "src/web/app.tsx: button clipped",
    ])
    assert.equal(repairs.length, 1)
  }

  // 10. Bare basename + full path stays batched.
  {
    const { p, q } = makeQuest({ tasks: [{ n: 1, files: ["src/a/index.ts", "src/b/other.ts"] }] })
    const repairs = await reject(p, q, [
      "index.ts: missing export",
      "src/a/index.ts: wrong import",
    ])
    assert.equal(repairs.length, 1)
  }

  // 11. Distinct full paths sharing basename split cleanly.
  {
    const { p, q } = makeQuest({ tasks: [{ n: 1, files: ["src/a/index.ts", "src/b/index.ts"] }] })
    const repairs = await reject(p, q, [
      "src/a/index.ts: missing export",
      "src/b/index.ts: wrong import",
    ])
    assert.equal(repairs.length, 2)
    assert.deepEqual(repairs.map(r => r.files), [["src/a/index.ts"], ["src/b/index.ts"]])
  }

  // 12. Unknown-scope finding prevents unsafe split.
  {
    const { p, q } = makeQuest({ tasks: [{ n: 1, files: ["src/a.ts", "src/b.ts"] }] })
    const repairs = await reject(p, q, [
      "src/a.ts: missing label",
      "Reload loses the saved draft",
    ])
    assert.equal(repairs.length, 1)
  }

  // 13. Screenshot path only is unknown scope (not a source file).
  {
    const { p, q } = makeQuest({ tasks: [{ n: 1, files: ["src/a.ts", "src/b.ts"] }] })
    const repairs = await reject(p, q, [
      "src/a.ts: missing label",
      "/home/user/ichor/shots/phone-sheet.png shows overlap",
    ])
    assert.equal(repairs.length, 1)
    assert.ok(!repairs[0]!.files?.some(f => f.includes(".png")))
  }

  // 14. Command failure finding is unknown scope.
  {
    const { p, q } = makeQuest({ tasks: [{ n: 1, files: ["src/a.ts", "src/b.ts"] }] })
    const repairs = await reject(p, q, [
      "src/a.ts: missing label",
      "$ bun deploy/tests/b.ts\nexit 1",
    ])
    assert.equal(repairs.length, 1)
  }

  // 15. Multi-repo same path splits cleanly when both carry repo tags; stays batched when one lacks tag.
  {
    const { p, q } = makeQuest({
      p: multiProject,
      tasks: [
        { n: 1, repo: "web", files: ["src/index.ts"] },
        { n: 2, repo: "api", files: ["src/index.ts"] },
      ],
    })
    const repairs = await reject(p, q, [
      "[web] src/index.ts: button clipped",
      "[api] src/index.ts: returns 500",
    ])
    assert.equal(repairs.length, 2)
    assert.deepEqual(repairs.map(r => r.repo), ["web", "api"])
    assert.deepEqual(repairs.map(r => r.files), [["src/index.ts"], ["src/index.ts"]])
    assert.equal(repairs[0]!.run?.thread, `thread-${q.id}-1`)
    assert.equal(repairs[1]!.run?.thread, `thread-${q.id}-2`)

    const m2 = makeQuest({
      p: multiProject,
      tasks: [
        { n: 1, repo: "web", files: ["src/index.ts"] },
        { n: 2, repo: "api", files: ["src/index.ts"] },
      ],
    })
    const batched = await reject(m2.p, m2.q, [
      "[web] src/index.ts: button clipped",
      "src/index.ts: missing check",
    ])
    assert.equal(batched.length, 1)
  }

  // 16. After ROUNDS (round 3), split disjoint issues onto fresh workers with no owner reuse.
  {
    const { p, q } = makeQuest({ round: 2, tasks: [{ n: 1, files: ["src/a.ts", "src/b.ts"] }] })
    const q3 = save("quest", { ...q, round: 3, testRounds: 2 } as Kept) as Kept
    const repairs = await reject(p, q3, [
      "src/a.ts: bug A",
      "src/b.ts: bug B",
    ])
    assert.equal(repairs.length, 2)
    assert.ok(repairs.every(r => !r.run), "fresh eyes after ROUNDS must not reuse builder thread")
  }

  // 17. Empty done tasks with disjoint findings still split into fresh repairs.
  {
    const { p, q } = makeQuest({ tasks: [] })
    const repairs = await reject(p, q, [
      "src/a.ts: bug A",
      "src/b.ts: bug B",
    ])
    assert.equal(repairs.length, 2)
    assert.deepEqual(repairs.map(r => r.files), [["src/a.ts"], ["src/b.ts"]])
    assert.ok(repairs.every(r => !r.run))
  }

  // 18. Known bare basenames resolve to full paths; prose dotted words stay unknown.
  {
    const { p, q } = makeQuest({ tasks: [{ n: 1, files: ["src/web/header.tsx", "src/api/server.ts"] }] })
    const repairs = await reject(p, q, [
      "header.tsx: clipped title",
      "server.ts: returns 500",
    ])
    assert.equal(repairs.length, 2)
    assert.deepEqual(repairs.map(r => r.files), [["src/web/header.tsx"], ["src/api/server.ts"]])

    const prose = makeQuest({ tasks: [{ n: 1, files: ["src/a.ts", "src/b.ts"] }] })
    const kept = await reject(prose.p, prose.q, [
      "src/a.ts: broken",
      "e.g. window.open fails on example.com v1.2",
    ])
    assert.equal(kept.length, 1)
  }

  // 19. URL containing a longer file path is ignored for both splitting and owner matching.
  {
    const { p, q } = makeQuest({
      tasks: [
        { n: 1, files: ["src/a.ts"] },
        { n: 2, files: ["src/very-long-other.ts"] },
      ],
    })
    const repairs = await reject(p, q, [
      "src/a.ts: see https://example.com/src/very-long-other.ts for reference",
      "src/very-long-other.ts: missing export",
    ])
    assert.equal(repairs.length, 2)
    assert.deepEqual(repairs.map(r => r.files), [["src/a.ts"], ["src/very-long-other.ts"]])
    assert.equal(repairs[0]!.run?.thread, `thread-${q.id}-1`)
    assert.equal(repairs[1]!.run?.thread, `thread-${q.id}-2`)
  }

  // 20. Relative parent path (../shared.ts) and [P1] tag stay conservative.
  {
    const { p, q } = makeQuest({ tasks: [{ n: 1, files: ["src/a.ts", "src/b.ts"] }] })
    const rel = await reject(p, q, [
      "src/a.ts: broken",
      "../shared.ts: bad import",
    ])
    assert.equal(rel.length, 1)

    const proofTag = makeQuest({ tasks: [{ n: 1, files: ["src/a.ts", "src/b.ts"] }] })
    const tagged = await reject(proofTag.p, proofTag.q, [
      "[P1] src/a.ts: broken",
      "[P2] src/b.ts: broken",
    ])
    assert.equal(tagged.length, 2)
    assert.ok(tagged.every(r => !r.repo))
  }

  console.log("repair-split: all 20 Angel repair-splitting regression checks passed.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
