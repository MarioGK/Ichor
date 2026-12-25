/** Architectural Keep Citadel for the center of the Blood Atlas, plus its external readable caption. */
import { memo } from "react"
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

const TOWER_WINDOWS: readonly [number, number][] = [
  [107, 68],
  [134, 76],
  [150, 76],
  [202, 76],
  [218, 76],
  [244, 68],
  [49, 80],
  [88, 94],
  [268, 94],
  [301, 80],
]

export type CitadelProps = {
  citadel: CitadelLayout
  delivered: number
  stuck: number
  selected: boolean
  focused: boolean
  onSelect: () => void
}

export const Citadel = memo(function Citadel({
  citadel,
  delivered,
  stuck,
  selected,
  focused,
  onSelect,
}: CitadelProps) {
  const live = Math.max(0, delivered)
  const stuckCount = Math.max(0, stuck)
  const stage = citadelStage(live)
  const { text: capText, damaged } = citadelCaption(live, stuckCount)
  const { box, caption } = citadel
  const capFont = Math.max(12, caption.fontSize)

  const hitX = Math.min(box.x, caption.x)
  const hitY = box.y
  const hitW = Math.max(44, Math.max(box.x + box.w, caption.x + caption.w) - hitX)
  const hitH = Math.max(44, caption.y + caption.h - hitY)

  const plinthStroke = damaged
    ? "var(--atlas-gold-border)"
    : selected || focused
      ? "var(--atlas-silver-bright)"
      : "var(--seam-2)"

  return <g
    className="atlas-citadel"
    data-place="citadel"
    data-stage={stage}
    data-cracked={damaged || undefined}
    data-selected={selected || undefined}
    data-focused={focused || undefined}
    onClick={e => { e.stopPropagation(); onSelect() }}
  >
    <rect className="atlas-tap" x={hitX} y={hitY} width={hitW} height={hitH} fill="transparent" />

    <svg x={box.x} y={box.y} width={box.w} height={box.h} viewBox="0 0 360 138" overflow="visible">
      {/* Ground plinth and bedrock ridge */}
      <ellipse
        cx="180"
        cy="126"
        rx="164"
        ry="14"
        fill="var(--atlas-cit-plinth)"
        stroke={plinthStroke}
        strokeWidth={selected || focused ? 2.4 : 1.4}
      />
      <path
        d="M18 126 L70 121 L126 117 L234 117 L290 121 L342 126 L342 134 L18 134 Z"
        fill="var(--atlas-cit-rock)"
      />
      <path
        d="M18 126 L70 121 L126 117 L234 117 L290 121 L342 126"
        fill="none"
        stroke="var(--atlas-silver-mid)"
        strokeWidth="1.8"
      />

      {stage === "young" ? <>
        {/* Young Citadel (0-3 delivered): compact keep, central lantern spire, dashed future wings */}
        <path
          d="M106 120 V96 H120 V102 H134 V96 H148 V120 Z"
          fill="var(--atlas-cit-stone)"
          stroke="var(--atlas-silver-mid)"
          strokeWidth="1.6"
        />
        {damaged ? <>
          <path
            d="M212 120 V96 H226 L233 105 L242 94 H256 V120 Z"
            fill="var(--atlas-cit-damaged)"
            stroke="var(--blood)"
            strokeWidth="2"
          />
          <path
            d="M232 94 L225 106 L236 113 L229 121"
            fill="none"
            stroke="var(--bright)"
            strokeWidth="2.5"
            strokeLinejoin="miter"
          />
          <path
            d="M248 96 L243 107 L252 118"
            fill="none"
            stroke="var(--ask)"
            strokeWidth="2.1"
            strokeLinejoin="miter"
          />
          <polygon points="262,82 270,78 268,87" fill="var(--atlas-silver-mid)" />
          <polygon points="274,76 284,86 274,96 264,86" fill="var(--ask)" stroke="var(--atlas-gold-ink)" strokeWidth="1.5" />
          <rect x="272.5" y="81" width="3" height="6" fill="var(--atlas-gold-ink)" />
          <rect x="272.5" y="88.6" width="3" height="2.6" fill="var(--atlas-gold-ink)" />
        </> : <>
          <path
            d="M212 120 V96 H226 V102 H240 V96 H254 V120 Z"
            fill="var(--atlas-cit-stone)"
            stroke="var(--atlas-silver-mid)"
            strokeWidth="1.6"
          />
          <path
            d="M254 84 L278 68 L298 84 V122"
            fill="none"
            stroke="var(--seam-2)"
            strokeWidth="1.4"
            strokeDasharray="4 4"
          />
        </>}
        <path
          d="M144 120 V66 H158 V56 H202 V66 H216 V120 Z"
          fill="var(--atlas-cit-stone)"
          stroke="var(--atlas-cit-silver)"
          strokeWidth="2"
        />
        <path
          d="M164 56 V32 L180 10 L196 32 V56 Z"
          fill="var(--atlas-cit-spire)"
          stroke="var(--atlas-cit-silver)"
          strokeWidth="2"
        />
        <polygon points="180,2 185,8 180,14 175,8" fill="var(--blood)" />
        <path
          d="M62 122 V84 L82 68 L106 84"
          fill="none"
          stroke="var(--seam-2)"
          strokeWidth="1.4"
          strokeDasharray="4 4"
        />
        {/* Lit windows: 1 per delivered quest up to 3 */}
        {live >= 1 && <path d="M174 37 C174 33 176.5 30 180 30 C183.5 30 186 33 186 37 V49 H174 Z" fill="var(--bright)" />}
        {live >= 2 && <rect x="152" y="78" width="9" height="16" fill="var(--bright)" />}
        {live >= 3 && <rect x="199" y="78" width="9" height="16" fill="var(--bright)" />}
      </> : <>
        {/* Rising (4-9) and Grown (10+) Citadel */}
        {stage === "grown" && <>
          <path d="M36 123 V70 L54 48 L72 70 V121 Z" fill="var(--atlas-cit-stone)" stroke="var(--atlas-cit-silver)" strokeWidth="1.8" />
          <path d="M72 121 V80 H118 V119 Z" fill="var(--atlas-cit-stone)" stroke="var(--atlas-silver-mid)" strokeWidth="1.6" />
          <path d="M72 86 Q98 74 122 60" fill="none" stroke="var(--atlas-cit-silver)" strokeWidth="2" />
        </>}
        <path d="M96 119 V54 L111 34 L126 54 V119 Z" fill="var(--atlas-cit-stone)" stroke="var(--atlas-cit-silver)" strokeWidth="1.9" />

        {/* Central Grand Keep + forged-silver horned wings */}
        <path d="M122 119 V60 H146 V44 H214 V60 H238 V119 Z" fill="var(--atlas-cit-stone)" stroke="var(--atlas-cit-silver)" strokeWidth="2" />
        <path d="M154 60 V36 H166 V22 L180 6 L194 22 V36 H206 V60 Z" fill="var(--atlas-cit-spire)" stroke="var(--atlas-cit-silver)" strokeWidth="2.2" />
        <path d="M161 55 C145 48 140 35 146 22 C150 34 156 43 165 47 Z" fill="var(--atlas-silver-bright)" />
        <path d="M199 55 C215 48 220 35 214 22 C210 34 204 43 195 47 Z" fill="var(--atlas-silver)" />

        {/* Right wing: whole when healthy, cracked in crimson & gold when stuck */}
        {damaged ? <>
          <path d="M238 119 V58 L252 42 L261 56 L268 50 V119 Z" fill="var(--atlas-cit-damaged)" stroke="var(--blood)" strokeWidth="2" />
          <path d="M268 119 V84 L292 90 L302 80 H322 V123 Z" fill="var(--atlas-cit-damaged)" stroke="var(--ask)" strokeWidth="1.8" />
          <path d="M251 44 L244 66 L256 80 L246 100 L256 118" fill="none" stroke="var(--bright)" strokeWidth="2.6" strokeLinejoin="miter" />
          <path d="M298 80 L290 96 L302 107 L295 121" fill="none" stroke="var(--ask)" strokeWidth="2.3" strokeLinejoin="miter" />
          <polygon points="274,70 282,66 280,75" fill="var(--atlas-silver-mid)" />
          <polygon points="308,64 316,68 309,73" fill="var(--blood)" />
          <polygon points="292,44 302,54 292,64 282,54" fill="var(--ask)" stroke="var(--atlas-gold-ink)" strokeWidth="1.5" />
          <rect x="290.5" y="49" width="3" height="6" fill="var(--atlas-gold-ink)" />
          <rect x="290.5" y="56.6" width="3" height="2.6" fill="var(--atlas-gold-ink)" />
        </> : <>
          <path d="M234 119 V54 L249 34 L264 54 V119 Z" fill="var(--atlas-cit-stone)" stroke="var(--atlas-cit-silver)" strokeWidth="1.9" />
          {stage === "grown" && <>
            <path d="M288 86 Q262 74 238 60" fill="none" stroke="var(--atlas-cit-silver)" strokeWidth="2" />
            <path d="M242 119 V80 H288 V121 Z" fill="var(--atlas-cit-stone)" stroke="var(--atlas-silver-mid)" strokeWidth="1.6" />
            <path d="M288 121 V70 L306 48 L324 70 V123 Z" fill="var(--atlas-cit-stone)" stroke="var(--atlas-cit-silver)" strokeWidth="1.8" />
          </>}
        </>}

        {/* Lit arterial windows */}
        <path d="M174 34 C174 29 176.5 26 180 26 C183.5 26 186 29 186 34 V48 H174 Z" fill="var(--bright)" />
        {TOWER_WINDOWS.map(([wx, wy], i) => {
          if (stage !== "grown" && (wx < 95 || wx > 265)) return null
          if (damaged && wx >= 238) {
            return <rect key={i} x={wx} y={wy - 2} width="8" height="14" fill="var(--ground)" stroke="var(--seam-2)" strokeWidth="1" />
          }
          if (i + 1 < live) {
            return <rect key={i} x={wx} y={wy - 2} width="8" height="14" fill="var(--bright)" />
          }
          return null
        })}
        {damaged && <rect x="306" y="94" width="8" height="14" fill="var(--ask)" />}
      </>}

      {/* Central Citadel Gate */}
      <path
        d="M167 119 V90 C167 81 173 76 180 76 C187 76 193 81 193 90 V119 Z"
        fill="var(--ground)"
        stroke="var(--atlas-cit-silver)"
        strokeWidth="2"
      />
      <path
        d="M173 119 V93 C173 88 176 85 180 85 C184 85 187 88 187 93 V119 Z"
        fill="var(--blood)"
        opacity="0.4"
      />
      <line x1="180" y1="76" x2="180" y2="119" stroke="var(--atlas-silver-mid)" strokeWidth="1.2" />
    </svg>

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
      rx={4}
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
