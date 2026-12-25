/**
 * Leaders as sculpted Beings (game character-select roster + large engraved hero stage)
 * and the Tavern (short Leader talk with Beings and quest topic context).
 * Built on src/web/game/sigil/being.ts, levels.ts, world.ts, glance.ts, kit.tsx, and src/level.ts.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent as ReactKeyboardEvent } from "react"
import { levelOf, memoryRoom } from "../../level.ts"
import { badge, needsYou } from "../../status.ts"
import type { Leader, Project, Quest, Task, Tavern, User } from "../../types.ts"
import { feel } from "../effects/feel.ts"
import { order, useAllTasks, useLive } from "../live.ts"
import { Markdown } from "../markdown.tsx"
import { useTheme } from "../plate.ts"
import { useJumpSeq } from "../search.tsx"
import { clock, day, Field, go, mark, over } from "../ui.tsx"
import { leaderGlance } from "./glance.ts"
import {
  Button,
  Empty,
  formatSince,
  Glyph,
  Meter,
  Plate,
  Sheet,
  SigilFrame,
  Tag,
  Tip,
  useClock,
  You,
  type Tone,
} from "./kit.tsx"
import {
  BEING_IDS,
  beingSvg,
  getBeingSpec,
  loadAllBeings,
  loadBeings,
  registerBeingPack,
  resolveBeingId,
  WORLDS,
  type BeingSpec,
  type BeingState,
  type BeingTheme,
  type RoleClass,
} from "./sigil/being.ts"
import { PACK_P1 } from "./sigil/packs/p1.ts"
import { PACK_P2 } from "./sigil/packs/p2.ts"
import { levelMark, tierOfLevel } from "./sigil/levels.ts"
import { emptyScene, mapGround } from "./sigil/world.ts"

// Register the 24 core beings synchronously so SSR and first paint render immediately;
// the remaining 48 beings (p3..p6) lazy-load on demand when shown or when opening the picker.
registerBeingPack(PACK_P1)
registerBeingPack(PACK_P2)
const CORE_BEINGS: readonly BeingSpec[] = [...PACK_P1.specs, ...PACK_P2.specs]

// ==========================================================================
// BEING SELECTION (deterministic from name & field, owner-changeable)
// ==========================================================================

const FIELD_ROLE_RULES: readonly [RegExp, RoleClass][] = [
  [/\b(check|test|qa|bug|fix|repair|heal|review|audit|contrast|quality)/i, "healer"],
  [/\b(data|search|sync|cache|store|db|query|perf|speed|api|index|feed)/i, "scout"],
  [/\b(layout|arch|design|infra|deploy|grid|css|style|frame|shell|stone)/i, "mason"],
  [/\b(auth|sec|guard|ops|server|gate|safe|limit|permission|lock)/i, "warden"],
  [/\b(doc|word|copy|plan|spec|guide|write|ux|research|voice|text)/i, "seer"],
  [/\b(ui|interface|page|view|web|front|build|code|feature|app|smith)/i, "smith"],
]

function hashStr(s: string): number {
  let h = 2166136261 >>> 0
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h
}

function readStoredBeing(leaderId: string): string | undefined {
  if (typeof localStorage === "undefined") return undefined
  try {
    return localStorage.getItem(`ichor:being:${leaderId}`) || undefined
  } catch {
    return undefined
  }
}

function writeStoredBeing(leaderId: string, beingId: string | null) {
  if (typeof localStorage === "undefined") return
  try {
    if (beingId) localStorage.setItem(`ichor:being:${leaderId}`, beingId)
    else localStorage.removeItem(`ichor:being:${leaderId}`)
  } catch {}
}

/**
 * Picks a fitting sculpted Being id for a Leader, always returning the same one:
 * 1. Explicit owner choice (saved via Change being, any of the 72 beings).
 * 2. Exact name match among all 72 curated Beings (e.g. Sable -> sable, Bramble -> bramble).
 * 3. Role match from the Leader's field (healer/scout/mason/warden/seer/smith), hashed stably by id+name.
 * 4. Stable FNV-1a hash of leader.id across all 72 Beings.
 */
export function pickBeingIdForLeader(leader: Leader, overrideBeingId?: string): string {
  if (overrideBeingId) return resolveBeingId(overrideBeingId)

  const lowName = leader.name.trim().toLowerCase()
  if (BEING_IDS.includes(lowName)) return lowName

  const field = leader.field.trim()
  if (field) {
    for (const [re, role] of FIELD_ROLE_RULES) {
      if (re.test(field)) {
        const pool = CORE_BEINGS.filter(b => b.role === role)
        if (pool.length) return pool[hashStr(`${leader.id}|${leader.name}`) % pool.length]!.id
      }
    }
  }
  return BEING_IDS[hashStr(leader.id) % BEING_IDS.length]!
}

export function pickBeingForLeader(leader: Leader, overrideBeingId?: string): BeingSpec {
  const id = pickBeingIdForLeader(leader, overrideBeingId)
  return (
    getBeingSpec(id) ?? {
      id,
      name: id.charAt(0).toUpperCase() + id.slice(1),
      archetype: "Forged Mask",
      world: "knights-wardens",
      group: "human",
      finish: "silver",
      mood: "calm",
      role: "smith",
      pack: "p1",
      line: "",
    }
  )
}

/** Plain user-facing wording: the owner renamed the Judge to the Angel. */
function sayAngel(s: string): string {
  return s
    .replace(/\bTrial by the Judge\b/gi, "With the Angel")
    .replace(/\bthe Judge\b/g, "the Angel")
    .replace(/\bJudge\b/g, "Angel")
}

export function beingStateFor(leader: Leader, activeQuest: Quest | undefined, tasks: readonly Task[], ledDelivered: readonly Quest[], now: number): BeingState {
  if (leader.archived) return "resting"
  if (activeQuest) {
    const qTasks = tasks.filter(t => t.quest === activeQuest.id)
    const repairing = qTasks.some(t => t.state === "running" && (t.role === "repair" || t.tries > 1))
    if (activeQuest.state === "judging" || activeQuest.state === "stuck" || repairing || (activeQuest.state === "working" && activeQuest.round > 1)) {
      return "fighting"
    }
    return "working"
  }
  const latestEnd = ledDelivered.reduce((m, q) => Math.max(m, q.ended ?? 0), 0)
  if (latestEnd > 0 && now - latestEnd <= 2 * 3600_000) return "won"
  return "resting"
}

