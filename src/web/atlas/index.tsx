/**
 * The Blood Atlas: start page of a God (kit.tsx head, needs strip, engraved SVG map with forged quest sigils
 * and growing Citadel, 1440px godGlance command panel / phone bottom sheet, clean unseen God reply, shared Composer).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import type { StatusAction } from "../../status.ts"
import type { Project, Quest, Task } from "../../types.ts"
import { Composer, Outbox } from "../composer.tsx"
import { liveCounts } from "../counts.ts"
import { Button, Glyph, Tag, useClock } from "../game/kit.tsx"
import type { Doing } from "../game/types.ts"
import { isSameDay, projectGodGlance } from "../game/world.tsx"
import { order, useAllTasks, useLive, type State } from "../live.ts"
import { useOutbox } from "../outbox.ts"
import { questPath } from "../ui.tsx"
import { go, Tile } from "../ui.tsx"
import css from "./atlas.css" with { type: "text" }
import type { AtlasState, PlaceLayout } from "./layout.ts"
import { AtlasMap } from "./map.tsx"
import { angelCopy, atlasModel, type AtlasPlaceDetail } from "./model.ts"
import { needsEntries, NeedsStrip } from "./needs.tsx"
import { chatSeenAt, latestUnseenReply, oneLineReply } from "./seen.ts"
import {
  AtlasSheetView,
  type CitadelOverview,
  type LiveTodayItem,
  type NextLiveItem,
  type ServerSummaryItem,
  type SheetData,
  type WishStatusKind,
} from "./sheet.tsx"

const EMPTY_NAMES: string[] = []
const WIDE_QUERY = "(min-width: 1180px)"

type Selection =
  | { kind: "quest"; questId: string }
  | { kind: "wish"; messageId: string; text: string }
  | { kind: "folded"; foldId: string; title: string; state: AtlasState; campaign?: string; ids: string[] }
  | { kind: "citadel" }
  | { kind: "needs" }
  | null

function useIsWide(): boolean {
  const [wide, setWide] = useState(() =>
    typeof window !== "undefined" && typeof matchMedia === "function" ? matchMedia(WIDE_QUERY).matches : false,
  )
  useEffect(() => {
    if (typeof matchMedia !== "function") return
    const mq = matchMedia(WIDE_QUERY)
    const onChange = () => setWide(mq.matches)
    onChange()
    mq.addEventListener?.("change", onChange)
    return () => mq.removeEventListener?.("change", onChange)
  }, [])
  return wide
}

function usePageHidden(): boolean {
  const [hidden, setHidden] = useState(() => (typeof document !== "undefined" ? document.hidden : false))
  useEffect(() => {
    if (typeof document === "undefined") return
    const onVis = () => setHidden(document.hidden)
    document.addEventListener("visibilitychange", onVis)
    return () => document.removeEventListener("visibilitychange", onVis)
  }, [])
  return hidden
}

/** Pure Blood Atlas overview & head numbers for a God, driven strictly by src/web/counts.ts. */
export function buildAtlasOverview(
  project: Project,
  live: State,
  tasks: readonly Task[],
  clockNow: number,
  modelById: Record<string, AtlasPlaceDetail> = {},
): { citadelOverview: CitadelOverview; runningCount: number; agentsCount: number; needsCount: number } {
  const scope = liveCounts(live, tasks, clockNow).forProject(project.id)
  const glance = projectGodGlance(project, live, tasks, clockNow)
  const questById = new Map<string, Quest>()
  for (const q of live.quest) {
    if (q.project === project.id) questById.set(q.id, q)
  }

  const nowItems: Doing[] = []
  const nowQuestByKey: Record<string, string> = {}
  const nowHrefByKey: Record<string, string> = {}
  const serverHits = new Map<string, number>()

  for (const a of scope.agents) {
    const whoClean = angelCopy(a.who)
    const doesClean = angelCopy(a.does)
    const genericDoes = /^the angel tries everything/i.test(doesClean) || /^joins it with/i.test(doesClean)
    const who = a.kind === "judge" && a.questN !== undefined ? `Angel · #${a.questN}` : whoClean
    const qTitle = a.questId ? questById.get(a.questId)?.title : undefined
    const does = genericDoes && qTitle ? qTitle : doesClean
    nowItems.push({ ...a, who, does })
    if (a.questId) {
      nowQuestByKey[a.key] = a.questId
    } else {
      nowHrefByKey[a.key] = `w/${project.id}/chat`
    }
    if (a.server) serverHits.set(a.server, (serverHits.get(a.server) ?? 0) + 1)
  }

  // Next to go live: Angel / going-live first, then lowest ETA (from status.ts eta())
  const nextLive: NextLiveItem[] = glance.running
    .map(qg => {
      const detail = modelById[qg.id]
      const qDetail = detail?.kind === "quest" ? detail : undefined
      const st: AtlasState = qDetail ? qDetail.state : "building"
      const qEta = qDetail?.eta
      const etaMin = qEta?.known ? qEta.middle / 60_000 : (st === "judging" ? 15 : 999)
      return {
        id: qg.id,
        n: qg.n,
        title: qg.title,
        state: st,
        stateText: angelCopy(qg.state),
        eta: qEta?.short,
        etaMin,
      }
    })
    .sort((a, b) => {
      const aScore = (a.state === "judging" ? -20 : 0) + a.etaMin
      const bScore = (b.state === "judging" ? -20 : 0) + b.etaMin
      return aScore - bScore || b.n - a.n
    })
    .slice(0, 6)

  // Quests delivered today
  const liveToday: LiveTodayItem[] = []
  for (const q of questById.values()) {
    if (q.state !== "delivered") continue
    const at = q.ended ?? q.at
    if (!isSameDay(at, clockNow)) continue
    liveToday.push({ id: q.id, n: q.n, title: q.title, at, href: questPath(q) })
  }
  liveToday.sort((a, b) => b.at - a.at)

  // Servers carrying work or available in fleet (agents per server come from the same shared list)
  const servers: ServerSummaryItem[] = live.server
    .map(s => ({
      name: s.id,
      up: s.on && (s.load ? s.load.online : true),
      active: serverHits.get(s.id) ?? 0,
    }))
    .sort((a, b) => b.active - a.active || Number(b.up) - Number(a.up) || a.name.localeCompare(b.name))
    .slice(0, 6)

  const citadelOverview: CitadelOverview = {
    now: nowItems,
    nowQuestByKey,
    nowHrefByKey,
    nextLive,
    liveToday: liveToday.slice(0, 5),
    servers,
    stats: glance.stats,
    clockNow,
  }
  return {
    citadelOverview,
    runningCount: scope.running,
    agentsCount: scope.agentsCount,
    needsCount: scope.needsYou,
  }
}

