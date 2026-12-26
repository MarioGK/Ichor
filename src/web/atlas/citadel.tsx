/** Architectural Citadel button for the center of the Blood Atlas world map, plus shared place numbers. */
import { memo, useMemo, type CSSProperties } from "react"
import { svgUrl } from "../game/art.tsx"
import { Glyph, type GlyphName } from "../game/kit.tsx"
import { citadel as citadelSvg, type CitadelState } from "../game/sigil/world.ts"
import { citadelStageFor } from "../game/world.tsx"
import {
  placeWords,
  type Box,
  type CitadelPlace,
  type NumberPart,
  type WorldLayout,
} from "./cities.ts"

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

const NUMBER_GLYPH: Record<NumberPart["kind"], GlyphName> = {
  needs: "you",
  running: "now",
  waiting: "clock",
  eta: "next",
}

/** Positions card text below the art (or beside it when a layout places art on the left). */
export function placeBodyStyle(box: Box, art: Box): CSSProperties {
  const below = box.h - (art.y + art.h)
  const right = box.w - (art.x + art.w)
  if (below < 28 && right >= 56) {
    return {
      left: `${art.x + art.w}px`,
      top: "0px",
      right: "0px",
      bottom: "0px",
    }
  }
  return {
    left: "0px",
    top: `${art.y + art.h}px`,
    right: "0px",
    bottom: "0px",
  }
}

/** Rows of place counts and next-live time, each preceded by its single-colour Glyph. */
export const PlaceNumbers = memo(function PlaceNumbers({
  rows,
  font,
}: {
  rows: readonly (readonly NumberPart[])[]
  font: number
}) {
  if (!rows.length) return null
  const numFont = Math.max(12, Math.round(font))
  return (
    <span className="atlas-numbers" style={{ fontSize: `${numFont}px` }}>
      {rows.map((row, ri) => (
        <span key={ri} className="atlas-num-row">
          {row.map((part, pi) => (
            <span key={`${part.kind}-${pi}`} className="atlas-num" data-kind={part.kind}>
              <Glyph name={NUMBER_GLYPH[part.kind]} size={12} />
              <span>{part.text}</span>
            </span>
          ))}
        </span>
      ))}
    </span>
  )
})

export type CitadelProps = {
  name: string
  place: CitadelPlace
  layout: WorldLayout["citadel"]
  selected: boolean
  onSelect: () => void
  onFocus?: (box: Box) => void
}

export const Citadel = memo(function Citadel({
  name,
  place,
  layout,
  selected,
  onSelect,
  onFocus,
}: CitadelProps) {
  const live = Math.max(0, place.delivered)
  const stuckCount = Math.max(0, place.stuck)
  const stage = citadelStage(live)
  const artStage = citadelStageFor(live)
  const artState: CitadelState = stuckCount > 0 ? "cracked" : place.tone === "run" || place.running > 0 ? "night" : "whole"
  const { text: capText, damaged } = citadelCaption(live, stuckCount)
  const { box, art, numbers, font } = layout
  const capFont = Math.max(12, Math.round(font))
  const numFont = Math.max(12, Math.round(font - 1))
  const pulses = place.tone === "run" && artState === "night"

  const { baseSrc, glowSrc } = useMemo(() => {
    if (pulses) {
      return {
        baseSrc: svgUrl(citadelSvg(artStage, "whole", { tone: "dark" })),
        glowSrc: svgUrl(citadelSvg(artStage, "night", { tone: "dark" })),
      }
    }
    return {
      baseSrc: svgUrl(citadelSvg(artStage, artState, { tone: "dark" })),
      glowSrc: undefined,
    }
  }, [artStage, artState, pulses])

  const summary = stuckCount > 0 ? `${live} delivered, ${stuckCount} stuck` : `${live} delivered, nothing stuck`
  const words = placeWords(place).trim()
  const ariaLabel = words ? `${name} Citadel. ${summary}. ${words}` : `${name} Citadel. ${summary}.`
  const bodyStyle = placeBodyStyle(box, art)

  return (
    <button
      type="button"
      className="atlas-citadel"
      data-place="citadel"
      data-tone={place.tone}
      data-stage={stage}
      data-holds={place.holds.join(" ")}
      data-citadel-stage={artStage}
      data-citadel-state={artState}
      data-cracked={damaged || undefined}
      data-selected={selected || undefined}
      aria-label={ariaLabel}
      style={{
        left: `${box.x}px`,
        top: `${box.y}px`,
        width: `${box.w}px`,
        height: `${box.h}px`,
      }}
      onClick={e => {
        e.stopPropagation()
        onSelect()
      }}
      onFocus={() => onFocus?.(box)}
    >
      <span
        className="atlas-citadel-frame"
        style={{
          left: `${art.x}px`,
          top: `${art.y}px`,
          width: `${art.w}px`,
          height: `${art.h}px`,
        }}
        aria-hidden="true"
      >
        <img
          className="atlas-citadel-art"
          src={baseSrc}
          width={art.w}
          height={art.h}
          alt=""
          draggable={false}
        />
        {glowSrc && (
          <img
            className="atlas-city-glow"
            src={glowSrc}
            width={art.w}
            height={art.h}
            alt=""
            draggable={false}
          />
        )}
      </span>
      <span className="atlas-citadel-body" style={bodyStyle}>
        <span
          className="atlas-citadel-caption"
          data-damaged={damaged || undefined}
          style={{ fontSize: `${capFont}px` }}
        >
          {capText}
        </span>
        <PlaceNumbers rows={numbers} font={numFont} />
      </span>
    </button>
  )
})
