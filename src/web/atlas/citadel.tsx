/** Architectural Citadel button for the center of the Blood Atlas world map, plus shared place numbers. */
import { memo, useMemo, type CSSProperties } from "react"
import { svgUrl } from "../game/art.tsx"
import { Glyph, type GlyphName } from "../game/kit.tsx"
import { citadel as citadelSvg, type CitadelState } from "../game/sigil/world.ts"
import { citadelStageFor } from "../game/world.tsx"
import {
  citadelCaption,
  placeWords,
  type Box,
  type CitadelPlace,
  type NumberPart,
  type WorldLayout,
} from "./cities.ts"

export { citadelCaption }

export type CitadelStage = "young" | "rising" | "grown"

export function citadelStage(delivered: number): CitadelStage {
  const n = Math.max(0, delivered)
  if (n <= 3) return "young"
  if (n <= 9) return "rising"
  return "grown"
}

const NUMBER_GLYPH: Record<NumberPart["kind"], GlyphName> = {
  needs: "you",
  running: "now",
  waiting: "clock",
  eta: "next",
}

type CardLayout = WorldLayout["citadel"] | WorldLayout["cities"][number]

// Absolute children start at the padding edge. Layout boxes start at the outer border.
export function cardBoxStyle(box: Box, border = 0): CSSProperties {
  return {
    left: `${box.x - border}px`,
    top: `${box.y - border}px`,
    width: `${box.w}px`,
    height: `${box.h}px`,
  }
}

export function cardTextStyle(layout: CardLayout): CSSProperties {
  return {
    ...cardBoxStyle(layout.body, layout.border),
    fontSize: `${layout.font}px`,
    lineHeight: `${layout.lineH}px`,
    gap: `${layout.rowGap}px`,
  }
}

/** Rows of place counts and next-live time, each preceded by its single-colour Glyph. */
export const PlaceNumbers = memo(function PlaceNumbers({ layout }: { layout: CardLayout }) {
  const { numbers, rowGap, partGap, iconGap, iconSize } = layout
  if (!numbers.length) return null
  return (
    <span className="atlas-numbers" style={{ gap: `${rowGap}px` }}>
      {numbers.map((row, ri) => (
        <span key={ri} className="atlas-num-row" style={{ gap: `${partGap}px` }}>
          {row.map((part, pi) => (
            <span key={`${part.kind}-${pi}`} className="atlas-num" data-kind={part.kind} style={{ gap: `${iconGap}px` }}>
              <Glyph name={NUMBER_GLYPH[part.kind]} size={iconSize} />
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
  const { damaged } = citadelCaption(live, stuckCount)
  const { box, art, border, captionLines } = layout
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
      style={{ ...cardBoxStyle(box), borderWidth: `${border}px` }}
      onClick={e => {
        e.stopPropagation()
        onSelect()
      }}
      onFocus={() => onFocus?.(box)}
    >
      <span
        className="atlas-citadel-frame"
        style={cardBoxStyle(art, border)}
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
      <span className="atlas-citadel-body" style={cardTextStyle(layout)}>
        <span className="atlas-citadel-caption" data-damaged={damaged || undefined}>
          {captionLines.map((line, i) => (
            <span key={i} className="atlas-citadel-line">{line}</span>
          ))}
        </span>
        <PlaceNumbers layout={layout} />
      </span>
    </button>
  )
})
