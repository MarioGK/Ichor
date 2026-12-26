/** Model selectors for the God's chat head, quest page overrides, and limit choices. */
import { FLASH_ANGEL } from "../model-sets.ts"
import { ProviderLogo } from "./brand/provider-logo.tsx"
import { Button } from "./game/kit.tsx"
import { useMemo } from "react"
import { label, modelName, splitModel } from "../model-words.ts"
import { can } from "../rights.ts"
import type { Project, Quest, Tier } from "../types.ts"
import { order, useLiveStore, useOwner, useRole } from "./live.ts"
import { ModelPick, useModelNames, useModels, type CatalogModel, type ModelsHook } from "./models.tsx"
import { Icon, over } from "./ui.tsx"

export type ChatModelsProps = {
  project?: Project
  gods?: Project[]
  archived?: boolean
  /** Optional overrides for SSR tests. */
  owner?: boolean
  catalog?: ModelsHook
  onPickGod?: (project: Project, value: string) => void
  defaultOpen?: boolean
}

/** Model selector of the God in the head of its chat. Somebody without a God renders nothing and never fetches /models. */
export function ChatModels({ project, gods, owner, ...rest }: ChatModelsProps) {
  const sees = useLiveStore(s => (owner !== undefined ? owner : (s.seen && !!s.me && s.me.role !== "guest")))
  if (!sees) return null
  if (gods && gods.length > 1) {
    return <div className="mp-head-models" data-multiple>
      {gods.map(g => <div className="mp-head-god" key={g.id}>
        <strong>{g.name}</strong>
        <GodModel {...rest} project={g} archived={!!g.archived} />
      </div>)}
    </div>
  }
  const god = gods?.[0] ?? project
  if (!god) return null
  const archived = rest.archived || !!god.archived
  return <div className="mp-head-models" data-archived={archived || undefined}>
    <GodModel {...rest} project={god} archived={archived} />
  </div>
}

type GodModelProps = Omit<ChatModelsProps, "project" | "gods" | "owner"> & { project: Project }

function GodModel({ project: g, archived, catalog, onPickGod, defaultOpen }: GodModelProps) {
  const fetched = useModels()
  const cat = catalog ?? fetched
  const displayName = (raw: string) => {
    if (!raw) return "Choose a model"
    const key = splitModel(raw).key
    if (cat.models.length > 0 && !cat.models.some(m => m.key === key)) return raw
    return label(raw, cat.models) || raw
  }
  const current = g.models?.god ?? ""
  const shown = displayName(current)
  if (archived) return <span className="mp-head-static" title={shown}>
    <ProviderLogo model={current} />
    <span className="mp-head-val">{shown}</span>
  </span>

  const run = g.god
  const oldRaw = run && !run.ended ? run.model || current : undefined
  const notes = oldRaw === undefined ? undefined : [`The answer under way still comes from ${oldRaw ? displayName(oldRaw) : "the previous model"}.`]
  return <ModelPick
    value={current}
    onPick={val => {
      if (!val || val === current) return
      if (onPickGod) onPickGod(g, val)
      else order("project", { id: g.id, models: { god: val } })
    }}
    label={`Model of the God of ${g.name}`}
    tier="god"
    project={g.id}
    notes={notes}
    first={[current, ...(g.allowed?.god ?? [])].filter(Boolean)}
    hideTriggerLimit
    className="mp-head-btn"
    catalog={cat}
    defaultOpen={defaultOpen}
  />
}

const QUEST_TIERS: readonly [Exclude<Tier, "god">, string][] = [
  ["leader", "Leader"],
  ["party", "Party"],
  ["judge", "Angel"],
  ["helper", "Helpers"],
]

const SMALL_QUEST_TIERS: typeof QUEST_TIERS = [
  ["party", "Builder"],
  ["judge", "Angel"],
]

