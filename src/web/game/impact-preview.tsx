/**
 * Inert contextual Impact miniature for Settings -> Effects.
 * Renders only the selected production-style scene (0–8) with no live hooks, orders or state.
 */
import type { RefObject } from "react"
import { IMPACT_FACTS } from "../effects/catalogue.ts"
import { BeingArt, SvgArt } from "./art.tsx"
import { questSigil } from "./sigil/quest.ts"
import { injectStyleOnce } from "../style-once.ts"
import impactPreviewCss from "./impact-preview.css" with { type: "text" }

injectStyleOnce("impact-preview", impactPreviewCss)

export type ImpactPreviewPhase = "before" | "playing" | "result"

const QUEST_ID = "fx-preview"

const PHASE_LABEL: Record<ImpactPreviewPhase, string> = {
  before: "Before",
  playing: "Playing",
  result: "After",
}

const sigilRunning = questSigil("anvil", "forge", "shield", "building", { theme: "dark", size: 32 })
const sigilLive = questSigil("beacon", "wake", "crest", "live", { theme: "dark", size: 32 })

function InertButton({
  className,
  children,
  main,
  move,
  kind,
}: {
  className: string
  children: string
  main?: boolean
  move?: string
  kind?: string
}) {
  return (
    <button
      type="button"
      className={`${className} fx-ip-inert`}
      tabIndex={-1}
      aria-disabled="true"
      data-main-button={main ? "true" : undefined}
      data-move={move}
      data-kind={kind}
    >
      {children}
    </button>
  )
}