export function nextVisualMilestone(level: number): { target: number; label: string } | null {
  if (level < 5) return { target: 5, label: "Level 5: first crown spire & lit eye core" }
  if (level < 10) return { target: 10, label: "Level 10: three-spire crown & neck gorget" }
  if (level < 20) return { target: 20, label: "Level 20: sovereign shoulder mantles" }
  return null
}

function useSvgTheme(): BeingTheme {
  const mediaTheme = useTheme()
  if (typeof document !== "undefined") {
    const attr = document.documentElement.getAttribute("data-theme")
    if (attr === "light" || attr === "dark") return attr
  }
  return mediaTheme
}

// ==========================================================================
// REAL HERO RECORD (strictly from stored Leader, Quest, Task & glance.ts)
// ==========================================================================

export type HeroRecord = {
  leader: Leader
  being: BeingSpec
  beingState: BeingState
  level: number
  rankName: string
  have: number
  need: number
  toNext: number
  xpProgress: number
  memMax: number
  activeQuest?: Quest
  needsOwner: boolean
  doingSince?: number
  stateWord: string
  doingSentence: string
  doingShort: string
  delivered: number
  ledDelivered: number
  firstTryCount: number
  firstTryPhrase: string
  usualMinutes: number | null
  usualPhrase: string
  strengths: string[]
  tone: Tone
}

function median(nums: number[]): number | null {
  if (!nums.length) return null
  const s = [...nums].sort((a, b) => a - b)
  const m = Math.floor(s.length / 2)
  return s.length % 2 === 1 ? s[m]! : (s[m - 1]! + s[m]!) / 2
}

export function fmtHeroMinutes(m: number | null): string {
  if (m === null || !Number.isFinite(m)) return "not enough data yet"
  if (m < 1) return "under 1 min"
  const rounded = Math.round(m)
  if (rounded < 60) return `usually ${rounded} min`
  const h = Math.floor(rounded / 60)
  const rem = rounded % 60
  return rem ? `usually ${h} h ${rem} min` : `usually ${h} h`
}

export function buildHeroRecord(
  leader: Leader,
  quests: readonly Quest[],
  tasks: readonly Task[],
  now = Date.now(),
  overrideBeingId?: string,
): HeroRecord {
  const glance = leaderGlance(leader, { quests, tasks, now })
  const { level, have, need } = levelOf(leader.xp)
  const toNext = Math.max(0, need - have)
  const xpProgress = need > 0 ? Math.min(1, have / need) : 0
  const memMax = memoryRoom(level)
  const rankName = tierOfLevel(level).rank

  const activeQuest = leader.quest
    ? quests.find(q => q.id === leader.quest && !over(q))
    : glance.quest
      ? quests.find(q => q.id === glance.quest!.id && !over(q))
      : undefined

  const needsOwner = !!activeQuest && needsYou(activeQuest)

  let doingSince: number | undefined
  if (activeQuest) {
    const qTasks = tasks.filter(t => t.quest === activeQuest.id)
    const runningTask = qTasks.find(t => t.state === "running" && t.run?.started)
    if (activeQuest.state === "judging" && activeQuest.judge?.started) doingSince = activeQuest.judge.started
    else if (runningTask?.run?.started) doingSince = runningTask.run.started
    else if (activeQuest.leader?.started && !activeQuest.leader.ended) doingSince = activeQuest.leader.started
    else doingSince = activeQuest.at
  }

  const ledDelivered = quests.filter(q => q.hero === leader.id && q.state === "delivered")
  const firstTryCount = ledDelivered.filter(
    q => (q.round || 1) <= 1 && !(q.events ?? []).some(e => e.what === "back"),
  ).length
  const firstTryPhrase = ledDelivered.length > 0
    ? `The Angel passed ${firstTryCount} of ${ledDelivered.length} at the first try`
    : "Not checked by the Angel yet"

  const durations = ledDelivered
    .filter(q => typeof q.ended === "number" && q.ended > q.at)
    .map(q => (q.ended! - q.at) / 60_000)
  const usualMinutes = median(durations)
  const usualPhrase = fmtHeroMinutes(usualMinutes)

  const workedSkillsList = [...leader.skills]
    .filter(s => s.tried > 0)
    .sort((a, b) => b.tried - a.tried || b.at - a.at)

  const strengths: string[] = []
  if (leader.field.trim()) strengths.push(leader.field.trim())
  for (const s of workedSkillsList) {
    if (strengths.length >= 4) break
    if (!strengths.includes(s.name)) strengths.push(s.name)
  }

  const being = pickBeingForLeader(leader, overrideBeingId)
  const beingState = beingStateFor(leader, activeQuest, tasks, ledDelivered, now)

  const stateWord = sayAngel(glance.state)
  const doingSentence = sayAngel(glance.now)

  const doingShort = activeQuest
    ? `${stateWord} · #${activeQuest.n}`
    : leader.archived
      ? "Archived"
      : beingState === "won"
        ? "Just delivered"
        : "Resting"

  return {
    leader,
    being,
    beingState,
    level,
    rankName,
    have,
    need,
    toNext,
    xpProgress,
    memMax,
    activeQuest,
    needsOwner,
    doingSince,
    stateWord,
    doingSentence,
    doingShort,
    delivered: leader.delivered,
    ledDelivered: ledDelivered.length,
    firstTryCount,
    firstTryPhrase,
    usualMinutes,
    usualPhrase,
    strengths,
    tone: glance.tone,
  }
}

// ==========================================================================
// SAFE SVG DATA-URL RENDERER (passes DOM safety audit)
// ==========================================================================

