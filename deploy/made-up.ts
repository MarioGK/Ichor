/**
 * Made-up workspace, leaders, quests and tasks covering every quest state, wait, pause,
 * retry reason and stuck reason, plus long titles and legacy quests.
 * Exports data only for checks and screenshots; runs nothing by itself.
 */
import type { Happened, Leader, Project, Quest, QuestState, StuckCause, Task } from "../src/types.ts"
import { liveProof } from "../src/live-proof.ts"

export const NOW = Date.parse("2026-06-15T14:00:00Z")
const M = 60_000
const ago = (minutes: number) => NOW - minutes * M

export const project: Project = {
  id: "lantern",
  name: "Lantern",
  url: "https://example.invalid/lantern.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  live: "https://lantern.example.invalid/health",
  models: {
    god: "atelier/quill:high",
    leader: "atelier/quill:high",
    party: "atelier/spark:medium",
    judge: "atelier/quill:high",
    helper: "atelier/reed:low",
  },
  allowed: {
    party: ["atelier/spark:medium", "foundry/anvil:high", "atelier/reed:low"],
    leader: ["atelier/quill:high", "foundry/anvil:high"],
    judge: ["atelier/quill:high", "foundry/anvil:high"],
  },
  fallback: "ask",
}

export const leaders: Leader[] = [
  { id: "lead-sable", project: project.id, name: "Sable", field: "Interface", avatar: 1, xp: 420, level: 4, delivered: 6, memory: [], skills: [], at: ago(14_000) },
  { id: "lead-kestrel", project: project.id, name: "Kestrel", field: "Data", avatar: 3, xp: 280, level: 3, delivered: 4, memory: [], skills: [], at: ago(12_000) },
  { id: "lead-bramble", project: project.id, name: "Bramble", field: "Checks", avatar: 5, xp: 150, level: 2, delivered: 2, memory: [], skills: [], at: ago(10_000) },
  { id: "lead-vesper", project: project.id, name: "Vesper", field: "Layout", avatar: 7, xp: 60, level: 1, delivered: 1, memory: [], skills: [], at: ago(6_000) },
]

function mkQuest(over: Partial<Quest> & { id: string; n: number; title: string; state: QuestState }): Quest {
  return {
    project: project.id,
    goal: `Make ${over.title.toLowerCase()} work cleanly for every visitor.`,
    round: 1,
    at: ago(60),
    ...over,
  }
}

function mkTask(over: Partial<Task> & { id: string; quest: string; n: number; title: string }): Task {
  return {
    brief: `Complete ${over.title.toLowerCase()} and verify all checks pass.`,
    role: "builder",
    after: [],
    state: "waiting",
    tries: 1,
    ...over,
  }
}

