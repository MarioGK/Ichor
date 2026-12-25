/** Architectural Citadel for the center of the Blood Atlas using sigil/world.ts (stages 1..8) + external readable caption. */
import { memo, useMemo } from "react"
import { svgUrl } from "../game/art.tsx"
import { useThemeMode } from "../game/kit.tsx"
import type { SigilTone } from "../game/sigil/icons.ts"
import { citadel as citadelSvg, type CitadelState } from "../game/sigil/world.ts"
import { citadelStageFor } from "../game/world.tsx"
import type { CitadelLayout } from "./layout.ts"

export type CitadelStage = "young" | "rising" | "grown"

export function citadelStage(delivered: number): CitadelStage {
  const n = Math.max(0, delivered)
  if (n <= 3) return "young"
  if (n <= 9) return "rising"
  return "grown"
}

export function citadelCaption(delivered: number, stuck: number): { text: string; damaged: boolean } {
  const s = Math.max(0, stuck)
  const d = Math.max(0, delivered)
  if (s > 0) return { text: `${s} stuck`, damaged: true }
  return { text: `${d} delivered`, damaged: false }
}

export type CitadelProps = {
  citadel: CitadelLayout
  delivered: number
  stuck: number
  active?: number
  liveWave?: number
  selected: boolean
  focused: boolean
  onSelect: () => void
}

export const Citadel = memo(function Citadel({
  citadel,
  delivered,
  stuck,
  active = 0,
  liveWave = 0,
  selected,
  focused,
  onSelect,
}: CitadelProps) {
  const theme = useThemeMode()
  const tone: SigilTone = theme === "light" ? "light" : "dark"

  const live = Math.max(0, delivered)
  const stuckCount = Math.max(0, stuck)
  const stage = citadelStage(live)
  const artStage = citadelStageFor(live)
  const artState: CitadelState = stuckCount > 0 ? "cracked" : active > 0 ? "night" : "whole"
  const { text: capText, damaged } = citadelCaption(live, stuckCount)
  const { box, caption } = citadel
  const capFont = Math.max(12, caption.fontSize)

  const artHref = useMemo(
    () => svgUrl(citadelSvg(artStage, artState, { tone, size: Math.max(140, Math.round(box.w * 1.4)) })),
    [artStage, artState, tone, box.w],
  )

  const hitX = Math.min(box.x, caption.x)
  const hitY = box.y
  const hitW = Math.max(44, Math.max(box.x + box.w, caption.x + caption.w) - hitX)
  const hitH = Math.max(44, caption.y + caption.h - hitY)
  const waveR = Math.round(Math.max(box.w, box.h) * 0.52)

  return <g
    className="atlas-citadel"
    data-place="citadel"
    data-stage={stage}
    data-citadel-stage={artStage}
    data-citadel-state={artState}
    data-cracked={damaged || undefined}
    data-selected={selected || undefined}
    data-focused={focused || undefined}
    onClick={e => { e.stopPropagation(); onSelect() }}
  >
    <rect className="atlas-tap" x={hitX} y={hitY} width={hitW} height={hitH} fill="transparent" />

    {/* One-shot arterial crimson wave when a quest goes live */}
    {liveWave > 0 && (
      <circle
        key={`wave-${liveWave}`}
        className="atlas-live-wave"
        cx={citadel.cx}
        cy={citadel.cy}
        r={waveR}
      />
    )}

    {/* Subtle engraved focus plinth beneath the forged Citadel */}
    <ellipse
      className="atlas-citadel-plinth"
      data-damaged={damaged || undefined}
      data-active={selected || focused || undefined}
      cx={citadel.cx}
      cy={Math.round(box.y + box.h - 4)}
      rx={Math.round(box.w * 0.46)}
      ry={Math.max(6, Math.round(box.h * 0.08))}
    />

    {/* Forged Citadel artwork from sigil/world.ts (stages 1..8, whole / night / cracked) */}
    <image
      className="atlas-citadel-art"
      href={artHref}
      x={box.x}
      y={box.y}
      width={box.w}
      height={box.h}
      preserveAspectRatio="xMidYMid meet"
    />

    {/* External readable caption at real size (>= 12 px, never scaled with the drawing) */}
    <rect
      className="atlas-citadel-cap-box"
      data-damaged={damaged || undefined}
      data-selected={selected || undefined}
      data-focused={focused || undefined}
      x={caption.x}
      y={caption.y}
      width={caption.w}
      height={caption.h}
      rx={3}
    />
    <text
      className="atlas-citadel-cap-text"
      data-damaged={damaged || undefined}
      x={Math.round(caption.x + caption.w / 2)}
      y={Math.round(caption.y + caption.h / 2 + capFont * 0.35)}
      textAnchor="middle"
      fontSize={capFont}
    >
      {capText}
    </text>
  </g>
})
