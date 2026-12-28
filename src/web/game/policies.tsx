/**
 * Lazy-loaded owner-only Standing policies controls for
 * Settings → Routines and care → Standing policies (#w/{project}/setup/routines/policies).
 * Uses private `kind: "policy"` frames via src/web/policy-channel.ts (or isolated test props).
 * Clears all private state on identity or workspace change, never silently pre-fills
 * authorization terms, preserves draft input on refusal/refresh, and never optimistically
 * claims a stop or authorization before verified server state arrives.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Icon } from "../icons.tsx"
import { useLiveSlice } from "../live.ts"
import { sendPolicyCommand, subscribePolicies } from "../policy-channel.ts"
import { injectStyleOnce } from "../style-once.ts"
import { short } from "../ui.tsx"
import { Button, Empty, Meter, Plate, pushToast, Sheet, Skeleton, Tag, Tabs } from "./kit.tsx"
import {
  buildPolicyDiff,
  buildPolicyTerms,
  canPausePolicy,
  canResumePolicy,
  canStopPolicy,
  canUndoPolicyHistory,
  EMPTY_POLICY_SNAPSHOT,
  emptyDraftForm,
  evidenceFreshness,
  formatDurationMs,
  formatNextEligible,
  formatPolicyRoute,
  formatRemainingTime,
  METRIC_LABELS,
  OPERATOR_LABELS,
  policyStatusGuide,
  safePolicyText,
  sanitizePolicySnapshot,
  STANDING_POLICY_CONSEQUENCES,
  validateDraftForm,
  type EvidenceMetric,
  type EvidenceOperator,
  type PolicyDraftForm,
  type PolicyHistoryEntry,
  type PolicyReview,
  type PolicyRouteOption,
  type PolicySend,
  type PolicySnapshot,
  type PolicySubscribe,
  type PolicyView,
  type PolicyWorkspaceOption,
} from "./policy-model.ts"
import policiesCss from "./policies.css" with { type: "text" }

injectStyleOnce("policies", policiesCss)

type ViewSection = "policies" | "editor" | "history"

export type PoliciesPanelProps = {
  projectId: string
  projectName?: string
  /** Optional overrides for isolated browser tests. */
  actorId?: string
  workspaces?: readonly PolicyWorkspaceOption[]
  routes?: readonly PolicyRouteOption[]
  subscribe?: PolicySubscribe
  send?: PolicySend
  now?: () => number
}

function makeRequestId() {
  return typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `pol-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`
}

function conditionSummary(policy: PolicyView): string {
  const { metric, operator, threshold, sustainedMs } = policy.terms.condition
  const m = metric ? METRIC_LABELS[metric] : "Unset signal"
  const o = operator ? OPERATOR_LABELS[operator] : ""
  const t = threshold || "unset"
  return `${m} ${o} ${t} for ${formatDurationMs(sustainedMs)}`.replace(/\s+/g, " ").trim()
}

