/**
 * Lazy private administration surface mounted from game/chat.tsx.
 * Consumes subscribeAdmin and sendAdmin from ../live.ts (when present) and renders
 * readable confirmations, verified receipts, guarded Undo, single authorized setting
 * links, expandable multi-change details, and compact private state cards without
 * touching shared chat data.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { feel } from "../effects/feel.ts"
import { Icon } from "../icons.tsx"
import * as live from "../live.ts"
import { injectStyleOnce } from "../style-once.ts"
import { clock } from "../ui.tsx"
import {
  adminScopeLabel,
  canConfirmAdmin,
  canUndoReceipt,
  clearAdminDraft,
  clearAllAdminDrafts,
  clearOtherActorAdminDrafts,
  EMPTY_ADMIN_SNAPSHOT,
  explainAdminPhase,
  explainAdminStatus,
  formatAdminItemValues,
  formatAdminTarget,
  formatAdminValue,
  formatExpiry,
  getAdminDraft,
  isConfirmationExpired,
  resolveSingleAdminLink,
  sanitizeAdminSnapshot,
  setAdminDraft,
  type AdminAction,
  type AdminConfirmation,
  type AdminItem,
  type AdminPhase,
  type AdminReceipt,
  type AdminSend,
  type AdminSendResult,
  type AdminSnapshot,
  type AdminSubscribe,
} from "./admin-model.ts"
import adminCss from "./admin.css" with { type: "text" }
import { Button, Empty, Field, Plate, Sheet, Skeleton, Tag } from "./kit.tsx"

injectStyleOnce("admin", adminCss)

type LiveAdminModule = {
  subscribeAdmin?: AdminSubscribe
  sendAdmin?: AdminSend
}

const liveAdmin = live as LiveAdminModule

function defaultSubscribe(
  listener: (snapshot: AdminSnapshot) => void,
  scope?: { workspaceId?: string; actorId?: string },
): () => void {
  if (typeof liveAdmin.subscribeAdmin === "function") {
    return liveAdmin.subscribeAdmin(listener, scope)
  }
  listener(EMPTY_ADMIN_SNAPSHOT)
  return () => {}
}

function defaultSend(action: AdminAction): Promise<AdminSendResult> {
  if (typeof liveAdmin.sendAdmin === "function") {
    return liveAdmin.sendAdmin(action)
  }
  return Promise.resolve({
    ok: false,
    offline: true,
    why: "Private administration is reconnecting. Nothing was sent.",
  })
}

function AdminSettingLink({ href, label = "View setting" }: { href?: string; label?: string }) {
  if (!href) return null
  return (
    <a className="gadm-link" href={href}>
      <Icon name="link" size={14} />
      <span>{label}</span>
    </a>
  )
}

function AdminValueCompare({ item, showAfter }: { item: AdminItem; showAfter: boolean }) {
  const vals = formatAdminItemValues(item, showAfter)

  return (
    <div className="gadm-diff">
      <div className="gadm-val-box">
        <span className="gadm-val-label">Before</span>
        <p className="gadm-val-text">{vals.beforeSaved}</p>
        {vals.beforeRaw && (
          <p className="gadm-val-sub">Saved value: {vals.beforeRaw}</p>
        )}
        {vals.beforeEffective && (
          <p className="gadm-val-sub">
            Effective: {vals.beforeEffectiveRaw ?? vals.beforeEffective}
          </p>
        )}
        {item.before.freshness && item.before.freshness !== "fresh" && (
          <p className="gadm-val-sub">Freshness: {item.before.freshness}</p>
        )}
        {item.before.unknown && (
          <p className="gadm-val-sub">{item.before.unknown}</p>
        )}
      </div>

      <div className="gadm-val-box">
        <span className="gadm-val-label">{showAfter ? "After" : "Proposed"}</span>
        <p className="gadm-val-text">{vals.afterSaved ?? vals.proposed}</p>
        {(vals.afterRaw ?? vals.proposedRaw) && (
          <p className="gadm-val-sub">Value: {vals.afterRaw ?? vals.proposedRaw}</p>
        )}
        {vals.afterEffective && (
          <p className="gadm-val-sub">Effective: {vals.afterEffective}</p>
        )}
        {item.proposed.unknown && !showAfter && (
          <p className="gadm-val-sub">{item.proposed.unknown}</p>
        )}
      </div>
    </div>
  )
}

function AdminItemView({
  item,
  workspaceName,
  href,
  showAfter,
}: {
  item: AdminItem
  workspaceName?: string
  href?: string
  showAfter: boolean
}) {
  const targetText = formatAdminTarget(item, workspaceName)
  const itemStatus = item.status ? explainAdminStatus(item.status) : undefined
  const evidence = item.evidence?.filter(line => !!line && formatAdminValue(line) !== "Hidden for safety") ?? []
  const reason = item.reason && formatAdminValue(item.reason) !== "Hidden for safety" ? item.reason : undefined

  return (
    <div className="gadm-item" data-admin-item={item.id}>
      <div className="gadm-item-head">
        <span className="gadm-item-title">{item.title || "Setting"}</span>
        <div className="gadm-item-tags">
          {itemStatus && (
            <Tag tone={itemStatus.tone} size="sm" shape="none">{itemStatus.label}</Tag>
          )}
          <Tag tone="calm" size="sm" shape="none">{adminScopeLabel(item.scope, workspaceName)}</Tag>
        </div>
      </div>
      {targetText && <span className="gadm-val-sub">Scope: {targetText}</span>}
      <AdminValueCompare item={item} showAfter={showAfter} />
      {reason && <p className="gadm-item-reason">{reason}</p>}
      {item.consequences.length > 0 && (
        <ul className="gadm-consequences" aria-label="Consequences">
          {item.consequences.map((line, idx) => (
            <li key={idx}>{line}</li>
          ))}
        </ul>
      )}
      {evidence.length > 0 && (
        <ul className="gadm-evidence" aria-label="Evidence">
          {evidence.map((line, idx) => (
            <li key={idx}>{line}</li>
          ))}
        </ul>
      )}
      {item.conflicts && item.conflicts.length > 0 && (
        <p className="gadm-conflicts" role="alert">{item.conflicts.join(" ")}</p>
      )}
      {href && (
        <div className="gadm-actions gadm-actions-single">
          <AdminSettingLink href={href} />
        </div>
      )}
    </div>
  )
}

export type AdminStateNoticeProps = {
  phase: AdminPhase
  title?: string
  summary?: string
  nextStep?: string
  workspaceName?: string
  link?: string
  workspaceId?: string
  authorized?: boolean
  guest?: boolean
}

/** Compact private notice card for submission, processing, clarification, comparison, blocked and recovery states. */
export function AdminStateNotice({
  phase,
  title,
  summary,
  nextStep,
  workspaceName,
  link,
  workspaceId,
  authorized = true,
  guest = false,
}: AdminStateNoticeProps) {
  const guide = explainAdminPhase(phase)
  const { cardLink } = resolveSingleAdminLink(link, [], { workspaceId, authorized, guest })
  const body = summary && formatAdminValue(summary) !== "Hidden for safety" ? summary : guide.explanation
  const hint = nextStep && formatAdminValue(nextStep) !== "Hidden for safety" ? nextStep : guide.nextAction

  return (
    <Plate
      as="article"
      tone={guide.tone}
      cut="sm"
      pad="sm"
      className="gadm-notice"
      data-admin-phase={phase}
    >
      <div className="gadm-notice-head">
        <span className="gadm-notice-title">{title || guide.label}</span>
        <div className="gadm-item-tags">
          <Tag tone={guide.tone} size="sm" shape={phase === "verified" ? "check" : "none"}>{guide.label}</Tag>
          {workspaceName && <Tag tone="calm" size="sm" shape="none">{workspaceName}</Tag>}
        </div>
      </div>
      <p className="gadm-notice-text">{body}</p>
      {hint && hint !== body && <p className="gadm-notice-hint">{hint}</p>}
      {cardLink && (
        <div className="gadm-actions gadm-actions-single">
          <AdminSettingLink href={cardLink} />
        </div>
      )}
    </Plate>
  )
}

