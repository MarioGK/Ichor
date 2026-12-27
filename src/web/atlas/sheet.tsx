/**
 * Details sheet (phone bottom sheet / desktop 1440px developer command panel) using kit.tsx
 * (Plate, Button, Glyph, Tag, Now, Left, Stats) and forged quest sigils.
 * Every user-facing string uses "Angel" (never "Judge") and `data-place`.
 */
import { memo, useMemo, useState, type ReactNode, type RefObject } from "react"
import { shownQuestions } from "../../status.ts"
import { HelpAnswer, hasHelpAnswer } from "../game/help-answer.tsx"
import { GodQuestion } from "../game/god-question.tsx"
import { QuestionCard } from "../game/question.tsx"
import { order } from "../live.ts"
import type { QuestEta, Status, StatusAction } from "../../status.ts"
import type { Project, Quest, Task } from "../../types.ts"
import { agentsLabel, formatCountLine, type CountGroup } from "../counts.ts"
import { SvgArt, useSubject } from "../game/art.tsx"
import {
  Button,
  FirstMark,
  Glyph,
  Left,
  Now,
  pickQuestSigil,
  Stats,
  Tag,
  useThemeMode,
} from "../game/kit.tsx"
import { questSigil, type QuestState as SigilQuestState } from "../game/sigil/quest.ts"
import type { Doing, QuestGlance, Stat, Tone } from "../game/types.ts"
import { etaSeenRef } from "../eta-seen.ts"
import { EtaLine, MainButton, NowNext } from "../now.tsx"
import { Orders, questPath } from "../quest.tsx"
import { clock, Icon } from "../ui.tsx"
import type { City, WorldModel } from "./cities.ts"
import { PartyProgress } from "./party-progress.tsx"
import { CityPanel } from "./city-panel.tsx"
import { angelCopy, shortEtaSeen, type AtlasEtaSeen, type AtlasPlaceDetail, type AtlasState } from "./model.ts"
import { NeedRow, type NeedEntry } from "./needs.tsx"

export type WishStatusKind =
  | "sending"
  | "with-god"
  | "reading"
  | "failed"
  | "answered"
  | "dropped"
  | "steered"
  | "done"

export type NextLiveItem = {
  id: string
  n: number
  title: string
  state: AtlasState
  stateText: string
  eta?: string
  etaSeen?: AtlasEtaSeen
  etaMin: number
}

export type LiveTodayItem = {
  id: string
  n: number
  title: string
  at: number
  href: string
}

export type ServerSummaryItem = {
  name: string
  up: boolean
  active: number
  busy?: number
}

export type CitadelOverview = {
  now: Doing[]
  nowQuestByKey: Record<string, string>
  nowHrefByKey?: Record<string, string>
  nextLive: NextLiveItem[]
  liveToday: LiveTodayItem[]
  servers: ServerSummaryItem[]
  stats: Stat[]
  clockNow?: number
}

export type SheetQuestGroup = "you" | "run" | "wait" | "done"

export type SheetQuestItem = {
  quest: Quest
  sub: string
  group: SheetQuestGroup
  etaSeen?: AtlasEtaSeen
}

export type SheetWishItem = {
  messageId: string
  projectId: string
  title: string
  sub: string
}

export type CitadelHere = {
  quests: SheetQuestItem[]
  wishes: SheetWishItem[]
}

export type SheetData =
  | ({ kind: "question"; workspace: string } & NonNullable<NeedEntry["messageQuestion"]>)
  | {
      kind: "city"
      city: City
      archived: boolean
      leaderNames: string[]
      overview: CitadelOverview
    }
  | {
      kind: "quest"
      quest: Quest
      tasks?: Task[]
      status: Status
      glance?: QuestGlance
      eta?: QuestEta
      archived: boolean
      campaignName?: string
    }
  | {
      kind: "wish"
      messageId: string
      projectId: string
      text: string
      statusKind: WishStatusKind
      why?: string
      steeredQuest?: Quest
    }
  | {
      kind: "citadel"
      project: Project
      delivered: number
      stuck: { quest: Quest; status: Status }[]
      archived: boolean
      overview?: CitadelOverview
      here?: CitadelHere
    }
  | {
      kind: "needs"
      entries: NeedEntry[]
    }

