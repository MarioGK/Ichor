/** Workspace "Models" settings section: ready sets with preview, five tiers, reorderable allowed chips, example routing text, and limit fallback. */
import { useMemo, useState } from "react"
import type { ModelStats } from "../model-history.ts"
import { changes, example, missing, sets, type SetId } from "../model-sets.ts"
import { isThere, label, splitModel } from "../model-words.ts"
import { hide } from "../secret.ts"
import type { Project, Tier } from "../types.ts"
import { isOwner } from "../rights.ts"
import { order, useLive } from "./live.ts"
import { joinWords, ModelPick, useModels, type ModelsHook } from "./models.tsx"
import { Field, Icon } from "./ui.tsx"

const TIERS: readonly [Tier, string, string][] = [
  ["god", "God", "Listens and posts quests"],
  ["leader", "Leader", "Plans and leads"],
  ["party", "Party", "Builds and tests"],
  ["judge", "Angel", "Tries to break it"],
  ["helper", "Helpers", "Small jobs on the side"],
]

const TIER_NAMES: Record<Tier, string> = {
  god: "God",
  leader: "Leader",
  party: "Party",
  judge: "Angel",
  helper: "Helpers",
}

const MAX_ALLOWED = 20

function ArrowIcon({ dir, size = 13 }: { dir: "up" | "down"; size?: number }) {
  return <svg className="icon" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
    <path d={dir === "up" ? "M18 15l-6-6-6 6" : "M6 9l6 6 6-6"} />
  </svg>
}