function PreviewScene({ index, phase }: { index: number; phase: ImpactPreviewPhase }) {
  const after = phase !== "before"

  switch (index) {
    case 0:
      return (
        <>
          <div className="fx-ip-tabs">
            <span className="gb-ftab" data-group="run">Running <span className="gb-ftab-n">1</span></span>
          </div>
          <div className="gb-row" data-quest={QUEST_ID} data-state="working">
            <div className="fx-ip-row-head">
              <span className="gb-being-badge">
                <BeingArt being={3} level={4} state="working" theme="dark" size={30} />
              </span>
              <div>
                <div className="gb-row-party-who">Sable · Building</div>
                <b>Streamline checkout</b>
              </div>
              <span className="gk-tag">Working</span>
            </div>
            <div className="gb-row-bar">
              <div className="gk-meter-track">
                <span className="gk-meter-segs">
                  <i className="gk-meter-seg" data-s="done" />
                  <i className="gk-meter-seg" data-s={after ? "done" : "active"} />
                  <i className="gk-meter-seg" />
                </span>
              </div>
              <span className="gb-row-percent">{after ? "67%" : "33%"}</span>
            </div>
          </div>
        </>
      )

    case 1:
      return (
        <>
          <div className="fx-ip-tabs">
            <span className="gb-ftab" data-group="you">
              Needs you <span className="gb-ftab-n" data-tone="you">1</span>
            </span>
          </div>
          <div className="gb-row" data-quest={QUEST_ID} data-state="push?">
            <div className="fx-ip-row-head">
              <span className="face"><SvgArt svg={sigilRunning} size={32} /></span>
              <b>Publish invoice export</b>
              <span className="gk-tag" data-tone="you">Needs you</span>
            </div>
            <div className="fx-ip-golive" data-golive-card="true">
              <small>{after ? "Release pinged" : "Angel passed"}</small>
              <InertButton className="fx-ip-btn-gold" main move="push" kind="you">Go live</InertButton>
            </div>
          </div>
        </>
      )

    case 2:
      return (
        <>
          <div className="fx-ip-tabs">
            <span className="gb-ftab" data-group="done">
              Live today <span className="gb-ftab-n" data-tone="done">{after ? "4" : "3"}</span>
            </span>
          </div>
          <div className="fx-ip-deck-grid">
            <div className="fx-ip-lane">
              <span className="fx-ip-lane-label">Running</span>
              <div className="fx-ip-source" data-preview-source="true" data-departed={after || undefined}>
                <span className="face gb-art-svg"><SvgArt svg={sigilRunning} size={32} /></span>
                <b>Faster nav</b>
              </div>
            </div>
            <div className="fx-ip-lane">
              <span className="fx-ip-lane-label">Live today</span>
              <div className="gb-win-item" data-quest={QUEST_ID}>
                <span className="face"><SvgArt svg={sigilLive} size={32} /></span>
                <span className="gb-win-body">
                  <b>Faster nav</b>
                  <small>{after ? "Live" : "Landing"}</small>
                </span>
              </div>
            </div>
          </div>
        </>
      )

    case 3:
      return (
        <div className="gq-scroll">
          <div className="gq-hud">
            <span className="face"><SvgArt svg={sigilRunning} size={36} /></span>
            <div className="fx-ip-hud-text">
              <b>Publish invoice export</b>
              <span className="gq-head-status">{after ? "Angel reviewing" : "Ready for Angel"}</span>
            </div>
          </div>
          <div className="gq-journey">
            <ol className="gq-stages" data-way="" aria-label="Quest stages">
              <li data-state="done">Build</li>
              <li aria-current="step" data-state="now">Angel</li>
              <li>Live</li>
            </ol>
            <strong role="progressbar" aria-valuenow={66} aria-valuemin={0} aria-valuemax={100}>66%</strong>
          </div>
          <div className="gq-summary">
            {after ? "Angel scanned summary and checks" : "Summary waiting for Angel review"}
          </div>
        </div>
      )

    case 4:
      return (
        <div className="gq-scroll">
          <div className="gq-hud">
            <span className="face"><SvgArt svg={sigilRunning} size={36} /></span>
            <div className="fx-ip-hud-text">
              <b>Streamline checkout</b>
              <span className="gq-head-status" data-tone="bad">{after ? "Sent back to Build" : "Angel checking"}</span>
            </div>
          </div>
          <div className="gq-journey">
            <ol className="gq-stages" data-way="" aria-label="Quest stages">
              <li data-state={after ? "now" : "done"} aria-current={after ? "step" : undefined}>Build</li>
              <li data-state={after ? "stuck" : "now"} aria-current={after ? undefined : "step"}>Angel</li>
              <li>Live</li>
            </ol>
            <strong role="progressbar" aria-valuenow={50} aria-valuemin={0} aria-valuemax={100}>50%</strong>
          </div>
          <div className="gq-summary">
            <div className="gq-summary-item" data-field="blocker" data-tone="bad">
              <span className="gq-summary-val">2 fixes needed on totals check</span>
            </div>
          </div>
        </div>
      )

    case 5:
      return (
        <div className="gq-scroll">
          <div className="gq-hud">
            <span className="face"><SvgArt svg={sigilLive} size={36} /></span>
            <div className="fx-ip-hud-text">
              <b>Faster mobile navigation</b>
              <span className="gq-head-status" data-tone="done">{after ? "Live" : "Going live"}</span>
            </div>
          </div>
          <div className="gq-journey">
            <ol className="gq-stages" data-way="" aria-label="Quest stages">
              <li data-state="done">Build</li>
              <li data-state="done">Angel</li>
              <li data-state={after ? "done" : "now"} aria-current={after ? undefined : "step"}>Live</li>
            </ol>
            <strong role="progressbar" aria-valuenow={after ? 100 : 85} aria-valuemin={0} aria-valuemax={100}>
              {after ? "100%" : "85%"}
            </strong>
          </div>
          <div className="jf-victory-hero">
            <div className="fx-ip-victory-left">
              <span className="jf-v-beacon">
                <span className="face jf-qsigil"><SvgArt svg={sigilLive} size={32} /></span>
              </span>
              <div className="fx-ip-victory-copy">
                <span className="jf-v-title">{after ? "Live" : "Ready"}</span>
                <span className="jf-v-new">{after ? "Deployed" : "Final step"}</span>
                <span className="jf-v-beaten-cap">Angel passed</span>
              </div>
            </div>
            <span className="jf-try-link" aria-disabled="true">Try it</span>
          </div>
        </div>
      )

    case 6:
      return (
        <div className="gchat-qrow" data-quest={QUEST_ID} data-tier="run">
          <div className="gchat-qrow-hit" data-static="true">
            <span className="gk-sigil face"><SvgArt svg={sigilRunning} size={28} /></span>
            <span className="gchat-qrow-main">
              <span className="gchat-qrow-num">#7</span>
              <span className="gchat-qrow-title">Streamline checkout</span>
            </span>
            <span className="gchat-qrow-end">{after ? "3/5" : "2/5"}</span>
          </div>
          <div className="gchat-thin-bar">
            <div className="gchat-thin-fill" style={{ width: after ? "60%" : "40%" }} />
          </div>
        </div>
      )

    case 7:
      return (
        <>
          <div className="fx-ip-chat-head">
            <span className="fx-ip-lane-label">God chat</span>
            <span className="mn-inbox" data-nav="inbox">
              Inbox <span className="mn-badge">1</span>
            </span>
          </div>
          <div className="gchat-qcard" data-quest={QUEST_ID} data-golive-card="true">
            <div className="gchat-qcard-inner">
              <div className="gchat-qcard-hit">
                <span className="gk-sigil face"><SvgArt svg={sigilRunning} size={28} /></span>
                <span className="gchat-qrow-main">
                  <span className="gchat-qrow-num">#7</span>
                  <span className="gchat-qrow-title">Publish invoice export</span>
                </span>
              </div>
              <div className="gl-rows">{after ? "Decision highlighted" : "Ready for release"}</div>
              <div className="gl-moves">
                <InertButton className="fx-ip-btn-gold" main move="push" kind="you">Go live</InertButton>
                <InertButton className="fx-ip-btn-quiet">Change</InertButton>
              </div>
            </div>
          </div>
        </>
      )

    case 8:
    default:
      return (
        <div className="gchat-qrow" data-quest={QUEST_ID} data-tier="live">
          <div className="gchat-qrow-hit" data-static="true">
            <span className="gk-sigil face" data-preview-source="true"><SvgArt svg={sigilLive} size={28} /></span>
            <span className="gchat-qrow-main">
              <span className="gchat-qrow-num">#7</span>
              <span className="gchat-qrow-title">Faster mobile navigation</span>
            </span>
            <span className="gchat-qrow-end">
              <span className="gchat-live-mark">{after ? "Live" : "Finishing"}</span>
            </span>
          </div>
          <div className="gchat-thin-bar" data-preview-source="true">
            <div className="gchat-thin-fill" style={{ width: after ? "100%" : "82%" }} />
          </div>
        </div>
      )
  }
}

