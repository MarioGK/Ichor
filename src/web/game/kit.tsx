/**
 * Shared HUD, forged primitives, 3-column Bridge, glance cards, pure SVG art, and feel integration for Ichor.
 * Built strictly on src/web/game/types.ts, src/web/game/sigil/*, and src/web/effects/*.
 * Every existing export name and prop is preserved for page builders.
 */
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react"
import { createPortal } from "react-dom"
import { feel } from "../effects/feel.ts"
import { POWER, prefs, reducedMotion } from "../effects/prefs.ts"
import { frames, type FrameKind } from "../frames.ts"
import { sigil as sigilByNumber, vacant as vacantSigil } from "../sigils.ts"
import { svgUrl, useBeing, useSubject } from "./art.tsx"
import { beingSvg, loadBeings, registerBeingPack, resolveBeingId, type BeingState } from "./sigil/being.ts"
import { ACT_CATALOGUE, chooseFor, subjectFor, SUBJECT_CATALOGUE } from "./sigil/catalogue.ts"
import {
  classCrest,
  questState,
  stepEmblem,
  uiIcon,
  UI_ICON_NAMES,
  type ClassCrestName,
  type JudgeState,
  type QuestStateName,
  type StepName,
  type UiIconName,
} from "./sigil/icons.ts"
import { levelMark, levelTierMark, tierOfLevel, type LevelTier } from "./sigil/levels.ts"
import { PACK_P1 } from "./sigil/packs/p1.ts"
import {
  ACT_IDS,
  GROUND_IDS,
  questSigil,
  SUBJECT_IDS,
  type ActId,
  type GroundId,
  type QuestState as SigilQuestState,
  type SubjectId,
} from "./sigil/quest.ts"
import { relic, RELIC_SHOWCASE, type RelicCore, type RelicSpec } from "./sigil/relics.ts"
import {
  angel,
  angel256,
  angelSign,
  citadel,
  emptyScene,
  judge,
  judge256,
  mapGround,
  mapPiece,
  type AngelState,
  type CitadelStage,
  type CitadelState,
  type EmptySceneName,
  type MapGroundKind,
  type MapPieceName,
} from "./sigil/world.ts"
import type { Doing, Eta, GodGlance, Line, Move, QuestGlance, Stat, Tone } from "./types.ts"

registerBeingPack(PACK_P1)

export type CitadelHealth = CitadelState
export type LevelMarkNum = number
export type RelicPresetName = "sovereign" | "warden" | "forge" | "triumph" | RelicCore

const LEGACY_RELIC_PRESETS: Record<"sovereign" | "warden" | "forge" | "triumph", RelicSpec> = {
  sovereign: RELIC_SHOWCASE.pages,
  warden: RELIC_SHOWCASE.safety,
  forge: RELIC_SHOWCASE.engine,
  triumph: RELIC_SHOWCASE.speed,
}

export function relicPreset(name: RelicPresetName, opts?: Parameters<typeof relic>[1]): string {
  const spec = name in LEGACY_RELIC_PRESETS
    ? LEGACY_RELIC_PRESETS[name as keyof typeof LEGACY_RELIC_PRESETS]
    : RELIC_SHOWCASE[name as RelicCore] ?? RELIC_SHOWCASE.pages
  return relic(spec, opts)
}

export type {
  ActId,
  AngelState,
  BeingState,
  CitadelStage,
  CitadelState,
  ClassCrestName,
  Doing,
  EmptySceneName,
  Eta,
  GodGlance,
  GroundId,
  JudgeState,
  LevelTier,
  Line,
  MapGroundKind,
  MapPieceName,
  Move,
  QuestGlance,
  QuestStateName,
  RelicCore,
  RelicSpec,
  SigilQuestState,
  Stat,
  StepName,
  SubjectId,
  Tone,
  UiIconName,
}

export {
  angel,
  angel256,
  angelSign,
  beingSvg,
  chooseFor,
  citadel,
  classCrest,
  emptyScene,
  judge,
  judge256,
  levelMark,
  levelTierMark,
  loadBeings,
  mapGround,
  mapPiece,
  questSigil,
  questState,
  relic,
  stepEmblem,
  tierOfLevel,
  uiIcon,
}

// ==========================================================================
// 1. PURE SVG DATA-URL CACHE & THEME DETECTION (CSP + DOM-safety audit clean)
// ==========================================================================

const svgToDataUrl = svgUrl

/** Ichor is always dark. */
export const useThemeMode = (): "dark" | "light" => "dark"

// ==========================================================================
// 2. QUEST SIGIL RESOLVER (maps any QuestGlance to a fitting forged questSigil)
// ==========================================================================

export type QuestSigilSpec = {
  subject: SubjectId
  act: ActId
  ground: GroundId
  state: SigilQuestState
}

