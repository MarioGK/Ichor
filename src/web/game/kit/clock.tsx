/**
 * Shared 1s clock, 30s slow clock, elapsed/ETA formatters, and smooth CountUp counter.
 */
import { useEffect, useRef, useState, useSyncExternalStore } from "react"
import { answer } from "../../effects/answer.ts"
import { feel } from "../../effects/feel.ts"
import { POWER, prefs, reducedMotion } from "../../effects/prefs.ts"
import type { Eta } from "../types.ts"

let clockNow = Date.now()
let clockTimer: ReturnType<typeof setInterval> | undefined
const clockListeners = new Set<() => void>()

let slowNow = Math.floor(Date.now() / 30_000) * 30_000
let slowTimer: ReturnType<typeof setInterval> | undefined
const slowListeners = new Set<() => void>()

function startClock() {
  if (clockTimer !== undefined || (typeof document !== "undefined" && document.hidden)) return
  clockTimer = setInterval(() => {
    clockNow = Date.now()
    for (const f of clockListeners) f()
  }, 1000)
}

function stopClock() {
  if (clockTimer !== undefined) {
    clearInterval(clockTimer)
    clockTimer = undefined
  }
}

function startSlowClock() {
  if (slowTimer !== undefined || (typeof document !== "undefined" && document.hidden)) return
  slowTimer = setInterval(() => {
    const next = Math.floor(Date.now() / 30_000) * 30_000
    if (next !== slowNow) {
      slowNow = next
      for (const f of slowListeners) f()
    }
  }, 30_000)
}

function stopSlowClock() {
  if (slowTimer !== undefined) {
    clearInterval(slowTimer)
    slowTimer = undefined
  }
}

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      stopClock()
      stopSlowClock()
    } else {
      if (clockListeners.size) {
        clockNow = Date.now()
        for (const f of clockListeners) f()
        startClock()
      }
      if (slowListeners.size) {
        slowNow = Math.floor(Date.now() / 30_000) * 30_000
        for (const f of slowListeners) f()
        startSlowClock()
      }
    }
  })
}

function subscribeClock(fn: () => void) {
  clockListeners.add(fn)
  startClock()
  return () => {
    clockListeners.delete(fn)
    if (!clockListeners.size) stopClock()
  }
}

function subscribeSlowClock(fn: () => void) {
  slowListeners.add(fn)
  startSlowClock()
  return () => {
    slowListeners.delete(fn)
    if (!slowListeners.size) stopSlowClock()
  }
}

const noopSubscribe = () => () => {}

/** Shared 1s live clock; pauses automatically while the page is hidden. */
export function useClock(overrideNow?: number): number {
  const live = useSyncExternalStore(
    overrideNow === undefined ? subscribeClock : noopSubscribe,
    () => clockNow,
    () => clockNow,
  )
  return overrideNow ?? live
}

/** The time in steps of 30 seconds, for estimates: independent 30s timer, pauses while hidden. */
export function useSlowClock(overrideNow?: number): number {
  const live = useSyncExternalStore(
    overrideNow === undefined ? subscribeSlowClock : noopSubscribe,
    () => slowNow,
    () => slowNow,
  )
  return overrideNow ?? live
}

const FIVE_MINUTES_MS = 5 * 60_000

/**
 * Adaptive elapsed clock matching `formatMs` / `formatSince` precision:
 * ticks every 1s only while elapsed < 5 min (when seconds are displayed),
 * then switches to the 30s slow clock so idle boards with long-running quests do zero 1s re-renders.
 */
export function useElapsedClock(since?: number, overrideNow?: number): number {
  const needsSeconds = overrideNow === undefined && since !== undefined && (Date.now() - since) < FIVE_MINUTES_MS
  const subscribe = overrideNow !== undefined ? noopSubscribe : needsSeconds ? subscribeClock : subscribeSlowClock
  const getSnap = needsSeconds ? () => clockNow : () => slowNow
  const live = useSyncExternalStore(subscribe, getSnap, getSnap)
  return overrideNow ?? live
}

export function formatMs(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.floor(s / 60)
  const remS = s % 60
  if (m < 60) return remS > 0 && m < 5 ? `${m}m ${remS}s` : `${m}m`
  const h = Math.floor(m / 60)
  const remM = m % 60
  if (h < 24) return remM > 0 ? `${h}h ${remM}m` : `${h}h`
  return `${Math.round(h / 24)}d`
}

export function formatSince(since: number, now: number): string {
  return formatMs(Math.max(0, now - since))
}

function humanMins(mins: number): string {
  const m = Math.max(1, Math.round(mins))
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  const rem = m % 60
  return rem >= 5 ? `${h} h ${rem} m` : `${h} h`
}

export type EtaWithMid = Eta & { mid?: number }

/** Single readable time ("about 25 min") + optional smaller cap ("at most 50"). Never "4–94 min". */
export function formatEtaParts(eta: EtaWithMid): { main: string; max?: string } {
  const lo = Math.max(0, Math.round(eta.low))
  const hi = Math.max(lo, Math.round(eta.high))
  if (hi <= 1) return { main: "under 1 min" }
  // Without a middle nobody knows more than the end: say only that.
  if (typeof eta.mid !== "number" || !Number.isFinite(eta.mid)) return { main: `at most ${humanMins(hi)}` }
  const rawMid = Math.max(lo, Math.min(hi, Math.round(eta.mid)))
  const main = `about ${humanMins(rawMid)}`
  if (hi >= rawMid + 3 && hi > rawMid * 1.15) {
    const cap = hi < 60 && rawMid < 60 ? `at most ${hi}` : `at most ${humanMins(hi)}`
    return { main, max: cap }
  }
  return { main }
}

export function formatEta(eta: EtaWithMid): string {
  return formatEtaParts(eta).main
}

/** Smoothly counts up/down a number on change; snaps immediately under reduced motion or strength="none". */
export function useCountUp(target: number, opts?: { duration?: number; sound?: boolean; el?: { current: HTMLElement | null } }): number {
  const [val, setVal] = useState(target)
  const prevRef = useRef(target)

  useEffect(() => {
    const from = prevRef.current
    prevRef.current = target
    if (from === target) return
    if (reducedMotion() || POWER[prefs().strength] === 0 || typeof requestAnimationFrame !== "function") {
      setVal(target)
      return
    }
    const dur = opts?.duration ?? 320
    const started = performance.now()
    let raf = 0
    if (opts?.sound) feel("count", { gesture: false, el: opts.el?.current })
    else answer("count", opts?.el?.current)
    const step = (now: number) => {
      // A busy frame can start before this render. Negative progress
      // turned Running 0 → 1 into −1 just as the arrival looked it up.
      const k = dur > 0 ? Math.max(0, Math.min(1, (now - started) / dur)) : 1
      const eased = 1 - (1 - k) ** 3
      setVal(from + (target - from) * eased)
      if (k < 1) raf = requestAnimationFrame(step)
      else setVal(target)
    }
    raf = requestAnimationFrame(step)
    return () => cancelAnimationFrame(raf)
  }, [target, opts?.duration, opts?.sound])

  return val
}

export function CountUp({
  value,
  format = n => String(Math.round(n)),
  sound = false,
  className,
}: {
  value: number
  format?: (n: number) => string
  sound?: boolean
  className?: string
}) {
  const el = useRef<HTMLSpanElement>(null)
  const shown = useCountUp(value, { sound, el })
  return <span ref={el} className={`gk-num gk-count${className ? ` ${className}` : ""}`}>{format(shown)}</span>
}
