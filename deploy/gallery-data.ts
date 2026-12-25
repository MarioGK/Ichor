/** Made-up QuestGlance and GodGlance fixtures for the UI kit gallery and tests. */
import type { GodGlance, QuestGlance, Tone } from "../src/web/game/types.ts"

export const BASE_NOW = 1766670000000

export const ALL_TONES: readonly Tone[] = ["run", "you", "wait", "done", "bad", "calm"] as const

export const sampleQuests: readonly QuestGlance[] = [
  {
    id: "q-judge",
    n: 14,
    title: "Long essay table of contents",
    gets: "Long articles get a sticky table of contents that jumps to any heading in one tap.",
    tone: "run",
    state: "Angel, round 2",
    eta: { low: 4, high: 8, mid: 6, at: BASE_NOW + 6 * 60e3, why: "2 of 3 Angel wounds repaired; 1 waits on your choice." },
    now: [
      { key: "d1", who: "Sable", sigil: 1, kind: "builder", does: "Repairing mobile drawer focus return", since: BASE_NOW - 142_000, model: "atelier/quill:high", server: "forge-2" },
      { key: "d2", who: "Bramble", sigil: 7, kind: "judge", does: "Re-checking 6-column print layout", since: BASE_NOW - 58_000, model: "atelier/quill:high", server: "forge-1" },
    ],
    left: [
      { key: "l1", text: "Guard Escape focus return in mobile drawer", state: "now", ms: 142_000 },
      { key: "l2", text: "Choose how copied shared links keep H1/H2 headings", state: "repair", proof: "Awaiting owner pick on problem 3." },
      { key: "l3", text: "Run final 360px and 390px print preview check", state: "next" },
      { key: "l4", text: "Put live on lantern.example.invalid", state: "next" },
    ],
    done: [
      { key: "dn1", text: "Build sticky heading rail on desktop and jump sheet on phone", state: "done", ms: 420_000, proof: "Verified at 360, 390 and 1440 px." },
      { key: "dn2", text: "Repair wide table print clipping past page 1", state: "done", ms: 188_000, proof: "Commit 8f31a2 passed print preview." },
      { key: "dn3", text: "Add keyboard shortcuts j/k for section jumps", state: "done", ms: 94_000, proof: "Tested with Tab, j, k and Escape." },
    ],
    you: {
      text: "Copied links drop H1/H2 headings when pasted. Pick what Lantern should do.",
      moves: [
        { id: "keep-h", say: "Keep headings", tip: "Preserves H1 and H2 formatting when readers paste shared links.", main: true },
        { id: "plain", say: "Use plain text", tip: "Strips heading markup so pasted links match surrounding text." },
        { id: "stop", say: "Stop quest", tip: "Stops work on this quest and discards unfinished changes.", asksFirst: true },
      ],
    },
    why: "Round 2 found 3 wounds: 1 repaired, 1 being repaired now, 1 needs your answer.",
    progress: 0.62,
    stats: [
      { key: "round", name: "Round", value: "2", tip: "Second Angel trial round.", tone: "run" },
      { key: "parts", name: "Parts", value: "3 / 7", tip: "Three steps verified, four remaining." },
      { key: "agents", name: "Agents", value: "2 live", tip: "Sable (builder) and Bramble (judge) are active.", tone: "run" },
      { key: "model", name: "Model", value: "quill:high", tip: "Primary leader model for this quest." },
      { key: "server", name: "Server", value: "forge-2", tip: "Dedicated build worker with warm cache." },
      { key: "tests", name: "Checks", value: "18 / 19", tip: "18 checks passing; 1 mobile focus test in repair.", tone: "you" },
      { key: "diff", name: "Changes", value: "+312 -44", tip: "Lines changed across 5 files." },
    ],
  },
  {
    id: "q-building",
    n: 17,
    title: "Weekly reading progress",
    gets: "Readers see minutes read each day this week without opening a separate settings screen.",
    tone: "run",
    state: "Being built",
    eta: { low: 11, high: 16, at: BASE_NOW + 13 * 60e3 },
    now: [
      { key: "b1", who: "Cinder", sigil: 14, kind: "builder", does: "Drawing 7-day bar strip with tabular minutes", since: BASE_NOW - 215_000, model: "atelier/spark:med", server: "forge-3" },
    ],
    left: [
      { key: "bl1", text: "Render 7-day reading streak strip at 360px", state: "now", ms: 215_000 },
      { key: "bl2", text: "Persist local reading minutes offline", state: "next" },
      { key: "bl3", text: "Verify contrast in light and dark themes", state: "next" },
    ],
    done: [
      { key: "bd1", text: "Plan approved by owner", state: "done", ms: 42_000 },
      { key: "bd2", text: "Aggregate daily reading sessions in local store", state: "done", ms: 260_000, proof: "Zero-allocation rollup tested on 10k sessions." },
    ],
    progress: 0.45,
    stats: [
      { key: "round", name: "Round", value: "1", tip: "First build pass before Angel." },
      { key: "parts", name: "Parts", value: "2 / 5", tip: "Two of five parts finished." },
      { key: "agents", name: "Agents", value: "1 live", tip: "Cinder is building now.", tone: "run" },
      { key: "tests", name: "Checks", value: "11 / 11", tip: "All unit checks passing so far.", tone: "done" },
    ],
  },
  {
    id: "q-wait",
    n: 19,
    title: "Offline full-text highlight search",
    gets: "Search across every saved highlight even on a flight with no connection.",
    tone: "wait",
    state: "Waiting on #17",
    eta: { low: 22, high: 34, at: BASE_NOW + 28 * 60e3, why: "Starts automatically once Weekly reading progress lands." },
    now: [],
    left: [
      { key: "wl1", text: "Index saved highlights in IndexedDB on save", state: "next" },
      { key: "wl2", text: "Add instant keyboard search sheet", state: "next" },
    ],
    done: [
      { key: "wd1", text: "Plan drafted and verified", state: "done", ms: 65_000 },
    ],
    why: "Queued behind Quest #17 so both do not touch the local reading store at once.",
    progress: 0.2,
    stats: [
      { key: "parts", name: "Parts", value: "1 / 3", tip: "Plan ready; 2 build parts queued." },
      { key: "server", name: "Server", value: "Standby", tip: "Will take the next free forge node.", tone: "wait" },
    ],
  },
  {
    id: "q-done",
    n: 12,
    title: "Print-ready shared notes",
    gets: "Shared reading notes now print cleanly on A4 and Letter without clipping wide tables.",
    tone: "done",
    state: "Live",
    now: [],
    left: [],
    done: [
      { key: "d1", text: "Add print stylesheet for A4 and Letter margins", state: "done", ms: 190_000, proof: "Verified in PDF print preview." },
      { key: "d2", text: "Keep headings with following paragraph across page breaks", state: "done", ms: 140_000, proof: "Tested on 14-page essay." },
      { key: "d3", text: "Angel passed at the first try", state: "done", ms: 210_000, proof: "0 wounds across 12 checks." },
    ],
    progress: 1,
    stats: [
      { key: "round", name: "Round", value: "1st try", tip: "Passed Angel on the very first round.", tone: "done" },
      { key: "parts", name: "Parts", value: "3 / 3", tip: "All parts live in production." },
      { key: "tests", name: "Checks", value: "24 / 24", tip: "All automated and visual checks passed.", tone: "done" },
      { key: "diff", name: "Changes", value: "+184 -19", tip: "Small, focused patch." },
    ],
  },
  {
    id: "q-bad",
    n: 16,
    title: "Cross-tab bookmark sync",
    gets: "Bookmarks added in one browser tab show up in every other open tab immediately.",
    tone: "bad",
    state: "Stuck · needs you",
    now: [],
    left: [
      { key: "s1", text: "Resolve offline edit conflict rule", state: "repair" },
      { key: "s2", text: "Re-run multi-tab broadcast test", state: "next" },
    ],
    done: [
      { key: "sd1", text: "Wire BroadcastChannel listener across tabs", state: "done", ms: 160_000 },
    ],
    you: {
      text: "Two tabs edited the same bookmark while offline. Choose which edit wins.",
      moves: [
        { id: "newest", say: "Keep newest", tip: "Uses the latest timestamp when tabs reconnect.", main: true },
        { id: "both", say: "Keep both", tip: "Saves both versions so nothing is overwritten." },
      ],
    },
    why: "Kestrel paused because overwriting offline edits could lose notes.",
    progress: 0.35,
    stats: [
      { key: "round", name: "Round", value: "1", tip: "Paused before Angel." },
      { key: "tests", name: "Checks", value: "4 / 5", tip: "Conflict resolution test awaits policy choice.", tone: "bad" },
    ],
  },
  {
    id: "q-calm",
    n: 9,
    title: "One-hand font size dial",
    gets: "Adjust reading text size with one thumb from the bottom bar without leaving the article.",
    tone: "calm",
    state: "Plan ready",
    now: [],
    left: [
      { key: "c1", text: "Add stepped font-size control in bottom thumb bar", state: "next" },
      { key: "c2", text: "Remember chosen size per device", state: "next" },
    ],
    done: [],
    progress: 0.08,
    stats: [
      { key: "parts", name: "Parts", value: "0 / 2", tip: "Ready to start when you press Go." },
      { key: "model", name: "Model", value: "spark:med", tip: "Assigned leader model." },
    ],
  },
]