function hashStr(s: string): number {
  let h = 2166136261
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

export function toneToSigilState(tone?: Tone, stateText?: string): SigilQuestState {
  const low = (stateText ?? "").toLowerCase()
  if (tone === "done" || low === "live" || low.includes("delivered")) return "live"
  if (low.includes("angel") || low.includes("judge") || low.includes("trial") || low.includes("round")) return "judge"
  if (tone === "wait" || tone === "calm" || low.includes("plan") || low.includes("wait") || low.includes("queue")) {
    return "planned"
  }
  return "building"
}

/** Picks a fitting deterministic (subject, act, ground, state) for any quest from its title/gets/id. */
export function pickQuestSigil(q: {
  id?: string
  n?: number
  title?: string
  gets?: string
  tone?: Tone
  state?: string
  subject?: SubjectId
  act?: ActId
  ground?: GroundId
  /** What the Leader chose. It wins over what the title says. */
  sigil?: { subject: SubjectId; act: ActId; ground: GroundId }
  sigilState?: SigilQuestState
}): QuestSigilSpec {
  if (q.sigil && SUBJECT_IDS.includes(q.sigil.subject) && ACT_IDS.includes(q.sigil.act) && GROUND_IDS.includes(q.sigil.ground)) {
    return { ...q.sigil, state: q.sigilState ?? toneToSigilState(q.tone, q.state) }
  }
  // Else only the title counts: every page knows it, so a quest has the same picture everywhere.
  const auto = q.subject && q.act && q.ground ? "none" : chooseFor(q.title ?? "")
  const picked = auto !== "none" ? auto : undefined
  // Nearly every wish names the God, so that word says nothing about it.
  const hay = (q.title ?? "").toLowerCase().replace(/\bgod\b/g, "")
  const seed = hashStr(q.title || q.id || String(q.n ?? 0))

  let subject: SubjectId | undefined = q.subject ?? picked?.subject ?? subjectFor((q.title ?? "").replace(/\bgod\b/gi, ""))
  if (!subject) {
    let bestScore = 0
    for (const id of SUBJECT_IDS) {
      const entry = SUBJECT_CATALOGUE[id]
      let score = 0
      for (const word of entry.near) {
        if (hay.includes(word)) score += word.length
      }
      if (score > bestScore) {
        bestScore = score
        subject = id
      }
    }
    subject ??= SUBJECT_IDS[seed % SUBJECT_IDS.length]!
  }

  let act: ActId | undefined = q.act ?? picked?.act
  if (!act) {
    let bestScore = 0
    for (const id of ACT_IDS) {
      const entry = ACT_CATALOGUE[id]
      let score = 0
      for (const word of entry.near) {
        if (hay.includes(word)) score += word.length
      }
      if (score > bestScore) {
        bestScore = score
        act = id
      }
    }
    act ??= ACT_IDS[(seed >>> 5) % ACT_IDS.length]!
  }

  const ground: GroundId = q.ground ?? picked?.ground ?? GROUND_IDS[(seed >>> 9) % GROUND_IDS.length]!
  const state: SigilQuestState = q.sigilState ?? toneToSigilState(q.tone, q.state)
  return { subject, act, ground, state }
}

// ==========================================================================
// 3. SHARED CLOCK & TIME / ETA FORMATTERS ("about 25 min", smaller "at most 50")
// ==========================================================================

let clockNow = Date.now()
let clockTimer: ReturnType<typeof setInterval> | undefined
const clockListeners = new Set<() => void>()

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

if (typeof document !== "undefined") {
  document.addEventListener("visibilitychange", () => {
    if (document.hidden) stopClock()
    else if (clockListeners.size) {
      clockNow = Date.now()
      for (const f of clockListeners) f()
      startClock()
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

/** The time in steps of 30 seconds, for estimates: they must move, but not every second. */
export function useSlowClock(overrideNow?: number): number {
  const live = useSyncExternalStore(
    overrideNow === undefined ? subscribeClock : noopSubscribe,
    () => Math.floor(clockNow / 30_000) * 30_000,
    () => Math.floor(clockNow / 30_000) * 30_000,
  )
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

export function EtaText({ eta, showMax = true, className }: { eta: EtaWithMid; showMax?: boolean; className?: string }) {
  const { main, max } = formatEtaParts(eta)
  return (
    <span className={`gk-eta${className ? ` ${className}` : ""}`}>
      <span>{main}</span>
      {showMax && max && <span className="gk-eta-max">{max}</span>}
    </span>
  )
}

/** Smoothly counts up/down a number on change; snaps immediately under reduced motion or strength="none". */
export function useCountUp(target: number, opts?: { duration?: number; sound?: boolean }): number {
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
    if (opts?.sound) feel("count", { gesture: false })
    const step = (now: number) => {
      const k = Math.min(1, (now - started) / dur)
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
  const shown = useCountUp(value, { sound })
  return <span className={`gk-num${className ? ` ${className}` : ""}`}>{format(shown)}</span>
}

// ==========================================================================
// 4. GLYPH — Unified icon & emblem entry point (backed by src/web/game/sigil/icons.ts)
// ==========================================================================

const FALLBACK_STROKE_GLYPHS = {
  check: "M4.5 12.5l5 5L19.5 7",
  bolt: "M13 2L4 14h7l-1 8 9-12h-7l1-8z",
  clock: "M12 3a9 9 0 100 18 9 9 0 000-18z M12 7v5l3.5 2",
  repair: "M12 3L21 12 12 21 3 12z M12 8v5 M12 15.8v.6",
  next: "M5 12h14 M13 6l6 6-6 6",
  now: "M5 5l6 7-6 7 M13 5l6 7-6 7",
  you: "M12 2L22 12 12 22 2 12z M12 7.5v5 M12 15.8v.8",
  keys: "M3 6h18v12H3z M7 10h2 M11 10h2 M15 10h2 M8 14h8",
  info: "M12 3a9 9 0 100 18 9 9 0 000-18z M12 10.5v5.5 M12 7.5v.8",
  empty: "M12 3L21 12 12 21 3 12z",
} as const

const UI_ICON_SET = new Set<string>(UI_ICON_NAMES)
const QUEST_STATE_SET = new Set<string>(["planned", "building", "waiting", "judging", "live", "stuck"])
const STEP_SET = new Set<string>(["plan", "build", "judge"])
const CREST_SET = new Set<string>(["smith", "scout", "healer", "mason", "seer", "warden"])

export type GlyphName =
  | keyof typeof FALLBACK_STROKE_GLYPHS
  | UiIconName
  | QuestStateName
  | StepName
  | ClassCrestName

export function Glyph({
  name,
  size = 15,
  active = true,
  className,
}: {
  name: GlyphName
  size?: number
  active?: boolean
  className?: string
}) {
  const theme = useThemeMode()

  if (UI_ICON_SET.has(name)) {
    const svg = uiIcon(name as UiIconName, { tone: theme, active, size })
    return <img className={`gk-art-img${className ? ` ${className}` : ""}`} src={svgToDataUrl(svg)} width={size} height={size} alt="" aria-hidden="true" draggable={false} />
  }
  if (QUEST_STATE_SET.has(name)) {
    const svg = questState(name as QuestStateName, { tone: theme, active, size })
    return <img className={`gk-art-img${className ? ` ${className}` : ""}`} src={svgToDataUrl(svg)} width={size} height={size} alt="" aria-hidden="true" draggable={false} />
  }
  if (STEP_SET.has(name)) {
    const svg = stepEmblem(name as StepName, { tone: theme, active, size })
    return <img className={`gk-art-img${className ? ` ${className}` : ""}`} src={svgToDataUrl(svg)} width={size} height={size} alt="" aria-hidden="true" draggable={false} />
  }
  if (CREST_SET.has(name)) {
    const svg = classCrest(name as ClassCrestName, { tone: theme, active, size })
    return <img className={`gk-art-img${className ? ` ${className}` : ""}`} src={svgToDataUrl(svg)} width={size} height={size} alt="" aria-hidden="true" draggable={false} />
  }

  const d = FALLBACK_STROKE_GLYPHS[name as keyof typeof FALLBACK_STROKE_GLYPHS] ?? FALLBACK_STROKE_GLYPHS.empty
  return (
    <svg
      className={`gk-icon${className ? ` ${className}` : ""}`}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      aria-hidden="true"
    >
      <path d={d} />
    </svg>
  )
}

// ==========================================================================
// 5. KEYBOARD SHORTCUT REGISTRY (? opens KeysHelp)
// ==========================================================================

export type KeyBinding = {
  key: string
  label: string
  group?: string
  run: (e: KeyboardEvent) => void | boolean
  allowInInput?: boolean
}

type RegisteredBinding = KeyBinding & { id: string }

const keyBindings = new Map<string, RegisteredBinding>()
const keyListeners = new Set<() => void>()
let cachedBindings: RegisteredBinding[] = []

function emitKeys() {
  cachedBindings = [...keyBindings.values()]
  for (const f of keyListeners) f()
}

function subscribeKeys(fn: () => void) {
  keyListeners.add(fn)
  return () => { keyListeners.delete(fn) }
}

function isEditable(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  return !!target.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')
}

let globalKeyAttached = false
function attachGlobalKeys() {
  if (globalKeyAttached || typeof window === "undefined") return
  globalKeyAttached = true
  window.addEventListener("keydown", e => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const editing = isEditable(e.target)
    const list = cachedBindings
    for (let i = list.length - 1; i >= 0; i--) {
      const b = list[i]!
      if (b.key !== e.key) continue
      if (editing && !b.allowInInput) continue
      const res = b.run(e)
      if (res !== false) e.preventDefault()
      return
    }
  })
}

/** Register keyboard shortcuts for the current page/component; automatically shown when pressing `?`. */
export function useKeys(bindings: readonly KeyBinding[], active = true) {
  const scopeId = useId()
  const ref = useRef(bindings)
  ref.current = bindings

  useEffect(() => {
    if (!active) return
    attachGlobalKeys()
    const ids: string[] = []
    ref.current.forEach((b, i) => {
      const id = `${scopeId}:${i}`
      ids.push(id)
      keyBindings.set(id, { ...b, id, run: e => ref.current[i]?.run(e) })
    })
    emitKeys()
    return () => {
      for (const id of ids) keyBindings.delete(id)
      emitKeys()
    }
  }, [active, scopeId, bindings.map(b => `${b.key}:${b.label}`).join("|")])
}

/** Press `?` anywhere to open a forged sheet listing every active shortcut. */
export function KeysHelp({ extra }: { extra?: readonly { key: string; label: string; group?: string }[] }) {
  const [open, setOpen] = useState(false)
  const registered = useSyncExternalStore(subscribeKeys, () => cachedBindings, () => cachedBindings)

  useKeys(
    [{ key: "?", label: "Show keyboard shortcuts", group: "General", run: () => setOpen(v => !v) }],
    true,
  )

  const rows = useMemo(() => {
    const seen = new Set<string>()
    const out: { key: string; label: string; group: string }[] = []
    for (const item of [...registered, ...(extra ?? [])]) {
      const sig = `${item.key}::${item.label}`
      if (seen.has(sig)) continue
      seen.add(sig)
      out.push({ key: item.key, label: item.label, group: item.group ?? "Page" })
    }
    return out
  }, [registered, extra])

  return (
    <Sheet open={open} onClose={() => setOpen(false)} title="Keyboard shortcuts" subtitle="Press ? to toggle, Escape to close" tone="calm">
      <div className="gk-keys-grid">
        {rows.map(r => (
          <div className="gk-keys-row" key={`${r.key}:${r.label}`}>
            <span>{r.label}</span>
            <span className="gk-keys-combo">
              <kbd className="gk-kbd">{r.key}</kbd>
            </span>
          </div>
        ))}
      </div>
    </Sheet>
  )
}

// ==========================================================================
// 6. PRIMITIVES: Bridge, Plate, Button, Tag, SigilFrame, Meter, Ring, Tabs,
//    Tip, Sheet, Empty, Skeleton, Toast, List
// ==========================================================================

export type BridgeProps = {
  /** Left column on desktop: Hud (what it is) and You (gold action plate). */
  lead: ReactNode
  /** Middle column on desktop: Now (active beings) and Left (checklist + why). */
  work: ReactNode
  /** Right column on desktop: Stats (developer ledger) and Done (folded). */
  rail: ReactNode
  className?: string
}

/** Three-column desktop bridge (1440x900) that stacks in exact 5-second glance order on phone. */
export function Bridge({ lead, work, rail, className }: BridgeProps) {
  return (
    <div className={`gk-bridge${className ? ` ${className}` : ""}`}>
      <div className="gk-bridge-col">{lead}</div>
      <div className="gk-bridge-col">{work}</div>
      <div className="gk-bridge-col">{rail}</div>
    </div>
  )
}

export type PlateProps = {
  tone?: Tone
  cut?: "sm" | "md" | "lg"
  pad?: "sm" | "md" | "lg"
  flush?: boolean
  interactive?: boolean
  selected?: boolean
  as?: "div" | "section" | "article" | "aside" | "header"
  children: ReactNode
} & Omit<ComponentPropsWithoutRef<"div">, "children">

export function Plate({
  tone = "calm",
  cut = "md",
  pad = "md",
  flush,
  interactive,
  selected,
  as: TagEl = "div",
  className,
  children,
  ...rest
}: PlateProps) {
  return (
    <TagEl
      {...rest}
      className={`gk-plate${className ? ` ${className}` : ""}`}
      data-tone={tone}
      data-cut={cut}
      data-pad={pad}
      data-flush={flush || undefined}
      data-interactive={interactive || undefined}
      data-selected={selected || undefined}
    >
      <span className="gk-plate-tick" aria-hidden="true" />
      {children}
    </TagEl>
  )
}

export type ButtonKind = "main" | "quiet" | "danger" | "you"

export type ButtonProps = {
  kind?: ButtonKind
  size?: "sm" | "md" | "lg"
  asksFirst?: boolean
  confirmLabel?: string
  tip?: string
  shortcut?: string
  icon?: ReactNode
  loading?: boolean
  full?: boolean
  feelKind?: "press" | "switch" | "open" | "close" | "tick" | "send" | "arm" | false
  children: ReactNode
} & Omit<ComponentPropsWithoutRef<"button">, "children">

export function Button({
  kind = "quiet",
  size = "md",
  asksFirst,
  confirmLabel,
  tip,
  shortcut,
  icon,
  loading,
  full,
  feelKind,
  disabled,
  className,
  onClick,
  onBlur,
  onKeyDown,
  children,
  type = "button",
  ...rest
}: ButtonProps) {
  const needsConfirm = asksFirst ?? kind === "danger"
  const [armed, setArmed] = useState(false)
  const armTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  const clearArm = useCallback(() => {
    if (armTimer.current !== undefined) {
      clearTimeout(armTimer.current)
      armTimer.current = undefined
    }
    setArmed(false)
  }, [])

  useEffect(() => () => {
    if (armTimer.current !== undefined) clearTimeout(armTimer.current)
  }, [])

  const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
    if (disabled || loading) return
    if (needsConfirm && !armed) {
      e.preventDefault()
      setArmed(true)
      feel("arm", { el: e.currentTarget })
      armTimer.current = setTimeout(() => setArmed(false), 4000)
      return
    }
    if (armed) clearArm()
    if (feelKind !== false) {
      feel(feelKind ?? (kind === "main" || kind === "you" ? "send" : "press"), { el: e.currentTarget })
    }
    onClick?.(e)
  }

  const handleKeyDown = (e: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (armed && e.key === "Escape") {
      e.stopPropagation()
      clearArm()
      feel("close", { el: e.currentTarget })
    }
    onKeyDown?.(e)
  }

  const handleBlur = (e: React.FocusEvent<HTMLButtonElement>) => {
    if (armed) clearArm()
    onBlur?.(e)
  }

  const btn = (
    <button
      {...rest}
      type={type}
      disabled={disabled || loading}
      className={`gk-btn${className ? ` ${className}` : ""}`}
      data-kind={kind}
      data-size={size}
      data-full={full || undefined}
      data-armed={armed || undefined}
      aria-live={needsConfirm ? "polite" : undefined}
      onClick={handleClick}
      onKeyDown={handleKeyDown}
      onBlur={handleBlur}
    >
      {loading ? <span className="gk-btn-spin" aria-hidden="true" /> : icon}
      <span className="gk-btn-label">{armed ? (confirmLabel ?? "Tap again") : children}</span>
      {shortcut && !armed && <kbd className="gk-kbd" aria-hidden="true">{shortcut}</kbd>}
    </button>
  )

  return tip ? <Tip text={tip} tone={kind === "you" ? "you" : kind === "danger" ? "bad" : undefined}>{btn}</Tip> : btn
}

export type TagProps = {
  tone?: Tone
  size?: "sm" | "md"
  pulse?: boolean
  shape?: "dot" | "check" | "bolt" | "repair" | "none"
  tip?: string
  children: ReactNode
  className?: string
}

export function Tag({ tone = "calm", size = "sm", pulse, shape = "dot", tip, children, className }: TagProps) {
  const el = (
    <span className={`gk-tag${className ? ` ${className}` : ""}`} data-tone={tone} data-size={size} data-pulse={pulse || undefined}>
      {shape === "dot" && <span className="gk-tag-dot" aria-hidden="true" />}
      {shape === "check" && <Glyph name="check" size={12} />}
      {shape === "bolt" && <Glyph name="bolt" size={12} />}
      {shape === "repair" && <Glyph name="repair" size={12} />}
      <span className="gk-tag-text">{children}</span>
    </span>
  )
  return tip ? <Tip text={tip} tone={tone}>{el}</Tip> : el
}

export type SigilRole =
  | FrameKind
  | Doing["kind"]
  | "quest"
  | "citadel"
  | "angel"
  | "judge-emblem"
  | "relic"
  | "empty"

export type SigilFrameProps = {
  sigil?: number
  src?: string
  kind?: SigilRole
  tone?: Tone
  size?: number
  level?: number
  active?: boolean
  vacant?: boolean
  label?: string
  className?: string
  /** Optional quest sigil spec or QuestGlance summary for kind="quest". */
  quest?: Omit<Partial<QuestSigilSpec>, "state"> & {
    id?: string
    n?: number
    title?: string
    gets?: string
    tone?: Tone
    state?: string
    sigil?: QuestGlance["sigil"]
    sigilState?: SigilQuestState
  }
  /** Optional leader/being identifier (name or 1-based index) for beingSvg. */
  being?: string | number
  /** Explicit being animation/expression state (resting | working | fighting | won). */
  beingState?: BeingState
  /** Citadel stage & health for kind="citadel" or kind="workspace". */
  citadelStage?: CitadelStage
  citadelHealth?: CitadelHealth
  /** Judge emblem state for kind="judge-emblem". */
  judgeState?: JudgeState
  /** Relic spec or preset for kind="relic". */
  relic?: RelicSpec | RelicPresetName
  /** Empty scene name for kind="empty". */
  emptyKind?: EmptySceneName | "quests" | "heroes" | "trophies"
  /** Lit arterial red glow (automatically enabled for live quest sigils). */
  glow?: boolean
}

const FRAME_STROKES: Record<Tone, string> = {
  calm: "var(--silver-mid)",
  run: "var(--blood-bright)",
  you: "var(--gold)",
  wait: "var(--wait)",
  done: "var(--blood-bright)",
  bad: "var(--bad-bright)",
}

/**
 * Unified forged SVG art frame:
 * - kind="quest": pure questSigil() from src/web/game/sigil/quest.ts (state baked into frame, small & large)
 * - kind="leader"|"builder"|"checker"|"judge": pure beingSvg() from src/web/game/sigil/being.ts (state shown by eyes & light planes, NO corner red bobble)
 * - kind="citadel"|"workspace": pure citadel() from src/web/game/sigil/world.ts
 * - kind="judge-emblem": pure judge() from src/web/game/sigil/world.ts
 * - kind="relic": pure relic()/relicPreset() from src/web/game/sigil/world.ts
 * - kind="empty": pure emptyScene() from src/web/game/sigil/world.ts
 * - custom `src` or `vacant` or `room`/`person`/`ichor`: framed sigil SVG
 */
export function SigilFrame({
  sigil,
  src,
  kind = "leader",
  tone = "calm",
  size = 38,
  level,
  active,
  vacant,
  label,
  className,
  quest,
  being,
  beingState,
  citadelStage = 4,
  citadelHealth,
  judgeState = "fighting",
  relic: relicProp = "sovereign",
  emptyKind = "no-quests",
  glow,
}: SigilFrameProps) {
  const theme = useThemeMode()
  const isBeingKind = !src && !vacant && (kind === "leader" || kind === "builder" || kind === "checker" || kind === "judge")
  const beingInput = isBeingKind
    ? (being ?? (sigil !== undefined ? Math.max(1, sigil) : kind === "judge" ? "vesper" : "sable"))
    : undefined
  const beingCanonicalId = beingInput !== undefined ? resolveBeingId(beingInput) : undefined
  const beingReady = useBeing(beingCanonicalId)
  const spec = useMemo(
    () => (kind === "quest" && !src && !vacant ? pickQuestSigil({ ...quest, tone: quest?.tone ?? tone }) : undefined),
    [kind, src, vacant, quest, tone],
  )
  const subjectReady = useSubject(spec?.subject)

  // Compute pure SVG art URL for all new forged art kinds.
  const art = useMemo<{ url: string; w: number; h: number; isLive?: boolean } | null>(() => {
    if (src || vacant) return null
    if (spec) {
      if (!subjectReady) return { url: "", w: size, h: size }
      const svg = questSigil(spec.subject, spec.act, spec.ground, spec.state, { theme, size })
      return { url: svgToDataUrl(svg), w: size, h: size, isLive: spec.state === "live" }
    }
    if (isBeingKind && beingCanonicalId) {
      const st: BeingState =
        beingState ??
        (tone === "done"
          ? "won"
          : kind === "judge" && active
            ? "fighting"
            : active || tone === "run"
              ? "working"
              : "resting")
      const svg = beingSvg(beingCanonicalId, level ?? 1, st, { theme, size })
      return { url: svgToDataUrl(svg), w: size, h: size, isLive: st === "won" }
    }
    if (kind === "citadel" || kind === "workspace") {
      const health: CitadelHealth = citadelHealth ?? (tone === "bad" ? "cracked" : "whole")
      const w = Math.round(size * (160 / 112))
      const svg = citadel(citadelStage, health, { tone: theme, active: active ?? tone !== "calm", size: w })
      return { url: svgToDataUrl(svg), w, h: size, isLive: tone === "done" }
    }
    if (kind === "judge-emblem" || kind === "angel") {
      const svg = size >= 96
        ? angel256(judgeState, { tone: theme, active: judgeState !== "waiting", size })
        : angel(judgeState, { tone: theme, active: judgeState !== "waiting", size })
      return { url: svgToDataUrl(svg), w: size, h: size, isLive: judgeState === "beaten" }
    }
    if (kind === "relic") {
      const svg =
        typeof relicProp === "string"
          ? relicPreset(relicProp, { tone: theme, active: true, size })
          : relic(relicProp, { tone: theme, active: true, size })
      return { url: svgToDataUrl(svg), w: size, h: size, isLive: true }
    }
    if (kind === "empty") {
      const alias: Record<string, EmptySceneName> = {
        quests: "no-quests",
        heroes: "no-heroes",
        trophies: "archive",
      }
      const resolved = alias[emptyKind] ?? (emptyKind as EmptySceneName)
      const w = Math.round(size * (160 / 96))
      const svg = emptyScene(resolved, { tone: theme, active: false, size: w })
      return { url: svgToDataUrl(svg), w, h: size }
    }
    return null
  }, [beingReady, spec, subjectReady, src, vacant, kind, isBeingKind, beingCanonicalId, tone, theme, size, beingState, active, level, citadelHealth, citadelStage, judgeState, relicProp, emptyKind])

  const litGlow = glow ?? (art?.isLive || tone === "done")

  if (art) {
    return (
      <span
        className={`gk-sigil face${className ? ` ${className}` : ""}`}
        data-tone={tone}
        data-glow={litGlow || undefined}
        role={label ? "img" : undefined}
        aria-label={label}
        aria-hidden={label ? undefined : true}
        style={{ width: art.w, height: art.h }}
      >
        {art.url && <img className="gk-art-img" src={art.url} width={art.w} height={art.h} alt="" aria-hidden="true" draggable={false} />}
        {level !== undefined && kind !== "leader" && kind !== "builder" && kind !== "checker" && kind !== "judge" && (
          <span className="gk-sigil-lv" aria-hidden="true">{level}</span>
        )}
      </span>
    )
  }

  const fk: FrameKind = kind === "room" ? "room" : kind === "person" ? "person" : kind === "ichor" ? "workspace" : "leader"
  const f = frames[fk]
  const imgSrc = vacant ? vacantSigil : (src ?? sigilByNumber(sigil ?? 1))
  return (
    <span
      className={`gk-sigil face${vacant ? " nobody" : ""}${className ? ` ${className}` : ""}`}
      data-tone={tone}
      data-glow={litGlow || undefined}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      style={{ width: size, height: size }}
    >
      <svg width={size} height={size} viewBox="0 0 64 64" aria-hidden="true">
        <path
          d={f.d}
          fill="#08090c"
          stroke={FRAME_STROKES[tone]}
          strokeWidth={2.5}
          strokeLinejoin="round"
          strokeDasharray={vacant ? "6 4" : undefined}
        />
        <image href={imgSrc} x={f.x} y={f.y} width={f.s} height={f.s} />
      </svg>
      {level !== undefined && <span className="gk-sigil-lv" aria-hidden="true">{level}</span>}
    </span>
  )
}

export type ProgressParts = {
  done: number
  active?: number
  repair?: number
  total: number
}

export type MeterProps = {
  value: number
  parts?: ProgressParts
  tone?: Tone
  label?: string
  ariaLabel?: string
  showPercent?: boolean
  size?: "sm" | "md"
  className?: string
}

export function Meter({ value, parts, tone = "run", label, ariaLabel, showPercent, size = "md", className }: MeterProps) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0))
  const pct = Math.round(clamped * 100)
  const useSegments = parts && parts.total > 0 && parts.total <= 12

  return (
    <div
      className={`gk-meter${className ? ` ${className}` : ""}`}
      data-tone={tone}
      data-size={size}
      data-way=""
      role="progressbar"
      aria-label={ariaLabel ?? label ?? "Progress"}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
    >
      {(label || showPercent) && (
        <div className="gk-meter-head">
          <span>{label ?? ""}</span>
          {showPercent && (
            <span className="gk-meter-pct">
              {parts && parts.total > 0 ? `${parts.done}/${parts.total} · ` : ""}
              {pct}%
            </span>
          )}
        </div>
      )}
      {useSegments ? (
        <div className="gk-meter-segs">
          {Array.from({ length: parts.total }, (_, i) => {
            const done = parts.done
            const repair = parts.repair ?? 0
            const active = parts.active ?? 0
            const s = i < done ? "done" : i < done + repair ? "repair" : i < done + repair + active ? "active" : "next"
            return <span key={i} className="gk-meter-seg" data-s={s} />
          })}
        </div>
      ) : (
        <div className="gk-meter-track">
          {parts && parts.total > 0 && (parts.active ?? 0) > 0 && (
            <span
              className="gk-meter-active"
              style={{ transform: `scaleX(${Math.min(1, (parts.done + (parts.active ?? 0) + (parts.repair ?? 0)) / parts.total)})` }}
            />
          )}
          {parts && parts.total > 0 && (parts.repair ?? 0) > 0 && (
            <span
              className="gk-meter-repair"
              style={{ transform: `scaleX(${Math.min(1, (parts.done + (parts.repair ?? 0)) / parts.total)})` }}
            />
          )}
          <span className="gk-meter-fill" style={{ transform: `scaleX(${clamped})` }} />
        </div>
      )}
    </div>
  )
}

export type RingProps = {
  value: number
  parts?: ProgressParts
  tone?: Tone
  size?: number
  stroke?: number
  label?: string
  sublabel?: string
  center?: ReactNode
  className?: string
}

export function Ring({
  value,
  parts,
  tone = "run",
  size = 56,
  stroke = 4.5,
  label,
  sublabel,
  center,
  className,
}: RingProps) {
  const clamped = Math.max(0, Math.min(1, Number.isFinite(value) ? value : 0))
  const pct = Math.round(clamped * 100)
  const r = (size - stroke) / 2
  const c = 2 * Math.PI * r
  const offset = c * (1 - clamped)

  return (
    <div
      className={`gk-ring${className ? ` ${className}` : ""}`}
      data-tone={tone}
      data-goal=""
      style={{ width: size, height: size }}
      role="progressbar"
      aria-label={label ?? "Progress"}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={pct}
    >
      <svg width={size} height={size} viewBox={`0 0 ${size} ${size}`} aria-hidden="true">
        <circle className="gk-ring-track" cx={size / 2} cy={size / 2} r={r} strokeWidth={stroke} />
        <circle
          className="gk-ring-fill"
          cx={size / 2}
          cy={size / 2}
          r={r}
          strokeWidth={stroke}
          strokeDasharray={c}
          strokeDashoffset={offset}
        />
      </svg>
      <div className="gk-ring-center">
        {center ?? (
          <div>
            <div className="gk-ring-val">{parts && parts.total > 0 ? `${parts.done}/${parts.total}` : `${pct}%`}</div>
            {sublabel && <div className="gk-ring-sub">{sublabel}</div>}
          </div>
        )}
      </div>
    </div>
  )
}

export type TabItem = {
  id: string
  label: string
  count?: number
  tone?: Tone
  icon?: ReactNode
  tip?: string
  disabled?: boolean
}

export type TabsProps = {
  items: readonly TabItem[]
  value: string
  onChange: (id: string) => void
  label: string
  orientation?: "horizontal" | "vertical"
  allowReselect?: boolean
  className?: string
}

export function Tabs({
  items,
  value,
  onChange,
  label,
  orientation = "horizontal",
  allowReselect = false,
  className,
}: TabsProps) {
  const btnRefs = useRef<(HTMLButtonElement | null)[]>([])

  const select = (id: string, el?: HTMLElement | null) => {
    if (!allowReselect && id === value) return
    feel("switch", { el })
    onChange(id)
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const enabled = items.map((it, i) => ({ it, i })).filter(x => !x.it.disabled)
    if (!enabled.length) return
    const curPos = enabled.findIndex(x => x.it.id === value)
    const nextKey = orientation === "vertical" ? "ArrowDown" : "ArrowRight"
    const prevKey = orientation === "vertical" ? "ArrowUp" : "ArrowLeft"
    let nextPos = curPos
    if (e.key === nextKey) nextPos = curPos < 0 ? 0 : (curPos + 1) % enabled.length
    else if (e.key === prevKey) nextPos = curPos < 0 ? enabled.length - 1 : (curPos - 1 + enabled.length) % enabled.length
    else if (e.key === "Home") nextPos = 0
    else if (e.key === "End") nextPos = enabled.length - 1
    else return
    e.preventDefault()
    const target = enabled[nextPos]!
    const btn = btnRefs.current[target.i]
    btn?.focus()
    select(target.it.id, btn)
  }

  const hasSelected = items.some(it => it.id === value && !it.disabled)
  const firstEnabledIdx = items.findIndex(it => !it.disabled)

  return (
    <div
      className={`gk-tabs${className ? ` ${className}` : ""}`}
      role="tablist"
      aria-label={label}
      aria-orientation={orientation === "vertical" ? "vertical" : undefined}
      data-orientation={orientation}
      onKeyDown={onKeyDown}
    >
      {items.map((it, i) => {
        const selected = it.id === value
        const btn = (
          <button
            key={it.id}
            ref={el => { btnRefs.current[i] = el }}
            type="button"
            role="tab"
            className="gk-tab"
            aria-selected={selected}
            tabIndex={selected || (!hasSelected && i === firstEnabledIdx) ? 0 : -1}
            disabled={it.disabled}
            data-tone={it.tone ?? "run"}
            onClick={e => select(it.id, e.currentTarget)}
          >
            {it.icon}
            <span className="gk-tab-label">{it.label}</span>
            {it.count !== undefined && it.count > 0 && (
              <span className="gk-tab-count" data-tone={it.tone ?? "calm"}>{it.count}</span>
            )}
          </button>
        )
        return it.tip ? <Tip key={it.id} text={it.tip} tone={it.tone}>{btn}</Tip> : btn
      })}
    </div>
  )
}

// --- Tip (hover, keyboard focus, AND tap on phone; viewport-clamped portal; live readout) ---

let tipLiveListener: ((msg: string) => void) | undefined
function announceTip(msg: string) {
  tipLiveListener?.(msg)
}

const openTipClosers = new Map<string, () => void>()
function claimOpenTip(id: string, close: () => void) {
  for (const [otherId, closeOther] of [...openTipClosers.entries()]) {
    if (otherId !== id) closeOther()
  }
  openTipClosers.set(id, close)
}
function releaseOpenTip(id: string) {
  openTipClosers.delete(id)
}

export type TipProps = {
  text: string
  title?: string
  tone?: Tone
  block?: boolean
  triggerLabel?: string
  trigger?: ReactNode
  children?: ReactNode
  className?: string
}

export function Tip({ text, title, tone, block, triggerLabel, trigger, children, className }: TipProps) {
  const tipId = useId()
  const wrapRef = useRef<HTMLSpanElement | null>(null)
  const popRef = useRef<HTMLDivElement | null>(null)
  const [open, setOpen] = useState(false)
  const [pinned, setPinned] = useState(false)
  const openRef = useRef(false)
  const pinnedRef = useRef(false)
  openRef.current = open
  pinnedRef.current = pinned
  const pointerDownTypeRef = useRef<string | null>(null)
  const wasOpenAtDownRef = useRef(false)
  const lastTouchAtRef = useRef(0)
  const [pos, setPos] = useState<{ left: number; top: number; maxWidth?: number; maxHeight?: number }>({
    left: -9999,
    top: -9999,
  })

  const closeTip = useCallback(() => {
    releaseOpenTip(tipId)
    openRef.current = false
    pinnedRef.current = false
    setOpen(false)
    setPinned(false)
  }, [tipId])

  const openTip = useCallback((pin: boolean, announce = true) => {
    claimOpenTip(tipId, closeTip)
    openRef.current = true
    if (pin) pinnedRef.current = true
    setOpen(true)
    if (pin) setPinned(true)
    if (announce) announceTip(title ? `${title}. ${text}` : text)
  }, [tipId, closeTip, title, text])

  useEffect(() => () => releaseOpenTip(tipId), [tipId])

  const place = useCallback(() => {
    const anchor = wrapRef.current
    const pop = popRef.current
    if (!anchor || !pop) return
    const pad = 10
    const gap = 8
    const vv = window.visualViewport
    const vvLeft = vv ? vv.offsetLeft : 0
    const vvTop = vv ? vv.offsetTop : 0
    const vvW = vv ? vv.width : window.innerWidth
    const vvH = vv ? vv.height : window.innerHeight
    const cs = getComputedStyle(pop)
    const safeTop = Number.parseFloat(cs.scrollPaddingTop) || 0
    const safeBottom = Number.parseFloat(cs.scrollPaddingBottom) || 0
    const safeLeft = Number.parseFloat(cs.scrollPaddingLeft) || 0
    const safeRight = Number.parseFloat(cs.scrollPaddingRight) || 0

    const minLeft = vvLeft + pad + safeLeft
    const maxRight = Math.max(minLeft + 120, vvLeft + vvW - pad - safeRight)
    const minTop = vvTop + pad + safeTop
    let bottomLimit = vvTop + vvH - pad - safeBottom

    const tabbar = document.querySelector(".tabbar")
    if (tabbar) {
      const tcs = getComputedStyle(tabbar)
      if (tcs.display !== "none" && tcs.visibility !== "hidden") {
        const tr = tabbar.getBoundingClientRect()
        if (tr.height > 0 && tr.top > minTop + 32 && tr.top - pad < bottomLimit) {
          bottomLimit = tr.top - pad
        }
      }
    }

    const availW = Math.max(120, Math.min(300, Math.floor(maxRight - minLeft)))
    const availH = Math.max(48, Math.floor(bottomLimit - minTop))
    // Reset position before measuring so a stale `left` near the right edge never squishes shrink-to-fit width.
    pop.style.left = "0px"
    pop.style.top = "0px"
    pop.style.maxWidth = `${availW}px`
    pop.style.maxHeight = `${availH}px`

    const ar = anchor.getBoundingClientRect()
    const pr = pop.getBoundingClientRect()
    let left = ar.left + ar.width / 2 - pr.width / 2
    left = Math.max(minLeft, Math.min(Math.max(minLeft, maxRight - pr.width), left))

    const spaceAbove = ar.top - gap - minTop
    const spaceBelow = bottomLimit - (ar.bottom + gap)
    let top: number
    if (pr.height <= spaceAbove) {
      top = ar.top - pr.height - gap
    } else if (pr.height <= spaceBelow) {
      top = ar.bottom + gap
    } else if (spaceBelow >= spaceAbove) {
      top = ar.bottom + gap
    } else {
      top = ar.top - pr.height - gap
    }
    top = Math.max(minTop, Math.min(Math.max(minTop, bottomLimit - pr.height), top))

    const rLeft = Math.round(left)
    const rTop = Math.round(top)
    pop.style.left = `${rLeft}px`
    pop.style.top = `${rTop}px`
    setPos({ left: rLeft, top: rTop, maxWidth: availW, maxHeight: availH })
  }, [])

  useLayoutEffect(() => {
    if (!open) return
    place()
  }, [open, text, title, place])

  useEffect(() => {
    if (!open) return
    const onScrollOrResize = () => place()
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        closeTip()
      }
    }
    const onDocPointer = (e: PointerEvent) => {
      const target = e.target as Node | null
      if (wrapRef.current?.contains(target) || popRef.current?.contains(target)) return
      closeTip()
    }
    window.addEventListener("scroll", onScrollOrResize, true)
    window.addEventListener("resize", onScrollOrResize)
    window.visualViewport?.addEventListener("resize", onScrollOrResize)
    window.visualViewport?.addEventListener("scroll", onScrollOrResize)
    window.addEventListener("keydown", onKey, true)
    document.addEventListener("pointerdown", onDocPointer, true)
    return () => {
      window.removeEventListener("scroll", onScrollOrResize, true)
      window.removeEventListener("resize", onScrollOrResize)
      window.visualViewport?.removeEventListener("resize", onScrollOrResize)
      window.visualViewport?.removeEventListener("scroll", onScrollOrResize)
      window.removeEventListener("keydown", onKey, true)
      document.removeEventListener("pointerdown", onDocPointer, true)
    }
  }, [open, place, closeTip])

  const onPointerDown = (e: ReactPointerEvent<HTMLSpanElement>) => {
    pointerDownTypeRef.current = e.pointerType
    wasOpenAtDownRef.current = openRef.current
    if (e.pointerType === "touch") lastTouchAtRef.current = Date.now()
    if (!children) return
    if (e.pointerType !== "touch") return
    const target = e.target as Element | null
    const interactive = target?.closest("button, a, input, select, textarea")
    if (!interactive) {
      e.preventDefault()
      if (pinnedRef.current && openRef.current) {
        closeTip()
      } else {
        feel("press", { silent: true })
        openTip(true)
      }
    } else {
      openTip(false)
    }
  }

  if (!text) return <>{children}</>

  const portal =
    open && typeof document !== "undefined"
      ? createPortal(
          <div
            ref={popRef}
            id={tipId}
            role="tooltip"
            className="gk-tip-pop"
            data-tone={tone}
            style={{
              left: pos.left,
              top: pos.top,
              maxWidth: pos.maxWidth,
              maxHeight: pos.maxHeight,
            }}
          >
            {title && <span className="gk-tip-title">{title}</span>}
            <span>{text}</span>
          </div>,
          document.body,
        )
      : null

  return (
    <>
      <span
        ref={wrapRef}
        className={`gk-tip-wrap${className ? ` ${className}` : ""}`}
        data-block={block || undefined}
        aria-describedby={children && open ? tipId : undefined}
        onMouseEnter={() => {
          if (Date.now() - lastTouchAtRef.current < 500) return
          if (!pinnedRef.current) openTip(false, false)
        }}
        onMouseLeave={() => {
          if (Date.now() - lastTouchAtRef.current < 500) return
          if (!pinnedRef.current) closeTip()
        }}
        onFocusCapture={() => {
          if (!children && (pointerDownTypeRef.current !== null || Date.now() - lastTouchAtRef.current < 400)) return
          openTip(false)
        }}
        onBlurCapture={e => {
          const rel = e.relatedTarget as Node | null
          if (!wrapRef.current?.contains(rel) && !popRef.current?.contains(rel)) {
            closeTip()
          }
        }}
        onPointerDown={onPointerDown}
      >
        {children ?? (
          <button
            type="button"
            className="gk-tip-btn"
            aria-label={triggerLabel ?? title ?? "Details"}
            aria-expanded={open}
            aria-describedby={open ? tipId : undefined}
            onClick={e => {
              const pt = pointerDownTypeRef.current
              pointerDownTypeRef.current = null
              if (pt === "touch" || Date.now() - lastTouchAtRef.current < 400) {
                if (wasOpenAtDownRef.current) closeTip()
                else openTip(true)
              } else if (pinnedRef.current) {
                closeTip()
              } else {
                openTip(true)
              }
            }}
          >
            {trigger ?? <Glyph name="info" size={16} />}
          </button>
        )}
      </span>
      {portal}
    </>
  )
}

