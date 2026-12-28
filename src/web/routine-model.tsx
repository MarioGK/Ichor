/** Shared responsive routine model control, saved/requested/confirmed model details, and wait/history views. */
import { useMemo } from "react"
import { API_FLASH, FLASH_ANGEL, isFlash, makerOf, modelRouteAllowed, OPEN_CODE_FLASH } from "../model-list.ts"
import { label, splitModel } from "../model-words.ts"
import { validZone } from "../when.ts"
import type { Message, Project, Quest, Routine } from "../types.ts"
import { Button, Tag } from "./game/kit.tsx"
import { useLiveSlice } from "./live.ts"
import { limitFor, limitNotice, ModelPick, useModels, type CatalogModel, type ModelsHook } from "./models.tsx"
import { injectStyleOnce } from "./style-once.ts"
import { Icon, questPath } from "./ui.tsx"
import css from "./routine-model.css" with { type: "text" }

function formatInvocationTime(at: number, tz: string): string {
  try {
    return new Intl.DateTimeFormat([], {
      timeZone: validZone(tz) ? tz : undefined,
      weekday: "short",
      day: "numeric",
      month: "short",
      hour: "2-digit",
      minute: "2-digit",
      hourCycle: "h23",
    }).format(new Date(at))
  } catch {
    return new Date(at).toLocaleString()
  }
}

injectStyleOnce("routine-model", css)

export type RoutineModelDraft =
  | { kind: "unchanged" }
  | { kind: "clear" }
  | { kind: "set"; model: string }

export const UNCHANGED_MODEL_DRAFT: RoutineModelDraft = { kind: "unchanged" }

export const UNPINNED_DEFAULT_LABEL = "Flash first"
export const CLEAR_MODEL_LABEL = "Use Flash first"
export const FLASH_FIRST_EXPLANATION = "DeepSeek V4.1 Flash via CLI Proxy is preferred when eligible. Ordinary workspace selection and fallback still apply."

export type RoutineRequestEvidence = {
  routineRequestedModel?: string
  routineModel?: string
  routineLaunch?: { server: string; branch: string; title: string; model: string; submitted?: boolean }
}

/** Resolves actual request evidence without inferring past Flash use from future settings or confirmation alone. */
export function resolveRoutineRequestedModel(record: RoutineRequestEvidence): string | undefined {
  return record.routineRequestedModel || record.routineLaunch?.model || record.routineModel || undefined
}

export const KNOWN_FLASH_ROUTES: readonly string[] = [
  FLASH_ANGEL,
  OPEN_CODE_FLASH,
  API_FLASH,
]

export function isSupportedRoutineRoute(key: string): boolean {
  if (!key || !modelRouteAllowed(key)) return false
  const { provider, id } = splitModel(key)
  return makerOf(provider, id).toLowerCase() !== "deepseek" || isFlash(key)
}

export function routineModelDraftValue(draft: RoutineModelDraft, saved?: string): string {
  if (draft.kind === "set") return draft.model
  if (draft.kind === "clear") return ""
  return saved ?? ""
}

/** Exact string on change, null on explicit clear, omitted on unchanged or unrelated saves. */
export function routineModelPayload(draft: RoutineModelDraft, saved?: string): { model?: string | null } {
  if (draft.kind === "unchanged") return {}
  if (draft.kind === "clear") return saved !== undefined ? { model: null } : {}
  const next = draft.model.trim()
  if (!next) return saved !== undefined ? { model: null } : {}
  if (next === saved) return {}
  return { model: next }
}

/** Uses the raw model catalog so distinct OpenCode DeepSeek V4.1 Flash account routes are never collapsed. */
export function useRoutineCatalog(): ModelsHook {
  const base = useModels()
  const settings = useLiveSlice(s => s.settings.find(x => x.id === "main"))

  const models = useMemo<CatalogModel[]>(() => {
    const raw = base.list ? [...base.list.models, ...(base.list.routineRoutes ?? [])] : []
    const ownerStars = Array.isArray(settings?.stars) ? new Set(settings.stars) : undefined
    return raw
      .filter(m => isSupportedRoutineRoute(m.key))
      .map(m => ({
        ...m,
        star: ownerStars ? ownerStars.has(m.key) : m.star,
        limit: limitFor(m.key, m.servers, settings?.limits),
      }))
  }, [base.list, settings?.stars, settings?.limits])

  return useMemo(() => ({ ...base, models }), [base, models])
}