export type QuestModelsProps = {
  q: Quest
  project?: Project
  locked?: boolean
  /** Optional overrides for SSR tests. */
  owner?: boolean
  catalog?: ModelsHook
  onSetModel?: (tier: Exclude<Tier, "god">, model: string | null) => void
  defaultOpen?: boolean
}

/** Closed "Models for this quest" section for the quest page (owner only, active quests only). */
export function QuestModels({
  q,
  project,
  locked,
  owner,
  catalog,
  onSetModel,
  defaultOpen,
}: QuestModelsProps) {
  const isOwner = useLiveStore(s => (owner !== undefined ? owner : (!s.me || s.me.role === "owner")))
  if (!isOwner || locked || over(q)) return null
  return <QuestModelsInner
    q={q}
    project={project}
    catalog={catalog}
    onSetModel={onSetModel}
    defaultOpen={defaultOpen}
  />
}

function QuestModelsInner({
  q,
  project,
  catalog,
  onSetModel,
  defaultOpen,
}: {
  q: Quest
  project?: Project
  catalog?: ModelsHook
  onSetModel?: (tier: Exclude<Tier, "god">, model: string | null) => void
  defaultOpen?: boolean
}) {
  const fetched = useModels()
  const cat = catalog ?? fetched
  const showLeader = !q.plan || q.state === "posted" || q.state === "planning"
  const tiers = q.small ? SMALL_QUEST_TIERS
    : showLeader ? QUEST_TIERS : QUEST_TIERS.filter(([t]) => t !== "leader")
  const pinned = project?.models?.judge === FLASH_ANGEL
  const ownCount = tiers.filter(([t]) => !(pinned && t === "judge") && !!q.own?.[t]).length

  const send = (tier: Exclude<Tier, "god">, value: string | null) => {
    if (onSetModel) onSetModel(tier, value)
    else order("quest.model", { id: q.id, tier, model: value })
  }

  return <details className="qp-detail-block mp-quest-models" data-target="models" open={defaultOpen || undefined}>
    <summary className="mp-qm-summary">
      <Icon name="down" size={13} />
      <span>Models for this quest</span>
      {ownCount > 0 && <span className="mp-tag mp-qm-count">{ownCount} own</span>}
    </summary>
    <div className="mp-qm-body">
      <p className="mp-qm-note">Changes hold from the next agent on. Running ones go on as they started.</p>
      <div className="mp-qm-list">
        {tiers.map(([tier, name]) => {
          if (tier === "judge" && pinned) return <div key={tier} className="mp-qm-row" data-tier={tier}>
            <b>{name}</b><span>DeepSeek V4.1 Flash · OpenCode Go via CLI Proxy</span>
          </div>
          const own = q.own?.[tier]
          const ws = project?.models?.[tier] ?? ""
          const current = own ?? ws
          const first = [own, ws, ...(project?.allowed?.[tier] ?? [])].filter((x): x is string => !!x)
          return <div key={tier} className="mp-qm-row" data-tier={tier} data-own={own ? "1" : undefined}>
            <div className="mp-qm-head">
              <b>{name}</b>
              <span className="mp-qm-src">{own ? "Own choice" : "From workspace"}</span>
              {own && <Button feelKind={false}
                type="button"
                className="quiet mp-qm-reset"
                onClick={() => send(tier, null)}
              >
                As in the workspace
              </Button>}
            </div>
            <ModelPick
              value={current}
              onPick={val => {
                if (!val) {
                  if (own) send(tier, null)
                } else if (val !== own) {
                  send(tier, val)
                }
              }}
              label={`${name} model for this quest`}
              tier={tier}
              project={q.project}
              allowNone={!!own}
              clearLabel="As in the workspace"
              notes={["Holds from the next agent on. Running ones go on as they started."]}
              first={first}
              hideTriggerLimit
              small
              catalog={cat}
            />
          </div>
        })}
      </div>
    </div>
  </details>
}

export function useLimitNames(q: Quest | undefined, canAct: boolean) {
  return useModelNames(canAct && !!q?.wants && !over(q) && can(q, "model"))
}