export function TipAnnouncer() {
  const [msg, setMsg] = useState("")
  useEffect(() => {
    let t: ReturnType<typeof setTimeout> | undefined
    tipLiveListener = text => {
      setMsg("")
      requestAnimationFrame(() => setMsg(text))
      if (t !== undefined) clearTimeout(t)
      t = setTimeout(() => setMsg(""), 4000)
    }
    return () => {
      tipLiveListener = undefined
      if (t !== undefined) clearTimeout(t)
    }
  }, [])
  return <div className="gk-sr" role="status" aria-live="polite" aria-atomic="true">{msg}</div>
}

// --- Sheet ---

const FOCUSABLE =
  'a[href], button:not(:disabled), input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

export type SheetProps = {
  open: boolean
  onClose: () => void
  title: string
  subtitle?: string
  tone?: Tone
  headerExtra?: ReactNode
  footer?: ReactNode
  children: ReactNode
}

export function Sheet({ open, onClose, title, subtitle, tone = "calm", headerExtra, footer, children }: SheetProps) {
  const titleId = useId()
  const sheetRef = useRef<HTMLDivElement | null>(null)
  const triggerRef = useRef<HTMLElement | null>(null)
  const [dragY, setDragY] = useState(0)
  const dragStart = useRef<{ y: number; at: number } | null>(null)
  const [vv, setVv] = useState<{ h?: number; kb: number }>({ kb: 0 })

  useEffect(() => {
    if (!open) return
    triggerRef.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    feel("open")
    const prevOverflow = document.body.style.overflow
    document.body.style.overflow = "hidden"

    const focusInside = () => {
      const box = sheetRef.current
      if (!box || box.contains(document.activeElement)) return
      const first = box.querySelector<HTMLElement>(FOCUSABLE)
      ;(first ?? box).focus({ preventScroll: true })
    }
    focusInside()
    const raf = requestAnimationFrame(focusInside)

    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault()
        e.stopPropagation()
        feel("close")
        onClose()
        return
      }
      if (e.key !== "Tab") return
      const box = sheetRef.current
      if (!box) return
      const nodes = [...box.querySelectorAll<HTMLElement>(FOCUSABLE)].filter(n => n.offsetParent !== null)
      if (!nodes.length) {
        e.preventDefault()
        box.focus()
        return
      }
      const first = nodes[0]!
      const last = nodes[nodes.length - 1]!
      if (e.shiftKey && (document.activeElement === first || document.activeElement === box)) {
        e.preventDefault()
        last.focus()
      } else if (!e.shiftKey && document.activeElement === last) {
        e.preventDefault()
        first.focus()
      }
    }

    const updateViewport = () => {
      const vp = window.visualViewport
      if (!vp) return
      const kb = Math.max(0, Math.round(window.innerHeight - vp.height - vp.offsetTop))
      setVv({ h: Math.round(vp.height), kb })
    }
    updateViewport()
    window.visualViewport?.addEventListener("resize", updateViewport)
    window.visualViewport?.addEventListener("scroll", updateViewport)
    window.addEventListener("keydown", onKey, true)

    return () => {
      cancelAnimationFrame(raf)
      document.body.style.overflow = prevOverflow
      window.visualViewport?.removeEventListener("resize", updateViewport)
      window.visualViewport?.removeEventListener("scroll", updateViewport)
      window.removeEventListener("keydown", onKey, true)
      setDragY(0)
      const ret = triggerRef.current
      if (ret && ret.isConnected) ret.focus({ preventScroll: true })
    }
  }, [open, onClose])

  if (!open || typeof document === "undefined") return null

  const onDragStart = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (window.innerWidth > 760) return
    dragStart.current = { y: e.clientY, at: performance.now() }
    e.currentTarget.setPointerCapture?.(e.pointerId)
  }

  const onDragMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragStart.current) return
    const dy = Math.max(0, e.clientY - dragStart.current.y)
    setDragY(dy)
  }

  const onDragEnd = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (!dragStart.current) return
    const dy = Math.max(0, e.clientY - dragStart.current.y)
    const dt = Math.max(1, performance.now() - dragStart.current.at)
    dragStart.current = null
    if (dy > 90 || (dy > 35 && dy / dt > 0.45)) {
      feel("close")
      onClose()
    } else {
      setDragY(0)
    }
  }

  const sheetStyle = {
    "--gk-vv-h": vv.h ? `${vv.h}px` : undefined,
    "--gk-kb": `${vv.kb}px`,
    transform: dragY > 0 ? `translateY(${dragY}px)` : undefined,
  } as React.CSSProperties

  return createPortal(
    <div
      className="gk-sheet-backdrop"
      onMouseDown={e => {
        if (e.target === e.currentTarget) {
          feel("close")
          onClose()
        }
      }}
    >
      <div
        ref={sheetRef}
        className="gk-sheet"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        tabIndex={-1}
        data-tone={tone}
        style={sheetStyle}
      >
        <div
          className="gk-sheet-grab-bar"
          onPointerDown={onDragStart}
          onPointerMove={onDragMove}
          onPointerUp={onDragEnd}
          onPointerCancel={onDragEnd}
        >
          <span className="gk-sheet-grab" aria-hidden="true" />
        </div>
        <header
          className="gk-sheet-head"
          onPointerDown={onDragStart}
          onPointerMove={onDragMove}
          onPointerUp={onDragEnd}
          onPointerCancel={onDragEnd}
        >
          <div className="gk-sheet-titles">
            <h2 id={titleId} className="gk-sheet-title">{title}</h2>
            {subtitle && <p className="gk-sheet-sub">{subtitle}</p>}
          </div>
          {headerExtra}
          <button
            type="button"
            className="gk-sheet-close"
            aria-label="Close"
            onClick={() => {
              feel("close")
              onClose()
            }}
          >
            <Glyph name="close" size={18} />
          </button>
        </header>
        <div className="gk-sheet-body">{children}</div>
        {footer && <footer className="gk-sheet-foot">{footer}</footer>}
      </div>
    </div>,
    document.body,
  )
}