/** Pure Blood Atlas header bar so tests can render it directly without a browser. */
export function AtlasHead({
  project,
  runningCount,
  onBack,
  onSetup,
}: {
  project: Project
  runningCount: number
  onBack?: () => void
  onSetup?: () => void
}) {
  const cleanRepo = project.url?.replace(/^(https:\/\/|ssh:\/\/|git@)/, "").replace(/\.git$/, "")
  return (
    <header className="bar-top atlas-head">
      <Button
        kind="quiet"
        size="sm"
        className="back atlas-head-icon"
        aria-label="All Gods"
        icon={<Glyph name="back" size={16} />}
        onClick={onBack ?? (() => go("menu"))}
      >
        {""}
      </Button>
      <Tile kind="workspace" id={project.id} />
      <div className="who">
        <div className="atlas-who-line">
          <h1>{project.name}</h1>
          {runningCount > 0 && (
            <Tag tone="run" size="sm" pulse>
              {runningCount} running
            </Tag>
          )}
        </div>
        {cleanRepo && <small>{cleanRepo}</small>}
      </div>
      <nav className="atlas-nav" aria-label="Workspace views">
        <a className="gk-btn" data-kind="quiet" data-size="sm" href={`#w/${project.id}/chat`}>
          <Glyph name="chat" size={15} />
          <span>God</span>
        </a>
        <a className="gk-btn" data-kind="quiet" data-size="sm" href={`#w/${project.id}/board`}>
          <Glyph name="quests" size={15} />
          <span>List</span>
        </a>
      </nav>
      <Button
        kind="quiet"
        size="sm"
        className="atlas-head-icon"
        aria-label="Settings of the workspace"
        title="Workspace settings"
        icon={<Glyph name="tune" size={16} />}
        onClick={onSetup ?? (() => go(`w/${project.id}/setup`))}
      >
        {""}
      </Button>
    </header>
  )
}

