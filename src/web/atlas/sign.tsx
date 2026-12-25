/** Place signs (by state, with shape + colour, hero sigil, folded counts) and map label cards. */
import { memo } from "react"
import { sigil } from "../sigils.ts"
import type { LabelLayout, PlaceLayout } from "./layout.ts"

export type PlaceSignProps = {
  place: PlaceLayout
  heroAvatar?: number
  selected: boolean
  focused: boolean
  fresh?: boolean
  onSelect: (id: string) => void
}

function diamond(rx: number, ry = rx): string {
  return `0,${-ry} ${rx},0 0,${ry} ${-rx},0`
}

function hexagon(r: number): string {
  const x = Math.round(r * 0.9)
  const y = Math.round(r * 0.5)
  return `0,${-r} ${x},${-y} ${x},${y} 0,${r} ${-x},${y} ${-x},${-y}`
}

function octagon(r: number): string {
  const o = Math.round(r * 0.45)
  return `${-o},${-r} ${o},${-r} ${r},${-o} ${r},${o} ${o},${r} ${-o},${r} ${-r},${o} ${-r},${-o}`
}

function SignBody({ place }: { place: PlaceLayout }) {
  const { kind, state, needs, r, count } = place

  if (kind === "folded") {
    const rx = r + 6
    const ry = r + 1
    if (state === "live") {
      return <>
        <polygon points={diamond(rx, ry)} fill="var(--blood)" stroke="var(--atlas-silver-bright)" strokeWidth="1.6" />
        <text className="atlas-fold-count" y="4" textAnchor="middle" fill="#ffffff" fontSize={12}>
          {count}
        </text>
      </>
    }
    const stroke = needs ? "var(--ask)" : state === "planned" ? "var(--atlas-vein-planned)" : "var(--atlas-silver-mid)"
    const fill = needs ? "var(--atlas-gold-soft)" : "var(--ground)"
    const textFill = needs ? "var(--ask)" : "var(--dim)"
    return <>
      <polygon
        points={diamond(rx, ry)}
        fill={fill}
        stroke={stroke}
        strokeWidth={needs ? 1.9 : 1.5}
        strokeDasharray={needs ? undefined : "3 2"}
      />
      <text className="atlas-fold-count" y="4" textAnchor="middle" fill={textFill} fontSize={12}>
        {state === "planned" ? `+${count}` : state === "unknown" ? (count === 1 ? "?" : `${count}?`) : count}
      </text>
    </>
  }

  switch (state) {
    case "live":
      return <>
        <polygon points={diamond(r)} fill="var(--blood)" stroke="var(--atlas-silver-bright)" strokeWidth="1.6" />
        <polygon points={diamond(Math.round(r * 0.44))} fill="var(--atlas-silver-bright)" />
      </>

    case "building":
      return <>
        <polygon points={hexagon(r)} fill="var(--plate)" stroke="var(--bright)" strokeWidth="2" />
        <polygon points={diamond(Math.round(r * 0.52))} fill="var(--blood)" />
      </>

    case "judging": {
      const k = Math.round(r * 0.46)
      return <>
        <polygon points={octagon(r)} fill="var(--plate)" stroke="var(--atlas-silver-bright)" strokeWidth="1.9" />
        <path
          d={`M${-k} ${-k}L${k} ${k}M${k} ${-k}L${-k} ${k}`}
          stroke="var(--bright)"
          strokeWidth="2.1"
          strokeLinecap="square"
        />
      </>
    }

    case "stuck":
      return <>
        <polygon
          points={octagon(r)}
          fill={needs ? "var(--atlas-gold-soft)" : "var(--plate)"}
          stroke={needs ? "var(--ask)" : "var(--bright)"}
          strokeWidth="2.1"
        />
        <path
          d="M-4 -8L3 -1L-3 3L5 9"
          fill="none"
          stroke="var(--bright)"
          strokeWidth="2.2"
          strokeLinecap="square"
        />
      </>

    case "needs-plan":
      return <>
        <polygon
          points={diamond(r)}
          fill={needs ? "var(--atlas-gold-soft)" : "var(--plate)"}
          stroke={needs ? "var(--ask)" : "var(--atlas-silver-mid)"}
          strokeWidth="2.1"
        />
        <polygon
          points={diamond(Math.round(r * 0.44))}
          fill={needs ? "var(--ask)" : "var(--atlas-silver)"}
        />
      </>

    case "needs-live": {
      const a = Math.round(r * 0.42)
      return <>
        <polygon
          points={diamond(r)}
          fill={needs ? "var(--atlas-gold-soft)" : "var(--plate)"}
          stroke={needs ? "var(--ask)" : "var(--atlas-silver-mid)"}
          strokeWidth="2.1"
        />
        <path
          d={`M0 ${a}V${-a}M${-a} 0L0 ${-a}L${a} 0`}
          fill="none"
          stroke={needs ? "var(--ask)" : "var(--atlas-silver)"}
          strokeWidth="2"
          strokeLinecap="square"
          strokeLinejoin="miter"
        />
      </>
    }

    case "needs-model":
      return <>
        <polygon
          points={hexagon(r)}
          fill={needs ? "var(--atlas-gold-soft)" : "var(--plate)"}
          stroke={needs ? "var(--ask)" : "var(--atlas-silver-mid)"}
          strokeWidth="2.1"
        />
        <circle cx="-4.5" cy="0" r="1.9" fill={needs ? "var(--ask)" : "var(--atlas-silver)"} />
        <circle cx="0" cy="0" r="1.9" fill={needs ? "var(--ask)" : "var(--atlas-silver)"} />
        <circle cx="4.5" cy="0" r="1.9" fill={needs ? "var(--ask)" : "var(--atlas-silver)"} />
      </>

    case "waiting":
      return <>
        <polygon
          points={diamond(r)}
          fill="var(--plate)"
          stroke="var(--atlas-silver-mid)"
          strokeWidth="1.5"
          strokeDasharray="3 2"
        />
        <line x1="-3.5" y1="-4.5" x2="-3.5" y2="4.5" stroke="var(--atlas-silver)" strokeWidth="1.7" />
        <line x1="3.5" y1="-4.5" x2="3.5" y2="4.5" stroke="var(--atlas-silver)" strokeWidth="1.7" />
      </>

    case "unknown":
      return <>
        <polygon
          points={diamond(r)}
          fill="var(--plate)"
          stroke="var(--atlas-silver)"
          strokeWidth="1.7"
          strokeDasharray="3.5 2.5"
        />
        <text className="atlas-unknown-q" y="4.5" textAnchor="middle" fill="var(--text)" fontSize={13}>
          ?
        </text>
      </>

    case "planned":
    default:
      return <>
        <polygon
          points={diamond(r - 1)}
          fill="var(--ground)"
          stroke="var(--atlas-vein-planned)"
          strokeWidth="1.5"
        />
        <circle r="2.2" fill="var(--atlas-vein-planned)" />
      </>
  }
}

