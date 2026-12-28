import { useEffect, useMemo, useState } from "react"
import type { PolicyHistory, PolicyReview, PolicyTerms, PolicyView } from "../../policy-protocol.ts"
import { Icon } from "../icons.tsx"
import { useLiveSlice } from "../live.ts"
import { usePolicies } from "../policy-channel.ts"
import { injectStyleOnce } from "../style-once.ts"
import { Button, Empty, Meter, Plate, Sheet, Tag, Tabs } from "./kit.tsx"
import {
  buildPolicyTerms,
  clearSavedDraft,
  detectConflicts,
  duration,
  emptyDraftForm,
  FALLBACK_ACTION_ID,
  FALLBACK_ASK_VALUE,
  formatPolicyChange,
  loadSavedDraft,
  policyKind,
  policyTitle,
  recoveryWindow,
  replacements,
  reservationSummary,
  routeAccount,
  saveDraftToStorage,
  sustained,
  validateDraftForm,
  type PolicyChoiceKind,
  type PolicyDraftForm,
  type PolicyEvidenceView,
} from "./policy-model.ts"
import policiesCss from "./policies.css" with { type: "text" }

injectStyleOnce("policies", policiesCss)

const date = (at: number) => new Date(at).toLocaleString()

function linkedPolicyId(): string | undefined {
  try {
    const hashQuery = location.hash.includes("?") ? location.hash.slice(location.hash.indexOf("?") + 1) : ""
    const params = new URLSearchParams(hashQuery || location.search)
    const id = params.get("policy") ?? undefined
    return id && /^[\w.-]{1,128}$/.test(id) ? id : undefined
  } catch {
    return undefined
  }
}

function Evidence({ value }: { value: PolicyEvidenceView }) {
  const replacementText = value.replacement
    ? `${value.replacement} available at ${date(value.observedAt)}.`
    : `No replacement required. Observed at ${date(value.observedAt)}.`
  return <p className="pol-history-reason">
    {value.model} exhausted since {date(value.exhaustedSince)}. {replacementText}
  </p>
}

function Terms({ terms, workspaceName }: { terms: PolicyTerms; workspaceName?: string }) {
  const kind = policyKind(terms)
  const period = sustained(terms)
  const rec = recoveryWindow(terms)
  const workspaceLabel = workspaceName && workspaceName !== terms.project
    ? `${workspaceName} (${terms.project})`
    : terms.project
  const accounts = [...new Set(terms.actions.flatMap(x =>
    typeof x.value === "string" && x.id === "setting.god.models.party" ? [routeAccount(x.value)].filter(Boolean) as string[] : []
  ))]
  return <>
    <p className="pol-history-reason">
      {kind === "ask"
        ? `In ${workspaceLabel}, when Party quota is exhausted for ${period ? duration(period) : "an unknown duration"}, set workspace fallback to Ask me so Ichor waits for your choice or recovery instead of switching models automatically. The Angel stays unchanged.`
        : kind === "replace"
          ? `In ${workspaceLabel}, when Party quota is exhausted for ${period ? duration(period) : "an unknown duration"} and a replacement is available, switch Party to one of these exact routes. The Angel stays unchanged.`
          : `In ${workspaceLabel}, when Party quota is exhausted for ${period ? duration(period) : "an unknown duration"}, apply only the exact actions listed below. The Angel stays unchanged.`}
    </p>
    <ul className="pol-routes">
      {terms.actions.map((x, idx) => (
        <li className="pol-route-item" key={`${x.id}:${String(x.value)}:${idx}`}>
          {kind === "ask"
            ? `${FALLBACK_ACTION_ID} = "${FALLBACK_ASK_VALUE}" (Ask me)`
            : String(x.value)}
        </li>
      ))}
    </ul>
    <div className="pol-facts">
      <div className="pol-fact">Action cap: {terms.maxActions}</div>
      <div className="pol-fact">Budget: {terms.budget.changes} changes · $0</div>
      <div className="pol-fact">Cooldown: {duration(terms.cooldownMs)}</div>
      <div className="pol-fact">Duration: {duration(terms.durationMs)}</div>
      <div className="pol-fact">Recovery window: {rec ? duration(rec) : "Not set"}</div>
      {accounts.length > 0 && <div className="pol-fact">Account route: {accounts.join(", ")}</div>}
    </div>
  </>
}

