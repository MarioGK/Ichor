/** Workspace "Models" settings section: ready sets with preview, five tiers, reorderable allowed chips, example routing text, and limit fallback. */
import { useMemo, useState } from "react"
import type { ModelStats } from "../model-history.ts"
import { changes, example, missing, sets, type SetId } from "../model-sets.ts"
import { isThere, label, splitModel } from "../model-words.ts"
import { hide } from "../secret.ts"
import type { Project, Tier } from "../types.ts"
import { isOwner } from "../rights.ts"
import { change, useLive } from "./live.ts"
import { joinWords, ModelPick, useModels, type ModelsHook } from "./models.tsx"
import { Any, Choice, Own, Section, Text } from "./settings/row.tsx"
import { items } from "./settings/tab.ts"
import { Icon } from "./ui.tsx"

export const MODEL_ITEMS = items({
  sets: { name: "Ready sets", what: "Fills all five roles at once. You see what changes before it does.", help: "Best thinks longest, Saving uses the least of your quota, Balanced is in between. You can change each role afterwards.", words: "preset balanced best saving quick" },
  god: { name: "The God", what: "Listens to you and makes quests of your wishes.", help: "Understanding you matters more here than speed.", words: "model ai claude gpt" },
  leader: { name: "The Leader", what: "Plans a quest and leads its party.", help: "A good plan saves many tries, so take a strong one.", words: "model ai plan" },
  party: { name: "The party", what: "Builds and tests. It does most of the work.", help: "This one uses most of your quota.", words: "model ai builder worker" },
  judge: { name: "The Angel", what: "Tries to break what was built, before it goes live.", help: "Another maker than that of the party sees other faults.", words: "model ai check test" },
  helper: { name: "The helpers", what: "Do small jobs on the side.", help: "A quick and cheap one is enough.", words: "model ai small" },
  fallback: { name: "When a model has reached its limit", what: "Go on with another one, or wait for the owner.", help: "The allowed models follow in their order. If none is allowed, one of another role is borrowed, so that the work never stands still.", words: "quota limit replace switch fallback" },
  routing: { name: "Which model for what", what: "The God and the Leaders read this. Only allowed models are used.", help: "In your own words, such as: Opus plans, Haiku writes small tests.", words: "rules instructions choose routing", who: "owner" },
})
const TIERS: readonly [Tier, string][] = [["god", "God"], ["leader", "Leader"], ["party", "Party"], ["judge", "Angel"], ["helper", "Helpers"]]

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
}: {
  p: Project
  /** Optional overrides for tests. */
  catalog?: ModelsHook
  history?: Record<string, ModelStats>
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

  const [why, setWhy] = useState("")
  const keep = (x: object) => change("project", { id: p.id, ...x })
  // For what is no field: a refusal shows here, and nothing is lost by it.
  const send = async (x: Partial<Project>) => { const a = await keep(x); setWhy(a.ok ? "" : a.why) }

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
      void send({ models: nextModels as Project["models"] })
    }
    setPreviewId(undefined)
  }

  const setTierAllowed = (tier: Tier, list: string[]) => {
    void send({ allowed: { [tier]: list } })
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
    void send({ routing: exampleText })
  }

  const confirmPutExample = () => {
    void send({ routing: exampleText })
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

    const nextAllowed: Partial<Record<Tier, string[]>> = {}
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
    void send({ allowed: nextAllowed })
  }

  const anyTierTicked = allowTiers.party || allowTiers.judge || allowTiers.helper

  const tierRow = ([tier, name]: readonly [Tier, string]) => {
      const allowed = p.allowed?.[tier] ?? []
      return <div key={tier} className="ms-tier">
        <Any s={MODEL_ITEMS[tier]} value={p.models[tier] ?? ""} text={m => label(m, cat.models) || m} save={m => keep({ models: { [tier]: m } })}
          draw={(m, put) => <ModelPick value={m} onPick={m => { if (m) put(m) }} label={`Model of the ${name}`} tier={tier} project={p.id} first={inUse} catalog={catalog} history={history} />}>
        <details className="st-fold">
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
        </Any>
      </div>
  }

  return <div className="ms-section">
    {why && <p className="st-note" data-bad="" role="alert">Not saved. {why}</p>}
    <Section><Own s={MODEL_ITEMS.sets}>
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

    </Own></Section>
    <Section title="Understand and plan">{TIERS.slice(0, 2).map(tierRow)}</Section>
    <Section title="Build and check">{TIERS.slice(2).map(tierRow)}</Section>

    <Section title="When it gets tight">
      <Choice s={MODEL_ITEMS.fallback} value={p.fallback ?? "ask"} usual="ask" options={[["ask", owner ? "Ask me" : "Ask the owner"], ["auto", "Go on with another"]]} save={fallback => keep({ fallback })} />
    {owner && <div className="ms-routing">
      <Text s={MODEL_ITEMS.routing} value={routingText} lines={4} max={1000} placeholder="For example: Opus plans. Haiku writes small tests." save={routing => { setConfirmReplace(false); return keep({ routing: hide(routing) }) }}>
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
      </Text>
    </div>}
    </Section>
  </div>
}
