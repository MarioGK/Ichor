/**
 * Decision journal hit types, strict access/destination validation, metadata formatting,
 * and row component for the Search palette.
 * Kept independent of `src/search.ts`'s `HitKind` union so it compiles both before and
 * after `HitKind` includes `"decision"`.
 */
import type { ReactNode } from "react"
import { formatServerTime } from "../../quest-timeline.ts"
import { isOwner } from "../../rights.ts"
import { hide } from "../../secret.ts"
import type { Hit } from "../../search.ts"
import type { Message } from "../../types.ts"
import type { State } from "../live.ts"
import { questPath, Tile } from "../ui.tsx"
import { SvgArt } from "./art.tsx"
import { Button, Tag } from "./kit.tsx"
import { anyUiIcon } from "./sigil/icons-more.ts"
import type { SigilTone } from "./sigil/icons.ts"

export type DecisionActorRole = "global" | "project" | "member"

export type DecisionHitMeta = {
  action: string
  actor?: { name: string; role: DecisionActorRole }
  reason?: string
  message?: string
  task?: string
  automatic?: boolean
  timeKnown: boolean
}

export type DecisionHit = Omit<Hit, "kind"> & {
  kind: "decision"
  decision?: DecisionHitMeta
}

export type DecisionLinks = {
  primary?: string
  primaryLabel?: string
  primaryKind?: "task" | "quest" | "chat"
  sourceChat?: string
  missingReason?: string
}

export type DecisionAccessLive = Pick<State, "me" | "project" | "quest" | "task" | "message" | "first">

export function isDecisionHit(hit: { kind: string }): hit is DecisionHit {
  return hit.kind === "decision"
}

const DECISION_ACTION_LABELS: Readonly<Record<string, string>> = {
  go: "Approved the plan",
  push: "Approved release",
  stop: "Stopped the quest",
  reject: "Rejected the quest",
  pause: "Paused the quest",
  resume: "Resumed the quest",
  again: "Retried the quest",
  anyway: "Started anyway",
  first: "Prioritized first",
  priority: "Changed priority",
  change: "Requested changes",
  say: "Added a note",
  model: "Changed the model",
  "quest.model": "Changed the model",
  later: "Deferred the quest",
  make: "Created the quest",
  join: "Joined quests",
  back: "Took back the quest",
  approveMissingVerdict: "Approved recovery without a verdict",
}

const ROLE_LABELS: Record<DecisionActorRole, { key: "global-owner" | "project-owner" | "member"; label: string }> = {
  global: { key: "global-owner", label: "Global owner" },
  project: { key: "project-owner", label: "Project Owner" },
  member: { key: "member", label: "Member" },
}

const BAD_ACTOR_CHARS = /[@\p{Cc}\p{Cf}]/u
const CONTROL_CHARS = /[\p{Cc}\p{Cf}]/gu

function isValidActorName(name: unknown): name is string {
  if (typeof name !== "string") return false
  const trimmed = name.trim()
  if (!trimmed || trimmed.length > 80) return false
  if (BAD_ACTOR_CHARS.test(trimmed)) return false
  return hide(trimmed) === trimmed
}

function isValidActorRole(role: unknown): role is DecisionActorRole {
  return role === "global" || role === "project" || role === "member"
}

function cleanDisplayText(raw: unknown): string {
  if (typeof raw !== "string") return ""
  return hide(raw.replace(CONTROL_CHARS, "").trim())
}

function canSeeLoadedMessage(m: Message, me: DecisionAccessLive["me"]): boolean {
  if (!me || me.role === "guest") return false
  if (isOwner(me)) return true
  if (m.wake || m.todo || m.todos || m.suggest || m.saved || m.notice) return false
  if (m.to && m.to !== me.id) return false
  return true
}

/** Strict workspace access check for decision hits against the latest live snapshot. */
export function canAccessDecisionProject(live: DecisionAccessLive, projectId: string): boolean {
  if (!projectId || !live.me || live.me.role === "guest") return false
  const proj = live.project.find(p => p.id === projectId)
  if (!proj) return false
  if (proj.archived && !isOwner(live.me)) return false
  return true
}

/**
 * Resolve valid destinations for a decision hit using project-qualified IDs.
 * Prefers directly affected work: `task` > `quest` > `chat`, and preserves a
 * separate source conversation link whenever available and distinct.
 */
