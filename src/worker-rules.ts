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
    for: "Default for bounded edits with a clear contract. Write code and focused tests. Give separate files to parallel builders.",
    examples: [
      "Show a single count for resolved quest problems", "Add empty and loading states to a list",
      "Write fixtures for mixed open and cleared problems", "Format elapsed times in a helper",
      "Render a recommended answer beside its option", "Add labels to the map progress icons",
      "Test that a completed quest stays out of the active list", "Link a proof result to its task",
    ],
  },
  {
    id: "interface", name: "Helium · interface work", model: workerModels.helium,
    for: "Implement responsive layouts, interactions, focus, keyboard access and visual refinements using existing components.",
    examples: [
      "Keep the map controls within thumb reach on phones", "Open New routine in a dialog and return focus on close",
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
      "Record frame times as the city map grows", "Benchmark cold and warm worker startup separately",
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

export const workerGuidance = "Opus 5.6 orchestrates and plans. For each task choose one allowed Teach rule. Use Flash for routine code, Helium for UI implementation, Neon for benchmark code and Astra for difficult or sensitive changes. For example, plan a History redesign with Helium on layout, Flash on formatting, Neon on timing, and Astra on recovery. Define interfaces up front. Keep independent edits parallel. Angels verify with Flash only."