// --- Empty (uses forged world emptyScene art, sits flat on engraved lines) ---

export function Empty({
  title,
  text,
  tone = "calm",
  icon,
  scene = "no-quests",
  action,
  className,
}: {
  title: string
  text?: string
  tone?: Tone
  icon?: ReactNode
  scene?: EmptySceneName | "quests" | "heroes" | "trophies"
  action?: ReactNode
  className?: string
}) {
  return (
    <div className={`gk-empty${className ? ` ${className}` : ""}`} data-tone={tone}>
      {icon ?? <SigilFrame kind="empty" emptyKind={scene} tone={tone} size={64} />}
      <div className="gk-empty-body">
        <div className="gk-empty-head">{title}</div>
        {text && <p className="gk-empty-text">{text}</p>}
        {action}
      </div>
    </div>
  )
}

export function Skeleton({
  kind = "card",
  lines = 3,
  width,
  height,
  className,
}: {
  kind?: "line" | "card" | "stat" | "ring" | "quest"
  lines?: number
  width?: number | string
  height?: number | string
  className?: string
}) {
  if (kind === "line") {
    return (
      <span
        className={`gk-skel${className ? ` ${className}` : ""}`}
        aria-hidden="true"
        style={{ width: width ?? "100%", height: height ?? 16 }}
      />
    )
  }
  if (kind === "ring") {
    const s = typeof width === "number" ? width : 56
    return (
      <span
        className={`gk-skel${className ? ` ${className}` : ""}`}
        aria-hidden="true"
        style={{ width: s, height: s, borderRadius: "50%" }}
      />
    )
  }
  if (kind === "stat") {
    return (
      <div className={`gk-stats${className ? ` ${className}` : ""}`} aria-hidden="true">
        {Array.from({ length: Math.max(2, lines) }, (_, i) => (
          <span key={i} className="gk-skel" style={{ height: 42 }} />
        ))}
      </div>
    )
  }
  return (
    <Plate tone="calm" cut="sm" className={className} aria-hidden="true">
      <div className="gk-skel-stack">
        <span className="gk-skel" style={{ width: "56%", height: 18 }} />
        {Array.from({ length: Math.max(1, lines - 1) }, (_, i) => (
          <span key={i} className="gk-skel" style={{ width: i === lines - 2 ? "72%" : "100%", height: 13 }} />
        ))}
      </div>
    </Plate>
  )
}

