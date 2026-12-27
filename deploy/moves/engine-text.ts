import type { Move } from "./move.ts"

/** Keep browser schedule text independent of server-only answer verification. */
export const move: Move = {
  from: "src/owner-view.ts",
  stay: ["INTERNAL_PROVENANCE_KEYS", "stripInternalProvenance", "forOwnerApi", "stripRun", "forOwner"],
  to: {
    "src/engine-text.ts": {
      what: "Engine wording shared with browser schedules.",
      names: ["LEGACY_ENGINE_RE", "scrubEngineText"],
    },
  },
}
