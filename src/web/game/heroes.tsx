/**
 * Leaders as heroes (character-select roster + dossier) and the Tavern (short Leader talk with topic context).
 * Built on src/web/game/kit.tsx, src/level.ts, src/status.ts and src/web/effects/feel.ts.
 * Drop-in compatible with src/web/board.tsx (Leaders & TavernView) and also exports pure views + HeroesHub.
 */
import { memo, useEffect, useMemo, useRef, useState, type FormEvent } from "react"
import { levelOf, memoryRoom } from "../../level.ts"
import { badge, needsYou } from "../../status.ts"
import type { Leader, Project, Quest, Task, Tavern, User } from "../../types.ts"
import { feel } from "../effects/feel.ts"
import { order, useAllTasks, useLive } from "../live.ts"
import { Markdown } from "../markdown.tsx"
import { useJumpSeq } from "../search.tsx"
import { clock, day, Field, go, mark, over } from "../ui.tsx"
import { leaderGlance } from "./glance.ts"
import {
  Button,
  CountUp,
  Empty,
  formatSince,
  Glyph,
  List,
  Meter,
  Plate,
  Ring,
  SigilFrame,
  Stats,
  Tabs,
  Tag,
  Tip,
  useClock,
  You,
  type Stat,
  type Tone,
} from "./kit.tsx"

// ==========================================================================
// REAL RECORD COMPUTATION (strictly from stored Leader, Quest & Task docs)
// ==========================================================================

export type HeroRecord = {
  leader: Leader
  level: number
  have: number
  need: number
  toNext: number
  xpProgress: number
  memMax: number
  activeQuest?: Quest
  needsOwner: boolean
  doingSince?: number
  stateWord: string
  doingText: string
  delivered: number
  ledDelivered: number
  firstTryCount: number
  firstTryText: string
  usualMinutes: number | null
  usualText: string
  workedSkills: number
  helpedMemories: number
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
  if (m === null || !Number.isFinite(m)) return "—"
  if (m < 1) return "<1 min"
  const rounded = Math.round(m)
  if (rounded < 60) return `${rounded} min`
  const h = Math.floor(rounded / 60)
  const rem = rounded % 60
  return rem ? `${h}h ${rem}m` : `${h}h`
}

export function buildHeroRecord(leader: Leader, quests: readonly Quest[], tasks: readonly Task[], now = Date.now()): HeroRecord {
  const glance = leaderGlance(leader, { quests, tasks, now })
  const { level, have, need } = levelOf(leader.xp)
  const toNext = Math.max(0, need - have)
  const xpProgress = need > 0 ? Math.min(1, have / need) : 0
  const memMax = memoryRoom(level)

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

  const doingText = activeQuest
    ? `${glance.state} · #${activeQuest.n} ${activeQuest.title}`
    : glance.now

  const ledDelivered = quests.filter(q => q.hero === leader.id && q.state === "delivered")
  const firstTryCount = ledDelivered.filter(
    q => (q.round || 1) <= 1 && !(q.events ?? []).some(e => e.what === "back"),
  ).length
  const firstTryText = ledDelivered.length > 0 ? `${firstTryCount} of ${ledDelivered.length}` : "—"

  const durations = ledDelivered
    .filter(q => typeof q.ended === "number" && q.ended > q.at)
    .map(q => (q.ended! - q.at) / 60_000)
  const usualMinutes = median(durations)
  const usualText = fmtHeroMinutes(usualMinutes)

  const workedSkillsList = [...leader.skills]
    .filter(s => s.tried > 0)
    .sort((a, b) => b.tried - a.tried || b.at - a.at)
  const workedSkills = workedSkillsList.length
  const helpedMemories = leader.memory.filter(m => (m.used ?? 0) > 0).length

  const strengths: string[] = []
  if (leader.field.trim()) strengths.push(leader.field.trim())
  for (const s of workedSkillsList) {
    if (strengths.length >= 4) break
    if (!strengths.includes(s.name)) strengths.push(s.name)
  }

  const tone: Tone = glance.tone

  return {
    leader,
    level,
    have,
    need,
    toNext,
    xpProgress,
    memMax,
    activeQuest,
    needsOwner,
    doingSince,
    stateWord: glance.state,
    doingText,
    delivered: leader.delivered,
    ledDelivered: ledDelivered.length,
    firstTryCount,
    firstTryText,
    usualMinutes,
    usualText,
    workedSkills,
    helpedMemories,
    strengths,
    tone,
  }
}

