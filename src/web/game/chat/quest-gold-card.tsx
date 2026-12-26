/**
 * Tier-3 Needs-you gold card for QuestLineView: GoLiveCard for `push?`,
 * forged gold Plate for asking/wants/stuck/other owner actions.
 */
import type { MouseEvent, PointerEvent, ReactNode, RefObject } from "react"
import type { ActionWhat, Status } from "../../../status.ts"
import { releaseMove } from "../../../notice.ts"
import { can } from "../../../rights.ts"
import type { Project, Quest } from "../../../types.ts"
import { sends } from "../../device.ts"
import { Dictation } from "../../dictation.tsx"
import { feel } from "../../effects/feel.ts"
import { LimitModels } from "../../model-places.tsx"
import type { Target } from "../../outbox.ts"
import { GoLiveCard } from "../golive.tsx"
import { Button, FirstMark, Plate, SigilFrame, type Move, type Tone } from "../kit.tsx"
import { asAngel, firstSentenceOf } from "./helpers.ts"

export type QuestGoldCardProps = {
  q: Quest
  project?: Project
  status?: Status
  href: string
  questSigilProp: { id: string; n?: number; title: string; sigil?: NonNullable<Quest["plan"]>["sigil"]; tone: Tone; state: string }
  titleCite: Record<string, string | undefined>
  planCite: Record<string, string | undefined>
  isFirst: boolean
  isMovedUp: boolean
  canChange: boolean
  canFirst: boolean
  writeMode?: "change" | "add"
  setWriteMode: (next: "change" | "add" | undefined | ((prev: "change" | "add" | undefined) => "change" | "add" | undefined)) => void
  draft: string
  typeDraft: (t: string) => void
  areaRef: RefObject<HTMLTextAreaElement | null>
  voice: { field: string; target: Target | (() => Target); offers: ReactNode }
  sendDraft: () => void
  selectLinkedTitle: (e: PointerEvent<HTMLAnchorElement>) => void
  handleRowOpen?: (e: MouseEvent<HTMLAnchorElement>) => void
  chevronBtn: ReactNode
  foldDrawer: ReactNode
  tell: (what: string, text?: string) => boolean
}