export default function Atlas({ project }: { project: Project }) {
  const live = useLive()
  const tasks = useAllTasks()
  const outbox = useOutbox()
  const wide = useIsWide()
  const pageHidden = usePageHidden()
  const clockNow = useClock()
  const etaNow = Math.floor(clockNow / 60_000) * 60_000

  const [selection, setSelection] = useState<Selection>(null)
  const [announcement, setAnnouncement] = useState("")

  const sheetRef = useRef<HTMLElement | null>(null)
  const headingRef = useRef<HTMLHeadingElement | null>(null)
  const returnFocusRef = useRef<HTMLElement | null>(null)

  const target = useCallback((_text: string) => ({ project: project.id }), [project.id])

  const sending = useMemo(
    () => outbox.filter(m => (!live.me?.id || m.person === live.me.id) && m.target.project === project.id),
    [outbox, live.me?.id, project.id],
  )

  const scope = liveCounts(live, tasks, clockNow).forProject(project.id)

  const model = useMemo(
    () => atlasModel({
      project,
      quests: live.quest,
      tasks,
      messages: live.message,
      sending,
      leaders: live.leader,
      servers: live.server,
      now: etaNow,
    }),
    [project, live.quest, tasks, live.message, sending, live.leader, live.server, etaNow],
  )

  const stripEntries = useMemo(
    () => needsEntries(project, live.quest, tasks, clockNow, {
      scope,
      messages: live.message,
      users: live.user,
      settings: live.settings[0],
    }),
    [project, live.quest, tasks, clockNow, scope, live.message, live.user, live.settings],
  )

  const { leaderAvatars, leaderNames } = useMemo(() => {
    const avatars: Record<string, number> = {}
    const names: Record<string, string> = {}
    for (const l of live.leader) {
      if (l.project === project.id) {
        avatars[l.id] = l.avatar
        names[l.id] = l.name
      }
    }
    return { leaderAvatars: avatars, leaderNames: names }
  }, [live.leader, project.id])

  const questById = useMemo(() => {
    const map = new Map<string, Quest>()
    for (const q of live.quest) {
      if (q.project === project.id) map.set(q.id, q)
    }
    return map
  }, [live.quest, project.id])

  const campNameById = useMemo(() => {
    const map = new Map<string, string>()
    for (const c of model.campaigns) map.set(c.id, c.name)
    return map
  }, [model.campaigns])

  const unseen = useMemo(
    () => latestUnseenReply(project.id, live.message, chatSeenAt(project.id)),
    [project.id, live.message],
  )

  // Rich God Glance developer command overview for the 1440px default / Citadel side panel
  const { citadelOverview, runningCount } = useMemo(
    () => buildAtlasOverview(project, live, tasks, clockNow, model.byId),
    [project, live, tasks, clockNow, model.byId],
  )

  // Politely announce whenever a new quest enters "Needs you"
  const prevNeedsRef = useRef<Set<string> | null>(null)
  useEffect(() => {
    const ids = new Set(stripEntries.map(e => e.id))
    const prev = prevNeedsRef.current
    prevNeedsRef.current = ids
    if (!prev) return
    const added = stripEntries.filter(e => !prev.has(e.id))
    if (!added.length) return
    const first = added[0]!
    setAnnouncement(
      added.length === 1
        ? `Needs you: ${first.title}. ${first.you}`
        : `${added.length} new quests need you, starting with ${first.title}. ${first.you}`,
    )
  }, [stripEntries])

  const findQuestFromWish = useCallback((messageId: string): Quest | undefined => {
    for (const q of questById.values()) {
      if (q.notes?.includes(messageId) && model.byId[q.id]) return q
    }
    const msg = live.message.find(m => m.id === messageId && m.project === project.id)
    if (msg?.became?.kind === "quest" && msg.became.quest) {
      const q = questById.get(msg.became.quest)
      if (q && model.byId[q.id]) return q
    }
    return undefined
  }, [questById, model.byId, live.message, project.id])

  useEffect(() => {
    if (!selection) return
    if (selection.kind === "quest") {
      if (!model.byId[selection.questId]) setSelection(null)
    } else if (selection.kind === "wish") {
      const became = findQuestFromWish(selection.messageId)
      if (became) {
        setSelection({ kind: "quest", questId: became.id })
        return
      }
      const inModel = !!model.byId[`wish-${selection.messageId}`]
      const inMessages = live.message.some(m => m.id === selection.messageId && m.project === project.id)
      const inOutbox = sending.some(s => s.id === selection.messageId)
      if (!inModel && !inMessages && !inOutbox) {
        setSelection(null)
      }
    } else if (selection.kind === "needs") {
      if (!stripEntries.length) setSelection(null)
    } else if (selection.kind === "folded") {
      const hasAny = selection.ids.some(id => !!model.byId[id])
      if (!hasAny) setSelection(null)
    }
  }, [selection, model.byId, live.message, project.id, sending, stripEntries.length, findQuestFromWish])

  const focusSheetSoon = useCallback(() => {
    requestAnimationFrame(() => {
      headingRef.current?.focus({ preventScroll: true })
    })
  }, [])

  const openSelection = useCallback((next: Selection) => {
    if (typeof document !== "undefined") {
      const active = document.activeElement
      if (active instanceof HTMLElement && !sheetRef.current?.contains(active)) {
        returnFocusRef.current = active
      }
    }
    setSelection(next)
    if (next && !wide) focusSheetSoon()
  }, [wide, focusSheetSoon])

  const closeSheet = useCallback(() => {
    setSelection(null)
    const back = returnFocusRef.current
    returnFocusRef.current = null
    if (back && back.isConnected) {
      requestAnimationFrame(() => back.focus({ preventScroll: true }))
    }
  }, [])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented) return
      if ((e.target as Element | null)?.closest?.(".atlas .write")) return
      if (selection !== null) {
        e.preventDefault()
        closeSheet()
      }
    }
    addEventListener("keydown", onKey)
    return () => removeEventListener("keydown", onKey)
  }, [selection, closeSheet])

  const selectQuest = useCallback((questId: string) => {
    openSelection({ kind: "quest", questId })
  }, [openSelection])

  const selectEntry = useCallback((id: string) => {
    const detail = model.byId[id]
    if (!detail) return
    if (detail.kind === "quest") {
      openSelection({ kind: "quest", questId: detail.questId })
    } else {
      openSelection({ kind: "wish", messageId: detail.messageId, text: detail.text })
    }
  }, [model.byId, openSelection])

  const selectPlace = useCallback((place: PlaceLayout) => {
    if (place.kind === "folded") {
      openSelection({
        kind: "folded",
        foldId: place.id,
        title: place.title,
        state: place.state,
        campaign: place.campaign,
        ids: place.ids,
      })
      return
    }
    selectEntry(place.id)
  }, [openSelection, selectEntry])

  const selectCitadel = useCallback(() => {
    openSelection({ kind: "citadel" })
  }, [openSelection])

  const openNeedsSheet = useCallback(() => {
    openSelection({ kind: "needs" })
  }, [openSelection])

  const clearSelection = useCallback(() => {
    if (selection !== null) closeSheet()
  }, [selection, closeSheet])

  const onTell = useCallback((id: string, what: string, text?: string) => {
    return order("quest", { id, what, ...(text !== undefined ? { text } : {}) })
  }, [])

  const onAct = useCallback((id: string, act: StatusAction) => {
    order("quest", { id, what: act.what, ...(act.text !== undefined ? { text: act.text } : {}) })
  }, [])

  const buildQuestSheet = (questId: string): SheetData | null => {
    const detail = model.byId[questId]
    const quest = questById.get(questId)
    if (!detail || detail.kind !== "quest" || !quest) return null
    return {
      kind: "quest",
      quest,
      status: detail.status,
      glance: detail.glance,
      eta: detail.eta,
      archived: !!project.archived,
      campaignName: detail.campaign?.name,
    }
  }

  const buildCitadelSheet = (): SheetData => {
    const stuck = model.citadel.stuckIds
      .map(id => {
        const q = questById.get(id)
        const d = model.byId[id]
        return q && d?.kind === "quest" ? { quest: q, status: d.status } : null
      })
      .filter((x): x is { quest: Quest; status: typeof x extends { status: infer S } ? S : never } => x !== null)
    return {
      kind: "citadel",
      project,
      delivered: model.citadel.delivered,
      stuck,
      archived: !!project.archived,
      overview: citadelOverview,
    }
  }

  let sheetData: SheetData | null = null
  if (selection) {
    if (selection.kind === "quest") {
      sheetData = buildQuestSheet(selection.questId)
    } else if (selection.kind === "wish") {
      const became = findQuestFromWish(selection.messageId)
      if (became) {
        sheetData = buildQuestSheet(became.id)
      } else {
        const msg = live.message.find(m => m.id === selection.messageId && m.project === project.id)
        const queued = sending.find(s => s.id === selection.messageId)
        let statusKind: WishStatusKind = "with-god"
        let why: string | undefined
        let steeredQuest: Quest | undefined
        if (msg) {
          if (msg.note === "open" && !msg.wake) {
            if (msg.state === "failed") statusKind = "failed"
            else if (project.reading?.includes(msg.id)) statusKind = "reading"
            else statusKind = "with-god"
          } else if (msg.became?.kind === "answer") {
            statusKind = "answered"
          } else if (msg.became?.kind === "dropped") {
            statusKind = "dropped"
            why = msg.became.why
          } else if (msg.became?.kind === "steer") {
            statusKind = "steered"
            steeredQuest = msg.became.quest ? questById.get(msg.became.quest) : undefined
          } else {
            statusKind = "done"
          }
        } else if (queued) {
          statusKind = queued.wrong ? "failed" : "sending"
          why = queued.wrong
        }
        sheetData = {
          kind: "wish",
          messageId: selection.messageId,
          projectId: project.id,
          text: msg?.text ?? queued?.text ?? selection.text,
          statusKind,
          why,
          steeredQuest,
        }
      }
    } else if (selection.kind === "folded") {
      const foldQuests: { quest: Quest; sub: string }[] = []
      const foldWishes: { messageId: string; projectId: string; title: string; sub: string }[] = []
      for (const id of selection.ids) {
        const d = model.byId[id]
        if (!d) continue
        if (d.kind === "quest") {
          const q = questById.get(d.questId)
          if (q) foldQuests.push({ quest: q, sub: d.sub })
        } else {
          foldWishes.push({ messageId: d.messageId, projectId: project.id, title: d.title, sub: d.sub })
        }
      }
      sheetData = {
        kind: "folded",
        foldId: selection.foldId,
        title: selection.title,
        state: selection.state,
        campaignName: selection.campaign ? campNameById.get(selection.campaign) : undefined,
        quests: selection.state === "live" ? foldQuests.sort((a, b) => (b.quest.ended ?? b.quest.at) - (a.quest.ended ?? a.quest.at)) : foldQuests,
        wishes: foldWishes,
      }
    } else if (selection.kind === "citadel") {
      sheetData = buildCitadelSheet()
    } else if (selection.kind === "needs") {
      sheetData = { kind: "needs", entries: stripEntries }
    }
  } else if (wide) {
    // From 1180px: right panel shows first needing quest if any, else the full God Glance developer command panel!
    const firstNeedQuest = stripEntries.find(e => !e.kind || e.kind === "quest")
    sheetData = (firstNeedQuest ? buildQuestSheet(firstNeedQuest.id) : null) ?? buildCitadelSheet()
  }

  const sheetOpen = wide ? true : sheetData !== null
  const canClose = !wide || selection !== null
  const activeSelectedId =
    sheetData?.kind === "quest" ? sheetData.quest.id
      : sheetData?.kind === "wish" ? `wish-${sheetData.messageId}`
      : sheetData?.kind === "folded" ? sheetData.foldId
      : sheetData?.kind === "citadel" ? "citadel"
      : null

  return <main className="atlas" data-hidden={pageHidden || undefined}>
    <style>{css}</style>
    <AtlasHead project={project} runningCount={runningCount} />

    <NeedsStrip
      project={project}
      entries={stripEntries}
      onOpen={selectQuest}
      onOpenHref={go}
      onMore={openNeedsSheet}
      moreOpen={selection?.kind === "needs"}
    />

    <div className="atlas-workspace">
      <div className="atlas-stage-col">
        <AtlasMap
          project={project}
          model={model}
          leaderAvatars={leaderAvatars}
          leaderNames={leaderNames}
          selectedId={sheetOpen ? activeSelectedId : null}
          announcement={announcement}
          onSelectPlace={selectPlace}
          onSelectEntry={selectEntry}
          onSelectCitadel={selectCitadel}
          onClearSelection={clearSelection}
        />

        {unseen && <a className="atlas-reply" href={`#w/${project.id}/chat/${unseen.id}`}>
          <Glyph name="chat" size={14} />
          <span className="atlas-reply-who">God</span>
          <span className="atlas-reply-text">{oneLineReply(unseen)}</span>
        </a>}

        {project.archived ? <>
          <Outbox chat={project.id} open={live.state === "open"} />
          <div className="archived-bar" role="status">
            <p>This workspace is archived. Nothing runs.</p>
            <Button kind="main" size="sm" onClick={() => order("project", { id: project.id, archived: false })}>
              Bring it back
            </Button>
          </div>
        </> : <Composer
          chat={project.id}
          target={target}
          names={EMPTY_NAMES}
          speech={live.speech}
          open={live.state === "open"}
          placeholder={`Write to ${project.name}`}
        />}
      </div>

      <AtlasSheetView
        data={sheetData}
        open={sheetOpen}
        canClose={canClose}
        onClose={closeSheet}
        onTell={onTell}
        onAct={onAct}
        onSelectQuest={selectQuest}
        onOpenHref={go}
        sheetRef={sheetRef}
        headingRef={headingRef}
      />
    </div>
  </main>
}