export function ModelSettings({
  p,
  catalog,
  history,
  save,
}: {
  p: Project
  /** Optional overrides for tests. */
  catalog?: ModelsHook
  history?: Record<string, ModelStats>
  save?: (patch: Partial<Project>) => boolean
}) {
  const fetched = useModels()
  // The words about models speak for the owner, so only the owner writes them.
  const owner = isOwner(useLive().me)
  const cat = catalog ?? fetched
  const [previewId, setPreviewId] = useState<SetId | undefined>()
  const [confirmReplace, setConfirmReplace] = useState(false)
  const [allowTiers, setAllowTiers] = useState<{ party: boolean; judge: boolean; helper: boolean }>({
    party: true,
    judge: false,
    helper: false,
  })
  const [dupNote, setDupNote] = useState<Partial<Record<Tier, string>>>({})

  const send = (x: Partial<Project>) => save ? save(x) : order("project", { id: p.id, ...x })

  const hasAvailable = useMemo(() => cat.models.some(isThere), [cat.models])
  const readySets = useMemo(() => sets(cat.models), [cat.models])
  const previewSet = previewId ? readySets.find(s => s.id === previewId) : undefined
  const previewDiff = useMemo(
    () => previewSet ? changes(p.models, previewSet) : [],
    [previewSet, p.models],
  )

  const inUse = useMemo(() => {
    const out: string[] = []
    for (const [tier] of TIERS) {
      const m = p.models[tier]
      if (m) out.push(m)
      for (const a of p.allowed?.[tier] ?? []) if (a) out.push(a)
    }
    return [...new Set(out)]
  }, [p.models, p.allowed])

  const displayChip = (raw: string) => {
    const k = splitModel(raw).key
    if (cat.models.length > 0 && !cat.models.some(m => m.key === k)) return raw
    return label(raw, cat.models) || raw
  }

  const applySet = () => {
    if (!previewSet) return
    const nextModels: Partial<Record<Tier, string>> = {}
    for (const d of previewDiff) {
      if (!d.same && d.to) nextModels[d.tier] = d.to
    }
    if (Object.keys(nextModels).length) {
      send({ models: nextModels as Project["models"] })
    }
    setPreviewId(undefined)
  }

  const setTierAllowed = (tier: Tier, list: string[]) => {
    send({ allowed: { ...p.allowed, [tier]: list } })
  }

  const addAllowed = (tier: Tier, m: string) => {
    const trimmed = m.trim()
    if (!trimmed) return
    const cur = p.allowed?.[tier] ?? []
    if (trimmed === p.models[tier] || cur.includes(trimmed)) {
      setDupNote(prev => ({ ...prev, [tier]: "Already allowed for this tier." }))
      return
    }
    if (cur.length >= MAX_ALLOWED) {
      setDupNote(prev => ({ ...prev, [tier]: `At most ${MAX_ALLOWED} models can be allowed per tier.` }))
      return
    }
    setDupNote(prev => ({ ...prev, [tier]: undefined }))
    setTierAllowed(tier, [...cur, trimmed])
  }

  const moveAllowed = (tier: Tier, from: number, to: number) => {
    const cur = p.allowed?.[tier] ?? []
    if (to < 0 || to >= cur.length || from === to) return
    const next = [...cur]
    const [item] = next.splice(from, 1)
    if (item === undefined) return
    next.splice(to, 0, item)
    setTierAllowed(tier, next)
  }

  const routingText = p.routing ?? ""
  const exampleText = useMemo(() => example(cat.models), [cat.models])

  const putExample = () => {
    if (routingText.trim()) {
      setConfirmReplace(true)
      return
    }
    send({ routing: exampleText })
  }

  const confirmPutExample = () => {
    send({ routing: exampleText })
    setConfirmReplace(false)
  }

  // Compare routing text against the Party's models (main + allowed).
  const partyModels = useMemo(
    () => [p.models.party, ...(p.allowed?.party ?? [])].filter((x): x is string => !!x),
    [p.models.party, p.allowed?.party],
  )
  const missingSpecs = useMemo(
    () => missing(routingText, cat.models, partyModels),
    [routingText, cat.models, partyModels],
  )
  const missingNames = useMemo(
    () => missingSpecs.map(spec => {
      const k = splitModel(spec).key
      return cat.models.find(m => m.key === k)?.name || label(k, cat.models) || k
    }),
    [missingSpecs, cat.models],
  )

  const allowMissing = () => {
    if (!missingSpecs.length) return
    const chosenTiers: Tier[] = []
    if (allowTiers.party) chosenTiers.push("party")
    if (allowTiers.judge) chosenTiers.push("judge")
    if (allowTiers.helper) chosenTiers.push("helper")
    if (!chosenTiers.length) return

    const nextAllowed: Partial<Record<Tier, string[]>> = { ...p.allowed }
    for (const tier of chosenTiers) {
      const cur = [...(p.allowed?.[tier] ?? [])]
      const haveKeys = new Set([p.models[tier], ...cur].filter(Boolean).map(x => splitModel(x).key))
      for (const spec of missingSpecs) {
        const key = splitModel(spec).key
        if (!haveKeys.has(key) && cur.length < MAX_ALLOWED) {
          cur.push(spec)
          haveKeys.add(key)
        }
      }
      nextAllowed[tier] = cur
    }
    send({ allowed: nextAllowed })
  }

  const anyTierTicked = allowTiers.party || allowTiers.judge || allowTiers.helper

  return <section className="ms-section">
    <h2>Models</h2>

    <div className="ms-sets">
      <div className="ms-sets-grid" role="group" aria-label="Ready model sets">
        {readySets.map(s => (
          <button
            key={s.id}
            type="button"
            className="ms-set-btn"
            aria-pressed={previewId === s.id}
            disabled={!hasAvailable}
            onClick={() => setPreviewId(cur => cur === s.id ? undefined : s.id)}
          >
            <b>{s.name}</b>
            <small>{s.about}</small>
          </button>
        ))}
      </div>
      {!hasAvailable && !cat.loading && (
        <p className="dim">Ready sets appear once the model list is read. You can still type any model below.</p>
      )}
      {previewSet && <div className="ms-preview" role="region" aria-label={`Preview of ${previewSet.name} set`}>
        <div className="ms-preview-head">
          <b>{previewSet.name}</b>
          <small>{previewSet.about}</small>
        </div>
        <ul className="ms-diff">
          {previewDiff.map(d => (
            <li key={d.tier}>
              <span className="ms-diff-tier">{TIER_NAMES[d.tier]}</span>
              {d.same ? (
                <span className="ms-diff-same">{displayChip(d.from) || "None"} — stays the same</span>
              ) : (
                <>
                  <span className="ms-diff-from">{displayChip(d.from) || "None"}</span>
                  <span className="ms-diff-arrow" aria-hidden="true">→</span>
                  <span className="ms-diff-to">{displayChip(d.to)}</span>
                </>
              )}
            </li>
          ))}
        </ul>
        <div className="orders">
          <button
            type="button"
            className="go"
            disabled={previewDiff.every(d => d.same)}
            onClick={applySet}
          >
            Use this set
          </button>
          <button type="button" className="quiet" onClick={() => setPreviewId(undefined)}>Cancel</button>
        </div>
      </div>}
    </div>

    {TIERS.map(([tier, name, what]) => {
      const allowed = p.allowed?.[tier] ?? []
      return <div key={tier} className="ms-tier tier">
        <div className="ms-tier-head">
          <b>{name}</b>
          <small>{what}</small>
        </div>
        <ModelPick
          value={p.models[tier] ?? ""}
          onPick={m => { if (m) send({ models: { [tier]: m } as Project["models"] }) }}
          label={`Model of the ${name}`}
          tier={tier}
          project={p.id}
          first={inUse}
          catalog={catalog}
          history={history}
        />
        <details>
          <summary>{allowed.length ? `${allowed.length} more allowed` : "No other model allowed"}</summary>
          <div className="ms-allowed">
            {allowed.length > 0 && <ul className="ms-chips">
              {allowed.map((m, idx) => {
                const chipName = displayChip(m)
                return <li key={m} className="ms-chip">
                  <span className="ms-chip-name">{chipName}</span>
                  {allowed.length > 1 && <>
                    <button
                      type="button"
                      className="icon-button ms-chip-btn"
                      aria-label={`Move ${chipName} earlier`}
                      title="Move earlier"
                      disabled={idx === 0}
                      onClick={() => moveAllowed(tier, idx, idx - 1)}
                    >
                      <ArrowIcon dir="up" size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-button ms-chip-btn"
                      aria-label={`Move ${chipName} later`}
                      title="Move later"
                      disabled={idx === allowed.length - 1}
                      onClick={() => moveAllowed(tier, idx, idx + 1)}
                    >
                      <ArrowIcon dir="down" size={13} />
                    </button>
                  </>}
                  <button
                    type="button"
                    className="icon-button ms-chip-btn"
                    aria-label={`Do not allow ${chipName}`}
                    title="Remove"
                    onClick={() => {
                      setDupNote(prev => ({ ...prev, [tier]: undefined }))
                      setTierAllowed(tier, allowed.filter(x => x !== m))
                    }}
                  >
                    <Icon name="close" size={12} />
                  </button>
                </li>
              })}
            </ul>}
            {allowed.length > 1 && <small>Used in this order when the first model reaches its limit.</small>}
            <ModelPick
              value=""
              onPick={m => addAllowed(tier, m)}
              label={`Allow another model for ${name}`}
              placeholder="Allow another model"
              tier={tier}
              project={p.id}
              small
              once
              first={inUse}
              disabled={allowed.length >= MAX_ALLOWED}
              catalog={catalog}
              history={history}
            />
            {dupNote[tier] && <p className="dim">{dupNote[tier]}</p>}
          </div>
        </details>
      </div>
    })}

    {owner && <div className="ms-routing">
      <label>
        Which model for what, in your own words
        <Field
          lines={3}
          value={routingText}
          save={routing => {
            setConfirmReplace(false)
            return send({ routing }) ? hide(routing) : undefined
          }}
          maxLength={1000}
          placeholder="For example: Opus plans. Haiku writes small tests."
        />
      </label>
      <p className="dim">The God and the Leaders read this. Only allowed models are used.</p>
      <div className="ms-routing-bar">
        {confirmReplace ? (
          <div className="notice ms-confirm" role="region" aria-label="Confirm replacing text">
            <p>Replace your text with the example?</p>
            <div className="orders">
              <button type="button" className="go" onClick={confirmPutExample}>Replace</button>
              <button type="button" className="quiet" onClick={() => setConfirmReplace(false)}>Cancel</button>
            </div>
          </div>
        ) : (
          <button type="button" onClick={putExample}>Put in the example</button>
        )}
      </div>

      {missingSpecs.length > 0 && <div className="notice ms-missing" role="region" aria-label="Models named in your text">
        <p>
          Your text names {joinWords(missingNames)}, which {missingNames.length === 1 ? "is" : "are"} not allowed yet.
        </p>
        <div className="ms-missing-tiers">
          <label className="check">
            <input
              type="checkbox"
              checked={allowTiers.party}
              onChange={e => setAllowTiers(prev => ({ ...prev, party: e.target.checked }))}
            />
            Party
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={allowTiers.judge}
              onChange={e => setAllowTiers(prev => ({ ...prev, judge: e.target.checked }))}
            />
            Angel
          </label>
          <label className="check">
            <input
              type="checkbox"
              checked={allowTiers.helper}
              onChange={e => setAllowTiers(prev => ({ ...prev, helper: e.target.checked }))}
            />
            Helpers
          </label>
        </div>
        <div className="orders">
          <button type="button" className="go" disabled={!anyTierTicked} onClick={allowMissing}>
            {missingSpecs.length === 1 ? "Allow it" : "Allow them"}
          </button>
        </div>
      </div>}
    </div>}

    <label>
      When a model has reached its limit
      <select value={p.fallback ?? "ask"} onChange={e => send({ fallback: e.target.value as Project["fallback"] })}>
        <option value="ask">{owner ? "Ask me" : "Ask the owner"}</option>
        <option value="auto">Go on with another model</option>
      </select>
    </label>
    <p className="dim">At a limit the allowed models follow. If none is allowed, "Go on with another model" borrows the model of another role, so that the work never stands still.</p>
  </section>
}
