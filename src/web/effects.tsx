/** Quest effects entry point: connects live moments & unseen deliveries to the stage, and renders <Feast />. */
import { useEffect, useLayoutEffect, useRef, useSyncExternalStore } from "react"
import { Button } from "./game/kit.tsx"
import { Icon } from "./icons.tsx"
import type { Quest } from "../types.ts"
import { feel, feelStats, resetFeelStats, vibrate, vibrateMoment } from "./effects/feel.ts"
import { met, metMoment } from "./effects/met.ts"
import { prefs, reducedMotion, savePrefs, subscribePrefs } from "./effects/prefs.ts"
import { soundEligible, audioState, noteUserGesture, playMomentSound, playMoveSound, playPreviewSound, renderOfflineMoveSound, renderOfflineSound, resetAudioCounters } from "./effects/sound-lazy.ts"
import { captionMoment, chatSceneAllowed, dismissBoardCaption, mountCaptions, queueGodCaption } from "./effects/caption-queue.ts"
import { captureChatDeparture } from "./effects/impact-departure.ts"
import { parseRoute } from "./routes.ts"
import { where } from "./where.ts"
import { confirmedDelivery, questMoments } from "./effects/happened.ts"
import { latestResult, replayResult } from "./effects/replay-result.ts"
import { createReplay } from "./effects/replay.ts"
import { claimNews, playWhenBack } from "./effects/back.ts"
import { announceQuiet, dismissOffer, feastUiSnapshot, subscribeFeastUi } from "./effects/say.ts"
import { MOMENTS, MOVE_FEELS, wordsFor, type MomentDetail, type MomentName, type MoveFeel, type Prefs, type Strength } from "./effects/types.ts"
import { currentFeast, liveSnapshot, onFeastUpdate, onHello, onMoment, order, projectHeard, projectLiveHeard, questHeard, questsHeard } from "./live.ts"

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
    for (const m of loading.splice(0)) {
      if (captionMoment(m) && m.questIds) m.onPresented?.(m.questIds)
    }
  })
}

let away = false
const foreground = () => !away && !document.hidden && document.hasFocus()
const loading: MomentDetail[] = []

function replayDelivery(m: MomentDetail) {
  return pendingDeliveries.find(d => d.replaying && d.id === m.questId && d.ended === m.ended)
}

const replay = createReplay(m => {
  if (!stage || !foreground()) return false
  const d = m.delivery ? replayDelivery(m) : undefined
  // Hello replaces the maps before React commits the delivery card. Keep the
  // same deadline across replay snapshots and revalidate on every retry.
  if (d && m.impact?.confirmedLive) d.lookupUntil ??= performance.now() + 1000
  if (!stage.playReplay(m, d?.lookupUntil)) return false
  if (d) {
    pendingDeliveries = pendingDeliveries.filter(item => item !== d)
    markSeen([d])
  }
  queueMicrotask(flushDeliveries)
  return true
}, () => !!stage && foreground(), m => {
  if (!m.delivery) return false
  const d = replayDelivery(m)
  if (!d) return true
  if (!unseen(d, localFeast)) {
    pendingDeliveries = pendingDeliveries.filter(item => item !== d)
    return true
  }
  return false
}, (m, missed) => {
  if (!m.questId) return m
  const q = questHeard(m.questId)
  const route = parseRoute(where())
  if (!q || !projectHeard(q.project) || (route.at === "w" && route.id !== q.project)) {
    // The stage treats a skipped route as success. Never issue a receipt for it.
    const d = m.delivery && replayDelivery(m)
    if (d && !currentDelivery(d)) pendingDeliveries = pendingDeliveries.filter(item => item !== d)
    else if (d) d.offRoute = true
    return
  }
  const result = replayResult(m, q, missed)
  if (result?.delivery) {
    // Replay snapshots are private copies. Read the pending receipt again on every launch attempt.
    const d = replayDelivery(result)
    if (!d || !currentDelivery(d)) return
    result.report = !!q.report
    result.impact = { ...d.impact, confirmedLive: !!d.impact?.confirmedLive && confirmedDelivery(q, projectLiveHeard(q.project)) }
  }
  if (m.delivery && !result?.delivery) {
    const discarded = replayDelivery(m)
    pendingDeliveries = pendingDeliveries.filter(item => item !== discarded)
  }
  return result && { ...result, missed }
})