// --- Toast & ToastStack ---

export type ToastItem = {
  id: string
  text: string
  tone?: Tone
  action?: { label: string; onClick: () => void }
}

const toastListeners = new Set<() => void>()
let toastList: ToastItem[] = []
let toastSeq = 1
const toastTimers = new Map<string, ReturnType<typeof setTimeout>>()

function emitToasts() {
  for (const f of toastListeners) f()
}

export function pushToast(text: string, opts?: { tone?: Tone; ms?: number; action?: ToastItem["action"] }): string {
  const id = `t${toastSeq++}`
  const item: ToastItem = { id, text, tone: opts?.tone ?? "calm", action: opts?.action }
  toastList = [...toastList.slice(-2), item]
  emitToasts()
  const ms = opts?.ms ?? 3800
  if (ms > 0) {
    toastTimers.set(id, setTimeout(() => dismissToast(id), ms))
  }
  return id
}

export function dismissToast(id: string) {
  const timer = toastTimers.get(id)
  if (timer !== undefined) {
    clearTimeout(timer)
    toastTimers.delete(id)
  }
  if (!toastList.some(t => t.id === id)) return
  toastList = toastList.filter(t => t.id !== id)
  emitToasts()
}

export function clearToasts() {
  for (const t of toastTimers.values()) clearTimeout(t)
  toastTimers.clear()
  toastList = []
  emitToasts()
}

