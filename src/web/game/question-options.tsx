/**
 * Adaptive choice renderer for ordinary questions (src/web/game/question-options.tsx).
 * Picks compact list, formatted or colour preview gallery, or aligned pros/cons comparison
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

function optionKey(label: string, index: number, counts: Map<string, number>): string {
  return (counts.get(label) ?? 0) > 1 ? `${label}::${index}` : label
}

function OptionFace({ label, detail, swatch, sample, isSelected, isRecommended }: {
  label: string
  detail?: string
  swatch?: string
  sample?: string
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
  )}{sample && (
    <span className="gqopt-sample">
      <QuestionContent text={sample} />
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
        {options.map((option, index) => {
          const isSelected = selected.includes(option.label)
          const isRecommended = recommended !== undefined && option.label === recommended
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
                  detail={option.detail}
                  isSelected={isSelected}
                  isRecommended={isRecommended}
                />
              </button>
              {(["pros", "cons"] as const).map(field => (
                <div key={field} className="gqopt-compare-cell">
                  <span className="gqopt-compare-label" data-kind={field}>{field === "pros" ? "Pros" : "Cons"}</span>
                  <div className="gqopt-compare-items"><QuestionContent text={option[field]!} /></div>
                </div>
              ))}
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
      {options.map((option, index) => {
        const isSelected = selected.includes(option.label)
        const isRecommended = recommended !== undefined && option.label === recommended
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
              detail={option.detail}
              swatch={layout === "gallery" && /^#[0-9a-f]{6}$/i.test(option.preview ?? "") ? option.preview : undefined}
              sample={layout === "gallery" ? option.sample : undefined}
              isSelected={isSelected}
              isRecommended={isRecommended}
            />
          </button>
        )
      })}
    </div>
  )
}
