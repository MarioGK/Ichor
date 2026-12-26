/** Architectural Citadel button for the center of the Blood Atlas world map, plus shared place numbers. */
import { memo, useMemo, type CSSProperties } from "react"
import { svgUrl } from "../game/art.tsx"
import { Glyph, type GlyphName } from "../game/kit.tsx"
import { fortParts } from "./fort-parts.ts"
import type { RealmStyle } from "./growth.ts"
import { capitalFlagTop, pixelFort } from "./pixel-fort.ts"
import { type CitadelState } from "../game/sigil/world.ts"
import { citadelStageFor, GodFort } from "../game/world.tsx"
import { WorkspaceLogo } from "../ui.tsx"
import {
  citadelCaption,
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

export { citadelCaption }

const NUMBER_GLYPH: Record<NumberPart["kind"], GlyphName> = {
  needs: "you",
  running: "now",
  waiting: "clock",
  eta: "next",
}

// Absolute children start at the inside edge of the button border.
export function boxStyle(box: Box, border = 0): CSSProperties {
  return {
    left: `${box.x - border}px`,
    top: `${box.y - border}px`,
    width: `${box.w}px`,
    height: `${box.h}px`,
  }
}

type PlaceLayout = WorldLayout["citadel"] | WorldLayout["cities"][number]

export function PlaceBody({ layout, damaged }: { layout: PlaceLayout; damaged?: boolean }) {
  const { body, border, font, lineH, rowGap } = layout
  const citadel = "captionLines" in layout
  return (
    <span
      className={citadel ? "atlas-citadel-body" : "atlas-city-body"}
      style={{
        ...boxStyle(body, border),
        fontSize: `${font}px`,
        lineHeight: `${lineH}px`,
        gap: `${rowGap}px`,
      }}
    >
      <span className={citadel ? "atlas-citadel-name" : "atlas-city-name"}>
        {layout.nameLines.map((line, i) => (
          <span key={i} className={citadel ? "atlas-citadel-line" : "atlas-city-line"}>{line}</span>
        ))}
      </span>
      {citadel && (
        <span className="atlas-citadel-caption" data-damaged={damaged || undefined}>
          {layout.captionLines.map((line, i) => (
            <span key={i} className="atlas-citadel-line">{line}</span>
          ))}
        </span>
      )}
      {!citadel && layout.partyLabel && <span className="atlas-party-name">{layout.partyLabel}</span>}
      <PlaceNumbers layout={layout} />
    </span>
  )
}

/** Rows of place counts and next-live time, each preceded by its single-colour Glyph. */
function PlaceNumbers({ layout }: { layout: PlaceLayout }) {
  const { numbers, rowGap, partGap, iconGap, iconSize } = layout
  if (!numbers.length) return null
  return (
    <span className="atlas-numbers" data-motion-caption="place" style={{ gap: `${rowGap}px` }}>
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
}

export type CitadelProps = {
  identity?: string
  logoId?: string
  godTone?: CitadelPlace["tone"]
  realmStyle?: RealmStyle
  place: CitadelPlace
  layout: WorldLayout["citadel"]
  selected: boolean
  onSelect: () => void
  onFocus?: (box: Box) => void
}

export const Citadel = memo(function Citadel({
  identity,
  logoId,
  godTone,
  realmStyle,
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
  const { box, art, border } = layout
  const { image, crest, size } = flagLayout(art, artStage)
  const pulses = place.tone === "run" && artState === "night"

  const { baseSrc, glowSrc } = useMemo(() => ({
    baseSrc: svgUrl(pixelFort(-1, artStage, place.tone, false, damaged, live, fortParts(identity ?? place.name, realmStyle))),
    glowSrc: pulses ? svgUrl(pixelFort(-1, artStage, place.tone, true, false)) : undefined,
  }), [artStage, place.tone, damaged, pulses, live, identity, place.name, realmStyle])

  const summary = stuckCount > 0 ? `${live} delivered, ${stuckCount} stuck` : `${live} delivered, nothing stuck`
  const words = placeWords(place).trim()
  const ariaLabel = words ? `${place.name}. ${summary}. ${words}` : `${place.name}. ${summary}.`

  return (
    <button
      type="button"
      className="atlas-citadel"
      data-place="citadel"
      data-tone={place.tone}
      data-stage={stage}
      data-pin={art.y < 0 || undefined}
      data-holds={place.holds.join(" ")}
      data-members={place.quests.join(" ")}
      data-citadel-stage={artStage}
      data-citadel-state={artState}
      data-cracked={damaged || undefined}
      data-selected={selected || undefined}
      aria-label={ariaLabel}
      style={{ ...boxStyle(box), borderWidth: `${border}px` }}
      onClick={e => {
        e.stopPropagation()
        onSelect()
      }}
      onFocus={e => { if (e.currentTarget.matches(":focus-visible")) onFocus?.(box) }}
    >
      <span
        className="atlas-citadel-frame"
        style={boxStyle(art, border)}
        aria-hidden="true"
      >
        <img
          className="atlas-citadel-art"
          style={image}
          src={baseSrc}
          width={art.w}
          height={art.h}
          alt=""
          draggable={false}
        />
        {glowSrc && (
          <img
            className="atlas-city-glow"
            style={image}
            src={glowSrc}
            width={art.w}
            height={art.h}
            alt=""
            draggable={false}
          />
        )}
        <span className="atlas-crest" style={crest}>
          {logoId ? <WorkspaceLogo projectId={identity ?? place.name} logoId={logoId} size={size} surface="raise" />
            : <GodFort id={identity ?? place.name} stage={artStage} damaged={damaged} working={godTone === "run"} needs={godTone === "you"} size={size} />}
        </span>
      </span>
      <PlaceBody layout={layout} damaged={damaged} />
    </button>
  )
})

// Keep the gate fixed so the crest moves up as the keep grows. A short
// grid card has room beside the tower, or just above it in a side column.
function flagLayout(art: Box, stage: number) {
  const size = Math.max(14, Math.min(26, Math.round(art.h * .2)))
  const plate = size + 4
  const top = (capitalFlagTop(stage) - 1) / 76
  const spare = art.w - plate
  if (art.h < 44 && art.y < plate + 2) {
    return {
      size,
      image: { width: spare },
      crest: { left: spare, top: Math.round((art.h - plate) * top) },
    }
  }
  const inset = art.y >= plate + 2 ? 0 : plate - 1
  const height = art.h - inset
  return {
    size,
    image: { top: inset, height },
    crest: { left: Math.round(spare / 2), top: Math.round(height * top) + inset - plate + 1 },
  }
}
