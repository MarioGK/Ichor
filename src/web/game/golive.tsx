/**
 * Forged pre-"Go live" gold card shared by the quest page, God's conversation,
 * quest board, and the upcoming inbox (Quest 17).
 *
 * Built strictly from parts of src/web/game/kit.tsx with zero global state:
 * every input and callback arrives through props.
 */
import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useState,
  type ComponentPropsWithoutRef,
  type ReactNode,
} from "react"
import { can } from "../../rights.ts"
import { noticeOf, PUSH_NOTE } from "../../notice.ts"
import type { Quest, TouchArea } from "../../types.ts"
import { Button, Glyph, Plate, Tabs } from "./kit.tsx"
import type { Move } from "./types.ts"
import goliveCss from "./golive.css" with { type: "text" }
import { injectStyleOnce } from "../style-once.ts"

injectStyleOnce("golive", goliveCss)

const AREA_ORDER: readonly TouchArea[] = ["payments", "taxes", "signin", "data"]

const AREA_NAME: Record<TouchArea, string> = {
  payments: "Payments",
  taxes: "Taxes",
  signin: "Signing in",
  data: "Stored data",
}

const AREA_STATE_LABEL = {
  yes: "Touched",
  unsure: "Not sure",
  no: "Nothing found",
} as const

const DEFAULT_MEDIA_URL = (id: string) => `/media/${encodeURIComponent(id)}`

export type GoLiveCardQuest = Pick<
  Quest,
  "may" | "id" | "n" | "title" | "commit" | "customers" | "built" | "notice" | "shots"
>

export type GoLiveCardProps = {
  /** Quest waiting for owner Go live approval. */
  quest: GoLiveCardQuest
  /** Target branch for projects that deliver on push without live verification. */
  pushTarget?: string
  /** Owner actions in display order (main Go live button, Change something, Stop with asksFirst, etc.). */
  moves: readonly Move[]
  /** Called when the owner activates any move button. */
  onMove: (move: Move) => void
  /** Optional header rendered at the top of the gold plate (used by conversation and inbox). */
  header?: ReactNode
  /** Optional inline panel directly under the action buttons (e.g. Change something form). */
  composer?: ReactNode
  /** Optional extra drawer rendered at the bottom of the gold plate. */
  footer?: ReactNode
  /** Move id whose disclosure/composer is currently open (sets aria-expanded on that button). */
  expandedMoveId?: string
  /** Move id currently submitting (shows spinner and disables sibling moves). */
  busyId?: string
  /** Disables all move buttons. */
  disabled?: boolean
  /** Media URL builder for before/after pictures (defaults to `/media/:id`). */
  mediaUrl?: (id: string) => string
  /** Accessible label & kicker when `header` is omitted. */
  title?: string
  /** Outer HTML tag for the forged gold Plate. */
  as?: "section" | "article" | "div"
  className?: string
} & Omit<ComponentPropsWithoutRef<"div">, "children" | "title">

/**
 * Pure gold pre-"Go live" card showing:
 * (a) the three plain answers from src/notice.ts,
 * (b) the main button and secondary moves (Stop asks first, Change something stays reachable),
 * (c) a single tappable Before/After picture when a pair exists (never an empty frame),
 * and folded Details with changed files and reasons below.
 */
