/** Per-model voice delivery settings: Automatic, Transcript only, or Audio without transcription, keyed by splitModel(model).key. */
import { useId, useMemo, useState } from "react"
import type { ModelReport, ModelStats } from "../model-history.ts"
import { label, splitModel } from "../model-words.ts"
import type { Project, Tier } from "../types.ts"
import { voiceDeliveryFor, type VoiceDeliveryMode } from "../voice-delivery.ts"
import { ProviderLogo } from "./brand/provider-logo.tsx"
import { Button } from "./game/kit.tsx"
import { change, type Answer } from "./live.ts"
import { ModelPick, type CatalogModel, type ModelsHook } from "./models.tsx"
import { Own, Section } from "./settings/row.tsx"
import type { Named } from "./settings/tab.ts"
import { injectStyleOnce } from "./style-once.ts"
import voiceDeliveryCss from "./voice-delivery-settings.css" with { type: "text" }

injectStyleOnce("voice-delivery-settings", voiceDeliveryCss)

export type { VoiceDeliveryMode }
export type VoiceDeliveryOrder = { id: string; voiceDelivery: { model: string; mode: VoiceDeliveryMode } }

const TIER_LABELS: readonly [Tier, string][] = [
  ["god", "God"],
  ["leader", "Leader"],
  ["party", "Party"],
  ["judge", "Angel"],
  ["helper", "Helpers"],
]

export type VoiceRouteOption = {
  key: string
  label: string
  provider: string
  mode: VoiceDeliveryMode
  inCatalog: boolean
  usedIn: string[]
  stored: boolean
}

/** Collects and deduplicates distinct model routes by splitModel(model).key while distinguishing providers. */
export function voiceRouteOptions(
  p: Pick<Project, "models" | "allowed" | "voiceDelivery">,
  catalog: readonly CatalogModel[] = [],
): VoiceRouteOption[] {
  const map = new Map<string, { raw: string; usedIn: Set<string>; inCatalog: boolean; stored: boolean }>()
  const ensure = (raw: string) => {
    const { key } = splitModel(raw)
    if (!key) return undefined
    let entry = map.get(key)
    if (!entry) {
      entry = { raw: key, usedIn: new Set<string>(), inCatalog: false, stored: false }
      map.set(key, entry)
    }
    return entry
  }

  for (const [tier, name] of TIER_LABELS) {
    const selected = p.models[tier]
    if (selected) ensure(selected)?.usedIn.add(name)
    for (const alt of p.allowed?.[tier] ?? []) {
      if (alt) ensure(alt)?.usedIn.add(`${name} alternative`)
    }
  }
  for (const key of Object.keys(p.voiceDelivery ?? {})) {
    const entry = ensure(key)
    if (entry) entry.stored = true
  }
  for (const item of catalog) {
    const entry = ensure(item.key)
    if (entry) entry.inCatalog = true
  }

  const out: VoiceRouteOption[] = []
  for (const [key, entry] of map) {
    const { provider } = splitModel(key)
    out.push({
      key,
      label: label(key, catalog) || key,
      provider,
      mode: voiceDeliveryFor(p, key),
      inCatalog: catalog.length === 0 ? true : entry.inCatalog,
      usedIn: [...entry.usedIn],
      stored: entry.stored,
    })
  }
  out.sort((a, b) => {
    if (a.stored !== b.stored) return a.stored ? -1 : 1
    if ((a.usedIn.length > 0) !== (b.usedIn.length > 0)) return a.usedIn.length > 0 ? -1 : 1
    return a.label.localeCompare(b.label) || a.key.localeCompare(b.key)
  })
  return out
}

function defaultRoute(p: Pick<Project, "models" | "allowed" | "voiceDelivery">, routes: readonly VoiceRouteOption[]): string {
  const godKey = splitModel(p.models.god).key
  if (godKey && routes.some(r => r.key === godKey)) return godKey
  return routes[0]?.key ?? ""
}

function modeText(mode: VoiceDeliveryMode): string {
  if (mode === "transcript") return "Transcript only"
  if (mode === "audio") return "Audio without transcription"
  return "Automatic"
}

