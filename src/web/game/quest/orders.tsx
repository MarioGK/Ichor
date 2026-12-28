/** Quiet quest controls row, inline composer, dictation, and owner addition status lines. */
import { useEffect, useRef, useState } from "react"
import { sortsThroughGod } from "../../../additions.ts"
import { canRejectPlan } from "../../../reject-quest.ts"
import { RejectQuest } from "../reject-quest.tsx"
import { can } from "../../../rights.ts"
import { hide } from "../../../secret.ts"
import type { Status } from "../../../status.ts"
import type { Quest } from "../../../types.ts"
import { makeActionId } from "../../action-id.ts"
import { sends } from "../../device.ts"
import { Dictation, notifySent, useQuestVoice } from "../../dictation.tsx"
import { feel } from "../../effects/feel.ts"
import { change } from "../../live.ts"
import { hasHelpAnswer } from "../help-answer.tsx"
import { LimitModels } from "../../model-places.tsx"
import type { QuestAddition } from "../../quest.tsx"
import { busy, over } from "../../ui.tsx"
import { Button, pushToast } from "../kit.tsx"
import type { Move } from "../types.ts"
import { QuestAdditionsList } from "./shared.tsx"

export function QuestOrders({
  q,
  status,
  youMoves,
  tell,
  canAct,
  composerMode,
  onComposerMode,
  additions,
  onSentAddition,
  draft,
  onDraft,
  shown,
}: {
  q: Quest
  status: Status
  youMoves?: readonly Move[]
  tell: (what: string, text?: string) => boolean
  canAct: boolean
  composerMode: "change" | "add" | null
  onComposerMode: (m: "change" | "add" | null) => void
  additions: readonly QuestAddition[]
  onSentAddition: (text: string) => void
  draft: string
  onDraft: (t: string) => void
  /** The page holds this row twice, for wide and narrow. Only the one that is seen has the form and its microphone. */
  shown: boolean
}) {
  const draftRef = useRef(draft)
  draftRef.current = draft
  const setDraft = (t: string) => { draftRef.current = t; onDraft(t) }
  const inputRef = useRef<HTMLTextAreaElement>(null)
  const [sending, setSending] = useState(false)
  const pendingRef = useRef<{ text: string; clientId: string } | undefined>(undefined)

  useEffect(() => {
    if (composerMode) {
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [composerMode])

  const answering = hasHelpAnswer(q)
  const changeable = q.state === "asking" || q.state === "push?" || (q.state === "stuck" && !answering)
  const addable = busy(q) || q.state === "posted" || q.state === "paused"
  const voice = useQuestVoice(q, composerMode, onComposerMode, shown && canAct && changeable, shown && canAct && addable)

  if (!canAct && !additions.length) return null

  const youIds = new Set((youMoves ?? []).map(m => m.id))
  const mainAction = status.act?.what
  const showResume = canAct && can(q, "resume") && q.state === "paused" && mainAction !== "resume"
  const showAgain = canAct && !answering && can(q, "again") && ((q.state === "stuck" && mainAction !== "again" && !youIds.has("again")) || (q.state === "stopped" && !q.undo))
  const showChanges = canAct && changeable && !youIds.has("change")
  const showAdds = canAct && addable
  const showPause = canAct && can(q, "pause") && ["posted", "planning", "working", "judging"].includes(q.state) && !youIds.has("pause")
  const showStop = canAct && can(q, "stop") && q.state !== "stopped" && q.state !== "delivered" && !youIds.has("stop")
  const showModels = canAct && can(q, "model") && !!(q.wants && !over(q))

  const showQuickAct = canAct && !!status.act && (status.act.what === "first" || (q.state === "paused" && !status.needs))

  const showReject = showStop && canRejectPlan(q)
  const hasRow = showQuickAct || showResume || showAgain || showChanges || showAdds || showPause || showStop
  if (!hasRow && !composerMode && !showModels && !additions.length) return shown && canAct ? voice.offers : null

  const send = () => {
    const text = draftRef.current.trim()
    if (!text || !composerMode || sending) return
    const what = composerMode === "change" && q.state === "asking" ? "change" : "say"
    const clientId = what === "say"
      ? (pendingRef.current?.text === text ? pendingRef.current.clientId : makeActionId())
      : undefined
    if (clientId) pendingRef.current = { text, clientId }
    setSending(true)
    void change("quest", { id: q.id, what, text, ...(clientId ? { clientId } : {}) })
      .then(a => {
        if (!a.ok) {
          if (!a.offline) pendingRef.current = undefined
          pushToast(a.offline ? "Connection lost. Your note is kept — tap Send to retry." : (a.why || "Could not send. Your note is kept."), { tone: "bad" })
          return
        }
        pendingRef.current = undefined
        const sorted = what === "say" && sortsThroughGod(q) && q.help?.state !== "asked" && !q.help?.question
        if (sorted) onSentAddition(hide(text).trim())
        notifySent(voice.field, text)
        feel("send")
        pushToast(
          composerMode === "change"
            ? (q.small ? "Change sent." : "Change sent to the Leader.")
            : sorted
              ? "Addition arrived, sorting now."
              : "Note added to the quest.",
          { tone: "run" },
        )
        setDraft("")
        onComposerMode(null)
      })
      .finally(() => setSending(false))
  }

  return (
    <div className="gq-orders-wrap">
      {hasRow && (
        <div className="gq-orders" role="group" aria-label="Quest controls">
          {showQuickAct && status.act && (
            <Button
              kind="main"
              size="sm"
              tip={status.next}
              onClick={() => {
                if (tell(status.act!.what, status.act!.text)) {
                  pushToast(`${status.act!.label} sent.`, { tone: "run" })
                }
              }}
            >
              {status.act.label}
            </Button>
          )}
          {showResume && (
            <Button kind="main" size="sm" tip="Continue from where this quest paused." onClick={() => tell("resume")}>
              Go on
            </Button>
          )}
          {showAgain && (
            <Button kind={q.state === "stopped" ? "main" : "quiet"} size="sm" tip={q.joined !== undefined ? `Take it out of quest ${q.joined} and start it alone.` : q.state === "stopped" ? "Start this stopped quest again." : "Restart from where it stopped with fresh tries."} onClick={() => tell("again")}>
              {q.joined !== undefined ? "Take apart" : "Try again"}
            </Button>
          )}
          {showChanges && (
            <Button
              kind="quiet"
              size="sm"
              aria-expanded={composerMode === "change"}
              tip={q.small ? "Tell the builder what to adjust." : "Tell the Leader what to adjust."}
              onClick={() => onComposerMode(composerMode === "change" ? null : "change")}
            >
              Change something
            </Button>
          )}
          {showAdds && (
            <Button
              kind="quiet"
              size="sm"
              aria-expanded={composerMode === "add"}
              tip={q.small ? "Add a note for the builder." : "Add a note for the Leader and builders."}
              onClick={() => onComposerMode(composerMode === "add" ? null : "add")}
            >
              Add something
            </Button>
          )}
          {showPause && (
            <Button
              kind="quiet"
              size="sm"
              tip="Pause work cleanly; you can resume any time."
              onClick={() => {
                if (tell("pause")) pushToast("Quest paused.", { tone: "wait" })
              }}
            >
              Pause
            </Button>
          )}
          {showReject && <RejectQuest q={q} disabled={!!composerMode} />}
          {showStop && !showReject && (
            <Button
              kind="quiet"
              size="sm"
              className="gq-stop-quiet"
              data-stop-btn="true"
              asksFirst
              confirmLabel="Stop it?"
              tip="Stop this quest. Tap twice to confirm."
              onClick={() => {
                if (tell("stop")) pushToast("Quest stopped.", { tone: "bad" })
              }}
            >
              Stop
            </Button>
          )}
        </div>
      )}

      <LimitModels q={q} hasMain={!!status.act} />

      {composerMode && shown && (
        <form className="gq-composer" onSubmit={e => { e.preventDefault(); send() }}>
          <textarea
            ref={inputRef}
            className="gq-textarea"
            name="text"
            rows={3}
            maxLength={8000}
            value={draft}
            onChange={e => setDraft(e.target.value)}
            aria-label={composerMode === "change" ? "What to change" : "What to add"}
            placeholder={composerMode === "change" ? "What should be different?" : q.small ? "What else should the builder know or do?" : "What else should the Leader know or do?"}
            onKeyDown={e => {
              if (sends(e)) {
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              } else if (e.key === "Escape") {
                e.preventDefault()
                e.stopPropagation()
                onComposerMode(null)
              }
            }}
          />
          <Dictation field={voice.field} target={voice.target} value={draft} onChange={setDraft} textarea={inputRef} hideOffer />
          <div className="gq-composer-foot">
            <Button type="submit" kind="main" size="sm" disabled={!draft.trim() || sending} loading={sending}>
              Send
            </Button>
            <Button kind="quiet" size="sm" disabled={sending} onClick={() => onComposerMode(null)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {shown && canAct && voice.offers}

      {shown && <QuestAdditionsList additions={additions} />}
    </div>
  )
}