const svgUrlCache = new Map<string, string>()
function svgUrl(svg: string): string {
  let u = svgUrlCache.get(svg)
  if (!u) {
    u = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`
    if (svgUrlCache.size > 400) svgUrlCache.clear()
    svgUrlCache.set(svg, u)
  }
  return u
}

export function BeingArt({
  being,
  level,
  state,
  theme,
  size,
  label,
  className,
}: {
  being: string | BeingSpec
  level: number
  state: BeingState
  theme: BeingTheme
  size: number
  label?: string
  className?: string
}) {
  const id = resolveBeingId(being)
  const [packTick, setPackTick] = useState(0)

  useEffect(() => {
    if (getBeingSpec(id)) return
    let alive = true
    void loadBeings([id]).then(() => {
      if (alive) setPackTick(n => n + 1)
    })
    return () => { alive = false }
  }, [id])

  const url = useMemo(
    () => svgUrl(beingSvg(id, level, state, { theme, size })),
    [id, level, state, theme, size, packTick],
  )
  return (
    <span
      className={`gh-being-art${className ? ` ${className}` : ""}`}
      style={{ width: size, height: size }}
      role={label ? "img" : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      data-being={id}
      data-lv={level}
      data-state={state}
    >
      <img src={url} alt="" width={size} height={size} draggable={false} />
    </span>
  )
}

/** Quiet two-tap forget link (no giant red danger box spam). */
function QuietForget({ label, onConfirm }: { label: string; onConfirm: () => void }) {
  const [armed, setArmed] = useState(false)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => { if (timer.current !== undefined) clearTimeout(timer.current) }, [])

  const onClick = () => {
    if (!armed) {
      setArmed(true)
      feel("arm")
      timer.current = setTimeout(() => setArmed(false), 4000)
      return
    }
    if (timer.current !== undefined) clearTimeout(timer.current)
    setArmed(false)
    feel("press")
    onConfirm()
  }

  return (
    <button
      type="button"
      className="gh-quiet-forget"
      data-armed={armed || undefined}
      aria-label={armed ? `Confirm: ${label}` : label}
      onClick={onClick}
      onBlur={() => setArmed(false)}
      onKeyDown={e => {
        if (armed && e.key === "Escape") {
          e.stopPropagation()
          setArmed(false)
        }
      }}
    >
      {armed ? "Forget it?" : "Forget"}
    </button>
  )
}

// ==========================================================================
// HEROES VIEW (Character-Select Roster + Giant Sculpted Stage)
// ==========================================================================

export type LeadersViewProps = {
  project: Project
  leaders: readonly Leader[]
  quests: readonly Quest[]
  tasks: readonly Task[]
  chosen?: string
  jumpSeq?: number
  guest?: boolean
  now?: number
  questHref?: (q: Quest) => string
  onRename?: (id: string, name: string) => unknown
  onChangeField?: (id: string, field: string) => unknown
  onChangeBeing?: (id: string, beingId: string, avatarIndex: number) => unknown
  onForgetMemory?: (leaderId: string, memoryId: string) => unknown
  onForgetSkill?: (leaderId: string, skillId: string) => unknown
  onArchive?: (leaderId: string, archived: boolean) => unknown
  onOpenQuest?: (q: Quest) => void
}

export const LeadersView = memo(function LeadersView({
  project,
  leaders,
  quests,
  tasks,
  chosen,
  jumpSeq = 0,
  guest,
  now: overrideNow,
  questHref,
  onRename,
  onChangeField,
  onChangeBeing,
  onForgetMemory,
  onForgetSkill,
  onArchive,
  onOpenQuest,
}: LeadersViewProps) {
  const clockNow = useClock(overrideNow)
  const theme = useSvgTheme()
  const [beingOverrides, setBeingOverrides] = useState<Record<string, string>>({})
  const [pickerOpen, setPickerOpen] = useState(false)
  const [allPickerBeings, setAllPickerBeings] = useState<readonly BeingSpec[]>(CORE_BEINGS)
  const [pickerGroup, setPickerGroup] = useState<"all" | "human" | "monster">("all")
  const [flashedId, setFlashedId] = useState<string | undefined>()
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])

  // Lazy-load all 72 beings (packs p1..p6) only when the owner opens the Change being sheet.
  useEffect(() => {
    if (!pickerOpen) return
    let alive = true
    void loadAllBeings().then(list => {
      if (alive && list.length) setAllPickerBeings(list)
    })
    return () => { alive = false }
  }, [pickerOpen])

  const team = useMemo(
    () =>
      leaders
        .filter(l => l.project === project.id)
        .sort((a, b) => b.level - a.level || b.xp - a.xp || a.name.localeCompare(b.name)),
    [leaders, project.id],
  )

  const [archivedOpen, setArchivedOpen] = useState(
    () => !!chosen && team.some(l => l.id === chosen && !!l.archived),
  )

  // Hydrate owner-chosen being overrides from localStorage on client mount.
  useEffect(() => {
    const next: Record<string, string> = {}
    for (const l of team) {
      const saved = readStoredBeing(l.id)
      if (saved) next[l.id] = saved
    }
    if (Object.keys(next).length) setBeingOverrides(prev => ({ ...next, ...prev }))
  }, [team.map(l => l.id).join(",")])

  const records = useMemo(
    () => team.map(l => buildHeroRecord(l, quests, tasks, clockNow, beingOverrides[l.id])),
    [team, quests, tasks, clockNow, beingOverrides],
  )

  const activeRecords = useMemo(() => records.filter(r => !r.leader.archived), [records])
  const archivedRecords = useMemo(() => records.filter(r => !!r.leader.archived), [records])

  const defaultSelected = useMemo(() => {
    if (chosen && records.some(r => r.leader.id === chosen)) return chosen
    return activeRecords[0]?.leader.id ?? archivedRecords[0]?.leader.id ?? ""
  }, [chosen, records, activeRecords, archivedRecords])

  const [selectedId, setSelectedId] = useState<string>(defaultSelected)

  useEffect(() => {
    if (chosen && records.some(r => r.leader.id === chosen)) {
      setSelectedId(chosen)
      if (archivedRecords.some(r => r.leader.id === chosen)) setArchivedOpen(true)
    } else if (records.length && !records.some(r => r.leader.id === selectedId)) {
      setSelectedId(activeRecords[0]?.leader.id ?? archivedRecords[0]?.leader.id ?? "")
    }
  }, [chosen, records, activeRecords, archivedRecords, selectedId])

  useEffect(() => {
    if (!chosen) return
    const el = document.querySelector<HTMLElement>(`.gh-roster-item[data-leader="${CSS.escape(chosen)}"]`)
    if (el) el.scrollIntoView({ block: "nearest", inline: "center" })
    setFlashedId(undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    const raf = requestAnimationFrame(() => {
      setFlashedId(chosen)
      timer = setTimeout(() => setFlashedId(prev => (prev === chosen ? undefined : prev)), 2400)
    })
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(timer)
    }
  }, [chosen, jumpSeq, team.length])

  const selectHero = useCallback((id: string) => {
    setSelectedId(prev => {
      if (prev === id) return prev
      feel("switch")
      return id
    })
  }, [])

  const onRosterKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
    if (!activeRecords.length) return
    const curIdx = Math.max(0, activeRecords.findIndex(r => r.leader.id === selectedId))
    let nextIdx = curIdx
    if (e.key === "ArrowDown" || e.key === "ArrowRight" || e.key === "j") nextIdx = (curIdx + 1) % activeRecords.length
    else if (e.key === "ArrowUp" || e.key === "ArrowLeft" || e.key === "k") nextIdx = (curIdx - 1 + activeRecords.length) % activeRecords.length
    else if (e.key === "Home") nextIdx = 0
    else if (e.key === "End") nextIdx = activeRecords.length - 1
    else return
    e.preventDefault()
    const next = activeRecords[nextIdx]!
    selectHero(next.leader.id)
    const btn = itemRefs.current[nextIdx]
    btn?.focus()
    btn?.scrollIntoView({ block: "nearest", inline: "center" })
  }

  const emptyUrl = useMemo(() => svgUrl(emptyScene("no-heroes", { tone: theme === "light" ? "light" : "dark", size: 160 })), [theme])

  if (guest) {
    return (
      <div className="gh-wrap">
        <Empty
          title="Leaders are for the workspace owner"
          text="Your quests still get led and checked by the Angel behind the scenes."
        />
      </div>
    )
  }

  if (!team.length) {
    return (
      <div className="gh-wrap">
        <div className="gh-empty">
          <img className="gh-empty-art" src={emptyUrl} alt="" width={160} height={96} draggable={false} />
          <h2>No Leader yet</h2>
          <p>The first quest of this workspace calls one. They stay, learn and grow.</p>
        </div>
      </div>
    )
  }

  const selected = records.find(r => r.leader.id === selectedId) ?? activeRecords[0] ?? archivedRecords[0]!
  const workingNow = activeRecords.filter(r => !!r.activeQuest)
  const waitingForYou = activeRecords.filter(r => r.needsOwner)
  const totalDelivered = records.reduce((s, r) => s + r.delivered, 0)

  const hrefOf = (q: Quest) => (questHref ? questHref(q) : `#w/${q.project}/quest/${q.id}`)
  const groundRingsUrl = useMemo(() => svgUrl(mapGround("rings", { tone: theme === "light" ? "light" : "dark" })), [theme])

  const assignBeing = (leaderId: string, beingId: string | null) => {
    writeStoredBeing(leaderId, beingId)
    setBeingOverrides(prev => {
      const next = { ...prev }
      if (beingId) next[leaderId] = beingId
      else delete next[leaderId]
      return next
    })
    if (beingId) {
      const idx = BEING_IDS.indexOf(beingId)
      const avatarIndex = idx >= 0 ? idx + 1 : 1
      if (onChangeBeing) onChangeBeing(leaderId, beingId, avatarIndex)
      else order("leader", { id: leaderId, avatar: avatarIndex })
    }
    feel("switch")
    setPickerOpen(false)
  }

  return (
    <div className="gh-wrap">
      {/* Compact ground header: <= 76px on phone, zero gold, zero nested boxes */}
      <header className="gh-topbar">
        <div className="gh-topbar-row">
          <h1 className="gh-title">Heroes</h1>
          <p className="gh-topbar-nums gk-num">
            <span>{activeRecords.length} active</span>
            {workingNow.length > 0 && <span className="gh-num-live">{workingNow.length} working</span>}
            <span>{totalDelivered} delivered</span>
          </p>
        </div>
      </header>

      {/* Gold ONLY when the owner must act */}
      {waitingForYou.length > 0 && (
        <You
          title="Waiting for you"
          text={
            waitingForYou.length === 1
              ? `${waitingForYou[0]!.leader.name} waits for your decision on #${waitingForYou[0]!.activeQuest!.n}: ${waitingForYou[0]!.activeQuest!.title}.`
              : `${waitingForYou.length} Leaders wait for your decision.`
          }
          moves={waitingForYou.slice(0, 2).map((r, i) => ({
            id: r.activeQuest!.id,
            say: `Open #${r.activeQuest!.n}`,
            tip: `${r.leader.name}: ${r.activeQuest!.title}`,
            main: i === 0,
          }))}
          onMove={m => {
            const found = waitingForYou.find(r => r.activeQuest?.id === m.id)?.activeQuest
            if (!found) return
            if (onOpenQuest) onOpenQuest(found)
            else go(`w/${found.project}/quest/${found.id}`)
          }}
        />
      )}

      {/* Character-Select Layout: horizontal swipe strip on phone, vertical column on desktop + giant hero stage right next to it */}
      <div className="gh-select-layout">
        <nav className="gh-roster-rail" aria-label="Hero roster">
          <div
            className="gh-roster-strip"
            role="listbox"
            aria-label="Choose a Hero"
            onKeyDown={onRosterKeyDown}
          >
            {activeRecords.map((r, idx) => {
              const isSel = r.leader.id === selected.leader.id
              const isLit = r.beingState === "working" || r.beingState === "fighting"
              return (
                <button
                  key={r.leader.id}
                  ref={el => { itemRefs.current[idx] = el }}
                  type="button"
                  role="option"
                  aria-selected={isSel}
                  tabIndex={isSel ? 0 : -1}
                  className="gh-roster-item"
                  data-leader={r.leader.id}
                  data-state={r.beingState}
                  data-lit={isLit || undefined}
                  data-needs={r.needsOwner || undefined}
                  data-flash={flashedId === r.leader.id || undefined}
                  onClick={() => selectHero(r.leader.id)}
                >
                  <span className="gh-roster-fig">
                    <BeingArt
                      being={r.being}
                      level={r.level}
                      state={r.beingState}
                      theme={theme}
                      size={52}
                      label={`${r.leader.name}, level ${r.level}`}
                    />
                    {isLit && <span className="gh-eye-pip" aria-hidden="true" />}
                  </span>
                  <span className="gh-roster-meta">
                    <span className="gh-roster-name">{r.leader.name}</span>
                    <span className="gh-roster-sub">
                      <span className="gk-num">Level {r.level}</span>
                      <span className="gh-roster-role">· {r.leader.field}</span>
                    </span>
                    <span className="gh-roster-status" data-lit={isLit || undefined} data-needs={r.needsOwner || undefined}>
                      {r.doingShort}
                      {r.doingSince !== undefined && (
                        <span className="gk-num"> · {formatSince(r.doingSince, clockNow)}</span>
                      )}
                    </span>
                  </span>
                </button>
              )
            })}
          </div>
        </nav>

        {/* CHOSEN HERO STAGE (one forged Plate for what is picked up; skills/memory sit cleanly on hairline ground below) */}
        <HeroStage
          record={selected}
          theme={theme}
          groundRingsUrl={groundRingsUrl}
          now={clockNow}
          flashed={flashedId === selected.leader.id}
          hrefOf={hrefOf}
          onOpenPicker={() => {
            feel("open")
            setPickerOpen(true)
          }}
          onRename={onRename}
          onChangeField={onChangeField}
          onForgetMemory={onForgetMemory}
          onForgetSkill={onForgetSkill}
          onArchive={onArchive}
        />

        {archivedRecords.length > 0 && (
          <details
            className="gh-archived-fold"
            open={archivedOpen || undefined}
            onToggle={e => setArchivedOpen((e.currentTarget as HTMLDetailsElement).open)}
          >
            <summary className="gh-archived-sum">
              <span>Archived ({archivedRecords.length})</span>
            </summary>
            <div className="gh-archived-list">
              {archivedRecords.map(r => (
                <button
                  key={r.leader.id}
                  type="button"
                  className="gh-roster-item gh-roster-archived"
                  aria-pressed={selected.leader.id === r.leader.id}
                  data-leader={r.leader.id}
                  onClick={() => selectHero(r.leader.id)}
                >
                  <BeingArt being={r.being} level={r.level} state="resting" theme={theme} size={38} />
                  <span className="gh-roster-meta">
                    <span className="gh-roster-name">{r.leader.name}</span>
                    <span className="gh-roster-sub">Level {r.level} · Archived</span>
                  </span>
                </button>
              ))}
            </div>
          </details>
        )}
      </div>

      {/* Change Being Sheet (all 72 curated Beings across 14 worlds, lazy-loaded when opened) */}
      <Sheet
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        title={`Choose being for ${selected.leader.name}`}
        subtitle={`Fits name and field by default. Pick any of ${allPickerBeings.length} beings across 14 worlds.`}
        tone="calm"
        footer={
          beingOverrides[selected.leader.id] ? (
            <Button kind="quiet" size="sm" onClick={() => assignBeing(selected.leader.id, null)}>
              Use automatic match
            </Button>
          ) : undefined
        }
      >
        <div className="gh-topic-bar" role="tablist" aria-label="Filter beings by kind">
          {(["all", "human", "monster"] as const).map(g => (
            <button
              key={g}
              type="button"
              role="tab"
              className="gh-topic-pill"
              aria-selected={pickerGroup === g}
              onClick={() => {
                feel("switch")
                setPickerGroup(g)
              }}
            >
              {g === "all" ? `All (${allPickerBeings.length})` : g === "human" ? "Human & Masked" : "Monster & Abstract"}
            </button>
          ))}
        </div>
        {(() => {
          const shown = pickerGroup === "all" ? allPickerBeings : allPickerBeings.filter(b => b.group === pickerGroup)
          const byWorld = new Map<string, BeingSpec[]>()
          for (const b of shown) {
            const arr = byWorld.get(b.world)
            if (arr) arr.push(b)
            else byWorld.set(b.world, [b])
          }
          return [...byWorld.entries()].map(([worldId, items]) => (
            <div key={worldId} className="gh-picker-group">
              <h3 className="gh-picker-head">{WORLDS[worldId as keyof typeof WORLDS] ?? worldId} ({items.length})</h3>
              <div className="gh-picker-grid">
                {items.map(b => {
                  const chosenNow = selected.being.id === b.id
                  return (
                    <button
                      key={b.id}
                      type="button"
                      className="gh-picker-cell"
                      aria-pressed={chosenNow}
                      onClick={() => assignBeing(selected.leader.id, b.id)}
                    >
                      <BeingArt being={b} level={selected.level} state="working" theme={theme} size={54} />
                      <strong>{b.name}</strong>
                      <span>{b.archetype}</span>
                    </button>
                  )
                })}
              </div>
            </div>
          ))
        })()}
      </Sheet>
    </div>
  )
})

