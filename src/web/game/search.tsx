import { reviewed } from "../../quest-confirmation.ts"
/**
 * Fast keyboard command & search palette:
 * Finds quests, messages, heroes (Leaders), settings, and executable moves ("pause quest 14", "open servers")
 * instantly at 0ms locally (even offline), merged with debounced server deep search for tasks/results/tavern/memory.
 */
import { useEffect, useId, useMemo, useRef, useState, useSyncExternalStore, type ReactNode, type RefObject } from "react"
import type { Hit, HitKind } from "../../search.ts"
import { parseQuestSearch, type QuestFilters, type QuestSearch } from "../../search-language.ts"
import type { Project, Quest } from "../../types.ts"
import { overAt } from "../../clock.ts"
import { can, isOwner } from "../../rights.ts"
import type { ActionWhat } from "../../status.ts"
import { addIsOpen, openAdd, parseRepoInput } from "../add-state.ts"
import { feel } from "../effects/feel.ts"
import { onFound, order, useLiveSlice, type State } from "../live.ts"
import { resolveNoteRoute } from "../routes.ts"
import { questPath } from "../ui.tsx"
import { busy, go, over, short, Tile } from "../ui.tsx"
import { BeingArt, SvgArt } from "./art.tsx"
import { useArtTone } from "./gate.tsx"
import { Button, pushToast, Tag } from "./kit.tsx"
import { cleanQuestFilters, QuestFilterBar, type QuestFilterKey } from "./search-filters.tsx"
import {
  canAccessDecisionProject,
  isDecisionHit,
  resolveDecisionLinks,
  SearchDecisionRow,
  type DecisionHit,
  type DecisionLinks,
} from "./search-decision.tsx"
import { anyUiIcon, type AnyUiIconName } from "./sigil/icons-more.ts"
import { uiIcon, type SigilTone } from "./sigil/icons.ts"
import "./search.css"

// ==========================================================================
// 1. SHARED OPEN/CLOSE STATE & JUMP SIGNAL (exact compatibility with old search.tsx)
// ==========================================================================

let isOpen = false
let restoreEl: HTMLElement | null = null
const openListeners = new Set<() => void>()
const subscribeOpen = (f: () => void) => (openListeners.add(f), () => void openListeners.delete(f))
const tellOpen = () => { for (const f of openListeners) f() }

let jumpSeq = 0
const jumpListeners = new Set<() => void>()
const subscribeJump = (f: () => void) => (jumpListeners.add(f), () => void jumpListeners.delete(f))
export const useJumpSeq = () => useSyncExternalStore(subscribeJump, () => jumpSeq, () => jumpSeq)

export function emitJump() {
  jumpSeq++
  for (const f of jumpListeners) f()
}

export function openSearch() {
  if (!isOpen) {
    restoreEl = document.activeElement instanceof HTMLElement ? document.activeElement : null
    isOpen = true
    feel("open")
    tellOpen()
  }
}

export function closeSearch(restoreFocus = true) {
  if (!isOpen) return
  const target = restoreEl
  restoreEl = null
  isOpen = false
  feel("close")
  tellOpen()
  if (restoreFocus && target && target.isConnected) {
    requestAnimationFrame(() => { if (target.isConnected) target.focus() })
  }
}

const isApple = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent)

// ==========================================================================
// 2. RESULT TYPES, ICONS & LOCAL MATCHING
// ==========================================================================

export type SearchGroupKind = "move" | "decision" | "quest" | "hero" | "setting" | "message" | "task" | "result" | "tavern" | "memory"

export const GROUP_LABELS: Record<SearchGroupKind, string> = {
  move: "Moves",
  decision: "Decisions",
  quest: "Quests",
  hero: "Heroes",
  setting: "Settings",
  message: "Messages",
  task: "Tasks",
  result: "Results",
  tavern: "Notes",
  memory: "Memory",
}

const KIND_ICONS: Record<SearchGroupKind, AnyUiIconName> = {
  move: "bolt",
  decision: "judge",
  quest: "quests",
  hero: "heroes",
  setting: "gear",
  message: "chat",
  task: "list",
  result: "trophy",
  tavern: "note",
  memory: "note",
}

function SearchGlyph({ size = 16, tone, className }: { size?: number; tone: SigilTone; className?: string }) {
  return (
    <span
      className={className}
      style={{ display: "inline-flex", width: size, height: size, flex: "none" }}
      aria-hidden="true"><SvgArt svg={uiIcon("search", { tone, size })} /></span>
  )
}

function KindGlyph({ kind, tone, size = 15 }: { kind: SearchGroupKind; tone: SigilTone; size?: number }) {
  return (
    <span
      className="sr-hit-icon"
      style={{ display: "inline-flex", width: size, height: size, flex: "none" }}
      aria-hidden="true"><SvgArt svg={anyUiIcon(KIND_ICONS[kind], { tone, size })} /></span>
  )
}

export function SearchTrigger({ label = "Search or move…" }: { label?: string }) {
  const tone = useArtTone()
  return (
    <div className="sr-trigger-wrap">
      <button type="button" className="sr-trigger" onClick={openSearch} aria-label="Search">
        <SearchGlyph size={15} tone={tone} />
        <span className="sr-trigger-text">{label}</span>
        <kbd className="sr-trigger-kbd">{isApple ? "⌘K" : "Ctrl K"}</kbd>
      </button>
    </div>
  )
}

let nextAsk = 0

type SearchEntry = {
  id: string
  hitId?: string
  kind: SearchGroupKind
  title: string
  snippet: string
  marks?: [number, number][]
  badge?: string
  place?: string
  projectId?: string
  sigil?: number
  wearer?: string
  level?: number
  at?: number
  asksFirst?: boolean
  decisionHit?: DecisionHit
  decisionLinks?: DecisionLinks
  onOpenSource?: () => void
  run: () => void
}

function fold(s: string): string {
  return s.toLowerCase().normalize("NFD").replace(/\p{Diacritic}/gu, "")
}

function findMarks(text: string, needle: string): [number, number][] {
  if (!text || !needle) return []
  const hay = fold(text)
  const q = fold(needle)
  const idx = hay.indexOf(q)
  if (idx < 0) return []
  return [[idx, idx + q.length]]
}

function Snippet({ text, marks }: { text: string; marks?: [number, number][] }) {
  if (!text) return null
  if (!marks || !marks.length) return <p className="sr-snip">{text}</p>
  const parts: ReactNode[] = []
  let pos = 0
  for (let i = 0; i < marks.length; i++) {
    const [rawS, rawE] = marks[i]!
    const s = Math.max(pos, Math.min(text.length, rawS))
    const e = Math.max(s, Math.min(text.length, rawE))
    if (s > pos) parts.push(text.slice(pos, s))
    if (e > s) parts.push(<mark key={i}>{text.slice(s, e)}</mark>)
    pos = e
  }
  if (pos < text.length) parts.push(text.slice(pos))
  return <p className="sr-snip">{parts}</p>
}

