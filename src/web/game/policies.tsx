import { useMemo, useState } from "react"
import type { PolicyEvidence, PolicyHistory, PolicyReview, PolicyTerms, PolicyView } from "../../policy-protocol.ts"
import { Icon } from "../icons.tsx"
import { useLiveSlice } from "../live.ts"
import { usePolicies } from "../policy-channel.ts"
import { injectStyleOnce } from "../style-once.ts"
import { Button, Empty, Meter, Plate, Sheet, Tag, Tabs } from "./kit.tsx"
import {
  buildPolicyTerms, duration, emptyDraftForm, replacements, sustained, validateDraftForm, type PolicyDraftForm,
} from "./policy-model.ts"
import policiesCss from "./policies.css" with { type: "text" }

injectStyleOnce("policies", policiesCss)

const date = (at: number) => new Date(at).toLocaleString()

function Evidence({ value }: { value: PolicyEvidence }) {
  return <p className="pol-history-reason">
    {value.model} exhausted since {date(value.exhaustedSince)}. {value.replacement} available at {date(value.observedAt)}.
  </p>
}

function Terms({ terms }: { terms: PolicyTerms }) {
  const period = sustained(terms)
  return <>
    <p className="pol-history-reason">
      In {terms.project}, when Party quota is exhausted for {period ? duration(period) : "an unknown duration"}
      {" "}and a replacement is available, switch Party to one of these exact routes. The Angel stays unchanged.
    </p>
    <ul className="pol-routes">
      {terms.actions.map(x => <li className="pol-route-item" key={String(x.value)}>{String(x.value)}</li>)}
    </ul>
    <div className="pol-facts">
      <div className="pol-fact">Action cap: {terms.maxActions}</div>
      <div className="pol-fact">Budget: {terms.budget.changes} changes · $0</div>
      <div className="pol-fact">Cooldown: {duration(terms.cooldownMs)}</div>
      <div className="pol-fact">Duration: {duration(terms.durationMs)}</div>
    </div>
  </>
}

function PolicyCard({ policy, connected, isBusy, onEdit, onOpenReview, onPause, onRevoke }: {
  policy: PolicyView
  connected: boolean
  isBusy: boolean
  onEdit: (policy: PolicyView) => void
  onOpenReview: (policy: PolicyView) => void
  onPause: (policy: PolicyView) => void
  onRevoke: (policy: PolicyView) => void
}) {
  const { status, remaining, terms, history, evidence } = policy
  const active = status === "active"
  const reserved = history.filter(h => h.action === "reserve").length
  return <Plate as="article" className="pol-card" tone={active ? "run" : "calm"}
    data-policy-id={policy.id} data-policy-status={status}>
    <div className="pol-card-head">
      <h3 className="pol-card-title">Party fallback · {policy.id.slice(0, 8)}</h3>
      <Tag tone={active ? "run" : "calm"}>{status.charAt(0).toUpperCase() + status.slice(1)}</Tag>
    </div>
    {status !== "revoked" && <div className="pol-stop-bar" data-active={active}>
      {active && <Button kind="quiet" disabled={!connected || isBusy} onClick={() => onPause(policy)}>Pause</Button>}
      <Button kind="danger" confirmLabel="Confirm revoke" disabled={!connected || isBusy} onClick={() => onRevoke(policy)}>Revoke</Button>
    </div>}
    <div className="pol-meter-box">
      <Meter value={1 - remaining.actions / terms.maxActions} tone="run" label="Actions used" ariaLabel="Actions used" size="sm" />
      <div className="pol-meter-meta">
        <span>Remaining: {remaining.actions} actions · {remaining.changes} changes</span>
        <span>Reserved: {reserved}</span>
      </div>
    </div>
    <p className="pol-card-sub">
      Revision {policy.revision}
      {policy.authorizedAt && " · Authorized " + date(policy.authorizedAt)}
      {policy.expiresAt && " · Expires " + date(policy.expiresAt)}
      {policy.nextAllowedAt && " · Cooldown ends " + date(policy.nextAllowedAt)}
    </p>
    {evidence ? <Evidence value={evidence} /> : <p className="pol-card-sub">No evidence recorded yet.</p>}
    <Terms terms={terms} />
    {status !== "revoked" && <div className="pol-actions">
      {!active && <Button kind="you" disabled={!connected || isBusy} onClick={() => onOpenReview(policy)}>Review terms</Button>}
      <Button kind="quiet" disabled={isBusy} onClick={() => onEdit(policy)}>Edit policy</Button>
    </div>}
  </Plate>
}

