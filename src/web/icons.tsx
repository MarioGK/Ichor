/**
 * Shared inline SVG icon components backed directly by the pixel shape tables
 * in src/web/game/sigil/icons.ts and icons-more.ts (no copied path strings).
 * One solid colour from CSS (src/web/icons.css) via currentColor; "k" cuts a real hole.
 */
import { useId } from "react"
import type { Quest, Role } from "../types.ts"
import { EXTENDED_UI_SHAPES, type AnyUiIconName, type ExtendedUiIconName } from "./game/sigil/icons-more.ts"
import {
  CLASS_CREST_SHAPES,
  QUEST_STATE_SHAPES,
  STEP_SHAPES,
  UI_SHAPES,
  type Shape,
  type UiIconName,
} from "./game/sigil/icons.ts"

export type IconName = AnyUiIconName | "live" | "fresh"

type Spec = { shapes: readonly Shape[]; grid: 24 | 64 }

export function IconShapes({
  shapes,
  grid,
  size,
  className,
}: {
  shapes: readonly Shape[]
  grid: 24 | 64
  size: number
  className: string
}) {
  const rawId = useId()
  const px = Math.max(14, size)
  if (shapes.some(([key]) => key === "k")) {
    const maskId = `ic-k-${rawId.replace(/[^a-zA-Z0-9_-]/g, "")}`
    return (
      <svg className={className} shapeRendering="crispEdges" width={px} height={px} viewBox={`0 0 ${grid} ${grid}`} aria-hidden="true">
        <mask id={maskId} maskUnits="userSpaceOnUse" x={0} y={0} width={grid} height={grid}>
          {shapes.map(([key, d, eo], i) => (
            <path key={i} d={d} fill={key === "k" ? "#000" : "#fff"} fillRule={eo ? "evenodd" : undefined} />
          ))}
        </mask>
        <rect width={grid} height={grid} mask={`url(#${maskId})`} />
      </svg>
    )
  }
  return (
    <svg className={className} shapeRendering="crispEdges" width={px} height={px} viewBox={`0 0 ${grid} ${grid}`} aria-hidden="true">
      {shapes.map(([key, d, eo], i) => (
        <path key={i} className={key} d={d} fillRule={eo ? "evenodd" : undefined} />
      ))}
    </svg>
  )
}

function uiSpec(name: IconName): Spec {
  if (name === "live") return { shapes: QUEST_STATE_SHAPES.live, grid: 64 }
  if (name === "fresh") return { shapes: EXTENDED_UI_SHAPES.refresh, grid: 24 }
  if (name in UI_SHAPES) return { shapes: UI_SHAPES[name as UiIconName], grid: 24 }
  return { shapes: EXTENDED_UI_SHAPES[name as ExtendedUiIconName], grid: 24 }
}

/** `posted` uses the war-pennant (`quests`) so it stays distinct from `asking` (`you` diamond) at 14 px greyscale. */
export const STATE_ICONS: Record<Quest["state"], Spec> = {
  posted: { shapes: UI_SHAPES.quests, grid: 24 },
  planning: { shapes: STEP_SHAPES.plan, grid: 64 },
  asking: { shapes: UI_SHAPES.you, grid: 24 },
  working: { shapes: QUEST_STATE_SHAPES.building, grid: 64 },
  judging: { shapes: QUEST_STATE_SHAPES.judging, grid: 64 },
  "push?": { shapes: EXTENDED_UI_SHAPES.launch, grid: 24 },
  pushing: { shapes: EXTENDED_UI_SHAPES.upload, grid: 24 },
  going: { shapes: QUEST_STATE_SHAPES.waiting, grid: 64 },
  delivered: { shapes: QUEST_STATE_SHAPES.live, grid: 64 },
  stuck: { shapes: QUEST_STATE_SHAPES.stuck, grid: 64 },
  paused: { shapes: EXTENDED_UI_SHAPES.pause, grid: 24 },
  stopped: { shapes: UI_SHAPES.stop, grid: 24 },
}

export const ROLE_ICONS: Record<Role, Spec> = {
  scout: { shapes: CLASS_CREST_SHAPES.scout, grid: 64 },
  builder: { shapes: STEP_SHAPES.build, grid: 64 },
  tester: { shapes: EXTENDED_UI_SHAPES.tests, grid: 24 },
  repair: { shapes: UI_SHAPES.repair, grid: 24 },
}

export function Icon({ name, size = 18, className }: { name: IconName; size?: number; className?: string }) {
  const { shapes, grid } = uiSpec(name)
  return <IconShapes shapes={shapes} grid={grid} size={size} className={className ? `icon ${className}` : "icon"} />
}

export function StateIcon({ state, size = 16, className }: { state: Quest["state"]; size?: number; className?: string }) {
  const { shapes, grid } = STATE_ICONS[state]
  return <IconShapes shapes={shapes} grid={grid} size={size} className={className ? `state-icon ${className}` : "state-icon"} />
}

export function RoleIcon({ role, size = 14, className }: { role: Role; size?: number; className?: string }) {
  const { shapes, grid } = ROLE_ICONS[role]
  return <IconShapes shapes={shapes} grid={grid} size={size} className={className ? `role-icon ${className}` : "role-icon"} />
}