export function Toast({ item, onDismiss }: { item: ToastItem; onDismiss?: (id: string) => void }) {
  return (
    <div className="gk-toast" data-tone={item.tone ?? "calm"} role="status" aria-live="polite">
      <span className="gk-toast-body">{item.text}</span>
      {item.action && (
        <Button kind="quiet" size="sm" onClick={item.action.onClick}>
          {item.action.label}
        </Button>
      )}
      {onDismiss && (
        <button
          type="button"
          className="gk-toast-close"
          aria-label="Dismiss"
          onClick={() => {
            feel("close")
            onDismiss(item.id)
          }}
        >
          <Glyph name="close" size={14} />
        </button>
      )}
    </div>
  )
}

export function ToastStack({ items, onDismiss }: { items?: readonly ToastItem[]; onDismiss?: (id: string) => void }) {
  const storeItems = useSyncExternalStore(
    f => {
      toastListeners.add(f)
      return () => { toastListeners.delete(f) }
    },
    () => toastList,
    () => toastList,
  )
  const list = items ?? storeItems
  const dismiss = onDismiss ?? dismissToast
  if (!list.length || typeof document === "undefined") return null
  return createPortal(
    <div className="gk-toast-stack" aria-label="Notifications">
      {list.map(it => <Toast key={it.id} item={it} onDismiss={dismiss} />)}
    </div>,
    document.body,
  )
}

// --- List with keyboard navigation ---

export type ListProps<T> = {
  items: readonly T[]
  keyOf: (item: T) => string
  renderItem: (item: T, opts: { active: boolean; selected: boolean; index: number }) => ReactNode
  onSelect?: (item: T) => void
  selectedKey?: string
  label: string
  empty?: ReactNode
  dense?: boolean
  className?: string
}

export function List<T>({
  items,
  keyOf,
  renderItem,
  onSelect,
  selectedKey,
  label,
  empty,
  dense,
  className,
}: ListProps<T>) {
  const [activeIndex, setActiveIndex] = useState(0)
  const itemRefs = useRef<(HTMLDivElement | null)[]>([])

  useEffect(() => {
    if (activeIndex >= items.length && items.length > 0) setActiveIndex(items.length - 1)
  }, [items.length, activeIndex])

  useEffect(() => {
    if (!selectedKey) return
    const idx = items.findIndex(it => keyOf(it) === selectedKey)
    if (idx >= 0) setActiveIndex(idx)
  }, [selectedKey, items, keyOf])

  if (!items.length) return <>{empty ?? null}</>

  const move = (next: number) => {
    const clamped = Math.max(0, Math.min(items.length - 1, next))
    setActiveIndex(clamped)
    const node = itemRefs.current[clamped]
    if (node) {
      node.focus()
      node.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" })
    }
    feel("switch", { silent: true })
  }

  const onKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    const target = e.target as Element | null
    if (target?.closest("input, textarea, select")) return
    if (e.key === "ArrowDown" || e.key === "j") {
      e.preventDefault()
      move(activeIndex + 1)
    } else if (e.key === "ArrowUp" || e.key === "k") {
      e.preventDefault()
      move(activeIndex - 1)
    } else if (e.key === "Home") {
      e.preventDefault()
      move(0)
    } else if (e.key === "End") {
      e.preventDefault()
      move(items.length - 1)
    } else if ((e.key === "Enter" || e.key === " ") && target === itemRefs.current[activeIndex]) {
      e.preventDefault()
      const it = items[activeIndex]
      if (it && onSelect) {
        feel("open", { el: itemRefs.current[activeIndex] })
        onSelect(it)
      }
    }
  }

  return (
    <div
      className={`gk-list${className ? ` ${className}` : ""}`}
      role="listbox"
      aria-label={label}
      data-dense={dense || undefined}
      onKeyDown={onKeyDown}
    >
      {items.map((item, index) => {
        const k = keyOf(item)
        const selected = selectedKey === k
        const active = index === activeIndex
        return (
          <div
            key={k}
            ref={el => { itemRefs.current[index] = el }}
            role="option"
            aria-selected={selected}
            tabIndex={active ? 0 : -1}
            className="gk-list-item"
            onFocus={() => setActiveIndex(index)}
            onClick={e => {
              setActiveIndex(index)
              if (onSelect && !(e.target as Element)?.closest("button, a")) {
                feel("open", { el: e.currentTarget })
                onSelect(item)
              }
            }}
          >
            {renderItem(item, { active, selected, index })}
          </div>
        )
      })}
    </div>
  )
}

// ==========================================================================
// 7. PAGE HUD SECTIONS: Hud, You, Now, Left, Done, Stats
// ==========================================================================

export type HudProps = {
  title: string
  gets: string
  state: string
  tone: Tone
  eta?: EtaWithMid
  progress?: number
  parts?: ProgressParts
  /** Kept for caller compatibility; rendered inside Left so Hud stays <= 230px on phone. */
  why?: string
  /** Optional quest number shown small behind the title. */
  n?: number
  /** Optional custom quest sigil spec or node. Defaults to a forged questSigil derived from title/state. */
  sigil?: Partial<QuestSigilSpec> | ReactNode
  /** Lit travelling edge when agents are actively working. Defaults to tone === "run". */
  working?: boolean
  crumb?: ReactNode
  back?: { label: string; onClick: () => void }
  extra?: ReactNode
  className?: string
}

/**
 * Compact page head (<= 230px at 390px):
 * Row 1: back · forged sigil · state · ETA ("about 25 min", smaller "at most 50") · extra
 * Row 2: title (max 2 lines) with small #n behind it
 * Row 3: the one sentence (gets)
 * Row 4: one progress bar (no redundant ring beside it)
 */