export type LimitModelsProps = {
  q: Quest
  hasMain: boolean
  /** Optional overrides for tests. */
  catalog?: ModelsHook
  onChoose?: (model: string) => void
  now?: number
  defaultOpen?: boolean
}

/** "Other models" selector when a quest waits on a model limit. Allowed models come first with their limit times. */
export function LimitModels({
  q,
  hasMain,
  catalog,
  onChoose,
  now,
  defaultOpen,
}: LimitModelsProps) {
  const owner = useOwner()
  const role = useRole()
  if (role === "guest" || !q.wants || over(q) || (!owner && !can(q, "model"))) return null
  return <LimitModelsInner
    q={q}
    owner={owner}
    wants={q.wants}
    hasMain={hasMain}
    catalog={catalog}
    onChoose={onChoose}
    now={now}
    defaultOpen={defaultOpen}
  />
}

function LimitModelsInner({
  q,
  owner,
  wants,
  hasMain,
  catalog,
  onChoose,
  now,
  defaultOpen,
}: {
  q: Quest
  owner: boolean
  wants: NonNullable<Quest["wants"]>
  hasMain: boolean
  catalog?: ModelsHook
  onChoose?: (model: string) => void
  now?: number
  defaultOpen?: boolean
}) {
  const fetched = useModels()
  const cat = catalog ?? fetched

  const augmented = useMemo<ModelsHook>(() => {
    const wantLimits = new Map<string, number>()
    for (const w of wants.models) {
      if (typeof w.until !== "number") continue
      const key = splitModel(w.model).key
      if (!key) continue
      const prev = wantLimits.get(key)
      wantLimits.set(key, prev === undefined ? w.until : Math.max(prev, w.until))
    }

    const seen = new Set<string>()
    const models: CatalogModel[] = cat.models.map(m => {
      seen.add(m.key)
      const wu = wantLimits.get(m.key)
      if (wu === undefined) return m
      const prev = m.limit?.until
      const until = prev !== undefined ? Math.max(prev, wu) : wu
      return { ...m, limit: { ...m.limit, until } }
    })

    for (const w of wants.models) {
      const parts = splitModel(w.model)
      if (!parts.key || seen.has(parts.key)) continue
      seen.add(parts.key)
      const wu = wantLimits.get(parts.key)
      models.push({
        key: parts.key,
        name: modelName(w.model),
        maker: "Allowed",
        levels: parts.level ? [parts.level] : [],
        level: parts.level,
        servers: [{ id: "", can: true }],
        star: false,
        ...(wu !== undefined && { limit: { until: wu } }),
      })
    }

    // A member chooses among what the owner has allowed.
    const may = new Set(wants.models.map(w => splitModel(w.model).key))
    return { ...cat, models: owner ? models : models.filter(m => may.has(m.key)) }
  }, [cat, wants.models, owner])

  const first = useMemo(() => wants.models.map(m => m.model), [wants.models])

  return <div
    className="mp-limit-wrap"
    onClick={e => {
      e.stopPropagation()
      if (!(e.target instanceof Element && e.target.closest("a, input, textarea"))) e.preventDefault()
    }}
  >
    <ModelPick
      value=""
      onPick={model => {
        if (!model) return
        if (onChoose) onChoose(model)
        else if (owner) order("quest.model", { id: q.id, tier: wants.tier, model })
        else order("quest", { id: q.id, what: "model", text: wants.models.find(w => splitModel(w.model).key === splitModel(model).key)?.model ?? model })
      }}
      label="Other models"
      placeholder="Other models"
      tier={wants.tier}
      project={q.project}
      first={first}
      firstTitle="Allowed models"
      small={hasMain}
      once
      hideTriggerLimit
      className={hasMain ? "mp-limit-trigger" : "mp-limit-trigger mp-limit-primary"}
      catalog={augmented}
      now={now}
      defaultOpen={defaultOpen}
    />
  </div>
}
