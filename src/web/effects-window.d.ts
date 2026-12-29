/** Ambient Window type for src/web/effects.tsx, kept in its own .d.ts so edits to effects.tsx do not mark affectsGlobalScope across the program. */
import type { feelStats } from "./effects/feel.ts"
import type { met } from "./effects/met.ts"
import type { renderOfflineMoveSound, renderOfflineSound } from "./effects/sound-lazy.ts"
import type { engineStatus } from "./effects/stage.ts"

declare global {
  interface Window {
    __ichorEffects?: {
      readonly stageReady: boolean
      status: typeof engineStatus
      renderOffline: typeof renderOfflineSound
      renderOfflineMove: typeof renderOfflineMoveSound
      feelStats: typeof feelStats
      met: typeof met
      resetStats: () => void
    }
  }
}