// ==========================================================================
// HERO STAGE (240px+ engraved pedestal on desktop, 160px immediate on phone)
// ==========================================================================

function HeroStage({
  record: r,
  theme,
  groundRingsUrl,
  now,
  flashed,
  hrefOf,
  onOpenPicker,
  onRename,
  onChangeField,
  onForgetMemory,
  onForgetSkill,
  onArchive,
}: {
  record: HeroRecord
  theme: BeingTheme
  groundRingsUrl: string
  now: number
  flashed: boolean
  hrefOf: (q: Quest) => string
  onOpenPicker: () => void
  onRename?: (id: string, name: string) => unknown
  onChangeField?: (id: string, field: string) => unknown
  onForgetMemory?: (leaderId: string, memoryId: string) => unknown
  onForgetSkill?: (leaderId: string, skillId: string) => unknown
  onArchive?: (leaderId: string, archived: boolean) => unknown
}) {
  const l = r.leader
  const isLit = r.beingState === "working" || r.beingState === "fighting"
  const milestone = nextVisualMilestone(r.level)
  const levelMarkUrl = useMemo(
    () => svgUrl(levelMark(r.level, { tone: theme === "light" ? "light" : "dark", size: 24 })),
    [r.level, theme],
  )
  const shadowUrl = useMemo(
    () => (milestone ? svgUrl(beingSvg(r.being, milestone.target, "resting", { theme: "unlit", size: 52 })) : null),
    [r.being.id, milestone?.target],
  )
  const pointsTip = "A delivered quest gives 10 points, a hard one 16, a skill that works 5, and a memory that helps 3."

  return (
    <section
      className="gh-dossier"
      data-leader={l.id}
      data-archived={l.archived ? "true" : undefined}
      data-flash={flashed ? "true" : undefined}
      aria-label={`Selected hero: ${l.name}`}
    >
      {/* THE PICKED HERO: engraved ground stage + identity & live work beside it */}
      <Plate as="article" tone={isLit ? "run" : "calm"} cut="lg" flush className="gh-stage-plate">
        <div className="gh-stage-grid">
          {/* Left: Giant Sculpted Being on engraved rings ground */}
          <div className="gh-pedestal" data-state={r.beingState}>
            <div className="gh-pedestal-ground" aria-hidden="true">
              <img src={groundRingsUrl} alt="" width={260} height={260} draggable={false} />
            </div>
            <div className="gh-pedestal-figure">
              <BeingArt
                being={r.being}
                level={r.level}
                state={r.beingState}
                theme={theme}
                size={240}
                label={`${l.name}, ${r.being.archetype}, level ${r.level}, ${r.beingState}`}
                className="gh-hero-giant"
              />
            </div>
            <div className="gh-pedestal-foot">
              <span className="gh-archetype">
                {r.being.archetype} · {r.rankName}
              </span>
              <button type="button" className="gh-change-being" onClick={onOpenPicker}>
                Change being
              </button>
            </div>
          </div>

          {/* Right: Who they are, what they do now, real record, level bar + next-step shadow */}
          <div className="gh-stage-info">
            <div className="gh-id-head">
              <div className="gh-field-group">
                <div className="gh-field gh-field-name">
                  <Field
                    value={l.name}
                    save={name => (name ? (onRename ? onRename(l.id, name) : order("leader", { id: l.id, name })) : null)}
                    aria-label="Name"
                    maxLength={40}
                  />
                </div>
                <div className="gh-field gh-field-role">
                  <Field
                    value={l.field}
                    save={field => (field ? (onChangeField ? onChangeField(l.id, field) : order("leader", { id: l.id, field })) : null)}
                    aria-label="Field"
                    maxLength={40}
                  />
                </div>
              </div>
              <div className="gh-level-crest" aria-label={`Level ${r.level}, ${r.rankName} rank`}>
                <img className="gh-level-mark" src={levelMarkUrl} alt="" width={24} height={24} draggable={false} />
                <span className="gh-level-word gk-num">Level {r.level}</span>
              </div>
            </div>

            {/* What they do right now */}
            <div className="gh-now-line" data-state={r.beingState} data-needs={r.needsOwner || undefined}>
              <div className="gh-now-line-top">
                <Tag
                  tone={r.needsOwner ? "you" : isLit ? "run" : "calm"}
                  pulse={isLit && !r.needsOwner}
                  shape={r.beingState === "fighting" ? "bolt" : "dot"}
                >
                  {r.activeQuest ? sayAngel(badge(r.activeQuest)) : r.stateWord}
                </Tag>
                {r.doingSince !== undefined && (
                  <span className="gh-now-elapsed gk-num">{formatSince(r.doingSince, now)}</span>
                )}
              </div>
              {r.activeQuest ? (
                <a className="gh-quest-link" href={hrefOf(r.activeQuest)}>
                  {l.archived
                    ? `Finishes quest ${r.activeQuest.n}: ${r.activeQuest.title}`
                    : `Quest ${r.activeQuest.n}: ${r.activeQuest.title}`}
                </a>
              ) : (
                <p className="gh-now-idle">{r.doingSentence}</p>
              )}
            </div>

            {/* Proven track record (real numbers, plain words, no frames) */}
            <dl className="gh-proof-list" aria-label="Real track record">
              <div>
                <dt>Delivered</dt>
                <dd className="gk-num">{r.delivered === 1 ? "1 quest" : `${r.delivered} quests`}</dd>
              </div>
              <div>
                <dt>First try</dt>
                <dd className={r.ledDelivered > 0 && r.firstTryCount > 0 ? "gh-proof-pass gk-num" : "gk-num"}>
                  {r.firstTryPhrase}
                </dd>
              </div>
              <div>
                <dt>Time</dt>
                <dd className="gk-num">{r.usualPhrase}</dd>
              </div>
              {r.strengths.length > 0 && (
                <div>
                  <dt>Good at</dt>
                  <dd>{r.strengths.join(" · ")}</dd>
                </div>
              )}
            </dl>

            {/* One level bar + next milestone shadow */}
            <div className="gh-level-row">
              <div className="gh-level-bar">
                <Tip text={pointsTip} title={`Level ${r.level}`}>
                  <div className="gh-level-head">
                    <span className="gk-num">{r.toNext} points to level {r.level + 1}</span>
                    <span className="gh-level-frac gk-num">{r.have} / {r.need}</span>
                  </div>
                </Tip>
                <Meter value={r.xpProgress} tone={isLit ? "run" : "calm"} size="md" />
              </div>
              {milestone && shadowUrl && (
                <Tip text={milestone.label} title={`Next form at level ${milestone.target}`}>
                  <div className="gh-next-shadow" aria-label={milestone.label}>
                    <img className="gh-shadow-art" src={shadowUrl} alt="" width={52} height={52} draggable={false} />
                    <span className="gh-shadow-lbl gk-num">Level {milestone.target}</span>
                  </div>
                </Tip>
              )}
            </div>
          </div>
        </div>
      </Plate>

      {/* Skills & Memory: clean ground sections with thin hairlines & quiet Forget */}
      <div className="gh-knowledge-grid">
        <section className="gh-know-section" aria-label={`Skills of ${l.name}`}>
          <header className="gh-know-head">
            <h3>Skills</h3>
            <span className="gh-know-count gk-num">{l.skills.length}</span>
          </header>
          {!l.skills.length ? (
            <p className="gh-know-empty">No skill yet.</p>
          ) : (
            <ul className="gh-know-list">
              {l.skills.map(s => (
                <li key={s.id} className="gh-know-item">
                  <div className="gh-know-body">
                    <div className="gh-know-title-row">
                      <strong>{s.name}</strong>
                      <span className="gh-know-meta gk-num">
                        {s.tried ? `worked ${s.tried} ${s.tried === 1 ? "time" : "times"}` : "not tried yet"}
                      </span>
                    </div>
                    <Markdown text={s.text} />
                  </div>
                  <QuietForget
                    label={`Forget skill ${s.name}`}
                    onConfirm={() => (onForgetSkill ? onForgetSkill(l.id, s.id) : order("leader.forget", { id: l.id, skill: s.id }))}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="gh-know-section" aria-label={`Memory of ${l.name}`}>
          <header className="gh-know-head">
            <h3>Memory</h3>
            <Tip text={`${l.memory.length} of ${r.memMax} notes used at level ${r.level}.`}>
              <span className="gh-know-count gk-num">{l.memory.length} of {r.memMax}</span>
            </Tip>
          </header>
          {!l.memory.length ? (
            <p className="gh-know-empty">Nothing learned yet.</p>
          ) : (
            <ul className="gh-know-list">
              {l.memory.map(m => (
                <li key={m.id} className="gh-know-item">
                  <div className="gh-know-body">
                    <Markdown text={m.text} />
                    <div className="gh-know-meta">
                      {m.from && <span>{m.from}</span>}
                      {m.used !== undefined && m.used > 0 && (
                        <span className="gk-num">· helped {m.used} {m.used === 1 ? "time" : "times"}</span>
                      )}
                    </div>
                  </div>
                  <QuietForget
                    label="Forget memory note"
                    onConfirm={() => (onForgetMemory ? onForgetMemory(l.id, m.id) : order("leader.forget", { id: l.id, memory: m.id }))}
                  />
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Quiet Archive / Bring back footer on hairline */}
      <div className="gh-archive-row">
        <p className="gh-archive-note">
          {l.archived ? "Gets no new quest." : "Gets no new quest, and finishes the one it has."}
        </p>
        {l.archived ? (
          <Button
            kind="quiet"
            size="sm"
            feelKind="open"
            onClick={() => (onArchive ? onArchive(l.id, false) : order("leader", { id: l.id, archived: false }))}
          >
            Bring back
          </Button>
        ) : (
          <Button
            kind="quiet"
            size="sm"
            asksFirst
            confirmLabel="Archive this Leader?"
            onClick={() => (onArchive ? onArchive(l.id, true) : order("leader", { id: l.id, archived: true }))}
          >
            Archive
          </Button>
        )}
      </div>
    </section>
  )
}

// ==========================================================================
// TAVERN FEED (Beings instead of small signs, clean ground rows, short head)
// ==========================================================================

export type TavernFeedProps = {
  project: Project
  entries: readonly Tavern[]
  leaders: readonly Leader[]
  quests: readonly Quest[]
  me?: User
  chosen?: string
  jumpSeq?: number
  guest?: boolean
  questHref?: (q: Quest) => string
  onSend?: (text: string) => boolean
}

export const TavernFeed = memo(function TavernFeed({
  project,
  entries,
  leaders,
  quests,
  me,
  chosen,
  jumpSeq = 0,
  guest,
  questHref,
  onSend,
}: TavernFeedProps) {
  const theme = useSvgTheme()
  const [flashed, setFlashed] = useState<string | undefined>()
  const [topicFilter, setTopicFilter] = useState<string>("all")
  const [text, setText] = useState("")
  const endRef = useRef<HTMLDivElement>(null)

  const allSaid = useMemo(
    () => entries.filter(t => t.project === project.id).sort((a, b) => a.at - b.at),
    [entries, project.id],
  )

  const questById = useMemo(() => new Map(quests.map(q => [q.id, q])), [quests])
  const leaderByIdOrName = useMemo(() => {
    const m = new Map<string, Leader>()
    for (const l of leaders) {
      m.set(l.id, l)
      m.set(l.name, l)
    }
    return m
  }, [leaders])

  const windowed = useMemo(() => {
    const start = Math.max(0, allSaid.length - 100)
    if (!chosen) return allSaid.slice(start)
    const idx = allSaid.findIndex(t => t.id === chosen)
    return idx >= 0 && idx < start ? allSaid.slice(Math.max(0, idx - 10)) : allSaid.slice(start)
  }, [allSaid, chosen])

  const topics = useMemo(() => {
    const seen = new Set<string>()
    const list: { id: string; label: string; count: number }[] = []
    for (let i = windowed.length - 1; i >= 0; i--) {
      const qid = windowed[i]!.quest
      if (!qid || seen.has(qid)) continue
      seen.add(qid)
      const q = questById.get(qid)
      if (!q) continue
      const count = windowed.filter(x => x.quest === qid).length
      list.push({ id: q.id, label: `#${q.n} ${q.title}`, count })
      if (list.length >= 5) break
    }
    return list
  }, [windowed, questById])

  const effectiveTopic = chosen && windowed.some(t => t.id === chosen && t.quest !== topicFilter) ? "all" : topicFilter
  const said = useMemo(
    () => (effectiveTopic === "all" ? windowed : windowed.filter(t => t.quest === effectiveTopic)),
    [windowed, effectiveTopic],
  )

  const prevCount = useRef(said.length)
  useEffect(() => {
    if (!chosen && said.length > prevCount.current) {
      endRef.current?.scrollIntoView({ block: "nearest" })
    }
    prevCount.current = said.length
  }, [said.length, chosen])

  useEffect(() => {
    if (!chosen) return
    const el = document.querySelector<HTMLElement>(`.gh-tavern li[data-tavern="${CSS.escape(chosen)}"]`)
    if (!el) return
    el.scrollIntoView({ block: "center" })
    setFlashed(undefined)
    let timer: ReturnType<typeof setTimeout> | undefined
    const raf = requestAnimationFrame(() => {
      setFlashed(chosen)
      timer = setTimeout(() => setFlashed(prev => (prev === chosen ? undefined : prev)), 2500)
    })
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(timer)
    }
  }, [chosen, jumpSeq, said.length])

  if (guest) {
    return (
      <div className="gh-wrap">
        <Empty
          title="The tavern is for the workspace owner"
          text="Leaders share short coordination notes here."
        />
      </div>
    )
  }

  const authorOf = (t: Tavern) => {
    if (t.kind === "ichor") return "Ichor"
    if (t.kind === "you") return "You"
    if (t.kind === "god") return "God"
    return leaderByIdOrName.get(t.from)?.name ?? t.from
  }

  const hrefOf = (q: Quest) => (questHref ? questHref(q) : `#w/${q.project}/quest/${q.id}`)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const trimmed = text.trim()
    if (!trimmed) return
    const ok = onSend ? onSend(trimmed) : order("tavern", { project: project.id, text: trimmed })
    if (ok) {
      feel("send")
      setText("")
    }
  }

  return (
    <div className="gh-wrap gh-tavern">
      {/* Compact ground header <= 96px on phone */}
      <header className="gh-topbar">
        <div className="gh-topbar-row">
          <h1 className="gh-title">Tavern</h1>
          <span className="gh-topbar-nums">Short notes between Leaders</span>
        </div>

        {topics.length > 0 && (
          <div className="gh-topic-bar" role="tablist" aria-label="Filter tavern by quest">
            <button
              type="button"
              role="tab"
              className="gh-topic-pill"
              aria-selected={effectiveTopic === "all"}
              onClick={() => {
                feel("switch")
                setTopicFilter("all")
              }}
            >
              All ({windowed.length})
            </button>
            {topics.map(t => (
              <button
                key={t.id}
                type="button"
                role="tab"
                className="gh-topic-pill"
                aria-selected={effectiveTopic === t.id}
                onClick={() => {
                  feel("switch")
                  setTopicFilter(t.id)
                }}
              >
                {t.label}
              </button>
            ))}
          </div>
        )}
      </header>

      {!said.length ? (
        <Empty
          title="The tavern is quiet"
          text="Leaders write here what the others should know. You can write too."
          icon={<img src={mark} alt="" width={36} height={36} />}
        />
      ) : (
        <ol className="gh-tavern-list" aria-label="Tavern">
          {said.map((t, i) => {
            const q = t.quest ? questById.get(t.quest) : undefined
            const leader = t.kind === "leader" ? leaderByIdOrName.get(t.from) : undefined
            const showDay = !said[i - 1] || new Date(said[i - 1]!.at).toDateString() !== new Date(t.at).toDateString()
            const leaderLevel = leader ? levelOf(leader.xp).level : 1
            const leaderBeing = leader ? pickBeingForLeader(leader, readStoredBeing(leader.id)) : undefined
            const leaderActive = leader ? quests.some(x => x.id === leader.quest && !over(x)) : false

            return (
              <li
                key={t.id}
                className="gh-tavern-entry"
                data-kind={t.kind}
                data-tavern={t.id}
                data-flash={flashed === t.id ? "true" : undefined}
              >
                {showDay && (
                  <p className="gh-day">
                    <span>{day(t.at)}</span>
                  </p>
                )}

                <div className="gh-said-row" data-kind={t.kind}>
                  {t.kind === "leader" && leaderBeing ? (
                    <BeingArt
                      being={leaderBeing}
                      level={leaderLevel}
                      state={leaderActive ? "working" : "resting"}
                      theme={theme}
                      size={38}
                    />
                  ) : t.kind === "you" ? (
                    <SigilFrame kind="person" tone="calm" size={34} sigil={me ? (me.id.charCodeAt(0) % 46) + 1 : 1} />
                  ) : (
                    <span className="gh-ichor-mark" aria-hidden="true">
                      <img src={mark} alt="" width={26} height={26} />
                    </span>
                  )}

                  <div className="gh-said-main">
                    <div className="gh-said-head">
                      <strong className="gh-said-author">{authorOf(t)}</strong>
                      {leader?.field && <span className="gh-said-role">{leader.field}</span>}
                      <time className="gh-said-time gk-num">{clock(t.at)}</time>
                    </div>

                    {q && (
                      <div className="gh-said-topic">
                        <Glyph name="next" size={12} />
                        <Tip text={q.goal} title={`Quest #${q.n}: ${q.title}`}>
                          <a className="gh-topic-link" href={hrefOf(q)}>
                            <span className="gh-topic-num gk-num">#{q.n}</span>
                            <span className="gh-topic-title">{q.title}</span>
                          </a>
                        </Tip>
                        <Tag
                          tone={q.state === "delivered" ? "run" : needsYou(q) ? "you" : "calm"}
                          shape="none"
                        >
                          {sayAngel(badge(q))}
                        </Tag>
                      </div>
                    )}

                    <div className="gh-said-text">
                      <Markdown text={t.text} />
                    </div>
                  </div>
                </div>
              </li>
            )
          })}
        </ol>
      )}

      <div ref={endRef} />

      {!project.archived && (
        <form className="gh-tavern-form" onSubmit={submit}>
          <textarea
            className="gh-tavern-input"
            value={text}
            rows={2}
            maxLength={1000}
            placeholder="Write to the Leaders"
            aria-label="Write into the tavern"
            onChange={e => setText(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) submit(e)
            }}
          />
          <Button type="submit" kind="main" disabled={!text.trim()}>
            Write
          </Button>
        </form>
      )}
    </div>
  )
})

// ==========================================================================
// DROP-IN LIVE WRAPPERS (exact same signatures as src/web/board.tsx)
// ==========================================================================

export function Leaders({ project, chosen }: { project: Project; chosen?: string }) {
  const live = useLive()
  const tasks = useAllTasks()
  const jumpSeq = useJumpSeq()
  return (
    <LeadersView
      project={project}
      leaders={live.leader}
      quests={live.quest}
      tasks={tasks}
      chosen={chosen}
      jumpSeq={jumpSeq}
      guest={live.me?.role === "guest"}
    />
  )
}

export function TavernView({ project, chosen }: { project: Project; chosen?: string }) {
  const live = useLive()
  const jumpSeq = useJumpSeq()
  return (
    <TavernFeed
      project={project}
      entries={live.tavern}
      leaders={live.leader}
      quests={live.quest}
      me={live.me}
      chosen={chosen}
      jumpSeq={jumpSeq}
      guest={live.me?.role === "guest"}
    />
  )
}