export function routineModelRouteLabel(route: string): string | undefined {
  const key = splitModel(route).key
  if (key === FLASH_ANGEL) return "OpenCode Go (CLI Proxy)"
  if (key === API_FLASH) return "OpenCode Go (CLI Proxy API)"
  if (key === OPEN_CODE_FLASH) return "OpenCode Go (direct)"
  return undefined
}

export function inspectRoutineModel(
  value: string,
  catalog: readonly CatalogModel[],
): { name: string; route?: string; unavailable?: string; limit?: string } {
  const trimmed = value.trim()
  if (!trimmed) return { name: UNPINNED_DEFAULT_LABEL }
  const { key, level } = splitModel(trimmed)
  const name = label(trimmed, catalog) || trimmed
  if (!catalog.length) return { name, route: trimmed }
  const entry = catalog.find(m => m.key === key)
  if (!entry) {
    return {
      name,
      route: trimmed,
      unavailable: "This route is not currently listed by any server. Refresh the list or choose another model. Saving other fields keeps it.",
    }
  }
  const runnable = entry.servers.filter(s => s.listed !== false && s.can)
  if (!runnable.length) {
    return {
      name,
      route: trimmed,
      unavailable: "This route is currently unavailable on your servers. Check its provider or choose another model.",
    }
  }
  if (level && !runnable.some(s => s.levels?.includes(level))) {
    return {
      name,
      route: trimmed,
      unavailable: `The effort "${level}" is not listed for this route right now. Choose a listed effort or remove it.`,
    }
  }
  const limit = limitNotice(entry.limit)
  return { name, route: trimmed, ...(limit ? { limit } : {}) }
}

/** Actionable recovery hint without ever suggesting duplicate submissions on uncertain delivery. */
export function routineModelErrorHint(why: string, offline?: boolean): string | undefined {
  if (offline || /did not confirm|uncertain|unknown|timed? ?out|check the .* before retrying|check the saved thread/i.test(why)) {
    return "Do not submit twice. Check the list or recent runs first to confirm whether it went through."
  }
  if (/effort|variant|level/i.test(why)) {
    return "Choose an effort listed for this route, or select the route without an effort."
  }
  if (/supported routine model/i.test(why)) {
    return "Choose an allowed provider route with an optional effort. Direct DeepSeek routes must use Flash."
  }
  if (/unavailable|not listed|current listing|no such model|provider|not signed in/i.test(why)) {
    return "Refresh the model list, check the provider sign-in, or pick another available route."
  }
  if (/limit|quota|429/i.test(why)) {
    return "Wait for the limit to reset or choose another route."
  }
  if (/capacity|room|busy|no own server|offline/i.test(why)) {
    return "Wait for an allowed server to have capacity before trying again."
  }
  if (/permission|allowed|forbidden|not permitted|cannot perform|owner/i.test(why)) {
    return "Check workspace server permissions and confirm this route is allowed."
  }
  return undefined
}

export function RoutineErrorText({ why, offline, tone = "bad" }: {
  why: string
  offline?: boolean
  tone?: "bad" | "wait"
}) {
  const hint = routineModelErrorHint(why, offline)
  return (
    <div className="rm-error" data-tone={tone} role="alert">
      <p className="rm-error-why">{why}</p>
      {hint && <p className="rm-error-hint">{hint}</p>}
    </div>
  )
}