function PolicyCard({
  policy,
  workspaceName,
  conflicts,
  connected,
  isBusy,
  highlighted,
  onEdit,
  onOpenReview,
  onPause,
  onRevoke,
}: {
  policy: PolicyView
  workspaceName: string
  conflicts: readonly string[]
  connected: boolean
  isBusy: boolean
  highlighted: boolean
  onEdit: (policy: PolicyView) => void
  onOpenReview: (policy: PolicyView) => void
  onPause: (policy: PolicyView) => void
  onRevoke: (policy: PolicyView) => void
}) {
  const { status, remaining, terms, evidence } = policy
  const active = status === "active"
  const { totalReserved, pendingReconciliation, uncertain } = reservationSummary(policy)
  const title = policyTitle(terms)
  const staleReview = status === "reviewed" && (!policy.review || policy.review.revision !== policy.revision)
  const usedRatio = terms.maxActions > 0 ? Math.min(1, Math.max(0, 1 - remaining.actions / terms.maxActions)) : 0
  return <Plate as="article" className="pol-card" tone={active ? "run" : conflicts.length || staleReview || highlighted ? "you" : "calm"}
    data-policy-id={policy.id} data-policy-status={status} data-policy-kind={policyKind(terms)}
    data-policy-highlight={highlighted ? "true" : undefined}>
    <div className="pol-card-head">
      <h3 className="pol-card-title">{title} · {policy.id.slice(0, 8)}</h3>
      <div className="pol-card-badges">
        <Tag tone={active ? "run" : status === "reviewed" ? "you" : "calm"}>
          {status.charAt(0).toUpperCase() + status.slice(1)}
        </Tag>
        {pendingReconciliation > 0 && <Tag tone="you">Pending {pendingReconciliation}</Tag>}
        {conflicts.length > 0 && <Tag tone="you">Conflict</Tag>}
      </div>
    </div>
    {status !== "revoked" && <div className="pol-stop-bar" data-active={active}>
      {active && <Button kind="quiet" disabled={!connected || isBusy} onClick={() => onPause(policy)}>Pause</Button>}
      <Button kind="danger" confirmLabel="Confirm revoke" disabled={!connected || isBusy} onClick={() => onRevoke(policy)}>Revoke</Button>
    </div>}
    {staleReview && (
      <p className="pol-notice" data-tone="you" role="alert">
        Stale review. Open Review terms to inspect the latest revision before authorizing.
      </p>
    )}
    {pendingReconciliation > 0 && (
      <p className="pol-notice" data-tone="you" role="status">
        Pending reconciliation: {pendingReconciliation}{uncertain > 0 ? ` (${uncertain} uncertain)` : ""}. Wait for verified settlement before retrying.
      </p>
    )}
    {conflicts.map(note => (
      <p className="pol-notice" data-tone="you" role="alert" key={note}>{note}</p>
    ))}
    <div className="pol-meter-box">
      <Meter value={usedRatio} tone="run" label="Actions used" ariaLabel="Actions used" size="sm" />
      <div className="pol-meter-meta">
        <span>Remaining: {remaining.actions} actions · {remaining.changes} changes · $0</span>
        <span>Reserved: {totalReserved}{pendingReconciliation > 0 ? ` (${pendingReconciliation} pending)` : ""}</span>
      </div>
    </div>
    <p className="pol-card-sub">
      Revision {policy.revision}
      {policy.authorizedAt ? " · Authorized " + date(policy.authorizedAt) : " · Not authorized"}
      {policy.expiresAt ? " · Expires " + date(policy.expiresAt) : ""}
      {policy.nextAllowedAt ? " · Cooldown ends " + date(policy.nextAllowedAt) : ""}
    </p>
    {evidence ? <Evidence value={evidence} /> : <p className="pol-card-sub">No evidence recorded yet.</p>}
    <Terms terms={terms} workspaceName={workspaceName} />
    {status !== "revoked" && <div className="pol-actions">
      {!active && <Button kind="you" disabled={!connected || isBusy} onClick={() => onOpenReview(policy)}>Review terms</Button>}
      <Button kind="quiet" disabled={isBusy} onClick={() => onEdit(policy)}>Edit policy</Button>
    </div>}
  </Plate>
}

