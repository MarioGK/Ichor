/**
 * Pan and zoom camera for the Blood Atlas world view.
 * Pure math helpers (`limits`, `clampCamera`, `zoomAt`, `showBox`) plus `useCamera`
 * driving `.atlas-world` with at most one transform write per animation frame.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import { reducedMotion } from "../effects/prefs.ts"

export type Camera = { x: number; y: number; z: number }
export type Size = { width: number; height: number; offset?: number }
export type Box = { x: number; y: number; w: number; h: number }

export const ZOOM_STEP = 1.5

const DRAG_THRESHOLD = 8
const KEY_PAN_PX = 80
const GLIDE_MS = 240
const WHEEL_SETTLE_MS = 140
const SWALLOW_FALLBACK_MS = 300
const DEFAULT_SHOW_PAD = 24

const useIsoLayoutEffect = typeof document !== "undefined" ? useLayoutEffect : useEffect

function clamp(v: number, lo: number, hi: number): number {
  if (v < lo) return lo
  if (v > hi) return hi
  return v
}

function safeZoom(z: number, fallback = 1): number {
  return z > 0 && Number.isFinite(z) ? z : fallback
}

function fmt(n: number): string {
  const v = Math.round(n * 1000) / 1000
  return v === 0 ? "0" : String(v)
}

function formatTransform(c: Camera): string {
  return `translate(${fmt(c.x)}px, ${fmt(c.y)}px) scale(${fmt(c.z)})`
}

function nearFit(c: Camera, fit: Camera): boolean {
  const fz = safeZoom(fit.z)
  return (
    Math.abs(c.x - fit.x) < 1.5 &&
    Math.abs(c.y - fit.y) < 1.5 &&
    Math.abs(c.z - fz) <= Math.max(0.005, fz * 0.01)
  )
}

function isTextField(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  const tag = target.tagName
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true
  return (target as HTMLElement).isContentEditable === true
}

/** Zoom bounds: min is fit.z (or smaller when the whole world exceeds view at fit.z), max is 3x fit.z. */
export function limits(fit: Camera, world?: Size, view?: Size): { min: number; max: number } {
  const fitZ = safeZoom(fit.z)
  let min = fitZ
  if (
    world &&
    view &&
    world.width > 0 &&
    world.height > 0 &&
    view.width > 0 &&
    view.height > 0
  ) {
    const worldFit = Math.min(view.width / world.width, view.height / world.height)
    if (worldFit > 0 && Number.isFinite(worldFit) && worldFit < min) {
      min = worldFit
    }
  }
  return { min, max: fitZ * 3 }
}

/** Keeps the world point under screen (px, py) fixed while changing zoom to z. */
export function zoomAt(c: Camera, z: number, px: number, py: number): Camera {
  if (!(c.z > 0) || !Number.isFinite(c.z) || !(z > 0) || !Number.isFinite(z)) return c
  if (z === c.z) return c
  const ratio = z / c.z
  return {
    x: px - (px - c.x) * ratio,
    y: py - (py - c.y) * ratio,
    z,
  }
}

/** Clamps zoom and pan so the land reaches half a screen beyond the world while part of the world stays in sight. */
export function clampCamera(c: Camera, fit: Camera, world: Size, view: Size): Camera {
  const { min, max } = limits(fit, world, view)
  const validZ = c.z > 0 && Number.isFinite(c.z)
  const z = clamp(validZ ? c.z : safeZoom(fit.z), min, max)
  const baseX = Number.isFinite(c.x) ? c.x : fit.x
  const baseY = Number.isFinite(c.y) ? c.y : fit.y

  let next: Camera
  if (validZ && z !== c.z && view.width > 0 && view.height > 0) {
    next = zoomAt({ x: baseX, y: baseY, z: c.z }, z, view.width / 2, view.height / 2)
  } else {
    next = { x: baseX, y: baseY, z }
  }

  if (!(world.width > 0 && world.height > 0 && view.width > 0 && view.height > 0)) {
    return next
  }

  // Expanded maps already contain the outskirts. Stop at their edges.
  if (world.offset !== undefined) {
    const x = view.width - world.width * z, y = view.height - world.height * z
    const west = world.offset * z
    return { x: x > 0 ? west + x / 2 : clamp(next.x, west + x, west), y: y > 0 ? y / 2 : clamp(next.y, y, 0), z }
  }
  const minX = view.width * 0.5 - world.width * z
  const maxX = view.width * 0.5
  const minY = view.height * 0.5 - world.height * z
  const maxY = view.height * 0.5
  return {
    x: clamp(next.x, minX, maxX),
    y: clamp(next.y, minY, maxY),
    z,
  }
}