function PolicyCard({
  policy,
  now,
  connected,
  busyKey,
  onEdit,
  onOpenReview,
  onPause,
  onResume,
  onRevoke,
}: {
  policy: PolicyView
  now: number
  connected: boolean
  busyKey?: string
  onEdit: (policy: PolicyView) => void
  onOpenReview: (policy: PolicyView) => void
  onPause: (policy: PolicyView) => void
  onResume: (policy: PolicyView) => void
  onRevoke: (policy: PolicyView) => void
}) {
  const guide = policyStatusGuide(policy.status)
  const fresh = evidenceFreshness(policy.evidence, now)
  const expiry = formatRemainingTime(policy.expiresAt, now)
  const nextEligible = formatNextEligible(policy.nextEligibleAt, now)
  const showStopBar = canStopPolicy(policy.status) || policy.pendingAction === "pause" || policy.pendingAction === "revoke" || policy.pendingAction === "resume"
  const isBusy = busyKey?.startsWith(`${policy.id}:`) || Boolean(policy.pendingAction)
  const actionTotal = policy.limits.actionCap ?? 0
  const budgetTotal = policy.limits.budget.limit ?? 0
  const actionRatio = actionTotal > 0 ? Math.max(0, Math.min(1, (policy.limits.actionsUsed + policy.limits.actionsReserved) / actionTotal)) : 0
  const budgetRatio = budgetTotal > 0 ? Math.max(0, Math.min(1, (policy.limits.budget.used + policy.limits.budget.reserved) / budgetTotal)) : 0

  return (
    <Plate
      as="article"
      tone={policy.status === "active" ? "run" : policy.status === "god_draft" || policy.status === "review_required" ? "you" : policy.status === "conflict" || policy.status === "revoked" || policy.status === "error" ? "bad" : "calm"}
      cut="sm"
      className="pol-card"
      data-policy-id={policy.id}
      data-policy-status={policy.status}
    >
      <div className="pol-card-head">
        <div className="pol-card-titles">
          <h3 className="pol-card-title">{safePolicyText(policy.title, "Untitled policy", 140)}</h3>
          <p className="pol-card-sub">
            {policy.origin === "god" ? "Drafted by God · " : "Owner policy · "}
            Workspace: {safePolicyText(policy.workspaceName || policy.workspaceId, policy.workspaceId, 80)}
          </p>
        </div>
        <Tag tone={guide.tone} size="sm" pulse={policy.status === "active"}>
          {guide.label}
        </Tag>
      </div>

      {/* Immediately reachable stop actions on active/paused/pending policies */}
      {showStopBar && (
        <div className="pol-stop-bar" data-active={policy.status === "active" ? "true" : undefined} role="group" aria-label={`Stop controls for ${policy.title}`}>
          {canPausePolicy(policy.status) && (
            <Button
              kind="quiet"
              size="sm"
              icon={<Icon name="pause" size={14} />}
              loading={busyKey === `${policy.id}:pause` || policy.pendingAction === "pause"}
              disabled={!connected || isBusy}
              onClick={() => onPause(policy)}
            >
              Pause
            </Button>
          )}
          {canResumePolicy(policy.status) && (
            <Button
              kind="quiet"
              size="sm"
              icon={<Icon name="resume" size={14} />}
              loading={busyKey === `${policy.id}:resume` || policy.pendingAction === "resume"}
              disabled={!connected || isBusy}
              onClick={() => onResume(policy)}
            >
              Resume
            </Button>
          )}
          <Button
            kind="danger"
            size="sm"
            confirmLabel="Confirm revoke"
            icon={<Icon name="stop" size={14} />}
            loading={busyKey === `${policy.id}:revoke` || policy.pendingAction === "revoke"}
            disabled={!connected || isBusy}
            onClick={() => onRevoke(policy)}
          >
            Revoke
          </Button>
          {isBusy && (
            <span className="pol-card-sub" role="status">Waiting for verified server state…</span>
          )}
        </div>
      )}

      {policy.lastError && (
        <p className="pol-notice" data-tone="bad" role="alert">
          {safePolicyText(policy.lastError, "Request was refused.")}
        </p>
      )}

      <p className="pol-card-sub">{guide.explanation}</p>

      <div className="pol-facts">
        <div className="pol-fact">
          <span className="pol-fact-label">Evidence condition</span>
          <span className="pol-fact-val">{conditionSummary(policy)}</span>
        </div>
        <div className="pol-fact">
          <span className="pol-fact-label">Evidence freshness</span>
          <span className="pol-fact-val">
            <Tag tone={fresh.tone} size="sm" shape="none">{fresh.label}</Tag>
            {policy.evidence?.summary ? ` ${safePolicyText(policy.evidence.summary, "", 100)}` : ""}
          </span>
        </div>
        <div className="pol-fact">
          <span className="pol-fact-label">Next eligible</span>
          <span className="pol-fact-val">{nextEligible}</span>
        </div>
        <div className="pol-fact">
          <span className="pol-fact-label">Expires</span>
          <span className="pol-fact-val">
            {policy.expiresAt ? `${expiry.text} (${short(policy.expiresAt)})` : `Duration: ${formatDurationMs(policy.terms.durationMs)}`}
          </span>
        </div>
        <div className="pol-fact">
          <span className="pol-fact-label">Cooldown</span>
          <span className="pol-fact-val">{formatDurationMs(policy.terms.cooldownMs)}</span>
        </div>
      </div>

      <div className="pol-meters">
        <div className="pol-meter-box">
          <Meter
            value={actionRatio}
            tone={policy.limits.actionsRemaining <= 0 && actionTotal > 0 ? "bad" : "run"}
            label="Actions"
            ariaLabel={`Actions used for ${policy.title}`}
            size="sm"
          />
          <div className="pol-meter-meta">
            <span>Remaining: {policy.limits.actionsRemaining}</span>
            <span>Reserved: {policy.limits.actionsReserved}</span>
            <span>Cap: {actionTotal || "Unset"}</span>
          </div>
        </div>
        <div className="pol-meter-box">
          <Meter
            value={budgetRatio}
            tone={policy.limits.budget.remaining <= 0 && budgetTotal > 0 ? "bad" : "done"}
            label={`Budget (${policy.limits.budget.units || "unset"})`}
            ariaLabel={`Budget used for ${policy.title}`}
            size="sm"
          />
          <div className="pol-meter-meta">
            <span>Remaining: {policy.limits.budget.remaining} {policy.limits.budget.units}</span>
            <span>Reserved: {policy.limits.budget.reserved}</span>
            <span>Limit: {budgetTotal || "Unset"}</span>
          </div>
        </div>
      </div>

      <div>
        <span className="pol-fact-label">Allowed Party routes (Angel preserved)</span>
        <ul className="pol-routes" aria-label={`Allowed Party routes for ${policy.title}`}>
          {policy.terms.action.routes.length > 0 ? policy.terms.action.routes.map(route => (
            <li key={route.id} className="pol-route-item">
              {formatPolicyRoute(route)}
            </li>
          )) : (
            <li className="pol-route-item">No routes selected yet</li>
          )}
        </ul>
      </div>

      <div className="pol-actions">
        {(policy.status === "god_draft" || policy.status === "draft" || policy.status === "review_required" || policy.status === "paused" || policy.status === "expired") && (
          <Button
            kind="you"
            size="sm"
            icon={<Icon name="diff" size={14} />}
            loading={busyKey === `${policy.id}:review`}
            disabled={!connected || isBusy}
            onClick={() => onOpenReview(policy)}
          >
            Review terms
          </Button>
        )}
        <Button
          kind="quiet"
          size="sm"
          icon={<Icon name="edit" size={14} />}
          disabled={isBusy}
          onClick={() => onEdit(policy)}
        >
          Edit policy
        </Button>
      </div>
    </Plate>
  )
}