export type AdminConfirmationCardProps = {
  confirmation: AdminConfirmation
  workspaceId?: string
  workspaceName?: string
  authorized: boolean
  connected: boolean
  guest?: boolean
  now?: number
  busy?: boolean
  error?: string
  draftNote?: string
  onDraftChange?: (text: string) => void
  onConfirm?: (conf: AdminConfirmation, note: string) => void
  onCancel?: (conf: AdminConfirmation) => void
  onRefresh?: () => void
}

export function AdminConfirmationCard({
  confirmation,
  workspaceId,
  workspaceName,
  authorized,
  connected,
  guest,
  now = Date.now(),
  busy = false,
  error,
  draftNote = "",
  onDraftChange,
  onConfirm,
  onCancel,
  onRefresh,
}: AdminConfirmationCardProps) {
  const effectiveWorkspaceName = confirmation.workspaceName ?? confirmation.presentation?.workspaceName ?? workspaceName
  const expiry = formatExpiry(confirmation.expiresAt, now)
  const expired = isConfirmationExpired(confirmation, now)
  const isProtected = confirmation.risk === "protected"
  const isReadOnly = confirmation.risk === "read" || confirmation.readOnly === true || confirmation.phase === "comparison"
  const confirmCheck = canConfirmAdmin(confirmation, { authorized, connected, now })
  const canConfirm = confirmCheck.allowed && !busy

  const statusGuide = isProtected
    ? explainAdminStatus("protected")
    : expired
      ? explainAdminStatus("stale")
      : confirmation.phase
        ? explainAdminPhase(confirmation.phase)
        : explainAdminStatus("pending_confirmation")

  const linkPlan = resolveSingleAdminLink(
    confirmation.link,
    confirmation.items,
    { workspaceId, authorized, guest },
  )
  const primaryItem = confirmation.items.length === 1 ? confirmation.items[0] : undefined
  const primaryVals = primaryItem ? formatAdminItemValues(primaryItem, false) : undefined
  const isMulti = confirmation.items.length > 1

  const primaryConsequence =
    confirmation.presentation?.consequence
    ?? confirmation.consequences[0]
    ?? primaryItem?.consequences[0]
    ?? (isReadOnly ? statusGuide.explanation : undefined)

  const extraConsequences = confirmation.consequences.filter(line => line && line !== primaryConsequence)
  const showSummaryInDetails = !!confirmation.summary && confirmation.summary !== primaryConsequence && confirmation.summary !== confirmation.title
  const showConfirmButton = !isProtected && !isReadOnly

  return (
    <Plate
      as="article"
      tone={isProtected ? "wait" : isReadOnly ? "calm" : "you"}
      cut="md"
      className="gadm-card"
      data-admin-confirmation={confirmation.id}
      data-admin-phase={confirmation.phase ?? (isReadOnly ? "comparison" : "confirmation")}
      data-expired={expired || undefined}
    >
      <div className="gadm-card-head">
        <div className="gadm-card-heading">
          <h4 className="gadm-card-title">{confirmation.title}</h4>
          <div className="gadm-meta">
            <Tag tone={statusGuide.tone} size="sm" shape="none">{statusGuide.label}</Tag>
            <Tag tone="calm" size="sm" shape="none">{adminScopeLabel(confirmation.scope, effectiveWorkspaceName)}</Tag>
            {!isReadOnly && <span data-admin-expiry={confirmation.id}>{expiry.text}</span>}
          </div>
        </div>
      </div>

      {primaryVals && (
        <div className="gadm-hero-diff" aria-label="Change summary">
          <p className="gadm-hero-transition">{primaryVals.transition}</p>
          {primaryVals.beforeEffective && (
            <p className="gadm-hero-sub">In effect now: {primaryVals.beforeEffective}</p>
          )}
        </div>
      )}

      {isMulti && (
        <p className="gadm-summary">{confirmation.items.length} changes to review before applying.</p>
      )}

      {primaryConsequence && (
        <p className="gadm-summary">{primaryConsequence}</p>
      )}

      {error && (
        <p className="gadm-error" role="alert">{error}</p>
      )}

      <div className={`gadm-actions${showConfirmButton ? " gadm-actions-pair" : ""}`}>
        {showConfirmButton && (
          <Button
            kind="you"
            loading={busy}
            disabled={!canConfirm}
            icon={<Icon name="check" size={16} />}
            onClick={() => onConfirm?.(confirmation, draftNote)}
          >
            Confirm
          </Button>
        )}
        <Button
          kind="quiet"
          disabled={busy}
          icon={<Icon name="close" size={16} />}
          onClick={() => onCancel?.(confirmation)}
        >
          Cancel
        </Button>
        {expired && onRefresh && (
          <Button
            kind="quiet"
            disabled={busy || !connected}
            icon={<Icon name="refresh" size={16} />}
            onClick={onRefresh}
          >
            Refresh
          </Button>
        )}
        {linkPlan.cardLink && (
          <div className="gadm-actions-span">
            <AdminSettingLink href={linkPlan.cardLink} />
          </div>
        )}
      </div>

      <details className="gadm-details" open={isMulti}>
        <summary className="gadm-details-summary">
          <Icon name="down" size={14} />
          <span>{isMulti ? `Review all ${confirmation.items.length} changes` : "Details"}</span>
        </summary>
        <div className="gadm-details-body">
          {showSummaryInDetails && (
            <p className="gadm-summary">{confirmation.summary}</p>
          )}

          <div className="gadm-explain" data-tone={statusGuide.tone}>
            <p>{statusGuide.explanation}</p>
            <p>{statusGuide.nextAction}</p>
          </div>

          {confirmation.items.length > 0 && (
            <div className="gadm-items">
              {confirmation.items.map(item => (
                <AdminItemView
                  key={`${item.id}:${item.target ?? ""}`}
                  item={item}
                  workspaceName={effectiveWorkspaceName}
                  href={linkPlan.itemLinks.get(`${item.id}:${item.target ?? ""}`)}
                  showAfter={false}
                />
              ))}
            </div>
          )}

          {extraConsequences.length > 0 && (
            <ul className="gadm-consequences" aria-label="Additional consequences">
              {extraConsequences.map((c, i) => (
                <li key={i}>{c}</li>
              ))}
            </ul>
          )}

          {onDraftChange && !isReadOnly && (
            <Field
              label="Private note (kept if sending fails)"
              hint="Only you can see this note."
            >
              <textarea
                className="gadm-note-input"
                rows={2}
                value={draftNote}
                placeholder="Optional note for your receipt"
                onChange={e => onDraftChange(e.target.value)}
                disabled={busy}
              />
            </Field>
          )}
        </div>
      </details>
    </Plate>
  )
}

