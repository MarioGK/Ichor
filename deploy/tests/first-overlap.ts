/**
 * Regression tests for file protection across re-entry actions and identical-file plans:
 * - normal Try again (`act(q, "again")`) on a stuck or stopped quest that already began sets `resuming` so it waits for an active writer on identical files
 * - adding words on a `push?` quest or pressing `Go` on a replanned `asking` quest sets `resuming` so it rechecks file conflicts
 * - stopped / stuck quests with a still-live agent keep their file reservation in `reallyWorking` / `decideLine` until the agent finishes
 * - identical multi-file plans (2+ files) and identical ignored-only plans never start simultaneously, even after 4+ delivered quests on those files
 * - common infrastructure paths alongside distinct feature files remain parallel
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { decideLine, reallyWorking, type LineQuest } from "../../src/line.ts"
import type { Project, Task } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const NOW = 1_760_000_000_000

const tmpHome = mkdtempSync(join(tmpdir(), "ichor-first-overlap-"))
process.env.ICHOR_HOME = tmpHome
process.env.ICHOR_TEST = "1"

try {
  const store = await import("../../src/store.ts")
  const questsMod = await import("../../src/quests.ts")
  const { act, add } = questsMod
  type Kept = import("../../src/quests.ts").Kept

  const proj: Project = store.save("project", {
    id: "p-ov",
    name: "Overlap",
    url: "https://example.invalid/overlap.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: { god: "m/g:low", leader: "m/l:low", party: "m/p:low", judge: "m/j:low", helper: "m/h:low" },
  })

  const toLine = (q: Kept, extra: Partial<LineQuest> = {}): LineQuest => {
    const ts = store.all("task").filter(t => t.quest === q.id)
    const begun = !!q.replanned || q.round > 1 || q.began !== undefined
      || ts.some(t => t.state !== "waiting" || t.tries > 0 || !!t.run)
      || (q.events ?? []).some(e => e.what === "begun" || e.what === "done")
    const taskFiles = ts.flatMap(t => t.role === "scout" ? [] : t.files ?? [])
    return {
      id: q.id,
      n: q.n,
      project: q.project,
      state: q.state,
      at: q.at,
      ended: q.ended,
      ready: q.ready,
      files: [...new Set([...(q.files ?? []), ...taskFiles])],
      tasks: ts.length,
      begun,
      resuming: q.resuming,
      replanned: !!q.replanned,
      anyway: q.anyway,
      behind: q.behind,
      first: q.first,
      firstFor: q.firstFor,
      ...extra,
    }
  }

  const mkTask = (quest: string, n: number, state: Task["state"], extra: Partial<Task> = {}): Task =>
    store.save("task", {
      id: `${quest}-${n}`,
      quest,
      n,
      title: `Task ${n}`,
      brief: `Edit checkout.ts`,
      role: "builder",
      files: ["checkout.ts"],
      after: [],
      state,
      tries: state === "waiting" ? 0 : 1,
      ...extra,
    })

  // 1. Normal Try again on a stuck quest that had begun must wait for an active writer on the identical file.
  {
    const q1 = store.save("quest", {
      id: "q-ov-1",
      n: 1,
      project: proj.id,
      title: "First checkout change",
      goal: "Update checkout.ts",
      files: ["checkout.ts"],
      state: "stuck",
      round: 1,
      at: NOW - 20_000,
      began: NOW - 19_000,
      events: [{ at: NOW - 20_000, what: "posted" }, { at: NOW - 19_000, what: "begun", n: 1 }],
    } as Kept) as Kept
    mkTask(q1.id, 1, "stuck", { run: { server: "s1", thread: "th-1", link: "", model: "m/p:low", started: NOW - 19_000, ended: NOW - 10_000 } })

    const q2 = store.save("quest", {
      id: "q-ov-2",
      n: 2,
      project: proj.id,
      title: "Second checkout change",
      goal: "Update checkout.ts too",
      files: ["checkout.ts"],
      state: "working",
      round: 1,
      at: NOW - 9_000,
      began: NOW - 8_000,
      events: [{ at: NOW - 9_000, what: "posted" }, { at: NOW - 8_000, what: "begun", n: 1 }],
    } as Kept) as Kept
    mkTask(q2.id, 1, "running", { run: { server: "s1", thread: "th-2", link: "", model: "m/p:low", started: NOW - 8_000 } })

    act(q1, "again")
    const reopened = store.get("quest", q1.id) as Kept
    eq(reopened.state, "working", "Try again reopens stuck quest into working")
    need(reopened.resuming === true, "Try again on a begun quest must set resuming so it rechecks active file writers")

    const held = decideLine([toLine(reopened), toLine(q2, { liveAgent: true })], { now: NOW, agentsFit: () => 5 })
    const d1 = held.find(d => d.id === q1.id)
    need(d1?.action === "files" && d1.blockers.join(",") === "2", `Try again must wait behind active writer Q2 on identical file, got ${JSON.stringify(d1)}`)

    const freed = decideLine([toLine(reopened), toLine({ ...q2, state: "delivered", ended: NOW })], { now: NOW, agentsFit: () => 5 })
    eq(freed.find(d => d.id === q1.id)?.action, "admit", "Try again starts once the active writer delivers")
  }

  // 2. Normal Try again on a stopped quest that had begun must also wait for an active writer on the identical file.
  {
    const q3 = store.save("quest", {
      id: "q-ov-3",
      n: 3,
      project: proj.id,
      title: "Stopped checkout change",
      goal: "Update checkout.ts",
      files: ["checkout.ts"],
      state: "stopped",
      round: 1,
      at: NOW - 30_000,
      began: NOW - 29_000,
      ended: NOW - 15_000,
      events: [{ at: NOW - 30_000, what: "posted" }, { at: NOW - 29_000, what: "begun", n: 1 }, { at: NOW - 15_000, what: "stopped" }],
    } as Kept) as Kept
    mkTask(q3.id, 1, "waiting", { tries: 1, run: { server: "s1", thread: "th-3", link: "", model: "m/p:low", started: NOW - 29_000, ended: NOW - 15_000 } })

    const q2 = store.get("quest", "q-ov-2") as Kept
    act(q3, "again")
    const reopened = store.get("quest", q3.id) as Kept
    eq(reopened.state, "working", "Try again reopens stopped quest into working")
    need(reopened.resuming === true, "Try again on a stopped begun quest must set resuming")
    const held = decideLine([toLine(reopened), toLine(q2, { liveAgent: true })], { now: NOW, agentsFit: () => 5 })
    need(held.find(d => d.id === q3.id)?.action === "files", "Reopened stopped quest must wait behind active writer")
  }

  // 3. Adding words on a push? quest and pressing Go on a replanned asking quest must also recheck files.
  {
    const qPush = store.save("quest", {
      id: "q-ov-4",
      n: 4,
      project: proj.id,
      title: "Waiting to go live",
      goal: "Update checkout.ts",
      files: ["checkout.ts"],
      state: "push?",
      round: 1,
      at: NOW - 25_000,
      began: NOW - 24_000,
      events: [{ at: NOW - 25_000, what: "posted" }, { at: NOW - 24_000, what: "begun", n: 1 }, { at: NOW - 12_000, what: "done", n: 1 }],
    } as Kept) as Kept
    mkTask(qPush.id, 1, "done", { run: { server: "s1", thread: "th-4", link: "", model: "m/p:low", started: NOW - 24_000, ended: NOW - 12_000 } })

    add(qPush, "Also update the total line")
    const changed = store.get("quest", qPush.id) as Kept
    eq(changed.state, "working", "Adding words on push? moves quest back to working")
    need(changed.resuming === true, "Moving push? back to working must set resuming so it waits for any active writer on checkout.ts")

    const qAsk = store.save("quest", {
      id: "q-ov-5",
      n: 5,
      project: proj.id,
      title: "Replanned asking quest",
      goal: "Update checkout.ts",
      files: ["checkout.ts"],
      state: "asking",
      round: 1,
      at: NOW - 22_000,
      began: NOW - 21_000,
      replanned: "First plan failed",
    } as Kept) as Kept
    mkTask(qAsk.id, 1, "waiting")

    act(qAsk, "go")
    const went = store.get("quest", qAsk.id) as Kept
    eq(went.state, "working", "Go moves asking quest to working")
    need(went.resuming === true, "Go on a replanned asking quest must set resuming to recheck files")
  }

  // 4. Stopped/stuck quests with a still-live agent keep their file reservation until the agent ends.
  {
    const mk = (n: number, over: Partial<LineQuest> = {}): LineQuest => ({
      id: `l-${n}`,
      n,
      project: "p-pure",
      state: "working",
      at: NOW - (100 - n) * 1_000,
      ready: NOW - (100 - n) * 1_000,
      files: ["checkout.ts"],
      tasks: 1,
      begun: false,
      ...over,
    })
    const opts = { now: NOW, agentsFit: () => 9 }
    const stoppedLive = mk(1, { state: "stopped", begun: true, liveAgent: true })
    const stuckLive = mk(2, { state: "stuck", begun: true, liveAgent: true })
    const waiter = mk(3)
    need(reallyWorking(stoppedLive), "stopped quest with still-live agent keeps its reservation")
    need(reallyWorking(stuckLive), "stuck quest with still-live agent keeps its reservation")
    eq(decideLine([stoppedLive, waiter], opts)[0]?.action, "files", "waiter cannot start while stopped builder is still live")
    eq(decideLine([{ ...stoppedLive, liveAgent: false }, waiter], opts)[0]?.action, "admit", "waiter starts once stopped builder ends")
    eq(decideLine([stuckLive, waiter], opts)[0]?.action, "files", "waiter cannot start while stuck builder is still live")

    // 5. Identical multi-file plans (2+ files) never run simultaneously, even after 4+ delivered quests on those files.
    const pair = ["src/checkout.ts", "src/billing.ts"]
    const deliveredPair = [11, 12, 13, 14].map(n => mk(n, { state: "delivered", files: pair, ended: NOW - (20 - n) * 1_000 }))
    const qA = mk(15, { files: pair, at: NOW - 5_000 })
    const qB = mk(16, { files: pair, at: NOW - 4_000 })
    const pairDec = decideLine([...deliveredPair, qA, qB], opts)
    eq(pairDec.map(d => d.action).join(","), "admit,files", "identical 2-file plans must stay serialized even after 4 delivered plans")

    // A queue of 4 identical multi-file plans finishing after the waiters were posted also cannot make those files common for a superset.
    const queuedDelivered = [21, 22, 23, 24].map(n => mk(n, { state: "delivered", files: pair, at: NOW - 10_000, ended: NOW - 1_000 }))
    const qSupA = mk(25, { files: pair, at: NOW - 9_000 })
    const qSupB = mk(26, { files: [...pair, "src/receipt.ts"], at: NOW - 8_000 })
    eq(decideLine([...queuedDelivered, qSupA, qSupB], opts).map(d => d.action).join(","), "admit,files", "queued identical pair deliveries cannot make those paths common")

    // 6. Identical ignored-only plans (e.g. README.md or a test file alone) also serialize.
    const docA = mk(31, { files: ["README.md"] })
    const docB = mk(32, { files: ["README.md"] })
    eq(decideLine([docA, docB], opts).map(d => d.action).join(","), "admit,files", "two quests editing only README.md must not run simultaneously")

    const testA = mk(33, { files: ["src/checkout.test.ts"] })
    const testB = mk(34, { files: ["src/checkout.test.ts"] })
    eq(decideLine([testA, testB], opts).map(d => d.action).join(","), "admit,files", "two quests editing only the same test file must not run simultaneously")

    // 7. Non-regression: genuinely common infrastructure file (paired with distinct feature files) stays parallel when one quest also edits another feature.
    const infraHistory = [41, 42, 43, 44].map(n => mk(n, { state: "delivered", files: ["src/types.ts", `src/feature-${n}.ts`], ended: NOW - 50_000 }))
    const infraActive = mk(45, { begun: true, liveAgent: true, files: ["src/types.ts", "src/cart.ts", "README.md"] })
    const infraWait = mk(46, { files: ["src/types.ts", "README.md"] })
    eq(decideLine([...infraHistory, infraActive, infraWait], opts)[0]?.action, "admit", "common infrastructure path with distinct feature files stays parallel")
  }

  console.log("PASS deploy/tests/first-overlap.ts")
} finally {
  rmSync(tmpHome, { recursive: true, force: true })
}