function axisShift(start: number, end: number, span: number, pad: number): number {
  if (!(span > 0)) return 0
  const size = end - start
  const safePad = Math.max(0, pad)
  if (size <= span - 2 * safePad) {
    if (start >= safePad && end <= span - safePad) return 0
    if (start < safePad) return safePad - start
    return span - safePad - end
  }
  if (size <= span && start >= 0 && end <= span) return 0
  if (start <= 0 && end >= span) return 0
  return span / 2 - (start + end) / 2
}

/** Smallest translation bringing a world-space box into sight inside view; returns c unchanged when already visible. */
export function showBox(c: Camera, box: Box, view: Size, pad = DEFAULT_SHOW_PAD): Camera {
  if (!(c.z > 0) || !Number.isFinite(c.z) || !(view.width > 0 && view.height > 0)) return c
  const left = box.x * c.z + c.x
  const right = (box.x + box.w) * c.z + c.x
  const top = box.y * c.z + c.y
  const bottom = (box.y + box.h) * c.z + c.y

  const dx = axisShift(left, right, view.width, pad)
  const dy = axisShift(top, bottom, view.height, pad)
  if (dx === 0 && dy === 0) return c
  return { x: c.x + dx, y: c.y + dy, z: c.z }
}

type SavedCamera = {
  cam: Camera
  moved: boolean
  view: Size
}

const memory = new Map<string, SavedCamera>()

type TrackedPointer = {
  id: number
  x: number
  y: number
  startX: number
  startY: number
}

function recenterAfterResize(cam: Camera, prevView: Size, fit: Camera, world: Size, view: Size): Camera {
  const { min, max } = limits(fit, world, view)
  const z = clamp(safeZoom(cam.z, fit.z), min, max)
  if (prevView.width > 0 && prevView.height > 0 && view.width > 0 && view.height > 0 && cam.z > 0) {
    const midWx = (prevView.width / 2 - cam.x) / cam.z
    const midWy = (prevView.height / 2 - cam.y) / cam.z
    return clampCamera(
      { x: view.width / 2 - midWx * z, y: view.height / 2 - midWy * z, z },
      fit,
      world,
      view,
    )
  }
  return clampCamera({ x: cam.x, y: cam.y, z }, fit, world, view)
}

function initialState(id: string, fit: Camera, world: Size, view: Size): SavedCamera {
  const saved = memory.get(id)
  if (saved) {
    if (!saved.moved) {
      const next: SavedCamera = { cam: { ...fit }, moved: false, view: { ...view } }
      memory.set(id, next)
      return next
    }
    const cam = recenterAfterResize(saved.cam, saved.view, fit, world, view)
    const next: SavedCamera = { cam, moved: true, view: { ...view } }
    memory.set(id, next)
    return next
  }
  const fresh: SavedCamera = { cam: { ...fit }, moved: false, view: { ...view } }
  memory.set(id, fresh)
  return fresh
}