function remember(m: MomentDetail, missed = !foreground()) {
  if (m.questId) claimNews(m.questId, !!m.delivery)
  replay.push({ ...m, silent: true }, missed)
}

function pauseEffects() {
  away = true
  replay.pause()
  retainWaiting()
  stage?.cancelActive("foreground-pause")
}

function retainWaiting() {
  const waiting = stage?.takeWaiting() ?? []
  for (const m of [...waiting, ...loading.splice(0)]) {
    if (m.delivery && m.questIds) {
      for (const id of m.questIds) {
        const d = pendingDeliveries.find(item => item.id === id)
        if (d && !d.replaying) queueDelivery(d, true)
      }
    } else remember(m, true)
  }
  for (const d of pendingDeliveries) {
    d.silent = true
    if (!d.past && !d.replaying) queueDelivery(d, true)
    d.past = true
  }
}

function resumeEffects() {
  if (document.hidden || !document.hasFocus()) return pauseEffects()
  away = false
  replay.resume()
  if (!stage && (replay.pending() || loading.length)) {
    void loadStage()
    return
  }
  for (const m of loading.splice(0)) triggerMoment(m)
  flushDeliveries()
}

/** Plays a moment where its quest is seen. */
export function triggerMoment(m: MomentDetail) {
  if (!foreground() || replay.pending()) {
    if (!foreground() && !away) pauseEffects()
    remember(m)
    if (foreground() && !stage) resumeEffects()
    return
  }
  if (m.captionOnly) {
    const queued = captionMoment(m)
    if (!m.reaction || !queued) return
    m = { ...m, captionQueued: true, silent: true }
  }
  // Muting a live scene must not mark its queued chat caption as a missed result.
  if (!m.captionQueued) m = queueGodCaption(m)
  if (!soundEligible()) m = { ...m, silent: true }
  if (stage) return stage.triggerMoment(m)
  if (prefs().strength !== "none") captureChatDeparture(m)
  loading.push(m)
  void loadStage()
}

// --- Unseen deliveries & live moment wiring ---

type PendingDelivery = {
  lookupUntil?: number
  leaderId?: string
  leaderName?: string
  impact?: MomentDetail["impact"]
  offRoute?: boolean
  staged?: boolean
  replaying?: boolean
  deferredThrough?: number
  silent?: boolean
  past?: boolean
  id: string
  project?: string
  n?: number
  title?: string
  ended?: number
  report?: boolean
  stateLabel?: string
}

let pendingDeliveries: PendingDelivery[] = []
let localFeast = -1
const bloomedIds = new Set<string>()

function queueDelivery(d: PendingDelivery, missed = !foreground()) {
  d.staged = false
  d.replaying = d.silent = d.past = true
  remember({ name: "delivered", reaction: "delivery", delivery: true, questId: d.id, questIds: [d.id],
    leaderId: d.leaderId, leaderName: d.leaderName,
    impact: d.impact, project: d.project, questN: d.n, questTitle: d.title, ended: d.ended, report: d.report,
    ...(d.stateLabel ? { stateLabel: d.stateLabel } : {}), count: 1 }, missed)
}

function currentDelivery(d: PendingDelivery) {
  const q = questHeard(d.id)
  return q?.state === "delivered" && q.ended === d.ended && q.project === d.project && projectHeard(q.project)
}