function PolicyReviewSheet({
  policy,
  review,
  workspaceName,
  conflicts,
  connected,
  busy,
  onClose,
  onAuthorize,
}: {
  policy: PolicyView
  review: PolicyReview
  workspaceName: string
  conflicts: readonly string[]
  connected: boolean
  busy: boolean
  onClose: () => void
  onAuthorize: (review: PolicyReview) => void
}) {
  const [acked, setAcked] = useState(false)
  const stale = policy.status !== "reviewed" || policy.revision !== review.revision || policy.review?.id !== review.id
  const kind = policyKind(review.terms)
  const title = kind === "ask" ? "Review Ask me fallback" : kind === "replace" ? "Review Party fallback" : "Review standing policy"
  return <Sheet open onClose={onClose} title={title} tone="you"
    subtitle={`Revision ${review.revision} · Reviewed ${date(review.at)}`}
    footer={<div className="pol-actions">
      <Button kind="quiet" onClick={onClose}>Close</Button>
      <Button kind="you" disabled={!acked || stale || !connected || busy} onClick={() => onAuthorize(review)}>
        Authorize policy
      </Button>
    </div>}>
    <div className="pol-review-body" data-policy-review={review.id} data-policy-stale={stale ? "true" : undefined}>
      {stale && (
        <p className="pol-notice" data-tone="bad" role="alert">
          Stale review. This policy changed after review. Close this sheet and review the latest terms again.
        </p>
      )}
      {!connected && (
        <p className="pol-notice" data-tone="bad" role="alert">
          Disconnected. Reconnect before authorizing this policy.
        </p>
      )}
      {conflicts.map(note => (
        <p className="pol-notice" data-tone="you" role="alert" key={note}>{note}</p>
      ))}
      <Terms terms={review.terms} workspaceName={workspaceName} />
      <p className="pol-history-reason">
        Duration starts when you authorize. Within these limits, {kind === "ask" ? "workspace fallback can switch to Ask me" : "Party can change"} without another prompt.
        Previous reservations still count. Pause or revoke to stop future changes.
      </p>
      <label className="pol-ack">
        <input type="checkbox" checked={acked} disabled={stale || !connected || busy} onChange={e => setAcked(e.target.checked)} />
        <span>I reviewed these exact terms, limits, budget and duration.</span>
      </label>
    </div>
  </Sheet>
}