export type AtlasSheetViewProps = {
  growthPanel?: ReactNode
  data: SheetData | null
  open: boolean
  offline?: boolean
  owner?: boolean
  projectOwner?: boolean
  error?: string
  canClose: boolean
  onClose: () => void
  onTell: (questId: string, what: string, text?: string) => boolean
  onAct: (questId: string, act: StatusAction) => void
  onSelectQuest: (questId: string, panelRow?: string) => void
  cityWorkers?: { expanded: boolean; toggle: () => void }
  onOpenHref?: (href: string) => void
  sheetRef?: RefObject<HTMLElement | null>
  headingRef?: RefObject<HTMLHeadingElement | null>
}

/** Build sheet quest rows from quest ids using Counts.questGroup and model.byId[id].sub. */
export function buildSheetQuestItems(
  ids: readonly string[],
  opts: {
    questById: ReadonlyMap<string, Quest>
    modelById: Record<string, AtlasPlaceDetail>
    questGroup: ReadonlyMap<string, CountGroup>
    archived: boolean
  },
): SheetQuestItem[] {
  const out: SheetQuestItem[] = []
  for (const id of ids) {
    const quest = opts.questById.get(id)
    if (!quest || quest.state === "stopped") continue
    const detail = opts.modelById[id]
    const sub = detail?.kind === "quest" ? detail.sub : ""
    const etaSeen = !opts.archived && detail?.kind === "quest" ? shortEtaSeen(detail.eta, id) : undefined
    const group: SheetQuestGroup = opts.archived
      ? (quest.state === "delivered" ? "done" : "wait")
      : (opts.questGroup.get(id) ?? (quest.state === "delivered" ? "done" : "wait"))
    out.push({
      quest, sub, group,
      ...(etaSeen && sub.includes(etaSeen.text) ? { etaSeen } : {}),
    })
  }
  return out
}

/** Build the citadel's leaderless quests and open wishes for the "At the citadel" section. */
export function buildCitadelHere(
  citadel: Pick<WorldModel["citadel"], "quests" | "wishes">,
  opts: {
    projectId: string
    questById: ReadonlyMap<string, Quest>
    modelById: Record<string, AtlasPlaceDetail>
    questGroup: ReadonlyMap<string, CountGroup>
    archived: boolean
  },
): CitadelHere {
  const quests = buildSheetQuestItems(citadel.quests, opts)
  const wishes: SheetWishItem[] = []
  for (const id of citadel.wishes) {
    const detail = opts.modelById[id] ?? opts.modelById[`wish-${id}`]
    if (detail?.kind === "wish") {
      wishes.push({
        messageId: detail.messageId,
        projectId: opts.projectId,
        title: detail.title,
        sub: detail.sub,
      })
    }
  }
  return { quests, wishes }
}

function wishPill(kind: WishStatusKind): string {
  switch (kind) {
    case "sending": return "Sending"
    case "reading": return "Reading"
    case "with-god": return "With the God"
    case "failed": return "Not answered"
    case "answered": return "Answered"
    case "dropped": return "Set aside"
    case "steered": return "Added to quest"
    case "done": return "Handled"
  }
}

function wishLine(kind: WishStatusKind, why?: string): string {
  switch (kind) {
    case "sending": return "Still being sent to the God."
    case "reading": return "The God is reading this now."
    case "with-god": return "The God has this and will turn it into a quest or reply in chat."
    case "failed": return why ? `Could not be sent: ${why}` : "The God did not answer this yet."
    case "answered": return "The God answered this in chat."
    case "dropped": return why ? `The God set this aside: ${why}` : "The God set this aside."
    case "steered": return "The God added this to an existing quest."
    case "done": return "The God handled this in chat."
  }
}

function sheetPlaceAttr(data: SheetData): string {
  switch (data.kind) {
    case "city": return data.city.id
    case "question": return data.need.key
    case "quest": return data.quest.id
    case "wish": return `wish-${data.messageId}`
    case "citadel": return "citadel"
    case "needs": return "needs"
  }
}