export function RoutineModelField({
  saved,
  draft,
  onChange,
  label: fieldLabel,
  project,
  disabled,
  catalog,
}: {
  saved?: string
  draft: RoutineModelDraft
  onChange: (next: RoutineModelDraft) => void
  label: string
  project?: string
  disabled?: boolean
  catalog?: ModelsHook
}) {
  const fetched = useRoutineCatalog()
  const cat = catalog ?? fetched
  const current = routineModelDraftValue(draft, saved)
  const info = useMemo(() => inspectRoutineModel(current, cat.models), [current, cat.models])
  const routeNote = current ? routineModelRouteLabel(current) : undefined
  const isDirty = draft.kind !== "unchanged" && (
    (draft.kind === "clear" && saved !== undefined) ||
    (draft.kind === "set" && draft.model !== (saved ?? ""))
  )
  const statusTag = draft.kind === "clear" && saved !== undefined
    ? { text: "Will use Flash first", tone: "wait" as const }
    : isDirty
      ? { text: "Unsaved change", tone: "calm" as const }
      : saved
        ? { text: "Saved choice", tone: "calm" as const }
        : { text: UNPINNED_DEFAULT_LABEL, tone: "calm" as const }

  const first = useMemo(() => {
    const out: string[] = []
    if (current) out.push(current)
    if (saved && saved !== current) out.push(saved)
    for (const r of KNOWN_FLASH_ROUTES) {
      if (cat.models.some(m => m.key === r) && !out.includes(r)) out.push(r)
    }
    return out
  }, [current, saved, cat.models])

  const handlePick = (next: string) => {
    const trimmed = next.trim()
    if (!trimmed) {
      onChange(saved !== undefined ? { kind: "clear" } : UNCHANGED_MODEL_DRAFT)
      return
    }
    if (trimmed === saved) {
      onChange(UNCHANGED_MODEL_DRAFT)
      return
    }
    onChange({ kind: "set", model: trimmed })
  }

  return (
    <div className="rm-field" data-dirty={isDirty || undefined}>
      <div className="rm-field-head">
        <span className="rm-field-label">{fieldLabel}</span>
        <Tag tone={statusTag.tone}>{statusTag.text}</Tag>
      </div>

      <ModelPick
        value={current}
        onPick={handlePick}
        label={fieldLabel}
        project={project}
        allowNone
        keepRoutes
        once
        first={first}
        firstTitle="Routine choices"
        placeholder={UNPINNED_DEFAULT_LABEL}
        clearLabel={CLEAR_MODEL_LABEL}
        notes={[
          `${FLASH_FIRST_EXPLANATION} OpenCode Go Flash routes are separate accounts.`,
        ]}
        disabled={disabled}
        catalog={cat}
        className="rm-picker-trigger"
      />

      {current ? (
        <div className="rm-route-box">
          <div className="rm-route-main">
            <span className="rm-route-name">{info.name}</span>
            {routeNote && <span className="rm-route-account">{routeNote}</span>}
          </div>
          <code className="rm-route-code">{current}</code>
        </div>
      ) : (
        <p className="rm-default-note">
          {FLASH_FIRST_EXPLANATION}
        </p>
      )}

      {info.unavailable && (
        <p className="rm-warn" role="status">{info.unavailable}</p>
      )}
      {!info.unavailable && info.limit && (
        <p className="rm-warn" role="status">{info.limit}. You can keep it or choose another route.</p>
      )}

      <div className="rm-field-actions">
        {current && (
          <Button
            kind="quiet"
            size="sm"
            feelKind={false}
            disabled={disabled}
            onClick={() => onChange(saved !== undefined ? { kind: "clear" } : UNCHANGED_MODEL_DRAFT)}
          >
            {CLEAR_MODEL_LABEL}
          </Button>
        )}
        {isDirty && (
          <Button
            kind="quiet"
            size="sm"
            feelKind={false}
            disabled={disabled}
            onClick={() => onChange(UNCHANGED_MODEL_DRAFT)}
          >
            {saved ? "Keep saved" : "Cancel model change"}
          </Button>
        )}
      </div>
    </div>
  )
}

