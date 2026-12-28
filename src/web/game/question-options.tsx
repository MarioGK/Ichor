/**
 * Adaptive choice renderer for ordinary questions (src/web/game/question-options.tsx).
 * Picks compact list, local colour preview gallery, or aligned pros/cons comparison
 * via questionLayout(options) while preserving plain accessible labels, 44px targets,
 * keyboard focus rings, pressed state, and exact label delivery on pick.
 */
import { questionLayout, type QuestionOption } from "../../question-options.ts"
import { injectStyleOnce } from "../style-once.ts"
import { Icon } from "../icons.tsx"
import { QuestionContent } from "./question-content.tsx"
import css from "./question-options.css" with { type: "text" }

injectStyleOnce("question-options", css)

export type QuestionOptionsProps = {
  options: QuestionOption[]
  multi: boolean
  selected: string[]
  recommended?: string
  disabled: boolean
  onPick: (label: string) => void
}

type RichOption = QuestionOption & {
  detail?: string
  description?: string
  preview?: unknown
  color?: unknown
  colour?: unknown
  swatch?: unknown
  pros?: readonly string[]
  cons?: readonly string[]
}

const HEX_COLOUR = /^#(?:[\da-f]{3}|[\da-f]{6})$/i

function localSwatch(option: RichOption): string | undefined {
  for (const candidate of [option.swatch, option.color, option.colour, option.preview]) {
    if (typeof candidate === "string") {
      const clean = candidate.trim()
      if (HEX_COLOUR.test(clean)) return clean
    }
  }
  return undefined
}

function optionDetail(option: RichOption): string | undefined {
  const raw = typeof option.detail === "string"
    ? option.detail
    : typeof option.description === "string"
      ? option.description
      : ""
  const clean = raw.trim()
  return clean || undefined
}

function stringItems(value: readonly string[] | undefined): string[] {
  if (!Array.isArray(value)) return []
  return value.filter(item => typeof item === "string" && item.trim().length > 0).map(item => item.trim())
}

function optionKey(label: string, index: number, counts: Map<string, number>): string {
  return (counts.get(label) ?? 0) > 1 ? `${label}::${index}` : label
}

function OptionFace({ label, detail, swatch, isSelected, isRecommended }: {
  label: string
  detail?: string
  swatch?: string
  isSelected: boolean
  isRecommended: boolean
}) {
  return <>{swatch && (
    <span
      className="gqopt-swatch"
      data-swatch={swatch}
      aria-hidden="true"
      style={{ backgroundColor: swatch }}
    />
  )}{isSelected && (
    <span className="gqopt-check" aria-hidden="true">
      <Icon name="check" size={14} />
    </span>
  )}<span className="gk-btn-label">{isRecommended && <span className="gask-recommended">Recommended</span>}{label}</span>{detail && (
    <span className="gqopt-detail">
      <QuestionContent text={detail} />
    </span>
  )}</>
}

export function QuestionOptions({ options, multi, selected, recommended, disabled, onPick }: QuestionOptionsProps) {
  if (options.length === 0) return null
  const layout = questionLayout(options)
  const counts = new Map<string, number>()
  for (const option of options) counts.set(option.label, (counts.get(option.label) ?? 0) + 1)

  const handlePick = (label: string) => {
    if (!disabled) onPick(label)
  }

  if (layout === "comparison") {
    return (
      <div
        className="gqopt gqopt-compare"
        role="group"
        aria-label="Answer choices"
        data-question-options=""
        data-layout="comparison"
        data-multi={multi || undefined}
      >
        <div className="gqopt-compare-head" aria-hidden="true">
          <span>Option</span>
          <span>Pros</span>
          <span>Cons</span>
        </div>
        {options.map((raw, index) => {
          const option = raw as RichOption
          const isSelected = selected.includes(option.label)
          const isRecommended = recommended !== undefined && option.label === recommended
          const detail = optionDetail(option)
          const swatch = localSwatch(option)
          const pros = stringItems(option.pros)
          const cons = stringItems(option.cons)
          return (
            <div
              key={optionKey(option.label, index, counts)}
              className="gqopt-item"
              data-option={option.label}
              data-selected={isSelected || undefined}
              data-recommended={isRecommended || undefined}
            >
              <button
                type="button"
                className="gqopt-btn"
                aria-pressed={isSelected}
                data-kind={isSelected || isRecommended ? "you" : "quiet"}
                data-option-btn={option.label}
                data-selected={isSelected || undefined}
                data-recommended={isRecommended || undefined}
                disabled={disabled}
                onClick={() => handlePick(option.label)}
              >
                <OptionFace
                  label={option.label}
                  detail={detail}
                  swatch={swatch}
                  isSelected={isSelected}
                  isRecommended={isRecommended}
                />
              </button>
              <div className="gqopt-compare-cell">
                <span className="gqopt-compare-label" data-kind="pros">Pros</span>
                {pros.length > 0 ? (
                  <ul className="gqopt-compare-items">
                    {pros.map((item, i) => (
                      <li key={i}><QuestionContent text={item} /></li>
                    ))}
                  </ul>
                ) : (
                  <span className="gqopt-compare-empty">None listed</span>
                )}
              </div>
              <div className="gqopt-compare-cell">
                <span className="gqopt-compare-label" data-kind="cons">Cons</span>
                {cons.length > 0 ? (
                  <ul className="gqopt-compare-items">
                    {cons.map((item, i) => (
                      <li key={i}><QuestionContent text={item} /></li>
                    ))}
                  </ul>
                ) : (
                  <span className="gqopt-compare-empty">None listed</span>
                )}
              </div>
            </div>
          )
        })}
      </div>
    )
  }

  const listClass = layout === "gallery" ? "gqopt gqopt-gallery" : "gqopt gqopt-list"
  return (
    <div
      className={listClass}
      role="group"
      aria-label="Answer choices"
      data-question-options=""
      data-layout={layout}
      data-multi={multi || undefined}
    >
      {options.map((raw, index) => {
        const option = raw as RichOption
        const isSelected = selected.includes(option.label)
        const isRecommended = recommended !== undefined && option.label === recommended
        const detail = optionDetail(option)
        const swatch = localSwatch(option)
        return (
          <button
            key={optionKey(option.label, index, counts)}
            type="button"
            className="gqopt-btn"
            aria-pressed={isSelected}
            data-kind={isSelected || isRecommended ? "you" : "quiet"}
            data-option-btn={option.label}
            data-selected={isSelected || undefined}
            data-recommended={isRecommended || undefined}
            disabled={disabled}
            onClick={() => handlePick(option.label)}
          >
            <OptionFace
              label={option.label}
              detail={detail}
              swatch={swatch}
              isSelected={isSelected}
              isRecommended={isRecommended}
            />
          </button>
        )
      })}
    </div>
  )
}