export function Hud({
  title,
  gets,
  state,
  tone,
  eta,
  progress,
  parts,
  n,
  sigil,
  working,
  crumb,
  back,
  extra,
  className,
}: HudProps) {
  const isWorking = working ?? tone === "run"
  const sigilNode =
    sigil && typeof sigil === "object" && !("subject" in sigil || "act" in sigil || "ground" in sigil || "state" in sigil)
      ? (sigil as ReactNode)
      : (
        <SigilFrame
          kind="quest"
          tone={tone}
          size={30}
          quest={{
            title,
            gets,
            tone,
            state,
            n,
            ...(sigil && typeof sigil === "object"
              ? {
                  subject: (sigil as Partial<QuestSigilSpec>).subject,
                  act: (sigil as Partial<QuestSigilSpec>).act,
                  ground: (sigil as Partial<QuestSigilSpec>).ground,
                  sigilState: (sigil as Partial<QuestSigilSpec>).state,
                }
              : {}),
          }}
        />
      )

  return (
    <Plate as="header" tone={tone} cut="lg" className={`gk-hud${className ? ` ${className}` : ""}`}>
      <span className="gk-hud-map" aria-hidden="true" />
      {isWorking && <span className="gk-hud-edge" aria-hidden="true" />}

      <div className="gk-hud-row">
        {back && (
          <button
            type="button"
            className="gk-hud-back"
            aria-label={back.label}
            onClick={e => {
              feel("press", { el: e.currentTarget })
              back.onClick()
            }}
          >
            <Glyph name="back" size={16} />
            <span className="gk-hud-back-text">{back.label}</span>
          </button>
        )}
        {sigilNode}
        <div className="gk-hud-status">
          <Tag
            tone={tone}
            size="sm"
            pulse={tone === "run"}
            shape={tone === "done" ? "none" : tone === "bad" ? "repair" : tone === "you" ? "bolt" : "dot"}
          >
            {state}
          </Tag>
          {eta && (
            <Tip text={eta.why ?? `Estimated ${formatEta(eta)} until live.`}>
              <EtaText eta={eta} />
            </Tip>
          )}
        </div>
        {extra && <div className="gk-hud-extra">{extra}</div>}
      </div>

      <h1 className="gk-hud-title">
        {title}
        {n !== undefined ? <span className="gk-qnum">#{n}</span> : crumb}
      </h1>

      <p className="gk-hud-gets">{gets}</p>

      {progress !== undefined && (
        <Meter
          value={progress}
          parts={parts}
          tone={tone}
          size="sm"
          showPercent
          label={parts ? undefined : "Progress"}
          ariaLabel={`${title} progress`}
        />
      )}
    </Plate>
  )
}

export type YouProps = {
  text?: string
  moves?: readonly Move[]
  onMove?: (move: Move) => void
  title?: string
  busyId?: string
  disabled?: boolean
  className?: string
}

/** The gold plate with what the owner has to do and its buttons. Renders nothing when nothing to do. */
export function You({ text, moves, onMove, title = "Needs you", busyId, disabled, className }: YouProps) {
  if (!text && (!moves || !moves.length)) return null
  return (
    <Plate as="section" tone="you" cut="md" aria-label={title} className={`gk-you${className ? ` ${className}` : ""}`}>
      <div className="gk-you-head">
        <Glyph name="you" size={13} />
        <span>{title}</span>
      </div>
      {text && <p className="gk-you-text">{text}</p>}
      {moves && moves.length > 0 && (
        <div className="gk-you-moves">
          {moves.map(m => (
            <Button
              key={m.id}
              kind={m.asksFirst ? "danger" : m.main ? "you" : "quiet"}
              asksFirst={m.asksFirst}
              tip={m.tip}
              loading={busyId === m.id}
              disabled={disabled || (busyId !== undefined && busyId !== m.id)}
              onClick={() => onMove?.(m)}
            >
              {m.say}
            </Button>
          ))}
        </div>
      )}
    </Plate>
  )
}

export type NowProps = {
  items: readonly Doing[]
  label?: string
  now?: number
  onSelect?: (doing: Doing) => void
  className?: string
}

function roleLabel(kind: Doing["kind"]): string {
  switch (kind) {
    case "judge":
      return "Angel"
    case "ichor":
      return "Ichor"
    case "leader":
      return "Leader"
    case "builder":
      return "Builder"
    case "checker":
      return "Checker"
  }
}

/** Flat engraved rows on the ground showing who is at work, with live being portraits and elapsed time. */
export function Now({ items, label = "Now", now: overrideNow, onSelect, className }: NowProps) {
  const now = useClock(overrideNow)
  if (!items.length) return null

  return (
    <section className={`gk-now${className ? ` ${className}` : ""}`} aria-label={label}>
      <div className="gk-section-head">
        <span>{label}</span>
        <span className="gk-num">{items.length} active</span>
      </div>
      <div className="gk-now-list">
        {items.map(d => {
          const role = roleLabel(d.kind)
          const showRole =
            d.who.trim().toLowerCase() !== role.toLowerCase() &&
            d.who.trim().toLowerCase() !== d.kind.toLowerCase()
          const tip = [d.model && `Model: ${d.model}`, d.server && `Server: ${d.server}`].filter(Boolean).join(" · ")
          const body = (
            <>
              <SigilFrame
                sigil={d.sigil}
                being={d.sigil !== undefined ? Math.max(1, d.sigil) : d.who}
                kind={d.kind}
                beingState={d.kind === "judge" ? "fighting" : "working"}
                tone="run"
                size={34}
                active
              />
              <div className="gk-now-body">
                <div className="gk-now-who">
                  <span className="gk-now-who-name">{d.who}</span>
                  {showRole && <span className="gk-now-kind">{role}</span>}
                </div>
                <div className="gk-now-does">{d.does}</div>
              </div>
              <span className="gk-now-time">
                <span className="gk-live-pulse" aria-hidden="true" />
                <span>{formatSince(d.since, now)}</span>
              </span>
            </>
          )
          const row = onSelect ? (
            <button
              key={d.key}
              type="button"
              className="gk-now-row"
              onClick={e => {
                feel("open", { el: e.currentTarget })
                onSelect(d)
              }}
            >
              {body}
            </button>
          ) : (
            <div key={d.key} className="gk-now-row">{body}</div>
          )
          return tip ? <Tip key={d.key} block text={tip} title={showRole ? `${d.who} (${role})` : d.who}>{row}</Tip> : row
        })}
      </div>
    </section>
  )
}

export type LeftProps = {
  items: readonly Line[]
  /** Kept for caller compatibility; ETA lives once in the head (Hud) so time is not repeated. */
  eta?: EtaWithMid
  why?: string
  max?: number
  label?: string
  onItem?: (line: Line) => void
  className?: string
}

/** Flat engraved checklist on the ground (at most 5 lines), with `why`. */
export function Left({ items, why, max = 5, label = "Left", onItem, className }: LeftProps) {
  if (!items.length && !why) return null
  const shown = items.slice(0, max)
  const extraCount = Math.max(0, items.length - shown.length)

  return (
    <section className={`gk-left${className ? ` ${className}` : ""}`} aria-label={label}>
      <div className="gk-section-head">
        <span>{label}</span>
        <span className="gk-num">{items.length} left</span>
      </div>
      {why && <p className="gk-left-why">{why}</p>}
      <div className="gk-lines">
        {shown.map(l => {
          const iconName: GlyphName =
            l.state === "done" ? "check" : l.state === "now" ? "now" : l.state === "repair" ? "repair" : "next"
          const content = (
            <>
              <span className={l.state === "done" && l.proof ? "gk-proof-check" : "gk-line-mark"} aria-hidden="true">
                <Glyph name={iconName} size={14} />
              </span>
              <span className="gk-line-text">{l.text}</span>
              <span className="gk-line-meta">
                {l.ms !== undefined && <span>{formatMs(l.ms)}</span>}
              </span>
            </>
          )
          const el = onItem ? (
            <button
              key={l.key}
              type="button"
              className="gk-line"
              data-state={l.state}
              onClick={e => {
                feel("tick", { el: e.currentTarget })
                onItem(l)
              }}
            >
              {content}
            </button>
          ) : (
            <div key={l.key} className="gk-line" data-state={l.state}>{content}</div>
          )
          return l.proof ? <Tip key={l.key} block text={l.proof} title="Proof">{el}</Tip> : el
        })}
        {extraCount > 0 && (
          <div className="gk-line" data-state="next">
            <span className="gk-line-mark" aria-hidden="true">+</span>
            <span className="gk-line-text gk-num">+{extraCount} more steps</span>
            <span className="gk-line-meta" />
          </div>
        )}
      </div>
    </section>
  )
}

export type DoneProps = {
  items: readonly Line[]
  label?: string
  defaultOpen?: boolean
  onItem?: (line: Line) => void
  className?: string
}

/** Folded single engraved line on the ground with tabular number; green check only on verified proof. */
export function Done({ items, label = "Done", defaultOpen = false, onItem, className }: DoneProps) {
  const [open, setOpen] = useState(defaultOpen)
  const panelId = useId()
  if (!items.length) return null

  return (
    <section className={className} aria-label={label}>
      <button
        type="button"
        className="gk-done-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        onClick={e => {
          const next = !open
          feel(next ? "open" : "close", { el: e.currentTarget })
          setOpen(next)
        }}
      >
        <span className="gk-done-left">
          <span className="gk-proof-check" aria-hidden="true">
            <Glyph name="check" size={13} />
          </span>
          <span>{label}</span>
          <span className="gk-tab-count">{items.length}</span>
        </span>
        <Glyph name="down" size={14} className="gk-done-chev" />
      </button>
      {open && (
        <div id={panelId} className="gk-lines">
          {items.map(l => {
            const content = (
              <>
                <span className={l.proof ? "gk-proof-check" : "gk-line-mark"} aria-hidden="true">
                  <Glyph name="check" size={13} />
                </span>
                <span className="gk-line-text">{l.text}</span>
                <span className="gk-line-meta">
                  {l.ms !== undefined && <span>{formatMs(l.ms)}</span>}
                </span>
              </>
            )
            const el = onItem ? (
              <button
                key={l.key}
                type="button"
                className="gk-line"
                data-state="done"
                onClick={e => {
                  feel("open", { el: e.currentTarget })
                  onItem(l)
                }}
              >
                {content}
              </button>
            ) : (
              <div key={l.key} className="gk-line" data-state="done">{content}</div>
            )
            return l.proof ? <Tip key={l.key} block text={l.proof} title="Proof">{el}</Tip> : el
          })}
        </div>
      )}
    </section>
  )
}

export type StatsProps = {
  items: readonly Stat[]
  onSelect?: (stat: Stat) => void
  dense?: boolean
  label?: string
  className?: string
}

/** Flat engraved developer stats ledger on the ground; small green check ONLY on passed proof/checks stats. */
export function Stats({ items, onSelect, dense, label = "Developer stats", className }: StatsProps) {
  if (!items.length) return null
  return (
    <div className={`gk-stats${className ? ` ${className}` : ""}`} data-dense={dense || undefined} role="group" aria-label={label}>
      {items.map(s => {
        const isPassedProof = s.tone === "done" && (s.key === "checks" || s.key === "tests" || s.key === "parts" || s.key === "streak")
        const inner = (
          <>
            <span className="gk-stat-name">{s.name}</span>
            <span className="gk-stat-val">
              {isPassedProof && (
                <span className="gk-proof-check" aria-hidden="true">
                  <Glyph name="check" size={12} />
                </span>
              )}
              <span>{s.value}</span>
            </span>
          </>
        )
        const cell = onSelect ? (
          <button
            type="button"
            className="gk-stat"
            data-tone={s.tone === "done" ? "calm" : (s.tone ?? "calm")}
            onClick={e => {
              feel("open", { el: e.currentTarget })
              onSelect(s)
            }}
          >
            {inner}
          </button>
        ) : (
          <div className="gk-stat" data-tone={s.tone === "done" ? "calm" : (s.tone ?? "calm")} tabIndex={0}>
            {inner}
          </div>
        )
        return (
          <Tip key={s.key} block={!dense} text={s.tip} title={s.name} tone={s.tone === "done" ? "calm" : s.tone}>
            {cell}
          </Tip>
        )
      })}
    </div>
  )
}