function deliveredSample(
  n: number,
  title: string,
  startAgo: number,
  dur: { prep: number; plan: number; build: number; check: number; judge: number; live: number },
): { quest: Quest; tasks: Task[] } {
  const id = `q-deliv-${n}`
  const t0 = ago(startAgo)
  const t1 = t0 + dur.prep * M
  const t2 = t1 + dur.plan * M
  const t3 = t2 + dur.build * M
  const t4 = t3 + dur.check * M
  const t5 = t4 + dur.judge * M
  const t6 = t5 + dur.live * M
  const events: Happened[] = [
    { at: t0, what: "posted" },
    { at: t0, what: "step", step: "branch" },
    { at: t1, what: "leader", who: "lead-sable", server: "north", model: "atelier/quill:high" },
    { at: t2, what: "planned" },
    { at: t2, what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: t3, what: "check", n: 1, server: "south", model: "atelier/reed:low" },
    { at: t4, what: "done", n: 1, server: "north" },
    { at: t4, what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
    { at: t5, what: "passed", n: 1, server: "south", model: "atelier/quill:high" },
    { at: t5, what: "pushing" },
    { at: t6, what: "delivered" },
  ]
  const quest = mkQuest({
    id,
    n,
    title,
    state: "delivered",
    hero: "lead-sable",
    built: `Finished ${title.toLowerCase()} and verified light, dark and phone views.`,
    look: "Open the Lantern board to see the updated view.",
    commit: `a1b2c3d4e5f600000000000000000000000000${String(n).padStart(2, "0")}`,
    at: t0,
    pushed: t5,
    ended: t6,
    events,
  })
  quest.liveProof = liveProof(quest.commit, t6, project.live!)
  const tasks: Task[] = [
    mkTask({
      id: `${id}-1`,
      quest: id,
      n: 1,
      title,
      plain: `Build ${title.toLowerCase()} with keyboard and phone support.`,
      result: `Completed ${title.toLowerCase()} and all checks passed.`,
      state: "done",
      run: { server: "north", thread: `th-${id}-1`, link: "https://t3.example.invalid/1", model: "atelier/spark:medium", started: t2, ended: t3 },
      check: { server: "south", thread: `th-${id}-1c`, link: "https://t3.example.invalid/1c", model: "atelier/reed:low", started: t3, ended: t4 },
    }),
  ]
  return { quest, tasks }
}

const map: Record<string, Quest> = {}
const allTasks: Task[] = []
const put = (key: string, q: Quest, ts: Task[] = []) => {
  map[key] = q
  allTasks.push(...ts)
}

// 1-6. Six delivered quests with complete events starting with "posted" (for usual() >= 5 and history).
const deliveredSpecs: [number, string, number, { prep: number; plan: number; build: number; check: number; judge: number; live: number }][] = [
  [1, "Add saved filters to the reading list", 3000, { prep: 1, plan: 4, build: 10, check: 2, judge: 4, live: 2 }],
  [2, "Show keyboard shortcuts in the help sheet", 2600, { prep: 1, plan: 6, build: 20, check: 4, judge: 6, live: 3 }],
  [3, "Keep scroll position when switching tabs", 2200, { prep: 2, plan: 8, build: 30, check: 6, judge: 8, live: 4 }],
  [4, "Highlight overdue items on the weekly calendar", 1800, { prep: 1, plan: 10, build: 40, check: 8, judge: 10, live: 5 }],
  [5, "Export weekly summary as plain notes", 1400, { prep: 2, plan: 12, build: 50, check: 10, judge: 12, live: 6 }],
  [6, "Remember collapsed sections across visits", 1000, { prep: 1, plan: 8, build: 25, check: 5, judge: 7, live: 3 }],
]
for (const [n, title, startAgo, dur] of deliveredSpecs) {
  const s = deliveredSample(n, title, startAgo, dur)
  put(n === 6 ? "delivered" : `delivered_${n}`, s.quest, s.tasks)
}

// 7. Legacy delivered quest without events (early steps were not written down).
put("delivered_legacy", mkQuest({
  id: "q-deliv-legacy",
  n: 7,
  title: "Initial lantern palette and readable fonts",
  state: "delivered",
  hero: "lead-kestrel",
  built: "Added the first dark and light palettes.",
  at: ago(5000),
  ended: ago(4960),
  leader: { server: "north", thread: "th-leg-l", link: "", model: "atelier/quill:high", started: ago(4996), ended: ago(4990) },
  judge: { server: "south", thread: "th-leg-j", link: "", model: "atelier/quill:high", started: ago(4970), ended: ago(4965) },
}), [
  mkTask({
    id: "q-deliv-legacy-1",
    quest: "q-deliv-legacy",
    n: 1,
    title: "Set up theme variables",
    state: "done",
    summary: "Added light and dark tokens for all panels. Also checked contrast ratios on buttons.",
    run: { server: "north", thread: "th-leg-1", link: "", model: "atelier/spark:medium", started: ago(4988), ended: ago(4974) },
  }),
])

// 8. Posted (idle) & 9. Posted (waiting for a server).
put("posted", mkQuest({
  id: "q-posted",
  n: 8,
  title: "Add quick print view for study cards",
  state: "posted",
  at: ago(3),
  events: [{ at: ago(3), what: "posted" }],
}))

put("posted_wait_room", mkQuest({
  id: "q-posted-room",
  n: 9,
  title: "Group bookmarks by reading time",
  state: "posted",
  why: "All servers are full right now.",
  at: ago(8),
  events: [
    { at: ago(8), what: "posted" },
    { at: ago(7), what: "waits", cause: "room", why: "All servers are full right now." },
  ],
}))

// 10-12. Planning (running, waiting for model limit, waiting for git).
put("planning", mkQuest({
  id: "q-planning",
  n: 10,
  title: "Add offline draft saving for long notes",
  state: "planning",
  hero: "lead-sable",
  at: ago(7),
  leader: { server: "north", thread: "th-plan-10", link: "https://t3.example.invalid/10", model: "atelier/quill:high", started: ago(5) },
  events: [
    { at: ago(7), what: "posted" },
    { at: ago(7), what: "step", step: "branch" },
    { at: ago(5), what: "leader", who: "lead-sable", server: "north", model: "atelier/quill:high" },
  ],
}))

put("planning_wait_limit", mkQuest({
  id: "q-planning-limit",
  n: 11,
  title: "Sort notes by last edited time",
  state: "planning",
  why: "The model atelier/quill:high reached its limit.",
  at: ago(12),
  events: [
    { at: ago(12), what: "posted" },
    { at: ago(11), what: "waits", cause: "limit", why: "Every allowed model has reached its limit." },
  ],
}))

put("planning_wait_git", mkQuest({
  id: "q-planning-git",
  n: 12,
  title: "Remember chosen font size per device",
  state: "planning",
  why: "Git waits: lock file busy on origin/main.",
  at: ago(9),
  events: [
    { at: ago(9), what: "posted" },
    { at: ago(8), what: "waits", cause: "git", why: "Git waits: lock file busy on origin/main." },
  ],
}))

// 13. Asking (plan ready for review, with tasks including plain & held).
put("asking", mkQuest({
  id: "q-asking",
  n: 13,
  title: "Add gentle chime when a study timer ends",
  state: "asking",
  hero: "lead-kestrel",
  at: ago(18),
  plan: {
    summary: "Play a soft chime when the timer hits zero, with a mute toggle in settings.",
    tests: ["Timer finishes cleanly with sound on and muted."],
    risks: ["Browsers block sound until the visitor interacts with the page."],
    assumed: ["Default volume stays gentle and respects system quiet mode."],
    hard: 2,
  },
  events: [
    { at: ago(18), what: "posted" },
    { at: ago(17), what: "leader", who: "lead-kestrel", server: "south", model: "atelier/quill:high" },
    { at: ago(12), what: "planned" },
  ],
}), [
  mkTask({
    id: "q-asking-1",
    quest: "q-asking",
    n: 1,
    title: "Add timer sound option",
    plain: "Add a sound toggle in settings and store the preference.",
    files: ["src/settings.ts"],
    prove: [{ run: "bun deploy/tests/timer-settings.ts", before: true, files: ["deploy/tests/timer-settings.ts"] }],
    after: [],
    state: "waiting",
  }),
  mkTask({
    id: "q-asking-2",
    quest: "q-asking",
    n: 2,
    title: "Trigger chime at zero",
    plain: "Play the gentle chime when the countdown ends unless muted.",
    files: ["src/settings.ts", "src/timer.ts"],
    prove: [{ run: "bun deploy/tests/timer-chime.ts", before: true, files: ["deploy/tests/timer-chime.ts"] }, { picture: "Timer mute toggle in settings" }],
    after: [1],
    held: [{ n: 1, file: "src/settings.ts" }],
    state: "waiting",
  }),
])

// 14. Working: 3 of 5 tasks done, 2 being built (exact example case), with a retry & a held waiting task variant.
put("working_tasks", mkQuest({
  id: "q-working",
  n: 14,
  title: "Redesign the weekly reading progress view",
  state: "working",
  hero: "lead-sable",
  at: ago(45),
  events: [
    { at: ago(45), what: "posted" },
    { at: ago(44), what: "leader", who: "lead-sable", server: "north", model: "atelier/quill:high" },
    { at: ago(38), what: "planned" },
    { at: ago(36), what: "go" },
    { at: ago(36), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(30), what: "done", n: 1, server: "north" },
    { at: ago(30), what: "begun", n: 2, server: "south", model: "atelier/spark:medium" },
    { at: ago(24), what: "done", n: 2, server: "south" },
    { at: ago(24), what: "begun", n: 3, server: "north", model: "atelier/spark:medium" },
    { at: ago(16), what: "done", n: 3, server: "north" },
    { at: ago(16), what: "begun", n: 4, server: "north", model: "atelier/spark:medium" },
    { at: ago(12), what: "again", n: 4, server: "north", model: "atelier/spark:medium", cause: "merge", from: "quest", why: "Your branch does not merge with origin/main." },
    { at: ago(12), what: "begun", n: 4, server: "north", model: "atelier/spark:medium" },
    { at: ago(10), what: "begun", n: 5, server: "south", model: "atelier/spark:medium" },
  ],
}), [
  mkTask({ id: "q-working-1", quest: "q-working", n: 1, title: "Collect weekly totals", plain: "Compute daily and weekly reading minutes from saved logs.", result: "Weekly totals are calculated for each calendar week.", role: "scout", state: "done", run: { server: "north", thread: "th-w-1", link: "", model: "atelier/spark:medium", started: ago(36), ended: ago(30) } }),
  mkTask({ id: "q-working-2", quest: "q-working", n: 2, title: "Draw the weekly chart", plain: "Render the seven-day bar chart in light and dark themes.", result: "Chart renders cleanly at desktop and phone widths.", role: "builder", after: [1], state: "done", run: { server: "south", thread: "th-w-2", link: "", model: "atelier/spark:medium", started: ago(30), ended: ago(24) } }),
  mkTask({ id: "q-working-3", quest: "q-working", n: 3, title: "Add keyboard navigation", plain: "Allow moving across days with arrow keys.", summary: "Arrow keys now step through each day and announce the minutes. Verified with screen reader attributes.", role: "builder", after: [2], state: "done", run: { server: "north", thread: "th-w-3", link: "", model: "atelier/spark:medium", started: ago(24), ended: ago(16) } }),
  mkTask({
    id: "q-working-4",
    quest: "q-working",
    n: 4,
    title: "Connect streak badge",
    plain: "Show the current reading streak above the chart.",
    brief: "Wire the computed daily reading streak into the weekly progress header badge with keyboard focus and light/dark contrast.",
    done_means: "Streak badge renders above the seven-day chart in light, dark and 360 px phone layouts with zero horizontal overflow.",
    files: ["src/views/reading-progress/weekly-summary/components/streak-badge/current-reading-streak-indicator-header-widget.tsx"],
    role: "builder",
    after: [1],
    state: "running",
    tries: 2,
    why: "Your branch does not merge with origin/main. Rebase hit a conflict in the weekly streak badge counter.",
    tried: ["Try 1 failed to join ichor/q14-4-streak-v1 with origin/main: CONFLICT (content) in current-reading-streak-indicator-header-widget.tsx."],
    run: {
      server: "north",
      thread: "th-w-4",
      link: "https://t3.example.invalid/threads/lantern-q14-task-4",
      model: "atelier/spark:medium",
      branch: "ichor/q14-4-streak-badge",
      started: ago(12),
    },
  }),
  mkTask({ id: "q-working-5", quest: "q-working", n: 5, title: "Verify edge cases", plain: "Check empty weeks, leap years and timezone changes.", role: "tester", after: [2], state: "running", tries: 1, run: { server: "south", thread: "th-w-5", link: "", model: "atelier/spark:medium", started: ago(10) } }),
])

// 15. Working: only helper checks running.
put("working_checks_only", mkQuest({
  id: "q-working-checks",
  n: 15,
  title: "Add table of contents to long essays",
  state: "working",
  hero: "lead-bramble",
  at: ago(32),
  events: [
    { at: ago(32), what: "posted" },
    { at: ago(31), what: "leader", who: "lead-bramble", server: "north", model: "atelier/quill:high" },
    { at: ago(27), what: "planned" },
    { at: ago(27), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(18), what: "done", n: 1, server: "north" },
    { at: ago(18), what: "begun", n: 2, server: "south", model: "atelier/spark:medium" },
    { at: ago(11), what: "done", n: 2, server: "south" },
    { at: ago(11), what: "begun", n: 3, server: "north", model: "atelier/spark:medium" },
    { at: ago(4), what: "check", n: 3, server: "west", model: "atelier/reed:low" },
  ],
}), [
  mkTask({ id: "q-wc-1", quest: "q-working-checks", n: 1, title: "Parse essay headings", state: "done", result: "Headings are extracted in document order." }),
  mkTask({ id: "q-wc-2", quest: "q-working-checks", n: 2, title: "Render floating outline", state: "done", result: "Outline jumps smoothly to each section." }),
  mkTask({ id: "q-wc-3", quest: "q-working-checks", n: 3, title: "Hide outline on narrow phones", state: "running", run: { server: "north", thread: "th-wc-3", link: "", model: "atelier/spark:medium", started: ago(11), ended: ago(4) }, check: { server: "west", thread: "th-wc-3c", link: "", model: "atelier/reed:low", started: ago(4) } }),
])

// 16. Working: repairing after the Judge.
put("working_repair_judge", mkQuest({
  id: "q-working-repair",
  n: 16,
  title: "Keep bookmarks synced across open tabs",
  state: "working",
  hero: "lead-kestrel",
  round: 2,
  found: ["Round 1: Removing a bookmark in one tab left a stale badge in the second tab."],
  at: ago(50),
  events: [
    { at: ago(50), what: "posted" },
    { at: ago(49), what: "leader", who: "lead-kestrel", server: "north", model: "atelier/quill:high" },
    { at: ago(45), what: "planned" },
    { at: ago(45), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(25), what: "done", n: 1, server: "north" },
    { at: ago(25), what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
    { at: ago(16), what: "back", n: 1, server: "south", model: "atelier/quill:high", cause: "fault", why: "Removing a bookmark left a stale badge in the second tab." },
    { at: ago(15), what: "begun", n: 2, server: "north", model: "atelier/spark:medium" },
  ],
}), [
  mkTask({ id: "q-wr-1", quest: "q-working-repair", n: 1, title: "Broadcast bookmark changes", state: "done", result: "Tabs listen for storage updates." }),
  mkTask({ id: "q-wr-2", quest: "q-working-repair", n: 2, title: "Repair what the Angel found", plain: "Clear the bookmark badge in other tabs when an item is removed.", role: "repair", state: "running", run: { server: "north", thread: "th-wr-2", link: "", model: "atelier/spark:medium", started: ago(15) } }),
])

// 17. Working: joining with other work.
put("working_joining", mkQuest({
  id: "q-working-join",
  n: 17,
  title: "Add compact list spacing for small screens",
  state: "working",
  hero: "lead-vesper",
  round: 1,
  merges: 1,
  at: ago(42),
  events: [
    { at: ago(42), what: "posted" },
    { at: ago(41), what: "leader", who: "lead-vesper", server: "south", model: "atelier/quill:high" },
    { at: ago(37), what: "planned" },
    { at: ago(37), what: "begun", n: 1, server: "south", model: "atelier/spark:medium" },
    { at: ago(20), what: "done", n: 1, server: "south" },
    { at: ago(18), what: "back", n: 1, cause: "merge", from: "quest", why: "The branch origin/ichor/q17 no longer merges with origin/main." },
    { at: ago(17), what: "begun", n: 2, server: "north", model: "atelier/spark:medium" },
  ],
}), [
  mkTask({ id: "q-wj-1", quest: "q-working-join", n: 1, title: "Tighten list card padding", state: "done", result: "Narrow screens now fit two more rows." }),
  mkTask({ id: "q-wj-2", quest: "q-working-join", n: 2, title: "Bring it together with what others changed", plain: "Keep the new spacing alongside recent header updates.", role: "repair", state: "running", run: { server: "north", thread: "th-wj-2", link: "", model: "atelier/spark:medium", started: ago(17) } }),
])

// 18-20. Working: waiting for server, model limit, Git.
put("working_wait_room", mkQuest({
  id: "q-working-room",
  n: 18,
  title: "Show estimated reading time on cards",
  state: "working",
  why: "All servers are full.",
  at: ago(20),
  events: [
    { at: ago(20), what: "posted" },
    { at: ago(15), what: "planned" },
    { at: ago(14), what: "waits", cause: "room", why: "All servers are full." },
  ],
}), [
  mkTask({ id: "q-wrm-1", quest: "q-working-room", n: 1, title: "Calculate word count and reading time", state: "waiting" }),
])

put("working_wait_limit", mkQuest({
  id: "q-working-limit",
  n: 19,
  title: "Add bookmark export for backups",
  state: "working",
  why: "Every allowed model has reached its limit.",
  at: ago(25),
  events: [
    { at: ago(25), what: "posted" },
    { at: ago(20), what: "planned" },
    { at: ago(19), what: "waits", cause: "limit", why: "Every allowed model has reached its limit." },
  ],
}), [
  mkTask({ id: "q-wlm-1", quest: "q-working-limit", n: 1, title: "Write backup archive", state: "waiting" }),
])

put("working_wait_git", mkQuest({
  id: "q-working-git",
  n: 20,
  title: "Add undo banner after archiving a note",
  state: "working",
  why: "Git waits: fetch timed out on origin.",
  at: ago(22),
  events: [
    { at: ago(22), what: "posted" },
    { at: ago(18), what: "planned" },
    { at: ago(17), what: "waits", cause: "git", why: "Git waits: fetch timed out on origin." },
  ],
}), [
  mkTask({ id: "q-wgt-1", quest: "q-working-git", n: 1, title: "Add undo toast with 8-second timer", state: "waiting" }),
])

// 21-22. Working: behind another quest (normal title and very long title).
put("working_behind", mkQuest({
  id: "q-working-behind",
  n: 21,
  title: "Add printable monthly summary",
  state: "working",
  behind: [14],
  why: "After quest 14: both touch src/progress.ts.",
  at: ago(16),
  events: [
    { at: ago(16), what: "posted" },
    { at: ago(14), what: "planned" },
    { at: ago(13), what: "waits", cause: "quest", why: "After quest 14: both touch src/progress.ts." },
  ],
}), [
  mkTask({ id: "q-wb-1", quest: "q-working-behind", n: 1, title: "Format monthly print layout", state: "waiting" }),
])

put("long_title", mkQuest({
  id: "q-long-title",
  n: 22,
  title: "Reorganize the entire personal archive, reading shelf, weekly digest, tag drawer and printable notebook layout so every section reads clearly without crowding on narrow phone screens",
  state: "working",
  hero: "lead-sable",
  at: ago(28),
  events: [
    { at: ago(28), what: "posted" },
    { at: ago(27), what: "leader", who: "lead-sable", server: "north", model: "atelier/quill:high" },
    { at: ago(23), what: "planned" },
    { at: ago(23), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
  ],
}), [
  mkTask({
    id: "q-lt-1",
    quest: "q-long-title",
    n: 1,
    title: "Simplify the archive header, tag filter drawer, reading shelf spacing, and printable notebook margins so nothing overflows horizontally on small phone screens or large text zoom",
    state: "running",
    run: { server: "north", thread: "th-lt-1", link: "", model: "atelier/spark:medium", started: ago(23) },
  }),
])

put("working_behind_long", mkQuest({
  id: "q-working-behind-long",
  n: 23,
  title: "Polish archive empty-state illustrations",
  state: "working",
  behind: [22],
  why: "After quest 22: both touch src/archive.tsx.",
  at: ago(11),
  events: [
    { at: ago(11), what: "posted" },
    { at: ago(10), what: "planned" },
    { at: ago(9), what: "waits", cause: "quest", why: "After quest 22: both touch src/archive.tsx." },
  ],
}))

// 24-25. Working: waiting for a model choice (one free model, and all limited).
put("working_wants", mkQuest({
  id: "q-working-wants",
  n: 24,
  title: "Add instant search across archived notes",
  state: "working",
  why: "atelier/spark:medium reached its limit.",
  wants: {
    tier: "party",
    model: "atelier/spark:medium",
    models: [
      { model: "atelier/spark:medium", until: NOW + 45 * M },
      { model: "foundry/anvil:high" },
      { model: "atelier/reed:low" },
    ],
  },
  at: ago(26),
  events: [
    { at: ago(26), what: "posted" },
    { at: ago(20), what: "planned" },
    { at: ago(15), what: "waits", cause: "owner", why: "atelier/spark:medium reached its limit." },
  ],
}), [
  mkTask({ id: "q-ww-1", quest: "q-working-wants", n: 1, title: "Index archived notes", state: "waiting" }),
])

put("working_wants_none_free", mkQuest({
  id: "q-working-wants-none",
  n: 25,
  title: "Add custom label colors for collections",
  state: "working",
  why: "Every allowed model reached its limit.",
  wants: {
    tier: "party",
    model: "atelier/spark:medium",
    models: [
      { model: "atelier/spark:medium", until: NOW + 30 * M },
      { model: "foundry/anvil:high", until: NOW + 60 * M },
    ],
  },
  at: ago(19),
}))

// 26. Missing facts: working with no tasks and no events.
put("working_missing_facts", mkQuest({
  id: "q-working-empty",
  n: 26,
  title: "Tidy empty workspace hint",
  state: "working",
  at: ago(5),
}))

// 27-30. Judging: round 1, round 2, short check, waiting for server.
put("judging", mkQuest({
  id: "q-judging",
  n: 27,
  title: "Add dark mode contrast check for notes",
  state: "judging",
  hero: "lead-bramble",
  round: 1,
  at: ago(38),
  judge: { server: "south", thread: "th-j-27", link: "https://t3.example.invalid/27", model: "atelier/quill:high", started: ago(6) },
  events: [
    { at: ago(38), what: "posted" },
    { at: ago(37), what: "leader", who: "lead-bramble", server: "north", model: "atelier/quill:high" },
    { at: ago(33), what: "planned" },
    { at: ago(33), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(8), what: "done", n: 1, server: "north" },
    { at: ago(8), what: "step", step: "join" },
    { at: ago(6), what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
  ],
}), [
  mkTask({ id: "q-j-27-1", quest: "q-judging", n: 1, title: "Adjust muted ink contrast", state: "done", result: "All text meets contrast targets in light and dark mode." }),
])

put("judging_round2", mkQuest({
  id: "q-judging-r2",
  n: 28,
  title: "Improve focus ring visibility on cards",
  state: "judging",
  hero: "lead-sable",
  round: 2,
  at: ago(46),
  judge: { server: "west", thread: "th-j-28", link: "", model: "atelier/quill:high", started: ago(4) },
  events: [
    { at: ago(46), what: "posted" },
    { at: ago(40), what: "planned" },
    { at: ago(40), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(24), what: "done", n: 1, server: "north" },
    { at: ago(24), what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
    { at: ago(18), what: "back", n: 1, server: "south", model: "atelier/quill:high", cause: "fault", why: "Focus outline clipped inside scroll box." },
    { at: ago(18), what: "begun", n: 2, server: "north", model: "atelier/spark:medium" },
    { at: ago(5), what: "done", n: 2, server: "north" },
    { at: ago(4), what: "judge", n: 2, server: "west", model: "atelier/quill:high" },
  ],
}))

put("judging_short", mkQuest({
  id: "q-judging-short",
  n: 29,
  title: "Add pinned notes at the top of the shelf",
  state: "judging",
  hero: "lead-kestrel",
  round: 1,
  why: "main moved on, so a short check runs.",
  short: {
    judged: "abc1234567890abcdef1234567890abcdef12345",
    by: { server: "south", thread: "th-j-29a", link: "", model: "atelier/quill:high", started: ago(18), ended: ago(10) },
    checks: 1,
    commit: "def1234567890abcdef1234567890abcdef12345",
    files: { shared: [], quest: ["src/shelf.tsx"], main: ["src/footer.tsx"] },
  },
  judge: { server: "west", thread: "th-j-29b", link: "", model: "atelier/reed:low", started: ago(3) },
  at: ago(40),
  events: [
    { at: ago(40), what: "posted" },
    { at: ago(34), what: "planned" },
    { at: ago(34), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(18), what: "done", n: 1, server: "north" },
    { at: ago(18), what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
    { at: ago(10), what: "passed", n: 1, server: "south", model: "atelier/quill:high" },
    { at: ago(10), what: "pushing" },
    { at: ago(9), what: "again", who: "judge", cause: "merge", from: "clean", why: "main moved on, so a short check runs." },
    { at: ago(3), what: "judge", n: 1, server: "west", model: "atelier/reed:low" },
  ],
}))

put("judging_wait_room", mkQuest({
  id: "q-judging-room",
  n: 30,
  title: "Add keyboard shortcut to close modals",
  state: "judging",
  why: "All servers are full.",
  at: ago(25),
  events: [
    { at: ago(25), what: "posted" },
    { at: ago(20), what: "planned" },
    { at: ago(8), what: "done", n: 1, server: "north" },
    { at: ago(7), what: "waits", cause: "room", why: "All servers are full." },
  ],
}))

// 31. Ready to approve ("push?").
put("push_ask", mkQuest({
  id: "q-push-ask",
  n: 31,
  title: "Add calm reading mode without sidebars",
  state: "push?",
  hero: "lead-sable",
  built: "Added a one-click reading mode that hides sidebars and widens the column.",
  evidence: ["Toggled reading mode with keyboard and mouse in light and dark themes."],
  commit: "11223344556677889900aabbccddeeff00112233",
  at: ago(55),
  events: [
    { at: ago(55), what: "posted" },
    { at: ago(50), what: "planned" },
    { at: ago(50), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(20), what: "done", n: 1, server: "north" },
    { at: ago(20), what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
    { at: ago(8), what: "passed", n: 1, server: "south", model: "atelier/quill:high" },
  ],
}), [
  mkTask({ id: "q-pa-1", quest: "q-push-ask", n: 1, title: "Add reading mode toggle", plain: "Hide sidebars when reading mode is turned on.", result: "Reading mode hides sidebars and remembers the toggle.", state: "done" }),
])

// 32-33. Pushing (active and waiting for git).
put("pushing", mkQuest({
  id: "q-pushing",
  n: 32,
  title: "Remember last open notebook on startup",
  state: "pushing",
  hero: "lead-kestrel",
  commit: "223344556677889900aabbccddeeff0011223344",
  at: ago(35),
  events: [
    { at: ago(35), what: "posted" },
    { at: ago(10), what: "passed", n: 1, server: "south", model: "atelier/quill:high" },
    { at: ago(2), what: "pushing" },
    { at: ago(2), what: "step", step: "send" },
  ],
}))

put("pushing_wait_git", mkQuest({
  id: "q-pushing-git",
  n: 33,
  title: "Show chapter count on notebook tiles",
  state: "pushing",
  why: "Git waits: remote is busy.",
  at: ago(30),
  events: [
    { at: ago(30), what: "posted" },
    { at: ago(6), what: "pushing" },
    { at: ago(5), what: "waits", cause: "git", why: "Git waits: remote is busy." },
  ],
}))

// 34. Going live.
put("going", mkQuest({
  id: "q-going",
  n: 34,
  title: "Add soft paper tint in light theme",
  state: "going",
  hero: "lead-vesper",
  commit: "3344556677889900aabbccddeeff001122334455",
  pushed: ago(4),
  why: "On main; lantern.example.invalid still runs old123456.",
  at: ago(44),
  events: [
    { at: ago(44), what: "posted" },
    { at: ago(4), what: "pushing" },
  ],
}))

// 35. Stopped.
put("stopped", mkQuest({
  id: "q-stopped",
  n: 35,
  title: "Experiment with animated page curl",
  state: "stopped",
  hero: "lead-vesper",
  at: ago(200),
  ended: ago(170),
  events: [
    { at: ago(200), what: "posted" },
    { at: ago(195), what: "planned" },
    { at: ago(170), what: "stopped" },
  ],
}))

// 36-44. Paused in each state (q.before) plus bare paused.
const pauseBefores: [string, number, QuestState | undefined, string][] = [
  ["paused_posted", 36, "posted", "open"],
  ["paused_planning", 37, "planning", "planning"],
  ["paused_asking", 38, "asking", "review"],
  ["paused_working", 39, "working", "building"],
  ["paused_judging", 40, "judging", "Angel"],
  ["paused_push_ask", 41, "push?", "approval"],
  ["paused_pushing", 42, "pushing", "adding"],
  ["paused_going", 43, "going", "live"],
  ["paused_bare", 44, undefined, "general"],
]
for (const [key, n, before, label] of pauseBefores) {
  put(key, mkQuest({
    id: `q-${key}`,
    n,
    title: `Paused quest sample (${label})`,
    state: "paused",
    ...(before && { before }),
    at: ago(90),
    events: [
      { at: ago(90), what: "posted" },
      { at: ago(30), what: "paused" },
    ],
  }))
}

// 45-51. Stuck for every explicit StuckCause.
const stuckSpecs: [StuckCause, number, string, string][] = [
  ["plans", 45, "Build custom font uploader", "Both plans failed.\nFirst plan: Task 1 failed.\nSecond plan: Task 1 failed."],
  ["rounds", 46, "Add drag-and-drop card sorting", "It did not pass in 3 rounds. Still wrong: keyboard focus lost after drop."],
  ["merge", 47, "Update shared toolbar buttons", "Others changed the same places 6 times before it was done. Try again when less is going on."],
  ["send", 48, "Add compact summary footer", "It could not be pushed: remote rejected non-fast-forward on origin/main."],
  ["live", 49, "Refresh weekly email digest", "It is on main, but lantern.example.invalid still runs deadbeef1 after 30 minutes."],
  ["answer", 50, "Add spellcheck hint on titles", "The Angel gave no verdict with proof"],
  ["error", 51, "Import plain text outline", "Unexpected disk read failure while preparing worktree."],
]
for (const [cause, n, title, rawWhy] of stuckSpecs) {
  put(`stuck_${cause}`, mkQuest({
    id: `q-stuck-${cause}`,
    n,
    title,
    state: "stuck",
    why: rawWhy,
    ...(cause === "live" && { pushed: ago(35) }),
    at: ago(80),
    events: [
      { at: ago(80), what: "posted" },
      ...(cause === "live" ? [{ at: ago(35), what: "pushing" as const }] : []),
      { at: ago(5), what: "stuck", cause, why: rawWhy },
    ],
  }))
}

// 52-58. Legacy stuck quests (no cause field on event, raw quests.ts why sentences + unknown fallback).
const legacyStuckSpecs: [string, number, string, string][] = [
  ["stuck_legacy_plans", 52, "Legacy stuck on two plans", "Both plans failed.\nFirst plan: failed."],
  ["stuck_legacy_rounds", 53, "Legacy stuck on rounds", "It did not pass in 3 rounds. Tried: Task 1. Still wrong: broken layout."],
  ["stuck_legacy_merge", 54, "Legacy stuck on repeated edits", "Others changed the same places 6 times before it was done."],
  ["stuck_legacy_send", 55, "Legacy stuck while finishing", "It could not be pushed: permission denied on origin/main"],
  ["stuck_legacy_live", 56, "Legacy stuck on live site", "It is on main, but lantern.example.invalid does not answer after 30 minutes: timeout"],
  ["stuck_legacy_answer", 57, "Legacy stuck on empty answer", "It ended without a result."],
  ["stuck_legacy_unknown", 58, "Legacy stuck on unknown failure", "Some mysterious branch conflict in worktree thread rebase."],
]
for (const [key, n, title, rawWhy] of legacyStuckSpecs) {
  put(key, mkQuest({
    id: `q-${key}`,
    n,
    title,
    state: "stuck",
    why: rawWhy,
    at: ago(75),
    events: [
      { at: ago(75), what: "posted" },
      { at: ago(10), what: "stuck", why: rawWhy },
    ],
  }))
}

// 59-66. Proof-of-work states: all proven, some not proven, proof running, proof failed,
//        picture only, planned before this version, 25 asked things, very long commands and names.

// 59. All proven (commands with before/after, plain command, and opened page).
put("proof_all", mkQuest({
  id: "q-proof-all",
  n: 59,
  title: "Export reading log as plain text",
  state: "delivered",
  hero: "lead-sable",
  built: "Added plain-text reading log export with date range filtering.",
  look: "Open the Lantern archive and choose Export plain text.",
  commit: "44556677889900aabbccddeeff00112233445566",
  at: ago(280),
  pushed: ago(224),
  ended: ago(220),
  proofs: [
    {
      id: "P1",
      n: 1,
      what: { run: "bun deploy/tests/export.ts", before: true, files: ["deploy/tests/export.ts"] },
      state: "ok",
      now: { key: "k-pa-1-now", commit: "44556677889900aabbccddeeff00112233445566", tree: "t-pa-now", code: 0, ms: 41_000, at: ago(230), server: "north", last: "Export check passed (12 cases).", out: "media_proof_all_1" },
      before: { key: "k-pa-1-before", commit: "3344556677889900aabbccddeeff001122334455", tree: "t-pa-base", code: 1, ms: 12_400, at: ago(230), server: "north", last: "FAIL: exportText is not defined", out: "media_proof_all_1_before" },
    },
    {
      id: "P2",
      n: 2,
      what: { run: "bun deploy/tests/export-range.ts" },
      state: "ok",
      now: { key: "k-pa-2-now", commit: "44556677889900aabbccddeeff00112233445566", tree: "t-pa-now", code: 0, ms: 8_200, at: ago(229), server: "south", last: "Date range filter passed.", out: "media_proof_all_2" },
    },
    {
      id: "P3",
      what: { page: "https://lantern.example.invalid/export" },
      state: "ok",
      status: 200,
    },
  ],
  asked: [
    { of: 1, what: "Download reading log as plain text without HTML markup", there: true, saw: "Downloaded the text file and checked every line.", proofs: ["P1"] },
    { of: 2, what: "Filter exported entries by start and end date", there: true, saw: "Filtered a two-week range and verified boundaries.", proofs: ["P2"] },
    { of: 3, what: "Export address answers cleanly on the live site", there: true, saw: "Opened the export page.", proofs: ["P3"] },
  ],
  events: [
    { at: ago(280), what: "posted" },
    { at: ago(270), what: "planned" },
    { at: ago(265), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(245), what: "done", n: 1, server: "north" },
    { at: ago(245), what: "begun", n: 2, server: "south", model: "atelier/spark:medium" },
    { at: ago(232), what: "done", n: 2, server: "south" },
    { at: ago(230), what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
    { at: ago(225), what: "passed", n: 1, server: "south", model: "atelier/quill:high" },
    { at: ago(224), what: "pushing" },
    { at: ago(220), what: "delivered" },
  ],
}), [
  mkTask({
    id: "q-proof-all-1",
    quest: "q-proof-all",
    n: 1,
    title: "Format plain-text reading log",
    plain: "Turn saved reading entries into clean plain-text lines.",
    result: "Plain-text export outputs dated entries without markup.",
    state: "done",
    prove: [{ run: "bun deploy/tests/export.ts", before: true, files: ["deploy/tests/export.ts"] }],
    proofs: [{
      id: "P1",
      n: 1,
      what: { run: "bun deploy/tests/export.ts", before: true, files: ["deploy/tests/export.ts"] },
      state: "ok",
      now: { key: "k-pa-1-now", commit: "44556677889900aabbccddeeff00112233445566", tree: "t-pa-now", code: 0, ms: 41_000, at: ago(230), server: "north", last: "Export check passed (12 cases).", out: "media_proof_all_1" },
      before: { key: "k-pa-1-before", commit: "3344556677889900aabbccddeeff001122334455", tree: "t-pa-base", code: 1, ms: 12_400, at: ago(230), server: "north", last: "FAIL: exportText is not defined", out: "media_proof_all_1_before" },
    }],
  }),
  mkTask({
    id: "q-proof-all-2",
    quest: "q-proof-all",
    n: 2,
    title: "Add date range filter to export",
    plain: "Filter exported entries to the selected start and end dates.",
    result: "Export respects inclusive start and end dates.",
    state: "done",
    after: [1],
    prove: [{ run: "bun deploy/tests/export-range.ts" }],
    proofs: [{
      id: "P2",
      n: 2,
      what: { run: "bun deploy/tests/export-range.ts" },
      state: "ok",
      now: { key: "k-pa-2-now", commit: "44556677889900aabbccddeeff00112233445566", tree: "t-pa-now", code: 0, ms: 8_200, at: ago(229), server: "south", last: "Date range filter passed.", out: "media_proof_all_2" },
    }],
  }),
])

// 60. Some not proven (proven + picture + Judge claim without proof).
put("proof_partial", mkQuest({
  id: "q-proof-partial",
  n: 60,
  title: "Add export dialog with dark mode spacing",
  state: "push?",
  hero: "lead-kestrel",
  built: "Added export dialog with keyboard focus handling and dark-mode spacing.",
  evidence: ["Opened the export dialog on desktop and narrow phone screens."],
  shots: [{ id: "shot_proof_partial", what: "Export dialog in dark mode", by: "judge" }],
  commit: "556677889900aabbccddeeff0011223344556677",
  at: ago(70),
  proofs: [
    {
      id: "P1",
      n: 1,
      what: { run: "bun deploy/tests/export-dialog.ts", before: true, files: ["deploy/tests/export-dialog.ts"] },
      state: "ok",
      now: { key: "k-pp-1-now", commit: "556677889900aabbccddeeff0011223344556677", tree: "t-pp-now", code: 0, ms: 14_500, at: ago(12), server: "north", last: "Dialog open/close test passed.", out: "media_proof_partial_1" },
      before: { key: "k-pp-1-before", commit: "44556677889900aabbccddeeff00112233445566", tree: "t-pp-base", code: 1, ms: 6_100, at: ago(12), server: "north", last: "FAIL: dialog button missing" },
    },
    {
      id: "P2",
      n: 2,
      what: { picture: "Export dialog in dark mode", why: "Visual spacing is checked by eye." },
      state: "none",
      shot: "shot_proof_partial",
    },
  ],
  asked: [
    { of: 1, what: "Export dialog opens and closes cleanly with the keyboard", there: true, saw: "Pressed Enter and Escape; focus returned to the trigger.", proofs: ["P1"] },
    { of: 2, what: "Dark mode spacing inside the dialog is balanced", there: true, saw: "Checked margins at 360 px and 1440 px.", proofs: ["P2"] },
    { of: 3, what: "Large exports show a clear waiting message without freezing", there: true, saw: "Clicked export on a big sample and it looked responsive.", proofs: [] },
  ],
  events: [
    { at: ago(70), what: "posted" },
    { at: ago(60), what: "planned" },
    { at: ago(15), what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
    { at: ago(8), what: "passed", n: 1, server: "south", model: "atelier/quill:high" },
  ],
}), [
  mkTask({
    id: "q-proof-partial-1",
    quest: "q-proof-partial",
    n: 1,
    title: "Build export dialog controls",
    plain: "Build the accessible export dialog and keyboard shortcuts.",
    result: "Export dialog opens, traps focus, and restores focus on close.",
    state: "done",
    prove: [{ run: "bun deploy/tests/export-dialog.ts", before: true, files: ["deploy/tests/export-dialog.ts"] }],
    proofs: [{
      id: "P1",
      n: 1,
      what: { run: "bun deploy/tests/export-dialog.ts", before: true, files: ["deploy/tests/export-dialog.ts"] },
      state: "ok",
      now: { key: "k-pp-1-now", commit: "556677889900aabbccddeeff0011223344556677", tree: "t-pp-now", code: 0, ms: 14_500, at: ago(12), server: "north", last: "Dialog open/close test passed.", out: "media_proof_partial_1" },
      before: { key: "k-pp-1-before", commit: "44556677889900aabbccddeeff00112233445566", tree: "t-pp-base", code: 1, ms: 6_100, at: ago(12), server: "north", last: "FAIL: dialog button missing" },
    }],
  }),
])

// 61. Proof running (one proven, one actively running proof, one waiting).
put("proof_running", mkQuest({
  id: "q-proof-running",
  n: 61,
  title: "Add focus timer with keyboard controls",
  state: "working",
  hero: "lead-bramble",
  at: ago(30),
  events: [
    { at: ago(30), what: "posted" },
    { at: ago(25), what: "planned" },
    { at: ago(24), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(16), what: "done", n: 1, server: "north" },
    { at: ago(16), what: "begun", n: 2, server: "south", model: "atelier/spark:medium" },
  ],
}), [
  mkTask({
    id: "q-proof-running-1",
    quest: "q-proof-running",
    n: 1,
    title: "Add countdown state",
    plain: "Track remaining minutes and pause or resume cleanly.",
    result: "Countdown ticks accurately and keeps state when paused.",
    state: "done",
    prove: [{ run: "bun deploy/tests/timer-state.ts", before: true, files: ["deploy/tests/timer-state.ts"] }],
    proofs: [{
      id: "P1",
      n: 1,
      what: { run: "bun deploy/tests/timer-state.ts", before: true, files: ["deploy/tests/timer-state.ts"] },
      state: "ok",
      now: { key: "k-pr-1-now", commit: "6677889900aabbccddeeff001122334455667788", tree: "t-pr-1", code: 0, ms: 5_400, at: ago(16), server: "north", last: "Timer state checks passed." },
      before: { key: "k-pr-1-before", commit: "556677889900aabbccddeeff0011223344556677", tree: "t-pr-0", code: 1, ms: 2_300, at: ago(16), server: "north", last: "FAIL: timer missing" },
    }],
  }),
  mkTask({
    id: "q-proof-running-2",
    quest: "q-proof-running",
    n: 2,
    title: "Wire spacebar start and pause",
    plain: "Let spacebar start or pause the focus timer when focused.",
    state: "running",
    prove: [{ run: "bun deploy/tests/timer-keys.ts", before: true, files: ["deploy/tests/timer-keys.ts"] }],
    proofs: [{
      id: "P1",
      n: 2,
      what: { run: "bun deploy/tests/timer-keys.ts", before: true, files: ["deploy/tests/timer-keys.ts"] },
      state: "runs",
    }],
    run: { server: "south", thread: "th-pr-2", link: "", model: "atelier/spark:medium", started: ago(16), ended: ago(2) },
  }),
  mkTask({
    id: "q-proof-running-3",
    quest: "q-proof-running",
    n: 3,
    title: "Announce timer end to screen readers",
    plain: "Announce when the timer hits zero via a live status region.",
    after: [2],
    state: "waiting",
    prove: [{ run: "bun deploy/tests/timer-live.ts" }],
  }),
])

// 62. A proof that failed (wrong exit code + passed on both old and new code + timed out).
put("proof_failed", mkQuest({
  id: "q-proof-failed",
  n: 62,
  title: "Keep reading position synced across devices",
  state: "stuck",
  hero: "lead-kestrel",
  why: "Task 1 proof failed on server north after 3 tries.",
  at: ago(95),
  events: [
    { at: ago(95), what: "posted" },
    { at: ago(88), what: "planned" },
    { at: ago(85), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(12), what: "stuck", cause: "error", why: "Task 1 proof failed on server north after 3 tries." },
  ],
}), [
  mkTask({
    id: "q-proof-failed-1",
    quest: "q-proof-failed",
    n: 1,
    title: "Sync reading position across tabs",
    plain: "Send the current page offset to other open tabs.",
    state: "stuck",
    tries: 3,
    prove: [{ run: "bun deploy/tests/sync.ts", before: true, files: ["deploy/tests/sync.ts"] }],
    proofs: [{
      id: "P1",
      n: 1,
      what: { run: "bun deploy/tests/sync.ts", before: true, files: ["deploy/tests/sync.ts"] },
      state: "bad",
      now: { key: "k-pf-1-now", commit: "77889900aabbccddeeff00112233445566778899", tree: "t-pf-1", code: 1, ms: 19_300, at: ago(14), server: "north", last: "FAIL: expected tab 2 at offset 420, got 0", out: "media_proof_fail_1" },
      before: { key: "k-pf-1-before", commit: "6677889900aabbccddeeff001122334455667788", tree: "t-pf-0", code: 1, ms: 18_100, at: ago(14), server: "north", last: "FAIL: sync handler not found", out: "media_proof_fail_1_before" },
      why: "Exited with 1, expected 0.",
    }],
  }),
  mkTask({
    id: "q-proof-failed-2",
    quest: "q-proof-failed",
    n: 2,
    title: "Guard against stale timestamps",
    plain: "Ignore older position updates when a newer one arrived.",
    state: "stuck",
    tries: 2,
    prove: [
      { run: "bun deploy/tests/sync-order.ts", before: true, files: ["deploy/tests/sync-order.ts"] },
      { run: "bun deploy/tests/sync-hang.ts", minutes: 5 },
    ],
    proofs: [
      {
        id: "P1",
        n: 2,
        what: { run: "bun deploy/tests/sync-order.ts", before: true, files: ["deploy/tests/sync-order.ts"] },
        state: "bad",
        now: { key: "k-pf-2-now", commit: "77889900aabbccddeeff00112233445566778899", tree: "t-pf-1", code: 0, ms: 3_100, at: ago(13), server: "south", last: "PASS: ordering ok" },
        before: { key: "k-pf-2-before", commit: "6677889900aabbccddeeff001122334455667788", tree: "t-pf-0", code: 0, ms: 2_900, at: ago(13), server: "south", last: "PASS: ordering ok" },
        why: "It also passes on the code from before, so it proves nothing.",
      },
      {
        id: "P2",
        n: 2,
        what: { run: "bun deploy/tests/sync-hang.ts", minutes: 5 },
        state: "bad",
        now: { key: "k-pf-3-now", commit: "77889900aabbccddeeff00112233445566778899", tree: "t-pf-1", code: null, late: true, ms: 300_000, at: ago(12), server: "south", last: "Waiting for peer reply..." },
        why: "Stopped after 5 minutes (time limit).",
      },
    ],
  }),
])

// 63. A picture only (visual polish where a command cannot prove it).
put("proof_picture", mkQuest({
  id: "q-proof-picture",
  n: 63,
  title: "Warm paper border on study cards",
  state: "delivered",
  hero: "lead-vesper",
  built: "Softened the card border tint in light mode and aligned card spacing.",
  look: "Open the Lantern study cards in light mode.",
  shots: [{ id: "shot_proof_picture", what: "Study cards with warm paper border", by: "judge" }],
  commit: "889900aabbccddeeff0011223344556677889900",
  at: ago(310),
  pushed: ago(265),
  ended: ago(260),
  proofs: [
    {
      id: "P1",
      what: { picture: "Study cards with warm paper border", why: "Visual border polish cannot be proven by a test command." },
      state: "none",
      shot: "shot_proof_picture",
    },
  ],
  asked: [
    { of: 1, what: "Study cards show a warm paper border in light mode", there: true, saw: "Checked light and dark cards at 360 px and 1440 px.", proofs: ["P1"] },
  ],
  events: [
    { at: ago(310), what: "posted" },
    { at: ago(300), what: "planned" },
    { at: ago(270), what: "passed", n: 1, server: "south", model: "atelier/quill:high" },
    { at: ago(265), what: "pushing" },
    { at: ago(260), what: "delivered" },
  ],
}), [
  mkTask({
    id: "q-proof-picture-1",
    quest: "q-proof-picture",
    n: 1,
    title: "Tune study card border tint",
    plain: "Adjust light-mode study card borders for gentle contrast.",
    result: "Light-mode study cards now use a warm paper border.",
    state: "done",
    prove: [{ picture: "Study cards with warm paper border", why: "Visual polish only." }],
    proofs: [{ id: "P1", n: 1, what: { picture: "Study cards with warm paper border", why: "Visual polish only." }, state: "none", shot: "shot_proof_picture" }],
  }),
])

// 64. Planned before this version (no prove, no proofs, no asked).
put("proof_legacy", mkQuest({
  id: "q-proof-legacy",
  n: 64,
  title: "Tighten chapter list margins",
  state: "delivered",
  hero: "lead-sable",
  built: "Adjusted chapter list spacing so two extra rows fit on phones.",
  commit: "9900aabbccddeeff0011223344556677889900aa",
  at: ago(350),
  pushed: ago(305),
  ended: ago(300),
  events: [
    { at: ago(350), what: "posted" },
    { at: ago(340), what: "planned" },
    { at: ago(310), what: "passed", n: 1, server: "north", model: "atelier/quill:high" },
    { at: ago(305), what: "pushing" },
    { at: ago(300), what: "delivered" },
  ],
}), [
  mkTask({
    id: "q-proof-legacy-1",
    quest: "q-proof-legacy",
    n: 1,
    title: "Update chapter list row padding",
    plain: "Reduce vertical padding on chapter list rows for small screens.",
    result: "Two more chapters fit above the fold on narrow screens.",
    checked: "Helper checked spacing at 360 px and desktop widths.",
    summary: "Adjusted list padding tokens from 14px to 10px without shrinking tap height.",
    state: "done",
  }),
  mkTask({
    id: "q-proof-legacy-2",
    quest: "q-proof-legacy",
    n: 2,
    title: "Check keyboard focus ring",
    plain: "Keep focus outlines clear around tighter chapter rows.",
    result: "Focus outlines stay crisp with no clipping.",
    state: "done",
    after: [1],
  }),
])

// 65. 25 asked things (non-proven placed past index 6 to prove non-proven-first ordering and Show more button).
{
  const manyProofs: Quest["proofs"] = []
  const manyAsked: NonNullable<Quest["asked"]> = []
  const notProvenAt = new Set([10, 17, 24])
  const pictureAt = 13
  for (let i = 1; i <= 25; i++) {
    const pid = `P${i}`
    if (notProvenAt.has(i)) {
      manyAsked.push({
        of: i,
        what: `Requirement ${i}: verify accessibility detail number ${i} across views`,
        there: true,
        saw: `Angel manually inspected requirement ${i}.`,
        proofs: [],
      })
    } else if (i === pictureAt) {
      manyProofs.push({
        id: pid,
        what: { picture: `Visual layout check ${i}` },
        state: "none",
        shot: "shot_proof_many_13",
      })
      manyAsked.push({
        of: i,
        what: `Requirement ${i}: visual rhythm of shelf headers stays balanced`,
        there: true,
        saw: "Checked screenshot at phone and desktop widths.",
        proofs: [pid],
      })
    } else {
      manyProofs.push({
        id: pid,
        what: { run: `bun deploy/tests/audit-${i}.ts` },
        state: "ok",
        now: {
          key: `k-pm-${i}`,
          commit: "aa00bb11cc22dd33ee44ff556677889900112233",
          tree: "t-pm",
          code: 0,
          ms: 1_200 + i * 300,
          at: ago(345),
          server: i % 2 === 0 ? "south" : "north",
          last: `Audit ${i} passed.`,
        },
      })
      manyAsked.push({
        of: i,
        what: `Requirement ${i}: check shelf item behavior number ${i}`,
        there: true,
        saw: `Verified requirement ${i}.`,
        proofs: [pid],
      })
    }
  }
  put("proof_many", mkQuest({
    id: "q-proof-many",
    n: 65,
    title: "Complete 25-point shelf accessibility audit",
    state: "delivered",
    hero: "lead-bramble",
    built: "Completed the 25-point shelf audit across keyboard, touch, and contrast checks.",
    commit: "aa00bb11cc22dd33ee44ff556677889900112233",
    at: ago(420),
    pushed: ago(344),
    ended: ago(340),
    proofs: manyProofs,
    asked: manyAsked,
    events: [
      { at: ago(420), what: "posted" },
      { at: ago(400), what: "planned" },
      { at: ago(350), what: "passed", n: 1, server: "north", model: "atelier/quill:high" },
      { at: ago(344), what: "pushing" },
      { at: ago(340), what: "delivered" },
    ],
  }))
}

// 66. Very long commands and names (stress test for 360 px wrapping and 2-line clamp).
put("proof_long", mkQuest({
  id: "q-proof-long",
  n: 66,
  title: "Verify wrapping for very long proof names, commands and uninterrupted tokens",
  state: "delivered",
  hero: "lead-sable",
  built: "Verified long commands, long titles, and long unbroken lines wrap cleanly on narrow phone screens.",
  commit: "bb11cc22dd33ee44ff5566778899001122334455",
  at: ago(460),
  pushed: ago(384),
  ended: ago(380),
  proofs: [
    {
      id: "P1",
      n: 1,
      what: {
        run: "bun deploy/tests/very-long-integration-suite/subpath-with-no-natural-breaks-to-verify-wrapping/check-everything-at-360px.ts --filter=super_long_flag_value_without_any_spaces_at_all_1234567890_abcdefghijklmnopqrstuvwxyz",
        before: true,
        files: ["deploy/tests/very-long-integration-suite/subpath-with-no-natural-breaks-to-verify-wrapping/check-everything-at-360px.ts"],
      },
      state: "ok",
      now: {
        key: "k-pl-1-now",
        commit: "bb11cc22dd33ee44ff5566778899001122334455",
        tree: "t-pl-now",
        code: 0,
        ms: 63_200,
        at: ago(385),
        server: "north",
        last: "PASS_UNBROKEN_TOKEN_1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ_1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ_END",
        out: "media_proof_long_1",
      },
      before: {
        key: "k-pl-1-before",
        commit: "aa00bb11cc22dd33ee44ff556677889900112233",
        tree: "t-pl-base",
        code: 1,
        ms: 11_400,
        at: ago(385),
        server: "north",
        last: "FAIL_UNBROKEN_TOKEN_BEFORE_FIX_1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ",
      },
    },
  ],
  asked: [
    {
      of: 1,
      what: "Ensure that an unusually long plain-language description of what was asked clamps cleanly to two lines while closed and reveals every word in full on tap without overflowing sideways on a 360 px screen or covering the bottom bar",
      there: true,
      saw: "Verified with unbroken_identifier_token_without_spaces_0000111122223333444455556666777788889999 across light and dark themes.",
      proofs: ["P1"],
    },
    {
      of: 2,
      what: "Ensure a second unusually long unverified requirement with SuperLongCamelCaseIdentifierWithoutSpacesAnywhereInTheText displays Not proven and wraps cleanly without horizontal overflow",
      there: true,
      saw: "Checked manually on narrow viewport with unbroken_angel_comment_token_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.",
      proofs: [],
    },
  ],
  events: [
    { at: ago(460), what: "posted" },
    { at: ago(440), what: "planned" },
    { at: ago(385), what: "passed", n: 1, server: "north", model: "atelier/quill:high" },
    { at: ago(384), what: "pushing" },
    { at: ago(380), what: "delivered" },
  ],
}), [
  mkTask({
    id: "q-proof-long-1",
    quest: "q-proof-long",
    n: 1,
    title: "Wrap very long proof commands cleanly",
    plain: "Ensure very long commands and uninterrupted tokens wrap inside proof boxes.",
    result: "Long commands and output lines wrap inside the box with zero horizontal scroll.",
    state: "done",
    prove: [{ run: "bun deploy/tests/very-long-integration-suite/subpath-with-no-natural-breaks-to-verify-wrapping/check-everything-at-360px.ts --filter=super_long_flag_value_without_any_spaces_at_all_1234567890_abcdefghijklmnopqrstuvwxyz" }],
    proofs: [{
      id: "P1",
      n: 1,
      what: { run: "bun deploy/tests/very-long-integration-suite/subpath-with-no-natural-breaks-to-verify-wrapping/check-everything-at-360px.ts --filter=super_long_flag_value_without_any_spaces_at_all_1234567890_abcdefghijklmnopqrstuvwxyz" },
      state: "ok",
      now: { key: "k-pl-1-now", commit: "bb11cc22dd33ee44ff5566778899001122334455", tree: "t-pl-now", code: 0, ms: 63_200, at: ago(385), server: "north", last: "PASS_UNBROKEN_TOKEN_1234567890ABCDEFGHIJKLMNOPQRSTUVWXYZ", out: "media_proof_long_1" },
    }],
  }),
])

// 67-71. Agent questions: open choices, multi-part, answered (owner & God), secret, and unread.
put("question_choices", mkQuest({
  id: "q-question-choices",
  n: 67,
  title: "Add gentle reminders when a reading session ends",
  state: "working",
  hero: "lead-sable",
  at: ago(22),
  events: [
    { at: ago(22), what: "posted" },
    { at: ago(21), what: "leader", who: "lead-sable", server: "north", model: "atelier/quill:high" },
    { at: ago(18), what: "planned" },
    { at: ago(17), what: "go" },
    { at: ago(16), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(6), what: "asks", who: "task", n: 1, why: "How should reading reminders appear when a study session finishes?" },
  ],
  questions: [
    {
      id: "q-question-choices-q1",
      n: 1,
      who: "task",
      task: 1,
      thread: "th-qc-1",
      server: "north",
      at: ago(6),
      parts: [
        {
          text: "How should reading reminders appear when a study session finishes?",
          choices: [
            "Banner at the top of the page",
            "Quiet note in the God's conversation",
            "Both the banner and a short tone when sound is on",
          ],
        },
      ],
      about: "other",
      kind: "asked",
      state: "open",
    },
  ],
}), [
  mkTask({
    id: "q-question-choices-1",
    quest: "q-question-choices",
    n: 1,
    title: "Build study session reminder",
    plain: "Show a reminder when a study session reaches zero.",
    state: "running",
    run: { server: "north", thread: "th-qc-1", link: "", model: "atelier/spark:medium", started: ago(16) },
  }),
])

put("question_multi", mkQuest({
  id: "q-question-multi",
  n: 68,
  title: "Export reading notes with format and field choices",
  state: "planning",
  hero: "lead-kestrel",
  at: ago(14),
  leader: { server: "south", thread: "th-qm-l", link: "", model: "atelier/quill:high", started: ago(12) },
  events: [
    { at: ago(14), what: "posted" },
    { at: ago(12), what: "leader", who: "lead-kestrel", server: "south", model: "atelier/quill:high" },
    { at: ago(5), what: "asks", who: "leader", why: "Which export format should come first?" },
  ],
  questions: [
    {
      id: "q-question-multi-q1",
      n: 1,
      who: "leader",
      thread: "th-qm-l",
      server: "south",
      at: ago(5),
      parts: [
        { text: "Which export format should come first?", choices: ["Plain text", "Markdown", "PDF"] },
        { text: "Which fields should be included?", choices: ["Title", "Notes", "Dates"], multi: true },
      ],
      about: "other",
      kind: "asked",
      state: "open",
    },
  ],
}))

put("question_answered", mkQuest({
  id: "q-question-answered",
  n: 69,
  title: "Remember preferred reading sort order",
  state: "working",
  hero: "lead-bramble",
  at: ago(28),
  events: [
    { at: ago(28), what: "posted" },
    { at: ago(26), what: "leader", who: "lead-bramble", server: "north", model: "atelier/quill:high" },
    { at: ago(22), what: "planned" },
    { at: ago(21), what: "go" },
    { at: ago(20), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(10), what: "asks", who: "task", n: 1, why: "How should reading reminders appear when a study session finishes?" },
    { at: ago(4), what: "answered", who: "task", n: 1, why: "Banner at the top of the page" },
  ],
  questions: [
    {
      id: "q-question-answered-q1",
      n: 1,
      who: "task",
      task: 1,
      thread: "th-qa-1",
      server: "north",
      at: ago(10),
      parts: [
        {
          text: "How should reading reminders appear when a study session finishes?",
          choices: ["Banner at the top of the page", "Quiet note in the God's conversation"],
        },
      ],
      about: "other",
      kind: "asked",
      state: "answered",
      answer: "Banner at the top of the page",
      by: "owner",
      sent: true,
      ended: ago(4),
    },
    {
      id: "q-question-answered-q2",
      n: 2,
      who: "leader",
      thread: "th-qa-l",
      server: "north",
      at: ago(8),
      parts: [{ text: "Which default order should new lists use?", choices: ["Recent first", "Earliest first"] }],
      about: "other",
      kind: "asked",
      state: "answered",
      answer: "Recent first",
      by: "god",
      why: "Matches the workspace preference for recent-first lists.",
      sent: true,
      ended: ago(2),
    },
  ],
}), [
  mkTask({
    id: "q-question-answered-1",
    quest: "q-question-answered",
    n: 1,
    title: "Save reading list sort order",
    plain: "Persist the chosen list sort order across visits.",
    state: "running",
    run: { server: "north", thread: "th-qa-1", link: "", model: "atelier/spark:medium", started: ago(20) },
  }),
])

put("question_secret", mkQuest({
  id: "q-question-secret",
  n: 70,
  title: "Sync reading calendar with an external feed",
  state: "working",
  hero: "lead-vesper",
  at: ago(19),
  events: [
    { at: ago(19), what: "posted" },
    { at: ago(17), what: "leader", who: "lead-vesper", server: "north", model: "atelier/quill:high" },
    { at: ago(14), what: "planned" },
    { at: ago(13), what: "go" },
    { at: ago(12), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(4), what: "asks", who: "task", n: 1, why: "What is the webhook key for the calendar sync?" },
  ],
  questions: [
    {
      id: "q-question-secret-q1",
      n: 1,
      who: "task",
      task: 1,
      thread: "th-qs-1",
      server: "north",
      at: ago(4),
      parts: [
        {
          text: "What is the webhook key for the calendar sync?",
          choices: ["It is in the settings now", "Go on without it"],
        },
      ],
      about: "keys",
      kind: "asked",
      secret: true,
      state: "open",
    },
  ],
}), [
  mkTask({
    id: "q-question-secret-1",
    quest: "q-question-secret",
    n: 1,
    title: "Connect calendar feed",
    plain: "Read the calendar feed using the configured settings value.",
    state: "running",
    run: { server: "north", thread: "th-qs-1", link: "", model: "atelier/spark:medium", started: ago(12) },
  }),
])

put("question_unread", mkQuest({
  id: "q-question-unread",
  n: 71,
  title: "Verify keyboard focus across study card drawers",
  state: "judging",
  hero: "lead-sable",
  at: ago(25),
  judge: { server: "south", thread: "th-qu-j", link: "", model: "atelier/quill:high", started: ago(8) },
  events: [
    { at: ago(25), what: "posted" },
    { at: ago(23), what: "leader", who: "lead-sable", server: "north", model: "atelier/quill:high" },
    { at: ago(20), what: "planned" },
    { at: ago(19), what: "go" },
    { at: ago(18), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: ago(9), what: "done", n: 1, server: "north" },
    { at: ago(8), what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
    { at: ago(3), what: "asks", who: "judge", why: "The Angel waits for an answer that Ichor cannot read. You can try again." },
  ],
  questions: [
    {
      id: "q-question-unread-q1",
      n: 1,
      who: "judge",
      thread: "th-qu-j",
      server: "south",
      at: ago(3),
      parts: [
        {
          text: "The Angel waits for an answer that Ichor cannot read. You can try again.",
          choices: ["Try again"],
        },
      ],
      about: "unknown",
      kind: "unread",
      state: "open",
    },
  ],
}), [
  mkTask({
    id: "q-question-unread-1",
    quest: "q-question-unread",
    n: 1,
    title: "Keep focus inside drawer",
    plain: "Return focus to the drawer trigger on Escape.",
    result: "Focus returns to the drawer trigger cleanly.",
    state: "done",
    run: { server: "north", thread: "th-qu-1", link: "", model: "atelier/spark:medium", started: ago(18), ended: ago(9) },
  }),
])

export const byKey: Readonly<Record<string, Quest>> = map
export const quests: Quest[] = Object.values(map)
export const tasks: Task[] = allTasks

const questTitleByN = new Map(quests.map(q => [q.n, q.title]))
export const titleOf = (n: number): string | undefined => questTitleByN.get(n)
