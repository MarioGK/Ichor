/**
 * Pure Blood Atlas data model: turns live Ichor documents into map places and links,
 * per-place sheet details, questGlance ETA/state sublines (Angel words, never Judge),
 * citadel counts, screen-reader reading list, and a cheap change key.
 * Zero DOM, React, or browser globals.
 */
import { eta, say, usual, type QuestEta, type Status } from "../../status.ts"
import type { Leader, Message, Project, Quest, Server, Task } from "../../types.ts"
import { counts } from "../counts.ts"
import { etaModel, questGlance } from "../game/glance.ts"
import type { QuestGlance } from "../game/types.ts"
import type { OutboxItem } from "../outbox.ts"
export type AtlasState =
  | "live"
  | "building"
  | "judging"
  | "stuck"
  | "needs-plan"
  | "needs-live"
  | "needs-model"
  | "waiting"
  | "planned"
  | "unknown"

export type CampaignIn = {
  id: string
  name: string
}

export type PlaceIn = {
  id: string
  title: string
  sub: string
  state: AtlasState
  needs: boolean
  campaign?: string
  hero?: string
}

export type LinkIn = {
  from: string
  to: string
}

export type AtlasModelInput = {
  project: Project
  quests: Quest[]
  tasks: Task[]
  messages: Message[]
  sending: OutboxItem[]
  leaders: Leader[]
  servers?: Server[]
  now?: number
  guest?: boolean
}

export type AtlasEtaSeen = {
  quest: string
  form: "full" | "short"
  text: string
}

function hasShownAmount(presentation: { middleMin?: number; upperMin?: number } | undefined): boolean {
  return !!presentation && (presentation.middleMin !== undefined || presentation.upperMin !== undefined)
}

export function fullEtaSeen(est: QuestEta | undefined, quest?: string): AtlasEtaSeen | undefined {
  if (!est?.known || !est.text) return undefined
  const presentation = est.presentation
  if (!hasShownAmount(presentation) || !presentation) return undefined
  if (quest !== undefined && presentation.quest !== quest) return undefined
  return { quest: presentation.quest, form: "full", text: est.text }
}

export function shortEtaSeen(est: QuestEta | undefined, quest?: string): AtlasEtaSeen | undefined {
  if (!est?.known || !est.short) return undefined
  const presentation = est.shortPresentation
  if (!hasShownAmount(presentation) || !presentation) return undefined
  if (quest !== undefined && presentation.quest !== quest) return undefined
  return { quest: presentation.quest, form: "short", text: est.short }
}

export type WishSub = "Sending" | "With the God" | "Not answered"

export type AtlasQuestPlace = {
  kind: "quest"
  id: string
  questId: string
  n: number
  title: string
  sub: string
  state: AtlasState
  needs: boolean
  status: Status
  glance: QuestGlance
  eta?: QuestEta
  hero?: string
  campaign?: { id: string; name: string; order: number }
}

export type AtlasWishPlace = {
  kind: "wish"
  id: string
  messageId: string
  title: string
  sub: WishSub
  state: "unknown"
  needs: false
  text: string
  at: number
  failed: boolean
  wrong?: string
}

export type AtlasPlaceDetail = AtlasQuestPlace | AtlasWishPlace

export type AtlasListGroup = "needs" | "stuck" | "running" | "waiting" | "planned" | "finished"

export type AtlasListEntry = {
  id: string
  group: AtlasListGroup
  kind: "quest" | "wish"
  title: string
  sub: string
  state: AtlasState
  needs: boolean
  questId?: string
  messageId?: string
  eta?: QuestEta
  summary: string
  campaign?: string
}

export type AtlasCitadelInfo = {
  delivered: number
  stuck: number
  active: number
  stuckIds: string[]
}

export type AtlasModel = {
  /** Campaigns, places and dependency links for the atlas. */
  campaigns: CampaignIn[]
  places: PlaceIn[]
  links: LinkIn[]
  /** Full details for each place on the map, keyed by place id. */
  byId: Record<string, AtlasPlaceDetail>
  /** Quests needing the owner, in priority order, for the top strip. */
  needs: AtlasQuestPlace[]
  /** Citadel growth, activity, and damage counts. */
  citadel: AtlasCitadelInfo
  /** Same map places in plain reading order (needs, stuck, running, waiting, planned, finished) for screen readers. */
  list: AtlasListEntry[]
  /** Cheap fingerprint that changes only when what is drawn on the map would change. */
  modelKey: string
}

