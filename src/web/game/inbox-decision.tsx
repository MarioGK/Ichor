/** Inline decision cards rendered in the owner's Inbox using GoLiveCard and kit.tsx. */
import { useEffect, useRef, useState, type FormEvent } from "react"
import type { Need } from "../../needs.ts"
import { isRecoveryReviewWait, recoveryTaskNumber, type TaskRecoveryHoldKind } from "../../recovery-hold.ts"
import { hide, looksSecret } from "../../secret.ts"
import { releaseMove } from "../../notice.ts"
import type { Project, Quest, Task } from "../../types.ts"
import { makeActionId } from "../action-id.ts"
import { Icon, questPath } from "../ui.tsx"
import { injectStyleOnce } from "../style-once.ts"
import { RejectQuest } from "./reject-quest.tsx"
import { GoLiveCard } from "./golive.tsx"
import { Button, Field, Plate } from "./kit.tsx"
import { getQuestionDraft, setQuestionDraft } from "./question.tsx"
import type { Move } from "./types.ts"
import css from "./inbox-decision.css" with { type: "text" }

injectStyleOnce("inbox-decision", css)

export type DecisionAnswer = { ok: true } | { ok: false; why: string; offline?: boolean }

export type InboxDecisionProps = {
  need: Need
  draftKey: string
  quest?: Quest
  project?: Project
  tasks?: readonly Task[]
  since: string
  connected: boolean
  error?: string
  act: (questId: string, what: string, text?: string) => boolean
  say?: (questId: string, text: string, clientId: string) => Promise<DecisionAnswer> | boolean
}

function questHrefOf(need: Need, quest?: Quest): string {
  if (quest) return "#" + questPath(quest)
  return need.url.startsWith("/#") ? need.url.slice(1) : need.url
}

function DecisionHeader({ workspace, title, since, href, linkLabel }: {
  workspace: string
  title: string
  since: string
  href: string
  linkLabel: string
}) {
  return <div className="ib-dhead">
    <div className="ib-dmeta">
      <strong>{workspace}</strong>
      <span className="gask-since">{since}</span>
    </div>
    <div className="ib-dtitle-row">
      <h2 className="ib-dtitle" tabIndex={-1}>{title}</h2>
      <a className="gask-quest" href={href}>{linkLabel}</a>
    </div>
  </div>
}

function InlineNote({ draftKey, label, placeholder, submitLabel, connected, error, onSend, onClose }: {
  draftKey: string
  label: string
  placeholder: string
  submitLabel: string
  connected: boolean
  error?: string
  onSend: (text: string, clientId: string) => Promise<DecisionAnswer> | boolean
  onClose: () => void
}) {
  const [text, setText] = useState(() => getQuestionDraft(draftKey))
  const [localError, setLocalError] = useState("")
  const [sending, setSending] = useState(false)
  const pendingRef = useRef<{ text: string; clientId: string } | undefined>(undefined)
  const form = useRef<HTMLFormElement>(null)

  function closeEditor() {
    const opener = form.current?.closest("article")?.querySelector<HTMLButtonElement>('button[aria-expanded="true"]')
    onClose()
    requestAnimationFrame(() => opener?.focus({ preventScroll: true }))
  }

  function submit(e: FormEvent) {
    e.preventDefault()
    const clean = text.trim()
    if (!clean || !connected || sending) return
    if (looksSecret(clean)) {
      pendingRef.current = undefined
      setQuestionDraft(draftKey, "")
      setText("")
      return setLocalError("Put keys and passwords in Settings, not here.")
    }
    setLocalError("")
    const clientId = pendingRef.current?.text === clean ? pendingRef.current.clientId : makeActionId()
    pendingRef.current = { text: clean, clientId }
    const result = onSend(clean, clientId)
    if (typeof result === "boolean") {
      if (result) {
        pendingRef.current = undefined
        setQuestionDraft(draftKey, "")
        setText("")
        onClose()
      } else {
        setLocalError("Offline. Your note is kept until Ichor reconnects.")
      }
      return
    }
    setSending(true)
    void result
      .then(a => {
        if (a.ok) {
          pendingRef.current = undefined
          setQuestionDraft(draftKey, "")
          setText("")
          onClose()
        } else {
          if (!a.offline) pendingRef.current = undefined
          setLocalError(a.offline ? "Connection lost. Your note is kept until Ichor reconnects." : (a.why || "Could not send. Your note is kept."))
        }
      })
      .finally(() => setSending(false))
  }

  return <form ref={form} className="ib-composer" onSubmit={submit}>
    <Field label={label} error={localError || error || undefined}>
      <textarea
        autoFocus
        rows={2}
        maxLength={8000}
        className="gask-input"
        value={text}
        placeholder={placeholder}
        onChange={e => {
          setText(e.target.value)
          setQuestionDraft(draftKey, e.target.value)
          setLocalError("")
        }}
        onKeyDown={e => {
          if (e.nativeEvent.isComposing) return
          if (e.key === "Enter" && !e.shiftKey && !matchMedia("(pointer: coarse)").matches) {
            e.preventDefault()
            e.currentTarget.form?.requestSubmit()
          } else if (e.key === "Escape") {
            e.preventDefault()
            e.stopPropagation()
            closeEditor()
          }
        }}
      />
    </Field>
    <div className="ib-dactions">
      <Button type="button" kind="quiet" size="sm" disabled={sending} onClick={closeEditor}>Cancel</Button>
      <Button type="submit" kind="you" icon={<Icon name="send" size={16} />} disabled={!connected || !text.trim() || sending} loading={sending}>{submitLabel}</Button>
    </div>
  </form>
}