export function useCamera(o: {
  id: string
  stage: RefObject<HTMLElement | null>
  layer: RefObject<HTMLElement | null>
  fit: Camera
  world: Size
  view: Size
}): {
  zoomIn(): void
  zoomOut(): void
  whole(): void
  show(box: Box): void
  isWhole: boolean
} {
  const { id, stage, layer, fit, world, view } = o

  const cfgRef = useRef({ id, fit, world, view })
  cfgRef.current = { id, fit, world, view }

  const initRef = useRef<SavedCamera | null>(null)
  if (!initRef.current) {
    initRef.current = initialState(id, fit, world, view)
  }

  const camRef = useRef<Camera>({ ...initRef.current.cam })
  const movedRef = useRef<boolean>(initRef.current.moved)
  const prevCfgRef = useRef({ id, fit: { ...fit }, world: { ...world }, view: { ...view } })

  const initWhole = !initRef.current.moved || nearFit(initRef.current.cam, fit)
  const wholeRef = useRef<boolean>(initWhole)
  const [isWhole, setIsWhole] = useState<boolean>(initWhole)

  const syncWhole = useCallback((val: boolean) => {
    if (wholeRef.current !== val) {
      wholeRef.current = val
      setIsWhole(val)
    }
  }, [])

  // Mutable animation & gesture state kept in one ref so callbacks remain stable and never re-render per frame.
  const rtRef = useRef({
    drawRaf: 0,
    glideRaf: 0,
    glideTarget: null as Camera | null,
    wheelTimer: 0,
    swallowTimer: 0,
    swallowClick: false,
    dragging: false,
    wheeling: false,
    gliding: false,
    willChangeOn: false,
    lastX: 0,
    lastY: 0,
    prevMidX: 0,
    prevMidY: 0,
    prevDist: 0,
    pointers: new Map<number, TrackedPointer>(),
  })

  const updateWillChange = useCallback(() => {
    const rt = rtRef.current
    const active = rt.dragging || rt.gliding || rt.wheeling
    if (active === rt.willChangeOn) return
    rt.willChangeOn = active
    const el = layer.current
    if (el) el.style.willChange = active ? "transform" : "auto"
  }, [layer])

  const writeNow = useCallback((c: Camera) => {
    const el = layer.current
    if (!el) return
    el.style.transform = formatTransform(c)
    // At regional scale let the forts stand for their cities. Text would be
    // less than ten pixels high. Don't update the DOM on every pan frame.
    const overview = c.z < cfgRef.current.fit.z * .82
    if (overview !== el.hasAttribute("data-overview")) el.toggleAttribute("data-overview", overview)
  }, [layer])

  const save = useCallback((c: Camera, moved: boolean) => {
    const { id: curId, view: curView } = cfgRef.current
    memory.set(curId, { cam: { ...c }, moved, view: { ...curView } })
  }, [])

  const stopGlide = useCallback(() => {
    const rt = rtRef.current
    if (rt.glideRaf) {
      cancelAnimationFrame(rt.glideRaf)
      rt.glideRaf = 0
    }
    rt.glideTarget = null
    if (rt.gliding) {
      rt.gliding = false
      const atFit = nearFit(camRef.current, cfgRef.current.fit)
      movedRef.current = !atFit
      save(camRef.current, movedRef.current)
      syncWhole(atFit)
      updateWillChange()
    }
  }, [save, syncWhole, updateWillChange])

  const scheduleDraw = useCallback(() => {
    const rt = rtRef.current
    if (rt.drawRaf || typeof requestAnimationFrame === "undefined") {
      if (typeof requestAnimationFrame === "undefined") writeNow(camRef.current)
      return
    }
    rt.drawRaf = requestAnimationFrame(() => {
      rt.drawRaf = 0
      writeNow(camRef.current)
    })
  }, [writeNow])

  const glideTo = useCallback((target: Camera, toWhole = false) => {
    const rt = rtRef.current
    if (rt.glideRaf) {
      cancelAnimationFrame(rt.glideRaf)
      rt.glideRaf = 0
    }
    if (rt.drawRaf) {
      cancelAnimationFrame(rt.drawRaf)
      rt.drawRaf = 0
    }

    const from = { ...camRef.current }
    const smallDiff =
      Math.abs(target.x - from.x) < 0.5 &&
      Math.abs(target.y - from.y) < 0.5 &&
      Math.abs(target.z - from.z) < 0.0005

    // Remember the destination if the map closes mid-glide. A new gesture
    // interrupts via stopGlide and saves the actual position instead.
    save(target, !toWhole)
    if (reducedMotion() || typeof requestAnimationFrame === "undefined" || smallDiff) {
      rt.glideTarget = null
      rt.gliding = false
      camRef.current = { ...target }
      movedRef.current = !toWhole
      writeNow(camRef.current)
      updateWillChange()
      syncWhole(toWhole || nearFit(camRef.current, cfgRef.current.fit))
      return
    }

    rt.glideTarget = { ...target }
    rt.gliding = true
    if (!toWhole) movedRef.current = true
    updateWillChange()
    if (!toWhole) syncWhole(nearFit(target, cfgRef.current.fit))

    const start = performance.now()
    const step = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - start) / GLIDE_MS))
      const e = 1 - (1 - t) * (1 - t) * (1 - t)
      const cur: Camera =
        t >= 1
          ? { ...target }
          : {
              x: from.x + (target.x - from.x) * e,
              y: from.y + (target.y - from.y) * e,
              z: from.z + (target.z - from.z) * e,
            }
      camRef.current = cur
      if (t >= 1 && toWhole) movedRef.current = false
      writeNow(cur)
      if (t < 1) {
        rt.glideRaf = requestAnimationFrame(step)
      } else {
        rt.glideRaf = 0
        rt.glideTarget = null
        rt.gliding = false
        updateWillChange()
        syncWhole(toWhole || nearFit(cur, cfgRef.current.fit))
      }
    }
    rt.glideRaf = requestAnimationFrame(step)
  }, [save, syncWhole, updateWillChange, writeNow])

  const viewSize = useCallback((): Size => {
    const v = cfgRef.current.view
    if (v.width > 0 && v.height > 0) return v
    const el = stage.current
    if (!el) return v
    const r = el.getBoundingClientRect()
    return { width: r.width, height: r.height }
  }, [stage])

  const zoomBy = useCallback((factor: number) => {
    const { fit: curFit, world: curWorld } = cfgRef.current
    const curView = viewSize()
    const base = rtRef.current.glideTarget ?? camRef.current
    const { min, max } = limits(curFit, curWorld, curView)
    const nextZ = clamp(base.z * factor, min, max)
    const target = clampCamera(
      zoomAt(base, nextZ, curView.width / 2, curView.height / 2),
      curFit,
      curWorld,
      curView,
    )
    if (
      Math.abs(target.x - base.x) < 0.5 &&
      Math.abs(target.y - base.y) < 0.5 &&
      Math.abs(target.z - base.z) < 0.0005
    ) {
      return
    }
    glideTo(target, false)
  }, [glideTo, viewSize])

  const zoomIn = useCallback(() => zoomBy(ZOOM_STEP), [zoomBy])
  const zoomOut = useCallback(() => zoomBy(1 / ZOOM_STEP), [zoomBy])

  const whole = useCallback(() => {
    const { fit: curFit } = cfgRef.current
    glideTo({ ...curFit }, true)
  }, [glideTo])

  const show = useCallback((box: Box) => {
    const { fit: curFit, world: curWorld } = cfgRef.current
    const curView = viewSize()
    const base = rtRef.current.glideTarget ?? camRef.current
    const moved = showBox(base, box, curView)
    if (moved === base) return
    const target = clampCamera(moved, curFit, curWorld, curView)
    if (
      Math.abs(target.x - base.x) < 0.5 &&
      Math.abs(target.y - base.y) < 0.5 &&
      Math.abs(target.z - base.z) < 0.001
    ) {
      return
    }
    glideTo(target, false)
  }, [glideTo, viewSize])

  const panBy = useCallback((dx: number, dy: number) => {
    const { fit: curFit, world: curWorld } = cfgRef.current
    const curView = viewSize()
    const base = rtRef.current.glideTarget ?? camRef.current
    const target = clampCamera(
      { x: base.x + dx, y: base.y + dy, z: base.z },
      curFit,
      curWorld,
      curView,
    )
    if (
      Math.abs(target.x - base.x) < 0.5 &&
      Math.abs(target.y - base.y) < 0.5 &&
      Math.abs(target.z - base.z) < 0.0005
    ) {
      return
    }
    glideTo(target, false)
  }, [glideTo, viewSize])

  // Apply initial transform and follow fit / resize / id changes synchronously before paint.
  useIsoLayoutEffect(() => {
    const el = layer.current
    if (el) el.style.transformOrigin = "0 0"

    const prev = prevCfgRef.current
    const idChanged = prev.id !== id
    const fitChanged = prev.fit.x !== fit.x || prev.fit.y !== fit.y || prev.fit.z !== fit.z
    const worldChanged = prev.world.width !== world.width || prev.world.height !== world.height
    const viewChanged = prev.view.width !== view.width || prev.view.height !== view.height

    if (idChanged) {
      stopGlide()
      rtRef.current.pointers.clear()
      rtRef.current.dragging = false
      updateWillChange()
      const loaded = initialState(id, fit, world, view)
      camRef.current = { ...loaded.cam }
      movedRef.current = loaded.moved
      writeNow(camRef.current)
      syncWhole(!loaded.moved || nearFit(camRef.current, fit))
    } else if (!movedRef.current) {
      if (fitChanged || worldChanged || viewChanged) {
        stopGlide()
        camRef.current = { ...fit }
        save(camRef.current, false)
      }
      writeNow(camRef.current)
      syncWhole(true)
    } else if (fitChanged || worldChanged || viewChanged) {
      stopGlide()
      camRef.current = recenterAfterResize(camRef.current, prev.view, fit, world, view)
      save(camRef.current, true)
      writeNow(camRef.current)
      syncWhole(nearFit(camRef.current, fit))
    } else {
      writeNow(camRef.current)
    }

    prevCfgRef.current = { id, fit: { ...fit }, world: { ...world }, view: { ...view } }
  }, [id, fit.x, fit.y, fit.z, world.width, world.height, view.width, view.height, layer, save, stopGlide, syncWhole, updateWillChange, writeNow])

  // Attach pointer, wheel, gesture, click-swallow and keyboard listeners to stage.
  useEffect(() => {
    const st = stage.current
    if (!st) return
    const rt = rtRef.current

    const prevTouchAction = st.style.touchAction
    if (!prevTouchAction) st.style.touchAction = "none"

    const clearSwallow = () => {
      rt.swallowClick = false
      if (rt.swallowTimer) {
        clearTimeout(rt.swallowTimer)
        rt.swallowTimer = 0
      }
    }

    const armSwallow = () => {
      clearSwallow()
      rt.swallowClick = true
      rt.swallowTimer = window.setTimeout(() => {
        rt.swallowClick = false
        rt.swallowTimer = 0
      }, SWALLOW_FALLBACK_MS)
    }

    const stagePoint = (clientX: number, clientY: number) => {
      const r = st.getBoundingClientRect()
      return { x: clientX - r.left, y: clientY - r.top }
    }

    const tryCapture = (pointerId: number) => {
      try {
        if (!st.hasPointerCapture(pointerId)) st.setPointerCapture(pointerId)
      } catch {
        // Synthetic or already-ended pointers may refuse capture.
      }
    }

    const tryRelease = (pointerId: number) => {
      try {
        if (st.hasPointerCapture(pointerId)) st.releasePointerCapture(pointerId)
      } catch {
        // Ignore if already released.
      }
    }

    const finishPointer = (pointerId: number) => {
      if (!rt.pointers.has(pointerId)) return
      rt.pointers.delete(pointerId)
      tryRelease(pointerId)

      if (rt.pointers.size === 1) {
        // One finger left after a two-finger gesture: continue panning from its current spot with zero jump.
        const rem = rt.pointers.values().next().value
        if (rem) {
          rt.lastX = rem.x
          rt.lastY = rem.y
          rem.startX = rem.x
          rem.startY = rem.y
        }
        return
      }

      if (rt.pointers.size >= 2) {
        const iter = rt.pointers.values()
        const a = iter.next().value
        const b = iter.next().value
        if (a && b) {
          rt.prevMidX = (a.x + b.x) / 2
          rt.prevMidY = (a.y + b.y) / 2
          rt.prevDist = Math.hypot(b.x - a.x, b.y - a.y)
        }
        return
      }

      const wasDragging = rt.dragging
      rt.dragging = false
      updateWillChange()
      if (wasDragging) armSwallow()
    }

    const onPointerDown = (e: PointerEvent) => {
      clearSwallow()
      if (e.pointerType === "mouse" && e.button !== 0) return
      if (e.target instanceof Element && e.target.closest(".atlas-controls, .atlas-size")) return

      stopGlide()

      const pt = stagePoint(e.clientX, e.clientY)
      rt.pointers.set(e.pointerId, {
        id: e.pointerId,
        x: pt.x,
        y: pt.y,
        startX: pt.x,
        startY: pt.y,
      })

      if (rt.pointers.size === 1) {
        rt.lastX = pt.x
        rt.lastY = pt.y
        rt.dragging = false
      } else if (rt.pointers.size === 2) {
        rt.dragging = true
        updateWillChange()
        for (const pid of rt.pointers.keys()) tryCapture(pid)
        const iter = rt.pointers.values()
        const a = iter.next().value
        const b = iter.next().value
        if (a && b) {
          rt.prevMidX = (a.x + b.x) / 2
          rt.prevMidY = (a.y + b.y) / 2
          rt.prevDist = Math.hypot(b.x - a.x, b.y - a.y)
        }
      }
    }

    const onPointerMove = (e: PointerEvent) => {
      const tracked = rt.pointers.get(e.pointerId)
      if (!tracked) return
      const pt = stagePoint(e.clientX, e.clientY)
      tracked.x = pt.x
      tracked.y = pt.y

      const { fit: curFit, world: curWorld } = cfgRef.current
      const curView = viewSize()

      if (rt.pointers.size === 1) {
        if (!rt.dragging) {
          if (Math.hypot(pt.x - tracked.startX, pt.y - tracked.startY) < DRAG_THRESHOLD) return
          rt.dragging = true
          updateWillChange()
          tryCapture(e.pointerId)
          const dx = pt.x - tracked.startX
          const dy = pt.y - tracked.startY
          rt.lastX = pt.x
          rt.lastY = pt.y
          const cur = camRef.current
          camRef.current = clampCamera({ x: cur.x + dx, y: cur.y + dy, z: cur.z }, curFit, curWorld, curView)
          movedRef.current = true
          save(camRef.current, true)
          syncWhole(nearFit(camRef.current, curFit))
          scheduleDraw()
          return
        }

        const dx = pt.x - rt.lastX
        const dy = pt.y - rt.lastY
        rt.lastX = pt.x
        rt.lastY = pt.y
        if (dx === 0 && dy === 0) return
        const cur = camRef.current
        camRef.current = clampCamera({ x: cur.x + dx, y: cur.y + dy, z: cur.z }, curFit, curWorld, curView)
        movedRef.current = true
        save(camRef.current, true)
        syncWhole(nearFit(camRef.current, curFit))
        scheduleDraw()
        return
      }

      if (rt.pointers.size >= 2) {
        const iter = rt.pointers.values()
        const a = iter.next().value
        const b = iter.next().value
        if (!a || !b) return
        const midX = (a.x + b.x) / 2
        const midY = (a.y + b.y) / 2
        const dist = Math.hypot(b.x - a.x, b.y - a.y)

        const cur = camRef.current
        let next: Camera = {
          x: cur.x + (midX - rt.prevMidX),
          y: cur.y + (midY - rt.prevMidY),
          z: cur.z,
        }
        if (rt.prevDist > 4 && dist > 4) {
          const { min, max } = limits(curFit, curWorld, curView)
          const nextZ = clamp(next.z * (dist / rt.prevDist), min, max)
          next = zoomAt(next, nextZ, midX, midY)
        }
        next = clampCamera(next, curFit, curWorld, curView)

        rt.prevMidX = midX
        rt.prevMidY = midY
        rt.prevDist = dist

        camRef.current = next
        movedRef.current = true
        save(next, true)
        syncWhole(nearFit(next, curFit))
        scheduleDraw()
      }
    }

    const onPointerUp = (e: PointerEvent) => finishPointer(e.pointerId)
    const onPointerCancel = (e: PointerEvent) => finishPointer(e.pointerId)
    const onLostCapture = (e: PointerEvent) => {
      if (e.target !== st) return
      finishPointer(e.pointerId)
    }

    const onClickCapture = (e: MouseEvent) => {
      if (!rt.swallowClick) return
      clearSwallow()
      e.preventDefault()
      e.stopPropagation()
    }

    const onWheel = (e: WheelEvent) => {
      e.preventDefault()
      stopGlide()

      const curView = viewSize()
      let dy = e.deltaY
      if (e.deltaMode === 1) dy *= 16
      else if (e.deltaMode === 2) dy *= Math.max(100, curView.height)
      if (dy === 0) return

      const pt = stagePoint(e.clientX, e.clientY)
      const { fit: curFit, world: curWorld } = cfgRef.current
      const { min, max } = limits(curFit, curWorld, curView)
      const rawFactor = Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0025))
      const factor = clamp(rawFactor, 0.5, 2)
      const cur = camRef.current
      const nextZ = clamp(cur.z * factor, min, max)
      const next = clampCamera(zoomAt(cur, nextZ, pt.x, pt.y), curFit, curWorld, curView)
      if (
        Math.abs(next.x - cur.x) < 1e-6 &&
        Math.abs(next.y - cur.y) < 1e-6 &&
        Math.abs(next.z - cur.z) < 1e-6
      ) {
        return
      }

      camRef.current = next
      movedRef.current = true
      save(next, true)
      syncWhole(nearFit(next, curFit))

      rt.wheeling = true
      updateWillChange()
      if (rt.wheelTimer) clearTimeout(rt.wheelTimer)
      rt.wheelTimer = window.setTimeout(() => {
        rt.wheelTimer = 0
        rt.wheeling = false
        updateWillChange()
      }, WHEEL_SETTLE_MS)

      scheduleDraw()
    }

    const preventGesture = (e: Event) => {
      e.preventDefault()
    }

    const onKeyDown = (e: KeyboardEvent) => {
      clearSwallow()
      if (e.ctrlKey || e.altKey || e.metaKey) return
      if (isTextField(e.target)) return

      switch (e.key) {
        case "ArrowLeft":
          e.preventDefault()
          panBy(KEY_PAN_PX, 0)
          break
        case "ArrowRight":
          e.preventDefault()
          panBy(-KEY_PAN_PX, 0)
          break
        case "ArrowUp":
          e.preventDefault()
          panBy(0, KEY_PAN_PX)
          break
        case "ArrowDown":
          e.preventDefault()
          panBy(0, -KEY_PAN_PX)
          break
        case "+":
        case "=":
          e.preventDefault()
          zoomIn()
          break
        case "-":
          e.preventDefault()
          zoomOut()
          break
        case "0":
        case "Home":
          e.preventDefault()
          whole()
          break
      }
    }

    st.addEventListener("pointerdown", onPointerDown)
    st.addEventListener("pointermove", onPointerMove)
    st.addEventListener("pointerup", onPointerUp)
    st.addEventListener("pointercancel", onPointerCancel)
    st.addEventListener("lostpointercapture", onLostCapture)
    st.addEventListener("click", onClickCapture, true)
    st.addEventListener("wheel", onWheel, { passive: false })
    st.addEventListener("gesturestart", preventGesture, { passive: false })
    st.addEventListener("gesturechange", preventGesture, { passive: false })
    st.addEventListener("keydown", onKeyDown)

    return () => {
      st.removeEventListener("pointerdown", onPointerDown)
      st.removeEventListener("pointermove", onPointerMove)
      st.removeEventListener("pointerup", onPointerUp)
      st.removeEventListener("pointercancel", onPointerCancel)
      st.removeEventListener("lostpointercapture", onLostCapture)
      st.removeEventListener("click", onClickCapture, true)
      st.removeEventListener("wheel", onWheel)
      st.removeEventListener("gesturestart", preventGesture)
      st.removeEventListener("gesturechange", preventGesture)
      st.removeEventListener("keydown", onKeyDown)

      for (const pid of rt.pointers.keys()) tryRelease(pid)
      rt.pointers.clear()
      rt.dragging = false

      if (rt.drawRaf) {
        cancelAnimationFrame(rt.drawRaf)
        rt.drawRaf = 0
      }
      if (rt.glideRaf) {
        cancelAnimationFrame(rt.glideRaf)
        rt.glideRaf = 0
      }
      rt.glideTarget = null
      rt.gliding = false

      if (rt.wheelTimer) {
        clearTimeout(rt.wheelTimer)
        rt.wheelTimer = 0
      }
      rt.wheeling = false
      clearSwallow()

      rt.willChangeOn = false
      const el = layer.current
      if (el) el.style.willChange = ""
      if (!prevTouchAction) st.style.touchAction = ""
    }
  }, [layer, panBy, save, scheduleDraw, stage, stopGlide, syncWhole, updateWillChange, viewSize, whole, zoomIn, zoomOut])

  return { zoomIn, zoomOut, whole, show, isWhole }
}