/** Replace any remaining user-facing "Judge"/"Judging" words with "Angel" / "With the Angel". */
export function angelCopy(text: string): string {
  if (!/judg/i.test(text)) return text
  return text
    .replace(/\bThe Judge\b/g, "The Angel")
    .replace(/\bthe Judge\b/g, "the Angel")
    .replace(/\bA Judge\b/g, "An Angel")
    .replace(/\ba Judge\b/g, "an Angel")
    .replace(/\bJudge,\s*round\s+(\d+)/g, "Angel, round $1")
    .replace(/\bJudging\b/g, "With the Angel")
    .replace(/\bjudging\b/g, "with the Angel")
    .replace(/\bJudged\b/g, "Checked by the Angel")
    .replace(/\bjudged\b/g, "checked by the Angel")
    .replace(/\bJudge\b/g, "Angel")
    .replace(/\bjudge\b/g, "Angel")
}

/** Crisp 1-line label subline: state word plus short ETA from status.ts eta() ("Building · about 40 min"), never "Judge". */
function placeSubFromEta(q: Quest, state: AtlasState, glance: QuestGlance, questEta?: QuestEta): string {
  const short = questEta?.short
  const withEta = (label: string) => (short ? `${label} · ${short}` : label)
  const st = angelCopy(glance.state)

  if (state === "needs-plan") return withEta("Plan ready")
  if (state === "needs-live") return withEta("Ready for live")
  if (state === "needs-model") return withEta("Pick a model")
  if (state === "stuck") return "Stuck"
  if (state === "live") return q.report ? "Answered" : "Live"
  if (state === "planned") return withEta("Planned")
  if (state === "waiting") return q.state === "paused" ? "Paused" : withEta("Waiting")

  if (state === "judging") {
    const roundTag = q.round > 1 ? `Angel R${q.round}` : "Angel"
    return short ? `${roundTag} · ${short}` : (q.round > 1 ? `Angel, round ${q.round}` : "With the Angel")
  }

  // Building / Looking / Planning / Pushing / Going live
  if (q.state === "stuck" && q.help?.state === "looking") return "Looking"
  if (q.state === "planning") return withEta("Planning")
  if (q.state === "pushing" || q.state === "going") return withEta("Going live")
  if (st === "Joining") return withEta("Joining")
  if (st === "Repairing") return withEta("Repairing")
  if (st === "Quick check") return withEta(st)
  return withEta("Building")
}

function atlasStateOf(q: Quest): AtlasState {
  if (q.state === "stuck") {
    if (q.help?.state === "looking") return "building"
    if (q.help?.state === "waiting") return "waiting"
    return "stuck"
  }
  if (q.wants && q.state !== "delivered" && q.state !== "stopped") return "needs-model"
  switch (q.state) {
    case "asking": return "needs-plan"
    case "push?": return "needs-live"
    case "judging": return "judging"
    case "planning":
    case "working":
      return !q.anyway && q.behind?.length ? "waiting" : "building"
    case "pushing":
    case "going":
      return "building"
    case "paused": return "waiting"
    case "posted": return "planned"
    case "delivered": return "live"
    case "stopped": return "live"
  }
}

function wishTitleFrom(text: string, files?: { name: string }[], mediaCount = 0): string {
  const clean = text.replace(/\s+/g, " ").trim()
  if (!clean) {
    if (files?.length === 1 && files[0]!.name.trim()) return files[0]!.name.trim()
    if (mediaCount === 1) return "Attached file"
    if (mediaCount > 1) return `${mediaCount} attached files`
    return "New wish"
  }
  const max = 56
  if (clean.length <= max) return clean
  const head = clean.slice(0, max - 1)
  if (/\s/.test(clean[max - 1]!)) return `${head.trimEnd()}…`
  const sp = head.lastIndexOf(" ")
  return `${(sp > 12 ? head.slice(0, sp) : head).trimEnd()}…`
}

