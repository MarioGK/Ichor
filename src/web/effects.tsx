/** Quest effects entry point: connects live moments & unseen deliveries to the stage, and renders <Feast />. */
import { Button } from "./game/kit.tsx"
import { useSyncExternalStore } from "react"
import type { Quest } from "../types.ts"
import { feel, feelStats, resetFeelStats, vibrate, vibrateMoment } from "./effects/feel.ts"
import { met, metMoment } from "./effects/met.ts"
import { prefs, reducedMotion, savePrefs, subscribePrefs } from "./effects/prefs.ts"
import { audioState, noteUserGesture, playMomentSound, playMoveSound, playPreviewSound, renderOfflineMoveSound, renderOfflineSound, resetAudioCounters } from "./effects/sound.ts"
import { playWhenBack } from "./effects/back.ts"
import { announceQuiet, dismissOffer, feastUiSnapshot, subscribeFeastUi } from "./effects/say.ts"
import { MOMENTS, MOVE_FEELS, wordsFor, type MomentDetail, type MomentName, type MoveFeel, type Prefs, type Strength } from "./effects/types.ts"
import { currentFeast, onFeastUpdate, onHello, onMoment, order, questsHeard } from "./live.ts"

export {
  feel,
  feelStats,
  MOMENTS,
  MOVE_FEELS,
  noteUserGesture,
  playMomentSound,
  playMoveSound,
  playPreviewSound,
  prefs,
  renderOfflineMoveSound,
  renderOfflineSound,
  resetAudioCounters,
  resetFeelStats,
  savePrefs,
  subscribePrefs,
  vibrate,
  vibrateMoment,
}
export type { MomentDetail, MomentName, MoveFeel, Prefs, Strength }

// --- The stage, with all its pictures, comes when it is first needed ---

type Stage = typeof import("./effects/stage.ts")
let stage: Stage | undefined, coming: Promise<void> | undefined
/** Fetches the stage. Asked for quietly soon after the first page stands, so that the first moment does not wait. */
export function loadStage(): Promise<void> {
  // A failed try is forgotten: after a new version, or without a connection, the next moment asks again.
  return coming ??= import("./effects/stage.ts").then(s => { stage = s }, () => { coming = undefined })
}

/** Plays a moment where its quest is seen. */
export function triggerMoment(m: MomentDetail) {
  if (stage) return stage.triggerMoment(m)
  if (document.hidden) return metMoment(m.name, "hidden")
  void loadStage().then(() => stage?.triggerMoment(m))
}

// --- Unseen deliveries & live moment wiring ---

type PendingDelivery = { id: string; project?: string; n?: number; title?: string; ended?: number }

let pendingDeliveries: PendingDelivery[] = []
let localFeast = -1
const bloomedIds = new Set<string>()

function addPending(item: PendingDelivery) {
  if (bloomedIds.has(item.id)) return
  const i = pendingDeliveries.findIndex(d => d.id === item.id)
  if (i >= 0) pendingDeliveries[i] = item
  else pendingDeliveries.push(item)
}

function flushDeliveries(past = false) {
  if (document.hidden || !pendingDeliveries.length) return
  const f = currentFeast()
  const cutoff = Math.max(f ?? -1, localFeast)
  const list = pendingDeliveries.filter(
    d => !bloomedIds.has(d.id) && (typeof d.ended !== "number" || d.ended > cutoff),
  )
  pendingDeliveries = []
  if (!list.length) return

  list.sort((a, b) => (b.ended ?? 0) - (a.ended ?? 0))
  for (const d of list) bloomedIds.add(d.id)
  const newestEnded = list.reduce((m, d) => Math.max(m, d.ended ?? 0), 0)
  if (newestEnded > 0) {
    localFeast = Math.max(localFeast, newestEnded)
    order("feast", { at: newestEnded })
  }
  const primary = list[0]!
  const detail: MomentDetail = {
    name: "delivered",
    questId: primary.id,
    project: primary.project,
    questIds: list.map(d => d.id),
    questN: primary.n,
    questTitle: primary.title,
    ended: newestEnded || primary.ended,
    count: list.length,
    delivery: true,
  }
  // What went live while nobody looked lives in the "Since you left" card on All Gods (no delivery toast).
  if (past) {
    for (const _ of list) metMoment("delivered", "hidden")
    return
  }
  if (reducedMotion()) {
    for (const _ of list) metMoment("delivered", "off")
    announceQuiet(wordsFor(detail))
    return
  }
  triggerMoment(detail)
}

