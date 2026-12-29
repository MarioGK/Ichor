/**
 * Adaptive choice renderer for ordinary questions (src/web/game/question-options.tsx).
 * Picks compact list, visual/formatted/colour preview gallery, or aligned pros/cons comparison
 * via questionLayout(options) while preserving plain accessible labels, 44px targets,
 * keyboard focus rings, pressed state, fullscreen image inspection, and exact label delivery on pick.
 */
import { questionLayout, validOptionImage, type QuestionOption } from "../../question-options.ts"
import { injectStyleOnce } from "../style-once.ts"
import { Icon } from "../icons.tsx"
import { openPicture } from "../picture-open.ts"
import { QuestionContent } from "./question-content.tsx"
import css from "./question-options.css" with { type: "text" }

injectStyleOnce("question-options", css)

// Some older provider requests mark the recommendation in the option label.
export const RECOMMENDATION_SUFFIX = /\s*(?:\(recommended\)|\[recommended\])$/i

export type QuestionOptionsProps = {
  options: QuestionOption[]
  multi: boolean
  immediate?: boolean
  labelledBy?: string
  selected: string[]
  recommended?: string
  disabled: boolean
  onPick: (label: string) => void
}

type OptionDensity = "compact" | "wide"

type OptionHints = {
  density: OptionDensity
  hasDetail: boolean
  hasSample: boolean
  hasSwatch: boolean
  hasCode: boolean
}