export const longWordQuest: QuestGlance = {
  id: "q-long",
  n: 88,
  title: "SupercalifragilisticexpialidociousSynchronizationProtocolOverUnreliableSatelliteLinksWithoutTruncationArtifacts",
  gets: "Handles ridiculously_long_unbreakable_identifiers_0x9f8a7b6c5d4e3f2a1b0c9d8e7f6a5b4c and wraps cleanly at 360px without sideways scrolling.",
  tone: "run",
  state: "Being built",
  eta: { low: 3, high: 5, at: BASE_NOW + 4 * 60e3 },
  now: [
    {
      key: "lw1",
      who: "ArchivistOfTheLongUnbrokenNameProtocol",
      sigil: 22,
      kind: "checker",
      does: "Verifying_zero_horizontal_overflow_across_360px_viewport_widths_with_very_long_tokens",
      since: BASE_NOW - 73_000,
      model: "atelier/ultralong-model-identifier-v99:high",
      server: "eu-central-forge-worker-node-0042.internal",
    },
  ],
  left: [
    { key: "lwl1", text: "Verify_overflow_wrap_anywhere_on_unbroken_token_sequences_without_expanding_grid_tracks", state: "now", ms: 73_000 },
  ],
  done: [
    { key: "lwd1", text: "Completed_initial_token_wrapping_verification_pass_for_narrow_mobile_screens", state: "done", ms: 55_000 },
  ],
  progress: 0.5,
  stats: [
    { key: "id", name: "Identifier", value: "0x9f8a7b6c5d4e3f2a1b0c", tip: "Long cryptographic digest should wrap cleanly inside its tile." },
    { key: "host", name: "Host", value: "forge-worker-0042.lan", tip: "Worker hostname." },
  ],
}