onHello(({ reconnect, feast, delivered, newlyDelivered }) => {
  if (typeof feast === "number" && feast > localFeast) localFeast = feast
  const newestEnded = delivered.reduce((m, q) => Math.max(m, q.ended ?? 0), 0)

  // First time for this user (feast is undefined): record newest ended (or 0) and play nothing.
  if (feast === undefined) {
    localFeast = Math.max(localFeast, newestEnded)
    order("feast", { at: newestEnded })
    return
  }

  const cutoff = Math.max(feast, localFeast)
  const unseen = delivered.filter(
    (q: Quest) => typeof q.ended === "number" && q.ended > cutoff && !bloomedIds.has(q.id),
  )
  for (const q of unseen) addPending({ id: q.id, project: q.project, n: q.n, title: q.title, ended: q.ended })

  if (reconnect) {
    for (const q of newlyDelivered) {
      if (!bloomedIds.has(q.id) && (typeof q.ended !== "number" || q.ended > cutoff)) {
        addPending({ id: q.id, project: q.project, n: q.n, title: q.title, ended: q.ended })
      }
    }
  }
  flushDeliveries(true)
})

onFeastUpdate(feast => {
  if (feast > localFeast) localFeast = feast
  if (pendingDeliveries.length) {
    pendingDeliveries = pendingDeliveries.filter(d => typeof d.ended !== "number" || d.ended > localFeast)
  }
})

onMoment((m: MomentDetail) => {
  if (m.name === "delivered") {
    const id = m.questId ?? `delivery-${Date.now()}`
    const f = currentFeast()
    const cutoff = Math.max(f ?? -1, localFeast)
    if (bloomedIds.has(id)) return
    if (typeof m.ended === "number" && m.ended <= cutoff) return
    addPending({ id, project: m.project, n: m.questN, title: m.questTitle, ended: m.ended })
    flushDeliveries()
    return
  }
  triggerMoment(m)
})

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && pendingDeliveries.length) flushDeliveries(true)
  })
}

if (typeof document !== "undefined") {
  playWhenBack(questsHeard)
  const first = onHello(() => { first(); setTimeout(() => { if (prefs().strength !== "none") void loadStage() }, 4000) })
}

// Read-only diagnostic helper on window for automated verification (no listeners or resources held).
declare global {
  interface Window {
    __ichorEffects?: {
      status: Stage["engineStatus"]
      renderOffline: typeof renderOfflineSound
      renderOfflineMove: typeof renderOfflineMoveSound
      feelStats: typeof feelStats
      met: typeof met
      resetStats: () => void
    }
  }
}
if (typeof window !== "undefined") {
  window.__ichorEffects = {
    status: () => stage?.engineStatus() ?? { playing: "", queued: 0, audio: audioState(), played: [] },
    renderOffline: renderOfflineSound,
    renderOfflineMove: renderOfflineMoveSound,
    feelStats,
    met,
    resetStats: () => {
      resetAudioCounters()
      resetFeelStats()
    },
  }
}

/** Placed by app.tsx: renders the status fallback when strength is "none" and the one-time sound offer. */
export function Feast() {
  const ui = useSyncExternalStore(subscribeFeastUi, feastUiSnapshot)
  return (
    <>
      <div className="effect-live-status" role="status" aria-live="polite" aria-atomic="true">
        {ui.status?.text ?? ""}
      </div>
      {ui.offer && (
        <aside className="effect-offer" aria-label="Sound for quest effects">
          <p>Hear a deep sound when quests move?<small>You find it again under Settings, Look and sound.</small></p>
          <div className="orders">
            <Button kind="main" feelKind={false}
              type="button"
              className="go"
              onClick={() => {
                noteUserGesture()
                dismissOffer(true)
                playPreviewSound("taken")
              }}
            >
              Sound on
            </Button>
            <Button kind="quiet" feelKind={false}
              type="button"
              className="quiet"
              onClick={() => {
                dismissOffer(false)
              }}
            >
              Not now
            </Button>
          </div>
        </aside>
      )}
    </>
  )
}