export function ImpactPreview({
  index,
  phase,
  rootRef,
}: {
  index: number
  phase: ImpactPreviewPhase
  rootRef: RefObject<HTMLDivElement | null>
}) {
  const fact = IMPACT_FACTS[index] ?? IMPACT_FACTS[0]!
  const surfaceClass =
    fact.surface === "board"
      ? fact.index === 2
        ? "gb-root gb-deck"
        : "gb-root"
      : fact.surface === "quest"
        ? fact.index === 5
          ? "gq-page gq-page-live"
          : "gq-page"
        : "gchat"

  return (
    <div className="fx-ip-wrap" aria-hidden="true">
      <div className="fx-ip-meta">
        <span>{fact.index} · {fact.label} · {fact.where}</span>
        <span className="fx-ip-phase" data-phase={phase}>{PHASE_LABEL[phase]}</span>
      </div>
      <div
        ref={rootRef}
        className={`fx-ip-root ${surfaceClass}`}
        data-preview-index={fact.index}
        data-preview-phase={phase}
        data-surface={fact.surface}
        data-quest={fact.surface === "quest" ? QUEST_ID : undefined}
        data-state={
          fact.index === 3
            ? "judging"
            : fact.index === 4
              ? "working"
              : fact.index === 5
                ? "delivered"
                : undefined
        }
      >
        <PreviewScene index={fact.index} phase={phase} />
      </div>
    </div>
  )
}