export function resolveDecisionLinks(hit: DecisionHit, live: DecisionAccessLive): DecisionLinks {
  if (!canAccessDecisionProject(live, hit.project)) {
    return { missingReason: "You no longer have access to this workspace." }
  }

  const quest = hit.quest
    ? live.quest.find(q => q.id === hit.quest && q.project === hit.project)
    : undefined

  const taskId = hit.decision?.task
  const task = taskId && quest
    ? live.task.find(t => t.id === taskId && t.quest === quest.id)
    : undefined

  let sourceChat: string | undefined
  const msgId = hit.decision?.message
  if (msgId) {
    const loadedMsg = live.message.find(m => m.id === msgId && m.project === hit.project)
    if (loadedMsg) {
      if (canSeeLoadedMessage(loadedMsg, live.me)) {
        sourceChat = `w/${hit.project}/chat/${encodeURIComponent(loadedMsg.id)}`
      }
    } else if (live.first?.[hit.project] !== true) {
      // Full project history has not been loaded yet; rely on server authorization for jump.
      sourceChat = `w/${hit.project}/chat/${encodeURIComponent(msgId)}`
    }
  }

  if (task && quest) {
    const primary = `${questPath(quest)}/task/${encodeURIComponent(task.id)}`
    return {
      primary,
      primaryLabel: `Open task #${task.n}`,
      primaryKind: "task",
      ...(sourceChat && sourceChat !== primary ? { sourceChat } : {}),
    }
  }

  if (quest) {
    const primary = questPath(quest)
    return {
      primary,
      primaryLabel: `Open quest #${quest.n}`,
      primaryKind: "quest",
      ...(sourceChat && sourceChat !== primary ? { sourceChat } : {}),
    }
  }

  if (sourceChat) {
    return {
      primary: sourceChat,
      primaryLabel: "Open conversation",
      primaryKind: "chat",
    }
  }

  return { missingReason: "Target is no longer available." }
}

export type FormattedDecisionMeta = {
  actionLabel: string
  actorName: string
  roleLabel?: string
  roleKey?: "global-owner" | "project-owner" | "member" | "automatic" | "unknown"
  timeLabel: string
  timeKnown: boolean
  reasonText: string
  reasonAvailable: boolean
  automatic: boolean
  authorUnknown: boolean
}

/** Format decision metadata without guessing unknown authors, missing times, or missing reasons. */
export function formatDecisionMeta(hit: DecisionHit): FormattedDecisionMeta {
  const d = hit.decision
  const rawAction = typeof d?.action === "string" ? d.action.trim() : ""
  const actionLabel = (rawAction && Object.hasOwn(DECISION_ACTION_LABELS, rawAction)
    ? DECISION_ACTION_LABELS[rawAction]!
    : cleanDisplayText(rawAction)) || "Recorded decision"

  const automatic = d?.automatic === true
  let actorName: string
  let roleLabel: string | undefined
  let roleKey: FormattedDecisionMeta["roleKey"]
  let authorUnknown = false

  if (automatic) {
    actorName = "Automatic"
    roleLabel = "System"
    roleKey = "automatic"
  } else if (d?.actor && isValidActorName(d.actor.name) && isValidActorRole(d.actor.role)) {
    const info = ROLE_LABELS[d.actor.role]
    actorName = d.actor.name.trim()
    roleLabel = info.label
    roleKey = info.key
  } else {
    actorName = "Author unknown"
    roleKey = "unknown"
    authorUnknown = true
  }

  const formattedTime = d?.timeKnown && Number.isFinite(hit.at) && hit.at > 0 ? formatServerTime(hit.at) : ""
  const timeKnown = Boolean(formattedTime)
  const timeLabel = timeKnown ? formattedTime : "Time unavailable"

  const cleanedReason = cleanDisplayText(d?.reason)
  const reasonAvailable = cleanedReason.length > 0
  const reasonText = reasonAvailable ? cleanedReason : "No reason recorded."

  return {
    actionLabel,
    actorName,
    roleLabel,
    roleKey,
    timeLabel,
    timeKnown,
    reasonText,
    reasonAvailable,
    automatic,
    authorUnknown,
  }
}