export function VoiceDeliverySettings({
  p,
  item,
  catalog,
  history,
  report,
  save = (x: VoiceDeliveryOrder) => change("project", x),
  initialRoute,
}: {
  p: Project
  item: Named
  catalog?: ModelsHook
  history?: Record<string, ModelStats>
  report?: ModelReport
  /** Optional override for isolated control tests. */
  save?: (x: VoiceDeliveryOrder) => Answer | Promise<Answer>
  /** Optional initial route key for tests. */
  initialRoute?: string
}) {
  const selectId = useId()
  const radioName = useId()
  const catModels = catalog?.models ?? []

  const routes = useMemo(() => voiceRouteOptions(p, catModels), [p, catModels])
  const [selectedKey, setSelectedKey] = useState<string>(() => {
    const init = initialRoute ? splitModel(initialRoute).key : ""
    return init || defaultRoute(p, routes)
  })
  const [extraRoutes, setExtraRoutes] = useState<string[]>([])
  const [pendingByKey, setPendingByKey] = useState<Record<string, VoiceDeliveryMode>>({})
  const [savedByKey, setSavedByKey] = useState<Record<string, string>>({})
  const [errorByKey, setErrorByKey] = useState<Record<string, { mode: VoiceDeliveryMode; why: string }>>({})

  const allRoutes = useMemo(() => {
    const seen = new Set(routes.map(r => r.key))
    const extras: VoiceRouteOption[] = []
    for (const key of extraRoutes) {
      if (!key || seen.has(key)) continue
      seen.add(key)
      extras.push({
        key,
        label: label(key, catModels) || key,
        provider: splitModel(key).provider,
        mode: voiceDeliveryFor(p, key),
        inCatalog: catModels.length === 0 ? true : catModels.some(m => splitModel(m.key).key === key),
        usedIn: [],
        stored: Object.hasOwn(p.voiceDelivery ?? {}, key),
      })
    }
    return [...routes, ...extras]
  }, [routes, extraRoutes, catModels, p])

  const activeKey = selectedKey && allRoutes.some(r => r.key === selectedKey)
    ? selectedKey
    : defaultRoute(p, allRoutes)
  const activeRoute = allRoutes.find(r => r.key === activeKey)
  const storedValue = activeKey ? p.voiceDelivery?.[activeKey] : undefined
  const hasOverride = storedValue !== undefined
  const effectiveMode = activeKey ? voiceDeliveryFor(p, activeKey) : "automatic"
  const pendingMode = activeKey ? pendingByKey[activeKey] : undefined
  const savedMessage = activeKey ? savedByKey[activeKey] : undefined
  const error = activeKey ? errorByKey[activeKey] : undefined
  const storedOverrides = useMemo(() => allRoutes.filter(r => r.stored), [allRoutes])

  const rowState = pendingMode ? "saving" : error ? "wrong" : savedMessage ? "saved" : "still"

  const pickRoute = (raw: string) => {
    const { key } = splitModel(raw)
    if (!key) return
    if (!routes.some(r => r.key === key)) {
      setExtraRoutes(prev => prev.includes(key) ? prev : [...prev, key])
    }
    setSelectedKey(key)
  }

  const submit = async (routeKey: string, mode: VoiceDeliveryMode) => {
    const key = splitModel(routeKey).key
    if (!key || pendingByKey[key]) return
    setPendingByKey(prev => ({ ...prev, [key]: mode }))
    setSavedByKey(prev => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })
    setErrorByKey(prev => {
      if (!(key in prev)) return prev
      const next = { ...prev }
      delete next[key]
      return next
    })

    let answer: Answer
    try {
      answer = await save({ id: p.id, voiceDelivery: { model: key, mode } })
    } catch {
      answer = { ok: false, why: "That did not work." }
    }

    setPendingByKey(prev => {
      const next = { ...prev }
      delete next[key]
      return next
    })
    if (answer.ok) {
      setSavedByKey(prev => ({
        ...prev,
        [key]: mode === "transcript"
          ? "Saved Transcript only."
          : mode === "audio"
            ? "Saved Audio without transcription."
            : "Saved Automatic.",
      }))
    } else {
      setErrorByKey(prev => ({
        ...prev,
        [key]: { mode, why: answer.why || "Could not save this setting." },
      }))
    }
  }

  const dismissError = (key: string) => {
    setErrorByKey(prev => {
      const next = { ...prev }
      delete next[key]
      return next
    })
  }

  const inUseKeys = useMemo(() => {
    const out: string[] = []
    for (const r of allRoutes) if (r.usedIn.length > 0) out.push(r.key)
    return out
  }, [allRoutes])

  return (
    <Section title="Voice messages">
      <div className="vd-section" data-state={rowState}>
        <Own
          s={item}
          side={
            <span className="st-said">
              <span role="status">{pendingMode ? "Saving…" : savedMessage ? "Saved" : ""}</span>
            </span>
          }
        >
          <div className="vd-wrap" data-state={rowState}>
            {storedOverrides.length > 0 && (
              <div className="vd-stored">
                <span className="vd-stored-label">Configured routes</span>
                <ul className="vd-chips" aria-label="Configured voice delivery routes">
                  {storedOverrides.map(r => (
                    <li key={r.key}>
                      <button
                        type="button"
                        className="vd-chip"
                        aria-pressed={r.key === activeKey}
                        onClick={() => pickRoute(r.key)}
                      >
                        {r.label} ({r.key}) — {modeText(r.mode)}
                      </button>
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="vd-picker">
              <label htmlFor={selectId} className="vd-stored-label">Model route</label>
              <div className="vd-select-row">
                <select
                  id={selectId}
                  className="vd-select"
                  aria-label="Model route for voice delivery"
                  value={activeKey}
                  onChange={e => pickRoute(e.target.value)}
                >
                  {allRoutes.map(r => (
                    <option key={r.key} value={r.key}>
                      {r.label} — {r.key}{r.stored ? ` (${modeText(r.mode)})` : ""}
                    </option>
                  ))}
                </select>
                <ModelPick
                  value={activeKey}
                  onPick={m => { if (m) pickRoute(m) }}
                  label="Choose a model route for voice delivery"
                  placeholder="Pick route"
                  project={p.id}
                  small
                  first={inUseKeys}
                  catalog={catalog}
                  history={history}
                  report={report}
                />
              </div>
            </div>

            {activeRoute ? (
              <>
                <div className="vd-route">
                  <div className="vd-route-head">
                    <ProviderLogo model={activeRoute.key} />
                    <span className="vd-route-name">{activeRoute.label}</span>
                  </div>
                  <code className="vd-route-key">{activeRoute.key}</code>
                  <div className="vd-meta">
                    <span>Current: {modeText(effectiveMode)}</span>
                    {activeRoute.usedIn.length > 0 && <span>Used by: {activeRoute.usedIn.join(", ")}</span>}
                    {!activeRoute.inCatalog && <span>Not in current model list</span>}
                  </div>
                </div>

                <div
                  className="st-choice"
                  role="radiogroup"
                  aria-label={`Voice delivery for ${activeRoute.label}`}
                  data-tall=""
                >
                  <label
                    data-on={effectiveMode === "automatic" || undefined}
                    data-busy={pendingMode ? "" : undefined}
                  >
                    <input
                      type="radio"
                      name={radioName}
                      value="automatic"
                      checked={effectiveMode === "automatic"}
                      disabled={Boolean(pendingMode)}
                      onChange={() => {
                        if (hasOverride) void submit(activeRoute.key, "automatic")
                      }}
                    />
                    <b>Automatic</b>
                    <small>Follows existing hearing and transport rules.</small>
                  </label>
                  <label
                    data-on={effectiveMode === "transcript" || undefined}
                    data-busy={pendingMode ? "" : undefined}
                  >
                    <input
                      type="radio"
                      name={radioName}
                      value="transcript"
                      checked={effectiveMode === "transcript"}
                      disabled={Boolean(pendingMode)}
                      onChange={() => {
                        if (effectiveMode !== "transcript") void submit(activeRoute.key, "transcript")
                      }}
                    />
                    <b>Transcript only</b>
                    <small>Keeps the recording in Ichor while sending words.</small>
                  </label>
                  <label
                    data-on={effectiveMode === "audio" || undefined}
                    data-busy={pendingMode ? "" : undefined}
                  >
                    <input
                      type="radio"
                      name={radioName}
                      value="audio"
                      checked={effectiveMode === "audio"}
                      disabled={Boolean(pendingMode)}
                      onChange={() => {
                        if (effectiveMode !== "audio") void submit(activeRoute.key, "audio")
                      }}
                    />
                    <b>Audio without transcription</b>
                    <small>Skips automatic transcription and sends the original recording when hearing and limits allow. If delivery fails, the recording stays saved for playback, retry, or a model or preference change.</small>
                  </label>
                </div>

                <div className="vd-actions">
                  {hasOverride && (
                    <Button
                      size="sm"
                      type="button"
                      disabled={Boolean(pendingMode)}
                      onClick={() => void submit(activeRoute.key, "automatic")}
                    >
                      Reset to Automatic
                    </Button>
                  )}
                  {pendingMode && <span className="vd-status" role="status">Saving…</span>}
                  {!pendingMode && savedMessage && <span className="vd-status" role="status">{savedMessage}</span>}
                </div>

                {error && (
                  <div className="st-note" data-bad="" role="alert">
                    <p>Not saved. {error.why}</p>
                    <div className="orders">
                      <Button
                        size="sm"
                        type="button"
                        disabled={Boolean(pendingMode)}
                        onClick={() => void submit(activeRoute.key, error.mode)}
                      >
                        Try again
                      </Button>
                      <Button
                        size="sm"
                        kind="quiet"
                        feelKind={false}
                        type="button"
                        onClick={() => dismissError(activeRoute.key)}
                      >
                        Dismiss
                      </Button>
                    </div>
                  </div>
                )}
              </>
            ) : (
              <p className="vd-empty">No model routes are available yet. Pick a model above to configure voice delivery.</p>
            )}
          </div>
        </Own>
      </div>
    </Section>
  )
}