export type AdminReceiptCardProps = {
  receipt: AdminReceipt
  actorId?: string
  workspaceId?: string
  workspaceName?: string
  authorized: boolean
  connected: boolean
  guest?: boolean
  busy?: boolean
  error?: string
  onUndo?: (receipt: AdminReceipt) => void
  onAckDevice?: (receipt: AdminReceipt) => void
  onRefresh?: () => void
}

export function AdminReceiptCard({
  receipt,
  actorId,
  workspaceId,
  workspaceName,
  authorized,
  connected,
  guest,
  busy = false,
  error,
  onUndo,
  onAckDevice,
  onRefresh,
}: AdminReceiptCardProps) {
  const effectiveWorkspaceName = receipt.workspaceName ?? receipt.presentation?.workspaceName ?? workspaceName
  const guide = receipt.phase === "clarification"
    ? { ...explainAdminPhase("clarification"), explanation: receipt.reason || "Which setting do you mean?" }
    : explainAdminStatus(receipt.status, receipt)
  const undoCheck = canUndoReceipt(receipt, { actorId, workspaceId, authorized, connected })
  const linkPlan = resolveSingleAdminLink(
    receipt.link ?? receipt.items.find(i => !!i.link)?.link,
    receipt.items,
    { workspaceId, authorized, guest },
  )
  const primaryItem = receipt.items.length === 1 ? receipt.items[0] : undefined
  const primaryVals = primaryItem ? formatAdminItemValues(primaryItem, true) : undefined
  const isMulti = receipt.items.length > 1
  const needsRefresh =
    receipt.status === "uncertain" ||
    receipt.status === "stale" ||
    receipt.status === "conflict" ||
    receipt.status === "partial"

  return (
    <Plate
      as="article"
      tone={guide.tone}
      cut="md"
      className="gadm-card"
      data-admin-receipt={receipt.id}
      data-admin-status={receipt.status}
      data-admin-phase={receipt.phase ?? undefined}
    >
      <div className="gadm-card-head">
        <div className="gadm-card-heading">
          <h4 className="gadm-card-title">{receipt.title}</h4>
          <div className="gadm-meta">
            <Tag tone={guide.tone} size="sm" shape={receipt.status === "verified" || receipt.status === "undone" ? "check" : "none"}>
              {guide.label}
            </Tag>
            <Tag tone="calm" size="sm" shape="none">{adminScopeLabel(receipt.scope, effectiveWorkspaceName)}</Tag>
            <time dateTime={new Date(receipt.at).toISOString()}>{clock(receipt.at)}</time>
            {receipt.policyId && <Tag tone="calm" size="sm" shape="none">Policy</Tag>}
          </div>
        </div>
      </div>

      {primaryVals && (
        <div className="gadm-hero-diff" aria-label="Change summary">
          <p className="gadm-hero-transition">{primaryVals.transition}</p>
          {primaryVals.afterEffective && (
            <p className="gadm-hero-sub">In effect: {primaryVals.afterEffective}</p>
          )}
        </div>
      )}

      <p className="gadm-summary">{guide.explanation}</p>

      {receipt.partialSummary && (
        <div className="gadm-partial" aria-label="Step summary">
          <span>Applied: {receipt.partialSummary.applied}</span>
          <span>Failed: {receipt.partialSummary.failed}</span>
          <span>Pending: {receipt.partialSummary.pending}</span>
        </div>
      )}

      {error && (
        <p className="gadm-error" role="alert">{error}</p>
      )}

      <div className="gadm-actions">
        {receipt.status === "device_pending" && onAckDevice && (
          <Button
            kind="you"
            loading={busy}
            disabled={!authorized || !connected || busy}
            icon={<Icon name="check" size={16} />}
            onClick={() => onAckDevice(receipt)}
          >
            Acknowledge on this device
          </Button>
        )}
        <Button
          kind="quiet"
          asksFirst
          confirmLabel="Confirm Undo"
          loading={busy}
          disabled={!undoCheck.allowed || busy}
          icon={<Icon name="undo" size={16} />}
          onClick={() => onUndo?.(receipt)}
        >
          Undo
        </Button>
        {needsRefresh && onRefresh && (
          <Button
            kind="quiet"
            disabled={!connected || busy}
            icon={<Icon name="refresh" size={16} />}
            onClick={onRefresh}
          >
            Refresh
          </Button>
        )}
        {linkPlan.cardLink && <AdminSettingLink href={linkPlan.cardLink} />}
      </div>

      {!undoCheck.allowed && (
        <p className="gadm-undo-reason">{undoCheck.reason}</p>
      )}

      <details className="gadm-details" open={isMulti}>
        <summary className="gadm-details-summary">
          <Icon name="down" size={14} />
          <span>{isMulti ? `Details (${receipt.items.length} items)` : "Details"}</span>
        </summary>
        <div className="gadm-details-body">
          <div className="gadm-explain" data-tone={guide.tone}>
            <p>{guide.explanation}</p>
            <p>{guide.nextAction}</p>
          </div>

          {receipt.items.length > 0 && (
            <div className="gadm-items">
              {receipt.items.map(item => (
                <AdminItemView
                  key={`${item.id}:${item.target ?? ""}`}
                  item={item}
                  workspaceName={effectiveWorkspaceName}
                  href={linkPlan.itemLinks.get(`${item.id}:${item.target ?? ""}`)}
                  showAfter
                />
              ))}
            </div>
          )}
        </div>
      </details>
    </Plate>
  )
}