/** Displays a saved routine model in metadata lines without conflating it with invocation snapshots. */
export function RoutineSavedModel({
  model,
  catalog,
}: {
  model?: string
  catalog?: readonly CatalogModel[]
}) {
  const name = model ? (label(model, catalog ?? []) || model) : UNPINNED_DEFAULT_LABEL
  return (
    <span className="rm-saved-line">
      <b>Model:</b>{" "}
      <span>{name}</span>
      {model && <code className="rm-route-inline">{model}</code>}
    </span>
  )
}

/** Shows Saved (optional), Requested snapshot, and Confirmed actual model separately. */
export function RoutineModelDetails({
  saved,
  showSaved = false,
  requested,
  confirmed,
  launch,
  pending = false,
  hasEvidence,
  catalog,
}: {
  saved?: string
  showSaved?: boolean
  requested?: string
  confirmed?: string
  launch?: { server: string; branch: string; title: string; model: string }
  pending?: boolean
  hasEvidence?: boolean
  catalog?: readonly CatalogModel[]
}) {
  const list = catalog ?? []
  const recorded = hasEvidence ?? (requested !== undefined || confirmed !== undefined || launch !== undefined)

  return (
    <dl className="rm-facts">
      {showSaved && (
        <div className="rm-fact">
          <dt>Saved</dt>
          <dd>
            {saved ? (
              <>
                <span>{label(saved, list) || saved}</span>
                <code className="rm-route-inline">{saved}</code>
              </>
            ) : (
              <span className="rm-muted">{UNPINNED_DEFAULT_LABEL}</span>
            )}
          </dd>
        </div>
      )}
      <div className="rm-fact">
        <dt>Requested</dt>
        <dd>
          {requested ? (
            <>
              <span>{label(requested, list) || requested}</span>
              <code className="rm-route-inline">{requested}</code>
            </>
          ) : recorded ? (
            <span className="rm-muted">Ordinary default</span>
          ) : (
            <span className="rm-muted">Not recorded</span>
          )}
        </dd>
      </div>
      <div className="rm-fact">
        <dt>Confirmed</dt>
        <dd>
          {confirmed ? (
            <>
              <span>{label(confirmed, list) || confirmed}</span>
              <code className="rm-route-inline">{confirmed}</code>
            </>
          ) : pending || launch ? (
            <span className="rm-pending">
              Pending confirmation
              {launch?.model && (
                <>
                  {" "}
                  <code className="rm-route-inline">{launch.model}</code>
                </>
              )}
            </span>
          ) : (
            <span className="rm-muted">Not recorded</span>
          )}
        </dd>
      </div>
    </dl>
  )
}

export function RoutineWaitNotice({
  noteId,
  godWait,
  messagesById,
}: {
  noteId: string
  godWait?: Project["godWait"]
  messagesById?: ReadonlyMap<string, Message>
}) {
  if (!godWait?.notes?.includes(noteId)) return null
  const notice = godWait.notice ? messagesById?.get(godWait.notice) : undefined
  const text = notice?.text || "Waiting for the God to become available."
  const hint = routineModelErrorHint(text)
  return (
    <div className="rm-wait" data-owner={godWait.owner || undefined} role="status">
      <p className="rm-wait-text">
        <b>{godWait.owner ? "Waiting for you:" : "Waiting:"}</b> {text}
      </p>
      {hint && <p className="rm-error-hint">{hint}</p>}
    </div>
  )
}

/** Formats care Routine model evidence distinctly from deterministic cleanup runs. */
export function CareRunModelDetails({
  r,
  catalog,
}: {
  r: Routine & { routineRequestedModel?: string }
  catalog?: readonly CatalogModel[]
}) {
  if (r.kind === "threads") return null
  const pending = r.state === "running"
  const requested = resolveRoutineRequestedModel(r)
  const confirmed = r.run?.model
  const hasEvidence = requested !== undefined || confirmed !== undefined || r.routineLaunch !== undefined || r.routineModel !== undefined
  return (
    <RoutineModelDetails
      requested={requested}
      confirmed={confirmed}
      launch={r.routineLaunch}
      pending={pending}
      hasEvidence={hasEvidence}
      catalog={catalog}
    />
  )
}