function PolicyReviewSheet({ review, onClose, onAuthorize }: {
  review: PolicyReview
  onClose: () => void
  onAuthorize: (review: PolicyReview) => void
}) {
  const [acked, setAcked] = useState(false)
  return <Sheet open onClose={onClose} title="Review Party fallback" tone="you"
    subtitle={`Revision ${review.revision} · Reviewed ${date(review.at)}`}
    footer={<div className="pol-actions">
      <Button kind="quiet" onClick={onClose}>Close</Button>
      <Button kind="you" disabled={!acked} onClick={() => onAuthorize(review)}>Authorize policy</Button>
    </div>}>
    <div className="pol-review-body" data-policy-review={review.id}>
      <Terms terms={review.terms} />
      <p className="pol-history-reason">
        Duration starts when you authorize. Within these limits, Party can change without another prompt.
        Previous reservations still count. Pause or revoke to stop future changes.
      </p>
      <label className="pol-ack">
        <input type="checkbox" checked={acked} onChange={e => setAcked(e.target.checked)} />
        <span>I reviewed these exact terms, limits, budget and duration.</span>
      </label>
    </div>
  </Sheet>
}

function PolicyEditor({
  form,
  workspaces,
  routes,
  editingActive,
  connected,
  saving,
  onChange,
  onSave,
  onCancel,
}: {
  form: PolicyDraftForm
  workspaces: readonly { id: string; name: string }[]
  routes: readonly string[]
  editingActive: boolean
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
          Saving stops existing authority immediately until you review and authorize the new terms.
        </p>
      )}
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

      <div className="pol-field">
        <label>Allowed Party routes · replacement must be available. The Angel stays unchanged.</label>
        {routes.length === 0 && !form.selectedRouteIds.length ? (
          <p className="pol-notice">Allow a Party alternative in Models first.</p>
        ) : (
          <div className="pol-route-picks" role="group" aria-label="Allowed Party routes">
            {[...new Set([...routes, ...form.selectedRouteIds])].map(route => {
              const checked = form.selectedRouteIds.includes(route)
              return (
                <label key={route} className="pol-route-pick" data-selected={checked ? "true" : undefined}>
                  <input
                    type="checkbox"
                    checked={checked}
                    disabled={!routes.includes(route) && !checked}
                    onChange={() => toggleRoute(route)}
                  />
                  <span className="pol-route-pick-body">
                    <span className="pol-route-pick-name">{route}</span>
                    <span className="pol-route-pick-meta">
                      {routes.includes(route) ? "Permitted" : "No longer a permitted replacement"}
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

type HistoryRow = PolicyHistory & { policy: PolicyView; index: number }

function PolicyHistoryList({ history, busy, onUndo }: {
  history: HistoryRow[]
  busy: boolean
  onUndo: (entry: HistoryRow) => void
}) {
  if (!history.length) return <p>No policy history yet.</p>
  return <div className="pol-history-list">
    {history.map(entry => <Plate key={entry.policy.id + ":" + entry.index} as="article" className="pol-history-card"
      data-policy-history={entry.action}>
      <h4 className="pol-history-title">Party fallback · {entry.policy.id.slice(0, 8)} · {entry.action}</h4>
      <p className="pol-history-meta">{date(entry.at)} · Revision {entry.revision}{entry.result && " · " + entry.result}</p>
      {entry.evidence && <Evidence value={entry.evidence} />}
      {entry.change && <p className="pol-history-reason">Requested Party route: {String(entry.change.value)}</p>}
      {entry.action === "settle" && entry.result === "verified" && entry.operationId &&
        <Button kind="quiet" disabled={busy} onClick={() => onUndo(entry)}>Undo</Button>}
    </Plate>)}
  </div>
}

export function PoliciesPanel({ projectId, projectName }: { projectId: string; projectName?: string }) {
  const { me, workspace } = useLiveSlice(s => ({ me: s.me, workspace: s.project.find(p => p.id === projectId) }))
  if (me?.role !== "owner" || !workspace || workspace.archived) return null
  return <WorkspacePolicies key={JSON.stringify([me.id, projectId])} actorId={me.id} project={projectId}
    name={projectName ?? workspace.name} routes={replacements(workspace.models.party, workspace.allowed?.party)} />
}

function WorkspacePolicies({ actorId, project, name, routes }: {
  actorId: string; project: string; name: string; routes: string[]
}) {
  const { views, connected, busy, error, send, review, closeReview } = usePolicies(actorId, project)
  const [section, setSection] = useState("policies")
  const [draft, setDraft] = useState<PolicyDraftForm>()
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
    setDraft(undefined)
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
      {views.map(policy => <PolicyCard key={policy.id} policy={policy} connected={connected} isBusy={busy}
        onEdit={startEdit} onOpenReview={openReview} onPause={pause} onRevoke={revoke} />)}
    </div> : <Empty title="No standing policies enabled" text="Nothing runs automatically by default." scene="no-quests" />)}
    {section === "editor" && <PolicyEditor form={draft ?? emptyDraftForm()} workspaces={[{ id: project, name }]} routes={routes}
      editingActive={views.some(p => p.id === draft?.policyId && p.status === "active")}
      connected={connected} saving={busy} onChange={setDraft} onSave={saveDraft} onCancel={cancel} />}
    {section === "history" && <PolicyHistoryList history={history} busy={busy} onUndo={undo} />}
    {review?.review && <PolicyReviewSheet key={review.review.id} review={review.review} onClose={closeReview} onAuthorize={authorize} />}
  </div>
}