export type AdminSurfaceViewProps = {
  snapshot: AdminSnapshot
  actorId?: string
  workspaceId?: string
  workspaceName?: string
  guest?: boolean
  loading?: boolean
  now?: number
  busyId?: string
  errors?: Readonly<Record<string, string>>
  drafts?: Readonly<Record<string, string>>
  onDraftChange?: (confirmationId: string, text: string) => void
  onConfirm?: (conf: AdminConfirmation, note: string) => void
  onCancel?: (conf: AdminConfirmation) => void
  onUndo?: (receipt: AdminReceipt) => void
  onAckDevice?: (receipt: AdminReceipt) => void
  onRefresh?: () => void
}

/** Pure view of private confirmations, verified receipts and recovery actions. */
export function AdminSurfaceView({
  snapshot,
  actorId,
  workspaceId,
  workspaceName,
  guest = false,
  loading = false,
  now = Date.now(),
  busyId,
  errors,
  drafts,
  onDraftChange,
  onConfirm,
  onCancel,
  onUndo,
  onAckDevice,
  onRefresh,
}: AdminSurfaceViewProps) {
  const safe = sanitizeAdminSnapshot(
    guest ? EMPTY_ADMIN_SNAPSHOT : snapshot,
    actorId,
    workspaceId,
  )
  const connected = safe.connected !== false
  const effectiveWorkspaceName = safe.workspaceName ?? workspaceName

  return (
    <div className="gadm-body" data-admin-authorized={safe.authorized ? "true" : "false"}>
      <Plate as="section" tone={safe.authorized ? "calm" : "bad"} cut="sm" pad="sm" className="gadm-banner">
        <div className="gadm-banner-row">
          <span className="gadm-section-title">
            <Icon name={safe.authorized ? "lock" : "alert"} size={14} />
            <span>{safe.authorized ? "Private to you" : "Private details unavailable"}</span>
          </span>
          {onRefresh && safe.authorized && (
            <Button
              kind="quiet"
              size="sm"
              disabled={!connected || !!busyId}
              icon={<Icon name="refresh" size={14} />}
              onClick={onRefresh}
            >
              Refresh
            </Button>
          )}
        </div>
        <p className="gadm-banner-text">
          {!safe.authorized
            ? safe.accessLostReason || "Access to private administration details was cleared."
            : !connected
              ? "Offline. Pending drafts are kept safely until you reconnect."
              : "Confirmations, receipts and Undo stay private and are never added to shared chat."}
        </p>
      </Plate>

      {safe.error && (
        <p className="gadm-error" role="alert">{safe.error}</p>
      )}

      {loading && safe.authorized && (
        <Skeleton lines={4} />
      )}

      {!loading && safe.authorized && (
        <>
          {(safe.confirmations.length > 0 || safe.history.length === 0) && (
            <section className="gadm-section" aria-label="Pending confirmations">
              <div className="gadm-section-head">
                <h3 className="gadm-section-title">
                  <Icon name="you" size={14} />
                  <span>Waiting for confirmation ({safe.confirmations.length})</span>
                </h3>
              </div>
              {safe.confirmations.length === 0 ? (
                <Empty
                  title="No pending confirmations"
                  text="When God proposes a change that needs your approval, it will appear here privately."
                />
              ) : (
                <div className="gadm-list">
                  {safe.confirmations.map(conf => (
                    <AdminConfirmationCard
                      key={conf.id}
                      confirmation={conf}
                      workspaceId={workspaceId}
                      workspaceName={effectiveWorkspaceName}
                      authorized={safe.authorized}
                      connected={connected}
                      guest={guest}
                      now={now}
                      busy={busyId === conf.id}
                      error={errors?.[conf.id]}
                      draftNote={drafts?.[conf.id] ?? ""}
                      onDraftChange={onDraftChange ? text => onDraftChange(conf.id, text) : undefined}
                      onConfirm={onConfirm}
                      onCancel={onCancel}
                      onRefresh={onRefresh}
                    />
                  ))}
                </div>
              )}
            </section>
          )}

          <section className="gadm-section" aria-label="Recent private history">
            <div className="gadm-section-head">
              <h3 className="gadm-section-title">
                <Icon name="history" size={14} />
                <span>Recent private history ({safe.history.length})</span>
              </h3>
            </div>
            {safe.history.length === 0 ? (
              <Empty
                title="No recent changes"
                text="Verified receipts, conflicts and recovery actions appear here."
              />
            ) : (
              <div className="gadm-list">
                {safe.history.map(receipt => (
                  <AdminReceiptCard
                    key={receipt.id}
                    receipt={receipt}
                    actorId={safe.actorId ?? actorId}
                    workspaceId={workspaceId}
                    workspaceName={effectiveWorkspaceName}
                    authorized={safe.authorized}
                    connected={connected}
                    guest={guest}
                    busy={busyId === receipt.id}
                    error={errors?.[receipt.id]}
                    onUndo={onUndo}
                    onAckDevice={onAckDevice}
                    onRefresh={onRefresh}
                  />
                ))}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}

export type AdminPanelProps = {
  workspaceId?: string
  workspaceName?: string
  actorId?: string
  guest?: boolean
  open?: boolean
  onClose?: () => void
  subscribe?: AdminSubscribe
  send?: AdminSend
}

/**
 * Connected private administration sheet. Subscribes via subscribeAdmin and dispatches
 * via sendAdmin, keeping drafts isolated per actor/workspace and clearing private state
 * on account change or access loss.
 */
export function AdminPanel({
  workspaceId,
  workspaceName,
  actorId,
  guest = false,
  open: openProp,
  onClose,
  subscribe = defaultSubscribe,
  send = defaultSend,
}: AdminPanelProps) {
  const [progress, setProgress] = useState<live.AdminProgress>()
  useEffect(() => {
    setProgress(undefined)
    if (!guest && actorId && workspaceId) return live.subscribeAdminProgress(setProgress, { actorId, workspaceId })
  }, [actorId, workspaceId, guest])
  const stage = progress && progress.actorId === actorId && progress.workspaceId === workspaceId ? progress.stage : undefined
  const [internalOpen, setInternalOpen] = useState(false)
  const isOpen = openProp ?? internalOpen
  const triggerWrapRef = useRef<HTMLDivElement | null>(null)
  const setOpen = useCallback((next: boolean) => {
    setInternalOpen(next)
    if (!next) {
      onClose?.()
      queueMicrotask(() => triggerWrapRef.current?.querySelector("button")?.focus())
    }
  }, [onClose])

  const [snapshot, setSnapshot] = useState<AdminSnapshot>(EMPTY_ADMIN_SNAPSHOT)
  const [loading, setLoading] = useState(true)
  const [busyId, setBusyId] = useState<string | undefined>(undefined)
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [statusNote, setStatusNote] = useState("")
  const [draftVersion, setDraftVersion] = useState(0)
  const [now, setNow] = useState(() => Date.now())
  const prevActorRef = useRef<string | undefined>(actorId)

  // Clear previous actor's drafts and private state immediately on account change or guest role.
  useEffect(() => {
    if (guest || !actorId) {
      clearAllAdminDrafts()
      setSnapshot(EMPTY_ADMIN_SNAPSHOT)
      setErrors({})
      setStatusNote("")
      setLoading(false)
      prevActorRef.current = actorId
      return
    }
    if (prevActorRef.current && prevActorRef.current !== actorId) {
      clearOtherActorAdminDrafts(actorId)
      setSnapshot(EMPTY_ADMIN_SNAPSHOT)
      setErrors({})
      setStatusNote("")
    }
    prevActorRef.current = actorId
  }, [actorId, guest])

  // Subscribe to private admin updates for this actor + workspace.
  useEffect(() => {
    if (guest || !actorId) {
      setSnapshot(EMPTY_ADMIN_SNAPSHOT)
      setLoading(false)
      return
    }
    let active = true
    setLoading(true)
    const unsubscribe = subscribe(next => {
      if (!active) return
      const clean = sanitizeAdminSnapshot(next, actorId, workspaceId)
      if (!clean.authorized) {
        clearAllAdminDrafts()
        setErrors({})
        setStatusNote("")
      }
      setSnapshot(clean)
      setLoading(false)
    }, { workspaceId, actorId })
    return () => {
      active = false
      unsubscribe()
    }
  }, [subscribe, actorId, workspaceId, guest])

  // Refresh expiry countdown while the sheet is open.
  useEffect(() => {
    if (!isOpen || !snapshot.confirmations.length) return
    const timer = setInterval(() => setNow(Date.now()), 5_000)
    return () => clearInterval(timer)
  }, [isOpen, snapshot.confirmations.length])

  const drafts = useMemo(() => {
    const out: Record<string, string> = {}
    for (const conf of snapshot.confirmations) {
      out[conf.id] = getAdminDraft(actorId, workspaceId, conf.id)
    }
    return out
  }, [snapshot.confirmations, actorId, workspaceId, draftVersion])

  const handleDraftChange = useCallback((confirmationId: string, text: string) => {
    setAdminDraft(actorId, workspaceId, confirmationId, text)
    setDraftVersion(v => v + 1)
  }, [actorId, workspaceId])

  const runAction = useCallback(async (
    itemId: string,
    action: AdminAction,
    onSuccess?: () => void,
    successAnnouncement?: string,
  ) => {
    setBusyId(itemId)
    setStatusNote("")
    setErrors(prev => {
      if (!(itemId in prev)) return prev
      const next = { ...prev }
      delete next[itemId]
      return next
    })
    try {
      const result = await send(action)
      if (result.ok) {
        onSuccess?.()
        if (successAnnouncement) {
          const text = result.message && formatAdminValue(result.message) !== "Hidden for safety"
            ? result.message
            : successAnnouncement
          setStatusNote(text)
        }
      } else {
        setErrors(prev => ({ ...prev, [itemId]: result.why || "Action could not be completed." }))
      }
    } catch {
      setErrors(prev => ({ ...prev, [itemId]: "Could not reach Ichor. Your draft was kept." }))
    } finally {
      setBusyId(undefined)
    }
  }, [send])

  const handleConfirm = useCallback((conf: AdminConfirmation, note: string) => {
    const check = canConfirmAdmin(conf, {
      authorized: snapshot.authorized,
      connected: snapshot.connected !== false,
      now: Date.now(),
    })
    if (!check.allowed) {
      setErrors(prev => ({ ...prev, [conf.id]: check.reason || "This preview cannot be confirmed." }))
      return
    }
    void runAction(
      conf.id,
      {
        kind: "confirm",
        id: conf.id,
        previewId: conf.previewId,
        revision: conf.revision,
        ...(note.trim() ? { note: note.trim() } : {}),
      },
      () => {
        clearAdminDraft(actorId, workspaceId, conf.id)
        setDraftVersion(v => v + 1)
      },
      "Change confirmed.",
    )
  }, [actorId, workspaceId, runAction, snapshot.authorized, snapshot.connected])

  const handleCancel = useCallback((conf: AdminConfirmation) => {
    void runAction(
      conf.id,
      { kind: "cancel", id: conf.id },
      () => {
        clearAdminDraft(actorId, workspaceId, conf.id)
        setDraftVersion(v => v + 1)
      },
      "Preview cancelled.",
    )
  }, [actorId, workspaceId, runAction])

  const handleUndo = useCallback((receipt: AdminReceipt) => {
    if (!receipt.changeId) return
    void runAction(
      receipt.id,
      {
        kind: "undo",
        id: receipt.id,
        changeId: receipt.changeId,
        ...(receipt.undoRevision ? { revision: receipt.undoRevision } : {}),
      },
      undefined,
      "Change undone.",
    )
  }, [runAction])

  const handleAckDevice = useCallback((receipt: AdminReceipt) => {
    void runAction(
      receipt.id,
      {
        kind: "ack_device",
        id: receipt.id,
        ...(receipt.deviceId ? { deviceId: receipt.deviceId } : {}),
      },
      undefined,
      "Device acknowledged.",
    )
  }, [runAction])

  const handleRefresh = useCallback(() => {
    void runAction("refresh", { kind: "refresh" })
  }, [runAction])

  if (guest) return null

  const pendingCount = snapshot.authorized ? snapshot.confirmations.length : 0
  const hasTrigger = pendingCount > 0 || (snapshot.authorized && snapshot.history.length > 0)

  return (
    <>
      <span className="sr-only" role="status" data-admin-progress={stage}>
        {stage && { submitted: "Submitted", processing: "Processing", clarification: "Needs an answer", completed: "Reply received" }[stage]}
      </span>
      <span className="sr-only" role="status" aria-live="polite" data-admin-action-status={statusNote ? "done" : undefined}>
        {statusNote}
      </span>
      {openProp === undefined && hasTrigger && (
        <div ref={triggerWrapRef} className="gadm-trigger" data-pending={pendingCount > 0 || undefined}>
          <Button
            kind={pendingCount > 0 ? "you" : "quiet"}
            size="sm"
            className="gadm-trigger-btn"
            icon={<Icon name={pendingCount > 0 ? "shield" : "history"} size={16} />}
            onClick={e => {
              feel("open", { el: e.currentTarget })
              setOpen(true)
            }}
          >
            {pendingCount > 0
              ? `Private review (${pendingCount})`
              : stage === "clarification" ? "Private question" : "Private history"}
          </Button>
        </div>
      )}
      <Sheet
        open={isOpen}
        onClose={() => setOpen(false)}
        title="Private administration"
        subtitle={pendingCount > 0 ? `${pendingCount} waiting for your confirmation` : "Receipts and recovery"}
        tone={pendingCount > 0 ? "you" : "calm"}
      >
        <AdminSurfaceView
          snapshot={snapshot}
          actorId={actorId}
          workspaceId={workspaceId}
          workspaceName={workspaceName}
          guest={guest}
          loading={loading}
          now={now}
          busyId={busyId}
          errors={errors}
          drafts={drafts}
          onDraftChange={handleDraftChange}
          onConfirm={handleConfirm}
          onCancel={handleCancel}
          onUndo={handleUndo}
          onAckDevice={handleAckDevice}
          onRefresh={handleRefresh}
        />
      </Sheet>
    </>
  )
}
