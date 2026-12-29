/** Ambient Window type for deploy/gallery-app.tsx, kept in its own .d.ts so edits to gallery-app.tsx do not mark affectsGlobalScope across the program. */
import type { feel, feelStats } from "../src/web/effects/feel.ts"
import type { prefs, savePrefs } from "../src/web/effects/prefs.ts"
import type { audioState, renderOfflineMoveSound, renderOfflineSound } from "../src/web/effects/sound.ts"
import type { engineStatus, sampleMoment, triggerMoment } from "../src/web/effects/stage.ts"

declare global {
  interface Window {
    __kitGallery?: {
      prefs: typeof prefs
      savePrefs: typeof savePrefs
      feel: typeof feel
      triggerMoment: typeof triggerMoment
      sampleMoment: typeof sampleMoment
      audioState: typeof audioState
      engineStatus: typeof engineStatus
      feelStats: typeof feelStats
      resetStats: () => void
      renderOfflineSound: typeof renderOfflineSound
      renderOfflineMoveSound: typeof renderOfflineMoveSound
      setTab: (id: string) => void
      setTheme: (t: "dark" | "light") => void
      setRealN: (n: number) => void
      realLoaded: () => boolean
    }
  }
}