function HabitInvocationOutcome({
  project,
  m,
  quests,
}: {
  project: string
  m: Message
  quests?: readonly Quest[]
}) {
  const became = m.became
  const isOpen = m.note === "open"
  const linkedQuest = became?.quest ? quests?.find(q => q.id === became.quest) : undefined

  return (
    <span className="rm-outcome">
      {became?.kind === "quest" ? (
        linkedQuest ? (
          <a href={`#${questPath(linkedQuest)}`}>
            Quest #{linkedQuest.n}: {linkedQuest.title}
          </a>
        ) : (
          <span>Posted a quest</span>
        )
      ) : became?.kind === "steer" ? (
        <>
          <span>Steered </span>
          {linkedQuest ? (
            <a href={`#${questPath(linkedQuest)}`}>
              Quest #{linkedQuest.n}: {linkedQuest.title}
            </a>
          ) : (
            <span>a quest</span>
          )}
        </>
      ) : became?.kind === "answer" ? (
        <a href={`#w/${project}/chat/${m.id}`}>Answered by the God</a>
      ) : became?.kind === "dropped" ? (
        <span>Dropped{became.why ? ` — ${became.why}` : ""}</span>
      ) : isOpen ? (
        <span>Waiting for the God…</span>
      ) : (
        <span className="rm-muted">No outcome recorded</span>
      )}
    </span>
  )
}

export function HabitInvocationHistory({
  projectId,
  tz,
  messages,
  quests,
  godWait,
  messagesById,
  catalog,
}: {
  projectId: string
  tz: string
  messages: readonly Message[]
  quests?: readonly Quest[]
  godWait?: Project["godWait"]
  messagesById?: ReadonlyMap<string, Message>
  catalog?: readonly CatalogModel[]
}) {
  if (!messages.length) return null
  const [latest, ...older] = messages
  const recentOlder = older.slice(0, 6)

  const renderEntry = (m: Message, heading: boolean) => {
    const isOpen = m.note === "open"
    const failed = m.state === "failed" || m.became?.kind === "dropped"
    const failText = m.became?.kind === "dropped" ? m.became.why : undefined
    const requested = resolveRoutineRequestedModel(m as Message & { routineRequestedModel?: string })
    const confirmed = m.routineUsedModel
    const hasEvidence = requested !== undefined || confirmed !== undefined || m.routineLaunch !== undefined || m.routineModel !== undefined
    return (
      <div className="rm-invocation" data-failed={failed || undefined} data-open={isOpen || undefined}>
        <div className="rm-invocation-head">
          <span className="rm-invocation-when">
            <b>{heading ? "Last run:" : formatInvocationTime(m.at, tz)}</b>
            {heading && <span> {formatInvocationTime(m.at, tz)}</span>}
          </span>
          {m.manualHabit && <Tag tone="calm">Manual</Tag>}
          {failed && <Tag tone="bad">{m.became?.kind === "dropped" ? "Dropped" : "Failed"}</Tag>}
          {!failed && isOpen && <Tag tone="wait">Open</Tag>}
        </div>
        <div className="habit-became">
          <HabitInvocationOutcome project={projectId} m={m} quests={quests} />
        </div>
        <RoutineWaitNotice noteId={m.id} godWait={godWait} messagesById={messagesById} />
        <RoutineModelDetails
          requested={requested}
          confirmed={confirmed}
          launch={m.routineLaunch}
          pending={isOpen}
          hasEvidence={hasEvidence}
          catalog={catalog}
        />
        {failText && <RoutineErrorText why={failText} />}
        {m.state === "failed" && !failText && (
          <RoutineErrorText why="This routine run did not finish." />
        )}
      </div>
    )
  }

  return (
    <div className="rm-history-wrap">
      {renderEntry(latest!, true)}
      {recentOlder.length > 0 && (
        <details className="rm-history">
          <summary className="fold-sum"><Icon name="down" size={14} />Recent runs ({recentOlder.length})</summary>
          <ul className="rm-history-list">
            {recentOlder.map(m => (
              <li key={m.id} className="rm-history-item">
                {renderEntry(m, false)}
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}
