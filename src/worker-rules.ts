/** Owner-selected examples for Ichor's Teach models cards. These do not replace other workspaces' settings. */
import { FLASH_ANGEL } from "./model-sets.ts"
import type { TeachRule } from "./types.ts"

export const workerModels = {
  flash: FLASH_ANGEL,
  helium: "antigravity/gemini-helium:medium",
  neon: "antigravity/gemini-4-neon:medium",
  astra: "codex/gpt-6.3-astra:medium",
  opus: "claudeAgent/claude-opus-5-6:medium",
}

export const workerRules: TeachRule[] = [
  {
    id: "implementation", name: "Flash · routine code", model: workerModels.flash,
    for: "Prefer for scoped read-only research, independent small edits, separate test or fixture writers, and text-only evidence or doc updates in multi-task quests with disjoint files. Name exact files. CLI Proxy tool outputs must be text only.",
    examples: [
      "Trace callers of formatDuration in src/format.ts without editing", "Summarize edge cases from the parser tests",
      "Write fixtures for mixed open and cleared problems", "Document the proof command and expected exit in docs/format.md",
      "Handle zero seconds in src/format.ts", "Add boundary cases in tests/format.test.ts",
      "Test that a completed quest stays out of the active list", "Link a proof result to its task",
    ],
  },
  {
    id: "interface", name: "Helium · interface work", model: workerModels.helium,
    for: "Implement responsive layouts, interactions, focus, keyboard access and visual refinements using existing components.",
    examples: [
      "Keep the chat controls within thumb reach on phones", "Open New routine in a dialog and return focus on close",
      "Add a keyboard shortcut to jump to Single quests", "Fix a clipped header at 360 pixels",
      "Remove the extra background around Send and Mic", "Add a Back control to Settings",
      "Keep the main proof verdict visible above collapsed details", "Make city level animations respect reduced motion",
    ],
  },
  {
    id: "benchmarks", name: "Neon · benchmarks", model: workerModels.neon,
    for: "Design and implement repeatable benchmarks and performance instrumentation. Compare identical workloads, report medians, and separate simulated from live results.",
    examples: [
      "Benchmark six parallel edits against a serialized plan", "Measure time from chat submission to live confirmation",
      "Compare token counts for identical Angel reviews", "Measure the slowest proof command across three runs",
      "Record frame times as the quest list grows", "Benchmark cold and warm worker startup separately",
      "Measure the cost of retrying one failed task", "Report median and tail latency for loading History",
    ],
  },
  {
    id: "difficult", name: "Astra · difficult tasks", model: workerModels.astra,
    for: "Handle difficult bugs, shared invariants, permissions, persistence, deployment, costly mistakes, and repeated repair failures.",
    examples: [
      "Prevent duplicate quests across concurrent restarts", "Recover a partially completed deployment without losing work",
      "Preserve unsaved editor changes during reconnect", "Fix a race between cancellation and a worker finishing",
      "Prevent a member from seeing owner-only questions", "Keep scheduled runs idempotent across time zone changes",
      "Fix a cross-server lock deadlock", "Repair a regression that survived a first fix",
    ],
  },
  {
    id: "everyday", name: "Flash · small quests", model: workerModels.flash,
    for: "One small, safe edit that the God can send directly to a single builder without a Leader.",
    examples: [
      "Shorten a confusing heading", "Fix a typo in a tooltip", "Correct a documentation link",
      "Wrap a long project name", "Rename a button", "Adjust the padding on a single card",
    ],
  },
]

export const routineGuidance = `Prefer OpenCode DeepSeek V4.1 Flash when allowed and available for safe routine tasks within normal multi-task quests. Partition genuinely independent small edits, separate test or fixture writers, text-only evidence or doc updates, and scoped read-only research into parallel tasks with "after":[] and disjoint files instead of serializing unrelated work. Avoid artificial splits, unnecessary "after" chains and concurrent edits to the same file; keep a single integration and compile step via Ichor. Use scouts for scoped read-only research and builders for focused edits and writing tests. For these tasks choose the allowed routine Flash card even if its examples mention only code. If none fits, leave the rule empty for automatic dispatch. Respect explicit choices and account routes. CLI Proxy Flash accepts text-only tool outputs. Assign screenshot inspection, images, audio, video or other non-text results to an authorized capable worker. Use permitted specialist cards for UI implementation (Helium), benchmarks (Neon) and difficult or sensitive changes (Astra). Keep the usual independent Angel review. Only a quest marked small by the God can use the owner's everyday DeepSeek choice.`

export const workerGuidance = `The assigned Leader orchestrates and plans. ${routineGuidance} Define interfaces up front, list exact files for edits and keep independent work parallel with single integration. For History, use parallel Flash tasks for tracing formatters, small helper edits, regression test writers and text-only evidence updates, Helium for layout, Neon for timing and Astra for recovery. A separate Flash Angel verifies the combined result.`
