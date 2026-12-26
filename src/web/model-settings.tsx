/** Workspace "Models" settings section: ready sets with preview, five tiers, reorderable allowed chips, limit fallback, and Teach link. */
import { ProviderLogo } from "./brand/provider-logo.tsx"
import { Button } from "./game/kit.tsx"
import { useMemo, useState } from "react"
import { recentModelHistory, type ModelStats } from "../model-history.ts"
import { changes, FLASH_ANGEL, sets, type SetId } from "../model-sets.ts"
import { isThere, label, splitModel } from "../model-words.ts"
import type { Project, Tier } from "../types.ts"
import { ModelHistory } from "./game/model-report.tsx"
import { change, useAllTasks, useOwner, useQuests } from "./live.ts"
import { limitFor, limitNotice, ModelPick, useModels, type CatalogModel, type ModelsHook } from "./models.tsx"
import { Any, Choice, Own, Section } from "./settings/row.tsx"
import { items } from "./settings/tab.ts"
import { TeachLink } from "./teach/link.tsx"
import { Icon, useNow } from "./ui.tsx"
import { VoiceDeliverySettings } from "./voice-delivery-settings.tsx"

export const MODEL_ITEMS = items({
  sets: { name: "Ready sets", what: "Fills all five roles at once. You see what changes before it does.", help: "Best thinks longest, Saving uses the least of your quota, Balanced is in between. The Angel stays on DeepSeek Flash.", words: "preset balanced best saving quick" },
  god: { name: "The God", what: "Listens to you and makes quests of your wishes.", help: "Understanding you matters more here than speed.", words: "model ai claude gpt" },
  leader: { name: "The Leader", what: "Plans a quest and leads its party.", help: "A good plan saves many tries, so take a strong one.", words: "model ai plan" },
  party: { name: "The party", what: "Builds and tests. It does most of the work.", help: "This one uses most of your quota.", words: "model ai builder worker" },
  judge: { name: "The Angel", what: "Verifies the requested work before it goes live.", help: "DeepSeek Flash through CLI Proxy waits at its limit and never switches models.", words: "model ai check test" },
  helper: { name: "The helpers", what: "Do small jobs on the side.", help: "A quick and cheap one is enough.", words: "model ai small" },
  fallback: {
    name: "When a model has reached its limit",
    what: "Choose when another model can take over.",
    help: "Go on with another tries the allowed models first. Ichor can borrow a model from another role only if no extra models are listed for this role. If none is available, work waits.",
    words: "quota limit replace switch fallback",
  },
  voiceDelivery: {
    name: "Voice delivery",
    what: "Choose whether each model route gets audio or only a transcript.",
    help: "Automatic follows existing hearing and transport rules. Transcript only keeps the recording in Ichor while sending words. Settings match each provider route and ignore thinking level.",
    words: "voice audio sound recording stt transcript model route delivery opus",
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

  const tierRow = ([tier, name]: readonly [Tier, string]) => {
      if (tier === "judge" && p.models.judge === FLASH_ANGEL) return <div key={tier} className="ms-tier">
        <Own s={MODEL_ITEMS.judge}><strong>DeepSeek V4.1 Flash</strong><small>OpenCode Go via CLI Proxy</small></Own>
      </div>
      const allowed = p.allowed?.[tier] ?? []
      return <div key={tier} className="ms-tier">
        <Any s={MODEL_ITEMS[tier]} value={p.models[tier] ?? ""} text={m => label(m, cat.models) || m} save={m => keep({ models: { [tier]: m } })}
          draw={(m, put) => <ModelPick value={m} onPick={m => { if (m) put(m) }} label={`Model of the ${name}`} tier={tier} project={p.id} first={inUse} catalog={catalog} history={history} report={report} />}>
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
          <small>{previewSet.about}</small>
        </div>
        <ul className="ms-diff">
          {previewDiff.map(d => {
            const key = splitModel(d.to).key
            const model = cat.models.find(m => m.key === key)
            return <li key={d.tier}>
              <span className="ms-diff-tier">{TIER_NAMES[d.tier]}</span>
              {!d.same && <>
                <span className="ms-diff-from">{displayChip(d.from) || "None"}</span>
                <span className="ms-diff-arrow" aria-hidden="true">→</span>
              </>}
              <span className={d.same ? "ms-diff-same" : "ms-diff-to"}>
                {displayChip(d.to) || "None"}{d.same && " — stays the same"}
                {model?.limit && <PreviewLimit model={model} />}
              </span>
            </li>
          })}
        </ul>
        <div className="orders">
          <Button kind="main"
            type="button"
            className="go"
            disabled={previewDiff.every(d => d.same)}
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
      <Choice s={MODEL_ITEMS.fallback} value={p.fallback ?? "default"} usual="default"
        options={[
          ["default", "Default", "When a rule fits, another allowed model can take over automatically if available. If no rule fits or the owner chose the model for this work, Ichor won’t switch on its own."],
          ["ask", owner ? "Ask me" : "Ask the owner", "Wait for the owner to choose another model or for the limit to reset, even when a rule fits."],
          ["auto", "Go on with another", "Switch automatically when possible, even without a matching rule or when the owner chose the model."],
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
