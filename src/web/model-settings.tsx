/** Workspace "Models" settings section: ready sets with preview, five tiers, reorderable allowed chips, limit fallback, and Teach link. */
import { ProviderLogo } from "./brand/provider-logo.tsx"
import { Button } from "./game/kit.tsx"
import { useMemo, useState } from "react"
import { recentModelHistory, type ModelStats } from "../model-history.ts"
import { changes, sets, type SetId } from "../model-sets.ts"
import { isThere, label, splitModel } from "../model-words.ts"
import type { Project, Tier } from "../types.ts"
import { ModelHistory } from "./game/model-report.tsx"
import { change, useAllTasks, useOwner, useQuests } from "./live.ts"
import { limitFor, limitNotice, ModelPick, useModels, type CatalogModel, type ModelsHook } from "./models.tsx"
import { Any, Choice, Own, Section } from "./settings/row.tsx"
import { items } from "./settings/tab.ts"
import { TeachLink } from "./teach/link.tsx"
import { Icon, useNow } from "./ui.tsx"
import { PartyOrderControl } from "./party-order.tsx"
import { VoiceDeliverySettings } from "./voice-delivery-settings.tsx"

export const MODEL_ITEMS = items({
  sets: { name: "Ready sets", what: "Preview changes to workspace models and alternatives.", help: "Saving replaces the Angel and sets ordered alternatives. Balanced and Best keep your Angel and alternatives.", words: "preset balanced best saving quick" },
  god: { name: "The God", what: "Listens to you and makes quests of your wishes.", help: "Understanding you matters more here than speed.", words: "model ai claude gpt" },
  leader: { name: "The Leader", what: "Plans a quest and leads its party.", help: "A good plan saves many tries, so take a strong one.", words: "model ai plan" },
  party: { name: "The party", what: "Builds and tests. It does most of the work.", help: "This one uses most of your quota.", words: "model ai builder worker auto configured order routing teach" },
  judge: { name: "The Angel", what: "Verifies the requested work before it goes live.", help: "DeepSeek Flash is the default. Choose a model available on beta for reviews.", words: "model ai check test" },
  helper: { name: "The helpers", what: "Do small jobs on the side.", help: "A quick and cheap one is enough.", words: "model ai small" },
  fallback: {
    name: "When a model has reached its limit or is busy",
    what: "Choose when another model can take over.",
    help: "When a model is busy or out of quota, Ichor tries alternatives in order. Different thinking levels share the same quota.",
    words: "quota capacity limit replace switch fallback",
  },
  voiceDelivery: {
    name: "Voice delivery",
    what: "Choose whether each model route gets audio, only a transcript, or audio without transcription.",
    help: "Automatic follows existing hearing and transport rules. Transcript only keeps the recording in Ichor while sending words. Audio without transcription skips automatic transcription and keeps the recording for retry if the model cannot receive it.",
    words: "voice audio sound recording stt transcript model route delivery opus direct",
  },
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

function PreviewLimit({ model }: { model: CatalogModel }) {
  const now = Math.max(useNow(), Date.now())
  // When the first server resets, the others may still be limited.
  const limit = model.limit?.until !== undefined && model.limit.until <= now
    ? limitFor(model.key, model.servers, undefined, now)
    : model.limit
  const notice = limitNotice(limit, now)
  return notice ? <span className="mp-limit">{notice}</span> : null
}

export function ModelSettings({
  p,
  catalog,
  history,
  initialPreview,
}: {
  p: Project
  /** Optional overrides for tests. */
  initialPreview?: SetId
  catalog?: ModelsHook
  history?: Record<string, ModelStats>
}) {
  const fetched = useModels()
  // The words about models speak for the owner, so only the owner writes them.
  const owner = useOwner()
  const quest = useQuests()
  const tasks = useAllTasks()
  const report = useMemo(() => recentModelHistory(quest, tasks, p.id), [quest, tasks, p.id])
  const cat = catalog ?? fetched
  const [previewId, setPreviewId] = useState<SetId | undefined>(initialPreview)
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

  const needsFlash = previewSet?.id === "saving" && !previewSet.models.judge
  const allowedChanged = previewDiff.some(({ tier }) => {
    const next = previewSet?.allowed?.[tier]
    const current = p.allowed?.[tier] ?? []
    return next && (next.length !== current.length || next.some((m, i) => current[i] !== m))
  })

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
    if (!previewSet || needsFlash) return
    const nextModels: Partial<Record<Tier, string>> = {}
    for (const d of previewDiff) {
      if (!d.same && d.to) nextModels[d.tier] = d.to
    }
    if (Object.keys(nextModels).length || allowedChanged) {
      void send({ models: nextModels as Project["models"], ...(allowedChanged && { allowed: previewSet.allowed }) })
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

  const tierRow = ([tier, name]: readonly [Tier, string]) => {
      const allowed = p.allowed?.[tier] ?? []
      return <div key={tier} className="ms-tier">
        <Any s={MODEL_ITEMS[tier]} value={p.models[tier] ?? ""} text={m => label(m, cat.models) || m} save={m => keep({ models: { [tier]: m } })}
          draw={(m, put) => <ModelPick value={m} onPick={m => { if (m) put(m) }} label={`Model of the ${name}`} tier={tier} project={p.id} first={inUse} catalog={catalog} history={history} report={report} />}>
        {tier === "party" && (
          <PartyOrderControl
            projectId={p.id}
            value={p.partyOrder ?? "auto"}
            configuredModel={p.models.party ?? ""}
            catalog={cat.models}
            owner={owner}
            save={partyOrder => keep({ partyOrder })}
          />
        )}
        <details className="st-fold">
          <summary className="fold-sum"><Icon name="down" size={14} />{allowed.length ? `${allowed.length} more allowed` : "No other model allowed"}</summary>
          <div className="ms-allowed">
            {allowed.length > 0 && <ul className="ms-chips">
              {allowed.map((m, idx) => {
                const chipName = displayChip(m)
                return <li key={m} className="ms-chip">
                  <ProviderLogo model={m} />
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
                      <Icon name="up" size={14} />
                    </button>
                    <button
                      type="button"
                      className="icon-button ms-chip-btn"
                      aria-label={`Move ${chipName} later`}
                      title="Move later"
                      disabled={idx === allowed.length - 1}
                      onClick={() => moveAllowed(tier, idx, idx + 1)}
                    >
                      <Icon name="down" size={14} />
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
                    <Icon name="close" size={14} />
                  </button>
                </li>
              })}
            </ul>}
            {allowed.length > 1 && <small>Tried in order when the first model is busy or out of quota.</small>}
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
              report={report}
            />
            {dupNote[tier] && <p className="dim">{dupNote[tier]}</p>}
          </div>
        </details>
        </Any>
      </div>
  }

  return <div className="ms-section">
    {why && <p className="st-note" data-bad="" role="alert">Not saved. {why}</p>}
    <ModelHistory workspace={p.name} report={report} name={m => cat.models.length ? displayChip(m) : m}>
    <Section><Own s={MODEL_ITEMS.sets}>
    <div className="ms-sets">
      {hasAvailable && <div className="ms-sets-grid" role="group" aria-label="Ready model sets">
        {readySets.map(s => (
          <button
            key={s.id}
            type="button"
            className="ms-set-btn"
            aria-pressed={previewId === s.id}
            onClick={() => setPreviewId(cur => cur === s.id ? undefined : s.id)}
          >
            <b>{s.name}</b>
            <small>{s.about}</small>
          </button>
        ))}
      </div>}
      {!hasAvailable && !cat.error && (cat.loading || !cat.list) && (
        <div className="ms-sets-grid" role="status" aria-label="Reading models…">
          {[1, 2, 3].map(i => (
            <div key={i} className="ms-set-btn ms-set-skel" aria-hidden="true">
              <span className="gk-skel ms-skel-title" />
              <span className="gk-skel ms-skel-body" />
            </div>
          ))}
        </div>
      )}
      {!hasAvailable && !cat.loading && (cat.list || cat.error) && (
        <p className="dim">Ready sets appear once the model list is read. You can still type any model below.</p>
      )}
      {previewSet && <div className="ms-preview" role="region" aria-label={`Preview of ${previewSet.name} set`}>
        <div className="ms-preview-head">
          <b>{previewSet.name}</b>
          <small>{previewSet.allowed ? "These backups replace your saved alternatives. Your switching policy stays the same." : previewSet.about}</small>
          {needsFlash && <p role="alert">Saving needs DeepSeek Flash on beta for the Angel.</p>}
        </div>
        <ul className="ms-diff">
          {previewDiff.map(d => {
            const key = splitModel(d.to).key
            const model = cat.models.find(m => m.key === key)
            const backups = previewSet.allowed?.[d.tier]?.filter(m => m !== d.to)
            return <li key={d.tier}>
              <span className="ms-diff-tier">{TIER_NAMES[d.tier]}</span>
              {!d.same && <>
                <span className="ms-diff-from">{displayChip(d.from) || "None"}</span>
                <span className="ms-diff-arrow" aria-hidden="true">→</span>
              </>}
              <span className={d.same ? "ms-diff-same" : "ms-diff-to"}>
                {displayChip(d.to) || "None"}{d.same && !backups && " — stays the same"}
                {model?.limit && <PreviewLimit model={model} />}
              </span>
              {backups && <small className="ms-backups">{backups.length
                ? "Then " + backups.map(displayChip).join(" → ")
                : "No backup available"}</small>}
            </li>
          })}
        </ul>
        <div className="orders">
          <Button kind="main"
            type="button"
            className="go"
            disabled={needsFlash || (!allowedChanged && previewDiff.every(d => d.same))}
            onClick={applySet}
          >
            Use this set
          </Button>
          <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => setPreviewId(undefined)}>Cancel</Button>
        </div>
      </div>}
    </div>

    </Own></Section>
    <Section title="Understand and plan">{TIERS.slice(0, 2).map(tierRow)}</Section>
    <Section title="Build and check">{TIERS.slice(2).map(tierRow)}</Section>

    <Section title="When it gets tight">
      <Choice s={MODEL_ITEMS.fallback} value={p.fallback ?? "default"} usual="auto"
        options={[
          ["default", "Only with a rule", "Switch when a rule fits. Keep the owner’s explicit choices."],
          ["ask", owner ? "Ask me" : "Ask the owner", "Wait for the owner to choose or for the model to become available."],
          ["auto", "Go on with another", "Try the next eligible model automatically, even for an explicit choice."],
        ]}
        save={fallback => keep({ fallback: fallback === "default" ? null : fallback })} />
      {owner && <div className="ms-teach">
        <p className="dim">Say which model does which work, with your own examples.</p>
        <TeachLink project={p.id} />
      </div>}
    </Section>
    <VoiceDeliverySettings p={p} item={MODEL_ITEMS.voiceDelivery} catalog={cat} history={history} report={report} />
    </ModelHistory>
  </div>
}