// ==========================================================================
// HEROES VIEW (Pure component — works in SSR, tests, and live)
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
  onForgetMemory,
  onForgetSkill,
  onArchive,
  onOpenQuest,
}: LeadersViewProps) {
  const clockNow = useClock(overrideNow)

  const team = useMemo(
    () =>
      leaders
        .filter(l => l.project === project.id)
        .sort((a, b) => b.level - a.level || b.xp - a.xp || a.name.localeCompare(b.name)),
    [leaders, project.id],
  )

  const records = useMemo(
    () => team.map(l => buildHeroRecord(l, quests, tasks)),
    [team, quests, tasks],
  )

  const activeRecords = useMemo(() => records.filter(r => !r.leader.archived), [records])
  const archivedRecords = useMemo(() => records.filter(r => !!r.leader.archived), [records])

  const defaultSelected = useMemo(() => {
    if (chosen && records.some(r => r.leader.id === chosen)) return chosen
    return activeRecords[0]?.leader.id ?? archivedRecords[0]?.leader.id ?? ""
  }, [chosen, records, activeRecords, archivedRecords])

  const [selectedId, setSelectedId] = useState<string>(defaultSelected)
  const [archivedOpen, setArchivedOpen] = useState<boolean>(
    () => !!chosen && archivedRecords.some(r => r.leader.id === chosen),
  )
  const [flashedId, setFlashedId] = useState<string | undefined>()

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
    const el = document.querySelector<HTMLElement>(`.gh-roster-card[data-leader="${CSS.escape(chosen)}"], .gh-dossier[data-leader="${CSS.escape(chosen)}"]`)
    if (el) el.scrollIntoView({ block: "center" })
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

  if (guest) {
    return (
      <div className="gh-wrap">
        <Empty
          title="Leaders are for the workspace owner"
          text="Your quests still get led and judged behind the scenes."
          icon={<SigilFrame vacant kind="leader" size={40} />}
        />
      </div>
    )
  }

  if (!team.length) {
    return (
      <div className="gh-wrap">
        <Empty
          title="No Leader yet"
          text="The first quest of this workspace calls one. They stay, learn and grow."
          icon={<SigilFrame vacant kind="leader" size={48} />}
        />
      </div>
    )
  }

  const selected = records.find(r => r.leader.id === selectedId) ?? activeRecords[0] ?? archivedRecords[0]!
  const workingNow = activeRecords.filter(r => !!r.activeQuest)
  const waitingForYou = activeRecords.filter(r => r.needsOwner)
  const totalDelivered = records.reduce((s, r) => s + r.delivered, 0)
  const freeCount = activeRecords.length - workingNow.length

  const hrefOf = (q: Quest) => (questHref ? questHref(q) : `#w/${q.project}/quest/${q.id}`)

  const summaryStats: Stat[] = [
    {
      key: "roster",
      name: "Active",
      value: String(activeRecords.length),
      tip: `${activeRecords.length} active Leaders, ${freeCount} free for the next quest.`,
      tone: activeRecords.length > 0 ? "calm" : "wait",
    },
    {
      key: "now",
      name: "Working",
      value: String(workingNow.length),
      tip: workingNow.length
        ? `${workingNow.map(r => r.leader.name).join(", ")} currently leading open quests.`
        : "No Leader is on an open quest right now.",
      tone: workingNow.length > 0 ? "run" : "calm",
    },
    {
      key: "delivered",
      name: "Delivered",
      value: String(totalDelivered),
      tip: "Total quests delivered by the Leaders of this workspace.",
      tone: totalDelivered > 0 ? "done" : "calm",
    },
    {
      key: "skills",
      name: "Skills",
      value: String(records.reduce((s, r) => s + r.leader.skills.length, 0)),
      tip: "Saved skills checked on future quests across all Leaders.",
      tone: "calm",
    },
  ]

  const dossierRef = useRef<HTMLDivElement>(null)
  const selectHero = (id: string, scrollDossier = false) => {
    if (id !== selectedId) {
      feel("switch")
      setSelectedId(id)
    }
    if (scrollDossier && typeof window !== "undefined" && window.innerWidth < 820) {
      requestAnimationFrame(() => {
        dossierRef.current?.scrollIntoView({ behavior: "smooth", block: "start" })
      })
    }
  }

  const renderRosterItem = (r: HeroRecord, isSelected: boolean) => {
    const l = r.leader
    return (
      <Plate
        as="article"
        tone={r.tone}
        cut="sm"
        pad="sm"
        interactive
        selected={isSelected}
        data-leader={l.id}
        data-archived={l.archived ? "true" : undefined}
        data-flash={flashedId === l.id ? "true" : undefined}
        className="gh-roster-card"
      >
        <div className="gh-roster-row">
          <SigilFrame
            sigil={l.avatar}
            kind="leader"
            tone={r.tone}
            size={44}
            level={r.level}
            active={!!r.activeQuest && !l.archived}
            label={`${l.name}, level ${r.level}`}
          />
          <div className="gh-roster-mid">
            <div className="gh-roster-name-row">
              <span className="gh-roster-name">{l.name}</span>
              <span className="gh-roster-field">{l.field}</span>
            </div>
            <p className="gh-roster-doing" data-tone={r.tone}>
              {r.activeQuest ? (
                <>
                  <span className="gh-live-dot" data-tone={r.tone} aria-hidden="true" />
                  <span>{r.doingText}</span>
                </>
              ) : (
                <span>{r.doingText}</span>
              )}
            </p>
            <div className="gh-roster-sub">
              <span className="gk-num">{r.delivered} live</span>
              {r.ledDelivered > 0 && <span className="gk-num">· {r.firstTryText} 1st try</span>}
              {r.usualMinutes !== null && <span className="gk-num">· {r.usualText}</span>}
            </div>
          </div>
          <div className="gh-roster-right">
            <span className="gh-lv-badge gk-num">Lv {r.level}</span>
            {r.doingSince !== undefined ? (
              <span className="gh-roster-elapsed gk-num">{formatSince(r.doingSince, clockNow)}</span>
            ) : (
              <span className="gh-to-next gk-num">{r.toNext} xp left</span>
            )}
          </div>
        </div>
      </Plate>
    )
  }

  return (
    <div className="gh-wrap">
      {/* Compact top HUD: 1-sentence identity + 4 real numbers */}
      <Plate as="header" tone={waitingForYou.length ? "you" : workingNow.length ? "run" : "calm"} cut="md" className="gh-head">
        <div className="gh-head-top">
          <div className="gh-head-titles">
            <h1 className="gh-title">Heroes</h1>
            <p className="gh-sub">
              Lasting Leaders of {project.name} — pick one for live work, real record, skills, and memory.
            </p>
          </div>
        </div>
        <Stats items={summaryStats} dense label="Hero squad overview" />
      </Plate>

      {/* Gold plate when a Leader's quest waits on the owner */}
      {waitingForYou.length > 0 && (
        <You
          title="Leader waits for you"
          text={
            waitingForYou.length === 1
              ? `${waitingForYou[0]!.leader.name} is waiting on you for quest #${waitingForYou[0]!.activeQuest!.n}: ${waitingForYou[0]!.activeQuest!.title}.`
              : `${waitingForYou.length} Leaders are waiting on your answer before continuing.`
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

      {/* Main 2-column strategy game layout: Roster (left) + Selected Hero Dossier (right) */}
      <div className="gh-layout">
        <section className="gh-roster-col" aria-label="Hero roster">
          <div className="gh-col-head">
            <h2>Roster</h2>
            <span className="gk-num">{activeRecords.length} active</span>
          </div>

          <List
            items={activeRecords}
            keyOf={r => r.leader.id}
            selectedKey={selected.leader.id}
            label="Choose a Hero"
            onSelect={r => selectHero(r.leader.id, true)}
            renderItem={(r, { selected: isSel }) => renderRosterItem(r, isSel)}
            empty={
              <Empty
                title="All Leaders are archived"
                text="Open archived Leaders below to bring one back."
              />
            }
          />

          {archivedRecords.length > 0 && (
            <details
              className="gh-archived-fold"
              open={archivedOpen || undefined}
              onToggle={e => setArchivedOpen((e.currentTarget as HTMLDetailsElement).open)}
            >
              <summary className="gh-archived-sum">
                <span>Archived Leaders</span>
                <span className="gk-tab-count" data-tone="calm">{archivedRecords.length}</span>
              </summary>
              <div className="gh-archived-list">
                {archivedRecords.map(r => (
                  <button
                    key={r.leader.id}
                    type="button"
                    className="gh-archived-btn"
                    aria-pressed={selected.leader.id === r.leader.id}
                    onClick={() => selectHero(r.leader.id, true)}
                  >
                    {renderRosterItem(r, selected.leader.id === r.leader.id)}
                  </button>
                ))}
              </div>
            </details>
          )}
        </section>

        <div ref={dossierRef} className="gh-dossier-anchor">
          <HeroDossier
            record={selected}
            now={clockNow}
            flashed={flashedId === selected.leader.id}
            hrefOf={hrefOf}
            onRename={onRename}
            onChangeField={onChangeField}
            onForgetMemory={onForgetMemory}
            onForgetSkill={onForgetSkill}
            onArchive={onArchive}
          />
        </div>
      </div>
    </div>
  )
})

// ==========================================================================
// HERO DOSSIER (Selected Hero details, real record, skills, memory, archive)
// ==========================================================================

function HeroDossier({
  record: r,
  now,
  flashed,
  hrefOf,
  onRename,
  onChangeField,
  onForgetMemory,
  onForgetSkill,
  onArchive,
}: {
  record: HeroRecord
  now: number
  flashed: boolean
  hrefOf: (q: Quest) => string
  onRename?: (id: string, name: string) => unknown
  onChangeField?: (id: string, field: string) => unknown
  onForgetMemory?: (leaderId: string, memoryId: string) => unknown
  onForgetSkill?: (leaderId: string, skillId: string) => unknown
  onArchive?: (leaderId: string, archived: boolean) => unknown
}) {
  const l = r.leader
  const xpTip = "A delivered quest gives 10 points, a hard one 16, a skill that works 5, and a memory that helps 3."

  return (
    <section
      className="gh-dossier"
      data-leader={l.id}
      data-archived={l.archived ? "true" : undefined}
      data-flash={flashed ? "true" : undefined}
      aria-label={`Selected hero: ${l.name}`}
    >
      {/* Portrait + Inline Editable Name/Field + Level Ring + XP Bar */}
      <Plate as="article" tone={r.tone} cut="lg" className="gh-dossier-card">
        <div className="gh-dossier-top">
          <SigilFrame
            sigil={l.avatar}
            kind="leader"
            tone={r.tone}
            size={68}
            level={r.level}
            active={!!r.activeQuest && !l.archived}
            label={`${l.name} sigil`}
          />
          <div className="gh-dossier-id">
            <div className="gh-field-row">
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
            <div className="gh-dossier-tags">
              {l.archived && <Tag tone="calm">Archived</Tag>}
              {r.activeQuest ? (
                <Tag tone={r.needsOwner ? "you" : "run"} pulse={!r.needsOwner}>
                  {badge(r.activeQuest)}
                </Tag>
              ) : (
                !l.archived && <Tag tone="done" shape="check">Free</Tag>
              )}
              <Tip text={xpTip} title={`Level ${r.level}`}>
                <span className="gh-xp-pill gk-num">
                  {r.toNext} pts to Lv {r.level + 1}
                </span>
              </Tip>
            </div>
          </div>
          <Tip text={xpTip} title={`Level ${r.level} (${r.have}/${r.need} pts)`}>
            <Ring
              value={r.xpProgress}
              tone={r.tone === "calm" ? "run" : r.tone}
              size={60}
              stroke={4.5}
              label={`Level ${r.level} progress`}
              center={
                <div className="gh-ring-lv">
                  <span className="gh-ring-num gk-num"><CountUp value={r.level} /></span>
                  <span className="gh-ring-lbl">LV</span>
                </div>
              }
            />
          </Tip>
        </div>

        {/* XP Progress Meter */}
        <div className="gh-xp-bar-wrap">
          <Meter
            value={r.xpProgress}
            tone={r.tone === "calm" ? "run" : r.tone}
            label={`${r.have} / ${r.need} points · ${r.toNext} to level ${r.level + 1}`}
            showPercent
            size="md"
          />
        </div>

        {/* Live Current Quest Strip */}
        <div className="gh-now-strip" data-tone={r.tone}>
          <div className="gh-now-strip-body">
            <span className="gh-now-strip-k">Now</span>
            {r.activeQuest ? (
              <a className="gh-quest-link" href={hrefOf(r.activeQuest)}>
                {l.archived
                  ? `Finishes quest ${r.activeQuest.n}: ${r.activeQuest.title}`
                  : `Quest ${r.activeQuest.n}: ${r.activeQuest.title}`}
              </a>
            ) : (
              <span className="gh-now-idle">{l.archived ? "Archived. Gets no new quest." : "Free for the next quest."}</span>
            )}
          </div>
          {r.doingSince !== undefined && (
            <span className="gh-now-time gk-num">
              <span className="gk-live-pulse" aria-hidden="true" />
              {formatSince(r.doingSince, now)}
            </span>
          )}
        </div>
      </Plate>

      {/* Real Track Record (No invented numbers!) */}
      <div className="gh-record-grid" aria-label="Real track record">
        <Tip text="Quests delivered to live by this Leader." title="Delivered">
          <Plate cut="sm" pad="sm" tone={r.delivered > 0 ? "done" : "calm"} className="gh-record-cell">
            <span className="gh-record-val gk-num"><CountUp value={r.delivered} /></span>
            <span className="gh-record-lbl">{r.delivered === 1 ? "Quest delivered" : "Quests delivered"}</span>
          </Plate>
        </Tip>
        <Tip text="Delivered quests that passed the Judge on the first round with no send-backs." title="First-try Judge passes">
          <Plate cut="sm" pad="sm" tone={r.ledDelivered > 0 ? "calm" : "wait"} className="gh-record-cell">
            <span className="gh-record-val gk-num">{r.firstTryText}</span>
            <span className="gh-record-lbl">Passed 1st try</span>
          </Plate>
        </Tip>
        <Tip text="Median time from quest start to live across delivered quests led by this Hero." title="Usual time">
          <Plate cut="sm" pad="sm" tone="calm" className="gh-record-cell">
            <span className="gh-record-val gk-num">{r.usualText}</span>
            <span className="gh-record-lbl">Usual time</span>
          </Plate>
        </Tip>
      </div>

      {/* Good at (from real field & proven skills) */}
      <Plate cut="sm" pad="sm" tone="calm" className="gh-good-at">
        <span className="gh-good-at-k">Good at</span>
        <div className="gh-good-at-tags">
          {r.strengths.length > 0 ? (
            r.strengths.map(s => <Tag key={s} tone="calm" shape="none">{s}</Tag>)
          ) : (
            <span className="gh-muted">Track record builds on first delivery.</span>
          )}
        </div>
      </Plate>

      {/* Skills & Memory side by side on wide screens, stacked on phone */}
      <div className="gh-knowledge-grid">
        <Plate as="section" cut="md" tone="calm" className="gh-know-card" aria-label={`Skills of ${l.name}`}>
          <header className="gh-know-head">
            <div>
              <h3>Skills</h3>
              <p className="gh-know-sub">Applied on future quests</p>
            </div>
            <span className="gk-tab-count" data-tone={l.skills.length ? "run" : "calm"}>{l.skills.length}</span>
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
                  <Button
                    kind="danger"
                    size="sm"
                    asksFirst
                    confirmLabel="Forget it?"
                    aria-label={`Forget skill ${s.name}`}
                    onClick={() => (onForgetSkill ? onForgetSkill(l.id, s.id) : order("leader.forget", { id: l.id, skill: s.id }))}
                  >
                    Forget
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Plate>

        <Plate as="section" cut="md" tone="calm" className="gh-know-card" aria-label={`Memory of ${l.name}`}>
          <header className="gh-know-head">
            <div>
              <h3>Memory</h3>
              <p className="gh-know-sub">Room grows with level</p>
            </div>
            <Tip text={`${l.memory.length} of ${r.memMax} memory notes used at level ${r.level}.`}>
              <span className="gk-tab-count gk-num" data-tone="calm">
                {l.memory.length}/{r.memMax}
              </span>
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
                  <Button
                    kind="danger"
                    size="sm"
                    asksFirst
                    confirmLabel="Forget it?"
                    aria-label="Forget memory note"
                    onClick={() => (onForgetMemory ? onForgetMemory(l.id, m.id) : order("leader.forget", { id: l.id, memory: m.id }))}
                  >
                    Forget
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </Plate>
      </div>

      {/* Archive / Bring back */}
      <Plate cut="sm" pad="sm" tone="calm" className="gh-archive-bar">
        <p className="gh-archive-note">
          {l.archived ? "Gets no new quest." : "Gets no new quest, and finishes the one it has."}
        </p>
        {l.archived ? (
          <Button
            kind="quiet"
            feelKind="open"
            onClick={() => (onArchive ? onArchive(l.id, false) : order("leader", { id: l.id, archived: false }))}
          >
            Bring back
          </Button>
        ) : (
          <Button
            kind="danger"
            asksFirst
            confirmLabel="Archive this Leader?"
            onClick={() => (onArchive ? onArchive(l.id, true) : order("leader", { id: l.id, archived: true }))}
          >
            Archive
          </Button>
        )}
      </Plate>
    </section>
  )
}

// ==========================================================================
// TAVERN FEED (Pure component — short Leader talk with what it was about)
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

  // Window last 100 entries (or include chosen entry with surrounding context, matching old board.tsx).
  const windowed = useMemo(() => {
    const start = Math.max(0, allSaid.length - 100)
    if (!chosen) return allSaid.slice(start)
    const idx = allSaid.findIndex(t => t.id === chosen)
    return idx >= 0 && idx < start ? allSaid.slice(Math.max(0, idx - 10)) : allSaid.slice(start)
  }, [allSaid, chosen])

  // Distinct quest topics discussed in the window (newest first, up to 5) so owner can scan or filter by topic.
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
      <Plate as="header" tone="calm" cut="md" className="gh-head">
        <div className="gh-head-top">
          <div className="gh-head-titles">
            <h1 className="gh-title">Tavern</h1>
            <p className="gh-sub">Short notes between Leaders about shared work. Write here to steer the whole squad.</p>
          </div>
          {!topics.length && allSaid.length > 0 && (
            <Tag tone="calm" size="md" shape="none">
              <span className="gk-num">{allSaid.length} {allSaid.length === 1 ? "note" : "notes"}</span>
            </Tag>
          )}
        </div>

        {topics.length > 0 && (
          <Tabs
            label="Filter tavern by quest"
            value={effectiveTopic}
            onChange={setTopicFilter}
            items={[
              { id: "all", label: "All talk", count: windowed.length },
              ...topics.map(t => ({ id: t.id, label: t.label, count: t.count })),
            ]}
          />
        )}
      </Plate>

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
            const noteTone: Tone = t.kind === "you" ? "you" : t.kind === "leader" ? "calm" : "wait"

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

                <Plate cut="sm" pad="sm" tone={noteTone} className="gh-said-plate">
                  <div className="gh-said">
                    {t.kind === "leader" ? (
                      <SigilFrame
                        sigil={leader?.avatar}
                        vacant={!leader}
                        kind="leader"
                        size={34}
                        level={leader ? levelOf(leader.xp).level : undefined}
                      />
                    ) : t.kind === "you" ? (
                      <SigilFrame kind="person" tone="you" size={34} sigil={me ? (me.id.charCodeAt(0) % 46) + 1 : 1} />
                    ) : (
                      <span className="gh-ichor-mark" aria-hidden="true">
                        <img src={mark} alt="" width={28} height={28} />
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
                          <Tag tone={q.state === "delivered" ? "done" : needsYou(q) ? "you" : "calm"} shape="none">
                            {badge(q)}
                          </Tag>
                        </div>
                      )}

                      <div className="gh-said-text">
                        <Markdown text={t.text} />
                      </div>
                    </div>
                  </div>
                </Plate>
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

/** Combined full-page Heroes + Tavern hub with keyboard tab switching (1 = Roster, 2 = Tavern). */
export function HeroesHub({
  project,
  initialTab = "leaders",
  chosen,
  onBack,
  leaders,
  quests,
  tasks,
  tavern,
  me,
  guest,
  now,
}: {
  project: Project
  initialTab?: "leaders" | "tavern"
  chosen?: string
  onBack?: () => void
  leaders: readonly Leader[]
  quests: readonly Quest[]
  tasks: readonly Task[]
  tavern: readonly Tavern[]
  me?: User
  guest?: boolean
  now?: number
}) {
  const [tab, setTab] = useState<"leaders" | "tavern">(initialTab)
  const projLeaders = useMemo(() => leaders.filter(l => l.project === project.id && !l.archived), [leaders, project.id])
  const projTavern = useMemo(() => tavern.filter(t => t.project === project.id), [tavern, project.id])

  return (
    <div className="gh-page">
      <div className="gh-page-nav">
        {onBack && (
          <Button kind="quiet" size="sm" icon={<Glyph name="back" size={14} />} onClick={onBack}>
            Back
          </Button>
        )}
        <Tabs
          label="Heroes and Tavern"
          value={tab}
          onChange={id => setTab(id as "leaders" | "tavern")}
          items={[
            { id: "leaders", label: "Heroes", count: projLeaders.length },
            { id: "tavern", label: "Tavern", count: projTavern.length },
          ]}
        />
      </div>
      {tab === "leaders" ? (
        <LeadersView
          project={project}
          leaders={leaders}
          quests={quests}
          tasks={tasks}
          chosen={chosen}
          guest={guest}
          now={now}
        />
      ) : (
        <TavernFeed
          project={project}
          entries={tavern}
          leaders={leaders}
          quests={quests}
          me={me}
          chosen={chosen}
          guest={guest}
        />
      )}
    </div>
  )
}
