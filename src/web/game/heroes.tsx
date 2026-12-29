/**
 * Leader roster, pixel portraits and live quest details.
 * Built on src/web/game/sigil/being.ts, levels.ts, world.ts, glance.ts, kit.tsx, and src/level.ts.
 */
import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react"
import { levelOf, memoryRoom } from "../../level.ts"
import { badge } from "../../status.ts"
import type { Leader, Project, Quest, Task, User } from "../../types.ts"
import { counts, type CountGroup } from "../counts.ts"
import { feel } from "../effects/feel.ts"
import { order, useAllTasks, useLiveSlice, useOwner } from "../live.ts"
import { Markdown } from "../markdown.tsx"
import { useTheme } from "../plate.ts"
import { useJumpSeq } from "./search-state.ts"
import { SavedField, go, over } from "../ui.tsx"
import { leaderGlance, passedFirstTry } from "./glance.ts"
import {
  Button,
  Empty,
  formatSince,
  Glyph,
  Meter,
  Plate,
  Sheet,
  Tabs,
  Tag,
  Tip,
  useClock,
  You,
  type Tone,
} from "./kit.tsx"
import { later } from "./later.tsx"
import {
  BEING_IDS,
  beingSvg,
  getBeingSpec,
  loadAllBeings,
  registerBeingPack,
  resolveBeingId,
  WORLDS,
  type BeingSpec,
  type BeingState,
  type BeingTheme,
} from "./sigil/being.ts"
import { PACK_P1 } from "./sigil/packs/p1.ts"
import { levelMark, tierOfLevel } from "./sigil/levels.ts"
import { useBeing, svgUrl } from "./art.tsx"
import { emptyScene } from "./sigil/world.ts"

// First pack on initial render. Other packs load as needed or when opening the picker.
registerBeingPack(PACK_P1)
const CORE_BEINGS: readonly BeingSpec[] = PACK_P1.specs
const SkillDraftEditor = later(async () => (await import("./skill-draft.tsx")).SkillDraftEditor, "div")

// ==========================================================================
// BEING SELECTION (saved avatar, owner-changeable)
// ==========================================================================

/** The face of a Leader is its saved avatar and nothing else, so it is the same on every page and every device. */
export const pickBeingIdForLeader = (leader: Leader, chosenNow?: string): string => resolveBeingId(chosenNow ?? leader.avatar)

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
  if (level < 5) return { target: 5, label: "Level 5 lights the ruby clasp" }
  if (level < 10) return { target: 10, label: "Level 10 adds silver shoulder guards" }
  if (level < 20) return { target: 20, label: "Level 20 adds a winged mantle" }
  return null
}