function addPending(item: PendingDelivery) {
  pendingDeliveries = pendingDeliveries.filter(d => d.id !== item.id || currentDelivery(d))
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
  pendingDeliveries = pendingDeliveries.filter(currentDelivery)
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

function presented(ids: string[]) {
  const list = pendingDeliveries.filter(d => d.staged && ids.includes(d.id) && currentDelivery(d))
  pendingDeliveries = pendingDeliveries.filter(d => !list.includes(d))
  if (list.length) markSeen(list)
}

function flushDeliveries() {
  if (!foreground() || replay.pending() || !pendingDeliveries.length) return
  const app = document.querySelector(".app")
  if (!app) return
  const f = currentFeast()
  const cutoff = Math.max(f ?? -1, localFeast)
  pendingDeliveries = pendingDeliveries.filter(
    d => currentDelivery(d) && !bloomedIds.has(d.id) && unseen(d, cutoff),
  )
  const list = pendingDeliveries.filter(d => !d.staged && !d.replaying)
  if (!list.length) return

  list.sort((a, b) => (b.ended ?? 0) - (a.ended ?? 0))
  const primary = list[0]!
  for (const d of list) d.staged = true
  const detail: MomentDetail = {
    name: "delivered",
    reaction: "delivery",
    questId: primary.id,
    impact: list.length === 1 ? primary.impact : undefined,
    leaderId: primary.leaderId,
    leaderName: primary.leaderName,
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
    onPresented: presented,
  }
  // What went live while nobody looked lives in the "Since you left" card on All Gods (no delivery toast).
  if (list.every(d => d.past)) {
    presented(detail.questIds!)
    for (const _ of list) metMoment("delivered", "hidden")
    return
  }
  if (reducedMotion() && !detail.reaction) {
    presented(detail.questIds!)
    for (const _ of list) metMoment("delivered", "off")
    if (!captionMoment(detail) && chatSceneAllowed(detail)) announceQuiet(wordsFor(detail))
    return
  }
  triggerMoment(detail)
}

onHello(({ reconnect, feast, delivered, newlyDelivered, newlyLive, previous }) => {
  if (typeof feast === "number") updateFeast(feast)
  const newestEnded = delivered.reduce((m, q) => Number.isFinite(q.ended) ? Math.max(m, q.ended!) : m, 0)

  // First time for this user (feast is undefined): record newest ended (or 0) and play nothing.
  if (feast === undefined && localFeast < 0) {
    localFeast = Math.max(localFeast, newestEnded)
    order("feast", { at: newestEnded })
    return
  }

  const cutoff = Math.max(feast ?? -1, localFeast)
  const unseen = delivered.filter(
    (q: Quest) => typeof q.ended === "number" && Number.isFinite(q.ended) && q.ended > cutoff && !bloomedIds.has(q.id),
  )
  for (const q of unseen) addPending({ past: true, id: q.id, project: q.project, n: q.n, title: q.title, ended: q.ended, report: !!q.report })

  if (reconnect) {
    replay.pause()
    retainWaiting()
    // Hello replaces the maps without emitting ordinary changes. Compare
    // known quests only, so a backfill never becomes a burst of creations.
    if (previous) for (const q of questsHeard()) {
      const old = previous.get(q.id)
      if (!old || old === q || q.state === "delivered") continue
      const moments = questMoments(old, q, [])
      if (moments.length) remember(moments.reduce(latestResult), true)
    }
    for (const q of newlyDelivered) {
      if (typeof q.ended !== "number" || !Number.isFinite(q.ended) || q.ended <= cutoff) continue
      const d = pendingDeliveries.find(item => item.id === q.id) ??
        addPending({ past: true, id: q.id, project: q.project, n: q.n, title: q.title, ended: q.ended, report: !!q.report })
      if (!d || !currentDelivery(d) || d.ended !== q.ended || d.project !== q.project) continue
      // Only known transitions qualify. A hello has no measured departure or task delta.
      d.impact = { confirmedLive: newlyLive?.has(q.id) ?? confirmedDelivery(q, projectLiveHeard(q.project)) }
      if (!d.replaying) queueDelivery(d, true)
    }
    if (foreground()) resumeEffects()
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
  if (pendingDeliveries.length && m.questId && m.name !== "delivered")
    pendingDeliveries = pendingDeliveries.filter(d => d.id !== m.questId || currentDelivery(d))
  if (m.name === "delivered") {
    const id = m.questId ?? `delivery-${Date.now()}`
    const f = currentFeast()
    const cutoff = Math.max(f ?? -1, localFeast)
    if (bloomedIds.has(id)) return
    if (typeof m.ended === "number" && m.ended <= cutoff) return
    if (!foreground() && !away) pauseEffects()
    const d = addPending({ id, leaderId: m.leaderId, leaderName: m.leaderName, impact: m.impact,
      project: m.project, n: m.questN, title: m.questTitle, ended: m.ended, report: !!m.report,
      ...(m.stateLabel ? { stateLabel: m.stateLabel } : {}) })
    if (d && (!foreground() || replay.pending())) {
      queueDelivery(d)
      if (foreground() && !stage) resumeEffects()
      return
    }
    if (d) claimNews(id, true)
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
  addEventListener("hashchange", () => {
    for (let i = loading.length - 1; i >= 0; i--) {
      const d = loading[i]!
      if (!d.reaction) continue
      loading.splice(i, 1)
      if (d.delivery) {
        for (const pending of pendingDeliveries) {
          if (d.questIds?.includes(pending.id)) queueDelivery(pending, true)
        }
      }
    }
    const route = parseRoute(where())
    for (const d of pendingDeliveries) {
      if (!d.offRoute || (route.at === "w" && route.id !== d.project)) continue
      d.offRoute = false
      queueDelivery(d, true)
    }
    if (foreground() && replay.pending()) resumeEffects()
  })
  addEventListener("online", () => { if (foreground()) resumeEffects() })
  document.addEventListener("visibilitychange", resumeEffects)
  playWhenBack(questsHeard)
  const first = onHello(() => { first(); setTimeout(() => { if (prefs().strength !== "none") void loadStage() }, 4000) })
}

// Read-only diagnostic helper on window for automated verification (no listeners or resources held).
declare global {
  interface Window {
    __ichorEffects?: {
      readonly stageReady: boolean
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
    get stageReady() { return !!stage },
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
  const pressedCaption = useRef<Element | null>(null)
  useLayoutEffect(() => {
    const unmount = mountCaptions(captions.current!)
    return () => {
      loading.length = 0
      stage?.cancelActive()
      dismissOffer(false)
      unmount()
    }
  }, [])
  useEffect(restoreDeliveries, [])
  const ui = useSyncExternalStore(subscribeFeastUi, feastUiSnapshot)
  return (
    <>
      <div ref={captions} className="effect-captions" role="log" aria-live="polite" aria-relevant="additions" />
      <button
        type="button"
        className="board-caption-dismiss"
        aria-label="Dismiss quest update"
        onPointerDown={() => { pressedCaption.current = captions.current?.firstElementChild ?? null }}
        onPointerCancel={() => { pressedCaption.current = null }}
        onMouseDown={e => { if (document.activeElement?.matches("input, textarea")) e.preventDefault() }}
        onClick={e => {
          const current = captions.current?.firstElementChild ?? null
          dismissBoardCaption(e.detail ? pressedCaption.current : current)
          pressedCaption.current = null
        }}
      >
        <Icon name="close" size={16} />
      </button>
      <div className="effect-live-status" role="status" aria-live="polite" aria-atomic="true">
        {ui.status?.text ?? ""}
      </div>
      {ui.offer && (
        <section className="effect-offer" aria-label="Sound for quest effects">
          <p>Hear quest sounds?<small>Settings → Look and sound</small></p>
          <div className="orders" onMouseDown={e => {
            // Blurring the editor brings the phone bar back between press and click.
            if (document.activeElement?.matches("input, textarea, [contenteditable]")) e.preventDefault()
          }}>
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
        </section>
      )}
    </>
  )
}