function holdKindLabel(kind: TaskRecoveryHoldKind): string {
  if (kind === "siblingMerge") return "Saved sibling work"
  if (kind === "parked") return "Parked repair"
  if (kind === "provider") return "Model provider issue"
  return "Repeated launch checks"
}

export function InboxDecision({ need, draftKey, quest, project, tasks, since, connected, error, act, say }: InboxDecisionProps) {
  const [writing, setWriting] = useState(false)
  const [busyId, setBusyId] = useState<string | undefined>()
  const questTasks = tasks ?? []
  const workspace = project?.name ?? "Ichor"
  const href = questHrefOf(need, quest)
  const title = quest ? `#${quest.n} · ${quest.title}` : need.title

  // Always release busyId on disconnect, server error, or quest state change so buttons never freeze.
  useEffect(() => {
    setBusyId(undefined)
  }, [connected, error, quest?.state, quest?.id])

  const sendSay = (questId: string, text: string, clientId: string) =>
    say ? say(questId, text, clientId) : act(questId, "say", text)

  const runMove = (id: string, what: string, text?: string) => {
    if (!quest || !connected) return
    if (what === "again") {
      act(quest.id, what, text)
      return
    }
    setBusyId(id)
    if (!act(quest.id, what, text)) setBusyId(undefined)
  }

  // Q73: Reuse GoLiveCard unchanged for quests waiting for "Go live".
  if (quest && quest.state === "push?" && !quest.wants && !project?.archived) {
    const moves: Move[] = [
      releaseMove(!!project?.live),
      { id: "change", say: "Change something", tip: "Tell the Leader what to adjust." },
      { id: "stop", say: "Stop", tip: "Stop without putting the finished work live.", asksFirst: true },
    ]
    return <GoLiveCard
      pushTarget={project?.live ? undefined : project?.branch}
      as="article"
      quest={quest}
      moves={moves}
      disabled={!connected || writing}
      busyId={busyId}
      expandedMoveId={writing ? "change" : undefined}
      onMove={m => {
        if (m.id === "change") return setWriting(v => !v)
        runMove(m.id, m.id)
      }}
      header={<DecisionHeader workspace={workspace} title={title} since={since} href={href} linkLabel="Open quest" />}
      composer={writing ? <InlineNote
        draftKey={draftKey}
        label="What to change"
        placeholder="What should be different?"
        submitLabel="Send change"
        connected={connected}
        error={error}
        onSend={(text, clientId) => sendSay(quest.id, text, clientId)}
        onClose={() => setWriting(false)}
      /> : undefined}
    />
  }

  const isPlan = !!quest && need.kind === "plan" && quest.state === "asking"
  const isStuck = !!quest && need.kind === "stuck" && quest.state === "stuck"
  const isModel = !!quest && need.kind === "model" && !!quest.wants
  const isRecoveryHold = !!quest && need.kind === "owner" && quest.state === "working" && !quest.may
    && (questTasks.length > 0 ? questTasks.some(t => !!t.recoveryHold) : isRecoveryReviewWait(quest.why))
  const heldTasks = isRecoveryHold ? questTasks.filter(t => !!t.recoveryHold) : []
  const holdTaskN = isRecoveryHold ? (recoveryTaskNumber(quest.why) ?? (heldTasks.length === 1 ? heldTasks[0]!.n : undefined)) : undefined
  const linkLabel = need.kind === "money" ? "Open servers"
    : need.kind === "unread" ? "Open conversation"
      : quest ? "Open quest"
        : "View details"

  return <Plate as="article" tone="you" cut="md" pad="sm" className="ib-decision">
    <DecisionHeader workspace={workspace} title={title} since={since} href={href} linkLabel={linkLabel} />
    <p className="ib-dbody">{need.body}</p>

    {isPlan && quest.plan && (quest.plan.tests?.length > 0 || quest.plan.assumed?.length > 0 || quest.plan.risks?.length > 0) && (
      <details className="ib-context">
        <summary><Icon name="down" size={14} />Plan details</summary>
        <div className="ib-plan-details">
          {quest.plan.tests?.length > 0 && <div>
            <strong>How it will be proven</strong>
            <ul>{quest.plan.tests.map((item, i) => <li key={i}>{item}</li>)}</ul>
          </div>}
          {quest.plan.assumed?.length > 0 && <div>
            <strong>Taken for granted</strong>
            <ul>{quest.plan.assumed.map((item, i) => <li key={i}>{item}</li>)}</ul>
          </div>}
          {quest.plan.risks?.length > 0 && <div>
            <strong>Risks</strong>
            <ul>{quest.plan.risks.map((item, i) => <li key={i}>{item}</li>)}</ul>
          </div>}
        </div>
      </details>
    )}

    {isRecoveryHold && heldTasks.length > 0 && (
      <details className="ib-context ib-recovery-context">
        <summary><Icon name="down" size={14} />Recovery record</summary>
        <div className="ib-recovery-details">
          {heldTasks.map(t => {
            const hold = t.recoveryHold!
            return (
              <div key={t.id} className="ib-recovery-item">
                <strong>Task #{t.n} · {holdKindLabel(hold.kind)}</strong>
                <p>{hide(hold.reason)}</p>
                <dl className="ib-recovery-facts">
                  <div><dt>Attempts used</dt><dd className="gk-num">{hold.attempts}/{hold.maxAttempts}</dd></div>
                  <div><dt>Tries</dt><dd className="gk-num">{t.tries}</dd></div>
                  <div>
                    <dt>Recorded start</dt>
                    <dd>{hold.zeroStart ? "None (zero tries, no pending launch)" : t.run?.started ? "Start recorded" : "No recorded start"}</dd>
                  </div>
                  {hold.hasReceipt !== undefined && (
                    <div><dt>Receipt</dt><dd>{hold.hasReceipt ? "Protected receipt preserved" : "Missing receipt"}</dd></div>
                  )}
                  {hold.branch && (
                    <div><dt>Protected branch</dt><dd><code className="gk-mono">{hide(hold.branch)}</code></dd></div>
                  )}
                </dl>
              </div>
            )
          })}
        </div>
      </details>
    )}

    {isPlan && quest && (
      <div className="ib-dactions">
        <Button kind="you" size="md" disabled={!connected || writing} loading={busyId === "go"} onClick={() => runMove("go", "go")}>Go</Button>
        <Button kind="quiet" size="md" disabled={!connected} aria-expanded={writing || undefined} onClick={() => setWriting(v => !v)}>Change something</Button>
        <RejectQuest q={quest} disabled={!connected || writing || !!busyId} />
      </div>
    )}

    {isRecoveryHold && quest && (
      <div className="ib-dactions">
        <Button kind="you" size="md" disabled={!connected || writing} loading={busyId === "again"} onClick={() => runMove("again", "again")}>
          {holdTaskN ? `Review & retry task ${holdTaskN}` : "Review & retry"}
        </Button>
        <Button kind="danger" size="md" asksFirst confirmLabel="Stop it?" disabled={!connected || writing} loading={busyId === "stop"} onClick={() => runMove("stop", "stop")}>Stop</Button>
      </div>
    )}

    {isStuck && quest && (
      <div className="ib-dactions">
        <Button kind="you" size="md" disabled={!connected || writing} loading={busyId === "again"} onClick={() => runMove("again", "again")}>Try again</Button>
        <Button kind="quiet" size="md" disabled={!connected} aria-expanded={writing || undefined} onClick={() => setWriting(v => !v)}>Tell the Leader</Button>
        <Button kind="danger" size="md" asksFirst confirmLabel="Stop it?" disabled={!connected || writing} loading={busyId === "stop"} onClick={() => runMove("stop", "stop")}>Stop</Button>
      </div>
    )}

    {isModel && quest && (
      <div className="ib-dactions">
        {need.answers.filter(a => a.do === "model" && a.text).map((a, i) => (
          <Button key={a.text} kind={i === 0 ? "you" : "quiet"} size="md" disabled={!connected}
            loading={busyId === `model:${a.text}`} onClick={() => runMove(`model:${a.text}`, "model", a.text)}>
            {a.label}
          </Button>
        ))}
        <Button kind="danger" size="md" asksFirst confirmLabel="Stop it?" disabled={!connected} loading={busyId === "stop"} onClick={() => runMove("stop", "stop")}>Stop</Button>
      </div>
    )}

    {writing && quest && (isPlan || isStuck) && (
      <InlineNote
        draftKey={draftKey}
        label={isPlan ? "What to change" : "Note for the Leader"}
        placeholder={isPlan ? "What should change in the plan?" : "What should the Leader try?"}
        submitLabel={isPlan ? "Send change" : "Send note"}
        connected={connected}
        error={error}
        onSend={(text, clientId) => isPlan ? act(quest.id, "change", text) : sendSay(quest.id, text, clientId)}
        onClose={() => setWriting(false)}
      />
    )}
  </Plate>
}