function PolicyReviewSheet({
  review,
  policyTitle,
  open,
  connected,
  busy,
  now,
  error,
  onClose,
  onRefresh,
  onAuthorize,
}: {
  review?: PolicyReview
  policyTitle: string
  open: boolean
  connected: boolean
  busy: boolean
  now: number
  error?: string
  onClose: () => void
  onRefresh: () => void
  onAuthorize: (review: PolicyReview) => void
}) {
  const [acked, setAcked] = useState(false)

  useEffect(() => {
    setAcked(false)
  }, [review?.reviewId, review?.revision, open])

  const expiry = review ? formatRemainingTime(review.expiresAt, now) : { expired: true, text: "Unavailable" }
  const isStale = Boolean(review?.stale) || expiry.expired
  const canAuthorize = Boolean(review) && connected && !busy && !isStale && acked

  return (
    <Sheet
      open={open}
      onClose={onClose}
      centered
      tone={isStale ? "bad" : "you"}
      title={`Review: ${safePolicyText(policyTitle, "Standing policy", 90)}`}
      subtitle={review ? `Immutable revision ${review.revision} · ${expiry.expired ? "Expired" : `Expires in ${expiry.text}`}` : "Loading review terms…"}
      footer={
        <div className="pol-actions">
          <Button kind="quiet" size="sm" onClick={onClose}>Close</Button>
          {isStale && (
            <Button kind="quiet" size="sm" icon={<Icon name="refresh" size={14} />} disabled={!connected || busy} onClick={onRefresh}>
              Refresh review
            </Button>
          )}
          <Button
            kind="you"
            size="sm"
            icon={<Icon name="shield" size={14} />}
            loading={busy}
            disabled={!canAuthorize}
            onClick={() => review && onAuthorize(review)}
          >
            Authorize policy
          </Button>
        </div>
      }
    >
      {!review ? (
        <Skeleton lines={5} />
      ) : (
        <div className="pol-review-body" data-policy-review={review.reviewId} data-stale={isStale ? "true" : undefined}>
          {isStale && (
            <p className="pol-notice" data-tone="bad" role="alert">
              {review.staleReason || "This review is stale or expired. Refresh and inspect the latest terms before authorizing."}
            </p>
          )}
          {error && (
            <p className="pol-notice" data-tone="bad" role="alert">
              {safePolicyText(error, "Authorization was refused.")}
            </p>
          )}

          <div className="pol-facts">
            <div className="pol-fact">
              <span className="pol-fact-label">Workspace</span>
              <span className="pol-fact-val">{safePolicyText(review.terms.workspaceName || review.terms.workspaceId, review.terms.workspaceId, 80)}</span>
            </div>
            <div className="pol-fact">
              <span className="pol-fact-label">Action cap</span>
              <span className="pol-fact-val">{review.terms.actionCap ?? "Unset"}</span>
            </div>
            <div className="pol-fact">
              <span className="pol-fact-label">Budget</span>
              <span className="pol-fact-val">
                {review.terms.budgetLimit ?? "Unset"} {review.terms.budgetUnits}
              </span>
            </div>
            <div className="pol-fact">
              <span className="pol-fact-label">Cooldown / Duration</span>
              <span className="pol-fact-val">
                {formatDurationMs(review.terms.cooldownMs)} / {formatDurationMs(review.terms.durationMs)}
              </span>
            </div>
            <div className="pol-fact">
              <span className="pol-fact-label">Review expires</span>
              <span className="pol-fact-val">{short(review.expiresAt)}</span>
            </div>
          </div>

          <div>
            <span className="pol-fact-label">Allowed Party routes (exact, read-only)</span>
            <ul className="pol-routes">
              {review.terms.action.routes.map(route => (
                <li key={route.id} className="pol-route-item">{formatPolicyRoute(route)}</li>
              ))}
            </ul>
          </div>

          <div>
            <span className="pol-fact-label">Differences</span>
            <div className="pol-diff-list">
              {(review.differences.length > 0 ? review.differences : buildPolicyDiff(undefined, review.terms)).map((line, idx) => (
                <div key={`${line.field}-${idx}`} className="pol-diff-row">
                  <span className="pol-diff-field">{line.field}</span>
                  <div className="pol-diff-pair">
                    <div className="pol-diff-val">
                      <span className="pol-fact-label">Before</span>
                      <span>{safePolicyText(line.before, "None", 200)}</span>
                    </div>
                    <div className="pol-diff-val">
                      <span className="pol-fact-label">Proposed</span>
                      <span>{safePolicyText(line.after, "None", 200)}</span>
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          <div>
            <span className="pol-fact-label">Consequences and boundaries</span>
            <ul className="pol-consequences">
              {(review.consequences.length > 0 ? review.consequences : STANDING_POLICY_CONSEQUENCES).map((line, idx) => (
                <li key={idx}>{safePolicyText(line, "", 240)}</li>
              ))}
            </ul>
          </div>

          <label className="pol-ack">
            <input
              type="checkbox"
              checked={acked}
              disabled={isStale || busy}
              onChange={e => setAcked(e.target.checked)}
            />
            <span>I reviewed these exact immutable terms, limits, budget, and expiry.</span>
          </label>
        </div>
      )}
    </Sheet>
  )
}

function PolicyEditor({
  form,
  workspaces,
  routes,
  editingActive,
  connected,
  saving,
  error,
  onChange,
  onSave,
  onCancel,
}: {
  form: PolicyDraftForm
  workspaces: readonly PolicyWorkspaceOption[]
  routes: readonly PolicyRouteOption[]
  editingActive: boolean
  connected: boolean
  saving: boolean
  error?: string
  onChange: (next: PolicyDraftForm) => void
  onSave: () => void
  onCancel: () => void
}) {
  const [showMissing, setShowMissing] = useState(false)
  const missing = useMemo(() => validateDraftForm(form, routes), [form, routes])
  const update = <K extends keyof PolicyDraftForm>(key: K, value: PolicyDraftForm[K]) => {
    onChange({ ...form, [key]: value })
  }
  const toggleRoute = (routeId: string) => {
    const exists = form.selectedRouteIds.includes(routeId)
    update("selectedRouteIds", exists ? form.selectedRouteIds.filter(id => id !== routeId) : [...form.selectedRouteIds, routeId])
  }

  return (
    <Plate as="section" tone={editingActive ? "you" : "calm"} cut="sm" className="pol-form" aria-label="Policy draft editor">
      <div className="pol-card-head">
        <div className="pol-card-titles">
          <h3 className="pol-card-title">{form.policyId ? "Edit policy draft" : "New standing policy draft"}</h3>
          <p className="pol-card-sub">Nothing is authorized or enabled by default. Fill every term explicitly before reviewing.</p>
        </div>
      </div>

      {editingActive && (
        <p className="pol-notice" data-tone="you" role="alert">
          Editing stops existing authority immediately until you review and authorize the new terms.
        </p>
      )}
      {error && (
        <p className="pol-notice" data-tone="bad" role="alert">
          Not saved. Your draft was kept. {safePolicyText(error, "Check your terms and try again.")}
        </p>
      )}

      <div className="pol-form-grid">
        <div className="pol-field">
          <label htmlFor="pol-title">Policy name</label>
          <input
            id="pol-title"
            type="text"
            value={form.title}
            maxLength={120}
            placeholder="Quota fallback to backup Party route"
            onChange={e => update("title", e.target.value)}
          />
        </div>

        <div className="pol-field">
          <label htmlFor="pol-workspace">Workspace</label>
          <select
            id="pol-workspace"
            value={form.workspaceId}
            onChange={e => update("workspaceId", e.target.value)}
          >
            <option value="">Choose workspace…</option>
            {workspaces.map(ws => (
              <option key={ws.id} value={ws.id}>{ws.name}</option>
            ))}
          </select>
        </div>

        <div className="pol-field">
          <label htmlFor="pol-metric">Evidence signal</label>
          <select
            id="pol-metric"
            value={form.metric}
            onChange={e => update("metric", e.target.value as EvidenceMetric | "")}
          >
            <option value="">Choose signal…</option>
            {(Object.entries(METRIC_LABELS) as [EvidenceMetric, string][]).map(([val, label]) => (
              <option key={val} value={val}>{label}</option>
            ))}
          </select>
        </div>

        <div className="pol-field">
          <label htmlFor="pol-operator">Condition operator</label>
          <select
            id="pol-operator"
            value={form.operator}
            onChange={e => update("operator", e.target.value as EvidenceOperator | "")}
          >
            <option value="">Choose operator…</option>
            {(Object.entries(OPERATOR_LABELS) as [EvidenceOperator, string][]).map(([val, label]) => (
              <option key={val} value={val}>{label}</option>
            ))}
          </select>
        </div>

        <div className="pol-field">
          <label htmlFor="pol-threshold">Threshold</label>
          <input
            id="pol-threshold"
            type="text"
            value={form.threshold}
            maxLength={40}
            placeholder="e.g. 100 or 90%"
            onChange={e => update("threshold", e.target.value)}
          />
        </div>

        <div className="pol-field">
          <label htmlFor="pol-sustained">Sustained duration (minutes)</label>
          <input
            id="pol-sustained"
            type="number"
            inputMode="decimal"
            min="1"
            step="1"
            value={form.sustainedMinutes}
            placeholder="e.g. 15"
            onChange={e => update("sustainedMinutes", e.target.value)}
          />
        </div>

        <div className="pol-field">
          <label htmlFor="pol-cap">Action cap</label>
          <input
            id="pol-cap"
            type="number"
            inputMode="numeric"
            min="1"
            step="1"
            value={form.actionCap}
            placeholder="e.g. 3"
            onChange={e => update("actionCap", e.target.value)}
          />
        </div>

        <div className="pol-field">
          <label htmlFor="pol-budget">Budget amount</label>
          <input
            id="pol-budget"
            type="number"
            inputMode="decimal"
            min="0.01"
            step="any"
            value={form.budgetLimit}
            placeholder="e.g. 10"
            onChange={e => update("budgetLimit", e.target.value)}
          />
        </div>

        <div className="pol-field">
          <label htmlFor="pol-units">Budget units</label>
          <input
            id="pol-units"
            type="text"
            value={form.budgetUnits}
            maxLength={32}
            placeholder="e.g. switches or quota-points"
            onChange={e => update("budgetUnits", e.target.value)}
          />
        </div>

        <div className="pol-field">
          <label htmlFor="pol-cooldown">Cooldown (minutes)</label>
          <input
            id="pol-cooldown"
            type="number"
            inputMode="decimal"
            min="1"
            step="1"
            value={form.cooldownMinutes}
            placeholder="e.g. 30"
            onChange={e => update("cooldownMinutes", e.target.value)}
          />
        </div>

        <div className="pol-field">
          <label htmlFor="pol-duration">Duration (hours)</label>
          <input
            id="pol-duration"
            type="number"
            inputMode="decimal"
            min="0.25"
            step="any"
            value={form.durationHours}
            placeholder="e.g. 24"
            onChange={e => update("durationHours", e.target.value)}
          />
        </div>
      </div>

      <div className="pol-field">
        <label>Allowed Party routes (exact model, account and effort; Angel stays protected)</label>
        {routes.length === 0 ? (
          <p className="pol-notice">No available Party routes reported yet. Refresh when connected.</p>
        ) : (
          <div className="pol-route-picks" role="group" aria-label="Allowed Party routes">
            {routes.map(route => {
              const checked = form.selectedRouteIds.includes(route.id)
              return (
                <label key={route.id} className="pol-route-pick" data-selected={checked ? "true" : undefined}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!route.available && !checked}
                    onChange={() => toggleRoute(route.id)}
                  />
                  <span className="pol-route-pick-body">
                    <span className="pol-route-pick-name">{formatPolicyRoute(route)}</span>
                    <span className="pol-route-pick-meta">
                      {route.available ? "Available" : `Unavailable: ${route.why || "not ready"}`}
                    </span>
                  </span>
                </label>
              )
            })}
          </div>
        )}
      </div>

      {showMissing && missing.length > 0 && (
        <div className="pol-notice" data-tone="you" role="alert">
          <p>Complete every term before saving for review:</p>
          <ul className="pol-missing">
            {missing.map(item => <li key={item}>{item}</li>)}
          </ul>
        </div>
      )}

      <div className="pol-actions">
        <Button
          kind="main"
          size="sm"
          icon={<Icon name="save" size={14} />}
          loading={saving}
          disabled={!connected || saving}
          onClick={() => {
            if (missing.length > 0) {
              setShowMissing(true)
              return
            }
            setShowMissing(false)
            onSave()
          }}
        >
          Save draft
        </Button>
        <Button kind="quiet" size="sm" disabled={saving} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </Plate>
  )
}

function PolicyHistoryList({
  history,
  actorId,
  projectId,
  authorized,
  connected,
  busyKey,
  onUndo,
}: {
  history: readonly PolicyHistoryEntry[]
  actorId?: string
  projectId: string
  authorized: boolean
  connected: boolean
  busyKey?: string
  onUndo: (entry: PolicyHistoryEntry) => void
}) {
  if (!history.length) {
    return (
      <Empty
        title="No policy history yet"
        text="Every draft, review, authorization, pause, revoke, and automatic action appears privately here."
        scene="no-quests"
      />
    )
  }
  return (
    <div className="pol-history-list">
      {history.map(entry => {
        const undo = canUndoPolicyHistory(entry, { actorId, project: projectId, authorized, connected })
        const tone = entry.result === "verified" || entry.result === "applied" || entry.result === "undone"
          ? "done"
          : entry.result === "conflict" || entry.result === "refused" || entry.result === "revoked"
            ? "bad"
            : entry.result === "paused" || entry.result === "pending" || entry.result === "uncertain"
              ? "wait"
              : "calm"
        return (
          <Plate key={entry.id} as="article" tone={tone} cut="sm" className="pol-history-card" data-policy-history={entry.id}>
            <div className="pol-history-head">
              <h4 className="pol-history-title">{safePolicyText(entry.policyTitle, "Standing policy", 120)}</h4>
              <Tag tone={tone} size="sm" shape="none">{entry.result}</Tag>
            </div>
            <div className="pol-history-meta">
              {short(entry.at)} · By {entry.origin === "owner" ? "Owner" : entry.origin === "god" ? "God" : "Standing policy"}
            </div>
            <p className="pol-history-reason">{safePolicyText(entry.reason, "Policy event recorded.")}</p>
            {entry.evidence && <p className="pol-history-meta">Evidence: {safePolicyText(entry.evidence, "", 160)}</p>}
            <div className="pol-diff-pair">
              <div className="pol-diff-val">
                <span className="pol-fact-label">Before</span>
                <span>{safePolicyText(entry.before, "None", 200)}</span>
              </div>
              <div className="pol-diff-val">
                <span className="pol-fact-label">After</span>
                <span>{safePolicyText(entry.after, "None", 200)}</span>
              </div>
            </div>
            <div className="pol-actions">
              <Button
                kind="quiet"
                size="sm"
                icon={<Icon name="undo" size={14} />}
                loading={busyKey === `undo:${entry.id}`}
                disabled={!undo.allowed || Boolean(busyKey)}
                onClick={() => onUndo(entry)}
              >
                Undo
              </Button>
              {!undo.allowed && <span className="pol-undo-why">{undo.reason}</span>}
            </div>
          </Plate>
        )
      })}
    </div>
  )
}

export function PoliciesPanel({
  projectId,
  projectName,
  actorId: actorOverride,
  workspaces: workspacesOverride,
  routes: routesOverride,
  subscribe = subscribePolicies,
  send = sendPolicyCommand,
  now: nowFn = () => Date.now(),
}: PoliciesPanelProps) {
  const live = useLiveSlice(s => ({ me: s.me, project: s.project }))
  const actorId = actorOverride ?? live.me?.id
  const workspaces = useMemo<readonly PolicyWorkspaceOption[]>(() => {
    if (workspacesOverride) return workspacesOverride
    return live.project
      .filter(p => !p.archived || p.id === projectId)
      .map(p => ({ id: p.id, name: p.name }))
  }, [workspacesOverride, live.project, projectId])

  const [snapshot, setSnapshot] = useState<PolicySnapshot>(EMPTY_POLICY_SNAPSHOT)
  const [section, setSection] = useState<ViewSection>("policies")
  const [draft, setDraft] = useState<PolicyDraftForm | undefined>()
  const [editingActive, setEditingActive] = useState(false)
  const [saveError, setSaveError] = useState<string | undefined>()
  const [bannerError, setBannerError] = useState<string | undefined>()
  const [busyKey, setBusyKey] = useState<string | undefined>()
  const [reviewState, setReviewState] = useState<{ open: boolean; policyId?: string; policyTitle: string; review?: PolicyReview; error?: string }>({
    open: false,
    policyTitle: "",
  })
  const scopeRef = useRef({ actorId, projectId })
  const now = nowFn()

  // Clear all private state immediately on identity or workspace change.
  useEffect(() => {
    const prev = scopeRef.current
    if (prev.actorId !== actorId || prev.projectId !== projectId) {
      scopeRef.current = { actorId, projectId }
      setSnapshot(EMPTY_POLICY_SNAPSHOT)
      setDraft(undefined)
      setEditingActive(false)
      setSaveError(undefined)
      setBannerError(undefined)
      setBusyKey(undefined)
      setReviewState({ open: false, policyTitle: "" })
    }
    return subscribe(next => {
      if (scopeRef.current.actorId !== actorId || scopeRef.current.projectId !== projectId) return
      setSnapshot(sanitizePolicySnapshot(next, actorId, projectId))
    }, { actorId, project: projectId })
  }, [actorId, projectId, subscribe])

  const routes = routesOverride ?? snapshot.routes
  const activeCount = snapshot.policies.filter(p => p.status === "active").length
  const draftCount = snapshot.policies.filter(p => p.status === "god_draft" || p.status === "draft" || p.status === "review_required").length

  const refresh = useCallback(async () => {
    setBusyKey("list:refresh")
    setBannerError(undefined)
    const res = await send({ kind: "list", project: projectId, requestId: makeRequestId() })
    setBusyKey(undefined)
    if (!res.ok) setBannerError(res.why || "Could not refresh standing policies.")
  }, [send, projectId])

  const handleSaveDraft = async () => {
    if (!draft) return
    setBusyKey("draft:save")
    setSaveError(undefined)
    const terms = buildPolicyTerms(draft, routes, workspaces)
    const res = await send({
      kind: "save_draft",
      project: projectId,
      requestId: makeRequestId(),
      policyId: draft.policyId,
      title: draft.title.trim(),
      terms,
      expectedRevision: draft.expectedRevision,
    })
    setBusyKey(undefined)
    if (!res.ok) {
      // Preserve draft input on recoverable refusal, conflict, or offline error.
      setSaveError(res.why || "Could not save draft.")
      return
    }
    setDraft(undefined)
    setEditingActive(false)
    setSection("policies")
    pushToast("Policy draft saved. Open Review terms before authorizing.", { tone: "done" })
    if (res.review && res.policy) {
      setReviewState({ open: true, policyId: res.policy.id, policyTitle: res.policy.title, review: res.review })
    }
  }

  const handleOpenReview = async (policy: PolicyView) => {
    setReviewState({ open: true, policyId: policy.id, policyTitle: policy.title, review: policy.review })
    setBusyKey(`${policy.id}:review`)
    const res = await send({
      kind: "request_review",
      project: projectId,
      requestId: makeRequestId(),
      policyId: policy.id,
      expectedRevision: policy.revision,
    })
    setBusyKey(undefined)
    if (!res.ok) {
      setReviewState(prev => ({ ...prev, error: res.why || "Could not load review terms." }))
      return
    }
    if (res.review) {
      setReviewState({ open: true, policyId: policy.id, policyTitle: policy.title, review: res.review })
    }
  }

  const handleAuthorize = async (review: PolicyReview) => {
    setBusyKey(`${review.policyId}:authorize`)
    setReviewState(prev => ({ ...prev, error: undefined }))
    const res = await send({
      kind: "authorize",
      project: projectId,
      requestId: makeRequestId(),
      policyId: review.policyId,
      reviewId: review.reviewId,
      revision: review.revision,
    })
    setBusyKey(undefined)
    if (!res.ok) {
      setReviewState(prev => ({ ...prev, error: res.why || "Authorization was refused." }))
      return
    }
    setReviewState({ open: false, policyTitle: "" })
    pushToast("Standing policy authorized.", { tone: "done" })
  }

  const handlePolicyMove = async (kind: "pause" | "resume" | "revoke", policy: PolicyView) => {
    setBusyKey(`${policy.id}:${kind}`)
    setBannerError(undefined)
    const res = await send({
      kind,
      project: projectId,
      requestId: makeRequestId(),
      policyId: policy.id,
      expectedRevision: policy.revision,
    })
    setBusyKey(undefined)
    if (!res.ok) {
      setBannerError(res.why || `Could not ${kind} ${policy.title}. State was not changed.`)
      return
    }
    const label = kind === "pause" ? "paused" : kind === "resume" ? "resumed" : "revoked"
    pushToast(`Policy ${label}.`, { tone: kind === "revoke" ? "bad" : "calm" })
  }

  const handleUndo = async (entry: PolicyHistoryEntry) => {
    setBusyKey(`undo:${entry.id}`)
    setBannerError(undefined)
    const res = await send({
      kind: "undo",
      project: projectId,
      requestId: makeRequestId(),
      historyId: entry.id,
      policyId: entry.policyId,
      revision: entry.undoRevision,
    })
    setBusyKey(undefined)
    if (!res.ok) {
      setBannerError(res.why || "Undo was refused because the state changed.")
      return
    }
    pushToast("Policy change undone.", { tone: "done" })
  }

  const startNewDraft = () => {
    setDraft(emptyDraftForm())
    setEditingActive(false)
    setSaveError(undefined)
    setSection("editor")
  }

  const startEditPolicy = (policy: PolicyView) => {
    setDraft(emptyDraftForm(policy))
    setEditingActive(policy.status === "active" || policy.status === "paused")
    setSaveError(undefined)
    setSection("editor")
  }

  const currentReview = reviewState.review
  const workspaceLabel = projectName || workspaces.find(w => w.id === projectId)?.name || projectId

  return (
    <div className="pol-root" data-policy-panel="" data-project={projectId}>
      <div className="pol-bar">
        <div className="pol-bar-status" role="status">
          <Tag tone={snapshot.connected ? "done" : "bad"} size="sm" shape="none">
            {snapshot.connected ? "Connected" : "Disconnected"}
          </Tag>
          {snapshot.stale && <Tag tone="you" size="sm" shape="none">Stale</Tag>}
          <span>{activeCount} active · {draftCount} drafts · {workspaceLabel}</span>
        </div>
        <div className="pol-bar-actions">
          <Button
            kind="quiet"
            size="sm"
            icon={<Icon name="refresh" size={14} />}
            loading={busyKey === "list:refresh"}
            disabled={Boolean(busyKey)}
            onClick={() => void refresh()}
          >
            Refresh
          </Button>
          <Button
            kind="main"
            size="sm"
            icon={<Icon name="plus" size={14} />}
            onClick={startNewDraft}
          >
            New draft
          </Button>
        </div>
      </div>

      {!snapshot.authorized && snapshot.accessLostReason && (
        <p className="pol-notice" data-tone="bad" role="alert">
          {safePolicyText(snapshot.accessLostReason, "Owner access is required.")}
        </p>
      )}
      {!snapshot.connected && (
        <p className="pol-notice" data-tone="bad" role="status">
          Disconnected from private policy channel. Changes and stop actions wait until reconnected; nothing is optimistically applied.
        </p>
      )}
      {(bannerError || snapshot.error) && (
        <p className="pol-notice" data-tone="bad" role="alert">
          {safePolicyText(bannerError || snapshot.error, "Policy request failed.")}
        </p>
      )}

      <Tabs
        label="Standing policies sections"
        value={section}
        onChange={id => setSection(id as ViewSection)}
        items={[
          { id: "policies", label: "Policies", count: snapshot.policies.length, tone: activeCount > 0 ? "run" : "calm" },
          { id: "editor", label: draft?.policyId ? "Edit draft" : "Draft editor", tone: saveError ? "bad" : "calm" },
          { id: "history", label: "History", count: snapshot.history.length, tone: "calm" },
        ]}
      />

      {section === "policies" && (
        snapshot.policies.length === 0 ? (
          <Empty
            title="No standing policies enabled"
            text="Nothing runs automatically by default. Create a draft or review a draft proposed by God before granting any authority."
            scene="no-quests"
            action={<Button kind="main" size="sm" icon={<Icon name="plus" size={14} />} onClick={startNewDraft}>Create draft</Button>}
          />
        ) : (
          <div className="pol-list">
            {snapshot.policies.map(policy => (
              <PolicyCard
                key={policy.id}
                policy={policy}
                now={now}
                connected={snapshot.connected}
                busyKey={busyKey}
                onEdit={startEditPolicy}
                onOpenReview={p => void handleOpenReview(p)}
                onPause={p => void handlePolicyMove("pause", p)}
                onResume={p => void handlePolicyMove("resume", p)}
                onRevoke={p => void handlePolicyMove("revoke", p)}
              />
            ))}
          </div>
        )
      )}

      {section === "editor" && (
        <PolicyEditor
          form={draft ?? emptyDraftForm()}
          workspaces={workspaces}
          routes={routes}
          editingActive={editingActive}
          connected={snapshot.connected}
          saving={busyKey === "draft:save"}
          error={saveError}
          onChange={next => setDraft(next)}
          onSave={() => void handleSaveDraft()}
          onCancel={() => {
            setDraft(undefined)
            setEditingActive(false)
            setSaveError(undefined)
            setSection("policies")
          }}
        />
      )}

      {section === "history" && (
        <PolicyHistoryList
          history={snapshot.history}
          actorId={actorId}
          projectId={projectId}
          authorized={snapshot.authorized}
          connected={snapshot.connected}
          busyKey={busyKey}
          onUndo={entry => void handleUndo(entry)}
        />
      )}

      <PolicyReviewSheet
        review={currentReview}
        policyTitle={reviewState.policyTitle}
        open={reviewState.open}
        connected={snapshot.connected}
        busy={Boolean(currentReview && busyKey === `${currentReview.policyId}:authorize`) || Boolean(reviewState.policyId && busyKey === `${reviewState.policyId}:review`)}
        now={now}
        error={reviewState.error}
        onClose={() => setReviewState({ open: false, policyTitle: "" })}
        onRefresh={() => {
          const target = snapshot.policies.find(p => p.id === reviewState.policyId)
          if (target) void handleOpenReview(target)
        }}
        onAuthorize={review => void handleAuthorize(review)}
      />
    </div>
  )
}