// ==========================================================================
// 8. COMPOSITE GLANCE CARDS: QuestCard (line | card | large) & GodCard
// ==========================================================================

export type QuestCardSize = "line" | "card" | "large"

export type QuestCardProps = {
  quest: QuestGlance
  size?: QuestCardSize
  onOpen?: (quest: QuestGlance) => void
  onMove?: (move: Move, quest: QuestGlance) => void
  onStat?: (stat: Stat, quest: QuestGlance) => void
  onItem?: (line: Line, quest: QuestGlance) => void
  onDoing?: (doing: Doing, quest: QuestGlance) => void
  selected?: boolean
  now?: number
  className?: string
}

function partsOf(q: QuestGlance): ProgressParts | undefined {
  const done = q.done.length
  const active = q.left.filter(l => l.state === "now").length
  const repair = q.left.filter(l => l.state === "repair").length
  const total = done + q.left.length
  return total > 0 ? { done, active, repair, total } : undefined
}

export const QuestCard = memo(function QuestCard({
  quest,
  size = "card",
  onOpen,
  onMove,
  onStat,
  onItem,
  onDoing,
  selected,
  now,
  className,
}: QuestCardProps) {
  const parts = useMemo(() => partsOf(quest), [quest.done, quest.left])
  const effectiveTone: Tone = quest.you ? "you" : quest.tone
  const primaryMove = quest.you?.moves.find(m => m.main) ?? quest.you?.moves[0]

  if (size === "line") {
    return (
      <Plate
        as="article"
        tone={effectiveTone}
        cut="sm"
        pad="sm"
        interactive={!!onOpen}
        selected={selected}
        data-quest={quest.id}
        data-size="line"
        className={`gk-qcard${className ? ` ${className}` : ""}`}
        onClick={onOpen ? e => {
          if ((e.target as Element)?.closest("button, a")) return
          feel("open", { el: e.currentTarget })
          onOpen(quest)
        } : undefined}
      >
        <div className="gk-qline">
          <SigilFrame kind="quest" tone={effectiveTone} size={36} quest={quest} />
          <div className="gk-qline-main">
            <div className="gk-qline-title">
              {quest.title}
              <span className="gk-qnum">#{quest.n}</span>
            </div>
            <div className="gk-qline-sub">{quest.you ? quest.you.text : quest.gets}</div>
          </div>
          <div className="gk-qline-right">
            <div className="gk-qline-bar">
              <Meter value={quest.progress} parts={parts} tone={effectiveTone} size="sm" ariaLabel={`${quest.title} progress`} />
            </div>
            {primaryMove && onMove ? (
              <Button kind="you" size="sm" tip={primaryMove.tip} onClick={() => onMove(primaryMove, quest)}>
                {primaryMove.say}
              </Button>
            ) : (
              <Tag
                tone={effectiveTone}
                pulse={effectiveTone === "run"}
                shape={effectiveTone === "done" ? "none" : "dot"}
              >
                {quest.eta ? formatEta(quest.eta) : quest.state}
              </Tag>
            )}
          </div>
        </div>
      </Plate>
    )
  }

  if (size === "large") {
    return (
      <div className={`gk-qcard${className ? ` ${className}` : ""}`} data-quest={quest.id} data-size="large">
        <Bridge
          lead={
            <>
              <Hud
                title={quest.title}
                n={quest.n}
                gets={quest.gets}
                state={quest.state}
                tone={effectiveTone}
                eta={quest.eta}
                progress={quest.progress}
                parts={parts}
                working={quest.now.length > 0}
                sigil={{ subject: pickQuestSigil(quest).subject, act: pickQuestSigil(quest).act, ground: pickQuestSigil(quest).ground, state: pickQuestSigil(quest).state }}
              />
              <You
                text={quest.you?.text}
                moves={quest.you?.moves}
                onMove={onMove ? m => onMove(m, quest) : undefined}
              />
            </>
          }
          work={
            <>
              <Now items={quest.now} now={now} onSelect={onDoing ? d => onDoing(d, quest) : undefined} />
              <Left items={quest.left} eta={quest.eta} why={quest.why} onItem={onItem ? l => onItem(l, quest) : undefined} />
            </>
          }
          rail={
            <>
              <Stats items={quest.stats} onSelect={onStat ? s => onStat(s, quest) : undefined} />
              <Done items={quest.done} onItem={onItem ? l => onItem(l, quest) : undefined} />
            </>
          }
        />
      </div>
    )
  }

  // Default: "card"
  const activeWorker = quest.now[0]
  return (
    <Plate
      as="article"
      tone={effectiveTone}
      cut="md"
      interactive={!!onOpen}
      selected={selected}
      data-quest={quest.id}
      data-size="card"
      className={`gk-qcard gk-qbody${className ? ` ${className}` : ""}`}
      onClick={onOpen ? e => {
        if ((e.target as Element)?.closest("button, a")) return
        feel("open", { el: e.currentTarget })
        onOpen(quest)
      } : undefined}
    >
      <div className="gk-qhead">
        <SigilFrame kind="quest" tone={effectiveTone} size={42} quest={quest} />
        <div className="gk-qtitle-wrap">
          <h3 className="gk-qtitle">
            {quest.title}
            <span className="gk-qnum">#{quest.n}</span>
          </h3>
        </div>
        <Tag
          tone={effectiveTone}
          pulse={effectiveTone === "run"}
          shape={effectiveTone === "done" ? "none" : effectiveTone === "bad" ? "repair" : effectiveTone === "you" ? "bolt" : "dot"}
        >
          {quest.state}
        </Tag>
      </div>

      <p className="gk-qgets">{quest.gets}</p>

      {quest.you && (
        <div className="gk-qcard-you">
          <span className="gk-qcard-you-text">{quest.you.text}</span>
          <div className="gk-you-moves">
            {quest.you.moves.slice(0, 2).map(m => (
              <Button
                key={m.id}
                kind={m.asksFirst ? "danger" : m.main ? "you" : "quiet"}
                size="sm"
                asksFirst={m.asksFirst}
                tip={m.tip}
                onClick={() => onMove?.(m, quest)}
              >
                {m.say}
              </Button>
            ))}
          </div>
        </div>
      )}

      {activeWorker && (
        <div className="gk-qcard-now">
          <span className="gk-qcard-now-who">
            <span className="gk-live-pulse" aria-hidden="true" />
            <span>{activeWorker.who}</span>
            <span className="gk-qcard-now-does">· {activeWorker.does}</span>
          </span>
          {quest.eta && <EtaText eta={quest.eta} showMax={false} />}
        </div>
      )}

      <Meter
        value={quest.progress}
        parts={parts}
        tone={effectiveTone}
        size="sm"
        showPercent
        label={quest.eta && !activeWorker ? formatEta(quest.eta) : undefined}
        ariaLabel={`${quest.title} progress`}
      />

      {quest.stats.length > 0 && (
        <Stats items={quest.stats.slice(0, 4)} dense onSelect={onStat ? s => onStat(s, quest) : undefined} />
      )}
    </Plate>
  )
})

export type GodCardProps = {
  god: GodGlance
  sigil?: number
  onOpen?: (god: GodGlance) => void
  onOpenQuest?: (quest: QuestGlance) => void
  onMove?: (move: Move, quest: QuestGlance) => void
  onStat?: (stat: Stat, god: GodGlance) => void
  selected?: boolean
  compact?: boolean
  className?: string
}

export const GodCard = memo(function GodCard({
  god,
  onOpen,
  onOpenQuest,
  onMove,
  onStat,
  selected,
  compact,
  className,
}: GodCardProps) {
  // Never paint the whole God card gold: keep the frame forged dark/crimson, and use gold ONLY on the needs-you count/badge and the action row.
  const plateTone: Tone = god.tone === "you" ? (god.running.length > 0 ? "run" : "calm") : god.tone
  const tagTone: Tone = god.you.length > 0 ? "you" : plateTone
  const topYou = god.you[0]
  const hasBad = god.you.some(q => q.tone === "bad") || god.tone === "bad"
  const stage: CitadelStage = god.lately.length >= 4 ? 8 : god.running.length > 0 || god.lately.length > 0 ? 4 : 1
  const statusLabel =
    god.you.length === 1
      ? "1 needs you"
      : god.you.length > 1
        ? `${god.you.length} need you`
        : god.running.length > 0
          ? `${god.running.length} running`
          : "Quiet"

  return (
    <Plate
      as="article"
      tone={plateTone}
      cut="lg"
      interactive={!!onOpen}
      selected={selected}
      className={`gk-gcard${className ? ` ${className}` : ""}`}
      onClick={onOpen ? e => {
        if ((e.target as Element)?.closest("button, a")) return
        feel("open", { el: e.currentTarget })
        onOpen(god)
      } : undefined}
    >
      <div className="gk-ghead">
        <div className="gk-gwho">
          <SigilFrame
            kind="citadel"
            citadelStage={stage}
            citadelHealth={hasBad ? "cracked" : "whole"}
            tone={plateTone}
            size={42}
            active={god.running.length > 0}
          />
          <div className="gk-qtitle-wrap">
            <h2 className="gk-gname">{god.name}</h2>
            <p className="gk-gline">{god.line}</p>
          </div>
        </div>
        <Tag tone={tagTone} size="md" pulse={god.running.length > 0 && god.you.length === 0}>
          {statusLabel}
        </Tag>
      </div>

      <div className="gk-gcounts">
        <div className="gk-gcount" data-tone={god.you.length > 0 ? "you" : "calm"}>
          <span className="gk-gcount-n"><CountUp value={god.you.length} /></span>
          <span className="gk-gcount-l">Needs you</span>
        </div>
        <div className="gk-gcount" data-tone={god.running.length > 0 ? "run" : "calm"}>
          <span className="gk-gcount-n"><CountUp value={god.running.length} /></span>
          <span className="gk-gcount-l">Running</span>
        </div>
        <div className="gk-gcount" data-tone={god.waiting.length > 0 ? "wait" : "calm"}>
          <span className="gk-gcount-n"><CountUp value={god.waiting.length} /></span>
          <span className="gk-gcount-l">Waiting</span>
        </div>
        <div className="gk-gcount" data-tone={god.lately.length > 0 ? "done" : "calm"}>
          <span className="gk-gcount-n"><CountUp value={god.lately.length} /></span>
          <span className="gk-gcount-l">Lately live</span>
        </div>
      </div>

      {!compact && topYou && (
        <QuestCard quest={topYou} size="line" onOpen={onOpenQuest} onMove={onMove} />
      )}

      {!compact && god.stats.length > 0 && (
        <Stats items={god.stats} dense onSelect={onStat ? s => onStat(s, god) : undefined} />
      )}
    </Plate>
  )
})
