/**
 * Checks that a quest's status sentence and glance line stay on joining right after a join task finishes,
 * while quests without a clash or after a fault repair keep "preparing for the Angel".
 */
import { say } from "../../src/status.ts"
import { questGlance } from "../../src/web/game/glance.ts"
import type { Happened, Quest, QuestState, Task } from "../../src/types.ts"
import { leaders, NOW, project } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const M = 60_000
const T0 = NOW - 40 * M
const at = (min: number) => T0 + min * M

function mkTask(quest: string, n: number, title: string, over: Partial<Task> = {}): Task {
  return {
    id: `${quest}-${n}`,
    quest,
    n,
    title,
    brief: title,
    role: "builder",
    after: [],
    state: "done",
    tries: 1,
    ...over,
  }
}

function checkNoJudgeWord(text: string, label: string) {
  need(!/\bjudge\b/i.test(text), `${label}: must say Angel, never judge: ${text}`)
}

// 1. A round with 3 parts and one join task stays on joining through all five stages.
{
  const qid = "q-joining-steady-1"
  const run1 = { server: "north", thread: "th-js-1", link: "", model: "atelier/spark:medium", started: at(2), ended: at(5) }
  const run2 = { server: "south", thread: "th-js-2", link: "", model: "atelier/spark:medium", started: at(6), ended: at(9) }
  const run3 = { server: "north", thread: "th-js-3", link: "", model: "atelier/spark:medium", started: at(10), ended: at(13) }
  const run4 = { server: "south", thread: "th-js-4", link: "", model: "atelier/spark:medium", started: at(16) }

  const p1 = mkTask(qid, 1, "Tighten card spacing", { result: "Card spacing is tighter.", run: run1 })
  const p2 = mkTask(qid, 2, "Align shelf headers", { result: "Shelf headers line up cleanly.", run: run2 })
  const p3 = mkTask(qid, 3, "Keep tap targets tall", { result: "All buttons stay at least 44 px tall.", run: run3 })

  const events: Happened[] = [
    { at: at(0), what: "posted" },
    { at: at(1), what: "planned" },
    { at: at(2), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: at(5), what: "done", n: 1, server: "north" },
    { at: at(6), what: "begun", n: 2, server: "south", model: "atelier/spark:medium" },
    { at: at(9), what: "done", n: 2, server: "south" },
    { at: at(10), what: "begun", n: 3, server: "north", model: "atelier/spark:medium" },
    { at: at(13), what: "done", n: 3, server: "north" },
  ]

  const stages: {
    label: string
    add: Happened[]
    state: QuestState
    tasks: Task[]
    expectBadgeJoining: boolean
  }[] = [
    {
      label: "stage 1: judging with step join",
      add: [{ at: at(14), what: "step", step: "join" }],
      state: "judging",
      tasks: [p1, p2, p3],
      expectBadgeJoining: false,
    },
    {
      label: "stage 2: back with cause merge and join task waiting",
      add: [{ at: at(15), what: "back", n: 1, cause: "merge", from: "quest", why: "The branch no longer merges with main." }],
      state: "working",
      tasks: [p1, p2, p3, mkTask(qid, 4, "Bring it together with what others changed", { role: "repair", state: "waiting", tries: 0 })],
      expectBadgeJoining: false,
    },
    {
      label: "stage 3: join task running",
      add: [{ at: at(16), what: "begun", n: 4, server: "south", model: "atelier/spark:medium" }],
      state: "working",
      tasks: [p1, p2, p3, mkTask(qid, 4, "Bring it together with what others changed", { role: "repair", state: "running", run: run4 })],
      expectBadgeJoining: true,
    },
    {
      label: "stage 4: join task done while quest is still working",
      add: [{ at: at(18), what: "done", n: 4, server: "south" }],
      state: "working",
      tasks: [p1, p2, p3, mkTask(qid, 4, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...run4, ended: at(18) } })],
      expectBadgeJoining: false,
    },
    {
      label: "stage 5: judging with step join",
      add: [{ at: at(19), what: "step", step: "join" }],
      state: "judging",
      tasks: [p1, p2, p3, mkTask(qid, 4, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...run4, ended: at(18) } })],
      expectBadgeJoining: false,
    },
  ]

  const sentences: string[] = []
  for (const st of stages) {
    events.push(...st.add)
    const now = events.at(-1)!.at
    const q: Quest = {
      id: qid,
      n: 301,
      project: project.id,
      title: "Keep quest status steady while joining",
      goal: "Keep quest status steady while joining.",
      state: st.state,
      hero: "lead-sable",
      round: 1,
      at: at(0),
      events: [...events],
    }

    const s = say(q, st.tasks, { ask: true, live: true, now })
    const g = questGlance(q, { tasks: st.tasks, project, leaders, now })

    checkNoJudgeWord(`${s.now} ${s.next} ${s.you}`, `${st.label} say`)
    checkNoJudgeWord([g.gets, g.state, ...g.now.map(d => `${d.who} ${d.does}`), ...g.left.map(l => l.text), ...g.done.map(d => d.text), g.why ?? ""].join(" "), `${st.label} glance`)

    need(/join/i.test(s.now), `${st.label}: say.now must mention join, got ${JSON.stringify(s.now)}`)
    need(!/preparing for the Angel/i.test(s.now), `${st.label}: say.now must never say preparing for the Angel, got ${JSON.stringify(s.now)}`)
    eq(g.state === "Joining", st.expectBadgeJoining, `${st.label}: badge Joining (${g.state})`)

    const glanceLive = [g.state, ...g.now.map(d => d.does)].join(" ")
    need(/join/i.test(glanceLive), `${st.label}: glance state and lines must mention join, got ${JSON.stringify(glanceLive)}`)
    sentences.push(s.now)
  }

  eq(sentences[3]!, sentences[4]!, "stage 4 sentence must match stage 5 sentence exactly")
  eq(sentences[3]!, "Joining finished work with other changes before the Angel runs.", "stage 4 exact sentence")

  // Verify stage 4 glance entry details both with a leader and with Ichor as fallback.
  const stage4Events = events.slice(0, -1)
  const stage4Tasks = stages[3]!.tasks
  const stage4Now = at(18)
  const qStage4Leader: Quest = {
    id: qid,
    n: 301,
    project: project.id,
    title: "Keep quest status steady while joining",
    goal: "Keep quest status steady while joining.",
    state: "working",
    hero: "lead-sable",
    round: 1,
    at: at(0),
    events: stage4Events,
  }
  const gStage4Leader = questGlance(qStage4Leader, { tasks: stage4Tasks, project, leaders, now: stage4Now })
  eq(gStage4Leader.now.length, 1, "stage 4 with leader has one doing line")
  eq(gStage4Leader.now[0]!.key, `join-${qid}`, "stage 4 with leader key")
  eq(gStage4Leader.now[0]!.who, "Sable", "stage 4 with leader who")
  eq(gStage4Leader.now[0]!.does, "Sable joins it with what went live meanwhile", "stage 4 with leader line")
  eq(gStage4Leader.now[0]!.since, stage4Now, "stage 4 with leader since")

  const qStage4Ichor: Quest = { ...qStage4Leader, id: `${qid}-ichor`, hero: undefined }
  const stage4IchorTasks = stage4Tasks.map(t => ({ ...t, quest: qStage4Ichor.id }))
  const gStage4Ichor = questGlance(qStage4Ichor, { tasks: stage4IchorTasks, project, leaders, now: stage4Now })
  eq(gStage4Ichor.now.length, 1, "stage 4 without leader has one doing line")
  eq(gStage4Ichor.now[0]!.key, `join-${qStage4Ichor.id}`, "stage 4 without leader key")
  eq(gStage4Ichor.now[0]!.who, "Ichor", "stage 4 without leader who")
  eq(gStage4Ichor.now[0]!.does, "Ichor joins it with what went live meanwhile", "stage 4 without leader line")
  eq(gStage4Ichor.now[0]!.since, stage4Now, "stage 4 without leader since")
}

