/** Keep schedule wording independent of server-only owner projections. */
import type { Move } from "./move.ts"

export const move: Move = {
  from: "src/owner-view.ts",
  stay: ["INTERNAL_PROVENANCE_KEYS", "stripInternalProvenance", "ownerMessage", "forOwnerApi", "stripRun", "forOwner"],
  to: {
    "src/engine-text.ts": {
      what: "Engine wording shared by the server and the schedules page.",
      names: ["LEGACY_ENGINE_RE", "scrubEngineText"],
    },
  },
}
