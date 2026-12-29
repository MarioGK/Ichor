/**
 * Sub-pieces rendered inside unfolded quest rows and standalone QuestCardView.
 */
import { memo, useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { sortsThroughGod } from "../../../additions.ts"
import { canRejectPlan } from "../../../reject-quest.ts"
import { RejectQuest } from "../reject-quest.tsx"
import { can } from "../../../rights.ts"
import { hide } from "../../../secret.ts"
import type { QuestEta, QuestStep, Status } from "../../../status.ts"
import { isMultiRepoQuest } from "../../../repos.ts"
import type { Leader, Message, Project, Quest, Task } from "../../../types.ts"
import { sends } from "../../device.ts"
import { etaSeenRef } from "../../eta-seen.ts"
import { Dictation, notifySent, useQuestVoice } from "../../dictation.tsx"
import { useKeptText } from "../../kept-text.ts"
import { useLiveStore, useMessages, useQuests } from "../../live.ts"
import { Markdown } from "../../markdown.tsx"
import { LimitModels } from "../../model-places.tsx"
import { EtaLine } from "../../now.tsx"
import { changesHref } from "../../places.ts"
import { canOrderSmall, shortModel } from "../../promises.tsx"
import { questAdditions, type QuestAddition } from "../../quest.tsx"
import { busy, Icon, over, span } from "../../ui.tsx"
import { Button, formatSince, Glyph, Tag, Tip, useElapsedClock, type Doing } from "../kit.tsx"
import { questRepoEntries, repoCommitUrl } from "../repo-ui.ts"

const EMPTY_MESSAGES: Message[] = []
const EMPTY_QUESTS: Quest[] = []

export function Clamp({ text, limit, className }: { text: string; limit: number; className?: string }) {
  const [open, setOpen] = useState(false)
  const long = text.length > limit || text.split("\n").length > (limit > 240 ? 6 : 4)
  const shown = long && !open ? `${text.slice(0, limit - 10).trimEnd()}…` : text
  return (
    <div className={`clamp ${className ?? ""}`}>
      <Markdown text={shown} />
      {long && (
        <Button kind="quiet" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {open ? "Show less" : "Show all"}
        </Button>
      )}
    </div>
  )
}

export function ClampList({ title, items, max, limitChars = 150 }: { title: string; items?: string[]; max: number; limitChars?: number }) {
  const [open, setOpen] = useState(false)
  if (!items?.length) return null
  const hasLong = items.slice(0, max).some(x => x.length > limitChars)
  const clipped = items.length > max || hasLong
  const shown = open
    ? items
    : items.slice(0, max).map(x => (x.length > limitChars ? `${x.slice(0, limitChars - 1).trimEnd()}…` : x))
  return (
    <div className="gb-decide-list">
      <h4>{title}</h4>
      <ul>
        {shown.map((x, i) => (
          <li key={i}><Markdown text={x} /></li>
        ))}
      </ul>
      {clipped && (
        <Button kind="quiet" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {open ? "Show less" : items.length > max ? `Show all (${items.length})` : "Show all"}
        </Button>
      )}
    </div>
  )
}

export const LiveWorkers = memo(function LiveWorkers({
  items,
  now: overrideNow,
}: {
  items: readonly Doing[]
  now?: number
}) {
  const newestSince = items.length ? Math.max(...items.map(d => d.since)) : undefined
  const now = useElapsedClock(newestSince, overrideNow)
  if (!items.length) return null
  return (
    <div className="gb-workers" aria-label="Active agents">
      {items.slice(0, 4).map(d => {
        const tip = [d.model && `Model: ${shortModel(d.model)}`, d.server && `Server: ${d.server}`].filter(Boolean).join(" · ")
        const row = (
          <div key={d.key} className="gb-worker">
            <span className="gk-live-pulse" aria-hidden="true" />
            <span className="gb-worker-who">
              {d.who} <span className="gb-worker-does">· {d.does}</span>
            </span>
            <span className="gb-worker-meta">
              {d.server && <span>{d.server}</span>}
              <span>{formatSince(d.since, now)}</span>
            </span>
          </div>
        )
        return tip ? <Tip key={d.key} text={tip} title={d.who}>{row}</Tip> : row
      })}
      {items.length > 4 && (
        <small className="gk-num" style={{ color: "var(--dim)" }}>+{items.length - 4} more {items.length - 4 === 1 ? "agent" : "agents"}</small>
      )}
    </div>
  )
})

/** Compact live party summary on a running row: Leader + who works with it + ticking time. */
export const RunningPartySummary = memo(function RunningPartySummary({
  hero,
  workers,
  statusNow,
  state,
  progress,
  etaShort,
  etaQuest,
  etaAtMost,
  owner,
  now: overrideNow,
}: {
  hero?: Leader
  workers: readonly Doing[]
  statusNow: string
  state: string
  progress: number
  etaShort?: string
  etaQuest?: string
  etaAtMost?: boolean
  owner: boolean
  now?: number
}) {
  const oldestSince = workers.length ? Math.min(...workers.map(w => w.since)) : undefined
  const now = useElapsedClock(owner ? oldestSince : undefined, overrideNow)
  const etaRef = useMemo(
    () => etaSeenRef(etaQuest, "short", etaQuest ? etaShort : undefined),
    [etaQuest, etaShort],
  )
  const helpers = workers.filter(w => w.kind !== "leader")
  const partyNames = [
    hero?.name,
    helpers.length === 1
      ? helpers[0]!.who
      : helpers.length > 1
        ? `${helpers.length} at work`
        : undefined,
  ].filter(Boolean)
  // Keep compact status crisp when badge already shows With the Angel / Planning / Going live
  const compactNow = statusNow
    .replace(/^(?:The Angel|An Angel|A Judge) is trying the whole quest(?: \(round \d+\))?\.?$/i, "Trial in progress")
    .replace(/^A Leader is writing the plan\.?$/i, "Writing plan")
    .replace(/^The work is added and the live site is updating\.?$/i, "Updating live site")
  const tip = workers.length
    ? workers
        .map(w => `${w.who}: ${w.does}${w.server ? ` on ${w.server}` : ""}${w.model ? ` (${shortModel(w.model)})` : ""}`)
        .join(" · ")
    : undefined

  const content = (
    <span className="gb-row-party">
      <span className="gb-row-party-who">
        <span>{!owner ? statusNow : partyNames.length ? `${partyNames.join(" + ")} · ${compactNow}` : compactNow}</span>
      </span>
      {oldestSince !== undefined && <span className="gb-row-time">{formatSince(oldestSince, now)}</span>}
      <span className="gb-row-stage">
        <Tag tone="run" pulse shape="dot">{state}</Tag>
        {owner && etaShort && (
          <>
            <span
              ref={etaQuest ? etaRef : undefined}
              className="gb-row-eta"
              data-bound={etaAtMost ? "upper" : undefined}
              title={etaAtMost ? "Estimated from past quests. Extra reviews can take longer." : undefined}
            >· {etaShort}</span>
            {etaAtMost && (
              <span className="gb-row-eta-est" title="Estimated from past quests. Extra reviews can take longer.">(est.)</span>
            )}
          </>
        )}
      </span>
      <span className="gb-row-percent" title="Estimated quest progress">{Math.round(progress * 100)}%</span>
    </span>
  )
  return tip ? <Tip text={tip} title="At work now">{content}</Tip> : content
})

export function CardAge({ q, now: overrideNow }: { q: Quest; now?: number }) {
  const liveNow = useElapsedClock(q.at, over(q) && q.ended !== undefined ? q.ended : overrideNow)
  if (!q.at) return null
  const end = q.ended ?? liveNow
  return <small className="gb-age">{span(Math.max(0, end - q.at))}</small>
}

/** Readable step words (>=12.5px) — rendered ONLY inside unfolded rows or standalone full cards. */
export function CardStepLine({
  qSteps,
  questEta,
  guest,
}: {
  qSteps: readonly QuestStep[]
  questEta?: QuestEta
  guest?: boolean
}) {
  return (
    <div className="gb-steps-wrap">
      <ol className="gb-steps" data-way="" data-steps={qSteps.length} aria-label="Quest steps">
        {qSteps.map((s, idx) => {
          const isCurrent = s.state === "now" || s.state === "stuck"
          const showMs = !guest && s.ms !== undefined && (s.state === "done" || isCurrent)
          return (
            <li
              key={s.step}
              className="gb-step"
              data-step={s.step}
              data-step-state={s.state}
              data-way-start={idx === 0 ? "" : undefined}
              data-goal={s.step === "live" ? "" : undefined}
              aria-current={isCurrent ? "step" : undefined}
            >
              <span className="gb-step-dot" aria-hidden="true" />
              <span className="gb-step-label">{s.label}</span>
              {showMs && <span className="gb-step-time">{span(s.ms!)}</span>}
            </li>
          )
        })}
      </ol>
      {!guest && questEta && <EtaLine eta={questEta} />}
      {!guest && questEta?.known && questEta.atMostOnly && (
        <p className="gb-eta-caveat">Estimated from past quests. Extra reviews can take longer.</p>
      )}
    </div>
  )
}

function AdditionLines({ additions }: { additions: readonly QuestAddition[] }) {
  if (!additions.length) return null
  return (
    <div className="quest-additions" role="status" aria-live="polite">
      {additions.map(a =>
        a.kind === "sorting" ? (
          <p key={a.id} className="quest-addition">
            Addition arrived, sorting now: <span className="quest-addition-words">{a.text}</span>
          </p>
        ) : (
          <p key={a.id} className="quest-addition">
            {a.href && a.quest ? (
              <a href={a.href}>
                Became next quest #{a.quest.n}: {a.quest.title}
              </a>
            ) : (
              <>
                Became the next quest: <span className="quest-addition-words">{a.text}</span>
              </>
            )}
          </p>
        ),
      )}
    </div>
  )
}

/** The lines of a card that waits for Go live: it has no row of orders, which shows them otherwise. */
export function GoLiveAdditions({ q, pending }: { q: Quest; pending: readonly string[] }) {
  const messages = useMessages()
  const quests = useQuests()
  return <AdditionLines additions={questAdditions(q, messages, quests, pending)} />
}

export function CardActionRow({
  q,
  tasks,
  status,
  full,
  tell,
  hidePrimary,
}: {
  q: Quest
  tasks: readonly Task[]
  status: Status
  full?: boolean
  tell: (what: string, text?: string) => boolean
  hidePrimary?: boolean
}) {
  const messages = useLiveStore(s => (full ? s.message : EMPTY_MESSAGES))
  const quests = useLiveStore(s => (full ? s.quest : EMPTY_QUESTS))
  const [write, setWrite] = useState<"change" | "add">()
  const [draft, setDraft] = useKeptText(`quest ${q.id}`)
  const [pending, setPending] = useState<string[]>([])
  useEffect(() => { setPending([]) }, [q.id])
  const draftRef = useRef(draft)
  draftRef.current = draft
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const type = (t: string) => { draftRef.current = t; setDraft(t) }
  const mainAction = status.act?.what

  const additions = useMemo(
    () => (full ? questAdditions(q, messages, quests, pending) : []),
    [full, q, messages, quests, pending],
  )

  const hasModelPicker = can(q, "model") && !!q.wants && !over(q)
  const act = status.act

  const canOrders = q.state !== "delivered" && (full || canOrderSmall(q, tasks))
  const showResume = canOrders && can(q, "resume") && q.state === "paused" && mainAction !== "resume" && full
  const showAgain = canOrders && can(q, "again") && ((q.state === "stuck" && mainAction !== "again") || (full && q.state === "stopped" && !q.undo))
  const changes = canOrders && (q.state === "asking" || q.state === "push?" || q.state === "stuck")
  const adds = canOrders && full && (busy(q) || q.state === "posted" || q.state === "paused")
  const showPause = canOrders && can(q, "pause") && full && ["posted", "planning", "working", "judging"].includes(q.state)
  const showStop = canOrders && can(q, "stop") && ((full && q.state !== "stopped") || q.state === "stuck")

  const voice = useQuestVoice(q, write, setWrite, changes, !!adds)

  const showMainHere = !!act && !hidePrimary
  const showReject = canOrders && canRejectPlan(q)
  const hasAny = showMainHere || hasModelPicker || showResume || showAgain || changes || adds || showPause || showStop || showReject
  if (!hasAny && !write && !additions.length) return voice.offers

  const send = () => {
    const text = draftRef.current.trim()
    const what = write === "change" && q.state === "asking" ? "change" : "say"
    if (write && text && tell(what, text)) {
      if (what === "say" && sortsThroughGod(q) && q.help?.state !== "asked" && !q.help?.question) setPending(p => [...p, hide(text).trim()])
      notifySent(voice.field, text)
      type("")
      setWrite(undefined)
    }
  }
  const submit = (e: FormEvent) => { e.preventDefault(); send() }

  return (
    <>
      {hasAny && <div className="gb-actions" data-needs={status.needs || undefined}>
        {showMainHere && (
          <Button
            kind={status.needs ? "you" : act.what === "first" ? "quiet" : "main"}
            data-main-button=""
            aria-label={`${act.label} quest #${q.n}`}
            tip={status.next}
            onClick={() => tell(act.what, act.text)}
          >
            {act.label}
          </Button>
        )}
        {showResume && (
          <Button kind="quiet" size="sm" onClick={() => tell("resume")}>
            Go on
          </Button>
        )}
        {showAgain && (
          <Button kind="quiet" size="sm" onClick={() => tell("again")}>
            Try again
          </Button>
        )}
        {changes && (
          <Button
            kind="quiet"
            size="sm"
            aria-expanded={write === "change"}
            onClick={() => setWrite(v => (v === "change" ? undefined : "change"))}
          >
            Change something
          </Button>
        )}
        {adds && (
          <Button
            kind="quiet"
            size="sm"
            aria-expanded={write === "add"}
            onClick={() => setWrite(v => (v === "add" ? undefined : "add"))}
          >
            Add something
          </Button>
        )}
        {showPause && (
          <Button kind="quiet" size="sm" onClick={() => tell("pause")}>
            Pause
          </Button>
        )}
        {showReject && <RejectQuest q={q} disabled={!!write} />}
        {showStop && !showReject && (
          <Button
            kind="danger"
            size="sm"
            asksFirst
            confirmLabel="Stop it?"
            onClick={() => tell("stop")}
          >
            Stop
          </Button>
        )}
      </div>}

      <LimitModels q={q} hasMain={!!act} />

      {write && (
        <form className="gb-inline-form" onSubmit={submit}>
          <textarea
            ref={areaRef}
            name="text"
            rows={3}
            autoFocus
            maxLength={8000}
            value={draft}
            onChange={e => type(e.target.value)}
            aria-label={write === "change" ? "What to change" : "What to add"}
            placeholder={write === "change" ? "What should be different?" : q.small ? "What else should the builder know or do?" : "What else should the Leader know or do?"}
            onKeyDown={e => {
              if (sends(e)) {
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              }
              if (e.key === "Escape") {
                e.stopPropagation()
                setWrite(undefined)
              }
            }}
          />
          <Dictation field={voice.field} target={voice.target} value={draft} onChange={type} textarea={areaRef} hideOffer />
          <div className="gb-actions">
            <Button type="submit" kind="main" size="sm" disabled={!draft.trim()}>
              Send
            </Button>
            <Button kind="quiet" size="sm" onClick={() => setWrite(undefined)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {voice.offers}

      <AdditionLines additions={additions} />
    </>
  )
}

export function CardDetails({ q, tasks, project }: { q: Quest; tasks: readonly Task[]; project?: Project }) {
  const hasWhy = !!q.why?.trim()
  const multi = !q.may && !!project && isMultiRepoQuest(project, tasks, q)
  const repoCommits = multi ? questRepoEntries(project, q, tasks).filter(r => r.commit) : []
  const hasCommit = repoCommits.length > 0 || !!q.commit
  if (!hasWhy && !hasCommit) return null
  const scope = { at: "w" as const, id: q.project }

  return (
    <details className="gb-details quest-details">
      <summary>
        <Glyph name="down" size={13} />
        <span>Details</span>
      </summary>
      <div className="gb-details-body">
        {hasWhy && <p className="gb-details-why">{q.why}</p>}
        {repoCommits.length > 0 ? (
          <div className="gb-details-commits">
            {repoCommits.map(entry => {
              const ext = repoCommitUrl(entry.repo.url, entry.commit!)
              return (
                <div key={entry.repo.id} className="gb-details-commit">
                  <span>{entry.repo.name} </span>
                  {q.may ? (
                    <code>{entry.commit!.slice(0, 7)}</code>
                  ) : (
                    <a className="qp-commit-link" href={changesHref(scope, q.id, entry.changesView)}>
                      <code>{entry.commit!.slice(0, 7)}</code>
                    </a>
                  )}
                  {!q.may && ext && (
                    <a className="gb-commit-ext" href={ext} target="_blank" rel="noreferrer" aria-label={`Open ${entry.repo.name} commit on Git host`}>
                      <Icon name="out" size={12} />
                    </a>
                  )}
                </div>
              )
            })}
          </div>
        ) : hasCommit ? (
          <div className="gb-details-commit">
            <span>Commit </span>
            {q.may ? <code>{q.commit!.slice(0, 7)}</code> : <a className="qp-commit-link" href={changesHref(scope, q.id, "quest")}>
              <code>{q.commit!.slice(0, 7)}</code>
            </a>}
          </div>
        ) : null}
      </div>
    </details>
  )
}