function visibleText(value?: string): string {
  if (!value) return ""
  return value
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/?(?:p|div|li|blockquote|pre)>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[*_`~]/g, "")
    .replace(/[ \t]+/g, " ")
    .trim()
}

function hasCodeContent(value?: string): boolean {
  if (!value) return false
  return /```|<(?:pre|code)\b|`[^`]+`/i.test(value)
}

function maxWordLength(text: string): number {
  let max = 0
  for (const part of text.split(/[\s|/·,;:()]+/)) {
    if (part.length > max) max = part.length
  }
  return max
}

function lineCount(text: string): number {
  if (!text) return 0
  return text.split(/\r?\n/).filter(line => line.trim().length > 0).length
}

function isValidSwatch(preview?: string): preview is string {
  return typeof preview === "string" && /^#[0-9a-f]{6}$/i.test(preview)
}

function optionHints(
  options: QuestionOption[],
  layout: ReturnType<typeof questionLayout>,
  recommended?: string,
): OptionHints {
  let hasDetail = false
  let hasSample = false
  let hasSwatch = false
  let hasCode = false
  let wide = false

  for (const option of options) {
    const isRecommended = recommended !== undefined && option.label === recommended
    const detailText = visibleText(option.detail)
    const sampleText = layout === "gallery" ? visibleText(option.sample) : ""
    const prosText = layout === "comparison" ? visibleText(option.pros) : ""
    const consText = layout === "comparison" ? visibleText(option.cons) : ""
    const labelText = visibleText(option.label)

    if (detailText) hasDetail = true
    if (layout === "gallery" && option.sample) hasSample = true
    if (layout === "gallery" && isValidSwatch(option.preview)) hasSwatch = true

    const optionHasCode = hasCodeContent(option.label)
      || hasCodeContent(option.detail)
      || (layout === "gallery" && hasCodeContent(option.sample))
      || (layout === "comparison" && (hasCodeContent(option.pros) || hasCodeContent(option.cons)))
    if (optionHasCode) {
      hasCode = true
      wide = true
    }

    const longestWord = Math.max(
      maxWordLength(labelText),
      maxWordLength(detailText),
      maxWordLength(sampleText),
      maxWordLength(prosText),
      maxWordLength(consText),
    )
    if (longestWord >= 18) wide = true

    if (layout === "comparison") {
      if (
        labelText.length > 52
        || detailText.length > 72
        || prosText.length > 70
        || consText.length > 70
        || lineCount(prosText) > 3
        || lineCount(consText) > 3
      ) {
        wide = true
      }
    } else if (layout === "gallery") {
      const recBonus = isRecommended ? 11 : 0
      if (
        labelText.length + recBonus > 44
        || detailText.length > 64
        || sampleText.length > 90
        || lineCount(sampleText) > 5
      ) {
        wide = true
      }
    } else {
      const recBonus = isRecommended ? 11 : 0
      const total = labelText.length + detailText.length + recBonus
      if (
        labelText.length > 48
        || detailText.length > 64
        || total > 96
        || lineCount(labelText) > 2
        || lineCount(detailText) > 3
      ) {
        wide = true
      }
    }
  }

  return {
    density: wide ? "wide" : "compact",
    hasDetail,
    hasSample,
    hasSwatch,
    hasCode,
  }
}

function optionKey(label: string, index: number, counts: Map<string, number>): string {
  return (counts.get(label) ?? 0) > 1 ? `${label}::${index}` : label
}

function OptionFace({ label, detail, swatch, sample, isSelected, isRecommended, immediate }: {
  label: string
  detail?: string
  swatch?: string
  sample?: string
  isSelected: boolean
  isRecommended: boolean
  immediate?: boolean
}) {
  // Only a collision with another answer can leave the marker in the label.
  const name = isRecommended ? label.replace(RECOMMENDATION_SUFFIX, "") || label : label
  return <>{swatch && (
    <span
      className="gqopt-swatch"
      data-swatch={swatch}
      aria-hidden="true"
      style={{ backgroundColor: swatch }}
    />
  )}<span className="gk-btn-label">{isRecommended && <span className="gask-recommended">Recommended</span>}{name}</span><span
    className="gqopt-check"
    data-checked={isSelected || undefined}
    aria-hidden="true"
  >{isSelected ? <Icon name="check" size={14} /> : immediate ? <Icon name="send" size={14} /> : null}</span>{detail && (
    <span className="gqopt-detail">
      <QuestionContent text={detail} />
    </span>
  )}{sample && (
    <span className="gqopt-sample">
      <QuestionContent text={sample} />
    </span>
  )}</>
}

export function QuestionOptions({ options, multi, immediate, labelledBy, selected, recommended, disabled, onPick }: QuestionOptionsProps) {
  if (options.length === 0) return null
  const layout = questionLayout(options)
  const hints = optionHints(options, layout, recommended)
  const counts = new Map<string, number>()
  for (const option of options) counts.set(option.label, (counts.get(option.label) ?? 0) + 1)

  const handlePick = (label: string) => {
    if (!disabled) onPick(label)
  }

  const rootAttrs = {
    className: "gqopt",
    role: "group" as const,
    "aria-label": labelledBy ? undefined : "Answer choices",
    "aria-labelledby": labelledBy,
    "data-question-options": "",
    "data-layout": layout,
    "data-multi": multi || undefined,
    "data-immediate": immediate || undefined,
    "data-density": hints.density,
    "data-count": options.length,
    "data-has-detail": hints.hasDetail || undefined,
    "data-has-sample": hints.hasSample || undefined,
    "data-has-swatch": hints.hasSwatch || undefined,
    "data-has-code": hints.hasCode || undefined,
  }

  if (layout === "comparison") {
    return (
      <div {...rootAttrs}>
        <div className="gqopt-compare">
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
                  aria-pressed={immediate ? undefined : isSelected}
                  data-kind={isSelected || isRecommended ? "you" : "quiet"}
                  data-option-btn={option.label}
                  data-selected={isSelected || undefined}
                  data-recommended={isRecommended || undefined}
                  disabled={disabled}
                  onClick={() => handlePick(option.label)}
                >
                  <OptionFace
                    label={option.label}
                    immediate={immediate}
                    detail={option.detail}
                    isSelected={isSelected}
                    isRecommended={isRecommended}
                  />
                </button>
                <div className="gqopt-compare-cells">
                  {(["pros", "cons"] as const).map(field => (
                    <div key={field} className="gqopt-compare-cell">
                      <span className="gqopt-compare-label" data-kind={field}>{field === "pros" ? "Pros" : "Cons"}</span>
                      <div className="gqopt-compare-items"><QuestionContent text={option[field]!} /></div>
                    </div>
                  ))}
                </div>
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  const imageGallery = layout === "gallery" && options.every(o => validOptionImage(o.image))
  if (imageGallery) {
    return (
      <div {...rootAttrs} data-visual="image">
        <div className="gqopt-gallery gqopt-media-gallery">
          {options.map((option, index) => {
            const isSelected = selected.includes(option.label)
            const isRecommended = recommended !== undefined && option.label === recommended
            const src = `/media/${encodeURIComponent(option.image!)}`
            return (
              <div
                key={optionKey(option.label, index, counts)}
                className="gqopt-card"
                data-option={option.label}
                data-selected={isSelected || undefined}
                data-recommended={isRecommended || undefined}
              >
                <button
                  type="button"
                  className="gqopt-preview"
                  aria-label={`Inspect ${option.label}`}
                  onClick={() => openPicture({ src, name: option.label, caption: option.detail })}
                >
                  <img className="gqopt-img" src={src} alt={option.label} loading="lazy" />
                  <span className="gqopt-zoom-tag" aria-hidden="true">
                    <Icon name="picture" size={13} />
                    <span>Inspect</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="gqopt-btn"
                  aria-pressed={immediate ? undefined : isSelected}
                  data-kind={isSelected || isRecommended ? "you" : "quiet"}
                  data-option-btn={option.label}
                  data-selected={isSelected || undefined}
                  data-recommended={isRecommended || undefined}
                  disabled={disabled}
                  onClick={() => handlePick(option.label)}
                >
                  <OptionFace
                    label={option.label}
                    immediate={immediate}
                    detail={option.detail}
                    isSelected={isSelected}
                    isRecommended={isRecommended}
                  />
                </button>
              </div>
            )
          })}
        </div>
      </div>
    )
  }

  const listClass = layout === "gallery" ? "gqopt-gallery" : "gqopt-list"
  return (
    <div {...rootAttrs}>
      <div className={listClass}>
        {options.map((option, index) => {
          const isSelected = selected.includes(option.label)
          const isRecommended = recommended !== undefined && option.label === recommended
          return (
            <button
              key={optionKey(option.label, index, counts)}
              type="button"
              className="gqopt-btn"
              aria-pressed={immediate ? undefined : isSelected}
              data-kind={isSelected || isRecommended ? "you" : "quiet"}
              data-option-btn={option.label}
              data-selected={isSelected || undefined}
              data-recommended={isRecommended || undefined}
              disabled={disabled}
              onClick={() => handlePick(option.label)}
            >
              <OptionFace
                label={option.label}
                immediate={immediate}
                detail={option.detail}
                swatch={layout === "gallery" && isValidSwatch(option.preview) ? option.preview : undefined}
                sample={layout === "gallery" ? option.sample : undefined}
                isSelected={isSelected}
                isRecommended={isRecommended}
              />
            </button>
          )
        })}
      </div>
    </div>
  )
}
