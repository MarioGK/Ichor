/** Giving back a God repair try when the hour ended the quest before any agent began. */
import { giveBack } from "../../src/tries.ts"
import type { Happened, Quest, QuestHelp, Run, Task } from "../../src/types.ts"

const eq = (a: unknown, b: unknown, what: string) => {
  if (JSON.stringify(a) !== JSON.stringify(b)) {
    throw new Error(`${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)
  }
}

const runAt = (started: number, id = "thr-1"): Run => ({
  server: "beta",
  thread: id,
  link: `t3://${id}`,
  model: "claudeAgent/claude-opus-5-6:high",
  started,
})

const qOf = (
  help: QuestHelp | undefined,
  more: Partial<Pick<Quest, "leader" | "judge" | "events">> = {},
): Pick<Quest, "help" | "leader" | "judge" | "events"> => ({
  help,
  ...more,
});

// 1. Quest 14 numbers: stuck at 02:32:10.925, repair taken at 02:33:26.268, stuck by clock at 02:33:27.801, no agent since.
{
  const tOldStuck = Date.parse("2026-12-25T02:32:10.925Z")
  const tRepair = Date.parse("2026-12-25T02:33:26.268Z")
  const tClockStuck = Date.parse("2026-12-25T02:33:27.801Z")
  const help: QuestHelp = {
    state: "looking",
    n: 2,
    reasons: [{ key: "plans:fault|src/quests.ts", tries: 1 }],
    total: 1,
    tried: [{ n: 2, do: "repair", text: "join main and keep both sides", at: tRepair }],
  }
  const before = JSON.stringify(help)
  const q = qOf(help, {
    leader: runAt(tOldStuck - 60_000, "old-leader"),
    judge: runAt(tOldStuck - 30_000, "old-judge"),
    events: [
      { at: tOldStuck - 50_000, what: "begun", n: 23 },
      { at: tOldStuck, what: "stuck", cause: "plans", why: "Not done in time for the second time." },
      { at: tRepair, what: "resumed" },
      { at: tRepair + 200, what: "step", step: "branch" },
      { at: tClockStuck, what: "stuck", cause: "plans", why: "Not done in time: 121 minutes." },
    ],
  })
  const tasks: Pick<Task, "run" | "check">[] = [{ run: runAt(tOldStuck - 40_000, "old-task") }]
  const out = giveBack(q, tasks)

  eq(out?.total, 0, "quest 14: total becomes 0")
  eq(out?.reasons, [], "quest 14: single reason removed at 0")
  eq(out?.mustAsk, undefined, "quest 14: mustAsk is undefined")
  eq(out?.tried, [{ n: 2, do: "repair", text: "join main and keep both sides", at: tRepair, lost: true }], "quest 14: last entry marked lost")
  eq(JSON.stringify(help), before, "quest 14: input help is not mutated")
  eq(out !== help && out?.reasons !== help.reasons && out?.tried !== help.tried && out?.tried?.[0] !== help.tried?.[0], true, "quest 14: returns fresh copies")

  // Calling again when the last entry is already lost returns help itself unchanged.
  const again = giveBack(qOf(out, { events: q.events }), tasks)
  eq(again === out, true, "already lost entry returns same help unchanged")
}

// 2. A begun task, a new Leader, a new Angel, or an agent event since last.at keeps the count.
{
  const tRepair = Date.parse("2026-12-25T02:33:26.268Z")
  const mkHelp = (): QuestHelp => ({
    state: "looking",
    n: 2,
    reasons: [{ key: "plans:fault|a.ts", tries: 1 }],
    total: 1,
    tried: [{ n: 2, do: "repair", key: "plans:fault|a.ts", at: tRepair }],
  })

  const hTaskRun = mkHelp()
  eq(giveBack(qOf(hTaskRun), [{ run: runAt(tRepair, "t-eq") }]) === hTaskRun, true, "task run started at last.at keeps count")

  const hTaskCheck = mkHelp()
  eq(giveBack(qOf(hTaskCheck), [{ check: runAt(tRepair + 500, "c-1") }]) === hTaskCheck, true, "task check started after last.at keeps count")

  const hLeader = mkHelp()
  eq(giveBack(qOf(hLeader, { leader: runAt(tRepair + 100, "l-1") }), []) === hLeader, true, "new Leader keeps count")

  const hJudge = mkHelp()
  eq(giveBack(qOf(hJudge, { judge: runAt(tRepair + 100, "j-1") }), []) === hJudge, true, "new Angel keeps count")

  const agentEvents: Happened["what"][] = ["leader", "planned", "begun", "judge", "done", "again", "lost", "back", "passed"]
  for (const what of agentEvents) {
    const hEv = mkHelp()
    const out = giveBack(qOf(hEv, { events: [{ at: tRepair + 1, what }] }), [])
    eq(out === hEv, true, `event "${what}" since last.at keeps count`)
  }
}

// 3. Twice in a row gives back only once.
{
  const t1 = 1_700_000_000_000
  const t2 = t1 + 10_000
  const firstHelp: QuestHelp = {
    state: "looking",
    n: 1,
    reasons: [{ key: "plans:fault|a.ts", tries: 1 }],
    total: 1,
    tried: [{ n: 1, do: "repair", key: "plans:fault|a.ts", at: t1 }],
  }
  const afterFirst = giveBack(qOf(firstHelp), [])!
  eq(afterFirst.total, 0, "first lost try is given back")
  eq(afterFirst.tried?.[0]?.lost, true, "first entry is marked lost")

  const secondHelp: QuestHelp = {
    ...afterFirst,
    n: 2,
    reasons: [{ key: "plans:fault|a.ts", tries: 1 }],
    total: 1,
    tried: [...afterFirst.tried!, { n: 2, do: "repair", key: "plans:fault|a.ts", at: t2 }],
  }
  const afterSecond = giveBack(qOf(secondHelp), [])
  eq(afterSecond === secondHelp, true, "second lost try in a row is not given back")
  eq(afterSecond?.total, 1, "second lost try keeps total 1")
  eq(afterSecond?.tried?.[1]?.lost, undefined, "second entry is not marked lost")

  // A later non-consecutive lost try after an active try can be given back again.
  const thirdHelp: QuestHelp = {
    ...secondHelp,
    n: 3,
    reasons: [{ key: "plans:fault|a.ts", tries: 2 }],
    total: 2,
    mustAsk: true,
    tried: [...secondHelp.tried!, { n: 3, do: "repair", key: "plans:fault|a.ts", at: t2 + 10_000 }],
  }
  const afterThird = giveBack(qOf(thirdHelp), [])
  eq(afterThird?.total, 1, "non-consecutive lost try is given back")
  eq(afterThird?.mustAsk, undefined, "mustAsk cleared when try is given back")
  eq(afterThird?.tried?.[2]?.lost, true, "third entry marked lost")
}

// 4. Two reasons with a key take the right one (and leave the other alone).
{
  const tRepair = 1_700_000_100_000
  const helpKeep: QuestHelp = {
    state: "looking",
    n: 4,
    reasons: [
      { key: "plans:fault|a.ts", tries: 2 },
      { key: "rounds:1", tries: 1 },
    ],
    total: 3,
    mustAsk: true,
    tried: [{ n: 4, do: "repair", key: "plans:fault|a.ts", at: tRepair }],
  }
  const beforeKeep = JSON.stringify(helpKeep)
  const outKeep = giveBack(qOf(helpKeep), [])
  eq(outKeep?.reasons, [{ key: "plans:fault|a.ts", tries: 1 }, { key: "rounds:1", tries: 1 }], "decrements matching reason from 2 to 1")
  eq(outKeep?.total, 2, "decrements total from 3 to 2")
  eq(outKeep?.mustAsk, undefined, "clears mustAsk")
  eq(outKeep?.tried?.[0]?.lost, true, "marks last entry lost")
  eq(JSON.stringify(helpKeep), beforeKeep, "input with two reasons is not mutated")

  const helpDrop: QuestHelp = {
    state: "looking",
    n: 5,
    reasons: [
      { key: "plans:fault|a.ts", tries: 2 },
      { key: "rounds:1", tries: 1 },
    ],
    total: 3,
    mustAsk: true,
    tried: [{ n: 5, do: "repair", key: "rounds:1", at: tRepair }],
  }
  const outDrop = giveBack(qOf(helpDrop), [])
  eq(outDrop?.reasons, [{ key: "plans:fault|a.ts", tries: 2 }], "removes matching reason when count hits 0")
  eq(outDrop?.total, 2, "decrements total when removing reason")
  eq(outDrop?.mustAsk, undefined, "clears mustAsk when removing reason")

  const helpMissingKey: QuestHelp = {
    state: "looking",
    n: 6,
    reasons: [{ key: "plans:fault|a.ts", tries: 1 }],
    total: 1,
    tried: [{ n: 6, do: "repair", key: "rounds:9", at: tRepair }],
  }
  eq(giveBack(qOf(helpMissingKey), []) === helpMissingKey, true, "unknown last.key changes nothing")
}

// 5. Two reasons without a key change nothing.
{
  const help: QuestHelp = {
    state: "looking",
    n: 3,
    reasons: [
      { key: "plans:fault|a.ts", tries: 1 },
      { key: "rounds:1", tries: 1 },
    ],
    total: 2,
    tried: [{ n: 3, do: "repair", at: 1_700_000_200_000 }],
  }
  const before = JSON.stringify(help)
  const out = giveBack(qOf(help), [])
  eq(out === help, true, "two reasons without key returns same help unchanged")
  eq(JSON.stringify(help), before, "two reasons without key does not mutate input")
}

// 6. No help gives undefined; no tried gives help unchanged; total never goes under 0.
{
  eq(giveBack(qOf(undefined), []), undefined, "no help gives undefined")

  const noTried: QuestHelp = { state: "looking", n: 1, reasons: [{ key: "plans:a", tries: 1 }], total: 1 }
  eq(giveBack(qOf(noTried), []) === noTried, true, "missing tried returns help unchanged")

  const emptyTried: QuestHelp = { state: "looking", n: 1, reasons: [{ key: "plans:a", tries: 1 }], total: 1, tried: [] }
  eq(giveBack(qOf(emptyTried), []) === emptyTried, true, "empty tried returns help unchanged")

  const zeroTotal: QuestHelp = {
    state: "looking",
    n: 1,
    reasons: [{ key: "plans:a", tries: 1 }],
    total: 0,
    tried: [{ n: 1, do: "repair", key: "plans:a", at: 1_700_000_300_000 }],
  }
  const outZero = giveBack(qOf(zeroTotal), [])
  eq(outZero?.total, 0, "total never goes under 0")
  eq(outZero?.reasons, [], "reason still removed when total already 0")
  eq(outZero?.tried?.[0]?.lost, true, "entry marked lost when total already 0")
}

console.log("All tries tests passed.")