function questStateBadge(q: Quest, status: Status, glance?: QuestGlance): { text: string; tone: Tone; shape: "dot" | "bolt" | "repair" } {
  if (status.needs) {
    if (q.state === "stuck") return { text: "Stuck", tone: "you", shape: "repair" }
    if (q.state === "asking") return { text: "Plan ready", tone: "you", shape: "bolt" }
    if (q.state === "push?") return { text: "Awaiting approval", tone: "you", shape: "bolt" }
    if (q.wants) return { text: "Pick a model", tone: "you", shape: "bolt" }
  }
  if (q.state === "delivered") return { text: q.report ? "Answered" : "Live", tone: "run", shape: "bolt" }
  if (q.state === "stuck") {
    if (q.help?.state === "looking") return { text: "Looking", tone: "run", shape: "dot" }
    if (q.help?.state === "waiting") return { text: "Waiting", tone: "wait", shape: "dot" }
    return { text: "Stuck", tone: "bad", shape: "repair" }
  }
  if (q.state === "judging") {
    return {
      text: q.round > 1 ? `Angel, round ${q.round}` : "With the Angel",
      tone: "run",
      shape: "dot",
    }
  }
  if (status.group === "wait" || q.state === "paused") {
    return { text: q.state === "paused" ? "Paused" : "Waiting", tone: "wait", shape: "dot" }
  }
  if (q.state === "posted") return { text: "Planned", tone: "calm", shape: "dot" }
  if (glance?.state) return { text: angelCopy(glance.state), tone: glance.tone, shape: "dot" }
  return { text: "Building", tone: "run", shape: "dot" }
}

export const SheetQuestSigil = memo(function SheetQuestSigil({
  id,
  title,
  state,
  size = 34,
}: {
  id: string
  title: string
  state: SigilQuestState
  size?: number
}) {
  const theme = useThemeMode()
  const spec = useMemo(() => pickQuestSigil({ id, title, sigilState: state }), [id, title, state])
  const ready = useSubject(spec.subject)
  const svg = useMemo(
    () => (ready ? questSigil(spec.subject, spec.act, spec.ground, state, { theme, size }) : ""),
    [spec.subject, spec.act, spec.ground, state, theme, size, ready],
  )
  return (
    <span className="atlas-sheet-sigil" style={{ width: size, height: size }} aria-hidden="true">
      {svg && <SvgArt svg={svg} size={size} />}
    </span>
  )
})

export function sigilStateForQuest(q: Quest): SigilQuestState {
  if (q.state === "delivered") return "live"
  if (q.state === "judging") return "judge"
  if (q.state === "working" || q.state === "pushing" || q.state === "going" || q.state === "stuck" || q.state === "push?") return "building"
  return "planned"
}

function sigilStateForAtlas(st: AtlasState): SigilQuestState {
  if (st === "live") return "live"
  if (st === "judging") return "judge"
  if (st === "building" || st === "stuck" || st === "needs-live") return "building"
  return "planned"
}

function QuestSubline({ sub, etaSeen, observe = true }: { sub: string; etaSeen?: AtlasEtaSeen; observe?: boolean }) {
  const text = angelCopy(sub)
  if (!observe || !etaSeen) return <>{text}</>
  const shown = angelCopy(etaSeen.text)
  const at = text.endsWith(shown) ? text.length - shown.length : -1
  if (at <= 0) return <>{text}</>
  return <>{text.slice(0, at)}<span ref={etaSeenRef(etaSeen.quest, etaSeen.form, shown)}>{shown}</span></>
}

