/**
 * Deterministic made-up worlds of arbitrary city and quest counts for Blood Atlas tests and screenshots.
 * Exports data only; no randomness and no wall-clock access.
 */
import type { Happened, Leader, Project, Quest, Task } from "../src/types.ts"
import { NOW, project as baseProject } from "./made-up.ts"

const M = 60_000
const ago = (minutes: number) => NOW - minutes * M

/** First 7 real fields plus 20 more, including a 30-character 3-word field at index 19. */
const FIELDS: readonly string[] = [
  "Interface",
  "Quest page",
  "Reach",
  "Engine",
  "Quest engine",
  "Conversations",
  "Upkeep",
  "Storage",
  "Search",
  "Alerts",
  "Voice",
  "History",
  "Servers",
  "Models",
  "Access",
  "Files",
  "Mobile",
  "Testing",
  "Live checks",
  "Authentication and permissions",
  "Billing",
  "Backups",
  "Routing",
  "Speed",
  "Layout",
  "Offline",
  "Security",
]

const LEADER_NAMES: readonly string[] = [
  "Sable", "Kestrel", "Bramble", "Vesper", "Ada", "Bram", "Cass", "Dario",
  "Elin", "Faro", "Greta", "Hale", "Ines", "Juno", "Kael", "Liv",
  "Mira", "Nils", "Orla", "Pax", "Quin", "Rhea", "Sten", "Tova",
  "Ulf", "Vera", "Wren", "Yara", "Zeno", "Ansel",
]

const SHORT_TITLES: readonly string[] = [
  "Keep scroll position",
  "Calm reading mode",
  "Quick print view",
  "Highlight overdue items",
  "Saved reading filters",
  "Keyboard shortcuts sheet",
  "Remember collapsed groups",
  "Weekly summary export",
  "Gentle timer chime",
  "Dark contrast check",
  "Focus ring visibility",
  "Pin top notes",
  "Compact phone rows",
  "Instant note search",
  "Undo archive banner",
  "Soft header spacing",
]

const LONG_TITLES: readonly string[] = [
  "Reorganize the personal archive, reading shelf, weekly digest and tag drawer so nothing crowds on narrow phones",
  "Verify wrapping for very long quest titles, notes and labels across small phone screens without horizontal scroll",
  "Keep bookmarks, pinned notes and reading progress synced smoothly across every open tab and offline visit",
  "Refine weekly progress charts, streak counters and printable summaries with clear keyboard navigation everywhere",
  "Prepare clear empty states, slow-connection banners and recovery hints for every view on phone and desktop",
]

function titleFor(index: number): string {
  if (index % 4 === 3) {
    const base = LONG_TITLES[Math.floor(index / 4) % LONG_TITLES.length]!
    return index >= LONG_TITLES.length * 4 ? `${base} (${index + 1})` : base
  }
  const base = SHORT_TITLES[index % SHORT_TITLES.length]!
  return index >= SHORT_TITLES.length ? `${base} ${index + 1}` : base
}

