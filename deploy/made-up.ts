/**
 * Made-up workspace, leaders, quests and tasks covering every quest state, wait, pause,
 * retry reason and stuck reason, plus long titles and legacy quests.
 * Exports data only for checks and screenshots; runs nothing by itself.
 */
import type { Happened, Leader, Project, Quest, QuestState, StuckCause, Task } from "../src/types.ts"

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
  mkTask({ id: "q-wr-2", quest: "q-working-repair", n: 2, title: "Repair what the judge found", plain: "Clear the bookmark badge in other tabs when an item is removed.", role: "repair", state: "running", run: { server: "north", thread: "th-wr-2", link: "", model: "atelier/spark:medium", started: ago(15) } }),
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
  ["paused_judging", 40, "judging", "judging"],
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
  ["answer", 50, "Add spellcheck hint on titles", "The judge gave no verdict with proof"],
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

export const byKey: Readonly<Record<string, Quest>> = map
export const quests: Quest[] = Object.values(map)
export const tasks: Task[] = allTasks

const questTitleByN = new Map(quests.map(q => [q.n, q.title]))
export const titleOf = (n: number): string | undefined => questTitleByN.get(n)
