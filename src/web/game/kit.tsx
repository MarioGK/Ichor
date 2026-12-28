/**
 * Shared HUD, forged primitives, glance art, and feel integration entry barrel for Ichor.
 * Built strictly on src/web/game/types.ts, src/web/game/sigil/*, src/web/effects/*, and src/web/game/kit/*.
 * Every existing export name and prop is preserved for page builders.
 */
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithoutRef,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
} from "react"
import { createPortal } from "react-dom"
import { clearToastResult, installControlState, reportToastResult } from "../effects/control-state.ts"
import { feel } from "../effects/feel.ts"
import { type BeingState } from "./sigil/being.ts"
import { chooseFor } from "./sigil/catalogue.ts"
import {
  classCrest,
  questState,
  stepEmblem,
  uiIcon,
  type ClassCrestName,
  type JudgeState,
  type QuestStateName,
  type StepName,
  type UiIconName,
} from "./sigil/icons.ts"
import { levelMark, levelTierMark, tierOfLevel, type LevelTier } from "./sigil/levels.ts"
import {
  questSigil,
  type ActId,
  type GroundId,
  type QuestState as SigilQuestState,
  type SubjectId,
} from "./sigil/quest.ts"
import { relic, type RelicCore, type RelicSpec } from "./sigil/relics.ts"
import {
  angel,
  angel256,
  angelSign,
  emptyScene,
  judge,
  judge256,
  type AngelState,
  type EmptySceneName,
} from "./sigil/world.ts"
import { beingSvg, loadBeings } from "./sigil/being.ts"
import type { Doing, Eta, GodGlance, Line, Move, QuestGlance, Stat, Tone } from "./types.ts"
import {
  FieldView,
  FirstMark,
  MeterView,
  PlateView,
  TabsView,
  TagView,
  type FieldProps,
  type MeterProps,
  type PlateProps,
  type ProgressParts,
  type TabItem,
  type TabsProps,
  type TagProps,
} from "./kit/controls.tsx"
import {
  CountUp,
  formatEta,
  formatEtaParts,
  formatMs,
  formatSince,
  useClock,
  useCountUp,
  useSlowClock,
  type EtaWithMid,
} from "./kit/clock.tsx"
import {
  dismissToast,
  EmptyView,
  getToasts,
  ListView,
  pushToast,
  SkeletonView,
  subscribeToasts,
  type ListProps,
  type ToastItem,
} from "./kit/feedback.tsx"
import { Done, Left, Now, Stats, type DoneProps, type LeftProps, type NowProps, type StatsProps } from "./kit/hud.tsx"
import { KeysHelp, useKeys, type KeyBinding } from "./kit/keys.tsx"
import {
  DialogView,
  SheetView,
  TipAnnouncer,
  TipView,
  type DialogProps,
  type SheetProps,
  type TipProps,
} from "./kit/overlay.tsx"
import {
  Glyph,
  pickQuestSigil,
  SigilFrameView,
  toneToSigilState,
  useThemeMode,
  type GlyphName,
  type QuestSigilSpec,
  type SigilBaseRole,
  type SigilFrameViewProps,
} from "./kit/sigil-art.tsx"

export type LevelMarkNum = number

if (typeof window !== "undefined") installControlState()
export type {
  ActId,
  AngelState,
  BeingState,
  ClassCrestName,
  DialogProps,
  Doing,
  DoneProps,
  EmptySceneName,
  Eta,
  EtaWithMid,
  FieldProps,
  GlyphName,
  GodGlance,
  GroundId,
  JudgeState,
  KeyBinding,
  LeftProps,
  LevelTier,
  Line,
  ListProps,
  MeterProps,
  Move,
  NowProps,
  PlateProps,
  ProgressParts,
  QuestGlance,
  QuestSigilSpec,
  QuestStateName,
  RelicCore,
  RelicSpec,
  SheetProps,
  SigilQuestState,
  Stat,
  StatsProps,
  StepName,
  SubjectId,
  TabItem,
  TabsProps,
  TagProps,
  TipProps,
  ToastItem,
  Tone,
  UiIconName,
}

export {
  angel,
  angel256,
  angelSign,
  beingSvg,
  chooseFor,
  classCrest,
  CountUp,
  dismissToast,
  Done,
  emptyScene,
  FirstMark,
  formatEta,
  formatEtaParts,
  formatMs,
  formatSince,
  Glyph,
  judge,
  judge256,
  KeysHelp,
  Left,
  levelMark,
  levelTierMark,
  loadBeings,
  Now,
  pickQuestSigil,
  pushToast,
  questSigil,
  questState,
  relic,
  Stats,
  stepEmblem,
  tierOfLevel,
  TipAnnouncer,
  toneToSigilState,
  uiIcon,
  useClock,
  useCountUp,
  useKeys,
  useSlowClock,
  useThemeMode,
}

// ==========================================================================
// 1. SHARED KIT PART EXPORTS (canonical entry points verified by one-look.ts)
// ==========================================================================

export function Plate(props: PlateProps) {
  return <PlateView {...props} />
}

export function Tag(props: TagProps) {
  return <TagView {...props} />
}

export function Meter(props: MeterProps) {
  return <MeterView {...props} />
}

export function Tabs(props: TabsProps) {
  return <TabsView {...props} />
}

export function Tip(props: TipProps) {
  return <TipView {...props} />
}

export function Field(props: FieldProps) {
  return <FieldView {...props} />
}

export function Dialog(props: DialogProps) {
  return <DialogView {...props} />
}

export function Sheet(props: SheetProps) {
  return <SheetView {...props} />
}

export function Empty(props: Parameters<typeof EmptyView>[0]) {
  return <EmptyView {...props} />
}

export function Skeleton(props: Parameters<typeof SkeletonView>[0]) {
  return <SkeletonView {...props} />
}

export function List<T>(props: ListProps<T>) {
  return <ListView {...props} />
}

// ==========================================================================
// 2. SIGIL FRAME (preserves internal judge-emblem discriminator alias)
// ==========================================================================

export type SigilRole = SigilBaseRole | "judge-emblem"

export type SigilFrameProps = Omit<SigilFrameViewProps, "kind"> & {
  kind?: SigilRole
}

export function SigilFrame({ kind, ...rest }: SigilFrameProps) {
  return <SigilFrameView {...rest} kind={kind === "judge-emblem" ? "angel" : kind} />
}

// ==========================================================================
// 3. BUTTON
// ==========================================================================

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
      data-icon-only={(kind === "quiet" && !!icon && (children == null || children === "") && !shortcut && !armed) || undefined}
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

// ==========================================================================
// 4. TOAST & TOAST STACK
// ==========================================================================

export function Toast({ item, onDismiss }: { item: ToastItem; onDismiss?: (id: string) => void }) {
  const ref = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const el = ref.current
    reportToastResult(el, item.id, item.tone)
    return () => clearToastResult(item.id, el)
  }, [item.id, item.tone])
  return (
    <div ref={ref} className="gk-toast" data-tone={item.tone ?? "calm"} role="status" aria-live="polite">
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
  const storeItems = useSyncExternalStore(subscribeToasts, getToasts, getToasts)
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

// ==========================================================================
// 5. YOU (owner action plate)
// ==========================================================================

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
          {moves.map(m => m.target && !disabled && busyId === undefined ? (
            <Tip key={m.id} text={m.tip} tone="you">
              <a
                className="gk-btn"
                data-kind="you"
                href={m.target.href}
                onClick={e => {
                  if (!onMove || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
                  e.preventDefault()
                  feel("open")
                  onMove(m)
                }}
              >
                {m.say}
              </a>
            </Tip>
          ) : (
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
