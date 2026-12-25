/**
 * Place signs (each quest as its own ~40px forged questSigil via pickQuestSigil + useSubject,
 * distinct state frames & badges readable in color AND black-and-white) and sleek 2-line map labels.
 */
import { memo, useMemo } from "react"
import { svgUrl, useBeing, useSubject } from "../game/art.tsx"
import { pickQuestSigil, useThemeMode } from "../game/kit.tsx"
import { beingSvg } from "../game/sigil/being.ts"
import { angelSign, type SigilTone } from "../game/sigil/icons.ts"
import { questSigil, type QuestState as SigilQuestState } from "../game/sigil/quest.ts"
import { sigil as legacySigil } from "../sigils.ts"
import type { AtlasState, LabelLayout, PlaceLayout } from "./layout.ts"

export type PlaceSignProps = {
  place: PlaceLayout
  heroAvatar?: number
  heroName?: string
  selected: boolean
  focused: boolean
  fresh?: boolean
  onSelect: (id: string) => void
}

function diamond(rx: number, ry = rx): string {
  return `0,${-ry} ${rx},0 0,${ry} ${-rx},0`
}

function octagon(r: number): string {
  const o = Math.round(r * 0.44)
  return `${-o},${-r} ${o},${-r} ${r},${-o} ${r},${o} ${o},${r} ${-o},${r} ${-r},${o} ${-r},${-o}`
}

function brokenFrame(r: number): string {
  // Asymmetric notched/jagged octagon so "Stuck" is unmistakable even in grayscale
  const o = Math.round(r * 0.44)
  const k = Math.round(r * 0.72)
  return `${-o},${-r} ${o},${-r} ${r},${-o} ${k},0 ${r},${o} ${o},${r} ${-o},${r} ${-r},${o} ${-k},0 ${-r},${-o}`
}

function mapStateToSigilState(state: AtlasState): SigilQuestState {
  switch (state) {
    case "live": return "live"
    case "judging": return "judge"
    case "building":
    case "stuck":
    case "needs-live": return "building"
    default: return "planned"
  }
}

/** Corner badge for active Leader (sculpted beingSvg with fallback to legacy sigil image, never text). */
const HeroCornerBadge = memo(function HeroCornerBadge({
  heroKey,
  heroAvatar,
  r,
  theme,
}: {
  heroKey: string
  heroAvatar?: number
  r: number
  theme: "dark" | "light"
}) {
  const seed: string | number = heroKey || heroAvatar || 1
  const ready = useBeing(seed)
  const href = useMemo(() => {
    if (ready) return svgUrl(beingSvg(seed, 1, "working", { size: 16, theme }))
    return heroAvatar !== undefined ? legacySigil(heroAvatar) : svgUrl(beingSvg(seed, 1, "working", { size: 16, theme }))
  }, [seed, heroAvatar, ready, theme])

  return (
    <g className="atlas-hero-badge" transform={`translate(${r - 4},${-r + 4})`}>
      <circle className="atlas-hero-pip" r="8" />
      <image href={href} x="-6" y="-6" width="12" height="12" />
    </g>
  )
})

/** Distinct state-specific corner emblem so Angel / Stuck / Needs-you / Waiting differ in B&W too. */
function StateCornerBadge({
  state,
  needs,
  r,
  tone,
}: {
  state: AtlasState
  needs: boolean
  r: number
  tone: SigilTone
}) {
  const bx = r - 4
  const by = -r + 4

  if (state === "judging") {
    const href = svgUrl(angelSign("fighting", { size: 18, tone }))
    return (
      <g className="atlas-state-badge" data-badge="angel" transform={`translate(${bx},${by})`}>
        <circle className="atlas-badge-pip" data-badge="angel" r="9.5" />
        <image href={href} x="-7" y="-7" width="14" height="14" />
      </g>
    )
  }

  if (state === "stuck") {
    return (
      <g className="atlas-state-badge" data-badge="stuck" transform={`translate(${bx},${by})`}>
        <polygon className="atlas-badge-pip" data-badge="stuck" data-needs={needs || undefined} points={diamond(8.5)} />
        <path
          d="M-3 -3L3 3M3 -3L-3 3"
          stroke={needs ? "var(--atlas-gold-ink)" : "#ffffff"}
          strokeWidth="2"
          strokeLinecap="square"
        />
      </g>
    )
  }

  if (needs) {
    return (
      <g className="atlas-state-badge" data-badge="you" transform={`translate(${bx},${by})`}>
        <polygon className="atlas-badge-pip" data-badge="you" points={diamond(8.5)} />
        <rect x="-1.2" y="-4.5" width="2.4" height="5.2" fill="var(--atlas-gold-ink)" />
        <rect x="-1.2" y="2" width="2.4" height="2.3" fill="var(--atlas-gold-ink)" />
      </g>
    )
  }

  if (state === "waiting") {
    return (
      <g className="atlas-state-badge" data-badge="waiting" transform={`translate(${bx},${by})`}>
        <circle className="atlas-badge-pip" data-badge="waiting" r="7.5" />
        <line x1="-2.2" y1="-3.2" x2="-2.2" y2="3.2" stroke="var(--atlas-silver-bright)" strokeWidth="1.8" />
        <line x1="2.2" y1="-3.2" x2="2.2" y2="3.2" stroke="var(--atlas-silver-bright)" strokeWidth="1.8" />
      </g>
    )
  }

  return null
}