export function QuestGoldCard({
  q,
  project,
  status,
  href,
  questSigilProp,
  titleCite,
  planCite,
  isFirst,
  isMovedUp,
  canChange,
  canFirst,
  writeMode,
  setWriteMode,
  draft,
  typeDraft,
  areaRef,
  voice,
  sendDraft,
  selectLinkedTitle,
  handleRowOpen,
  chevronBtn,
  foldDrawer,
  tell,
}: QuestGoldCardProps) {
  const showChangeBtn = canChange && can(q, "change")
  const showFirstBtn = canFirst && status?.act?.what !== "first"
  const handleAction = (what: ActionWhat, text?: string) => tell(what, text)

  if (q.state === "push?" && !q.wants && (!q.may || project?.projectOwner) && can(q, "push")) {
    const goLiveMoves: Move[] = [
      releaseMove(!!project?.live),
      ...(can(q, "change") ? [{ id: "change", say: "Change something", tip: "Tell the Leader what to adjust." }] : []),
      ...(can(q, "stop") ? [{ id: "stop", say: "Stop", tip: "Stop without putting the finished work live.", asksFirst: true }] : []),
    ]
    return (
      <GoLiveCard
        pushTarget={project?.live ? undefined : project?.branch}
        as="article"
        className="gchat-qcard"
        data-tier="you"
        data-quest={q.id}
        data-state={q.state}
        data-needs="true"
        quest={q}
        moves={goLiveMoves}
        expandedMoveId={writeMode === "change" ? "change" : undefined}
        onMove={m => {
          if (m.id === "change" && can(q, "change")) {
            setWriteMode(w => (w === "change" ? undefined : "change"))
            return
          }
          if (m.id === "push" && can(q, "push")) handleAction("push")
          else if (m.id === "stop" && can(q, "stop")) handleAction("stop")
        }}
        header={(
          <header className="gchat-qcard-top">
            <a className="gchat-qcard-hit" href={href} draggable={false} onPointerDown={selectLinkedTitle} onClick={handleRowOpen}>
              <SigilFrame
                kind="quest"
                quest={questSigilProp}
                tone="you"
                size={34}
              />
              <span className="gchat-qrow-main">
                <span className="gchat-qcard-title">
                  {q.n !== undefined && <span className="gchat-qrow-num">#{q.n}</span>}
                  <span className="gchat-qtitle-text" {...titleCite}>{q.title}</span>
                </span>
              </span>
            </a>
            {chevronBtn}
          </header>
        )}
        composer={writeMode ? (
          <form
            className="gchat-qcard-form"
            onSubmit={e => {
              e.preventDefault()
              const text = draft.trim()
              if (text && tell("say", text)) {
                feel("send")
                typeDraft("")
                setWriteMode(undefined)
              }
            }}
          >
            <textarea
              name="text"
              rows={3}
              autoFocus
              maxLength={8000}
              value={draft}
              onChange={e => typeDraft(e.target.value)}
              aria-label="What to change"
              placeholder="What should be different?"
              onKeyDown={e => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  e.currentTarget.form!.requestSubmit()
                }
                if (e.key === "Escape") {
                  e.stopPropagation()
                  setWriteMode(undefined)
                }
              }}
            />
            <div className="gchat-qcard-actions">
              <Button type="submit" kind="main" disabled={!draft.trim()}>Send</Button>
              <Button kind="quiet" onClick={() => setWriteMode(undefined)}>Cancel</Button>
            </div>
          </form>
        ) : undefined}
        footer={foldDrawer}
      />
    )
  }

  return (
    <Plate
      as="article"
      tone="you"
      cut="md"
      pad="sm"
      className="gchat-qcard"
      data-tier="you"
      data-quest={q.id}
      data-state={q.state}
      data-first={isFirst || undefined}
      data-moved-up={isMovedUp || undefined}
      data-needs="true"
    >
      <div className="gchat-qcard-inner">
        <header className="gchat-qcard-top">
          <a className="gchat-qcard-hit" href={href} draggable={false} onPointerDown={selectLinkedTitle} onClick={handleRowOpen}>
            <SigilFrame
              kind="quest"
              quest={questSigilProp}
              tone="you"
              size={34}
            />
            <span className="gchat-qrow-main">
              <span className="gchat-qcard-title">
                {q.n !== undefined && <span className="gchat-qrow-num">#{q.n}</span>}
                {isFirst && <FirstMark className="gchat-first-mark" />}
                <span className="gchat-qtitle-text" {...titleCite}>{q.title}</span>
              </span>
              <span className="gchat-qcard-you">{asAngel(status?.you || status?.now || "")}</span>
            </span>
          </a>
          {chevronBtn}
        </header>

        {q.state === "asking" && q.plan?.summary && (
          <div className="gchat-qcard-context" {...planCite}>
            <p>{firstSentenceOf(q.plan.summary, 180)}</p>
          </div>
        )}

        <div className="gchat-qcard-actions">
          {status?.act && status.act.what !== "push" && (
            <Button
              kind="you"
              size="md"
              data-main-button=""
              tip={status.you || status.act.label}
              onClick={() => handleAction(status.act!.what, status.act!.text)}
            >
              {status.act.label}
            </Button>
          )}

          {showFirstBtn && (
            <Button kind="quiet" size="md" onClick={() => handleAction("first")}>
              This one first
            </Button>
          )}

          {showChangeBtn && (
            <Button
              kind="quiet"
              size="md"
              aria-expanded={writeMode === "change"}
              onClick={() => setWriteMode(w => (w === "change" ? undefined : "change"))}
            >
              Change something
            </Button>
          )}

          <LimitModels q={q} hasMain={!!status?.act} />
        </div>

        {writeMode && (
          <form className="gchat-qcard-form" onSubmit={e => { e.preventDefault(); sendDraft() }}>
            <textarea
              ref={areaRef}
              name="text"
              rows={3}
              autoFocus
              maxLength={8000}
              value={draft}
              onChange={e => typeDraft(e.target.value)}
              aria-label={writeMode === "change" ? "What to change" : "What to add"}
              placeholder={writeMode === "change" ? "What should be different?" : "What else should the Leader know or do?"}
              onKeyDown={e => {
                if (sends(e)) {
                  e.preventDefault()
                  e.currentTarget.form!.requestSubmit()
                }
                if (e.key === "Escape") {
                  e.stopPropagation()
                  setWriteMode(undefined)
                }
              }}
            />
            <Dictation field={voice.field} target={voice.target} value={draft} onChange={typeDraft} textarea={areaRef} hideOffer />
            <div className="gchat-qcard-actions">
              <Button type="submit" kind="main" disabled={!draft.trim()}>Send</Button>
              <Button kind="quiet" onClick={() => setWriteMode(undefined)}>Cancel</Button>
            </div>
          </form>
        )}
        {voice.offers}

        {foldDrawer}
      </div>
    </Plate>
  )
}