export const sampleGods: readonly GodGlance[] = [
  {
    id: "god-lantern",
    name: "Lantern",
    tone: "you",
    line: "2 quests are being built, 2 need you, 1 went live today.",
    you: [sampleQuests[0]!, sampleQuests[4]!],
    running: [sampleQuests[0]!, sampleQuests[1]!],
    waiting: [sampleQuests[2]!],
    lately: [sampleQuests[3]!],
    stats: [
      { key: "streak", name: "Streak", value: "4 first-try", tip: "Four consecutive quests passed Angel on round 1.", tone: "done" },
      { key: "heroes", name: "Heroes", value: "6 active", tip: "Six lasting heroes assigned to Lantern." },
      { key: "median", name: "Median", value: "14 min", tip: "Median time from Go to Live over the last 10 quests." },
      { key: "server", name: "Nodes", value: "3 / 3 up", tip: "All build nodes healthy.", tone: "done" },
    ],
  },
  {
    id: "god-hearth",
    name: "Hearth",
    tone: "run",
    line: "1 quest is being built, nothing needs you right now.",
    you: [],
    running: [sampleQuests[1]!],
    waiting: [],
    lately: [sampleQuests[3]!],
    stats: [
      { key: "streak", name: "Streak", value: "2 first-try", tip: "Two consecutive first-try passes." },
      { key: "median", name: "Median", value: "19 min", tip: "Median time from Go to Live." },
    ],
  },
]