/** Forged ~40px quest sigil body with unmistakable shape + tone state framing. */
const QuestSigilBody = memo(function QuestSigilBody({
  place,
  theme,
}: {
  place: PlaceLayout
  theme: "dark" | "light"
}) {
  const { id, title, state, needs, r } = place
  const sigilState = mapStateToSigilState(state)
  // Pick ONLY from title (per kit.tsx) so a quest has the exact same picture everywhere!
  const spec = useMemo(() => pickQuestSigil({ id, title, sigilState }), [id, title, sigilState])
  const ready = useSubject(spec.subject)
  const size = Math.max(36, r * 2)
  const sigilHref = useMemo(
    () => (ready ? svgUrl(questSigil(spec.subject, spec.act, spec.ground, sigilState, { theme, size })) : ""),
    [spec.subject, spec.act, spec.ground, sigilState, theme, size, ready],
  )

  const frameR = r + 2
  const innerSize = Math.round(r * 1.84)
  const halfInner = Math.round(innerSize / 2)

  return <>
    {/* State-distinct engraved halo frame (readable in color AND black & white) */}
    {needs ? (
      <polygon
        className="atlas-state-frame"
        data-frame="you"
        points={diamond(frameR + 1)}
      />
    ) : state === "judging" ? (
      <polygon
        className="atlas-state-frame"
        data-frame="angel"
        points={octagon(frameR)}
      />
    ) : state === "stuck" ? (
      <polygon
        className="atlas-state-frame"
        data-frame="stuck"
        points={brokenFrame(frameR)}
      />
    ) : state === "waiting" ? (
      <circle
        className="atlas-state-frame"
        data-frame="waiting"
        r={frameR - 1}
      />
    ) : state === "planned" ? (
      <circle
        className="atlas-state-frame"
        data-frame="planned"
        r={frameR - 1}
      />
    ) : state === "live" ? (
      <polygon
        className="atlas-state-frame"
        data-frame="live"
        points={diamond(frameR)}
      />
    ) : (
      <circle
        className="atlas-state-frame"
        data-frame="building"
        r={frameR - 1}
      />
    )}

    {/* Quest's own forged sigil (rendered as soon as its lazy subject pack is ready) */}
    {sigilHref ? (
      <image
        className="atlas-quest-sigil"
        data-state={state}
        href={sigilHref}
        x={-halfInner}
        y={-halfInner}
        width={innerSize}
        height={innerSize}
      />
    ) : (
      <polygon
        className="atlas-quest-sigil"
        data-state={state}
        points={diamond(Math.round(r * 0.45))}
        fill={needs ? "var(--ask)" : state === "live" || state === "building" || state === "judging" ? "var(--blood)" : "var(--atlas-silver-mid)"}
      />
    )}
  </>
})

function FoldedOrWishBody({ place }: { place: PlaceLayout }) {
  const { kind, state, needs, r, count } = place

  if (kind === "folded") {
    const rx = r + 5
    const ry = r
    if (state === "live") {
      return <>
        <polygon points={diamond(rx, ry)} fill="var(--blood)" stroke="var(--atlas-silver-bright)" strokeWidth="1.6" />
        <text className="atlas-fold-count" y="4.5" textAnchor="middle" fill="#ffffff" fontSize={12.5}>
          {count}
        </text>
      </>
    }
    const stroke = needs ? "var(--ask)" : state === "planned" ? "var(--atlas-vein-planned)" : "var(--atlas-silver-mid)"
    const fill = needs ? "var(--atlas-gold-soft)" : "var(--plate)"
    const textFill = needs ? "var(--ask)" : "var(--text)"
    return <>
      <polygon
        points={diamond(rx, ry)}
        fill={fill}
        stroke={stroke}
        strokeWidth={needs ? 2 : 1.5}
        strokeDasharray={needs ? undefined : "3 2"}
      />
      <text className="atlas-fold-count" y="4.5" textAnchor="middle" fill={textFill} fontSize={12}>
        {state === "planned" ? `+${count}` : state === "unknown" ? (count === 1 ? "?" : `${count}?`) : count}
      </text>
    </>
  }

  // Wish ("unknown"): dashed diamond with '?'
  return <>
    <polygon
      points={diamond(r - 1)}
      fill="var(--plate)"
      stroke="var(--atlas-silver)"
      strokeWidth="1.7"
      strokeDasharray="3.5 2.5"
    />
    <text className="atlas-unknown-q" y="5" textAnchor="middle" fill="var(--text)" fontSize={14}>
      ?
    </text>
  </>
}