function DecisionSnippet({ text, marks }: { text: string; marks?: [number, number][] }) {
  if (!text) return null
  if (!marks?.length) return <p className="sr-snip sr-dec-snip">{text}</p>
  const parts: ReactNode[] = []
  let pos = 0
  for (let i = 0; i < marks.length; i++) {
    const [rawS, rawE] = marks[i]!
    const s = Math.max(pos, Math.min(text.length, rawS))
    const e = Math.max(s, Math.min(text.length, rawE))
    if (s > pos) parts.push(text.slice(pos, s))
    if (e > s) parts.push(<mark key={i}>{text.slice(s, e)}</mark>)
    pos = e
  }
  if (pos < text.length) parts.push(text.slice(pos))
  return <p className="sr-snip sr-dec-snip">{parts}</p>
}

export type SearchDecisionRowProps = {
  id: string
  hit: DecisionHit
  place: string
  links: DecisionLinks
  selected: boolean
  tone: SigilTone
  onHover: () => void
  onOpenPrimary: () => void
  onOpenSource: () => void
}

export function SearchDecisionRow({
  id,
  hit,
  place,
  links,
  selected,
  tone,
  onHover,
  onOpenPrimary,
  onOpenSource,
}: SearchDecisionRowProps) {
  const meta = formatDecisionMeta(hit)
  const topic = cleanDisplayText(hit.title) || meta.actionLabel
  const showSourceBtn = Boolean(links.sourceChat && links.sourceChat !== links.primary)

  return (
    <div
      id={id}
      className="sr-hit"
      role="option"
      aria-selected={selected}
      data-active={selected || undefined}
      data-decision="true"
      onMouseMove={onHover}
      onClick={onOpenPrimary}
    >
      <span
        className="sr-hit-icon"
        style={{ display: "inline-flex", width: 15, height: 15, flex: "none" }}
        aria-hidden="true"
      >
        <SvgArt svg={anyUiIcon("judge", { tone, size: 15 })} />
      </span>

      <div className="sr-hit-main sr-dec-main">
        <div className="sr-hit-top sr-dec-top">
          <b className="sr-hit-title sr-dec-topic">{topic}</b>
          <span className="sr-hit-meta sr-dec-top-meta">
            {hit.n !== undefined && <Tag tone="calm">Q{hit.n}</Tag>}
            {place && (
              <span className="sr-hit-place">
                <Tile kind="workspace" id={hit.project} size={15} surface={selected ? "raise" : "ground"} />
                <span>{place}</span>
              </span>
            )}
            <time
              className="sr-dec-time"
              dateTime={meta.timeKnown ? new Date(hit.at).toISOString() : undefined}
              data-unknown={meta.timeKnown ? undefined : "true"}
            >
              {meta.timeLabel}
            </time>
          </span>
        </div>

        <div className="sr-dec-meta" data-role={meta.roleKey}>
          <span className="sr-dec-action">{meta.actionLabel}</span>
          <span className="sr-dec-sep" aria-hidden="true">·</span>
          <span
            className="sr-dec-actor"
            data-automatic={meta.automatic || undefined}
            data-unknown={meta.authorUnknown || undefined}
          >
            {meta.actorName}
          </span>
          {meta.roleLabel && (
            <Tag tone="calm" shape="none" className="sr-dec-role">
              {meta.roleLabel}
            </Tag>
          )}
        </div>

        {hit.text && <DecisionSnippet text={hit.text} marks={hit.marks} />}

        <p className="sr-dec-reason" data-missing={!meta.reasonAvailable || undefined}>
          <span className="sr-dec-reason-label">Reason: </span>
          {meta.reasonText}
        </p>

        <div className="sr-dec-actions">
          {links.primary && links.primaryLabel ? (
            <Button
              size="sm"
              kind="quiet"
              className="sr-dec-btn"
              onClick={e => {
                e.stopPropagation()
                onOpenPrimary()
              }}
            >
              {links.primaryLabel}
            </Button>
          ) : (
            <span className="sr-dec-missing" role="status">
              {links.missingReason ?? "Target is no longer available."}
            </span>
          )}
          {showSourceBtn && (
            <Button
              size="sm"
              kind="quiet"
              className="sr-dec-btn"
              onClick={e => {
                e.stopPropagation()
                onOpenSource()
              }}
            >
              Source chat
            </Button>
          )}
        </div>
      </div>
    </div>
  )
}