/** Deterministic 60-quest generator for the 4x CPU throttle >= 55 fps stress view. */
export function makeStressQuests(count = 60): QuestGlance[] {
  const tones: Tone[] = ["run", "you", "wait", "done", "bad", "calm"]
  const states: Record<Tone, string> = {
    run: "Being built",
    you: "Needs you",
    wait: "Queued",
    done: "Live",
    bad: "Stuck",
    calm: "Plan ready",
  }
  const titles = [
    "Offline highlight search",
    "Sticky heading jump rail",
    "One-hand font size dial",
    "Print-ready shared notes",
    "Cross-tab bookmark sync",
    "Weekly reading progress",
    "Dark mode contrast audit",
    "Keyboard shortcut sheet",
    "Saved article export",
    "Instant cache warmup",
  ]
  const out: QuestGlance[] = []
  for (let i = 0; i < count; i++) {
    const tone = tones[i % tones.length]!
    const n = 100 + i
    const total = 5
    const doneN = tone === "done" ? 5 : tone === "calm" ? 0 : (i % 4) + 1
    const prog = doneN / total
    out.push({
      id: `stress-${i + 1}`,
      n,
      title: `${titles[i % titles.length]} (${i + 1})`,
      gets: `Delivers focused improvement #${i + 1} with instant feedback and clean phone layout.`,
      tone,
      state: states[tone],
      eta: tone === "done" || tone === "calm" ? undefined : { low: 4 + (i % 9), high: 8 + (i % 12), at: BASE_NOW + (6 + (i % 10)) * 60e3 },
      now: tone === "run"
        ? [{ key: `sn-${i}`, who: i % 2 === 0 ? "Sable" : "Cinder", sigil: (i % 24) + 1, kind: "builder", does: "Building verified component", since: BASE_NOW - (45 + i * 7) * 1000 }]
        : [],
      left: Array.from({ length: total - doneN }, (_, k) => ({
        key: `sl-${i}-${k}`,
        text: k === 0 ? "Finish check and ship" : `Step ${doneN + k + 1}`,
        state: k === 0 && tone === "run" ? "now" : k === 0 && tone === "bad" ? "repair" : "next",
      })),
      done: Array.from({ length: doneN }, (_, k) => ({
        key: `sd-${i}-${k}`,
        text: `Completed step ${k + 1}`,
        state: "done",
        ms: 38_000,
      })),
      you: tone === "you"
        ? { text: "Press Go to launch this quest.", moves: [{ id: "go", say: "Go", tip: "Starts building immediately.", main: true }] }
        : undefined,
      progress: prog,
      stats: [
        { key: "parts", name: "Parts", value: `${doneN}/${total}`, tip: "Finished parts." },
        { key: "round", name: "Round", value: String((i % 2) + 1), tip: "Angel round." },
      ],
    })
  }
  return out
}