export const PlaceSign = memo(function PlaceSign({
  place,
  heroAvatar,
  selected,
  focused,
  fresh,
  onSelect,
}: PlaceSignProps) {
  const { id, kind, state, needs, x, y, r } = place
  const activeFocus = selected || focused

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
    <circle className="atlas-focus-ring" r={r + 5} data-active={activeFocus || undefined} />

    <SignBody place={place} />

    {heroAvatar !== undefined && (
      <g className="atlas-hero-badge" transform={`translate(${r - 1},${-r + 2})`}>
        <circle className="atlas-hero-pip" r="8" />
        <image href={sigil(heroAvatar)} x="-5.5" y="-5.5" width="11" height="11" />
      </g>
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

  return <g
    className="atlas-label"
    data-place={label.placeId}
    data-needs={label.needs || undefined}
    data-selected={selected || undefined}
    data-focused={focused || undefined}
    onClick={e => { e.stopPropagation(); onSelect(label.placeId) }}
  >
    <rect
      className="atlas-label-box"
      data-needs={label.needs || undefined}
      data-selected={selected || undefined}
      data-focused={focused || undefined}
      x={label.x}
      y={label.y}
      width={label.w}
      height={label.h}
      rx={4}
    />
    {label.lines.map((line, i) => (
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
        x={tx}
        y={Math.round(label.y + label.h - 7)}
        textAnchor="middle"
        fontSize={subFont}
      >
        {label.sub}
      </text>
    )}
  </g>
})