function mkDelivered(
  projectId: string,
  n: number,
  title: string,
  hero: string | undefined,
  k: number,
): { quest: Quest; task: Task } {
  const id = `mw-q-${n}`
  // Mix recent (< 24h) and older (> 24h) deliveries while keeping full event histories for ETA modeling.
  const startAgo = k < 3 ? 180 + k * 90 : 1_600 + k * 140
  const prep = 1
  const plan = 5 + (k % 5) * 2
  const build = 14 + (k % 6) * 5
  const check = 3 + (k % 3)
  const judge = 5 + (k % 4) * 2
  const live = 2 + (k % 3)

  const t0 = ago(startAgo)
  const t1 = t0 + prep * M
  const t2 = t1 + plan * M
  const t3 = t2 + build * M
  const t4 = t3 + check * M
  const t5 = t4 + judge * M
  const t6 = t5 + live * M

  const events: Happened[] = [
    { at: t0, what: "posted" },
    { at: t0, what: "step", step: "branch" },
    { at: t1, what: "leader", ...(hero ? { who: hero } : {}), server: "north", model: "atelier/quill:high" },
    { at: t2, what: "planned" },
    { at: t2, what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: t3, what: "check", n: 1, server: "south", model: "atelier/reed:low" },
    { at: t4, what: "done", n: 1, server: "north" },
    { at: t4, what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
    { at: t5, what: "passed", n: 1, server: "south", model: "atelier/quill:high" },
    { at: t5, what: "pushing" },
    { at: t6, what: "delivered" },
  ]

  const quest: Quest = {
    id,
    n,
    project: projectId,
    title,
    goal: `Deliver ${title.toLowerCase()} cleanly across phone and desktop.`,
    state: "delivered",
    ...(hero ? { hero } : {}),
    round: 1,
    built: `Completed ${title.toLowerCase()} and verified on phone and desktop.`,
    commit: `a1b2c3d4e5f6000000000000000000000000${String(n).padStart(4, "0")}`,
    at: t0,
    pushed: t5,
    ended: t6,
    events,
  }

  const task: Task = {
    id: `${id}-1`,
    quest: id,
    n: 1,
    title: `Build ${title.toLowerCase()}`,
    brief: `Implement ${title.toLowerCase()} and prove it passes.`,
    role: "builder",
    after: [],
    state: "done",
    tries: 1,
    result: `Finished ${title.toLowerCase()}.`,
    run: { server: "north", thread: `th-${id}-1`, link: "", model: "atelier/spark:medium", started: t2, ended: t3 },
    check: { server: "south", thread: `th-${id}-1c`, link: "", model: "atelier/reed:low", started: t3, ended: t4 },
  }

  return { quest, task }
}

/** Builds a deterministic made-up Lantern world with the requested number of cities and quests. */
export function madeUpWorld(o: { cities: number; quests: number }): {
  project: Project
  leaders: Leader[]
  quests: Quest[]
  tasks: Task[]
} {
  const cityCount = Math.max(0, Math.floor(o.cities))
  const questCount = Math.max(0, Math.floor(o.quests))
  const project: Project = { ...baseProject }

  const leaders: Leader[] = []
  const cityLeaderIds: string[][] = []

  for (let i = 0; i < cityCount; i++) {
    const id = `mw-lead-${i + 1}`
    const field = FIELDS[i] ?? `Field ${i + 1}`
    const name = LEADER_NAMES[i] ?? `Leader ${i + 1}`
    leaders.push({
      id,
      project: project.id,
      name,
      field,
      avatar: (i % 12) + 1,
      xp: 80 + ((cityCount - i) % 8) * 60,
      level: 1 + (i % 4),
      delivered: i % 6,
      memory: [],
      skills: [],
      at: ago(30_000 - i * 600),
    })
    cityLeaderIds.push([id])
  }

  // At least one field shares two Leaders when cities >= 3.
  if (cityCount >= 3) {
    const extra1: Leader = {
      id: "mw-lead-extra-1",
      project: project.id,
      name: "Corin",
      field: FIELDS[0]!,
      avatar: 11,
      xp: 180,
      level: 2,
      delivered: 3,
      memory: [],
      skills: [],
      at: ago(5_000),
    }
    leaders.push(extra1)
    cityLeaderIds[0]!.push(extra1.id)
  }

  if (cityCount >= 7) {
    const extra2: Leader = {
      id: "mw-lead-extra-2",
      project: project.id,
      name: "Brisa",
      field: FIELDS[3]!,
      avatar: 12,
      xp: 140,
      level: 2,
      delivered: 2,
      memory: [],
      skills: [],
      at: ago(4_000),
    }
    leaders.push(extra2)
    cityLeaderIds[3]!.push(extra2.id)
  }

  // Hero selector: when cities === 0 every quest has no hero; otherwise spread across cities with a few at citadel.
  const heroForQuest = (idx: number): string | undefined => {
    if (cityCount === 0) return undefined
    if (questCount >= 6 && idx % 12 === 11) return undefined
    const cIdx = idx % cityCount
    const pool = cityLeaderIds[cIdx]!
    const pick = Math.floor(idx / cityCount) % pool.length
    return pool[pick]
  }

  const quests: Quest[] = []
  const tasks: Task[] = []

  // At least 5 delivered quests when quests >= 32 so ETA models produce real times; 0 delivered when quests < 8.
  const deliveredCount = questCount >= 32
    ? Math.max(6, Math.floor(questCount / 5))
    : questCount >= 10
      ? 2
      : 0

  const activeCount = Math.max(0, questCount - deliveredCount)

  // First create delivered quests (numbers 1..deliveredCount).
  for (let k = 0; k < deliveredCount; k++) {
    const n = k + 1
    const hero = heroForQuest(k)
    const { quest, task } = mkDelivered(project.id, n, titleFor(k), hero, k)
    quests.push(quest)
    tasks.push(task)
  }

  // Create active quests with mixed states: working, judging, waiting behind another, asking, stuck, planning.
  const activeKinds = ["working", "judging", "behind", "asking", "stuck", "planning"] as const
  let anchorWorkingN: number | undefined

  for (let j = 0; j < activeCount; j++) {
    const idx = deliveredCount + j
    const n = idx + 1
    const id = `mw-q-${n}`
    const title = titleFor(idx)
    const hero = heroForQuest(idx)
    const kind = activeKinds[j % activeKinds.length]!
    const age = 12 + (j % 40)

    if (kind === "working") {
      if (anchorWorkingN === undefined) anchorWorkingN = n
      const startAt = ago(age + 15)
      const begunAt = ago(Math.max(2, (j % 9) + 2))
      quests.push({
        id,
        n,
        project: project.id,
        title,
        goal: `Build ${title.toLowerCase()} with clear phone support.`,
        state: "working",
        ...(hero ? { hero } : {}),
        round: 1,
        at: startAt,
        events: [
          { at: startAt, what: "posted" },
          { at: startAt + M, what: "leader", ...(hero ? { who: hero } : {}), server: "north", model: "atelier/quill:high" },
          { at: startAt + 5 * M, what: "planned" },
          { at: startAt + 6 * M, what: "go" },
          { at: begunAt, what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
        ],
      })
      tasks.push({
        id: `${id}-1`,
        quest: id,
        n: 1,
        title: `Build ${title.toLowerCase()}`,
        brief: `Implement ${title.toLowerCase()} cleanly.`,
        role: "builder",
        after: [],
        state: "running",
        tries: 1,
        run: { server: "north", thread: `th-${id}-1`, link: "", model: "atelier/spark:medium", started: begunAt },
      })
    } else if (kind === "judging") {
      const startAt = ago(age + 25)
      const judgeAt = ago(Math.max(1, (j % 5) + 1))
      quests.push({
        id,
        n,
        project: project.id,
        title,
        goal: `Verify ${title.toLowerCase()} with the Angel.`,
        state: "judging",
        ...(hero ? { hero } : {}),
        round: 1,
        at: startAt,
        judge: { server: "south", thread: `th-${id}-j`, link: "", model: "atelier/quill:high", started: judgeAt },
        events: [
          { at: startAt, what: "posted" },
          { at: startAt + M, what: "leader", ...(hero ? { who: hero } : {}), server: "north", model: "atelier/quill:high" },
          { at: startAt + 5 * M, what: "planned" },
          { at: startAt + 6 * M, what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
          { at: judgeAt - M, what: "done", n: 1, server: "north" },
          { at: judgeAt, what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
        ],
      })
      tasks.push({
        id: `${id}-1`,
        quest: id,
        n: 1,
        title: `Finish ${title.toLowerCase()}`,
        brief: `Complete ${title.toLowerCase()} for Angel check.`,
        role: "builder",
        after: [],
        state: "done",
        tries: 1,
        result: `Ready for the Angel.`,
        run: { server: "north", thread: `th-${id}-1`, link: "", model: "atelier/spark:medium", started: startAt + 6 * M, ended: judgeAt - M },
      })
    } else if (kind === "behind") {
      const dep = anchorWorkingN ?? Math.max(1, n - 1)
      const startAt = ago(age + 10)
      quests.push({
        id,
        n,
        project: project.id,
        title,
        goal: `Deliver ${title.toLowerCase()} once quest ${dep} lands.`,
        state: "working",
        ...(hero ? { hero } : {}),
        behind: [dep],
        why: `After quest ${dep}: both change shared files.`,
        round: 1,
        at: startAt,
        events: [
          { at: startAt, what: "posted" },
          { at: startAt + 3 * M, what: "planned" },
          { at: startAt + 4 * M, what: "waits", cause: "quest", why: `After quest ${dep}: both change shared files.` },
        ],
      })
      tasks.push({
        id: `${id}-1`,
        quest: id,
        n: 1,
        title: `Prepare ${title.toLowerCase()}`,
        brief: `Wait for quest ${dep} and then build.`,
        role: "builder",
        after: [],
        state: "waiting",
        tries: 1,
      })
    } else if (kind === "asking") {
      const startAt = ago(age + 12)
      quests.push({
        id,
        n,
        project: project.id,
        title,
        goal: `Deliver ${title.toLowerCase()} after plan approval.`,
        state: "asking",
        ...(hero ? { hero } : {}),
        round: 1,
        at: startAt,
        plan: {
          summary: `Build ${title.toLowerCase()} in one small pass.`,
          tests: ["Checks pass on phone and desktop."],
          risks: ["Keep layouts clear on narrow screens."],
          assumed: ["Existing dark palette stays unchanged."],
        },
        events: [
          { at: startAt, what: "posted" },
          { at: startAt + M, what: "leader", ...(hero ? { who: hero } : {}), server: "south", model: "atelier/quill:high" },
          { at: startAt + 5 * M, what: "planned" },
        ],
      })
      tasks.push({
        id: `${id}-1`,
        quest: id,
        n: 1,
        title: `Plan part for ${title.toLowerCase()}`,
        brief: `Implement the approved plan.`,
        role: "builder",
        after: [],
        state: "waiting",
        tries: 1,
      })
    } else if (kind === "stuck") {
      const startAt = ago(age + 30)
      const why = "It did not pass in 3 rounds. Still wrong: focus ring clipped on narrow phone."
      quests.push({
        id,
        n,
        project: project.id,
        title,
        goal: `Resolve ${title.toLowerCase()} cleanly.`,
        state: "stuck",
        ...(hero ? { hero } : {}),
        round: 3,
        why,
        at: startAt,
        events: [
          { at: startAt, what: "posted" },
          { at: ago(Math.max(2, j % 10)), what: "stuck", cause: "rounds", why },
        ],
      })
    } else {
      const startAt = ago(Math.max(3, (j % 8) + 3))
      quests.push({
        id,
        n,
        project: project.id,
        title,
        goal: `Plan ${title.toLowerCase()} with clear proofs.`,
        state: "planning",
        ...(hero ? { hero } : {}),
        round: 1,
        at: startAt,
        leader: { server: "north", thread: `th-${id}-l`, link: "", model: "atelier/quill:high", started: startAt + M },
        events: [
          { at: startAt, what: "posted" },
          { at: startAt + M, what: "leader", ...(hero ? { who: hero } : {}), server: "north", model: "atelier/quill:high" },
        ],
      })
    }
  }

  return { project, leaders, quests, tasks }
}

/** Map layout fixtures need exactly this many visible cities. A field without work
 * no longer appears, and a quest without a Leader can found an extra city. */
export function madeUpMapWorld({ cities, quests }: { cities: number; quests: number }) {
  const data = madeUpWorld({ cities, quests: cities ? quests : 0 })
  if (!cities) {
    // A map without active cities still has its full history, all over a day old.
    for (let i = 0; i < quests; i++) {
      const delivery = mkDelivered(data.project.id, i + 1, titleFor(i), undefined, i + 3)
      data.quests.push(delivery.quest)
      data.tasks.push(delivery.task)
    }
    return data
  }
  for (const [i, q] of data.quests.entries()) q.hero ??= data.leaders[i % cities]!.id
  // A recently stopped quest keeps its city visible for a day without adding
  // active work, parties or delivery history to the three-quest scenarios.
  for (let i = quests; i < cities; i++) {
    const n = i + 1
    data.quests.push({
      id: `stopped-${n}`, n, project: data.project.id, hero: data.leaders[i]!.id,
      title: titleFor(i), goal: "Earlier work", state: "stopped", round: 1, at: ago(60), ended: ago(30),
    })
  }
  return data
}
