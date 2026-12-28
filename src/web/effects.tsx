/** Quest effects entry point: connects live moments & unseen deliveries to the stage, and renders <Feast />. */
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react"
import { Button } from "./game/kit.tsx"
import type { Quest } from "../types.ts"
import { feel, feelStats, resetFeelStats, vibrate, vibrateMoment } from "./effects/feel.ts"
import { met, metMoment } from "./effects/met.ts"
import { prefs, reducedMotion, savePrefs, subscribePrefs } from "./effects/prefs.ts"
import { soundEligible, audioState, noteUserGesture, playMomentSound, playMoveSound, playPreviewSound, renderOfflineMoveSound, renderOfflineSound, resetAudioCounters } from "./effects/sound.ts"
import { captionMoment, mountCaptions } from "./effects/caption-queue.ts"
import { captureChatDeparture } from "./effects/impact-departure.ts"
import { createReplay } from "./effects/replay.ts"
import { claimNews, playWhenBack } from "./effects/back.ts"
import { announceQuiet, dismissOffer, feastUiSnapshot, subscribeFeastUi } from "./effects/say.ts"
import { MOMENTS, MOVE_FEELS, wordsFor, type MomentDetail, type MomentName, type MoveFeel, type Prefs, type Strength } from "./effects/types.ts"
import { currentFeast, liveSnapshot, onFeastUpdate, onHello, onMoment, order, questsHeard } from "./live.ts"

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
  return coming ??= import("./effects/stage.ts").then(s => {
    stage = s
    if (loading.length || replay.pending()) {
      if (foreground()) resumeEffects()
      else pauseEffects()
    }
  }, () => {
    coming = undefined
    for (const m of loading.splice(0)) captionMoment(m)
  })
}

let away = false
const foreground = () => !away && !document.hidden && document.hasFocus()
const loading: MomentDetail[] = []

function replayDelivery(m: MomentDetail) {
  return pendingDeliveries.find(d => d.replaying && d.id === m.questId)
}

const replay = createReplay(m => {
  if (!stage || !foreground() || !stage.playReplay(m)) return false
  const d = m.delivery && replayDelivery(m)
  if (d) {
    pendingDeliveries = pendingDeliveries.filter(item => item !== d)
    markSeen([d])
  }
  queueMicrotask(flushDeliveries)
  return true
}, () => !!stage && foreground(), m => {
  if (!m.delivery) return false
  const d = replayDelivery(m)
  // A foreground batch was already acknowledged before stage lookup.
  if (!d) return !m.questId || !bloomedIds.has(m.questId)
  if (!unseen(d, localFeast)) {
    pendingDeliveries = pendingDeliveries.filter(item => item !== d)
    return true
  }
  return false
})

function remember(m: MomentDetail) {
  if (m.questId) claimNews(m.questId, !!m.delivery)
  replay.push({ ...m, silent: true })
}

function pauseEffects() {
  away = true
  replay.pause()
  const waiting = stage?.takeWaiting() ?? []
  stage?.cancelActive("foreground-pause")
  for (const m of [...waiting, ...loading.splice(0)]) {
    remember(m)
  }
  for (const d of pendingDeliveries) {
    d.silent = true
    if (!d.past && !d.replaying) queueDelivery(d)
    d.past = true
  }
}

function resumeEffects() {
  if (document.hidden || !document.hasFocus()) return pauseEffects()
  away = false
  if (!stage && (replay.pending() || loading.length)) {
    void loadStage()
    return
  }
  replay.resume()
  for (const m of loading.splice(0)) triggerMoment(m)
  flushDeliveries()
}

/** Plays a moment where its quest is seen. */
export function triggerMoment(m: MomentDetail) {
  if (m.captionOnly) {
    captionMoment(m)
    return
  }
  if (!foreground() || replay.pending()) {
    if (!foreground() && !away) pauseEffects()
    remember(m)
    if (foreground() && !stage) resumeEffects()
    return
  }
  if (!soundEligible()) m = { ...m, silent: true }
  if (stage) return stage.triggerMoment(m)
  if (prefs().strength !== "none") captureChatDeparture(m)
  loading.push(m)
  void loadStage()
}