function PolicyEditor({
  form,
  workspaces,
  routes,
  currentFallback,
  editingActive,
  restoredDraft,
  connected,
  saving,
  onChange,
  onSave,
  onCancel,
}: {
  form: PolicyDraftForm
  workspaces: readonly { id: string; name: string }[]
  routes: readonly string[]
  currentFallback?: string | null
  editingActive: boolean
  restoredDraft: boolean
  connected: boolean
  saving: boolean
  onChange: (next: PolicyDraftForm) => void
  onSave: () => void
  onCancel: () => void
}) {
  const [showMissing, setShowMissing] = useState(false)
  const missing = useMemo(() => validateDraftForm(form, routes), [form, routes])
  const update = <K extends keyof PolicyDraftForm>(key: K, value: PolicyDraftForm[K]) => {
    onChange({ ...form, [key]: value })
  }
  const setKind = (kind: PolicyChoiceKind) => {
    if (kind === form.kind) return
    onChange({ ...form, kind })
  }
  const toggleRoute = (routeId: string) => {
    const exists = form.selectedRouteIds.includes(routeId)
    update("selectedRouteIds", exists ? form.selectedRouteIds.filter(id => id !== routeId) : [...form.selectedRouteIds, routeId])
  }
  const changedKind = form.originalKind && form.originalKind !== form.kind

  return (
    <Plate as="section" tone={editingActive ? "you" : "calm"} cut="sm" className="pol-form" aria-label="Policy draft editor">
      <div className="pol-card-head">
        <div className="pol-card-titles">
          <h3 className="pol-card-title">{form.policyId ? "Edit policy draft" : "New standing policy draft"}</h3>
          <p className="pol-card-sub">Nothing is authorized or enabled by default. Fill every term explicitly before reviewing.</p>
        </div>
      </div>

      {restoredDraft && (
        <p className="pol-notice" data-tone="you" role="status">
          Unsaved draft restored. Review your entries before saving.
        </p>
      )}
      {!connected && (
        <p className="pol-notice" data-tone="bad" role="alert">
          Disconnected. Your unsaved draft is kept locally; reconnect to save it.
        </p>
      )}
      {editingActive && (
        <p className="pol-notice" data-tone="you" role="alert">
          Saving stops existing authority immediately until you review and authorize the new terms.
        </p>
      )}
      {changedKind && (
        <p className="pol-notice" data-tone="you" role="alert">
          Switching the policy choice creates a different exact action. You must review and authorize the new terms again.
        </p>
      )}

      <div className="pol-field">
        <label>Policy choice</label>
        <div className="pol-choice-grid" role="radiogroup" aria-label="Policy choice">
          <label className="pol-choice" data-selected={form.kind === "replace" ? "true" : undefined} data-policy-choice="replace">
            <input
              type="radio"
              name="pol-kind"
              value="replace"
              checked={form.kind === "replace"}
              onChange={() => setKind("replace")}
            />
            <span className="pol-choice-body">
              <span className="pol-choice-title">Party replacement</span>
              <span className="pol-choice-meta">
                Switch Party to an allowed available model route after sustained quota exhaustion. Angel unchanged.
              </span>
            </span>
          </label>
          <label className="pol-choice" data-selected={form.kind === "ask" ? "true" : undefined} data-policy-choice="ask">
            <input
              type="radio"
              name="pol-kind"
              value="ask"
              checked={form.kind === "ask"}
              onChange={() => setKind("ask")}
            />
            <span className="pol-choice-body">
              <span className="pol-choice-title">Ask me fallback</span>
              <span className="pol-choice-meta">
                Set workspace fallback to Ask me after sustained exhaustion so Ichor waits for you instead of switching.
                {currentFallback === "ask" ? " Already set to Ask me." : ""}
              </span>
            </span>
          </label>
        </div>
      </div>

      <div className="pol-form-grid">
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
          <label htmlFor="pol-sustained">Party quota exhausted (minutes)</label>
          <input
            id="pol-sustained"
            type="number"
            inputMode="decimal"
            min="0"
            step="any"
            value={form.sustainedMinutes}
            placeholder="e.g. 15"
            onChange={e => update("sustainedMinutes", e.target.value)}
          />
        </div>

        <div className="pol-field">
          <label htmlFor="pol-recovery">Recovery window (minutes, optional)</label>
          <input
            id="pol-recovery"
            type="number"
            inputMode="decimal"
            min="0"
            step="any"
            value={form.recoveryMinutes}
            placeholder="Optional, e.g. 30"
            onChange={e => update("recoveryMinutes", e.target.value)}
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
          <label htmlFor="pol-budget">Change budget ($0 spending)</label>
          <input
            id="pol-budget"
            type="number"
            inputMode="decimal"
            min="0"
            step="1"
            value={form.budgetLimit}
            placeholder="e.g. 10"
            onChange={e => update("budgetLimit", e.target.value)}
          />
        </div>

        <div className="pol-field">
          <label htmlFor="pol-cooldown">Cooldown (minutes)</label>
          <input
            id="pol-cooldown"
            type="number"
            inputMode="decimal"
            min="0"
            step="any"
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
            min="0"
            step="any"
            value={form.durationHours}
            placeholder="e.g. 24"
            onChange={e => update("durationHours", e.target.value)}
          />
        </div>
      </div>

      {form.kind === "replace" ? (
        <div className="pol-field">
          <label>Allowed Party routes · replacement must be available. The Angel stays unchanged.</label>
          {routes.length === 0 && !form.selectedRouteIds.length ? (
            <p className="pol-notice" data-policy-unavailable="routes">
              No permitted Party alternatives are available right now. Allow an alternative in Models first, or choose Ask me fallback.
            </p>
          ) : (
            <div className="pol-route-picks" role="group" aria-label="Allowed Party routes">
              {[...new Set([...routes, ...form.selectedRouteIds])].map(route => {
                const checked = form.selectedRouteIds.includes(route)
                const permitted = routes.includes(route)
                const account = routeAccount(route)
                return (
                  <label key={route} className="pol-route-pick" data-selected={checked ? "true" : undefined}>
                    <input
                      type="checkbox"
                      checked={checked}
                      disabled={!permitted && !checked}
                      onChange={() => toggleRoute(route)}
                    />
                    <span className="pol-route-pick-body">
                      <span className="pol-route-pick-name">{route}</span>
                      <span className="pol-route-pick-meta">
                        {permitted
                          ? `Permitted${account ? ` · ${account}` : ""}`
                          : "No longer a permitted replacement"}
                      </span>
                    </span>
                  </label>
                )
              })}
            </div>
          )}
        </div>
      ) : (
        <div className="pol-field">
          <label>Resulting value</label>
          <p className="pol-route-item" data-policy-ask-target="">
            {FALLBACK_ACTION_ID} = "{FALLBACK_ASK_VALUE}" (Ask me)
          </p>
        </div>
      )}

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

type HistoryRow = PolicyHistory & { policy: PolicyView; index: number }

function PolicyHistoryList({
  history,
  connected,
  busy,
  onUndo,
}: {
  history: HistoryRow[]
  connected: boolean
  busy: boolean
  onUndo: (entry: HistoryRow) => void
}) {
  if (!history.length) return <Empty title="No policy history yet" text="Drafts, reviews, authorizations and changes appear here." scene="no-quests" />
  return <div className="pol-history-list">
    <p className="pol-card-sub">
      Undo is conflict-safe: if a newer change replaced the setting, reversal is blocked and the history stays intact.
    </p>
    {history.map(entry => {
      const resultTone = entry.result === "verified" ? "done"
        : entry.result === "conflicted" ? "bad"
        : entry.result === "uncertain" || entry.result === "pending" ? "you"
        : "calm"
      const canUndo = entry.action === "settle" && entry.result === "verified" && Boolean(entry.operationId)
      return <Plate key={entry.policy.id + ":" + entry.index} as="article" className="pol-history-card"
        data-policy-history={entry.action} data-policy-result={entry.result ?? undefined}>
        <div className="pol-card-head">
          <h4 className="pol-history-title">{policyTitle(entry.policy.terms)} · {entry.policy.id.slice(0, 8)} · {entry.action}</h4>
          {entry.result && <Tag tone={resultTone}>{entry.result}</Tag>}
        </div>
        <p className="pol-history-meta">{date(entry.at)} · Revision {entry.revision}</p>
        {entry.evidence && <Evidence value={entry.evidence} />}
        {entry.change && <p className="pol-history-reason">Requested change: {formatPolicyChange(entry.change)}</p>}
        {entry.result === "conflicted" && (
          <p className="pol-notice" data-tone="bad">
            Conflict recorded. A newer change blocked this action; no settings were overwritten.
          </p>
        )}
        {entry.result === "uncertain" && (
          <p className="pol-notice" data-tone="you">
            Outcome uncertain. Waiting for reconciliation before any retry.
          </p>
        )}
        {canUndo && (
          <div className="pol-history-actions">
            <Button kind="quiet" disabled={!connected || busy} onClick={() => onUndo(entry)}>Undo</Button>
          </div>
        )}
      </Plate>
    })}
  </div>
}

export function PoliciesPanel({ projectId, projectName }: { projectId: string; projectName?: string }) {
  const { me, workspace } = useLiveSlice(s => ({ me: s.me, workspace: s.project.find(p => p.id === projectId) }))
  if (me?.role !== "owner" || !workspace || workspace.archived) return null
  return <WorkspacePolicies
    key={JSON.stringify([me.id, projectId])}
    actorId={me.id}
    project={projectId}
    name={projectName ?? workspace.name}
    routes={replacements(workspace.models.party, workspace.allowed?.party)}
    currentFallback={workspace.fallback ?? null}
  />
}

function WorkspacePolicies({ actorId, project, name, routes, currentFallback }: {
  actorId: string
  project: string
  name: string
  routes: string[]
  currentFallback: string | null
}) {
  const { views, connected, busy, error, send, review, closeReview } = usePolicies(actorId, project)
  const initialDraft = useMemo(() => loadSavedDraft(actorId, project), [actorId, project])
  const [section, setSection] = useState(initialDraft ? "editor" : "policies")
  const [draft, setDraftState] = useState<PolicyDraftForm | undefined>(initialDraft)
  const [restoredDraft, setRestoredDraft] = useState(Boolean(initialDraft))
  const targetPolicyId = useMemo(() => linkedPolicyId(), [])
  const conflicts = useMemo(() => detectConflicts(views), [views])

  useEffect(() => {
    if (!targetPolicyId || !connected) return
    const el = document.querySelector(`[data-policy-id="${targetPolicyId}"]`)
    if (el && "scrollIntoView" in el) el.scrollIntoView({ block: "center", behavior: "instant" })
  }, [targetPolicyId, connected, views.length])

  const setDraft = (next: PolicyDraftForm) => {
    setDraftState(next)
    setRestoredDraft(false)
    saveDraftToStorage(actorId, project, next)
  }

  const clearDraft = () => {
    setDraftState(undefined)
    setRestoredDraft(false)
    clearSavedDraft(actorId, project)
  }

  const history = views.flatMap(policy => policy.history.map((entry, index) => ({ ...entry, policy, index })))
    .sort((a, b) => b.at - a.at || b.index - a.index)
  const request = () => ({ project, requestId: crypto.randomUUID() })
  const existing = (p: PolicyView) => ({ ...request(), id: p.id, revision: p.revision })
  const refresh = () => send({ ...request(), action: "inspect" })
  const startEdit = (p: PolicyView) => {
    setDraft(emptyDraftForm(p))
    setSection("editor")
  }
  const startNewDraft = () => {
    setDraft(emptyDraftForm())
    setSection("editor")
  }
  const cancel = () => {
    clearDraft()
    setSection("policies")
  }
  const saveDraft = () => {
    if (!draft || draft.workspaceId !== project || validateDraftForm(draft, routes).length) return
    const terms = buildPolicyTerms(draft)
    if (draft.policyId && draft.expectedRevision) {
      send({ ...request(), action: "edit", id: draft.policyId, revision: draft.expectedRevision, terms }, cancel)
    } else send({ ...request(), action: "draft", terms }, cancel)
  }
  const openReview = (p: PolicyView) => send({ ...existing(p), action: "review" })
  const authorize = (terms: PolicyReview) => {
    if (review?.review === terms) send({ ...existing(review), action: "authorize", reviewId: terms.id })
  }
  const pause = (p: PolicyView) => send({ ...existing(p), action: "pause" })
  const revoke = (p: PolicyView) => send({ ...existing(p), action: "revoke" })
  const undo = (entry: HistoryRow) => {
    if (entry.operationId) send({ ...existing(entry.policy), action: "undo", operationId: entry.operationId })
  }
  return <div className="pol-root" data-policy-panel="" data-project={project}>
    <div className="pol-bar">
      <div className="pol-bar-status" role="status">
        <Tag tone={connected ? "done" : "calm"}>{connected ? "Connected" : busy ? "Connecting…" : "Disconnected"}</Tag>
        <span>{views.filter(v => v.status === "active").length} active · {name}</span>
      </div>
      <div className="pol-bar-actions">
        <Button kind="quiet" disabled={busy} onClick={refresh}>Refresh</Button>
        {!draft && <Button kind="main" disabled={!connected || busy} onClick={startNewDraft}>New draft</Button>}
      </div>
    </div>
    {error && <p className="pol-notice" data-tone="bad" role="alert">{error}</p>}
    <Tabs label="Standing policies sections" value={section} onChange={setSection} items={[
      { id: "policies", label: "Policies", count: views.length },
      { id: "editor", label: "Draft" },
      { id: "history", label: "History", count: history.length },
    ]} />
    {section === "policies" && connected && (views.length ? <div className="pol-list">
      {views.map(policy => <PolicyCard key={policy.id} policy={policy} workspaceName={name}
        conflicts={conflicts.get(policy.id) ?? []} connected={connected} isBusy={busy}
        highlighted={policy.id === targetPolicyId}
        onEdit={startEdit} onOpenReview={openReview} onPause={pause} onRevoke={revoke} />)}
    </div> : <Empty title="No standing policies enabled" text="Nothing runs automatically by default." scene="no-quests" />)}
    {section === "editor" && <PolicyEditor form={draft ?? emptyDraftForm()} workspaces={[{ id: project, name }]} routes={routes}
      currentFallback={currentFallback}
      editingActive={views.some(p => p.id === draft?.policyId && p.status === "active")}
      restoredDraft={restoredDraft}
      connected={connected} saving={busy} onChange={setDraft} onSave={saveDraft} onCancel={cancel} />}
    {section === "history" && <PolicyHistoryList history={history} connected={connected} busy={busy} onUndo={undo} />}
    {review?.review && <PolicyReviewSheet key={review.review.id} policy={review} review={review.review}
      workspaceName={name} conflicts={conflicts.get(review.id) ?? []}
      connected={connected} busy={busy} onClose={closeReview} onAuthorize={authorize} />}
  </div>
}