export const GoLiveCard = memo(function GoLiveCard({
  quest,
  moves,
  onMove,
  header,
  composer,
  footer,
  expandedMoveId,
  busyId,
  disabled,
  mediaUrl = DEFAULT_MEDIA_URL,
  pushTarget,
  title = pushTarget ? "Before updating the repository" : "Before Go live",
  as = "section",
  className,
  ...rest
}: GoLiveCardProps) {
  const view = useMemo(
    () => noticeOf(quest),
    [quest.commit, quest.customers, quest.built, quest.notice, quest.shots],
  )

  const pair = view.pair
  const pairKey = pair ? `${quest.id}:${pair.before.id}:${pair.after.id}` : quest.id
  const [side, setSide] = useState<"before" | "after">("before")
  const [failed, setFailed] = useState<{ before?: boolean; after?: boolean }>({})

  useEffect(() => {
    setSide("before")
    setFailed({})
  }, [pairKey])

  const toggleSide = useCallback(() => {
    setSide(cur => (cur === "before" ? "after" : "before"))
  }, [])

  const touchesState = !view.ready
    ? "reading"
    : view.touched.length > 0
      ? "touched"
      : view.unsure.length > 0
        ? "unsure"
        : "none"

  const activeShot = pair ? pair[side] : undefined
  const activeLabel = side === "before" ? "Before" : "After"
  const otherLabel = side === "before" ? "After" : "Before"
  const notice = quest.notice
  const hasDetails = Boolean(notice && (view.ready || notice.incomplete))

  return (
    <Plate
      {...rest}
      as={as}
      tone="you"
      cut="md"
      pad="sm"
      className={`gl-card${className ? ` ${className}` : ""}`}
      data-golive-card="true"
      data-ready={view.ready ? "true" : "false"}
      aria-label={header ? undefined : title}
    >
      {header ? (
        <div className="gl-header">{header}</div>
      ) : (
        <div className="gl-kicker">
          <Glyph name="you" size={13} />
          <span>{title}</span>
        </div>
      )}

      {/* (a) Three plain-English answers from src/notice.ts */}
      <dl className="gl-rows">
        <div className="gl-row" data-row="customers">
          <dt className="gl-q">What customers will notice</dt>
          <dd className="gl-a">{view.customers}</dd>
        </div>

        <div className="gl-row" data-row="touches" data-state={touchesState}>
          <dt className="gl-q">Payments, taxes, signing in, stored data</dt>
          <dd className="gl-a">
            {touchesState === "reading" && <Glyph name="clock" size={13} className="gl-row-icon" />}
            {touchesState === "touched" && <Glyph name="bolt" size={13} className="gl-row-icon" />}
            {touchesState === "unsure" && <Glyph name="info" size={13} className="gl-row-icon" />}
            <span>{view.touches}</span>
          </dd>
        </div>

        <div className="gl-row" data-row="takeback" data-state={view.takeBackState}>
          <dt className="gl-q">Can it be taken back?</dt>
          <dd className="gl-a">{view.takeBack}</dd>
        </div>
      </dl>

      {/* (b) Main Go live button and other moves as today */}
      {pushTarget && <p className="gl-push-note">{PUSH_NOTE}</p>}
      {moves.length > 0 && (
        <div className="gl-moves" role="group" aria-label={pushTarget ? "Repository actions" : "Go live actions"}>
          {moves.filter(m => (m.id !== "stop" && m.id !== "push" && m.id !== "change") || can(quest, m.id)).map(m => (
            <Button
              key={m.id}
              kind={m.asksFirst ? "danger" : m.main ? "you" : "quiet"}
              size="md"
              asksFirst={m.asksFirst}
              confirmLabel={m.id === "stop" ? "Stop it?" : undefined}
              tip={m.tip}
              loading={busyId === m.id}
              disabled={disabled || (busyId !== undefined && busyId !== m.id)}
              data-main-button={m.main ? "" : undefined}
              data-move={m.id}
              aria-expanded={expandedMoveId !== undefined && m.id === expandedMoveId ? true : undefined}
              onClick={() => onMove(m)}
            >
              {m.say}
            </Button>
          ))}
        </div>
      )}

      {composer}

      {/* (c) Single tappable Before/After picture (only when both exist; never an empty frame) */}
      {pair && activeShot && (
        <div className="gl-pair" data-side={side}>
          <div className="gl-pair-bar">
            <Tabs
              items={[
                { id: "before", label: "Before", tone: "calm" },
                { id: "after", label: "After", tone: "calm" },
              ]}
              value={side}
              onChange={id => setSide(id === "after" ? "after" : "before")}
              label="Before and after picture"
              className="gl-pair-tabs"
            />
            <span className="gl-pair-hint" aria-hidden="true">
              Tap picture for {otherLabel}
            </span>
          </div>

          <Button
            kind="quiet"
            full
            feelKind="switch"
            className="gl-pair-btn"
            data-pair-toggle="true"
            aria-label={`Showing ${activeLabel}${activeShot.what ? `: ${activeShot.what}` : ""}. Tap to show ${otherLabel}.`}
            onClick={toggleSide}
          >
            <span className="gl-pair-stage">
              {failed[side] ? (
                <span className="gl-pair-missing" role="status">
                  Picture could not be loaded.
                </span>
              ) : (
                <img
                  key={`${side}:${activeShot.id}`}
                  src={mediaUrl(activeShot.id)}
                  alt={`${activeLabel}${activeShot.what ? `: ${activeShot.what}` : ""}`}
                  className="gl-pair-img"
                  draggable={false}
                  onError={() => setFailed(prev => (prev[side] ? prev : { ...prev, [side]: true }))}
                />
              )}
            </span>
          </Button>

          <p className="gl-pair-state" role="status" aria-live="polite" aria-atomic="true">
            <strong className="gl-pair-which">{activeLabel}</strong>
            {activeShot.what && activeShot.what.trim().toLowerCase() !== activeLabel.toLowerCase() ? ` — ${activeShot.what}` : ""}
            <span className="gk-sr"> Tap to show {otherLabel}.</span>
          </p>
        </div>
      )}

      {/* Folded Details: changed files and reasons live strictly below */}
      {(hasDetails || pushTarget) && (
        <details className="gl-details">
          <summary className="gl-details-head">
            <Glyph name="down" size={14} className="gl-details-chev" />
            <span>Details</span>
          </summary>
          <div className="gl-details-body">
            {pushTarget && <p className="gl-details-note">Target branch <code className="gk-mono">{pushTarget}</code></p>}
            {hasDetails && notice?.incomplete && (
              <p className="gl-details-note">{notice.incomplete}</p>
            )}
            {hasDetails && notice && <dl className="gl-details-list">
              {AREA_ORDER.map(area => {
                const check = notice.areas[area]
                return (
                  <div key={area} className="gl-details-item" data-state={check.state}>
                    <dt className="gl-details-term">
                      <span>{AREA_NAME[area]}</span>
                      <span className="gl-details-state">{AREA_STATE_LABEL[check.state]}</span>
                    </dt>
                    <dd className="gl-details-desc">
                      <span>{check.reason}</span>
                      {!!check.files?.length && (
                        <ul className="gl-details-files">
                          {check.files.map(f => (
                            <li key={f}>
                              <code className="gk-mono">{f}</code>
                            </li>
                          ))}
                        </ul>
                      )}
                    </dd>
                  </div>
                )
              })}
              <div className="gl-details-item gl-details-back" data-state={notice.takeBack.state}>
                <dt className="gl-details-term">
                  <span>Can it be taken back?</span>
                  <span className="gl-details-state">{notice.takeBack.state}</span>
                </dt>
                <dd className="gl-details-desc">
                  <span>{notice.takeBack.reason}</span>
                </dd>
              </div>
            </dl>}
          </div>
        </details>
      )}

      {footer}
    </Plate>
  )
})