// --- Unseen deliveries & live moment wiring ---

type PendingDelivery = { impact?: MomentDetail["impact"]; replaying?: boolean; deferredThrough?: number; silent?: boolean; past?: boolean; id: string; project?: string; n?: number; title?: string; ended?: number; report?: boolean; stateLabel?: string }

let pendingDeliveries: PendingDelivery[] = []
let localFeast = -1
const bloomedIds = new Set<string>()

function queueDelivery(d: PendingDelivery) {
  d.replaying = d.silent = d.past = true
  remember({ name: "delivered", delivery: true, questId: d.id, questIds: [d.id],
    impact: d.impact, project: d.project, questN: d.n, questTitle: d.title, ended: d.ended, report: d.report,
    ...(d.stateLabel ? { stateLabel: d.stateLabel } : {}), count: 1 })
}

function addPending(item: PendingDelivery) {
  if (bloomedIds.has(item.id)) return
  // A repeated hello cannot turn an earlier silent delivery into an audible one.
  if (pendingDeliveries.some(d => d.id === item.id)) return
  const d = { ...item, silent: item.silent || !soundEligible(), past: item.past || !foreground() }
  pendingDeliveries.push(d)
  return d
}

function unseen(d: PendingDelivery, cutoff: number) {
  return d.ended === undefined || d.ended > cutoff || (d.deferredThrough ?? -1) >= cutoff
}

// Only save exceptions to this person's feast. Read the quest itself from
// the live snapshot after hello, so removed or redelivered quests stay out.
function saveDeferred() {
  const id = liveSnapshot().me?.id
  if (!id) return
  const key = "effects-deferred:" + id
  const pending = pendingDeliveries.filter(d => d.deferredThrough === localFeast)
  try {
    if (pending.length) localStorage.setItem(key, JSON.stringify({
      through: localFeast, ended: Object.fromEntries(pending.map(d => [d.id, d.ended])),
    }))
    else localStorage.removeItem(key)
  } catch { /* Storage unavailable. Keep the in-memory queue. */ }
}

function restoreDeliveries() {
  const { me, quest } = liveSnapshot()
  if (me) {
    try {
      const saved = JSON.parse(localStorage.getItem("effects-deferred:" + me.id) ?? "null")
      if (saved?.through === localFeast) {
        for (const q of quest) {
          if (q.state !== "delivered" || q.ended === undefined || saved.ended?.[q.id] !== q.ended) continue
          addPending({ id: q.id, project: q.project, n: q.n, title: q.title, ended: q.ended, report: !!q.report,
            deferredThrough: localFeast, silent: true, past: true })
        }
      }
    } catch { /* No usable saved deliveries. */ }
  }
  if (foreground()) resumeEffects()
}

function markSeen(list: PendingDelivery[]) {
  for (const d of list) bloomedIds.add(d.id)
  const newestEnded = list.reduce((m, d) => Math.max(m, d.ended ?? 0), 0)
  if (newestEnded > 0 && newestEnded > localFeast) {
    // Our own feast echo must not erase a pending replay.
    // A later watermark from another device still counts.
    for (const d of pendingDeliveries) {
      if (d.ended === undefined || d.ended > newestEnded) continue
      d.deferredThrough = newestEnded
      d.silent = true
      d.past = true
    }
    localFeast = newestEnded
    saveDeferred()
    order("feast", { at: newestEnded })
  } else if (list.some(d => d.deferredThrough !== undefined)) saveDeferred()
}