function listGroupOf(detail: AtlasPlaceDetail): AtlasListGroup {
  if (detail.needs) return "needs"
  if (detail.state === "stuck") return "stuck"
  if (detail.state === "judging" || detail.state === "building" || detail.state === "unknown") return "running"
  if (detail.state === "waiting") return "waiting"
  if (detail.state === "planned") return "planned"
  return "finished"
}

const GROUP_ORDER: Record<AtlasListGroup, number> = {
  needs: 0,
  stuck: 1,
  running: 2,
  waiting: 3,
  planned: 4,
  finished: 5,
}

function needsSubOrder(s: AtlasState): number {
  if (s === "stuck") return 0
  if (s === "needs-model") return 1
  if (s === "needs-plan") return 2
  if (s === "needs-live") return 3
  return 4
}

/** Cheap fingerprint of what actually affects the map drawing (ignoring live ticks and non-visual fields). */
export function modelKey(m: Pick<AtlasModel, "campaigns" | "places" | "links" | "citadel">): string {
  const parts: string[] = [
    `C:${m.citadel.delivered}/${m.citadel.stuck}/${m.citadel.active}`,
  ]
  for (const c of m.campaigns) {
    parts.push(`G:${c.id}=${c.name}`)
  }
  for (const p of m.places) {
    // Include shown label words (`sub`) so the map redraws only when shown words change, never every second.
    parts.push(`P:${p.id}|${p.state}|${p.needs ? 1 : 0}|${p.campaign ?? ""}|${p.hero ?? ""}|${p.title}|${p.sub}`)
  }
  for (const l of m.links) {
    parts.push(`L:${l.from}>${l.to}`)
  }
  return parts.join("\n")
}