export const PlaceSign = memo(function PlaceSign({
  place,
  heroAvatar,
  heroName,
  selected,
  focused,
  fresh,
  onSelect,
}: PlaceSignProps) {
  const theme = useThemeMode()
  const tone: SigilTone = theme === "light" ? "light" : "dark"
  const { id, kind, state, needs, x, y, r } = place
  const activeFocus = selected || focused
  const isQuestSigil = kind === "quest" && state !== "unknown"

  // Decide single crisp corner badge: Angel > Stuck > Needs > Waiting > Hero
  const showStateBadge = isQuestSigil && (state === "judging" || state === "stuck" || needs || state === "waiting")
  const showHeroBadge = !showStateBadge && (heroAvatar !== undefined || !!place.hero)

  return <g
    className="atlas-place-node"
    data-place={id}
    data-kind={kind}
    data-state={state}
    data-needs={needs || undefined}
    data-selected={selected || undefined}
    data-focused={focused || undefined}
    data-fresh={fresh || undefined}
    transform={`translate(${x},${y})`}
    onClick={e => { e.stopPropagation(); onSelect(id) }}
  >
    {/* Exact 44x44 touch tap area */}
    <rect className="atlas-tap" x={-22} y={-22} width={44} height={44} fill="transparent" />

    {needs && <polygon className="atlas-beacon" points={diamond(r + 5)} />}
    {fresh && <polygon className="atlas-fresh-ring" points={diamond(r + 4)} />}
    <circle className="atlas-focus-ring" r={r + 4} data-active={activeFocus || undefined} />

    {isQuestSigil
      ? <QuestSigilBody place={place} theme={theme} />
      : <FoldedOrWishBody place={place} />}

    {showStateBadge && <StateCornerBadge state={state} needs={needs} r={r} tone={tone} />}
    {showHeroBadge && (
      <HeroCornerBadge
        heroKey={heroName ?? place.hero ?? String(heroAvatar ?? 1)}
        heroAvatar={heroAvatar}
        r={r}
        theme={theme}
      />
    )}
  </g>
})

export type PlaceLabelProps = {
  label: LabelLayout
  selected: boolean
  focused: boolean
  onSelect: (id: string) => void
}

export const PlaceLabel = memo(function PlaceLabel({
  label,
  selected,
  focused,
  onSelect,
}: PlaceLabelProps) {
  const titleFont = Math.max(13, label.fontSize)
  const subFont = Math.max(12, label.subFontSize)
  const tx = Math.round(label.x + label.w / 2)
  const isAct = !label.needs && (label.state === "building" || label.state === "judging")
  const isAngel = !label.needs && label.state === "judging"

  return <g
    className="atlas-label"
    data-place={label.placeId}
    data-state={label.state}
    data-needs={label.needs || undefined}
    data-selected={selected || undefined}
    data-focused={focused || undefined}
    onClick={e => { e.stopPropagation(); onSelect(label.placeId) }}
  >
    <rect
      className="atlas-label-box"
      data-needs={label.needs || undefined}
      data-angel={isAngel || undefined}
      data-selected={selected || undefined}
      data-focused={focused || undefined}
      x={label.x}
      y={label.y}
      width={label.w}
      height={label.h}
      rx={3}
    />
    {label.lines.slice(0, 1).map((line, i) => (
      <text
        key={i}
        className="atlas-label-title"
        x={tx}
        y={Math.round(label.y + 3 + titleFont + i * label.lineHeight)}
        textAnchor="middle"
        fontSize={titleFont}
      >
        {line}
      </text>
    ))}
    {label.sub && (
      <text
        className="atlas-label-sub"
        data-needs={label.needs || undefined}
        data-active={isAct || undefined}
        data-angel={isAngel || undefined}
        x={tx}
        y={Math.round(label.y + label.h - 6)}
        textAnchor="middle"
        fontSize={subFont}
      >
        {label.sub}
      </text>
    )}
  </g>
})