// 2. The same moment without any clash keeps "preparing for the Angel".
{
  const qid = "q-joining-steady-2"
  const tasks3 = [
    mkTask(qid, 1, "Tighten card spacing", { result: "Card spacing is tighter.", run: { server: "north", thread: "th-nc-1", link: "", model: "atelier/spark:medium", started: at(2), ended: at(5) } }),
    mkTask(qid, 2, "Align shelf headers", { result: "Shelf headers line up cleanly.", run: { server: "south", thread: "th-nc-2", link: "", model: "atelier/spark:medium", started: at(6), ended: at(9) } }),
    mkTask(qid, 3, "Keep tap targets tall", { result: "All buttons stay at least 44 px tall.", run: { server: "north", thread: "th-nc-3", link: "", model: "atelier/spark:medium", started: at(10), ended: at(13) } }),
  ]
  const qNoClash: Quest = {
    id: qid,
    n: 302,
    project: project.id,
    title: "Finish three parts without a clash",
    goal: "Finish three parts cleanly.",
    state: "working",
    hero: "lead-sable",
    round: 1,
    at: at(0),
    events: [
      { at: at(0), what: "posted" },
      { at: at(1), what: "planned" },
      { at: at(2), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
      { at: at(5), what: "done", n: 1, server: "north" },
      { at: at(6), what: "begun", n: 2, server: "south", model: "atelier/spark:medium" },
      { at: at(9), what: "done", n: 2, server: "south" },
      { at: at(10), what: "begun", n: 3, server: "north", model: "atelier/spark:medium" },
      { at: at(13), what: "done", n: 3, server: "north" },
    ],
  }

  const s = say(qNoClash, tasks3, { ask: true, live: true, now: at(13) })
  const g = questGlance(qNoClash, { tasks: tasks3, project, leaders, now: at(13) })

  checkNoJudgeWord(`${s.now} ${s.next} ${s.you}`, "no-clash say")
  checkNoJudgeWord([g.state, ...g.now.map(d => `${d.who} ${d.does}`)].join(" "), "no-clash glance")

  eq(s.now, "All 3 tasks are done, preparing for the Angel.", "no-clash say.now")
  eq(g.now.length, 1, "no-clash glance has one doing line")
  eq(g.now[0]!.does, "Preparing the finished work for the Angel", "no-clash glance line")
}

// 3. A clash earlier, then a 'back' with cause fault and its repair done returns to "preparing for the Angel".
{
  const qid = "q-joining-steady-3"
  const tasks5 = [
    mkTask(qid, 1, "Tighten card spacing", { result: "Card spacing is tighter.", run: { server: "north", thread: "th-fc-1", link: "", model: "atelier/spark:medium", started: at(2), ended: at(5) } }),
    mkTask(qid, 2, "Align shelf headers", { result: "Shelf headers line up cleanly.", run: { server: "south", thread: "th-fc-2", link: "", model: "atelier/spark:medium", started: at(6), ended: at(9) } }),
    mkTask(qid, 3, "Keep tap targets tall", { result: "All buttons stay at least 44 px tall.", run: { server: "north", thread: "th-fc-3", link: "", model: "atelier/spark:medium", started: at(10), ended: at(13) } }),
    mkTask(qid, 4, "Bring it together with what others changed", { role: "repair", run: { server: "south", thread: "th-fc-4", link: "", model: "atelier/spark:medium", started: at(16), ended: at(18) } }),
    mkTask(qid, 5, "Repair what the Angel found", { role: "repair", result: "Button label fits cleanly on narrow phones.", run: { server: "north", thread: "th-fc-5", link: "", model: "atelier/spark:medium", started: at(23), ended: at(25) } }),
  ]
  const qFaultAfterClash: Quest = {
    id: qid,
    n: 303,
    project: project.id,
    title: "Repair after an earlier clash",
    goal: "Repair what the Angel found after an earlier clash.",
    state: "working",
    hero: "lead-sable",
    round: 2,
    at: at(0),
    events: [
      { at: at(0), what: "posted" },
      { at: at(1), what: "planned" },
      { at: at(2), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
      { at: at(5), what: "done", n: 1, server: "north" },
      { at: at(6), what: "begun", n: 2, server: "south", model: "atelier/spark:medium" },
      { at: at(9), what: "done", n: 2, server: "south" },
      { at: at(10), what: "begun", n: 3, server: "north", model: "atelier/spark:medium" },
      { at: at(13), what: "done", n: 3, server: "north" },
      { at: at(14), what: "step", step: "join" },
      { at: at(15), what: "back", n: 1, cause: "merge", from: "quest", why: "The branch no longer merges with main." },
      { at: at(16), what: "begun", n: 4, server: "south", model: "atelier/spark:medium" },
      { at: at(18), what: "done", n: 4, server: "south" },
      { at: at(19), what: "step", step: "join" },
      { at: at(20), what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
      { at: at(22), what: "back", n: 1, server: "south", model: "atelier/quill:high", cause: "fault", why: "Button label clipped on narrow screens." },
      { at: at(23), what: "begun", n: 5, server: "north", model: "atelier/spark:medium" },
      { at: at(25), what: "done", n: 5, server: "north" },
    ],
  }

  const s = say(qFaultAfterClash, tasks5, { ask: true, live: true, now: at(25) })
  const g = questGlance(qFaultAfterClash, { tasks: tasks5, project, leaders, now: at(25) })

  checkNoJudgeWord(`${s.now} ${s.next} ${s.you}`, "fault-after-clash say")
  checkNoJudgeWord([g.state, ...g.now.map(d => `${d.who} ${d.does}`)].join(" "), "fault-after-clash glance")

  eq(s.now, "All 5 tasks are done, preparing for the Angel.", "fault-after-clash say.now")
  eq(g.now.length, 1, "fault-after-clash glance has one doing line")
  eq(g.now[0]!.does, "Preparing the finished work for the Angel", "fault-after-clash glance line")
}

console.log("All joining-steady checks passed (clash round stays on joining, no-clash and fault-after-clash prepare for the Angel).")