/** Builds the Blood Atlas model for a workspace from live Ichor documents. */
export function atlasModel(input: AtlasModelInput): AtlasModel {
  const { project, quests, tasks, messages, sending, leaders, servers, now } = input
  const guest = !!input.guest
  const archived = !!project.archived
  const allCounts = counts({ projects: [project], quests, tasks, guest, now })
  const scope = allCounts.forProject(project.id)

  const projectQuests = quests.filter(q => q.project === project.id)
  const titleByN = new Map<number, string>()
  const questNoteIds = new Set<string>()
  for (const q of projectQuests) {
    if (q.n !== undefined) titleByN.set(q.n, q.title)
    for (const nid of q.notes ?? []) questNoteIds.add(nid)
  }

  const tasksByQuest = new Map<string, Task[]>()
  for (const t of tasks) {
    let arr = tasksByQuest.get(t.quest)
    if (!arr) tasksByQuest.set(t.quest, arr = [])
    arr.push(t)
  }

  const leaderById = new Map<string, Leader>()
  for (const l of leaders) {
    if (l.project === project.id) leaderById.set(l.id, l)
  }

  // Stopped quests stay off the map (only in the List/Board).
  const mapQuests = projectQuests.filter(q => q.state !== "stopped")

  // Collect and sort campaigns by order.
  const campMap = new Map<string, { id: string; name: string; order: number }>()
  for (const q of mapQuests) {
    if (!q.campaign) continue
    const prev = campMap.get(q.campaign.id)
    if (!prev || q.campaign.order < prev.order) {
      campMap.set(q.campaign.id, { id: q.campaign.id, name: q.campaign.name, order: q.campaign.order })
    }
  }
  const sortedCampaigns = [...campMap.values()].sort((a, b) => a.order - b.order || a.id.localeCompare(b.id))
  const campaigns: CampaignIn[] = sortedCampaigns.map(c => ({ id: c.id, name: c.name }))

  const byId: Record<string, AtlasPlaceDetail> = {}
  const campQuestsMap = new Map<string, Quest[]>()
  for (const c of sortedCampaigns) campQuestsMap.set(c.id, [])
  const loneQuests: Quest[] = []

  let delivered = 0
  const stuckIds: string[] = []
  const needsList: AtlasQuestPlace[] = []

  const questPlaceIn = new Map<string, PlaceIn>()

  // Build usual() forecast ONCE per workspace for status.ts eta(), plus questGlance model for Now/Left.
  const projectUsual = usual(projectQuests, tasks, project.id, { live: !!project.live })
  const projectEtaModel = etaModel(projectQuests, tasks, project.id, tasksByQuest, { now })

  for (const q of mapQuests) {
    const state = atlasStateOf(q)
    const needs = allCounts.questGroup.get(q.id) === "you"
    const qTasks = tasksByQuest.get(q.id) ?? []
    const rawStatus = say(q, qTasks, {
      ask: project.push === "ask",
      live: !!project.live,
      archived,
      guest,
      title: n => titleByN.get(n),
      now,
    })
    const status: Status = {
      ...rawStatus,
      now: angelCopy(rawStatus.now),
      next: angelCopy(rawStatus.next),
      you: angelCopy(rawStatus.you),
    }

    const glance = questGlance(q, {
      tasks: qTasks,
      project,
      quests: projectQuests,
      leaders,
      servers,
      etaModel: projectEtaModel,
      now,
      guest,
    })

    const questEta = eta(q, qTasks, projectUsual, {
      now,
      live: !!project.live,
      archived,
      guest,
    })

    const sub = placeSubFromEta(q, state, glance, questEta)

    // Hero is the id of the Leader of q.hero, only while the quest is at work.
    const atWork = !archived && (state === "building" || state === "judging")
    const hero = atWork && q.hero && leaderById.has(q.hero) ? leaderById.get(q.hero)!.id : undefined

    if (q.state === "delivered") delivered++
    if (state === "stuck") stuckIds.push(q.id)

    const detail: AtlasQuestPlace = {
      kind: "quest",
      id: q.id,
      questId: q.id,
      n: q.n,
      title: q.title,
      sub,
      state,
      needs,
      status,
      glance,
      ...(questEta ? { eta: questEta } : {}),
      ...(hero ? { hero } : {}),
      ...(q.campaign ? { campaign: q.campaign } : {}),
    }
    byId[q.id] = detail
    if (needs) needsList.push(detail)

    questPlaceIn.set(q.id, {
      id: q.id,
      title: q.title,
      sub,
      state,
      needs,
      ...(q.campaign ? { campaign: q.campaign.id } : {}),
      ...(hero ? { hero } : {}),
    })

    if (q.campaign && campQuestsMap.has(q.campaign.id)) {
      campQuestsMap.get(q.campaign.id)!.push(q)
    } else {
      loneQuests.push(q)
    }
  }

  // Wishes: open owner messages + outbox sending items for this project, each id once, excluding any that became a quest.
  const msgById = new Map<string, Message>()
  for (const m of messages) {
    if (m.project === project.id) msgById.set(m.id, m)
  }

  const wishDetails: AtlasWishPlace[] = []
  const seenWishIds = new Set<string>()

  for (const m of messages) {
    if (m.project !== project.id || m.from !== "you") continue
    if (m.note !== "open") continue
    if (m.became?.kind === "quest" || questNoteIds.has(m.id)) continue
    if (seenWishIds.has(m.id)) continue
    seenWishIds.add(m.id)

    const id = `wish-${m.id}`
    const failed = m.state === "failed"
    const sub: WishSub = failed ? "Not answered" : "With the God"
    const title = wishTitleFrom(m.text, undefined, m.media?.length ?? 0)
    wishDetails.push({
      kind: "wish",
      id,
      messageId: m.id,
      title,
      sub,
      state: "unknown",
      needs: false,
      text: m.text,
      at: m.at,
      failed,
    })
  }

  for (const s of sending) {
    if (s.target.project !== project.id) continue
    if (seenWishIds.has(s.id) || questNoteIds.has(s.id)) continue
    const stored = msgById.get(s.id)
    if (stored) continue
    seenWishIds.add(s.id)

    const id = `wish-${s.id}`
    const failed = !!s.wrong
    const sub: WishSub = failed ? "Not answered" : "Sending"
    const title = wishTitleFrom(s.text, s.files, s.media?.length ?? 0)
    wishDetails.push({
      kind: "wish",
      id,
      messageId: s.id,
      title,
      sub,
      state: "unknown",
      needs: false,
      text: s.text,
      at: s.at,
      failed,
      ...(s.wrong ? { wrong: s.wrong } : {}),
    })
  }

  wishDetails.sort((a, b) => a.at - b.at || a.messageId.localeCompare(b.messageId))
  for (const w of wishDetails) byId[w.id] = w

  // Assemble places: campaign quests (ordered by campaign order, then n), then lone quests (ordered by n), then wishes (ordered by time).
  const places: PlaceIn[] = []
  for (const c of sortedCampaigns) {
    const qs = campQuestsMap.get(c.id)!
    qs.sort((a, b) => a.n - b.n || a.id.localeCompare(b.id))
    for (const q of qs) places.push(questPlaceIn.get(q.id)!)
  }

  loneQuests.sort((a, b) => a.n - b.n || a.id.localeCompare(b.id))
  for (const q of loneQuests) places.push(questPlaceIn.get(q.id)!)

  for (const w of wishDetails) {
    places.push({
      id: w.id,
      title: w.title,
      sub: w.sub,
      state: "unknown",
      needs: false,
    })
  }

  // Links from q.behind of quests that are not delivered or stopped.
  const activeByN = new Map<number, Quest>()
  for (const q of mapQuests) {
    if (q.state !== "delivered") activeByN.set(q.n, q)
  }
  const links: LinkIn[] = []
  const seenLinks = new Set<string>()
  const orderedActive = [...mapQuests].filter(q => q.state !== "delivered").sort((a, b) => a.n - b.n || a.id.localeCompare(b.id))
  for (const q of orderedActive) {
    for (const behindN of q.behind ?? []) {
      const dep = activeByN.get(behindN)
      if (!dep || dep.id === q.id) continue
      const key = `${dep.id}->${q.id}`
      if (seenLinks.has(key)) continue
      seenLinks.add(key)
      links.push({ from: dep.id, to: q.id })
    }
  }

  // Sort needs strip by urgency then newest quest number.
  needsList.sort((a, b) => needsSubOrder(a.state) - needsSubOrder(b.state) || b.n - a.n || a.id.localeCompare(b.id))

  // Screen-reader reading list: every map place in reading order (needs, stuck, running, waiting, planned, finished).
  const list: AtlasListEntry[] = places.map(p => {
    const detail = byId[p.id]!
    const group = listGroupOf(detail)
    if (detail.kind === "quest") {
      const baseSummary = `${detail.status.now} ${detail.status.needs ? detail.status.you : detail.status.next}`.trim()
      const etaBits = detail.eta ? [detail.eta.text, detail.eta.longer].filter(Boolean).join(". ") : ""
      const summary = etaBits ? `${baseSummary} ${etaBits}.`.replace(/\.\.$/, ".") : baseSummary
      return {
        id: detail.id,
        group,
        kind: "quest",
        title: detail.title,
        sub: detail.sub,
        state: detail.state,
        needs: detail.needs,
        questId: detail.questId,
        ...(detail.eta ? { eta: detail.eta } : {}),
        summary,
        ...(detail.campaign ? { campaign: detail.campaign.name } : {}),
      }
    }
    const cleanText = detail.text.replace(/\s+/g, " ").trim()
    return {
      id: detail.id,
      group,
      kind: "wish",
      title: detail.title,
      sub: detail.sub,
      state: "unknown",
      needs: false,
      messageId: detail.messageId,
      summary: cleanText ? `${detail.sub}: ${cleanText}` : detail.sub,
    }
  })

  list.sort((a, b) => {
    const ga = GROUP_ORDER[a.group]
    const gb = GROUP_ORDER[b.group]
    if (ga !== gb) return ga - gb
    if (a.group === "needs" && b.group === "needs") {
      const sa = needsSubOrder(a.state)
      const sb = needsSubOrder(b.state)
      if (sa !== sb) return sa - sb
    }
    const da = byId[a.id]!
    const db = byId[b.id]!
    if (da.kind === "quest" && db.kind === "quest") return db.n - da.n || a.id.localeCompare(b.id)
    if (da.kind === "wish" && db.kind === "wish") return da.at - db.at || a.id.localeCompare(b.id)
    return da.kind === "quest" ? -1 : 1
  })

  const citadel: AtlasCitadelInfo = { delivered, stuck: stuckIds.length, active: scope.running, stuckIds }
  const key = modelKey({ campaigns, places, links, citadel })

  return {
    campaigns,
    places,
    links,
    byId,
    needs: needsList,
    citadel,
    list,
    modelKey: key,
  }
}