function CityQuestRow({ item, group, observe = true }: { item: SheetQuestItem; group: SheetQuestGroup; observe?: boolean }) {
  const { quest, sub } = item
  return (
    <li>
      <a
        className="atlas-fold-row"
        data-place={quest.id}
        data-group={group}
        href={`#${questPath(quest)}`}
      >
        <SheetQuestSigil
          id={quest.id}
          title={quest.title}
          state={sigilStateForQuest(quest)}
          size={26}
        />
        {quest.n !== undefined && <span className="atlas-fold-num gk-num">#{quest.n}</span>}
        <span className="atlas-fold-title">{quest.title}</span>
        {sub && <span className="atlas-fold-sub"><QuestSubline sub={sub} etaSeen={item.etaSeen} observe={observe} /></span>}
      </a>
    </li>
  )
}

/** Grouped quest list for the citadel's leaderless quests; delivered rows render only when opened. */
export function CityQuestList({
  quests,
  wishes = [],
  archived = false,
  initialDeliveredOpen = false,
  observe = true,
}: {
  quests: readonly SheetQuestItem[]
  wishes?: readonly SheetWishItem[]
  archived?: boolean
  initialDeliveredOpen?: boolean
  observe?: boolean
}) {
  const [deliveredOpen, setDeliveredOpen] = useState(initialDeliveredOpen)

  if (quests.length === 0 && wishes.length === 0) return null

  const you: SheetQuestItem[] = []
  const run: SheetQuestItem[] = []
  const wait: SheetQuestItem[] = []
  const done: SheetQuestItem[] = []

  for (const item of quests) {
    if (archived) {
      if (item.group === "done" || item.quest.state === "delivered") done.push(item)
      else wait.push(item)
      continue
    }
    if (item.group === "you") you.push(item)
    else if (item.group === "run") run.push(item)
    else if (item.group === "wait") wait.push(item)
    else done.push(item)
  }

  const groups: { key: "you" | "run" | "wait"; label: string; items: SheetQuestItem[] }[] = [
    { key: "you", label: "Needs you", items: you },
    { key: "run", label: "Running", items: run },
    { key: "wait", label: "Waiting", items: wait },
  ]

  return (
    <div className="atlas-city-groups">
      {groups.map(g => g.items.length > 0 && (
        <section key={g.key} className="atlas-city-group" data-group={g.key} aria-label={g.label}>
          <div className="gk-section-head atlas-city-group-head" data-group={g.key}>
            <span>{g.label}</span>
            <span className="gk-num">{g.items.length}</span>
          </div>
          <ul className="atlas-fold-list">
            {g.items.map(item => (
              <CityQuestRow key={item.quest.id} item={item} group={g.key} observe={observe} />
            ))}
          </ul>
        </section>
      ))}

      {wishes.length > 0 && (
        <ul className="atlas-fold-list">
          {wishes.map(w => (
            <li key={w.messageId}>
              <a
                className="atlas-fold-row"
                data-place={`wish-${w.messageId}`}
                href={`#w/${w.projectId}/chat/${w.messageId}`}
              >
                <span className="atlas-fold-num">?</span>
                <span className="atlas-fold-title">{w.title}</span>
                <span className="atlas-fold-sub">{angelCopy(w.sub)}</span>
              </a>
            </li>
          ))}
        </ul>
      )}

      {done.length > 0 && (
        <details
          className="atlas-city-done"
          open={deliveredOpen || undefined}
          onToggle={e => setDeliveredOpen(e.currentTarget.open)}
        >
          <summary className="atlas-city-done-sum">
            <Glyph name="down" size={14} className="atlas-city-done-arrow" />
            <span>{done.length} delivered</span>
          </summary>
          {deliveredOpen && (
            <ul className="atlas-fold-list">
              {done.map(item => (
                <CityQuestRow key={item.quest.id} item={item} group="done" observe={observe} />
              ))}
            </ul>
          )}
        </details>
      )}
    </div>
  )
}

function NextLiveEta({ item, observe = true }: { item: NextLiveItem; observe?: boolean }) {
  if (!item.eta) return null
  const seen = observe && item.etaSeen && item.etaSeen.text === item.eta ? item.etaSeen : undefined
  return <span
    className="atlas-next-eta gk-num"
    ref={seen ? etaSeenRef(seen.quest, seen.form, seen.text) : undefined}
  >{item.eta}</span>
}

/** Pure sheet view (props in, no live store) so server tests can render every state directly. */
export const AtlasSheetView = memo(function AtlasSheetView({
  data,
  growthPanel,
  open,
  offline,
  owner, projectOwner,
  error,
  canClose,
  onClose,
  onTell,
  onAct,
  onSelectQuest,
  cityWorkers,
  onOpenHref,
  sheetRef,
  headingRef,
}: AtlasSheetViewProps) {
  const [showAllNow, setShowAllNow] = useState(false)
  if (!data) return null

  const placeId = sheetPlaceAttr(data)
  const canAnswer = data.kind === "quest" && (owner || projectOwner) && !data.archived
    && !["delivered", "stopped", "paused"].includes(data.quest.state)
  const help = owner && canAnswer && hasHelpAnswer(data.quest)
  const questions = canAnswer ? shownQuestions(data.quest) : []
  const answering = help || questions.length > 0
  const isNeeds =
    (data.kind === "city" && !data.archived && data.city.needs > 0)
    || (data.kind === "quest" && !data.archived && data.status.needs)
    || (data.kind === "citadel" && data.stuck.length > 0)
    || data.kind === "needs" || data.kind === "question"

  const observe = open && !!owner && !("archived" in data && data.archived)
  const questBadge = data.kind === "quest" ? questStateBadge(data.quest, data.status, data.glance) : null
  const questEtaShort = data.kind === "quest" && !data.archived ? data.eta?.short : undefined
  const questEtaSeen = data.kind === "quest" && !data.archived && observe
    ? shortEtaSeen(data.eta, data.quest.id)
    : undefined
  const shownQuestEtaSeen = questEtaSeen && questEtaSeen.text === questEtaShort ? questEtaSeen : undefined
  const questFirst =
    data.kind === "quest"
    && !data.archived
    && !!data.quest.first
    && data.quest.state !== "delivered"
    && data.quest.state !== "stopped"
  const cityCountLine = data.kind === "city"
    ? formatCountLine({
        needsYou: data.city.needs,
        forOwner: data.city.needs,
        running: data.city.running,
        waiting: data.city.waiting,
      })
    : ""

  return <aside
    ref={sheetRef}
    className="atlas-sheet"
    data-open={open ? "true" : "false"}
    data-kind={data.kind}
    data-place={placeId}
    data-needs={isNeeds || undefined}
    data-answering={answering || data.kind === "question" || undefined}
    data-first={questFirst || undefined}
    aria-label="Place details"
  >
    <div className="atlas-sheet-grab" aria-hidden="true"><span /></div>

    <header className="atlas-sheet-head">
      <div className="atlas-sheet-meta">
        {data.kind === "question" && (owner || projectOwner) &&
          <h2 ref={headingRef} tabIndex={-1} className="atlas-sheet-title">Question from {data.workspace}</h2>}
        {data.kind === "city" && <>
          {cityCountLine && (
            <Tag tone={data.archived ? "calm" : data.city.tone} size="sm">
              {cityCountLine}
            </Tag>
          )}
          {data.city.eta && (
            <span className="atlas-sheet-eta gk-num">
              <Glyph name="clock" size={12} />
              <span>Next live {angelCopy(data.city.eta)}</span>
            </span>
          )}
        </>}
        {data.kind === "quest" && questBadge && <>
          {data.quest.n !== undefined && <span className="atlas-sheet-num gk-num">#{data.quest.n}</span>}
          {questFirst && <FirstMark />}
          {data.campaignName && <span className="atlas-sheet-camp">{data.campaignName}</span>}
          <Tag
            tone={questBadge.tone}
            size="sm"
            pulse={questBadge.tone === "run" && data.quest.state !== "delivered"}
            shape={questBadge.shape}
          >
            {questBadge.text}
          </Tag>
          {questEtaShort && (
            <span className="atlas-sheet-eta gk-num">
              <Glyph name="clock" size={12} />
              <span ref={shownQuestEtaSeen
                ? etaSeenRef(shownQuestEtaSeen.quest, shownQuestEtaSeen.form, shownQuestEtaSeen.text)
                : undefined}>{questEtaShort}</span>
            </span>
          )}
        </>}
        {data.kind === "wish" && (
          <Tag tone={data.statusKind === "failed" ? "bad" : "calm"} size="sm">
            {wishPill(data.statusKind)}
          </Tag>
        )}
        {data.kind === "citadel" && <>
          <Tag
            tone={data.stuck.length > 0 ? "you" : "run"}
            size="sm"
            shape={data.stuck.length > 0 ? "repair" : "bolt"}
          >
            {data.stuck.length > 0 ? `${data.stuck.length} stuck` : `${data.delivered} delivered`}
          </Tag>
          {!data.archived && <span className="atlas-release" data-auto={data.project.push === "alone" || undefined}>
            <Icon name="launch" size={14} />
            {data.project.push !== "alone" ? "Ask before release" : data.project.live ? "Auto deploy" : "Auto merge"}
          </span>}
        </>}
        {data.kind === "needs" && (
          <span className="atlas-needs-lead">
            <Glyph name="you" size={13} />
            <b className="atlas-needs-count">{data.entries.length}</b>
            <span>Needs you</span>
          </span>
        )}
      </div>

      {canClose && (
        <Button
          kind="quiet"
          size="sm"
          className="atlas-sheet-close"
          aria-label="Close details"
          icon={<Glyph name="close" size={16} />}
          onClick={onClose}
        >
          {""}
        </Button>
      )}
    </header>

    <div key={placeId} className="atlas-sheet-body">
      {data.kind === "question" && (owner || projectOwner) && <GodQuestion note={data.note} connected={!offline} />}
      {data.kind === "city" && <>
        <h2 ref={headingRef} tabIndex={-1} className="atlas-sheet-title">{data.city.name}</h2>
        <CityPanel
          key={data.city.id}
          workers={cityWorkers}
          leaderNames={data.leaderNames}
          overview={data.overview}
          hasCounts={!!cityCountLine}
          onSelectQuest={onSelectQuest}
          observe={observe}
        />
      </>}

      {data.kind === "quest" && <>
        <div className="atlas-sheet-title-row">
          <SheetQuestSigil
            id={data.quest.id}
            title={data.quest.title}
            state={sigilStateForQuest(data.quest)}
            size={38}
          />
          <h2 ref={headingRef} tabIndex={-1} className="atlas-sheet-title">{data.quest.title}</h2>
        </div>

        {help && <HelpAnswer quest={data.quest} />}
        {questions.map(question => <QuestionCard key={question.id} question={question} quest={data.quest}
          compact connected={!offline} error={error} onAnswer={(id, text) => order("answer", { quest: data.quest.id, question: id, text })} />)}
        {!answering && <PartyProgress quest={data.quest} tasks={data.tasks ?? []} glance={data.glance} />}
        {!answering && <NowNext status={offline && data.status.act?.what === "push"
          ? { ...data.status, you: "Reconnect to review and approve this quest." }
          : data.status} />}

        {!answering && data.eta && (data.eta.known || data.quest.state !== "push?") && <EtaLine eta={data.eta} />}

        {!answering && data.glance && data.glance.now.length > 0 && (
          <Now items={data.glance.now} label="At work" />
        )}

        {!answering && data.glance && data.glance.left.length > 0 && (
          <Left items={data.glance.left} max={4} label="Left" />
        )}
      </>}

      {data.kind === "wish" && <>
        <h2 ref={headingRef} tabIndex={-1} className="atlas-sheet-title">Wish</h2>
        <p className="atlas-wish-state">{wishLine(data.statusKind, data.why)}</p>
        <blockquote className="atlas-wish-words">{data.text.trim() || "Attached file"}</blockquote>
      </>}

      {data.kind === "citadel" && <>
        <div className="atlas-citadel-head">
          <h2 ref={headingRef} tabIndex={-1} className="atlas-sheet-title">{data.project.name} Citadel</h2>
          <p className="atlas-citadel-summary">
            {data.delivered === 0
              ? "No quests delivered yet."
              : `${data.delivered} ${data.delivered === 1 ? "quest" : "quests"} delivered.`}
            {" "}
            {data.stuck.length > 0
              ? `${data.stuck.length} ${data.stuck.length === 1 ? "quest is" : "quests are"} stuck.`
              : "Nothing is stuck."}
          </p>
        </div>

        {growthPanel}
        {/* Stuck quests right at top with gold action */}
        {data.stuck.length > 0 && (
          <ul className="atlas-citadel-stuck">
            {data.stuck.map(({ quest, status }) => (
              <li key={quest.id} className="atlas-citadel-stuck-item" data-place={quest.id}>
                <button
                  type="button"
                  className="atlas-citadel-stuck-open"
                  onClick={() => onSelectQuest(quest.id)}
                >
                  <span className="atlas-citadel-stuck-title">#{quest.n} {quest.title}</span>
                  <span className="atlas-citadel-stuck-you">{angelCopy(status.you)}</span>
                </button>
                <div className="atlas-citadel-stuck-acts">
                  {!data.archived && ((owner && hasHelpAnswer(quest)) || ((owner || projectOwner) && shownQuestions(quest).length > 0)) ? (
                    <Button kind="you" size="sm" className="atlas-need-act" onClick={() => onSelectQuest(quest.id)}>Answer</Button>
                  ) : !data.archived && status.act && (
                    <Button
                      kind="you"
                      size="sm"
                      className="atlas-need-act"
                      disabled={offline}
                      onClick={() => onAct(quest.id, status.act!)}
                    >
                      {angelCopy(status.act.label)}
                    </Button>
                  )}
                  <a className="gk-btn atlas-sheet-open" data-kind="quiet" data-size="sm" href={`#${questPath(quest)}`}>Open</a>
                </div>
              </li>
            ))}
          </ul>
        )}

        {/* Quests with no Leader yet and open wishes at the citadel */}
        {data.here && (data.here.quests.length > 0 || data.here.wishes.length > 0) && (
          <section className="atlas-dev-sec atlas-citadel-here" aria-label="At the citadel">
            <div className="gk-section-head">
              <span>At the citadel</span>
              <span className="gk-num">{data.here.quests.length + data.here.wishes.length}</span>
            </div>
            <CityQuestList
              key="citadel-here"
              quests={data.here.quests}
              wishes={data.here.wishes}
              archived={data.archived}
              observe={observe}
            />
          </section>
        )}

        {/* Developer Command Glance: Stats + Servers, Now (agents at work), Next to go live with ETA, Live today */}
        {data.overview && <>
          {data.overview.stats.length > 0 && (
            <Stats items={data.overview.stats} dense label="Workspace numbers" />
          )}

          {data.overview.servers.length > 0 && (
            <section className="atlas-dev-sec" aria-label="Servers">
              <div className="gk-section-head">
                <span>Servers</span>
                <span className="gk-num">
                  {data.overview.servers.filter(s => s.up).length}/{data.overview.servers.length} up
                </span>
              </div>
              <ul className="atlas-srv-chips">
                {data.overview.servers.map(s => (
                  <li key={s.name} className="atlas-srv-chip" data-up={s.up || undefined}>
                    <span className="atlas-srv-dot" aria-hidden="true" />
                    <span className="atlas-srv-name">{s.name}</span>
                    <span className="atlas-srv-meta gk-num">
                      {s.up
                        ? (s.active > 0 ? agentsLabel(s.active) : "idle")
                        : (s.active > 0 ? `${agentsLabel(s.active)} · offline` : "offline")}
                    </span>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {data.overview.now.length > 0 && (
            <div className="atlas-dev-now-wrap">
              <Now
                items={showAllNow ? data.overview.now : data.overview.now.slice(0, 3)}
                count={data.overview.now.length}
                label="Now"
                now={data.overview.clockNow}
                onSelect={d => {
                  const qid = data.overview?.nowQuestByKey[d.key]
                  if (qid) {
                    onSelectQuest(qid)
                    return
                  }
                  const href = data.overview?.nowHrefByKey?.[d.key]
                  if (href && onOpenHref) onOpenHref(href)
                }}
              />
              {data.overview.now.length > 3 && (
                <Button
                  kind="quiet"
                  size="sm"
                  className="atlas-dev-more"
                  aria-expanded={showAllNow}
                  onClick={() => setShowAllNow(v => !v)}
                >
                  {showAllNow ? "Show fewer" : `+${data.overview.now.length - 3} more`}
                </Button>
              )}
            </div>
          )}

          {data.overview.nextLive.length > 0 && (
            <section className="atlas-dev-sec" aria-label="Next to go live">
              <div className="gk-section-head">
                <span>Next to go live</span>
                <span className="gk-num">{data.overview.nextLive.length}</span>
              </div>
              <ul className="atlas-next-list">
                {data.overview.nextLive.slice(0, 4).map(item => (
                  <li key={item.id}>
                    <button
                      type="button"
                      className="atlas-next-row"
                      data-place={item.id}
                      data-angel={item.state === "judging" || undefined}
                      onClick={() => onSelectQuest(item.id)}
                    >
                      <SheetQuestSigil
                        id={item.id}
                        title={item.title}
                        state={sigilStateForAtlas(item.state)}
                        size={26}
                      />
                      <span className="atlas-next-main">
                        <span className="atlas-next-title">{item.title}</span>
                        <span className="atlas-next-sub">{item.stateText}</span>
                      </span>
                      <NextLiveEta item={item} observe={observe} />
                    </button>
                  </li>
                ))}
              </ul>
            </section>
          )}

          {data.overview.liveToday.length > 0 && (
            <section className="atlas-dev-sec" aria-label="Live today">
              <div className="gk-section-head">
                <span>Live today</span>
                <span className="gk-num">{data.overview.liveToday.length}</span>
              </div>
              <ul className="atlas-today-list">
                {data.overview.liveToday.map(item => (
                  <li key={item.id}>
                    <a className="atlas-today-row" data-place={item.id} href={`#${item.href}`}>
                      <SheetQuestSigil id={item.id} title={item.title} state="live" size={24} />
                      <span className="atlas-today-title">{item.title}</span>
                      <span className="atlas-today-time gk-num">{clock(item.at)}</span>
                    </a>
                  </li>
                ))}
              </ul>
            </section>
          )}
        </>}
      </>}

      {data.kind === "needs" && <>
        <h2 ref={headingRef} tabIndex={-1} className="atlas-sheet-title">Needs you</h2>
        <ul className="atlas-needs-sheet-list">
          {data.entries.map(entry => (
            <li key={entry.id}>
              <NeedRow entry={entry} onOpen={onSelectQuest} onAct={onAct} onOpenHref={onOpenHref} />
            </li>
          ))}
        </ul>
      </>}
    </div>

    {/* Foot with ALL action buttons sits outside the scrolling body so buttons never slide under the bottom bar */}
    {data.kind === "quest" && (
      <footer className="atlas-sheet-foot">
        {!answering && !data.archived && !offline && (
          <MainButton
            q={data.quest}
            status={data.status}
            tell={(what, text) => onTell(data.quest.id, what, text)}
            canAct={true}
          />
        )}
        {!answering && !data.archived && !offline && (
          <Orders
            q={data.quest}
            tasks={data.tasks}
            tell={(what, text) => onTell(data.quest.id, what, text)}
            mainAction={data.status.act?.what}
            quiet
          />
        )}
        <a className="gk-btn atlas-sheet-open" data-kind="quiet" data-size="sm" href={`#${questPath(data.quest)}`}>Open</a>
      </footer>
    )}

    {data.kind === "wish" && (
      <footer className="atlas-sheet-foot">
        <a className="gk-btn atlas-sheet-open" data-kind="main" data-size="sm" href={`#w/${data.projectId}/chat/${data.messageId}`}>
          Open in chat
        </a>
        {data.steeredQuest && (
          <a className="gk-btn atlas-sheet-open" data-kind="quiet" data-size="sm" href={`#${questPath(data.steeredQuest)}`}>
            Open quest
          </a>
        )}
      </footer>
    )}

    {data.kind === "citadel" && (
      <footer className="atlas-sheet-foot">
        {data.delivered > 0 && (
          <a className="gk-btn atlas-sheet-open" data-kind="quiet" data-size="sm" href={`#w/${data.project.id}/board`}>Open List</a>
        )}
        <a className="gk-btn atlas-sheet-open" data-kind="quiet" data-size="sm" href={`#w/${data.project.id}/chat`}>Ask God</a>
      </footer>
    )}
  </aside>
})