// ==========================================================================
// 3. INSTANT LOCAL SEARCH & COMMAND MOVES ENGINE
// ==========================================================================

type MoveVerb = "pause" | "resume" | "go" | "push" | "again" | "anyway" | "stop" | "open"

const VERB_MATCHERS: { verb: MoveVerb; re: RegExp; label: string; asksFirst?: boolean; allowed: (q: Quest) => boolean }[] = [
  { verb: "pause", re: /^pause\s+(?:quest\s+|q|#)?(.+)$/i, label: "Pause", allowed: q => !over(q) && q.state !== "paused" },
  { verb: "resume", re: /^(?:resume|unpause)\s+(?:quest\s+|q|#)?(.+)$/i, label: "Resume", allowed: q => q.state === "paused" },
  { verb: "go", re: /^(?:go|approve|start)\s+(?:quest\s+|q|#)?(.+)$/i, label: "Go", allowed: q => q.state === "asking" },
  { verb: "push", re: /^(?:push|ship|live)\s+(?:quest\s+|q|#)?(.+)$/i, label: "Push live", allowed: q => q.state === "push?" },
  { verb: "again", re: /^(?:retry|again|try again)\s+(?:quest\s+|q|#)?(.+)$/i, label: "Try again", allowed: q => q.state === "stuck" },
  { verb: "anyway", re: /^(?:anyway|start anyway)\s+(?:quest\s+|q|#)?(.+)$/i, label: "Open details for", allowed: q => q.state === "working" && !q.anyway && !!q.behind?.length },
  { verb: "stop", re: /^(?:stop|cancel|abort)\s+(?:quest\s+|q|#)?(.+)$/i, label: "Stop", asksFirst: true, allowed: q => !over(q) },
  { verb: "open", re: /^(?:open|jump|show)\s+(?:quest\s+|q|#)(\d+)$/i, label: "Open", allowed: () => true },
]

function plainState(q: Quest): string {
  switch (q.state) {
    case "judging": return q.round > 1 ? `With the Angel, round ${q.round}` : "With the Angel"
    case "asking": return "Plan ready"
    case "push?": return "Ready to go live"
    case "working": return "Building"
    case "planning": return "Planning"
    case "delivered": return "Live"
    case "paused": return "Paused"
    case "stuck": return "Stuck"
    case "stopped": return q.undo ? "Taken back" : "Stopped"
    case "pushing":
    case "going": return "Going live"
    default: return "Waiting"
  }
}

type SearchLiveState = Pick<State, "state" | "me" | "project" | "quest" | "task" | "leader" | "server" | "message" | "user" | "tavern" | "hellos" | "first">


function canAccessProject(projectId: string | undefined, state: SearchLiveState, scopedId: string | undefined): boolean {
  if (!state.me) return false
  if (!projectId) return true
  const p = state.project.find(x => x.id === projectId)
  if (!p || p.archived) return false
  if (scopedId && projectId !== scopedId) return false
  return true
}

function canAccessHit(hit: Hit, state: SearchLiveState, scopedId: string | undefined): boolean {
  if (isDecisionHit(hit)) return (!scopedId || hit.project === scopedId) && canAccessDecisionProject(state, hit.project)
  return canAccessProject(hit.project, state, scopedId)
}

export function buildLocalEntries(opts: {
  query: string
  live: SearchLiveState
  project?: Project
  searchAll: boolean
  onNavigate: (dest: string) => void
  onOrder: (name: string, body: object) => boolean
  onAdd?: (prefill?: string) => void
}): SearchEntry[] {
  const { query, live, project, searchAll, onNavigate, onOrder, onAdd } = opts
  const runAdd = (prefill?: string) => (onAdd ? onAdd(prefill) : openAdd(prefill))
  const guest = live.me?.role === "guest", owner = isOwner(live.me)
  const raw = query.trim()
  const qNorm = fold(raw)
  const out: SearchEntry[] = []

  const activeProjects = guest ? [] : live.project.filter(p => !p.archived).sort((a, b) => a.name.localeCompare(b.name))
  const projectMap = new Map(live.project.map(p => [p.id, p]))

  const scopeQuests = live.quest.filter(q => {
    const p = projectMap.get(q.project)
    if (p?.archived) return false
    if (!searchAll) {
      if (project) return q.project === project.id
    }
    return true
  })

  // --- A. MOVES (commands) ---
  if (!guest) {
    // A1. Quest command verbs ("pause quest 14", "resume 14", "go 12", "push 8", "stop 14")
    if (raw) {
      for (const vm of VERB_MATCHERS) {
        const m = vm.re.exec(raw)
        if (!m) continue
        const target = m[1]!.trim()
        const numMatch = /^#?q?(\d+)$/i.exec(target)
        const targetNum = numMatch ? Number(numMatch[1]) : undefined
        const targetNorm = fold(target)
        const matched = live.quest
          .filter(q => !projectMap.get(q.project)?.archived && vm.allowed(q) && (vm.verb === "open" || can(q, vm.verb as ActionWhat)))
          .filter(q => (targetNum !== undefined ? q.n === targetNum : fold(q.title).includes(targetNorm)))
          .slice(0, 5)

        for (const q of matched) {
          const pName = projectMap.get(q.project)?.name ?? ""
          const dest = vm.verb === "anyway" ? `${questPath(q)}/anyway` : questPath(q)
          const opens = vm.verb === "open" || vm.verb === "anyway"
          out.push({
            id: `move:q:${vm.verb}:${q.id}`,
            kind: "move",
            title: `${vm.label} Quest #${q.n}: ${q.title}`,
            snippet: opens ? `Jump straight to Quest #${q.n} in ${pName}.` : `Run "${vm.label}" on Quest #${q.n} (${plainState(q)}) in ${pName}.`,
            badge: vm.asksFirst ? "Confirm" : "Move",
            place: pName,
            projectId: q.project,
            asksFirst: vm.asksFirst,
            run: () => {
              if (opens) {
                onNavigate(dest)
              } else if (vm.verb === "again") {
                onOrder("quest", { id: q.id, what: vm.verb, ...reviewed(q, projectMap.get(q.project)) })
              } else if (onOrder("quest", { id: q.id, what: vm.verb, ...reviewed(q, projectMap.get(q.project)) })) {
                feel("send")
                pushToast(`${vm.label}: Quest #${q.n} ${q.title}`, { tone: vm.verb === "stop" ? "wait" : "run" })
              }
            },
          })
        }
      }

      // A2. Server pause/resume commands ("pause server north", "use server south")
      const srvMatch = /^(pause|use|resume)\s+(?:server|machine)\s+(.+)$/i.exec(raw)
      if (srvMatch) {
        const verb = srvMatch[1]!.toLowerCase()
        const want = fold(srvMatch[2]!.trim())
        const wantOn = verb !== "pause"
        for (const s of live.server) {
          if (!fold(s.id).includes(want) || s.on === wantOn) continue
          out.push({
            id: `move:srv:${verb}:${s.id}`,
            kind: "move",
            title: `${wantOn ? "Use" : "Pause"} server ${s.id}`,
            snippet: wantOn ? `Re-enable ${s.id} for work.` : `Pause ${s.id} so no new turns start on it.`,
            badge: "Move",
            run: () => {
              if (onOrder("server", { id: s.id, on: wantOn })) {
                feel("send")
                pushToast(`${wantOn ? "Resumed" : "Paused"} server ${s.id}`, { tone: "run" })
              }
            },
          })
        }
      }
    }

    // A4. "Angel" / "with the angel" quick moves to jump to quests currently with the Angel
    if (qNorm && /\bangel\b/.test(qNorm)) {
      const angelQuests = live.quest.filter(q => !projectMap.get(q.project)?.archived && q.state === "judging")
      for (const q of angelQuests.slice(0, 5)) {
        const pName = projectMap.get(q.project)?.name ?? ""
        const dest = questPath(q)
        out.push({
          id: `move:angel:${q.id}`,
          kind: "move",
          title: `Watch the Angel on #${q.n}: ${q.title}`,
          snippet: q.round > 1 ? `The Angel verifies the change, round ${q.round} (${pName}).` : `With the Angel in ${pName}.`,
          badge: "Move",
          place: pName,
          projectId: q.project,
          run: () => onNavigate(dest),
        })
      }
    }

    // A3. Navigation moves ("open servers", "open world", "open settings", "open quota", "add workspace", "open <God>")
    const navMoves: { id: string; title: string; snippet: string; keywords: string; run: () => void }[] = [
      { id: "move:nav:world", title: "Open All Gods (World)", snippet: "See all Gods, what is new since you left, what needs you and agents at work.", keywords: "open world all gods overview home dashboard", run: () => onNavigate("") },
      { id: "move:nav:servers", title: "Open Servers", snippet: "Base machines, load, active agents, rented machines and today's orders.", keywords: "open servers machines pool base load rented cpu", run: () => onNavigate("servers") },
      { id: "move:nav:quota", title: "Open Quota", snippet: "How much of the models is left, and when there is more.", keywords: "open quota limits budget usage models", run: () => onNavigate("quota") },
      { id: "move:nav:settings", title: "Open Settings", snippet: "Device appearance, effects, sound, notifications and archived spaces.", keywords: "open settings preferences theme sound notifications", run: () => onNavigate("settings") },
      { id: "move:nav:add-ws", title: "Add a workspace", snippet: "Connect a repository and start its God.", keywords: "add workspace new god repo repository clone", run: () => runAdd() },
    ]
    if (!owner) navMoves.pop()
    if (!raw) {
      if (owner) out.push({
        id: "move:nav:add-ws",
        kind: "move",
        title: "Add a workspace",
        snippet: "Connect a repository and start its God.",
        badge: "Move",
        run: () => runAdd(),
      })
    } else {
      const repo = owner ? parseRepoInput(raw) : undefined
      if (repo) {
        out.push({
          id: "move:nav:add-repo",
          kind: "move",
          title: `Add ${repo.label}`,
          snippet: "Look at this repository and add it as a workspace.",
          badge: "Move",
          run: () => runAdd(raw),
        })
      }
    }
    for (const p of activeProjects) {
      navMoves.push(
        { id: `move:god:${p.id}`, title: `Open ${p.name}`, snippet: `Jump to ${p.name} chat and quest board.`, keywords: `open ${p.name} god chat workspace`, run: () => onNavigate(`w/${p.id}`) },
        { id: `move:god:${p.id}:board`, title: `Open ${p.name} Quests`, snippet: `Open the quest board for ${p.name}.`, keywords: `open ${p.name} board quests`, run: () => onNavigate(`w/${p.id}/board`) },
        { id: `move:god:${p.id}:leaders`, title: `Open ${p.name} Heroes`, snippet: `View Leaders, memory and skills for ${p.name}.`, keywords: `open ${p.name} leaders heroes`, run: () => onNavigate(`w/${p.id}/leaders`) },
        { id: `move:god:${p.id}:history`, title: `Open ${p.name} History`, snippet: `Review delivered quests and timings for ${p.name}.`, keywords: `open ${p.name} history timings`, run: () => onNavigate(`w/${p.id}/history`) },
      )
    }
    if (qNorm) {
      const tokens = qNorm.split(/\s+/).filter(Boolean)
      for (const nm of navMoves) {
        const hay = fold(`${nm.title} ${nm.keywords}`)
        if (tokens.every(t => hay.includes(t))) {
          out.push({
            id: nm.id,
            kind: "move",
            title: nm.title,
            snippet: nm.snippet,
            badge: "Move",
            run: nm.run,
          })
        }
      }
    }
  }

  if (!qNorm) return out

  const tokens = qNorm.split(/\s+/).filter(Boolean)
  const qNumMatch = /^(?:#|q|quest\s*)(\d+)$/i.exec(raw)
  const qNum = qNumMatch ? Number(qNumMatch[1]) : undefined

  // --- B. LOCAL QUESTS (0ms, works offline too) ---
  for (const q of scopeQuests) {
    const pName = projectMap.get(q.project)?.name ?? ""
    const stateText = plainState(q)
    const hay = fold(`#${q.n} q${q.n} ${q.title} ${q.goal} ${q.state} ${stateText} ${q.built ?? ""}`)
    const match = (qNum !== undefined && q.n === qNum) || tokens.every(t => hay.includes(t))
    if (!match) continue
    const dest = questPath(q)
    const snip = q.built || q.goal
    out.push({
      id: `local:quest:${q.id}`,
      hitId: q.id,
      kind: "quest",
      title: `Quest #${q.n}: ${q.title}`,
      snippet: snip,
      marks: findMarks(snip, raw),
      badge: stateText,
      place: pName,
      projectId: q.project,
      at: overAt(q) ?? q.at,
      run: () => onNavigate(dest),
    })
  }

  // --- C. HEROES / LEADERS (owner only) ---
  if (!guest) {
    for (const l of live.leader) {
      const p = projectMap.get(l.project)
      if (!p || p.archived) continue
      if (!searchAll && project && l.project !== project.id) continue
      const memText = l.memory.map(m => m.text).join(" ")
      const skillText = l.skills.map(s => `${s.name} ${s.text}`).join(" ")
      const hay = fold(`${l.name} ${l.field} hero leader level ${l.level} ${memText} ${skillText}`)
      if (!tokens.every(t => hay.includes(t))) continue
      const snip = `${l.field} · Level ${l.level} · ${l.delivered} delivered${l.archived ? " · Archived" : ""}`
      out.push({
        id: `local:hero:${l.id}`,
        kind: "hero",
        title: l.name,
        snippet: snip,
        marks: findMarks(snip, raw),
        badge: `Lv ${l.level}`,
        place: p.name,
        projectId: p.id,
        sigil: l.avatar,
        wearer: l.id,
        level: l.level,
        run: () => onNavigate(`w/${l.project}/leaders/${l.id}`),
      })
    }
  }

  // --- D. SETTINGS ---
  // The tabs of the settings. The settings themselves have a search of their own over every single one.
  const settingsItems: { id: string; title: string; snippet: string; keywords: string; ownerOnly?: boolean; dest: string }[] = [
    { id: "set:effects", title: "Look and sound", snippet: "How much moves, and what you hear.", keywords: "settings device effects sound audio mute volume strength calm strong wild", dest: "settings/look" },
    { id: "set:notify", title: "Notifications", snippet: "What reaches you when Ichor is closed.", keywords: "settings notifications push alerts bell quiet hours", dest: "settings/notifications" },
    { id: "set:you", title: "Your account", snippet: "Who you are here, and signing out.", keywords: "settings account sign out logout user", dest: "settings/you" },
    { id: "set:add", title: "Add a workspace", snippet: "Connect a Git repository to create a new God.", keywords: "add workspace repository git new god", ownerOnly: true, dest: "" },
    { id: "set:archived", title: "Archive", snippet: "Bring Gods back.", keywords: "archived restore bring back hidden workspaces", ownerOnly: true, dest: "settings/archive" },
    ...(owner ? [{ id: "set:rent", title: "Rented machines", snippet: "When Ichor rents, how big, and what it may cost.", keywords: "settings servers machines rented agent37 budget limits money cpu memory disk", ownerOnly: true, dest: "settings/rent" }] : []),
    { id: "set:servers", title: "Servers", snippet: owner ? "Switch a machine off, or add one." : "How full they are, and what works there.", keywords: "settings servers machines ssh pause add", ownerOnly: true, dest: owner ? "settings/servers" : "servers" },
    ...(owner ? [{ id: "set:schedules", title: "Schedules", snippet: "Tighten memory, learn, clear away threads, and your own recurring routines.", keywords: "schedules routines care tidy improve memory learn threads habits", ownerOnly: true, dest: "schedules" }] : []),
  ]
  if (!guest && project) {
    const of = (tab: string, title: string, snippet: string, keywords: string) => settingsItems.push({ id: `set:ws:${project.id}:${tab}`, title: `${project.name}: ${title}`, snippet, keywords: `${project.name} settings ${keywords}`, ownerOnly: true, dest: `w/${project.id}/setup/${tab}` })
    of("models", "Models", "Which model does which work.", "models routing fallback tier god leader angel judge")
    of("general", "Name and picture", "What this God is called, and how it looks.", "logo icon picture avatar rename repository branch")
    of("memory", "Memory", "What this God knows about you and the project.", "memory notes remember forget fresh")
    of("routines", "Routines and care", "Open Schedules or view quest history.", "habits schedule care tidy improve nightly")
    if (owner) of("live", "Going live", "What happens when a quest is finished.", "deploy push approve release")
  }
  for (const s of settingsItems) {
    if (s.ownerOnly && (guest || (!owner && (s.id === "set:add" || s.id === "set:archived")))) continue
    const hay = fold(`${s.title} ${s.snippet} ${s.keywords}`)
    if (!tokens.every(t => hay.includes(t))) continue
    out.push({
      id: s.id,
      kind: "setting",
      title: s.title,
      snippet: s.snippet,
      marks: findMarks(s.snippet, raw),
      badge: "Setting",
      run: () => (s.id === "set:add" ? runAdd() : onNavigate(s.dest)),
    })
  }

  // --- E. LOCAL MESSAGES (0ms, works offline too) ---
  const scopeMsgs = live.message
    .filter(m => {
      if (!searchAll) {
        if (project) return m.project === project.id
      }
      return !projectMap.get(m.project)?.archived
    })
    .sort((a, b) => b.at - a.at)

  let msgCount = 0
  for (const m of scopeMsgs) {
    if (msgCount >= 12) break
    if (!m.text) continue
    const hay = fold(m.text)
    if (!tokens.every(t => hay.includes(t))) continue
    msgCount++
    const pName = projectMap.get(m.project)?.name ?? ""
    const who = m.from === "god" ? "God" : !m.by || m.by === live.me?.id ? "You" : (live.user.find(u => u.id === m.by)?.name ?? "Somebody")
    const dest = `w/${m.project}/chat/${m.id}`
    out.push({
      id: `local:msg:${m.id}`,
      kind: "message",
      title: `${who} in ${pName}`,
      snippet: m.text.slice(0, 160),
      marks: findMarks(m.text.slice(0, 160), raw),
      place: pName,
      projectId: m.project,
      at: m.at,
      run: () => onNavigate(dest),
    })
  }

  return out
}

// ==========================================================================
// 4. SEARCH PANEL COMPONENT
// ==========================================================================

export type SearchPanelProps = {
  project?: Project
  live?: State
}

export function SearchPanel({ project, live: propLive }: SearchPanelProps) {
  const open = useSyncExternalStore(subscribeOpen, () => isOpen, () => isOpen)
  const inputRef = useRef<HTMLInputElement>(null)
  const escHandlerRef = useRef<(() => boolean) | undefined>(undefined)

  // Global Ctrl+K / Cmd+K (anywhere) and `/` (when not typing in a field), unless Add workspace is open.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === "k") {
        if (addIsOpen()) return
        e.preventDefault()
        if (isOpen) {
          inputRef.current?.focus()
          inputRef.current?.select()
        } else {
          openSearch()
        }
      } else if (e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !isOpen) {
        if (addIsOpen()) return
        const el = e.target as Element | null
        if (!el?.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]')) {
          e.preventDefault()
          openSearch()
        }
      } else if (e.key === "Escape" && isOpen) {
        e.preventDefault()
        e.stopPropagation()
        if (escHandlerRef.current?.()) return
        closeSearch(true)
      }
    }
    addEventListener("keydown", onKey, true)
    return () => removeEventListener("keydown", onKey, true)
  }, [])

  if (!open) return null
  return propLive
    ? <SearchPanelBody project={project} live={propLive} inputRef={inputRef} escHandlerRef={escHandlerRef} />
    : <SearchPanelLive project={project} inputRef={inputRef} escHandlerRef={escHandlerRef} />
}

function SearchPanelLive({
  project,
  inputRef,
  escHandlerRef,
}: {
  project?: Project
  inputRef: RefObject<HTMLInputElement | null>
  escHandlerRef: RefObject<(() => boolean) | undefined>
}) {
  const live = useLiveSlice(s => ({
    state: s.state,
    me: s.me,
    project: s.project,
    quest: s.quest,
    task: s.task,
    leader: s.leader,
    server: s.server,
    message: s.message,
    user: s.user,
    tavern: s.tavern,
    hellos: s.hellos,
    first: s.first,
  }))
  return <SearchPanelBody project={project} live={live} inputRef={inputRef} escHandlerRef={escHandlerRef} />
}

function SearchPanelBody({
  project,
  live,
  inputRef,
  escHandlerRef,
}: {
  project?: Project
  live: SearchLiveState
  inputRef: RefObject<HTMLInputElement | null>
  escHandlerRef: RefObject<(() => boolean) | undefined>
}) {
  const tone = useArtTone()
  const guest = live.me?.role === "guest"

  const [query, setQuery] = useState("")
  const [questSearch, setQuestSearch] = useState<QuestSearch | undefined>()
  const [literal, setLiteral] = useState(false)
  const [editingFilter, setEditingFilter] = useState<QuestFilterKey | undefined>()
  const [searchAll, setSearchAll] = useState(false)
  const [serverHits, setServerHits] = useState<Hit[]>([])
  const [searching, setSearching] = useState(false)
  const [active, setActive] = useState(0)
  const [armedId, setArmedId] = useState<string | undefined>()
  const [vvHeight, setVvHeight] = useState<number | undefined>()

  const askRef = useRef(-1)
  const askKeyRef = useRef("")
  const timerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const editRefs = useRef<Partial<Record<QuestFilterKey, HTMLButtonElement | null>>>({})
  const liveRef = useRef(live)
  liveRef.current = live

  const listboxId = useId()
  const baseOptId = useId()

  // Compute current visibility/identity/scope signature for immediate invalidation.
  const activeProjectIds = useMemo(
    () => live.project.filter(p => !p.archived).map(p => p.id).sort(),
    [live.project],
  )
  const activeProjectSet = useMemo(() => new Set(activeProjectIds), [activeProjectIds])
  const visibleProjectsKey = useMemo(() => live.project
    .map(p => `${p.id}:${p.archived ? 1 : 0}:${p.projectOwner ? 1 : 0}`)
    .sort()
    .join("\0"), [live.project])
  const identityKey = `${live.me?.id ?? ""}\0${live.me?.role ?? ""}`

  const canWiden =
    !guest &&
    !!project &&
    activeProjectIds.length > 1

  const scopeRevoked = !guest && !searchAll && !!project && !activeProjectSet.has(project.id)
  const scopeProject = !guest && !searchAll && project && activeProjectSet.has(project.id) ? project.id : undefined
  const scopeRef = useRef(scopeProject)
  scopeRef.current = scopeProject

  const effectiveFilters = !literal ? cleanQuestFilters(questSearch?.filters) : undefined
  const hasFilters = effectiveFilters !== undefined
  const filteredMode = !literal && questSearch !== undefined
  const residualText = questSearch ? questSearch.text.trim() : ""
  const effectiveText = filteredMode ? residualText : query.trim()
  const hasActiveRequest = !!live.me && !scopeRevoked && (hasFilters || !!effectiveText)
  const filtersKey = effectiveFilters ? JSON.stringify(effectiveFilters) : ""
  const searchMode = filteredMode ? "filtered" : literal && questSearch ? "literal" : "ordinary"
  const showFilterControls = questSearch !== undefined
  const requestKey = `${identityKey}|${visibleProjectsKey}|${scopeRevoked ? "revoked" : scopeProject ?? "all"}|${searchMode}|${effectiveText}|${filtersKey}|${live.hellos ?? 0}`
  const requestKeyRef = useRef(requestKey)
  requestKeyRef.current = requestKey

  const invalidate = () => {
    clearTimeout(timerRef.current)
    askRef.current = -1
    askKeyRef.current = ""
    setServerHits([])
    setSearching(false)
    setActive(0)
    setArmedId(undefined)
  }

  const updateQueryText = (next: string) => {
    invalidate()
    setQuery(next)
    setLiteral(false)
    setEditingFilter(undefined)
    const parsed = parseQuestSearch(next, new Date())
    setQuestSearch(parsed ? { text: parsed.text, filters: cleanQuestFilters(parsed.filters) ?? {} } : undefined)
  }

  const handleUpdateFilters = (next: QuestFilters) => {
    const cleaned = cleanQuestFilters(next) ?? {}
    if (JSON.stringify(cleaned) === filtersKey) return
    invalidate()
    setQuestSearch(prev => ({ text: prev?.text ?? "", filters: cleaned }))
  }

  const handleRemoveFilter = (key: QuestFilterKey) => {
    invalidate()
    setEditingFilter(prev => (prev === key ? undefined : prev))
    setQuestSearch(prev => {
      if (!prev) return prev
      const next: QuestFilters = { ...prev.filters }
      delete next[key]
      return { text: prev.text, filters: cleanQuestFilters(next) ?? {} }
    })
    requestAnimationFrame(() => inputRef.current?.focus())
  }

  const handleCloseEdit = (focusChip?: QuestFilterKey) => {
    setEditingFilter(undefined)
    requestAnimationFrame(() => {
      const btn = focusChip ? editRefs.current[focusChip] : undefined
      if (btn && btn.isConnected) btn.focus()
      else inputRef.current?.focus()
    })
  }

  const handleUseLiteral = () => {
    if (literal) return
    invalidate()
    setEditingFilter(undefined)
    setLiteral(true)
    inputRef.current?.focus()
  }

  const handleUseFilters = () => {
    if (!literal) return
    invalidate()
    setLiteral(false)
    inputRef.current?.focus()
  }

  const handleReset = () => {
    invalidate()
    setQuery("")
    setQuestSearch(undefined)
    setLiteral(false)
    setEditingFilter(undefined)
    inputRef.current?.focus()
  }

  const handleScopeChange = (nextAll: boolean) => {
    if (nextAll === searchAll) {
      inputRef.current?.focus()
      return
    }
    invalidate()
    setSearchAll(nextAll)
    inputRef.current?.focus()
  }

  // Register Escape precedence: close open filter editor -> disarm move -> close panel.
  escHandlerRef.current = () => {
    if (editingFilter) {
      handleCloseEdit(editingFilter)
      return true
    }
    if (armedId) {
      setArmedId(undefined)
      return true
    }
    return false
  }

  // Focus input, reset scope, and drop any pre-mount request state when opened/closed.
  useEffect(() => {
    setSearchAll(false)
    setArmedId(undefined)
    askRef.current = -1
    askKeyRef.current = ""
    const raf = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(timerRef.current)
      askRef.current = -1
      askKeyRef.current = ""
    }
  }, [inputRef])

  // Track mobile virtual keyboard height via visualViewport while open.
  useEffect(() => {
    const vv = window.visualViewport
    if (!vv) return
    const sync = () => setVvHeight(Math.round(vv.height))
    sync()
    vv.addEventListener("resize", sync)
    return () => vv.removeEventListener("resize", sync)
  }, [])

  // Subscribe to server deep search answers, dropping stale or revoked ones immediately.
  useEffect(() => onFound(res => {
    const cur = liveRef.current
    if (cur.state !== "open") return
    if (res.ask <= 0 || res.ask !== askRef.current || askKeyRef.current !== requestKeyRef.current) return
    askRef.current = -1
    const scoped = scopeRef.current
    setServerHits(res.hits.filter(h => canAccessHit(h, cur, scoped)))
    setSearching(false)
  }), [])

  // Debounced server deep search (120ms); invalidates immediately on any query/filter/identity/visibility/scope/reconnect change.
  useEffect(() => {
    invalidate()
    if (!hasActiveRequest || live.state !== "open") return
    const keyAtSchedule = requestKey
    const payloadFilters = effectiveFilters ? cleanQuestFilters(effectiveFilters) : undefined
    timerRef.current = setTimeout(() => {
      if (requestKeyRef.current !== keyAtSchedule || liveRef.current.state !== "open") return
      const ask = ++nextAsk
      askRef.current = ask
      askKeyRef.current = keyAtSchedule
      const payload: { ask: number; text: string; project?: string; filters?: QuestFilters } = {
        ask,
        text: effectiveText,
      }
      if (scopeProject) payload.project = scopeProject
      if (payloadFilters) payload.filters = payloadFilters
      const sent = order("search", payload)
      if (!sent) {
        askRef.current = -1
        askKeyRef.current = ""
      }
      setSearching(sent)
    }, 120)
    return () => {
      clearTimeout(timerRef.current)
      askRef.current = -1
      askKeyRef.current = ""
    }
  }, [requestKey, live.state, hasActiveRequest, effectiveText, scopeProject, filtersKey])

  const projectNames = useMemo(() => new Map(live.project.map(p => [p.id, p.name])), [live.project])

  const navigate = (dest: string, projectId?: string) => {
    if (!canAccessProject(projectId, liveRef.current, scopeRef.current)) {
      invalidate()
      pushToast("That workspace is no longer available.", { tone: "wait" })
      return
    }
    closeSearch(false)
    go(dest)
    emitJump()
  }

  const destForServerHit = (hit: Hit): string => {
    const cur = liveRef.current
    if (!canAccessHit(hit, cur, scopeRef.current)) return ""
    if (hit.kind === "message") {
      return `w/${hit.project}/chat/${hit.id}`
    }
    if (hit.kind === "quest" || hit.kind === "task" || hit.kind === "result") {
      const qid = hit.quest ?? hit.id
      const q = cur.quest.find(x => x.id === qid)
      const base = q ? questPath(q) : `w/${hit.project}/quest/${qid}`
      if (hit.kind === "task") return `${base}/task/${encodeURIComponent(hit.id)}`
      if (hit.kind === "result") {
        return hit.id.startsWith("task:")
          ? `${base}/task/${encodeURIComponent(hit.id.slice(5))}`
          : `${base}/result`
      }
      const needle = effectiveText.toLowerCase()
      if (
        q?.plan?.summary &&
        needle &&
        q.plan.summary.toLowerCase().includes(needle) &&
        ![q.title, q.goal, ...(q.words ?? [])].some(s => s.toLowerCase().includes(needle))
      ) {
        return `${base}/plan`
      }
      return base
    }
    if (hit.kind === "tavern") {
      return resolveNoteRoute({
        projectId: hit.project,
        noteId: hit.id,
        questId: hit.quest,
        entries: cur.tavern,
        quests: cur.quest,
      })
    }
    if (hit.kind === "memory") {
      const leaderId =
        hit.leader ??
        cur.leader.find(
          l => l.project === hit.project && (l.memory.some(m => m.id === hit.id) || l.skills.some(s => s.id === hit.id)),
        )?.id
      return leaderId ? `w/${hit.project}/leaders/${leaderId}` : `w/${hit.project}/setup`
    }
    return ""
  }

  const { groups, flat } = useMemo(() => {
    // Filtered quest searches never merge unfiltered local entries.
    const local = filteredMode || scopeRevoked || !live.me
      ? []
      : buildLocalEntries({
          query,
          live,
          project,
          searchAll,
          onNavigate: dest => navigate(dest),
          onOrder: order,
          onAdd: prefill => {
            closeSearch(false)
            openAdd(prefill)
          },
        }).filter(e => canAccessProject(e.projectId, live, scopeProject))

    // Merge server hits while deduplicating local quests & messages by ID.
    const seenQuestIds = new Set<string>()
    const seenMsgIds = new Set<string>()
    for (const e of local) {
      if (e.id.startsWith("local:quest:")) seenQuestIds.add(e.id.slice(12))
      if (e.id.startsWith("local:msg:")) seenMsgIds.add(e.id.slice(10))
    }

    const merged: SearchEntry[] = [...local]
    if (!scopeRevoked && live.me) {
      for (let i = 0; i < serverHits.length; i++) {
        const h = serverHits[i]!
        if (!canAccessHit(h, live, scopeProject)) continue
        if (isDecisionHit(h)) {
          const links = resolveDecisionLinks(h, live)
          const place = projectNames.get(h.project) ?? ""
          merged.push({
            id: `srv:decision:${h.project}:${h.id}:${i}`,
            kind: "decision",
            title: h.title,
            snippet: h.text,
            marks: h.marks,
            place,
            projectId: h.project,
            at: h.at > 0 ? h.at : undefined,
            decisionHit: h,
            decisionLinks: links,
            onOpenSource: () => {
              if (!canAccessHit(h, liveRef.current, scopeRef.current)) return
              const fresh = resolveDecisionLinks(h, liveRef.current)
              if (fresh.sourceChat) navigate(fresh.sourceChat)
              else pushToast(fresh.missingReason ?? "Conversation is no longer available.", { tone: "wait" })
            },
            run: () => {
              if (!canAccessHit(h, liveRef.current, scopeRef.current)) return
              const fresh = resolveDecisionLinks(h, liveRef.current)
              if (fresh.primary) navigate(fresh.primary)
              else pushToast(fresh.missingReason ?? "Target is no longer available.", { tone: "wait" })
            },
          })
          continue
        }
        if (h.kind === "quest" && seenQuestIds.has(h.id)) continue
        if (h.kind === "message" && seenMsgIds.has(h.id)) continue
        const place = projectNames.get(h.project) ?? ""
        const title = h.kind === "quest" && h.n !== undefined ? `Quest #${h.n}: ${h.title}` : h.title
        const badge = (h.kind === "task" || h.kind === "result") && h.n !== undefined ? `Q${h.n}` : undefined
        merged.push({
          id: `srv:${h.kind}:${h.project}:${h.id}:${i}`,
          hitId: h.id,
          kind: h.kind as HitKind,
          title,
          snippet: h.text,
          marks: h.marks,
          badge,
          place,
          projectId: h.project,
          at: h.at > 0 ? h.at : undefined,
          run: () => {
            if (!canAccessHit(h, liveRef.current, scopeRef.current)) {
              invalidate()
              pushToast("That workspace is no longer available.", { tone: "wait" })
              return
            }
            const dest = destForServerHit(h)
            if (dest) navigate(dest, h.project)
          },
        })
      }
    }

    const orderKinds: SearchGroupKind[] = ["move", "decision", "quest", "hero", "setting", "message", "task", "result", "tavern", "memory"]
    const byKind = new Map<SearchGroupKind, SearchEntry[]>()
    for (const item of merged) {
      let arr = byKind.get(item.kind)
      if (!arr) byKind.set(item.kind, arr = [])
      arr.push(item)
    }

    const grouped: { kind: SearchGroupKind; items: { entry: SearchEntry; index: number }[] }[] = []
    const ordered: SearchEntry[] = []
    for (const k of orderKinds) {
      const list = byKind.get(k)
      if (!list?.length) continue
      const items = list.map(entry => {
        const index = ordered.length
        ordered.push(entry)
        return { entry, index }
      })
      grouped.push({ kind: k, items })
    }
    return { groups: grouped, flat: ordered }
  }, [query, live, project, searchAll, serverHits, projectNames, filteredMode, scopeRevoked, scopeProject, effectiveText])

  const safeActive = flat.length ? Math.min(active, flat.length - 1) : -1
  const activeOptionId = safeActive >= 0 ? `${baseOptId}-${safeActive}` : undefined

  useEffect(() => {
    if (!activeOptionId) return
    document.getElementById(activeOptionId)?.scrollIntoView({ block: "nearest" })
  }, [activeOptionId])

  const trimmed = query.trim()
  const disconnected = live.state !== "open"
  const allFiltersRemoved = filteredMode && !hasFilters && !effectiveText
  const currentScopeName = project && activeProjectSet.has(project.id) ? project.name : ""
  const placeholder = searchAll
      ? "Search all Gods, heroes, settings or run a move…"
      : currentScopeName
        ? `Search ${currentScopeName}, or type “pause quest 14” / “open servers”…`
        : "Search quests, heroes, settings or type a move…"

  const executeEntry = (entry: SearchEntry) => {
    if (entry.decisionHit
      ? !canAccessHit(entry.decisionHit, liveRef.current, scopeRef.current)
      : entry.projectId && !canAccessProject(entry.projectId, liveRef.current, scopeRef.current)) {
      invalidate()
      pushToast("That workspace is no longer available.", { tone: "wait" })
      return
    }
    if (entry.asksFirst && armedId !== entry.id) {
      setArmedId(entry.id)
      feel("arm")
      return
    }
    setArmedId(undefined)
    entry.run()
    if (entry.kind === "move") closeSearch(!entry.id.startsWith("move:q:again:"))
  }

  const onInputKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || (e.ctrlKey && e.key.toLowerCase() === "n")) {
      if (!flat.length) return
      e.preventDefault()
      setArmedId(undefined)
      setActive(i => (i + 1) % flat.length)
    } else if (e.key === "ArrowUp" || (e.ctrlKey && e.key.toLowerCase() === "p")) {
      if (!flat.length) return
      e.preventDefault()
      setArmedId(undefined)
      setActive(i => (i - 1 + flat.length) % flat.length)
    } else if (e.key === "Tab" && canWiden && !showFilterControls) {
      e.preventDefault()
      handleScopeChange(!searchAll)
    } else if (e.key === "Enter") {
      if (safeActive >= 0 && flat[safeActive]) {
        e.preventDefault()
        executeEntry(flat[safeActive]!)
      }
    } else if (e.key === "Escape") {
      e.preventDefault()
      e.stopPropagation()
      if (editingFilter) handleCloseEdit(editingFilter)
      else if (armedId) setArmedId(undefined)
      else closeSearch(true)
    }
  }

  const firstActiveQuest = !guest ? live.quest.find(q => !over(q) && q.state !== "paused") : undefined
  const quickExamples = guest
    ? ["settings", "notifications"]
    : [
        "open servers",
        "open world",
        ...(firstActiveQuest ? [`pause quest ${firstActiveQuest.n}`] : []),
        "effects",
        "add workspace",
      ]

  return (
    <div className="sr-back" onMouseDown={e => { if (e.target === e.currentTarget) closeSearch(true) }}>
      <div
        className="sr-panel"
        role="dialog"
        aria-modal="true"
        aria-label="Search and moves"
        data-search-mode={searchMode}
        style={vvHeight ? { ["--sr-vh" as string]: `${vvHeight}px` } : undefined}
      >
        <div className="sr-head">
          <SearchGlyph size={17} tone={tone} className="sr-head-icon" />
          <input
            ref={inputRef}
            autoFocus
            className="sr-input"
            type="text"
            role="combobox"
            aria-autocomplete="list"
            aria-expanded={flat.length > 0}
            aria-controls={listboxId}
            aria-activedescendant={activeOptionId}
            aria-label="Search"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            maxLength={200}
            placeholder={placeholder}
            value={query}
            onChange={e => updateQueryText(e.target.value)}
            onKeyDown={onInputKey}
          />
          {query && (
            <button
              type="button"
              className="icon-button sr-clear"
              aria-label="Clear search"
              onClick={handleReset}
            >
              <span aria-hidden="true"><SvgArt svg={uiIcon("close", { tone, size: 15 })} /></span>
            </button>
          )}
          <Button kind="quiet" size="sm" onClick={() => closeSearch(true)}>Close</Button>
        </div>

        <div className="sr-bar">
          {canWiden ? (
            <div className="sr-scope" role="group" aria-label="Search scope">
              <button type="button" className="sr-scope-btn" aria-pressed={!searchAll} onClick={() => handleScopeChange(false)}>
                {currentScopeName || project?.name}
              </button>
              <button type="button" className="sr-scope-btn" aria-pressed={searchAll} onClick={() => handleScopeChange(true)}>
                All Gods
              </button>
            </div>
          ) : (
            <span style={{ fontSize: "var(--size-1)", color: "var(--dim)" }}>
              All Gods, heroes, settings &amp; moves
            </span>
          )}
          <div className="sr-hints" aria-hidden="true">
            <span><kbd className="gk-kbd">↑↓</kbd> pick</span>
            <span><kbd className="gk-kbd">↵</kbd> run</span>
            {canWiden && !showFilterControls && <span><kbd className="gk-kbd">Tab</kbd> scope</span>}
            <span><kbd className="gk-kbd">Esc</kbd> close</span>
          </div>
        </div>

        <div className="sr-body">
          {disconnected && (
            <div className="sr-offline-bar" role="status">
              <Tag tone="wait">Offline</Tag>
              <span>
                {filteredMode
                  ? "Filtered quest search requires reconnecting. Your filters and wording are kept."
                  : "Searching loaded quests, messages, heroes, settings and navigation locally."}
              </span>
            </div>
          )}

          {scopeRevoked && (
            <div className="sr-offline-bar" role="status">
              <Tag tone="bad">Unavailable</Tag>
              <span>This workspace is no longer available.</span>
            </div>
          )}

          {showFilterControls && questSearch && (
            <QuestFilterBar
              filters={questSearch.filters}
              residualText={residualText}
              literal={literal}
              editing={editingFilter}
              tone={tone}
              editRefs={editRefs}
              onToggleEdit={key => setEditingFilter(prev => (prev === key ? undefined : key))}
              onCloseEdit={handleCloseEdit}
              onUpdate={handleUpdateFilters}
              onRemove={handleRemoveFilter}
              onUseLiteral={handleUseLiteral}
              onUseFilters={handleUseFilters}
              onReset={handleReset}
            />
          )}

          {!trimmed && (
            <div className="sr-quick">
              <p className="sr-status" style={{ padding: "var(--space-2) var(--space-2) var(--space-1)", textAlign: "left" }}>
                Type a quest number, decision topic, hero, message, setting, or a command move.
              </p>
              <div className="sr-quick-chips" aria-label="Try a move">
                {quickExamples.map(ex => (
                  <Button size="sm" feelKind={false}
                    key={ex}
                    type="button"
                    className="sr-chip"
                    onClick={() => {
                      feel("tick")
                      updateQueryText(ex)
                      inputRef.current?.focus()
                    }}
                  >
                    {ex}
                  </Button>
                ))}
              </div>
            </div>
          )}

          {trimmed && allFiltersRemoved && (
            <p className="sr-status" role="status">All filters removed. Choose Search words literally or Reset.</p>
          )}

          {trimmed && !allFiltersRemoved && !scopeRevoked && disconnected && filteredMode && !flat.length && (
            <p className="sr-status" role="status">Reconnect to run filtered quest search.</p>
          )}

          {trimmed && !allFiltersRemoved && !scopeRevoked && searching && !flat.length && !disconnected && (
            <p className="sr-status" role="status">Searching…</p>
          )}

          {trimmed && !allFiltersRemoved && !scopeRevoked && !searching && !flat.length && !(disconnected && filteredMode) && (
            <p className="sr-status" role="status">
              {filteredMode
                ? effectiveText
                  ? `No quests matching “${effectiveText}” with these filters.`
                  : "No quests match these filters."
                : `Nothing found for “${trimmed}”.`}
            </p>
          )}

          {flat.length > 0 && (
            <>
              {searching && !disconnected && <p className="sr-updating" role="status">Checking full history…</p>}
              <div id={listboxId} className="sr-results" role="listbox" aria-label="Search results">
                {groups.map(g => {
                  const labelId = `${baseOptId}-g-${g.kind}`
                  return (
                    <div key={g.kind} className="sr-group" role="group" aria-labelledby={labelId}>
                      <div id={labelId} className="sr-group-head" data-kind={g.kind} role="presentation">
                        <KindGlyph kind={g.kind} tone={tone} size={13} />
                        <span>{GROUP_LABELS[g.kind]}</span>
                        <small>{g.items.length}</small>
                      </div>
                      {g.items.map(({ entry, index }) => {
                        const selected = index === safeActive
                        const armed = armedId === entry.id
                        if (entry.decisionHit && entry.decisionLinks) {
                          return (
                            <SearchDecisionRow
                              key={entry.id}
                              id={`${baseOptId}-${index}`}
                              hit={entry.decisionHit}
                              place={entry.place ?? ""}
                              links={entry.decisionLinks}
                              selected={selected}
                              tone={tone}
                              onHover={() => { if (active !== index) setActive(index) }}
                              onOpenPrimary={() => executeEntry(entry)}
                              onOpenSource={() => entry.onOpenSource?.()}
                            />
                          )
                        }
                        return (
                          <div
                            key={entry.id}
                            id={`${baseOptId}-${index}`}
                            className="sr-hit"
                            role="option"
                            aria-selected={selected}
                            data-active={selected || undefined}
                            data-move={entry.kind === "move" || undefined}
                            data-armed={armed || undefined}
                            data-hit-id={entry.hitId}
                            onMouseMove={() => { if (active !== index) setActive(index) }}
                            onClick={() => executeEntry(entry)}
                          >
                            {entry.sigil !== undefined ? (
                              <span
                                style={{ display: "inline-flex", width: 24, height: 24, flex: "none" }}
                                aria-hidden="true"
                                ><BeingArt being={entry.sigil} wearer={entry.wearer} level={entry.level} state={"working"} theme={tone === "light" ? "light" : "dark"} size={24} /></span>
                            ) : (
                              <KindGlyph kind={entry.kind} tone={tone} size={15} />
                            )}
                            <div className="sr-hit-main">
                              <div className="sr-hit-top">
                                <b className="sr-hit-title">
                                  {armed ? `Press again to confirm: ${entry.title}` : entry.title}
                                </b>
                                <span className="sr-hit-meta">
                                  {entry.badge && (
                                    <Tag tone={entry.kind === "move" ? (entry.asksFirst ? "bad" : "you") : "calm"}>
                                      {armed ? "Confirm" : entry.badge}
                                    </Tag>
                                  )}
                                  {entry.place && (
                                    <span className="sr-hit-place">
                                      {entry.projectId && (
                                        <Tile kind="workspace" id={entry.projectId} size={15} surface={selected ? "raise" : "ground"} />
                                      )}
                                      <span>{entry.place}</span>
                                    </span>
                                  )}
                                  {entry.at !== undefined && entry.at > 0 && <time>{short(entry.at)}</time>}
                                </span>
                              </div>
                              <Snippet text={entry.snippet} marks={entry.marks} />
                            </div>
                          </div>
                        )
                      })}
                    </div>
                  )
                })}
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  )
}