function flushDeliveries() {
  if (!foreground() || replay.pending() || !pendingDeliveries.length) return
  const app = document.querySelector(".app")
  if (!app) return
  const f = currentFeast()
  const cutoff = Math.max(f ?? -1, localFeast)
  const list = pendingDeliveries.filter(
    d => !bloomedIds.has(d.id) && unseen(d, cutoff),
  )
  pendingDeliveries = []
  if (!list.length) return

  list.sort((a, b) => (b.ended ?? 0) - (a.ended ?? 0))
  const primary = list[0]!
  markSeen(list)
  const detail: MomentDetail = {
    name: "delivered",
    questId: primary.id,
    impact: list.length === 1 ? primary.impact : undefined,
    project: primary.project,
    questIds: list.map(d => d.id),
    silent: list.some(d => d.silent),
    questN: primary.n,
    questTitle: primary.title,
    ended: primary.ended,
    count: list.length,
    ...(list.every(d => d.report) ? { report: true } : {}),
    ...(list.length === 1 && primary.stateLabel ? { stateLabel: primary.stateLabel } : {}),
    delivery: true,
  }
  // What went live while nobody looked lives in the "Since you left" card on All Gods (no delivery toast).
  if (list.every(d => d.past)) {
    for (const _ of list) metMoment("delivered", "hidden")
    return
  }
  if (reducedMotion()) {
    for (const _ of list) metMoment("delivered", "off")
    if (!captionMoment(detail)) announceQuiet(wordsFor(detail))
    return
  }
  triggerMoment(detail)
}

onHello(({ reconnect, feast, delivered, newlyDelivered }) => {
  if (typeof feast === "number") updateFeast(feast)
  const newestEnded = delivered.reduce((m, q) => Math.max(m, q.ended ?? 0), 0)

  // First time for this user (feast is undefined): record newest ended (or 0) and play nothing.
  if (feast === undefined && localFeast < 0) {
    localFeast = Math.max(localFeast, newestEnded)
    order("feast", { at: newestEnded })
    return
  }

  const cutoff = Math.max(feast ?? -1, localFeast)
  const unseen = delivered.filter(
    (q: Quest) => typeof q.ended === "number" && q.ended > cutoff && !bloomedIds.has(q.id),
  )
  for (const q of unseen) addPending({ past: true, id: q.id, project: q.project, n: q.n, title: q.title, ended: q.ended, report: !!q.report })

  if (reconnect) {
    for (const q of newlyDelivered) {
      if (!bloomedIds.has(q.id) && (typeof q.ended !== "number" || q.ended > cutoff)) {
        addPending({ past: true, id: q.id, project: q.project, n: q.n, title: q.title, ended: q.ended, report: !!q.report })
      }
    }
  }
  flushDeliveries()
})

function updateFeast(feast: number) {
  if (feast > localFeast) localFeast = feast
  if (pendingDeliveries.length) {
    pendingDeliveries = pendingDeliveries.filter(d => unseen(d, localFeast))
  }
}
onFeastUpdate(updateFeast)

onMoment((m: MomentDetail) => {
  if (m.captionOnly) {
    captionMoment(m)
    return
  }
  if (m.name === "delivered") {
    const id = m.questId ?? `delivery-${Date.now()}`
    const f = currentFeast()
    const cutoff = Math.max(f ?? -1, localFeast)
    if (bloomedIds.has(id)) return
    if (typeof m.ended === "number" && m.ended <= cutoff) return
    if (!foreground() && !away) pauseEffects()
    const d = addPending({ id, impact: m.impact, project: m.project, n: m.questN, title: m.questTitle, ended: m.ended, report: !!m.report,
      ...(m.stateLabel ? { stateLabel: m.stateLabel } : {}) })
    if (d && (!foreground() || replay.pending())) {
      queueDelivery(d)
      if (foreground() && !stage) resumeEffects()
      return
    }
    flushDeliveries()
    return
  }
  triggerMoment(m)
})

if (typeof document !== "undefined") {
  addEventListener("blur", pauseEffects)
  addEventListener("pagehide", pauseEffects)
  addEventListener("focus", resumeEffects)
  addEventListener("pageshow", resumeEffects)
  addEventListener("online", () => { if (foreground()) resumeEffects() })
  document.addEventListener("visibilitychange", resumeEffects)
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
  const captions = useRef<HTMLDivElement>(null)
  useLayoutEffect(() => mountCaptions(captions.current!), [])
  useEffect(restoreDeliveries, [])
  const ui = useSyncExternalStore(subscribeFeastUi, feastUiSnapshot)
  return (
    <>
      <div ref={captions} className="effect-captions" role="log" aria-live="polite" aria-relevant="additions" />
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