const useSvgTheme = (): BeingTheme => useTheme()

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
  isRunning: boolean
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
  questGroup?: ReadonlyMap<string, CountGroup>,
): HeroRecord {
  const glance = leaderGlance(leader, { quests, tasks, now })
  const groups = questGroup ?? counts({ projects: [], quests, tasks, now }).questGroup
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

  const activeGroup = activeQuest ? groups.get(activeQuest.id) : undefined
  const isRunning = activeGroup === "run"
  const needsOwner = activeGroup === "you"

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
  const firstTryCount = ledDelivered.filter(passedFirstTry).length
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
    isRunning,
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

export function BeingArt({
  being,
  wearer,
  level,
  state,
  theme,
  size,
  label,
  className,
}: {
  being: string | BeingSpec
  wearer?: string
  level: number
  state: BeingState
  theme: BeingTheme
  size: number
  label?: string
  className?: string
}) {
  const id = resolveBeingId(being)
  const ready = useBeing(id)
  const url = useMemo(
    () => svgUrl(beingSvg(id, level, state, { wearer, theme, size })),
    [id, wearer, level, state, theme, size, ready],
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
  return (
    <Button size="sm" className="gh-quiet-forget" aria-label={label}
      asksFirst confirmLabel="Forget it?" onClick={onConfirm}>
      Forget
    </Button>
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
  me?: User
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
  me,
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
  const [pickerPartial, setPickerPartial] = useState(false)
  const [draft, setDraft] = useState<{ projectId: string; heroId: string; ownerId: string }>()
  const [allPickerBeings, setAllPickerBeings] = useState<readonly BeingSpec[]>(CORE_BEINGS)
  const [pickerGroup, setPickerGroup] = useState<"all" | "human" | "monster">("all")
  const [flashedId, setFlashedId] = useState<string | undefined>()
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([])
  const isTrying = Boolean(me && "trying" in me && (me as { trying?: unknown }).trying)
  const canMakeSkill = !guest && !project.archived && me?.role === "owner" && !isTrying

  // Load all beings only when the owner opens the Change being sheet.
  useEffect(() => {
    if (!pickerOpen) return
    let alive = true
    setPickerPartial(false)
    void loadAllBeings().then(list => {
      if (!alive) return
      setAllPickerBeings(list)
      setPickerPartial(list.length < BEING_IDS.length)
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

  const [archivedOpen, setArchivedOpen] = useState(false)

  // A face chosen a moment ago shows at once. As soon as the server has saved one, that one counts.
  const avatars = team.map(l => `${l.id}:${l.avatar}`).join(",")
  useEffect(() => setBeingOverrides({}), [avatars])

  const questGroup = useMemo(
    () => counts({ projects: [project], quests, tasks, guest: !!guest, now: clockNow }).questGroup,
    [project, quests, tasks, guest, clockNow],
  )

  const records = useMemo(
    () => team.map(l => buildHeroRecord(l, quests, tasks, clockNow, beingOverrides[l.id], questGroup)),
    [team, quests, tasks, clockNow, beingOverrides, questGroup],
  )

  const activeRecords = useMemo(() => records.filter(r => !r.leader.archived), [records])
  const archivedRecords = useMemo(() => records.filter(r => !!r.leader.archived), [records])

  const fallback = activeRecords[0] ?? archivedRecords[0]
  const [selection, setSelection] = useState({
    projectId: project.id, chosen, jumpSeq, id: "", pending: !!chosen, linked: false,
  })
  const newWorkspace = selection.projectId !== project.id
  const navigated = newWorkspace || selection.chosen !== chosen || selection.jumpSeq !== jumpSeq
  // A missing link can resolve later, until the user makes a choice. Once
  // resolved, even removing and restoring that record must not replay the link.
  const seeking = !!chosen && (navigated || selection.pending)
  const target = seeking ? records.find(r => r.leader.id === chosen) : undefined
  const current = newWorkspace || (navigated && chosen) ? undefined : records.find(r => r.leader.id === selection.id)
  const selected = target ?? current ?? fallback
  const selectedId = selected?.leader.id ?? ""
  if (navigated || target || selection.id !== selectedId) {
    setSelection({
      projectId: project.id, chosen, jumpSeq, id: selectedId,
      pending: seeking && !target, linked: !!target,
    })
    if (selected?.leader.archived) setArchivedOpen(true)
  }

  // Invalidate before rendering children. Mounting the editor sends an open order.
  const skillDraftOpen = !!draft && canMakeSkill && draft.projectId === project.id &&
    draft.heroId === selectedId && draft.ownerId === me?.id
  if (draft && !skillDraftOpen) setDraft(undefined)

  const linked = selection.linked ? chosen : undefined
  useEffect(() => {
    setFlashedId(undefined)
    if (!linked) return
    const el = document.querySelector<HTMLElement>(`.gh-roster-item[data-leader="${CSS.escape(linked)}"]`)
    if (el) el.scrollIntoView({ block: "nearest", inline: "center" })
    let timer: ReturnType<typeof setTimeout> | undefined
    const raf = requestAnimationFrame(() => {
      setFlashedId(linked)
      timer = setTimeout(() => setFlashedId(prev => (prev === linked ? undefined : prev)), 2400)
    })
    return () => {
      cancelAnimationFrame(raf)
      clearTimeout(timer)
    }
  }, [project.id, linked, jumpSeq])

  const selectHero = (id: string) => {
    if (id !== selectedId) feel("switch")
    setSelection({ ...selection, id, pending: false, linked: false })
  }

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

  if (!selected) {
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

  const workingNow = activeRecords.filter(r => r.isRunning)
  const waitingForYou = activeRecords.filter(r => r.needsOwner)
  const totalDelivered = records.reduce((s, r) => s + r.delivered, 0)

  const hrefOf = (q: Quest) => (questHref ? questHref(q) : `#w/${q.project}/quest/${q.id}`)

  const assignBeing = (leaderId: string, beingId: string) => {
    const avatar = BEING_IDS.indexOf(beingId) + 1
    const sent = onChangeBeing ? onChangeBeing(leaderId, beingId, avatar) : order("leader", { id: leaderId, avatar })
    if (sent !== false) setBeingOverrides(prev => ({ ...prev, [leaderId]: beingId }))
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
                      wearer={r.leader.id}
                      level={r.level}
                      state={r.beingState}
                      theme={theme}
                      size={40}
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
          now={clockNow}
          flashed={flashedId === selected.leader.id}
          hrefOf={hrefOf}
          canMakeSkill={canMakeSkill}
          skillDraftOpen={skillDraftOpen}
          onOpenSkillDraft={() => {
            if (!canMakeSkill || !me) return
            if (selection.pending) selectHero(selectedId)
            setDraft({ projectId: project.id, heroId: selectedId, ownerId: me.id })
          }}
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
                  <BeingArt being={r.being} wearer={r.leader.id} level={r.level} state="resting" theme={theme} size={36} />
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

      {/* Change Being Sheet (all beings, loaded when it opens) */}
      <Sheet
        open={pickerOpen}
        onClose={() => setPickerOpen(false)}
        title={`Choose being for ${selected.leader.name}`}
        subtitle={pickerPartial
          ? `${allPickerBeings.length} of ${BEING_IDS.length} portraits loaded. Reopen to try again.`
          : `Pick any of ${BEING_IDS.length} beings.`}
        tone="calm"
      >
        <Tabs className="gh-picker-tabs" label="Filter beings by kind" value={pickerGroup}
          items={[
            { id: "all", label: `All (${allPickerBeings.length})` },
            { id: "human", label: "Human & Masked" },
            { id: "monster", label: "Monster & Abstract" },
          ]}
          onChange={id => setPickerGroup(id === "human" || id === "monster" ? id : "all")} />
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
                      <BeingArt being={b} wearer={selected.leader.id} level={selected.level} state="working" theme={theme} size={48} />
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
      {draft && skillDraftOpen && (
        <SkillDraftEditor
          key={draft.heroId}
          source={{ kind: "hero", id: draft.heroId }}
          open={skillDraftOpen}
          onClose={() => setDraft(current => current === draft ? undefined : current)}
        />
      )}
    </div>
  )
})

// ==========================================================================
// HERO STAGE
// ==========================================================================

function HeroStage({
  record: r,
  theme,
  now,
  flashed,
  hrefOf,
  canMakeSkill,
  skillDraftOpen,
  onOpenSkillDraft,
  onOpenPicker,
  onRename,
  onChangeField,
  onForgetMemory,
  onForgetSkill,
  onArchive,
}: {
  record: HeroRecord
  theme: BeingTheme
  now: number
  flashed: boolean
  hrefOf: (q: Quest) => string
  canMakeSkill?: boolean
  skillDraftOpen?: boolean
  onOpenSkillDraft?: () => void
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
  const owner = useOwner()
  const levelMarkUrl = useMemo(
    () => svgUrl(levelMark(r.level, { tone: theme === "light" ? "light" : "dark", size: 24 })),
    [r.level, theme],
  )
  const ready = useBeing(r.being.id)
  const being = getBeingSpec(r.being.id) ?? r.being
  const shadowUrl = useMemo(
    () => (milestone ? svgUrl(beingSvg(r.being.id, milestone.target, "resting", { wearer: r.leader.id, theme: "unlit", size: 52 })) : null),
    [r.being.id, r.leader.id, milestone?.target, ready],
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
      {/* Selected hero, identity and live work */}
      <Plate as="article" tone={isLit ? "run" : "calm"} cut="lg" flush className="gh-stage-plate">
        <div className="gh-stage-grid">
          <div className="gh-pedestal" data-state={r.beingState}>
            <div className="gh-pedestal-figure">
              <BeingArt
                being={r.being}
                wearer={r.leader.id}
                level={r.level}
                state={r.beingState}
                theme={theme}
                size={240}
                label={`${l.name}, ${being.archetype}, level ${r.level}, ${r.beingState}`}
                className="gh-hero-giant"
              />
            </div>
            <div className="gh-pedestal-foot">
              <div className="gh-archetype">
                <strong>{being.archetype}</strong>
                <span>{r.rankName} rank</span>
              </div>
              <Button size="sm" feelKind={false} type="button" className="gh-change-being" onClick={onOpenPicker}>
                Change being
              </Button>
            </div>
          </div>

          {/* Right: Who they are, what they do now, real record, level bar + next-step shadow */}
          <div className="gh-stage-info">
            <div className="gh-id-head">
              <div className="gh-field-group">
                <div className="gh-field gh-field-name">
                  <SavedField
                    value={l.name}
                    save={name => (name ? (onRename ? onRename(l.id, name) : order("leader", { id: l.id, name })) : null)}
                    aria-label="Name"
                    maxLength={40}
                  />
                </div>
                <div className="gh-field gh-field-role">
                  <SavedField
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

            {canMakeSkill && (
              <div className="gh-hero-actions">
                <Button
                  kind="quiet"
                  size="sm"
                  data-make-skill=""
                  icon={<Glyph name="file" size={14} />}
                  aria-haspopup="dialog"
                  aria-expanded={skillDraftOpen}
                  key={l.id}
                  onClick={event => {
                    // WebKit pointer activation can leave focus outside the trigger.
                    event.currentTarget.focus({ preventScroll: true })
                    onOpenSkillDraft?.()
                  }}
                >
                  Make skill
                </Button>
              </div>
            )}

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
                  {owner && <QuietForget
                    label={`Forget skill ${s.name}`}
                    onConfirm={() => (onForgetSkill ? onForgetSkill(l.id, s.id) : order("leader.forget", { id: l.id, skill: s.id }))}
                  />}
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
                  {owner && <QuietForget
                    label="Forget memory note"
                    onConfirm={() => (onForgetMemory ? onForgetMemory(l.id, m.id) : order("leader.forget", { id: l.id, memory: m.id }))}
                  />}
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>

      {/* Quiet Archive / Bring back footer on hairline */}
      {owner && <div className="gh-archive-row">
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
      </div>}
    </section>
  )
}

// ==========================================================================
// DROP-IN LIVE WRAPPER
// ==========================================================================

export function Leaders({ project, chosen }: { project: Project; chosen?: string }) {
  const { leader, quest, guest, me } = useLiveSlice(s => ({ leader: s.leader, quest: s.quest, guest: s.me?.role === "guest", me: s.me }))
  const tasks = useAllTasks()
  const jumpSeq = useJumpSeq()
  return (
    <LeadersView
      project={project}
      leaders={leader}
      quests={quest}
      tasks={tasks}
      chosen={chosen}
      jumpSeq={jumpSeq}
      guest={guest}
      me={me}
    />
  )
}
