/**
 * Game-HUD Quest Page (src/web/game/quest.tsx) — Round 2 polish:
 * - Unified header (Back, quest sigil, workspace · #N, state once, single ETA number once, title, gets, why, thin progress vein).
 * - Zero repetition: each fact stated once.
 * - Quiet frameless human-readable developer telemetry line ("Round 4 · 18 of 19 parts · 1 agent on north · spark, medium · built 4 h 58").
 * - Gold strictly for the owner ("You"); repairs are arterial red with silver stitch mark.
 * - Quiet controls row (Add something · Pause · Stop) at the end of the first screen.
 * - 1440px 3-column strategy HUD with zero empty columns; crisp 390x844 phone first sight.
 * - Dedicated Victory layout when live: lit arterial red (never green; green ONLY on passed proofs),
 *   quest sigil lit up, one sentence of what is new, large "Try it", inline proof, small beaten Judge, everything else folded.
 * - Real art from src/web/game/sigil/ (questSigil, beingSvg, judge, judgeSign). Four tabs (Quest, Agents, Changes, Proof) and in-Ichor links only.
 */
import { clockSay, overAt } from "../../clock.ts"
import fightCss from "./fight.css" with { type: "text" }
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { sortsThroughGod } from "../../additions.ts"
import { sends } from "../device.ts"
import { LimitModels, QuestModels } from "../model-places.tsx"
import { can } from "../../rights.ts"
import { hide } from "../../secret.ts"
import { badge, eta, eventReason, lookOnly, partialNote, say, steps, taskSay, usual, type QuestEta, type QuestStep, type Status, type Usual } from "../../status.ts"
import { snippet } from "../../reply.ts"
import type { AgentRun, Happened, Leader, LeftOver as LeftOverItem, Media, Message, Project, Quest, Role, Run, Server, Task, Tavern, User } from "../../types.ts"
import { AgentList } from "../agent.tsx"
import type { ChangesInitial, ChangesLoader } from "../changes.tsx"
import {
  CiteGoneBanner,
  findPassageRanges,
  highlightPassageInElement,
  questCiteAttr,
  readCiteSource,
  registerCiteHandler,
  type CiteOpenRequest,
  type CiteTarget,
} from "../cite.tsx"
import { ChangeCount, LazyChangesView } from "../diff-lazy.tsx"
import { Dictation, notifySent, useQuestVoice } from "../dictation.tsx"
import { useKeptText } from "../kept-text.ts"
import { PlanProofs, ProofList } from "../proof.tsx"
import { questAdditions, type QuestAddition } from "../quest.tsx"
import { attachMarked } from "../composer.tsx"
import { Attachment } from "./chat.tsx"
import { feel } from "../effects/feel.ts"
import { agentsLabel, counts } from "../counts.ts"
import { foldKey, readBody, ScoutNote, type ReportFolds } from "../report-body.tsx"
import { ReportView } from "../report.tsx"
import { order, useAllTasks, useLeader, useLive, useProjectArchived, useRole, useTasks } from "../live.ts"
import { Markdown } from "../markdown.tsx"
import { EtaLine } from "../now.tsx"
import {
  agentHref,
  agentsHref,
  changesHref,
  hasLocalFileRef,
  makePlacer,
  parsePlace,
  proofHref,
  questHref,
  type PlaceFn,
  type PlaceScope,
} from "../places.ts"
import { hasLeftOver, isBehind, shortModel, taskModel } from "../promises.tsx"
import { questScope } from "../quest.tsx"
import type { TaskChangeCount } from "../tasks.tsx"
import { TaskRule } from "../teach/why.tsx"
import { questPath } from "../ui.tsx"
import { useJumpSeq } from "./search.tsx"
import { busy, clock, day, folderHref, go, isShortCheck, mark, over, span, WorkspaceLogo } from "../ui.tsx"
import { formatModel, RoleIcon } from "../way.tsx"
import {
  extractJudgeRounds,
  JudgeFight,
  ProofEntry,
  otherShots,
  ProofShots,
  QuestSigilArt,
  shouldShowJudgeFight,
  StitchMark,
  svgDataUrl,
  VictoryHero,
  type FightCiteOpen,
  type TryTarget,
} from "./fight.tsx"
import { questGlance } from "./glance.ts"
import { GoLiveCard } from "./golive.tsx"
import { NotesList, questNotes } from "./notes.tsx"
import { TakeBack } from "./takeback.tsx"
import {
  Button,
  Done,
  Empty,
  formatMs,
  formatSince,
  Glyph,
  KeysHelp,
  Plate,
  pushToast,
  Tag,
  Tip,
  TipAnnouncer,
  ToastStack,
  useClock,
  useKeys,
  useSlowClock,
  useThemeMode,
  You,
} from "./kit.tsx"
import { beingSvg, getBeingSpec, loadBeings, type BeingState } from "./sigil/being.ts"
import type { SigilTone } from "./sigil/icons.ts"
import { judge } from "./sigil/world.ts"
import type { Doing, Eta, Line, Move, QuestGlance, Tone } from "./types.ts"

/** Present "Angel" in all visible UI text even if older stored/status strings still say "Judge". */
function angelWords(s: string): string {
  return s
    .replace(/\bThe Judge\b/g, "The Angel")
    .replace(/\bthe Judge\b/g, "the Angel")
    .replace(/\bA Judge\b/g, "An Angel")
    .replace(/\ba Judge\b/g, "an Angel")
    .replace(/\bJudge\b/g, "Angel")
    .replace(/\bJudging\b/g, "With the Angel")
    .replace(/\bjudged\b/g, "tried")
}

const ONE_MIN = 60_000

/** Normalize prose for exact/near-exact deduplication (title vs gets, why vs you). */
function normProse(s?: string): string {
  return (s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, " ").trim()
}

/** Human-friendly duration without letter soup ("4 h 58", "30 min", "12 s"). */
function humanDuration(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s} s`
  const m = Math.round(s / 60)
  if (m < 60) return `${m} min`
  const h = Math.floor(m / 60)
  const rem = m % 60
  return rem > 0 ? `${h} h ${rem} m` : `${h} h`
}

/** Human-friendly model phrase ("spark, medium"). */
function humanModel(raw?: string): string | undefined {
  if (!raw) return undefined
  const s = shortModel(raw)
  return s || undefined
}

// ==========================================================================
// 1. SCULPTURAL BEING AVATAR & QUIET DEVELOPER LINE
// ==========================================================================

const BeingAvatar = memo(function BeingAvatar({
  who,
  sigil,
  kind,
  level = 1,
  size = 34,
}: {
  who: string
  sigil?: number
  kind: Doing["kind"]
  level?: number
  size?: number
}) {
  const theme = useThemeMode()
  const sigilTone: SigilTone = theme === "light" ? "light" : "dark"
  const seed: string | number = sigil ?? who
  const [packReady, setPackReady] = useState(() => kind === "judge" || !!getBeingSpec(seed))

  useEffect(() => {
    if (kind === "judge") return
    if (getBeingSpec(seed)) {
      setPackReady(true)
      return
    }
    let alive = true
    void loadBeings([seed]).then(() => {
      if (alive) setPackReady(true)
    })
    return () => { alive = false }
  }, [kind, seed])

  const svg = useMemo(() => {
    if (kind === "judge") {
      return judge("fighting", { size, tone: sigilTone })
    }
    const state: BeingState = kind === "checker" ? "fighting" : "working"
    return beingSvg(seed, level, state, { size, theme: theme === "light" ? "light" : "dark" })
  }, [seed, kind, level, size, theme, sigilTone, packReady])

  return (
    <span
      className="gq-being"
      style={{ width: size, height: size }}
      aria-hidden="true"
    >
      <img src={svgDataUrl(svg)} width={size} height={size} alt="" draggable={false} />
    </span>
  )
})

const GENERIC_ROLES = new Set([
  "builder",
  "tester",
  "scout",
  "repair",
  "helper",
  "checker",
  "leader",
  "angel",
  "judge",
  "ichor",
])

/** Custom Now section: uses sculptural beings/Angel face, never doubles "Angel Angel" or "Tester Builder". */
const QuestNow = memo(function QuestNow({
  items,
  hero,
  now,
  onSelect,
}: {
  items: readonly Doing[]
  hero?: Leader
  now: number
  onSelect?: (d: Doing) => void
}) {
  if (!items.length) return null

  return (
    <section className="gq-now" aria-label="Now">
      <div className="gq-sec-mini">
        <span>Now</span>
        {items.length > 1 && <span className="gk-num">{agentsLabel(items.length)}</span>}
      </div>
      <div className="gq-now-list">
        {items.map(d => {
          const displayWho = d.kind === "judge" ? "Angel" : angelWords(d.who)
          const displayDoes = angelWords(d.does)
          const lowWho = displayWho.trim().toLowerCase()
          const sameRole =
            lowWho === d.kind.trim().toLowerCase() ||
            GENERIC_ROLES.has(lowWho) ||
            d.kind === "judge"
          const roleBadge = sameRole ? undefined : d.kind
          const lv = hero && d.who === hero.name ? hero.level : 1
          const tip = [d.model && `Model: ${d.model}`, d.server && `Server: ${d.server}`].filter(Boolean).join(" · ")
          const body = (
            <>
              <BeingAvatar who={d.who} sigil={d.sigil} kind={d.kind} level={lv} size={34} />
              <div className="gq-now-body">
                <div className="gq-now-who">
                  <span className="gq-now-name">{displayWho}</span>
                  {roleBadge && <span className="gq-now-kind">{roleBadge}</span>}
                </div>
                <div className="gq-now-does">{displayDoes}</div>
              </div>
              <span className="gq-now-time gk-num">
                <span className="gk-live-pulse" aria-hidden="true" />
                <span>{formatSince(d.since, now)}</span>
              </span>
            </>
          )
          const row = onSelect ? (
            <button
              key={d.key}
              type="button"
              className="gq-now-row"
              onClick={e => {
                feel("open", { el: e.currentTarget })
                onSelect(d)
              }}
            >
              {body}
            </button>
          ) : (
            <div key={d.key} className="gq-now-row">{body}</div>
          )
          return tip ? <Tip key={d.key} text={tip} title={displayWho}>{row}</Tip> : row
        })}
      </div>
    </section>
  )
})

/** Custom Left section: repairs are RED WITH A STITCH (never gold!), no duplicate ETA, deduplicated against Now. */
const QuestLeft = memo(function QuestLeft({
  items,
  nowItems,
  onItem,
  nothingToDo,
}: {
  nothingToDo?: boolean
  items: readonly Line[]
  nowItems: readonly Doing[]
  onItem?: (line: Line) => void
}) {
  // Drop lines that merely repeat what Now is already showing right above
  const nowTexts = nowItems.map(d => d.does.toLowerCase())
  const nowTaskNums = new Set<number>()
  for (const d of nowItems) {
    const m = /^(?:task|check)-(\d+)$/.exec(d.key)
    if (m) nowTaskNums.add(Number(m[1]))
  }
  const nowIsJoining = nowTexts.some(t => /\bjoin(?:s|ing)?\b/.test(t) && /\blive\b/.test(t))

  const filtered = items
    .filter(l => {
      if (nowItems.length > 0 && l.state === "now") return false
      const lt = l.text.toLowerCase()
      if (nowTexts.some(nt => nt === lt || (lt.length > 14 && nt.includes(lt)))) return false
      if (nowIsJoining && /\bjoin(?:s|ing)?\b/.test(lt) && /\blive\b/.test(lt)) return false
      const openM = /^(?:open|join)-(\d+)$/.exec(l.key)
      if (openM && nowTaskNums.has(Number(openM[1]))) return false
      return true
    })
    .slice(0, 5)

  if (!filtered.length) return null

  return (
    <section className="gq-left" aria-label="Left">
      <div className="gq-sec-mini">
        <span>Left</span>
        {nothingToDo && <span className="gq-sec-sub">Nothing for you to do</span>}
      </div>
      <div className="gq-lines">
        {filtered.map(l => {
          const content = (
            <>
              <span className="gq-line-mark" aria-hidden="true">
                {l.state === "repair" ? (
                  <StitchMark size={14} />
                ) : l.state === "now" ? (
                  <Glyph name="now" size={14} />
                ) : l.state === "done" ? (
                  <Glyph name="check" size={14} />
                ) : (
                  <Glyph name="next" size={14} />
                )}
              </span>
              <span className="gq-line-text">{angelWords(l.text)}</span>
              {l.ms !== undefined && <span className="gq-line-ms gk-num">{formatMs(l.ms)}</span>}
            </>
          )
          const el = onItem ? (
            <button
              key={l.key}
              type="button"
              className="gq-line"
              data-state={l.state}
              onClick={e => {
                feel("tick", { el: e.currentTarget })
                onItem(l)
              }}
            >
              {content}
            </button>
          ) : (
            <div key={l.key} className="gq-line" data-state={l.state}>{content}</div>
          )
          return l.proof ? <Tip key={l.key} text={l.proof} title="Proof">{el}</Tip> : el
        })}
      </div>
    </section>
  )
})

type DevChip = { key: string; label: string; tip: string }

/** Builds one quiet, human-readable developer line without boxed shouty cards or "P5m B4h58m" letter soup. */
function buildDevChips(
  q: Quest,
  tasks: Task[],
  stepList: QuestStep[],
  glance: QuestGlance,
  project?: Project,
  now?: number,
): DevChip[] {
  const chips: DevChip[] = []

  // Round
  if (q.round > 1 || q.state === "judging" || q.state === "delivered") {
    const stat = glance.stats.find(s => s.key === "round")
    chips.push({
      key: "round",
      label: `Round ${Math.max(1, q.round)}`,
      tip: angelWords(stat?.tip ?? `Angel round ${Math.max(1, q.round)}.`),
    })
  }

  // Parts
  if (tasks.length > 0) {
    const doneCount = q.state === "delivered" ? tasks.length : tasks.filter(t => t.state === "done").length
    const stat = glance.stats.find(s => s.key === "parts")
    chips.push({
      key: "parts",
      label: `${doneCount} of ${tasks.length} ${tasks.length === 1 ? "part" : "parts"}`,
      tip: stat?.tip ?? `${doneCount} of ${tasks.length} parts finished. Tap to open the parts map.`,
    })
  }

  // Agents + Server combined naturally ("1 agent on north" or "2 agents on north, south") from src/web/counts.ts
  const liveAgents = counts({
    projects: project ? [project] : [],
    quests: [q],
    tasks,
    guest: false,
    now,
  }).all.agents.filter(a => a.questId === q.id)
  const activeServers = [...new Set(liveAgents.map(d => d.server).filter(Boolean) as string[])]
  const anyServers = activeServers.length
    ? activeServers
    : [...new Set([q.judge?.server, q.leader?.server, ...tasks.map(t => t.run?.server)].filter(Boolean) as string[])]

  if (liveAgents.length > 0) {
    const srv = activeServers.length ? ` on ${activeServers.slice(0, 2).join(", ")}` : ""
    chips.push({
      key: "agents",
      label: `${agentsLabel(liveAgents.length)}${srv}`,
      tip: liveAgents.map(d => `${d.who}${d.model ? ` (${d.model})` : ""}${d.server ? ` on ${d.server}` : ""}`).join(" · "),
    })
  } else if (anyServers.length > 0) {
    chips.push({
      key: "servers",
      label: `on ${anyServers.slice(0, 2).join(", ")}`,
      tip: `Servers used: ${anyServers.join(", ")}.`,
    })
  }

  // Its hour
  chips.push({ key: "clock", label: clockSay(q), tip: "From the wish to live, at most 60 minutes. Time that waits for you does not count." })

  // Model ("spark, medium")
  const activeModel =
    liveAgents.find(d => d.model)?.model
    ?? humanModel(q.judge?.model)
    ?? humanModel(tasks.find(t => t.state === "running")?.run?.model)
    ?? humanModel(tasks[0] ? taskModel(tasks[0]) : undefined)
    ?? humanModel(q.leader?.model)
  if (activeModel) {
    const modelStat = glance.stats.find(s => s.key === "model")
    chips.push({
      key: "model",
      label: activeModel.replace(/\s*\(([^)]+)\)/, ", $1"),
      tip: modelStat?.tip ?? `Model: ${activeModel}.`,
    })
  }

  // Checks (if any ran)
  const checksStat = glance.stats.find(s => s.key === "checks")
  const checkedN = tasks.filter(t => t.checked || t.check?.ended).length
  if (checkedN > 0) {
    chips.push({
      key: "checks",
      label: `${checkedN} ${checkedN === 1 ? "check" : "checks"} passed`,
      tip: checksStat?.tip ?? `${checkedN} helper checks passed.`,
    })
  }

  // Commit (when present)
  if (q.commit) {
    chips.push({
      key: "commit",
      label: `commit ${q.commit.slice(0, 7)}`,
      tip: `Commit ${q.commit}`,
    })
  }

  // Human duration of active/main step ("built 4 h 58", "planned 5 min", "judged 10 min") — NO "P5m B4h58m"!
  const buildStep = stepList.find(s => s.step === "build" && s.ms !== undefined && s.ms > 0)
  const judgeStep = stepList.find(s => s.step === "judge" && s.ms !== undefined && s.ms > 0)
  const planStep = stepList.find(s => s.step === "plan" && s.ms !== undefined && s.ms > 0)
  const stepLines = stepList
    .filter(s => s.ms !== undefined && (s.state === "done" || s.state === "now" || s.state === "stuck"))
    .map(s => `${s.label}: ${humanDuration(s.ms!)}`)

  if (buildStep) {
    chips.push({
      key: "steps",
      label: `built ${humanDuration(buildStep.ms!)}`,
      tip: stepLines.join(" · "),
    })
  } else if (judgeStep) {
    chips.push({
      key: "steps",
      label: `tried ${humanDuration(judgeStep.ms!)}`,
      tip: angelWords(stepLines.join(" · ")),
    })
  } else if (planStep) {
    chips.push({
      key: "steps",
      label: `planned ${humanDuration(planStep.ms!)}`,
      tip: angelWords(stepLines.join(" · ")),
    })
  }

  return chips
}

const QuietDevLine = memo(function QuietDevLine({
  chips,
  onOpen,
}: {
  chips: readonly DevChip[]
  onOpen: () => void
}) {
  if (!chips.length) return null
  return (
    <button
      type="button"
      className="gq-dev-strip"
      aria-label={`Developer details: ${chips.map(c => c.label).join(", ")}`}
      onClick={e => {
        feel("open", { el: e.currentTarget })
        onOpen()
      }}
    >
      {chips.map((c, idx) => (
        <span key={c.key} className="gq-dev-chip" title={c.tip}>
          {c.label}
          {idx < chips.length - 1 && <span className="gq-dev-dot" aria-hidden="true"> ·</span>}
        </span>
      ))}
    </button>
  )
})

// ==========================================================================
// 2. HELPERS: Hardness, FoldText, FoldWords, Cleanup LeftOver (no T3 links), Timeline
// ==========================================================================

const HARD_WORDS = ["", "Trivial", "Light", "Steady", "Hard", "Heavy"]

function Hardness({ value }: { value: number }) {
  const n = Math.min(5, Math.max(1, Math.round(value)))
  return (
    <span className="gq-hard" aria-label={`Hardness ${n} of 5: ${HARD_WORDS[n]}`}>
      <span className="gq-hard-pips" aria-hidden="true">
        {[1, 2, 3, 4, 5].map(i => <i key={i} data-on={i <= n || undefined} />)}
      </span>
      <span>{HARD_WORDS[n]} ({n}/5)</span>
    </span>
  )
}

function FoldText({ text, limit, quote, forceOpen, cite, place }: { text: string; limit: number; quote?: boolean; forceOpen?: boolean; cite?: { "data-cite"?: string }; place?: PlaceFn }) {
  const [open, setOpen] = useState(!!forceOpen)
  useEffect(() => {
    if (forceOpen) setOpen(true)
  }, [forceOpen])
  const lines = text.split("\n")
  const long = text.length > limit || lines.length > 6
  const clipped = (() => {
    if (!long || open) return text
    const slice = lines.length > 6 ? lines.slice(0, 5).join("\n") : text.slice(0, limit)
    const cut = slice.length > limit ? slice.slice(0, limit) : slice
    const sp = cut.lastIndexOf(" ")
    const clean = sp > limit * 0.6 ? cut.slice(0, sp) : cut
    return `${clean.trimEnd()}…`
  })()
  return (
    <div className="gq-fold-text">
      <div className="gq-fold-content" {...cite}>
        {quote ? <blockquote className="gq-quote">{clipped}</blockquote> : <Markdown text={clipped} place={place} />}
      </div>
      {long && (
        <Button kind="quiet" size="sm" aria-expanded={open} onClick={() => setOpen(v => !v)}>
          {open ? "Show less" : "Show all"}
        </Button>
      )}
    </div>
  )
}

function FoldWords({ words, forceOpen, cite }: { words: string[]; forceOpen?: boolean; cite?: { "data-cite"?: string } }) {
  const [all, setAll] = useState(!!forceOpen)
  useEffect(() => {
    if (forceOpen) setAll(true)
  }, [forceOpen])
  const many = words.length > 2
  const shown = all || !many ? words : words.slice(0, 2)
  return (
    <div className="gq-words">
      {shown.map((w, i) => <FoldText key={i} text={w} limit={240} quote forceOpen={forceOpen} cite={cite} />)}
      {many && (
        <Button kind="quiet" size="sm" aria-expanded={all} onClick={() => setAll(v => !v)}>
          {all ? "Show fewer" : `Show all (${words.length})`}
        </Button>
      )}
    </div>
  )
}

function RunElapsed({ run, now }: { run: Run; now?: number }) {
  const live = useClock(run.ended !== undefined ? run.ended : now)
  return <span className="gk-num">{humanDuration(Math.max(0, (run.ended ?? live) - run.started))}</span>
}

/** Cleanup left-overs rendered cleanly with in-Ichor links only. */
function CleanLeftOver({
  q,
  guest,
  citeDisabled,
  scope,
  knownThreads,
}: {
  q: Quest
  guest?: boolean
  citeDisabled?: boolean
  scope?: PlaceScope
  knownThreads?: ReadonlySet<string>
}) {
  if (guest || !hasLeftOver(q)) return null
  const items: LeftOverItem[] = q.cleanup!.left
  const qBase = `Quest ${q.n}: ${snippet(q.title, 60)}`
  return (
    <div className="gq-dev-block" data-target="leftover">
      <h3>Left over</h3>
      <p
        className="gq-dim"
        {...questCiteAttr(q, { part: "leftover", where: `${qBase}, leftover work`, disabled: citeDisabled })}
      >
        {items.map((item, i) => {
          const text = item.kind === "server"
            ? `server ${item.server} did not answer`
            : item.kind === "worktree"
              ? `worktree on ${item.server} (${item.why})`
              : `agent run on ${item.server} (${item.why})`
          const canOpen = item.kind === "thread" && !!scope && !!item.thread && (!knownThreads || knownThreads.has(item.thread))
          return (
            <span key={i}>
              {i > 0 ? "; " : ""}
              {text}
              {canOpen && item.kind === "thread" ? (
                <> <a className="agent-open" href={agentHref(scope!, q.id, item.thread)}>Open</a></>
              ) : null}
            </span>
          )
        })}.
      </p>
    </div>
  )
}

type TimelineItem = {
  key: string
  at: number
  order: number
  kind: Happened["what"]
  text: string
  plainWhy?: string
  why?: string
  whyPlain?: boolean
  server?: string
}

export function buildTimeline(
  q: Quest,
  tasks: Task[],
  leaders: Leader[],
  users: User[],
  hero?: Leader,
): { items: TimelineItem[]; legacy: boolean; partial: boolean; undatedFound: string[] } {
  const taskByN = new Map(tasks.map(t => [t.n, t]))
  const taskLabel = (n?: number) => {
    if (n === undefined) return "A part"
    const t = taskByN.get(n)
    return t ? `Part #${n}, ${t.title}` : `Part #${n}`
  }
  const whoName = (who?: string) => {
    if (!who) return undefined
    return leaders.find(l => l.id === who)?.name ?? users.find(u => u.id === who)?.name ?? who
  }

  if (q.events?.length) {
    let first = q.events[0]!
    for (let i = 1; i < q.events.length; i++) if (q.events[i]!.at < first.at) first = q.events[i]!
    const partial = first.what !== "posted"

    const items: TimelineItem[] = []
    for (let i = 0; i < q.events.length; i++) {
      const e = q.events[i]!
      if (e.what === "step") continue
      const name = whoName(e.who)
      let text = ""
      let plainWhy: string | undefined
      let why = e.why?.trim() || undefined
      let whyPlain = false
      switch (e.what) {
        case "posted": text = "Quest posted"; break
        case "taken": text = name ? `${name} took the quest` : "A Leader took the quest"; break
        case "leader": text = name ? `${name} started planning` : "Leader started planning"; break
        case "planned": text = "Plan ready"; break
        case "go": text = "You gave the Go"; break
        case "added": text = q.better?.some(b => Math.abs(b.at - e.at) < 5_000) ? `Improved${name ? ` by ${name}` : ""}` : name ? `${name} added a note` : "You added a note"; whyPlain = true; break
        case "begun": text = `${taskLabel(e.n)} began`; break
        case "check": text = e.n !== undefined ? `Helper checked part #${e.n}` : "Helper check began"; break
        case "done": text = `${taskLabel(e.n)} is done`; break
        case "again":
          text = e.who === "judge" ? "Trial by the Angel runs again"
            : e.who === "leader" ? "Leader tries again"
            : e.who === "check" ? (e.n !== undefined ? `Check of part #${e.n} tries again` : "Helper check tries again")
            : `${taskLabel(e.n)} tries again`
          plainWhy = eventReason(e, tasks)
          break
        case "lost":
          text = e.who === "leader" ? "Leader run ended without a result"
            : e.who === "judge" ? "Angel run ended without a result"
            : e.who === "check" ? (e.n !== undefined ? `Check of part #${e.n} ended without a result` : "Helper check ended without a result")
            : e.who === "task" ? `${taskLabel(e.n)} ended without a result`
            : "A run ended without a result"
          plainWhy = eventReason(e, tasks)
          break
        case "judge": text = e.n ? `Trial by the Angel began, round ${e.n}` : "Trial by the Angel began"; break
        case "back":
          text = e.n ? `The Angel sent it back, round ${e.n}` : "The Angel sent it back"
          plainWhy = eventReason(e, tasks)
          break
        case "passed": text = e.n ? `The Angel passed it, round ${e.n}` : "The Angel passed it"; break
        case "pushing": text = "Adding to the project"; break
        case "delivered": text = "Delivered"; break
        case "stuck":
          text = "Stuck"
          plainWhy = eventReason(e, tasks)
          break
        case "paused": text = "Paused"; break
        case "resumed": text = "Resumed"; break
        case "stopped": text = q.joined !== undefined ? `Joined with quest ${q.joined}` : why === "Taken back." ? "Taken back" : "Stopped"; break
        case "waits":
          text = e.cause === "room" ? "Waiting for a server"
            : e.cause === "quest" ? "Waiting for another quest"
            : e.cause === "owner" ? "Waiting for you"
            : e.cause === "limit" ? "Waiting for a model limit"
            : e.cause === "git" ? "Waiting for the project storage"
            : "Waiting"
          plainWhy = eventReason(e, tasks)
          break
        case "on": text = "Wait is over"; break
        case "large":
          text = "Not small after all: a Leader takes over"
          if (!why && q.large?.why) why = q.large.why.trim() || undefined
          break
        default: text = "Quest updated"; break
      }
      items.push({ key: `ev-${i}-${e.at}`, at: e.at, order: i, kind: e.what, text, plainWhy, why, whyPlain, server: e.server })
    }
    return { items, legacy: false, partial, undatedFound: [] }
  }

  const items: TimelineItem[] = []
  let seq = 0
  const push = (at: number | undefined, rank: number, kind: Happened["what"], text: string, extra?: { plainWhy?: string; why?: string; server?: string }) => {
    if (!at) return
    items.push({ key: `leg-${seq++}-${at}`, at, order: rank, kind, text, ...extra })
  }

  push(q.at, 1, "posted", "Quest posted")
  if (q.large?.at) push(q.large.at, 1.5, "large", "Not small after all: a Leader takes over", { why: q.large.why?.trim() || undefined })
  if (q.leader?.started) push(q.leader.started, 2, "taken", hero ? `${hero.name} started planning` : "Leader started", { server: q.leader.server })
  if (q.leader?.ended) push(q.leader.ended, 3, "planned", hero ? `${hero.name} finished planning` : "Leader finished", { server: q.leader.server })
  for (const t of tasks) {
    if (t.run?.started) push(t.run.started, 4, "begun", `${taskLabel(t.n)} began`, { server: t.run.server })
    if (t.run?.ended) {
      if (t.state === "done") push(t.run.ended, 5, "done", `${taskLabel(t.n)} is done`, { server: t.run.server })
      else if (t.state === "stuck") {
        const plainWhy = t.why ? eventReason({ at: t.run.ended, what: "stuck", why: t.why }, tasks) : undefined
        push(t.run.ended, 5, "stuck", `${taskLabel(t.n)} got stuck`, { plainWhy, why: t.why, server: t.run.server })
      } else {
        const plainWhy = t.why ? eventReason({ at: t.run.ended, what: "again", n: t.n, why: t.why }, tasks) : undefined
        push(t.run.ended, 5, "again", `${taskLabel(t.n)} ended`, { plainWhy, why: t.why, server: t.run.server })
      }
    }
  }
  if (q.judge?.started) push(q.judge.started, 6, "judge", q.round > 0 ? `Trial by the Angel began, round ${q.round}` : "Trial by the Angel began", { server: q.judge.server })
  if (q.judge?.ended) {
    const passed = !!q.evidence?.length || q.state === "push?" || q.state === "pushing" || q.state === "going" || q.state === "delivered"
    push(q.judge.ended, 7, passed ? "passed" : "judge",
      passed
        ? (q.round > 0 ? `The Angel passed it, round ${q.round}` : "The Angel passed it")
        : (q.round > 0 ? `Angel round ${q.round} ended` : "Angel ended"),
      { server: q.judge.server })
  }
  if (q.ended) {
    const endKind: Happened["what"] = q.state === "delivered" ? "delivered" : q.state === "stopped" ? "stopped" : "stuck"
    const endText = q.state === "delivered" ? "Delivered" : q.state === "stopped" ? (q.undo ? "Taken back" : "Stopped") : badge(q)
    push(overAt(q), 8, endKind, endText)
  }

  items.sort((a, b) => a.at - b.at || a.order - b.order)
  return { items, legacy: true, partial: true, undatedFound: q.found?.filter(Boolean) ?? [] }
}

// ==========================================================================
// 3. PARTS MAP — Parallel stages, blood-vein curves, folded done parts, inline proof
// ==========================================================================

type TaskVis = "done" | "running" | "checking" | "waiting" | "stuck" | "stopped"

function taskVis(t: Task, q: Quest): TaskVis {
  if (q.state === "delivered" || t.state === "done") return "done"
  if (q.state === "stopped") return "stopped"
  if (t.check && !t.check.ended) return "checking"
  if (t.state === "running") return "running"
  if (t.state === "stuck") return "stuck"
  return "waiting"
}

function computeStages(tasks: Task[]): Task[][] {
  const deep = new Map<number, number>()
  const byN = new Map(tasks.map(t => [t.n, t]))
  const depth = (t: Task, seen: number[] = []): number => {
    const old = deep.get(t.n)
    if (old !== undefined) return old
    const d = Math.max(0, ...t.after.filter(n => !seen.includes(n)).map(n => {
      const prev = byN.get(n)
      return prev ? depth(prev, [...seen, t.n]) + 1 : 0
    }))
    deep.set(t.n, d)
    return d
  }
  const cols: Task[][] = []
  for (const t of tasks) (cols[depth(t)] ??= []).push(t)
  return cols.filter(Boolean).map(c => c.sort((a, b) => a.n - b.n))
}

type MapLine = { key: string; d: string; flow: "done" | "running" | "stuck" | undefined; lit?: boolean }

const PartsMap = memo(function PartsMap({
  q,
  tasks,
  citeDisabled,
  guest,
  now,
  scope,
  place,
  taskCounts,
  selectedId,
  onSelect,
  showDoneMap,
  onToggleDoneMap,
  flashedTaskId,
  onMark,
}: {
  onMark?: (file: File) => true | string | Promise<true | string>
  q: Quest
  tasks: Task[]
  citeDisabled?: boolean
  guest?: boolean
  now?: number
  scope?: PlaceScope
  place?: PlaceFn
  taskCounts?: Readonly<Record<number, TaskChangeCount>>
  selectedId: string | null
  onSelect: (id: string | null) => void
  showDoneMap: boolean
  onToggleDoneMap: () => void
  flashedTaskId?: string
}) {
  const wrapRef = useRef<HTMLDivElement>(null)
  const graphRef = useRef<HTMLDivElement>(null)
  const nodeRefs = useRef(new Map<number, HTMLButtonElement>())
  const detailId = useId()
  const [width, setWidth] = useState(0)
  const [box, setBox] = useState<{ w: number; h: number; lines: MapLine[] }>({ w: 0, h: 0, lines: [] })
  const prevSig = useRef("")

  const allStages = useMemo(() => computeStages(tasks), [tasks])
  const delivered = q.state === "delivered"

  const doneTasks = useMemo(() => tasks.filter(t => delivered || t.state === "done"), [tasks, delivered])
  const activeTasks = useMemo(() => tasks.filter(t => !(delivered || t.state === "done")), [tasks, delivered])

  const canFoldStages = !delivered && activeTasks.length > 0 && doneTasks.length >= 3
  const visibleStages = useMemo(() => {
    if (!canFoldStages || showDoneMap) return allStages
    const nonDoneIndices = new Set<number>()
    allStages.forEach((col, i) => {
      if (col.some(t => t.state !== "done")) nonDoneIndices.add(i)
    })
    const kept = allStages.filter((_, i) => nonDoneIndices.has(i))
    return kept.length ? kept : allStages.slice(-2)
  }, [allStages, canFoldStages, showDoneMap])

  const visibleTasks = useMemo(() => visibleStages.flat(), [visibleStages])
  const foldedCount = tasks.length - visibleTasks.length
  const maxParallel = useMemo(() => Math.max(1, ...visibleStages.map(s => s.length)), [visibleStages])

  const vertical = visibleTasks.length > 0 && width > 0 && (
    width < visibleStages.length * 144 + 40 ||
    (width < 460 && visibleStages.length > 2) ||
    maxParallel > 4
  )

  const selectedTask = selectedId ? tasks.find(t => t.id === selectedId) : undefined

  const measureLines = useCallback(() => {
    const g = graphRef.current
    if (!g || !visibleTasks.length) return
    const gr = g.getBoundingClientRect()
    if (!gr.width || !gr.height) return

    const rectOf = (el: Element | null) => {
      if (!el) return undefined
      const r = el.getBoundingClientRect()
      return {
        x1: r.left - gr.left,
        x2: r.right - gr.left,
        y1: r.top - gr.top,
        y2: r.bottom - gr.top,
        cx: r.left - gr.left + r.width / 2,
        cy: r.top - gr.top + r.height / 2,
      }
    }

    const spots = new Map<number, ReturnType<typeof rectOf>>()
    for (const t of visibleTasks) spots.set(t.n, rectOf(nodeRefs.current.get(t.n) ?? null))
    const byN = new Map(visibleTasks.map(t => [t.n, t]))

    const curve = (a: NonNullable<ReturnType<typeof rectOf>>, b: NonNullable<ReturnType<typeof rectOf>>) => {
      if (vertical) {
        const x1 = a.cx, y1 = a.y2, x2 = b.cx, y2 = b.y1
        const dy = Math.max(10, Math.abs(y2 - y1) * 0.5)
        return `M${x1.toFixed(1)} ${y1.toFixed(1)}C${x1.toFixed(1)} ${(y1 + dy).toFixed(1)} ${x2.toFixed(1)} ${(y2 - dy).toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`
      }
      const x1 = a.x2, y1 = a.cy, x2 = b.x1, y2 = b.cy
      const dx = Math.max(12, Math.abs(x2 - x1) * 0.5)
      return `M${x1.toFixed(1)} ${y1.toFixed(1)}C${(x1 + dx).toFixed(1)} ${y1.toFixed(1)} ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`
    }

    const lines: MapLine[] = []
    for (const t of visibleTasks) {
      const b = spots.get(t.n)
      if (!b) continue
      for (const p of t.after) {
        const a = spots.get(p)
        if (!a) continue
        const from = byN.get(p)
        const flow: MapLine["flow"] =
          delivered || (t.state === "done" && (!from || from.state === "done")) ? "done"
          : t.state === "running" ? "running"
          : t.state === "stuck" ? "stuck"
          : undefined
        lines.push({
          key: `${p}-${t.n}`,
          d: curve(a, b),
          flow,
          lit: selectedTask?.n === t.n || selectedTask?.n === p,
        })
      }
    }

    const w = Math.ceil(gr.width)
    const h = Math.ceil(gr.height)
    const sig = `${w}x${h}:${lines.map(l => `${l.key}:${l.d}:${l.flow ?? ""}:${l.lit ? 1 : 0}`).join("|")}`
    if (prevSig.current === sig) return
    prevSig.current = sig
    setBox({ w, h, lines })
  }, [visibleTasks, vertical, delivered, selectedTask?.n])

  useLayoutEffect(measureLines, [measureLines])

  useEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const sync = () => {
      if (el.clientWidth > 0) setWidth(el.clientWidth)
      measureLines()
    }
    sync()
    const ro = new ResizeObserver(sync)
    ro.observe(el)
    if (graphRef.current) ro.observe(graphRef.current)
    return () => ro.disconnect()
  }, [measureLines])

  const moveFocus = (fromN: number, delta: number) => {
    const idx = visibleTasks.findIndex(t => t.n === fromN)
    if (idx < 0) return
    const next = visibleTasks[(idx + delta + visibleTasks.length) % visibleTasks.length]!
    onSelect(next.id)
    feel("switch", { silent: true })
    nodeRefs.current.get(next.n)?.focus()
  }

  if (!tasks.length) return null

  const taskShots = selectedTask ? (q.shots ?? []).filter(s => s.by === "builder" && s.n === selectedTask.n && !s.pair) : []

  return (
    <Plate as="section" tone="calm" cut="md" className="gq-parts" aria-label="Parts map" data-target="way">
      <div className="gq-sec-head">
        <div className="gq-sec-title">
          <h2>Parts map</h2>
          <span className="gq-sec-sub gk-num">
            {doneTasks.length} of {tasks.length} done
          </span>
        </div>
        {canFoldStages && showDoneMap && (
          <Button kind="quiet" size="sm" aria-expanded={showDoneMap} onClick={onToggleDoneMap}>
            Fold done stages
          </Button>
        )}
      </div>

      {foldedCount > 0 && (
        <button
          type="button"
          className="gq-folded-strip"
          onClick={e => {
            feel("open", { el: e.currentTarget })
            onToggleDoneMap()
          }}
        >
          <span className="gk-done-left">
            <Glyph name="check" size={14} />
            <span>{foldedCount} earlier done {foldedCount === 1 ? "part" : "parts"} folded</span>
          </span>
          <span className="gq-folded-cta">Expand</span>
        </button>
      )}

      <div ref={wrapRef} className="gq-map-wrap" data-dir={vertical ? "vertical" : "horizontal"}>
        <div ref={graphRef} className="gq-map-graph" role="group" aria-label="Part dependencies">
          {box.w > 0 && box.h > 0 && box.lines.length > 0 && (
            <svg
              className="gq-map-lines"
              width={box.w}
              height={box.h}
              viewBox={`0 0 ${box.w} ${box.h}`}
              aria-hidden="true"
            >
              {box.lines.map(l => (
                <path key={l.key} d={l.d} className="gq-map-line" data-flow={l.flow} data-lit={l.lit || undefined} />
              ))}
            </svg>
          )}

          <div className="gq-map-stages">
            {visibleStages.map((stage, si) => (
              <div
                key={si}
                className="gq-map-stage"
                data-parallel={stage.length > 1 || undefined}
                aria-label={stage.length > 1 ? `Parallel stage (${stage.length} side by side)` : "Stage"}
              >
                {stage.length > 1 && <span className="gq-stage-label">Side by side</span>}
                {stage.map(t => {
                  const st = taskVis(t, q)
                  const ts = taskSay(t, q, tasks)
                  const role: Role = t.role ?? "builder"
                  const isSelected = selectedTask?.id === t.id
                  const isRelated =
                    !!selectedTask &&
                    selectedTask.n !== t.n &&
                    (selectedTask.after.includes(t.n) || t.after.includes(selectedTask.n))
                  const isFlashed = flashedTaskId === t.id

                  return (
                    <button
                      key={t.id}
                      ref={el => {
                        if (el) nodeRefs.current.set(t.n, el)
                        else nodeRefs.current.delete(t.n)
                      }}
                      type="button"
                      className="gq-node"
                      data-n={t.n}
                      data-task-id={t.id}
                      data-target={`task:${t.id}`}
                      data-task={st}
                      data-role={role}
                      data-selected={isSelected || undefined}
                      data-related={isRelated || undefined}
                      data-flash={isFlashed || undefined}
                      aria-expanded={isSelected}
                      aria-controls={isSelected ? detailId : undefined}
                      onClick={e => {
                        const next = isSelected ? null : t.id
                        feel(next ? "open" : "close", { el: e.currentTarget })
                        onSelect(next)
                      }}
                      onKeyDown={e => {
                        if (e.key === "ArrowRight" || e.key === "ArrowDown") {
                          e.preventDefault()
                          moveFocus(t.n, 1)
                        } else if (e.key === "ArrowLeft" || e.key === "ArrowUp") {
                          e.preventDefault()
                          moveFocus(t.n, -1)
                        } else if (e.key === "Escape" && isSelected) {
                          e.preventDefault()
                          e.stopPropagation()
                          onSelect(null)
                        }
                      }}
                    >
                      <span className="gq-node-head">
                        <span className="gq-node-num gk-mono">#{t.n}</span>
                        <span className="gq-node-role">
                          {role === "repair" ? <StitchMark size={12} /> : <RoleIcon role={role} size={12} />}
                          <span>{ts.who}</span>
                        </span>
                        <span className="gq-node-state" data-task={st}>{ts.word}</span>
                      </span>
                      <span className="gq-node-title">{ts.title}</span>
                      {(ts.waits || ts.again) && (
                        <span className="gq-node-note">{ts.again ?? ts.waits}</span>
                      )}
                      {t.after.length > 0 && (
                        <span className="gq-node-after gk-mono">
                          After {t.after.map(n => `#${n}`).join(", ")}
                        </span>
                      )}
                    </button>
                  )
                })}
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Inline Proof & Details panel (in-Ichor links only) */}
      {selectedTask && (() => {
        const ts = taskSay(selectedTask, q, tasks)
        const st = taskVis(selectedTask, q)
        const role: Role = selectedTask.role ?? "builder"
        const model = taskModel(selectedTask)
        const tone: Tone = st === "done" ? "calm" : st === "stuck" ? "bad" : st === "running" || st === "checking" ? "run" : "calm"
        const tCount = taskCounts?.[selectedTask.n]

        return (
          <div
            id={detailId}
            className="gq-part-detail"
            data-task={st}
            data-task-detail={selectedTask.id}
            role="region"
            aria-label={`Part ${selectedTask.n} details`}
            {...questCiteAttr(q, { task: selectedTask, disabled: citeDisabled })}
          >
            <header className="gq-part-detail-head">
              <div className="gq-part-detail-titles">
                <div className="gq-part-detail-kicker">
                  <span className="gk-mono">Part #{selectedTask.n}</span>
                  <span>·</span>
                  {role === "repair" ? <StitchMark size={13} /> : <RoleIcon role={role} size={13} />}
                  <span>{ts.who}</span>
                  <Tag tone={tone} shape={st === "done" ? "check" : st === "stuck" ? "repair" : "dot"}>
                    {ts.word}
                  </Tag>
                </div>
                <h3 className="gq-part-detail-title">{selectedTask.title}</h3>
              </div>
              <Button
                kind="quiet"
                size="sm"
                icon={<Glyph name="close" size={14} />}
                aria-label="Close part details"
                onClick={() => onSelect(null)}
              >
                Close
              </Button>
            </header>

            {!guest && scope && (
              <div className="gq-part-links">
                {selectedTask.run?.thread && (
                  <a className="agent-open" href={agentHref(scope, q.id, selectedTask.run.thread)}>Open</a>
                )}
                {selectedTask.check?.thread && (
                  <a className="agent-open" href={agentHref(scope, q.id, selectedTask.check.thread)}>Open the check</a>
                )}
                {(selectedTask.commit || selectedTask.run?.branch || tCount) && (
                  <a className="agent-open" href={changesHref(scope, q.id, `task-${selectedTask.n}`)}>
                    Changes{tCount && tCount.files > 0 ? <> <ChangeCount added={tCount.added} removed={tCount.removed} /></> : null}
                  </a>
                )}
              </div>
            )}

            {!guest && <TaskRule t={selectedTask} />}
            {ts.result && <p className="gq-part-result">{ts.result}</p>}
            {ts.waits && <p className="gq-part-warn">{ts.waits}</p>}
            {ts.again && <p className="gq-part-warn">{ts.again}</p>}

            {selectedTask.checked && (
              <div className="gq-part-block">
                <span className="gq-kicker">Helper's note</span>
                <ProofEntry text={selectedTask.checked} place={place} />
              </div>
            )}

            {(selectedTask.summary || selectedTask.summaryRef) && (
              <div className="gq-part-block">
                <span className="gq-kicker">Note for the next one</span>
                <ScoutNote task={selectedTask} place={place} />
              </div>
            )}

            {taskShots.length > 0 && <ProofShots shots={taskShots} label={`Part #${selectedTask.n} pictures`} onMark={onMark} />}

            {!guest && (
              <>
                {selectedTask.brief && (
                  <div className="gq-part-block">
                    <span className="gq-kicker">Brief</span>
                    <Markdown text={selectedTask.brief} place={place} />
                  </div>
                )}

                {selectedTask.done_means && (
                  <div className="gq-part-block">
                    <span className="gq-kicker">Done means</span>
                    <Markdown text={selectedTask.done_means} place={place} />
                  </div>
                )}

                <dl className="gq-facts">
                  {selectedTask.tries > 0 && <div><dt>Tries</dt><dd className="gk-num">{selectedTask.tries}</dd></div>}
                  {model && <div><dt>Model</dt><dd><code className="gk-mono" title={model}>{formatModel(model)}</code></dd></div>}
                  {selectedTask.run?.server && <div><dt>Server</dt><dd>{selectedTask.run.server}</dd></div>}
                  {selectedTask.run && <div><dt>Time</dt><dd><RunElapsed run={selectedTask.run} now={now} /></dd></div>}
                  {selectedTask.run?.branch && <div><dt>Branch</dt><dd><code className="gk-mono">{selectedTask.run.branch}</code></dd></div>}
                  {selectedTask.commit && (
                    <div>
                      <dt>Commit</dt>
                      <dd>
                        {scope ? (
                          <a className="qp-commit-link" href={changesHref(scope, q.id, `commit-${selectedTask.commit}`)}>
                            <code className="gk-mono">{selectedTask.commit.slice(0, 10)}</code>
                          </a>
                        ) : (
                          <code className="gk-mono">{selectedTask.commit.slice(0, 10)}</code>
                        )}
                      </dd>
                    </div>
                  )}
                  {selectedTask.after.length > 0 && <div><dt>After</dt><dd className="gk-mono">{selectedTask.after.map(n => `#${n}`).join(", ")}</dd></div>}
                  {!!selectedTask.held?.length && <div><dt>Held for file</dt><dd>{selectedTask.held.map(h => `#${h.n} (${h.file})`).join(", ")}</dd></div>}
                  {selectedTask.check && (
                    <>
                      <div><dt>Check server</dt><dd>{selectedTask.check.server}</dd></div>
                      <div><dt>Check time</dt><dd><RunElapsed run={selectedTask.check} now={now} /></dd></div>
                      {selectedTask.check.model && <div><dt>Check model</dt><dd><code className="gk-mono">{formatModel(selectedTask.check.model)}</code></dd></div>}
                    </>
                  )}
                </dl>

                {!!selectedTask.files?.length && (
                  <div className="gq-part-block">
                    <span className="gq-kicker">Files</span>
                    <ul className="gq-file-list">
                      {selectedTask.files.map((f, i) => <li key={i}><code className="gk-mono">{f}</code></li>)}
                    </ul>
                  </div>
                )}

                {selectedTask.why && (
                  <div className="gq-part-block gq-raw-why">
                    <span className="gq-kicker">Raw reason</span>
                    <Markdown text={selectedTask.why} place={place} />
                  </div>
                )}

                {!!selectedTask.tried?.length && (
                  <div className="gq-part-block">
                    <span className="gq-kicker">Earlier tries</span>
                    <ol className="gq-tried-list">
                      {selectedTask.tried.map((item, i) => <li key={i}><Markdown text={item} place={place} /></li>)}
                    </ol>
                  </div>
                )}
              </>
            )}
          </div>
        )
      })()}

      {doneTasks.length > 0 && (
        <Done
          label="Done parts"
          items={doneTasks.map(t => {
            const ts = taskSay(t, q, tasks)
            const ms = !guest && t.run ? (t.run.ended ?? now ?? Date.now()) - t.run.started : undefined
            return {
              key: t.id,
              text: `#${t.n} ${ts.title}`,
              state: "done" as const,
              ms,
            }
          })}
          onItem={line => {
            if (!showDoneMap && canFoldStages) onToggleDoneMap()
            onSelect(line.key)
          }}
        />
      )}
    </Plate>
  )
})

// ==========================================================================
// 4. STEP BREAKDOWN (Plan -> Build -> Check -> Judge -> Live)
// ==========================================================================

const StepBreakdown = memo(function StepBreakdown({
  stepList,
  questEta,
  guest,
}: {
  stepList: QuestStep[]
  questEta?: QuestEta
  guest?: boolean
}) {
  return (
    <Plate as="section" tone="calm" cut="md" className="gq-steps-card" aria-label="Quest steps">
      <div className="gq-sec-head">
        <h2>Steps & minutes</h2>
      </div>
      <ol className="gq-steps" data-way="" data-steps={stepList.length}>
        {stepList.map((s, idx) => {
          const isCur = s.state === "now" || s.state === "stuck"
          const showMs = !guest && s.ms !== undefined && (s.state === "done" || isCur)
          const overRange = !!(isCur && questEta?.longer)
          return (
            <li
              key={s.step}
              className="gq-step"
              data-step={s.step}
              data-state={s.state}
              data-over={overRange || undefined}
              aria-current={isCur ? "step" : undefined}
            >
              <span
                className="gq-step-dot"
                data-way-start={idx === 0 ? "" : undefined}
                data-goal={s.step === "live" ? "" : undefined}
                aria-hidden="true"
              >
                {s.state === "done" ? <Glyph name="check" size={11} /> : s.state === "stuck" ? <Glyph name="repair" size={11} /> : null}
              </span>
              <span className="gq-step-label">{angelWords(s.label)}</span>
              <span className="gq-step-time gk-num">
                {showMs ? humanDuration(s.ms!) : s.state === "done" ? "Done" : "—"}
              </span>
            </li>
          )
        })}
      </ol>
    </Plate>
  )
})

// ==========================================================================
// 5. QUIET CONTROLS ROW (at the end of the first screen; Stop is quiet!)
// ==========================================================================

function QuestAdditionsList({ additions }: { additions: readonly QuestAddition[] }) {
  if (!additions.length) return null
  return (
    <div className="gq-additions" role="status" aria-live="polite" data-target="additions">
      {additions.map(a =>
        a.kind === "sorting" ? (
          <p key={a.id} className="gq-addition-line">
            Addition arrived, sorting now: <span className="gq-addition-words">{a.text}</span>
          </p>
        ) : (
          <p key={a.id} className="gq-addition-line">
            {a.href && a.quest ? (
              <a className="gq-addition-link" href={a.href}>
                Became next quest #{a.quest.n}: {a.quest.title}
              </a>
            ) : (
              <>
                Became the next quest: <span className="gq-addition-words">{a.text}</span>
              </>
            )}
          </p>
        ),
      )}
    </div>
  )
}

function QuestOrders({
  q,
  status,
  youMoves,
  tell,
  canAct,
  composerMode,
  onComposerMode,
  additions,
  onSentAddition,
  draft,
  onDraft,
  shown,
}: {
  q: Quest
  status: Status
  youMoves?: readonly Move[]
  tell: (what: string, text?: string) => boolean
  canAct: boolean
  composerMode: "change" | "add" | null
  onComposerMode: (m: "change" | "add" | null) => void
  additions: readonly QuestAddition[]
  onSentAddition: (text: string) => void
  draft: string
  onDraft: (t: string) => void
  /** The page holds this row twice, for wide and narrow. Only the one that is seen has the form and its microphone. */
  shown: boolean
}) {
  const draftRef = useRef(draft)
  draftRef.current = draft
  const setDraft = (t: string) => { draftRef.current = t; onDraft(t) }
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (composerMode) {
      requestAnimationFrame(() => inputRef.current?.focus())
    }
  }, [composerMode])

  const changeable = q.state === "asking" || q.state === "push?" || q.state === "stuck"
  const addable = busy(q) || q.state === "posted" || q.state === "paused"
  const voice = useQuestVoice(q, composerMode, onComposerMode, shown && canAct && changeable, shown && canAct && addable)

  if (!canAct && !additions.length) return null

  const youIds = new Set((youMoves ?? []).map(m => m.id))
  const mainAction = status.act?.what
  const showAnyway = canAct && can(q, "anyway") && isBehind(q) && mainAction !== "anyway"
  const showResume = canAct && can(q, "resume") && q.state === "paused" && mainAction !== "resume"
  const showAgain = canAct && can(q, "again") && ((q.state === "stuck" && mainAction !== "again" && !youIds.has("again")) || (q.state === "stopped" && !q.undo))
  const showChanges = canAct && changeable && !youIds.has("change")
  const showAdds = canAct && addable
  const showPause = canAct && can(q, "pause") && ["posted", "planning", "working", "judging"].includes(q.state) && !youIds.has("pause")
  const showStop = canAct && can(q, "stop") && q.state !== "stopped" && q.state !== "delivered" && !youIds.has("stop")
  const showModels = canAct && can(q, "model") && !!(q.wants && !over(q))

  const showQuickAct = canAct && !status.needs && !!status.act && (q.state === "paused" || isBehind(q))

  const hasRow = showQuickAct || showAnyway || showResume || showAgain || showChanges || showAdds || showPause || showStop
  if (!hasRow && !composerMode && !showModels && !additions.length) return shown && canAct ? voice.offers : null

  const send = () => {
    const text = draftRef.current.trim()
    if (!text || !composerMode) return
    const what = composerMode === "change" && q.state === "asking" ? "change" : "say"
    if (!tell(what, text)) return
    const sorted = what === "say" && sortsThroughGod(q) && q.help?.state !== "asked" && !q.help?.question
    if (sorted) onSentAddition(hide(text).trim())
    notifySent(voice.field, text)
    feel("send")
    pushToast(
      composerMode === "change"
        ? (q.small ? "Change sent." : "Change sent to the Leader.")
        : sorted
          ? "Addition arrived, sorting now."
          : "Note added to the quest.",
      { tone: "run" },
    )
    setDraft("")
    onComposerMode(null)
  }

  return (
    <div className="gq-orders-wrap">
      {hasRow && (
        <div className="gq-orders" role="group" aria-label="Quest controls">
          {showQuickAct && status.act && (
            <Button
              kind="main"
              size="sm"
              tip={status.next}
              onClick={() => {
                if (tell(status.act!.what, status.act!.text)) {
                  pushToast(`${status.act!.label} sent.`, { tone: "run" })
                }
              }}
            >
              {status.act.label}
            </Button>
          )}
          {showAnyway && (
            <Button kind="quiet" size="sm" tip="Skip waiting for earlier quests and start now." onClick={() => tell("anyway")}>
              Start anyway
            </Button>
          )}
          {showResume && (
            <Button kind="main" size="sm" tip="Continue from where this quest paused." onClick={() => tell("resume")}>
              Go on
            </Button>
          )}
          {showAgain && (
            <Button kind={q.state === "stopped" ? "main" : "quiet"} size="sm" tip={q.joined !== undefined ? `Take it out of quest ${q.joined} and start it alone.` : q.state === "stopped" ? "Start this stopped quest again." : "Restart from where it stopped with fresh tries."} onClick={() => tell("again")}>
              {q.joined !== undefined ? "Take apart" : "Try again"}
            </Button>
          )}
          {showChanges && (
            <Button
              kind="quiet"
              size="sm"
              aria-expanded={composerMode === "change"}
              tip={q.small ? "Tell the builder what to adjust." : "Tell the Leader what to adjust."}
              onClick={() => onComposerMode(composerMode === "change" ? null : "change")}
            >
              Change something
            </Button>
          )}
          {showAdds && (
            <Button
              kind="quiet"
              size="sm"
              aria-expanded={composerMode === "add"}
              tip={q.small ? "Add a note for the builder." : "Add a note for the Leader and builders."}
              onClick={() => onComposerMode(composerMode === "add" ? null : "add")}
            >
              Add something
            </Button>
          )}
          {showPause && (
            <Button
              kind="quiet"
              size="sm"
              tip="Pause work cleanly; you can resume any time."
              onClick={() => {
                if (tell("pause")) pushToast("Quest paused.", { tone: "wait" })
              }}
            >
              Pause
            </Button>
          )}
          {showStop && (
            <Button
              kind="quiet"
              size="sm"
              className="gq-stop-quiet"
              data-stop-btn="true"
              asksFirst
              confirmLabel="Stop it?"
              tip="Stop this quest. Tap twice to confirm."
              onClick={() => {
                if (tell("stop")) pushToast("Quest stopped.", { tone: "bad" })
              }}
            >
              Stop
            </Button>
          )}
        </div>
      )}

      <LimitModels q={q} hasMain={!!status.act} />

      {composerMode && shown && (
        <form className="gq-composer" onSubmit={e => { e.preventDefault(); send() }}>
          <textarea
            ref={inputRef}
            className="gq-textarea"
            name="text"
            rows={3}
            maxLength={8000}
            value={draft}
            onChange={e => setDraft(e.target.value)}
            aria-label={composerMode === "change" ? "What to change" : "What to add"}
            placeholder={composerMode === "change" ? "What should be different?" : q.small ? "What else should the builder know or do?" : "What else should the Leader know or do?"}
            onKeyDown={e => {
              if (sends(e)) {
                e.preventDefault()
                e.currentTarget.form?.requestSubmit()
              } else if (e.key === "Escape") {
                e.preventDefault()
                e.stopPropagation()
                onComposerMode(null)
              }
            }}
          />
          <Dictation field={voice.field} target={voice.target} value={draft} onChange={setDraft} textarea={inputRef} onSend={send} hideOffer />
          <div className="gq-composer-foot">
            <Button type="submit" kind="main" size="sm" disabled={!draft.trim()}>
              Send
            </Button>
            <Button kind="quiet" size="sm" onClick={() => onComposerMode(null)}>
              Cancel
            </Button>
          </div>
        </form>
      )}
      {shown && canAct && voice.offers}

      {shown && <QuestAdditionsList additions={additions} />}
    </div>
  )
}

// ==========================================================================
// 6. QUEST PAGE VIEW (Unified head, 3-col 1440px, Victory mode, 390x844 phone)
// ==========================================================================

export type QuestTab = "quest" | "agents" | "changes" | "proof"

const QUEST_TABS: readonly { id: QuestTab; label: string }[] = [
  { id: "quest", label: "Quest" },
  { id: "agents", label: "Agents" },
  { id: "changes", label: "Changes" },
  { id: "proof", label: "Proof" },
]

type TaskWithChecks = Task & { checks?: { what: string; saw: string; passed?: boolean }[] }
/** The same width at which quest.css swaps the two columns of controls. */
const NARROW = "(max-width: 1180px)"
const useNarrow = () => useSyncExternalStore(
  fn => { const m = matchMedia(NARROW); m.addEventListener("change", fn); return () => m.removeEventListener("change", fn) },
  () => matchMedia(NARROW).matches,
  () => false,
)

const DETAIL_TARGETS = new Set([
  "details", "why", "party", "models", "commit", "leftover", "learned", "hardness", "timeline", "notes",
])

const PROOF_TARGETS = new Set([
  "proof", "evidence", "rounds", "shots", "checks", "later",
])

function isVisibleEl(el: HTMLElement): boolean {
  return el.getClientRects().length > 0
}

function queryVisible(root: HTMLElement, selector: string): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(selector)].filter(isVisibleEl)
}

function parseTaskTarget(target?: string): string | undefined {
  if (!target) return undefined
  if (target.startsWith("task/")) {
    try { return decodeURIComponent(target.slice(5)) } catch { return target.slice(5) }
  }
  if (target.startsWith("task:")) {
    try { return decodeURIComponent(target.slice(5)) } catch { return target.slice(5) }
  }
  return undefined
}

function parseNoteTarget(target?: string): string | undefined {
  if (!target) return undefined
  if (target.startsWith("note/")) {
    const raw = target.slice(5)
    try { return decodeURIComponent(raw) } catch { return raw }
  }
  if (target.startsWith("note:")) {
    const raw = target.slice(5)
    try { return decodeURIComponent(raw) } catch { return raw }
  }
  return undefined
}

function pickVisibleElement(root: HTMLElement, selector: string): HTMLElement | null {
  const matches = [...root.querySelectorAll<HTMLElement>(selector)]
  if (!matches.length) return null
  const isShown = (el: HTMLElement) => {
    for (let cur: HTMLElement | null = el; cur && cur !== root; cur = cur.parentElement) {
      if (getComputedStyle(cur).display === "none") return false
    }
    return true
  }
  return matches.find(isShown) ?? matches[0] ?? null
}

function parseChangesTarget(
  scope: PlaceScope,
  questId: string,
  target?: string,
): { view: string; path?: string; line?: number } {
  if (!target || target === "changes") return { view: "quest" }
  const full = `${questHref(scope, questId)}/${target}`
  const parsed = parsePlace(full)
  if (parsed?.kind === "changes") {
    return { view: parsed.view, path: parsed.path, line: parsed.line }
  }
  return { view: "quest" }
}

/** Determines which of the four tabs a jump target opens. */
export function tabForTarget(target?: string, q?: Quest, hasRounds = false): QuestTab {
  if (!target) return "quest"
  if (target === "agents" || target === "threads") return "agents"
  if (target === "changes" || target.startsWith("changes/")) return "changes"
  if (PROOF_TARGETS.has(target)) return "proof"
  if (target === "result") {
    return q?.evidence?.length || q?.found?.length || hasRounds ? "proof" : "quest"
  }
  return "quest"
}

/** Synthesizes AgentRun records from a quest and its tasks when no preloaded/server list is available (for SSR/tests). */
export function synthQuestAgents(q: Quest, tasks: readonly Task[]): AgentRun[] {
  const byThread = new Map<string, AgentRun>()
  for (const a of q.agents ?? []) byThread.set(a.thread, a)
  const add = (r: { server: string; thread: string; model: string; branch?: string; started: number; ended?: number } | undefined, role: AgentRun["role"], extra: { n?: number; round?: number } = {}) => {
    if (!r?.thread || byThread.has(r.thread)) return
    byThread.set(r.thread, {
      thread: r.thread,
      role,
      ...extra,
      server: r.server,
      model: r.model,
      ...(r.branch && { branch: r.branch }),
      started: r.started,
      ...(r.ended !== undefined && { ended: r.ended }),
      state: r.ended ? "done" : q.state === "stopped" ? "stopped" : "running",
    })
  }
  add(q.leader, "leader")
  if (q.short?.by) add(q.short.by, "judge", { round: q.round })
  add(q.judge, q.short ? "short" : "judge", { round: q.round })
  for (const t of tasks) {
    add(t.run, t.role ?? "builder", { n: t.n })
    add(t.check, "check", { n: t.n })
  }
  return [...byThread.values()].sort((a, b) => a.started - b.started || a.thread.localeCompare(b.thread))
}

/** Checks whether any agent-written text on this quest contains a local file or worktree path. */
export function questHasLocalPaths(q: Quest, tasks: readonly Task[]): boolean {
  if (hasLocalFileRef(q.built) || hasLocalFileRef(q.look) || hasLocalFileRef(q.why) || hasLocalFileRef(q.goal)) return true
  if (q.plan) {
    if (hasLocalFileRef(q.plan.summary)) return true
    if (q.plan.assumed?.some(hasLocalFileRef) || q.plan.risks?.some(hasLocalFileRef) || q.plan.tests?.some(hasLocalFileRef)) return true
  }
  if (q.evidence?.some(hasLocalFileRef) || q.found?.some(hasLocalFileRef)) return true
  if (q.findings?.some(f => hasLocalFileRef(f.text))) return true
  if (q.events?.some(e => hasLocalFileRef(e.why))) return true
  if (q.learned && (q.learned.memory.some(hasLocalFileRef) || q.learned.skills.some(s => hasLocalFileRef(s.text)))) return true
  for (const t of tasks) {
    if (hasLocalFileRef(t.brief) || hasLocalFileRef(t.done_means) || hasLocalFileRef(t.why) || hasLocalFileRef(t.summary) || hasLocalFileRef(t.checked)) return true
    if (t.tried?.some(hasLocalFileRef)) return true
    const tc = (t as TaskWithChecks).checks
    if (tc?.some(c => hasLocalFileRef(c.what) || hasLocalFileRef(c.saw))) return true
  }
  return false
}

export type QuestPageViewProps = {
  q?: Quest
  questId?: string
  tasks: Task[]
  quests?: Quest[]
  allTasks?: Task[]
  messages?: Message[]
  servers?: Server[]
  hero?: Leader
  project?: Project
  leaders: Leader[]
  users: User[]
  media: Media[]
  notes?: readonly Tavern[]
  me?: User
  usualMap?: Usual
  titleOf?: (n: number) => string | undefined
  laterQuest?: Quest
  locked?: boolean
  guest?: boolean
  glance?: QuestGlance
  backTo: string
  backLabel: string
  backShort: string
  target?: string
  jumpSeq?: number
  now?: number
  tell: (what: string, text?: string) => boolean
  onBack?: () => void
  onRestore?: () => void
  onGo?: (hash: string) => void
  openProofKeys?: ReadonlySet<string>
  proofOutputs?: Readonly<Record<string, string>>
  /** Optional preloaded agents list for Agents tab (SSR/tests). */
  agents?: readonly AgentRun[]
  loadAgents?: (questId: string, signal?: AbortSignal) => Promise<AgentRun[]>
  /** Optional preloaded changed file paths for `place` resolution (SSR/tests). */
  changedFiles?: readonly string[]
  /** Optional preloaded quest-level changes count (SSR/tests). */
  questChanges?: TaskChangeCount
  /** Optional preloaded per-task change counts (SSR/tests). */
  taskCounts?: Readonly<Record<number, TaskChangeCount>>
  loadTaskCount?: ((questId: string, taskN: number, signal?: AbortSignal) => Promise<TaskChangeCount | undefined>) | null
  /** Optional overrides for ChangesView (tests). */
  changesLoad?: Partial<ChangesLoader>
  changesInitial?: ChangesInitial
}

export function QuestPageView({
  q,
  questId,
  tasks,
  quests: allQuests,
  allTasks,
  messages,
  servers,
  hero,
  project,
  leaders,
  users,
  media,
  notes,
  me,
  usualMap,
  titleOf,
  laterQuest,
  locked,
  guest,
  glance: providedGlance,
  backTo,
  backLabel,
  backShort,
  target,
  jumpSeq = 0,
  now: overrideNow,
  tell,
  onBack,
  onRestore,
  onGo,
  openProofKeys,
  proofOutputs,
  agents,
  loadAgents,
  changedFiles,
  questChanges,
  taskCounts,
  changesLoad,
  changesInitial,
}: QuestPageViewProps) {
  const clockNow = useClock(overrideNow ?? (q && over(q) ? (q.ended ?? q.at) : undefined))
  const etaNow = useSlowClock(overrideNow ?? (q && over(q) ? (q.ended ?? q.at) : undefined))
  const headingRef = useRef<HTMLHeadingElement>(null)
  const mainRef = useRef<HTMLElement>(null)
  const tabRefs = useRef<Partial<Record<QuestTab, HTMLButtonElement | null>>>({})
  const tabBaseId = useId()
  const scopeName = project?.name ?? ""
  const goBack = onBack ?? (() => go(backTo))
  const citeDisabled = Boolean(locked)
  const navigate = useCallback((href: string) => {
    const clean = href.startsWith("#") ? href.slice(1) : href
    if (onGo) onGo(clean)
    else go(clean)
  }, [onGo])

  const rounds = useMemo(() => q ? extractJudgeRounds(q) : [], [q])
  /** Only the owner reads what agents say and change. A quest that somebody else is sent says what they may do with it. */
  const inner = !guest && !q?.may
  const seen = (t: QuestTab) => guest || (!inner && t !== "proof") ? "quest" : t
  const routeTab: QuestTab = seen(tabForTarget(target, q, rounds.length > 0))
  const [localTab, setLocalTab] = useState<QuestTab>(routeTab)
  useEffect(() => { setLocalTab(routeTab) }, [routeTab, target, jumpSeq])
  const activeTab: QuestTab = seen(onGo ? routeTab : localTab)
  const tabs = inner ? QUEST_TABS : QUEST_TABS.filter(t => seen(t.id) === t.id)

  const initialTaskTarget = parseTaskTarget(target)
  const initialNoteTarget = parseNoteTarget(target)
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(() => initialTaskTarget ?? null)
  const [showDoneMap, setShowDoneMap] = useState<boolean>(() => {
    if (!initialTaskTarget) return false
    const t = tasks.find(x => x.id === initialTaskTarget)
    return t?.state === "done"
  })
  const [planOpen, setPlanOpen] = useState<boolean>(() => q?.state === "asking" || target === "plan")
  const [planTouched, setPlanTouched] = useState(false)
  const [detailsOpen, setDetailsOpen] = useState<boolean>(() => !!(target && (DETAIL_TARGETS.has(target) || !!initialNoteTarget)))
  const [notesOpen, setNotesOpen] = useState<boolean>(() => !!(initialNoteTarget || target === "notes"))
  const [askedOpen, setAskedOpen] = useState<boolean>(false)
  const [victoryMoreOpen, setVictoryMoreOpen] = useState<boolean>(() => !!(initialTaskTarget || initialNoteTarget || (target && target !== "result" && target !== "built" && target !== "evidence" && target !== "rounds")))
  const [fightCiteOpen, setFightCiteOpen] = useState<FightCiteOpen | undefined>()
  const [proofRevealSeq, setProofRevealSeq] = useState(0)
  const [goneCite, setGoneCite] = useState<CiteTarget | undefined>()
  const reportFolds = useRef<ReportFolds>(new Map())
  const [reportLookup, setReportLookup] = useState<"loading" | "retry">()
  const [activeCiteJump, setActiveCiteJump] = useState<{ seq: number; req: CiteOpenRequest } | undefined>()
  const [composerMode, setComposerMode] = useState<"change" | "add" | null>(null)
  const [pendingAdditions, setPendingAdditions] = useState<string[]>([])
  const [goLiveDraft, setGoLiveDraft] = useKeptText(`quest ${q?.id ?? ""} change`)
  const [draft, setDraft] = useKeptText(`quest ${q?.id ?? ""}`)
  const narrow = useNarrow()
  const [flashed, setFlashed] = useState<string>()
  const qRef = useRef(q)
  qRef.current = q
  const tasksRef = useRef(tasks)
  tasksRef.current = tasks
  const citeClaimedRef = useRef(false)
  const effectiveQuestId = q?.id ?? questId

  useEffect(() => {
    setPendingAdditions([])
  }, [q?.id])

  const additions = useMemo(
    () => (q && !guest ? questAdditions(q, messages, allQuests, pendingAdditions) : []),
    [q, guest, messages, allQuests, pendingAdditions],
  )
  const handleSentAddition = useCallback((text: string) => {
    setPendingAdditions(prev => (text ? [...prev, text] : prev))
  }, [])

  useEffect(() => {
    if (!planTouched && q?.state === "asking") setPlanOpen(true)
  }, [q?.state, planTouched])

  useEffect(() => {
    if (!target) headingRef.current?.focus()
  }, [q?.id, !!q])

  // Register `openCite` handler for this quest page BEFORE the deep-link effect so cite jumps own scroll & highlight.
  useEffect(() => {
    if (!effectiveQuestId) return
    return registerCiteHandler(req => {
      const c = req.cite
      if (c.quest !== effectiveQuestId) return false
      if (c.agent) return false
      if (c.change && qRef.current && inner) return false

      citeClaimedRef.current = true
      const curQ = qRef.current
      if (!curQ) {
        setGoneCite(c)
        req.resolve("reached")
        return true
      }

      setGoneCite(undefined)
      setReportLookup(undefined)
      const part = c.part
      const isLiveQuest = curQ.state === "delivered"
      if (c.task) {
        if (isLiveQuest) setVictoryMoreOpen(true)
        const taskObj = tasksRef.current.find(x => x.id === c.task)
        if (taskObj) {
          if (taskObj.state === "done") setShowDoneMap(true)
          setSelectedTaskId(taskObj.id)
        }
      } else if (part === "plan") {
        setPlanOpen(true)
        setPlanTouched(true)
        if (isLiveQuest) setVictoryMoreOpen(true)
      } else if (part === "asked") {
        setAskedOpen(true)
        if (isLiveQuest) setVictoryMoreOpen(true)
      } else if (part && DETAIL_TARGETS.has(part)) {
        setDetailsOpen(true)
        if (isLiveQuest) setVictoryMoreOpen(true)
      } else if (part === "proof") {
        setProofRevealSeq(s => s + 1)
      } else if (part) {
        const roundM = /^round[:-](\d+)$/.exec(part)
        const evM = /^evidence[:-](\d+)$/.exec(part)
        const findingM = /^finding[:-](\d+)$/.exec(part)
        if (roundM) {
          setFightCiteOpen({ seq: req.seq, round: Number(roundM[1]), openHealed: true })
        } else if (evM) {
          setFightCiteOpen({ seq: req.seq, round: Number(evM[1]), openProof: true })
        } else if (findingM) {
          setFightCiteOpen({ seq: req.seq, openHealed: true })
        } else if (part === "evidence" || part === "rounds") {
          setFightCiteOpen({ seq: req.seq, openProof: true, openHealed: true })
        }
      }

      setActiveCiteJump({ seq: req.seq, req })
      return true
    })
  }, [effectiveQuestId])

  // Deep-link target opening
  useEffect(() => {
    if (citeClaimedRef.current) {
      citeClaimedRef.current = false
      return
    }
    if (!q || !target) return
    const taskId = parseTaskTarget(target)
    const noteId = parseNoteTarget(target)
    let selector = ""

    if (taskId) {
      setSelectedTaskId(taskId)
      if (q.state === "delivered") setVictoryMoreOpen(true)
      const t = tasks.find(x => x.id === taskId)
      if (t?.state === "done") setShowDoneMap(true)
      selector = `[data-target="task:${CSS.escape(taskId)}"]`
    } else if (noteId) {
      setDetailsOpen(true)
      setNotesOpen(true)
      if (q.state === "delivered") setVictoryMoreOpen(true)
      selector = `[data-target="note:${CSS.escape(noteId)}"]`
    } else if (target === "notes") {
      setDetailsOpen(true)
      setNotesOpen(true)
      if (q.state === "delivered") setVictoryMoreOpen(true)
      selector = `[data-target="notes"]`
    } else if (target === "plan") {
      setPlanOpen(true)
      setPlanTouched(true)
      if (q.state === "delivered") setVictoryMoreOpen(true)
      selector = `[data-target="plan"]`
    } else if (target === "result") {
      selector = `[data-target="rounds"], [data-target="built"], [data-target="proof"]`
    } else if (target === "threads") {
      selector = `[data-target="threads"]`
    } else if (PROOF_TARGETS.has(target)) {
      selector = target === "proof" ? "" : `[data-target="${CSS.escape(target)}"]`
    } else if (DETAIL_TARGETS.has(target)) {
      setDetailsOpen(true)
      if (q.state === "delivered") setVictoryMoreOpen(true)
      selector = `[data-target="${CSS.escape(target)}"]`
    } else if (target !== "agents" && target !== "changes" && !target.startsWith("changes/")) {
      selector = `[data-target="${CSS.escape(target)}"]`
    }

    if (!selector) return

    let timer: ReturnType<typeof setTimeout> | undefined
    let raf2 = 0
    let rafFlash = 0
    const focusTarget = (attempt: number) => {
      const root = mainRef.current
      if (!root) return
      const el = pickVisibleElement(root, selector) ?? document.getElementById(target)
      if (!el) {
        if (attempt < 3) raf2 = requestAnimationFrame(() => focusTarget(attempt + 1))
        return
      }
      for (let p = el.parentElement; p && p !== root; p = p.parentElement) {
        if (p instanceof HTMLDetailsElement && !p.open) p.open = true
      }
      el.scrollIntoView({ block: "center" })
      const flashKey = taskId ? `task:${taskId}` : noteId ? `note:${noteId}` : target
      setFlashed(undefined)
      rafFlash = requestAnimationFrame(() => {
        setFlashed(flashKey)
        timer = setTimeout(() => setFlashed(prev => (prev === flashKey ? undefined : prev)), 2500)
      })
    }
    const raf = requestAnimationFrame(() => focusTarget(0))
    return () => {
      cancelAnimationFrame(raf)
      cancelAnimationFrame(raf2)
      cancelAnimationFrame(rafFlash)
      clearTimeout(timer)
    }
  }, [q?.id, target, jumpSeq])

  // Locate, scroll to, and highlight the cited passage after folds & panels commit (or show gone/changed banner).
  useEffect(() => {
    if (!activeCiteJump || activeCiteJump.req.cite.quest !== effectiveQuestId) return
    let cancelled = false
    let rafId: number | undefined
    let timerId: ReturnType<typeof setTimeout> | undefined
    let flashClear: ReturnType<typeof setTimeout> | undefined
    let stopRead: (() => void) | undefined
    let observer: MutationObserver | undefined
    let searched = false
    const { req } = activeCiteJump
    const c = req.cite
    const part = c.part

    const flashFallback = (key: string) => {
      setFlashed(undefined)
      requestAnimationFrame(() => {
        if (cancelled) return
        setFlashed(key)
        flashClear = setTimeout(() => setFlashed(prev => (prev === key ? undefined : prev)), 2500)
      })
    }

    const collectCandidates = (root: HTMLElement): { el: HTMLElement; flashKey: string }[] => {
      const out: { el: HTMLElement; flashKey: string }[] = []
      const seen = new Set<HTMLElement>()
      const add = (els: HTMLElement[], flashKey: string) => {
        for (const el of els) {
          if (!seen.has(el)) {
            seen.add(el)
            out.push({ el, flashKey })
          }
        }
      }

      if (c.task) {
        const fk = `task:${c.task}`
        add(queryVisible(root, `[data-task-detail="${CSS.escape(c.task)}"]`), fk)
        add(queryVisible(root, `[data-task-id="${CSS.escape(c.task)}"]`), fk)
        return out
      }

      if (part === "report") {
        // Highlighting a container opens every nested details. Search its leaves instead.
        add(queryVisible(root, ".report-short, .report-fold > summary, .report-suggests li, .report .md"), part)
        return out
      }

      if (part) {
        const findingM = /^finding[:-](\d+)$/.exec(part)
        if (findingM) {
          add(queryVisible(root, `[data-finding="${CSS.escape(findingM[1]!)}"]`), "rounds")
          add(queryVisible(root, `[data-target="rounds"]`), "rounds")
          return out
        }
        const roundM = /^round[:-](\d+)$/.exec(part)
        if (roundM) {
          add(queryVisible(root, `.jf-round-detail .jf-round-why`), "rounds")
          add(queryVisible(root, `.jf-round-detail`), "rounds")
          add(queryVisible(root, `[data-target="rounds"]`), "rounds")
          return out
        }
        const evM = /^evidence[:-](\d+)$/.exec(part)
        if (evM) {
          add(queryVisible(root, `.jf-round-detail .jf-proof-list`), "evidence")
          add(queryVisible(root, `[data-target="evidence"]`), "evidence")
          return out
        }
        // First try visible [data-cite] elements with exact matching part.
        const matchingSources = queryVisible(root, "[data-cite]").filter(el => readCiteSource(el)?.part === part)
        add(matchingSources, part)
        // Then try matching [data-target] sections.
        add(queryVisible(root, `[data-target="${CSS.escape(part)}"]`), part)
        if (part === "why") add(queryVisible(root, `.gq-why-banner`), "why")
        if (part === "plan") add(queryVisible(root, `.gq-gets`), "plan")
        if (part === "built") add(queryVisible(root, `.jf-v-new, .jf-v-look, .jf-moment-v, .gq-gets`), "built")
        return out
      }

      // Whole quest / title cite
      add(queryVisible(root, `.gq-title, .jf-v-title`), "built")
      add(queryVisible(root, `[data-cite]:not(.report)`), "built")
      return out
    }

    const nearestFallbackEl = (root: HTMLElement): HTMLElement | undefined => {
      if (c.task) return queryVisible(root, `[data-target="way"]`)[0]
      if (part) {
        if (/^(?:finding|round)[:-]/.test(part) || part === "rounds") return queryVisible(root, `[data-target="rounds"]`)[0]
        if (/^evidence/.test(part)) return queryVisible(root, `[data-target="evidence"], [data-target="rounds"]`)[0]
        return queryVisible(root, `[data-target="${CSS.escape(part)}"]`)[0]
      }
      return undefined
    }

    const attemptLocate = (attempt: number) => {
      if (cancelled) return
      const root = mainRef.current
      if (!root) {
        setGoneCite(c)
        req.resolve("reached")
        return
      }
      const candidates = collectCandidates(root)
      for (const { el, flashKey } of candidates) {
        if (highlightPassageInElement(el, c.text, () => flashFallback(flashKey))) {
          setGoneCite(undefined)
          req.resolve("reached")
          return
        }
      }
      if (part === "report" && !searched) {
        searched = true
        // Older inline reports can already contain a folded passage.
        for (const el of root.querySelectorAll<HTMLElement>(".report details:not([open]) .md")) {
          if (findPassageRanges(el, c.text).length && highlightPassageInElement(el, c.text, () => flashFallback("report"))) {
            req.resolve("reached")
            return
          }
        }
        if (reportFolds.current.size && c.quest) {
          setReportLookup("loading")
          stopRead = readBody({ source: "cite", quest: c.quest, text: c.text }, result => {
            if (cancelled || result.status === "loading") return
            stopRead?.()
            if (result.status === "retry") {
              setReportLookup("retry")
              req.resolve("offline")
              return
            }
            setReportLookup(undefined)
            const resume = () => {
              if (!cancelled) rafId = requestAnimationFrame(() => attemptLocate(0))
            }
            if (result.status === "ready" && result.match &&
              reportFolds.current.get(foldKey(result.match))?.(result.match, resume)) return
            resume()
          })
          return
        }
      }
      if (c.task && candidates.some(({ el }) => el.querySelector('[data-read="loading"]'))) {
        // The selected detail owns the request. Resume on commit, even on a slow connection.
        observer = new MutationObserver(() => {
          observer?.disconnect()
          rafId = requestAnimationFrame(() => attemptLocate(attempt))
        })
        observer.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-read"] })
        return
      }
      // Wait for proof output fetches or async React fold commits before declaring gone/changed.
      const proofLoading = part === "proof" && queryVisible(root, `.proof-out-state`).some(e => e.textContent?.includes("Loading"))
      if (proofLoading && attempt < 25) {
        timerId = setTimeout(() => attemptLocate(attempt + 1), 80)
        return
      }
      if (attempt < 4) {
        rafId = requestAnimationFrame(() => attemptLocate(attempt + 1))
        return
      }
      // Place is gone or text has changed -> stay on nearest surviving place (this quest page) and show the passage!
      const near = nearestFallbackEl(root)
      if (near) near.scrollIntoView({ block: "nearest" })
      setGoneCite(c)
      req.resolve("reached")
    }

    rafId = requestAnimationFrame(() => attemptLocate(0))
    return () => {
      cancelled = true
      if (rafId !== undefined) cancelAnimationFrame(rafId)
      clearTimeout(timerId)
      clearTimeout(flashClear)
      stopRead?.()
      observer?.disconnect()
    }
  }, [activeCiteJump, effectiveQuestId])

  const jumpTo = useCallback((selector: string, openDetailsFirst?: boolean) => {
    if (openDetailsFirst) {
      setDetailsOpen(true)
      setVictoryMoreOpen(true)
    }
    requestAnimationFrame(() => {
      const root = mainRef.current
      const el = root ? pickVisibleElement(root, selector) : null
      el?.scrollIntoView({ behavior: "smooth", block: "start" })
    })
  }, [])

  const canAct = !guest && !locked && !!q

  useKeys(
    [
      {
        key: "d",
        label: "Toggle developer details",
        group: "Quest",
        run: () => {
          if (guest) return false
          setDetailsOpen(v => !v)
          if (q?.state === "delivered") setVictoryMoreOpen(true)
          feel("switch")
        },
      },
      {
        key: "p",
        label: "Toggle plan",
        group: "Quest",
        run: () => {
          if (q?.small || !q?.plan) return false
          setPlanOpen(v => !v)
          setPlanTouched(true)
          feel("switch")
        },
      },
      {
        key: "a",
        label: "Add a note to this quest",
        group: "Quest",
        run: () => {
          if (!canAct || !q) return false
          if (q.state === "asking" || q.state === "push?" || q.state === "stuck") {
            setComposerMode(m => (m === "change" ? null : "change"))
          } else if (busy(q) || q.state === "posted" || q.state === "paused") {
            setComposerMode(m => (m === "add" ? null : "add"))
          } else {
            return false
          }
          feel("open")
        },
      },
      {
        key: "Escape",
        label: "Close open panel or composer",
        group: "Quest",
        run: () => {
          if (composerMode) {
            setComposerMode(null)
            feel("close")
            return
          }
          if (selectedTaskId) {
            setSelectedTaskId(null)
            feel("close")
            return
          }
          return false
        },
      },
    ],
    !!q,
  )

  const computed = useMemo(() => {
    if (!q) return undefined
    const effectiveProject = locked && project ? { ...project, archived: project.archived ?? 1 } : project
    const glanceTasks = allTasks?.length
      ? (() => {
          const seen = new Set(tasks.map(t => t.id))
          return [...tasks, ...allTasks.filter(t => !seen.has(t.id))]
        })()
      : tasks
    const glance = providedGlance ?? questGlance(q, {
      tasks: glanceTasks,
      project: effectiveProject,
      quests: allQuests,
      leaders,
      servers,
      now: clockNow,
      guest: !!guest,
    })
    const status = say(q, tasks, {
      guest: !!guest,
      ask: project ? project.push === "ask" : undefined,
      live: !!project?.live,
      archived: !!locked,
      title: titleOf,
      now: clockNow,
    })
    const stepList = steps(q, tasks, clockNow)
    return { glance, status, stepList }
  }, [q, tasks, allTasks, allQuests, leaders, servers, project, locked, guest, titleOf, clockNow, providedGlance])

  const timeline = useMemo(
    () => q ? buildTimeline(q, tasks, leaders, users, hero) : { items: [], legacy: false, partial: false, undatedFound: [] },
    [q, tasks, leaders, users, hero],
  )

  const visibleNotes = useMemo(
    () => (guest || !q || !notes?.length ? [] : questNotes(notes, q.project, q.id)),
    [guest, q?.id, q?.project, notes],
  )

  const here = useMemo<PlaceScope | undefined>(
    () => q ? questScope(q) : undefined,
    [q?.project],
  )
  // Without it no link to an agent or to changes is drawn.
  const scope = inner ? here : undefined

  const knownThreads = useMemo(() => {
    if (!q) return new Map<string, string>()
    const m = new Map<string, string>()
    if (q.leader?.thread) m.set(q.leader.thread, hero ? `Leader ${hero.name}` : "Leader")
    if (q.short?.by?.thread) m.set(q.short.by.thread, q.round ? `Angel in round ${q.round}` : "Angel")
    if (q.judge?.thread) m.set(q.judge.thread, isShortCheck(q) ? "Short check" : q.round ? `Angel in round ${q.round}` : "Angel")
    for (const t of tasks) {
      if (t.run?.thread) m.set(t.run.thread, `Task ${t.n}`)
      if (t.check?.thread) m.set(t.check.thread, `Check of task ${t.n}`)
    }
    for (const a of agents ?? []) {
      if (a.thread && !m.has(a.thread)) m.set(a.thread, a.n !== undefined ? `Task ${a.n}` : a.role)
    }
    return m
  }, [q, tasks, hero?.name, agents])

  const knownThreadSet = useMemo(() => new Set(knownThreads.keys()), [knownThreads])

  const place = useMemo<PlaceFn | undefined>(() => {
    if (!q || !scope || guest) return undefined
    return makePlacer({
      scope,
      questId: q.id,
      view: "quest",
      files: changedFiles,
      threads: knownThreads,
    })
  }, [q?.id, scope, guest, changedFiles, knownThreads])

  // Missing quest state
  if (!q || !computed || !here) {
    return (
      <main ref={mainRef} className="gq-page" data-missing="">
        <div className="gq-scroll">
          <div className="gq-shell">
            <div className="gq-missing-head">
              <Button kind="quiet" size="sm" icon={<Glyph name="back" size={15} />} aria-label={backLabel} onClick={goBack}>
                {backShort}
              </Button>
              {scopeName && (
                <span className="gq-crumb">
                  {project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={18} />}
                  <span>{scopeName}</span>
                </span>
              )}
            </div>
            <div className="gq-missing-wrap">
              {goneCite && <CiteGoneBanner cite={goneCite} onClose={() => setGoneCite(undefined)} />}
              <Empty
                title="This quest is gone"
                text="It is not here any more. It may have been removed or belongs to another workspace."
                icon={<img src={mark} alt="" width={40} height={40} />}
                action={<Button kind="main" onClick={goBack}>{backLabel}</Button>}
              />
            </div>
          </div>
        </div>
      </main>
    )
  }

  const { glance, status, stepList } = computed
  const isLive = q.state === "delivered"
  const isGoLive = canAct && q.state === "push?" && !q.wants && can(q, "push")
  const goLiveMoves: Move[] = isGoLive
    ? [
        ...(glance.you?.moves.filter(m => m.id !== "stop") ?? [
          { id: "push", say: "Go live", tip: "Put the finished work live.", main: true },
        ]).map(m => ({ ...m, say: angelWords(m.say), tip: angelWords(m.tip) })),
        { id: "change", say: "Change something", tip: "Tell the Leader what to adjust." },
        ...(glance.you?.moves.filter(m => m.id === "stop") ?? [
          { id: "stop", say: "Stop", tip: "Stop without putting the finished work live.", asksFirst: true },
        ]).map(m => ({ ...m, say: angelWords(m.say), tip: angelWords(m.tip) })),
      ]
    : []
  // Live is LIT ARTERIAL RED ("run"), NEVER green! Gold ("you") ONLY when owner must act.
  const effectiveTone: Tone = glance.you ? "you" : isLive ? "run" : glance.tone
  const showFight = !isLive && shouldShowJudgeFight(q)
  const looseShots = otherShots(q, tasks)
  const showStandaloneShots = !isLive && !showFight && looseShots.length > 0

  const hasAsked = !!(q.goal || q.words?.length || q.media?.length)
  const hasPlan = !q.small && !!(q.plan && (q.plan.summary || q.plan.assumed?.length || q.plan.risks?.length || q.plan.tests?.length))
  const hasShortJudge = !!(q.short?.by && q.short.by.thread !== q.judge?.thread)
  const hasRuns = !!(q.leader || q.judge || hasShortJudge)
  const hasLearned = !!(q.learned && (q.learned.memory.length > 0 || q.learned.skills.length > 0))
  const hasTimeline = timeline.items.length > 0 || timeline.undatedFound.length > 0 || timeline.partial
  const hasNotes = visibleNotes.length > 0
  const canPickModels = !locked && q.state !== "delivered" && q.state !== "stopped"
  const hasDevDetails = !guest && !!(
    canPickModels || q.why || hasRuns || q.commit || hasLeftOver(q) || hasLearned || q.plan?.hard !== undefined || hasTimeline || hasNotes
  )

  const devChips = !guest ? buildDevChips(q, tasks, stepList, glance, project, clockNow) : []
  const questEta = eta(q, tasks, usualMap, { now: etaNow, live: !!project?.live, guest, archived: locked })

  const handleMove = (m: Move) => {
    if (!canAct) return
    if (m.id === "change") {
      setComposerMode(cur => (cur === "change" ? null : "change"))
      return
    }
    if (m.id === "say") {
      setComposerMode(cur => (cur === "add" ? null : "add"))
      return
    }
    if (m.id.startsWith("model:")) {
      const modelId = m.id.slice(6)
      if (tell("model", modelId)) pushToast(`Switched to ${m.say}.`, { tone: "run" })
      return
    }
    const text = status.act && status.act.what === m.id ? status.act.text : undefined
    if (tell(m.id, text)) {
      pushToast(`${m.say} sent.`, { tone: m.id === "stop" ? "bad" : "run" })
    }
  }

  const openDetails = () => {
    if (isLive) setVictoryMoreOpen(true)
    jumpTo('[data-target="details"]', true)
  }

  const handleTry = (t: TryTarget) => {
    if (!t.url && t.place) {
      pushToast(t.place, { tone: "run" })
    }
  }

  const selectPart = (taskId: string) => {
    const t = tasks.find(x => x.id === taskId)
    if (isLive) setVictoryMoreOpen(true)
    if (t?.state === "done" && !showDoneMap) setShowDoneMap(true)
    setSelectedTaskId(taskId)
    requestAnimationFrame(() => {
      const el = mainRef.current?.querySelector<HTMLElement>(`[data-task-id="${CSS.escape(taskId)}"]`)
      el?.scrollIntoView({ behavior: "smooth", block: "center" })
    })
  }

  const qBase = `Quest ${q.n}: ${snippet(q.title, 60)}`
  const beforeWork = [q.state, q.state === "paused" ? q.before : undefined].some(x => x === "posted" || x === "planning" || x === "asking")
  const markProof = locked ? undefined : (file: File) => attachMarked(q.project, { project: q.project }, file, {
    prefix: q.n !== undefined ? `About quest ${q.n}, "${q.title}": ` : `About "${q.title}": `,
    open: `w/${q.project}/chat`,
  })
  const proofSection = !lookOnly(tasks) && (!beforeWork || !!q.proofs?.length || !!q.asked?.length) && (
    <ProofList
      q={q}
      tasks={tasks}
      citeDisabled={citeDisabled}
      citeRevealSeq={proofRevealSeq}
      now={clockNow}
      initialOpenKeys={openProofKeys}
      outputs={proofOutputs}
      onMark={markProof}
    />
  )

  const planSection = hasPlan && q.plan && (
    <details
      className="gq-fold"
      data-target="plan"
      data-flash={flashed === "plan" || undefined}
      open={planOpen || undefined}
      onToggle={e => {
        const next = e.currentTarget.open
        if (next !== planOpen) {
          setPlanOpen(next)
          setPlanTouched(true)
          feel(next ? "open" : "close")
        }
      }}
    >
      <summary className="gq-fold-head">
        <span className="gq-fold-left">
          <Glyph name="down" size={14} className="gq-fold-chev" />
          <span className="gq-fold-title">Plan</span>
          {q.state === "asking" && canAct && status.needs && <Tag tone="you" shape="bolt">Review</Tag>}
        </span>
        {q.plan.hard !== undefined && <Hardness value={q.plan.hard} />}
      </summary>
      <div className="gq-fold-body">
        {q.plan.summary &&
          (normProse(q.plan.summary) !== normProse(glance.gets) ||
            (!q.plan.assumed?.length && !q.plan.risks?.length && !q.plan.tests?.length)) && (
          <div
            className="gq-plan-summary"
            {...questCiteAttr(q, { part: "plan", where: `${qBase}, plan`, disabled: citeDisabled })}
          >
            <Markdown text={q.plan.summary} place={place} />
          </div>
        )}
        {!!q.plan.assumed?.length && (
          <div className="gq-sub">
            <h3>Taken for granted</h3>
            <ul
              className="gq-list"
              {...questCiteAttr(q, { part: "plan", where: `${qBase}, plan`, disabled: citeDisabled })}
            >
              {q.plan.assumed.map((x, i) => <li key={i}><Markdown text={x} place={place} /></li>)}
            </ul>
          </div>
        )}
        {!!q.plan.risks?.length && (
          <div className="gq-sub">
            <h3>Risks</h3>
            <ul
              className="gq-list"
              {...questCiteAttr(q, { part: "plan", where: `${qBase}, plan`, disabled: citeDisabled })}
            >
              {q.plan.risks.map((x, i) => <li key={i}><Markdown text={x} place={place} /></li>)}
            </ul>
          </div>
        )}
        {!!q.plan.tests?.length && (
          <div className="gq-sub">
            <h3>Tests</h3>
            <ul
              className="gq-list"
              {...questCiteAttr(q, { part: "plan", where: `${qBase}, plan`, disabled: citeDisabled })}
            >
              {q.plan.tests.map((x, i) => <li key={i}><Markdown text={x} place={place} /></li>)}
            </ul>
          </div>
        )}
      </div>
    </details>
  )

  const askedCite = questCiteAttr(q, { part: "asked", where: `${qBase}, what was asked`, disabled: citeDisabled })
  const askedSection = hasAsked && (
    <Plate as="section" tone="calm" cut="md" className="gq-asked" aria-label="What was asked" data-target="asked">
      <div className="gq-sec-head">
        <h2>What was asked</h2>
      </div>
      {!!q.better?.length && (
        <div className="gq-sub" data-target="better">
          <h3>Improved</h3>
          {[...q.better].reverse().map(b => {
            const by = b.by && users.find(u => u.id === b.by)?.name
            return (
              <div key={`${b.at}`} className="gq-better">
                <FoldText text={b.text} limit={320} forceOpen={askedOpen} cite={askedCite} place={place} />
                <span className="gq-dim">{by ? `${by}: ` : ""}{b.from ? "" : <>“{b.words.length > 160 ? `${b.words.slice(0, 160).trimEnd()}…` : b.words}”</>}</span>
              </div>
            )
          })}
          <h3>The wish before</h3>
        </div>
      )}
      {q.goal && (
        <div className="gq-goal">
          <FoldText text={q.wish ?? q.goal} limit={320} forceOpen={askedOpen} cite={askedCite} place={place} />
        </div>
      )}
      {!!q.words?.length && (
        <div className="gq-sub">
          <h3>{q.may && !can(q, "go") ? "The words" : "Your words"}</h3>
          <FoldWords words={q.words} forceOpen={askedOpen} cite={askedCite} />
        </div>
      )}
      {!!q.media?.length && (
        <div className="gq-sub">
          <h3>Files</h3>
          <ul className="gq-media">
            {q.media.map(id => <li key={id}><Attachment id={id} media={media.find(x => x.id === id)} onMark={markProof} /></li>)}
          </ul>
        </div>
      )}
    </Plate>
  )

  const devDetailsSection = hasDevDetails && (
    <details
      className="gq-fold gq-dev-details"
      data-target="details"
      open={detailsOpen || undefined}
      onToggle={e => {
        const next = e.currentTarget.open
        if (next !== detailsOpen) {
          setDetailsOpen(next)
          feel(next ? "open" : "close")
        }
      }}
    >
      <summary className="gq-fold-head">
        <span className="gq-fold-left">
          <Glyph name="down" size={14} className="gq-fold-chev" />
          <span className="gq-fold-title">Developer details</span>
        </span>
        <kbd className="gk-kbd" aria-hidden="true">d</kbd>
      </summary>
      {detailsOpen && (
        <div className="gq-fold-body gq-dev-body">
          {q.why && (
            <div className="gq-dev-block" data-target="why" data-flash={flashed === "why" || undefined}>
              <h3>Raw reason</h3>
              <div
                className="gq-raw-why"
                {...questCiteAttr(q, { part: "why", where: `${qBase}, status`, disabled: citeDisabled })}
              >
                <Markdown text={q.why} place={place} />
              </div>
            </div>
          )}

          {hasRuns && (
            <div className="gq-dev-block" data-target="threads" data-flash={flashed === "threads" || undefined}>
              <h3>Agents & servers</h3>
              <ul className="gq-threads">
                {q.leader && (
                  <li>
                    <b>{hero ? `Leader (${hero.name})` : "Leader"}</b>
                    <span>on {q.leader.server}</span>
                    <RunElapsed run={q.leader} now={clockNow} />
                    {q.leader.model && <code className="gk-mono" title={q.leader.model}>{formatModel(q.leader.model)}</code>}
                    {q.leader.branch && <code className="gk-mono">{q.leader.branch}</code>}
                    {scope && q.leader.thread && <a className="agent-open" href={agentHref(scope, q.id, q.leader.thread)}>Open</a>}
                  </li>
                )}
                {hasShortJudge && q.short?.by && (
                  <li>
                    <b>Angel{q.round > 0 ? `, round ${q.round}` : ""}</b>
                    <span>on {q.short.by.server}</span>
                    <RunElapsed run={q.short.by} now={clockNow} />
                    {q.short.by.model && <code className="gk-mono" title={q.short.by.model}>{formatModel(q.short.by.model)}</code>}
                    {q.short.by.branch && <code className="gk-mono">{q.short.by.branch}</code>}
                    {scope && q.short.by.thread && <a className="agent-open" href={agentHref(scope, q.id, q.short.by.thread)}>Open</a>}
                  </li>
                )}
                {q.judge && (
                  <li>
                    <b>{isShortCheck(q) ? "Helper, short check" : `Angel${q.round > 0 ? `, round ${q.round}` : ""}`}</b>
                    <span>on {q.judge.server}</span>
                    <RunElapsed run={q.judge} now={clockNow} />
                    {q.judge.model && <code className="gk-mono" title={q.judge.model}>{formatModel(q.judge.model)}</code>}
                    {q.judge.branch && <code className="gk-mono">{q.judge.branch}</code>}
                    {scope && q.judge.thread && <a className="agent-open" href={agentHref(scope, q.id, q.judge.thread)}>Open</a>}
                  </li>
                )}
              </ul>
            </div>
          )}

          <QuestModels q={q} project={project} locked={locked} owner={!guest} />

          {q.commit && (
            <div className="gq-dev-block gq-commit-row" data-target="commit" data-flash={flashed === "commit" || undefined}>
              <h3>Commit</h3>
              {scope ? (
                <a className="qp-commit-link" href={changesHref(scope, q.id, "quest")}>
                  <code className="gk-mono gq-commit-sha">{q.commit}</code>
                </a>
              ) : (
                <code className="gk-mono gq-commit-sha">{q.commit}</code>
              )}
            </div>
          )}

          <CleanLeftOver q={q} guest={guest} citeDisabled={citeDisabled} scope={scope} knownThreads={knownThreadSet} />

          {hasLearned && q.learned && (
            <div className="gq-dev-block" data-target="learned" data-flash={flashed === "learned" || undefined}>
              <h3>What was learned</h3>
              {q.learned.memory.length > 0 && (
                <div className="gq-sub">
                  <h4>Memory</h4>
                  <ul
                    className="gq-list"
                    {...questCiteAttr(q, { part: "learned", where: `${qBase}, learned`, disabled: citeDisabled })}
                  >
                    {q.learned.memory.map((m, i) => <li key={i}><Markdown text={m} place={place} /></li>)}
                  </ul>
                </div>
              )}
              {q.learned.skills.length > 0 && (
                <div className="gq-sub">
                  <h4>Skills</h4>
                  <ul
                    className="gq-skills"
                    {...questCiteAttr(q, { part: "learned", where: `${qBase}, learned`, disabled: citeDisabled })}
                  >
                    {q.learned.skills.map((s, i) => (
                      <li key={i}>
                        <b>{s.name}</b>
                        <Markdown text={s.text} place={place} />
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}

          {q.plan?.hard !== undefined && (
            <div className="gq-dev-block gq-hard-row" data-target="hardness" data-flash={flashed === "hardness" || undefined}>
              <h3>Difficulty</h3>
              <Hardness value={q.plan.hard} />
            </div>
          )}

          {hasNotes && (
            <details
              className="gq-fold gq-notes-fold"
              data-target="notes"
              data-flash={flashed === "notes" || undefined}
              open={notesOpen || undefined}
              onToggle={e => {
                const next = e.currentTarget.open
                if (next !== notesOpen) {
                  setNotesOpen(next)
                  feel(next ? "open" : "close")
                }
              }}
            >
              <summary className="gq-fold-head">
                <span className="gq-fold-left">
                  <Glyph name="down" size={14} className="gq-fold-chev" />
                  <span className="gq-fold-title">Notes</span>
                </span>
                <span className="gq-sec-sub gk-num">{visibleNotes.length}</span>
              </summary>
              {notesOpen && (
                <div className="gq-fold-body">
                  <NotesList
                    entries={visibleNotes}
                    leaders={leaders}
                    quests={allQuests ?? [q]}
                    me={me}
                    chosen={parseNoteTarget(target)}
                    flashed={flashed?.startsWith("note:") ? flashed.slice(5) : undefined}
                    ariaLabel="Quest notes"
                  />
                </div>
              )}
            </details>
          )}

          {hasTimeline && (
            <div className="gq-dev-block" data-target="timeline" data-flash={flashed === "timeline" || undefined}>
              <div className="gq-sec-head">
                <h3>Timeline</h3>
                {timeline.legacy && <small className="gq-dim">From saved runs</small>}
              </div>
              {timeline.partial && <p className="gq-partial-note">{partialNote}</p>}
              {timeline.items.length > 0 && (
                <ol
                  className="gq-timeline"
                  {...questCiteAttr(q, { part: "timeline", where: `${qBase}, timeline`, disabled: citeDisabled })}
                >
                  {timeline.items.map((item, i) => {
                    const prev = timeline.items[i - 1]
                    const newDay = !prev || new Date(prev.at).toDateString() !== new Date(item.at).toDateString()
                    const delta = prev ? item.at - prev.at : 0
                    return (
                      <li key={item.key} className="gq-tl-item" data-kind={item.kind}>
                        {newDay && <p className="gq-tl-day"><span>{day(item.at)}</span></p>}
                        <div className="gq-tl-row">
                          <i className="gq-tl-dot" aria-hidden="true" />
                          <div className="gq-tl-body">
                            <p className="gq-tl-time gk-num">
                              <time dateTime={new Date(item.at).toISOString()}>{clock(item.at)}</time>
                              {delta >= 1000 && <span className="gq-tl-gap">+{span(delta)}</span>}
                              {item.server && <span className="gq-tl-srv">on {item.server}</span>}
                            </p>
                            <p className="gq-tl-what">{item.whyPlain && item.why ? `${item.text}:` : item.text}</p>
                            {item.plainWhy && <p className="gq-tl-plain">{item.plainWhy}</p>}
                            {item.why && (item.whyPlain
                              ? <p className="gq-tl-note">{item.why}</p>
                              : <div className="gq-tl-why"><Markdown text={item.why} place={place} /></div>)}
                          </div>
                        </div>
                      </li>
                    )
                  })}
                </ol>
              )}
              {timeline.legacy && timeline.undatedFound.length > 0 && (
                <div className="gq-sub">
                  <h4>Earlier Angel rounds</h4>
                  <ul
                    className="gq-list"
                    {...questCiteAttr(q, { part: "timeline", where: `${qBase}, timeline`, disabled: citeDisabled })}
                  >
                    {timeline.undatedFound.map((f, i) => <li key={i}><Markdown text={f} place={place} /></li>)}
                  </ul>
                </div>
              )}
            </div>
          )}
        </div>
      )}
    </details>
  )

  const switchTab = (next: QuestTab) => {
    setLocalTab(next)
    if (next === "quest") navigate(questHref(here!, q.id))
    else if (next === "agents") navigate(agentsHref(here!, q.id))
    else if (next === "changes") navigate(changesHref(here!, q.id, "quest"))
    else navigate(proofHref(here!, q.id))
  }

  const onTabKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    const idx = tabs.findIndex(t => t.id === activeTab)
    let nextIdx = -1
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length
    else if (e.key === "Home") nextIdx = 0
    else if (e.key === "End") nextIdx = tabs.length - 1
    if (nextIdx < 0) return
    e.preventDefault()
    const nextTab = tabs[nextIdx]!.id
    switchTab(nextTab)
    tabRefs.current[nextTab]?.focus()
  }

  const panelId = `${tabBaseId}-panel`
  const activeTabId = `${tabBaseId}-tab-${activeTab}`

  const tabsBar = !guest && (
    <div className="qp-tabs-bar">
      <div className="qp-tabs" role="tablist" aria-label="Quest sections" onKeyDown={onTabKeyDown}>
        {tabs.map(t => {
          const selected = activeTab === t.id
          return (
            <button
              key={t.id}
              ref={el => { tabRefs.current[t.id] = el }}
              type="button"
              role="tab"
              id={`${tabBaseId}-tab-${t.id}`}
              data-tab={t.id}
              aria-selected={selected}
              aria-controls={panelId}
              tabIndex={selected ? 0 : -1}
              onClick={() => switchTab(t.id)}
            >
              <span>{t.label}</span>
              {t.id === "changes" && questChanges && questChanges.files > 0 && (
                <ChangeCount added={questChanges.added} removed={questChanges.removed} />
              )}
            </button>
          )
        })}
      </div>
    </div>
  )

  const subHeader = (
    <header className="gq-live-nav">
      <Button kind="quiet" size="sm" icon={<Glyph name="back" size={15} />} aria-label={backLabel} onClick={goBack}>
        {backShort}
      </Button>
      <span className="gq-crumb">
        {project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={18} />}
        <span className="gq-crumb-text">
          {scopeName}{scopeName ? " · " : ""}#{q.n}
        </span>
      </span>
      <Tag tone={effectiveTone} size="sm" shape={effectiveTone === "bad" ? "repair" : effectiveTone === "you" ? "bolt" : "dot"}>
        {isLive ? (q.report ? "Answered" : project?.live ? "Live" : "Delivered") : angelWords(glance.state)}
      </Tag>
    </header>
  )

  // ========================================================================
  // NON-QUEST TABS: Agents, Changes, Proof (owner-only)
  // ========================================================================
  if (!guest && activeTab !== "quest") {
    const changesParsed = activeTab === "changes" ? parseChangesTarget(here!, q.id, target) : undefined
    const laterFindings = (q.findings ?? []).filter(f => f.weight === "later" && f.open)
    const checkedTasks = tasks.filter(t => !!t.checked || !!((t as TaskWithChecks).checks?.length))
    const hasPassedRound = rounds.some(r => r.verdict === "passed")
    const hasStandaloneEvidence = !!q.evidence?.length && !hasPassedRound && !shouldShowJudgeFight(q)
    const allShots = otherShots(q, tasks)
    const hasAnyProof = !!proofSection || shouldShowJudgeFight(q) || hasStandaloneEvidence || checkedTasks.length > 0 || laterFindings.length > 0 || allShots.length > 0

    return (
      <main
        ref={mainRef}
        className="gq-page"
        data-quest={q.id}
        data-state={q.state}
        data-tab={activeTab}
      >
        {tabsBar}
        <div className="gq-scroll">
          <div
            id={panelId}
            role="tabpanel"
            aria-labelledby={activeTabId}
            className="gq-shell"
            data-wide={activeTab === "changes" || undefined}
          >
            {subHeader}

            {locked && (
              <Plate tone="wait" cut="sm" className="gq-archived" role="status">
                <p>This workspace is archived. Nothing runs.</p>
                <Button kind="main" size="sm" onClick={onRestore ?? (() => order("project", { id: q.project, archived: false }))}>
                  Bring it back
                </Button>
              </Plate>
            )}

            {goneCite && <CiteGoneBanner cite={goneCite} onClose={() => setGoneCite(undefined)} />}

            {activeTab === "agents" && (
              <section
                className="qp-section qp-agents-tab"
                aria-label="Agents"
                data-target="threads"
                data-flash={flashed === "threads" || undefined}
              >
                <div className="qp-section-head">
                  <h1 ref={headingRef} tabIndex={-1}>Agents</h1>
                  <small>{q.title}</small>
                </div>
                <AgentList
                  questId={q.id}
                  agents={agents}
                  tasks={tasks}
                  hero={hero}
                  scope={scope}
                  now={clockNow}
                  loadAgents={loadAgents}
                />
              </section>
            )}

            {activeTab === "changes" && changesParsed && (
              <section className="qp-changes-tab" aria-label="Changes">
                <LazyChangesView
                  questId={q.id}
                  projectId={project?.id}
                  questN={q.n}
                  citeDisabled={citeDisabled}
                  view={changesParsed.view}
                  path={changesParsed.path}
                  line={changesParsed.line}
                  onPlace={(nextView, nextPath) => navigate(changesHref(here!, q.id, nextView, nextPath))}
                  now={clockNow}
                  load={changesLoad}
                  initial={changesInitial}
                />
              </section>
            )}

            {activeTab === "proof" && (
              <div className="qp-proof-tab">
                <h1 ref={headingRef} tabIndex={-1} className="gq-proof-heading">Proof · {q.title}</h1>

                {!hasAnyProof && (
                  <Plate tone="calm" cut="md" className="qp-proof-empty">
                    <p className="gq-dim">No proof yet. Checks, Angel rounds and pictures appear here as the quest runs.</p>
                  </Plate>
                )}

                {proofSection}

                {shouldShowJudgeFight(q) && (
                  <JudgeFight
                    q={q}
                    tasks={tasks}
                    project={project}
                    laterQuest={laterQuest}
                    laterHref={laterQuest ? `#${questPath(laterQuest)}` : undefined}
                    guest={guest}
                    canAct={canAct}
                    citeDisabled={citeDisabled}
                    citeOpen={fightCiteOpen}
                    flashed={flashed}
                    now={clockNow}
                    place={place}
                    scope={scope}
                    defaultProofOpen
                    tell={tell}
                    onSelectTask={taskId => {
                      setSelectedTaskId(taskId)
                      switchTab("quest")
                    }}
                    onTry={handleTry}
                  />
                )}

                {!shouldShowJudgeFight(q) && !!q.evidence?.length && (
                  <Plate
                    as="section"
                    tone="calm"
                    cut="md"
                    aria-label="What the Angel saw"
                    data-target="evidence"
                    data-flash={flashed === "evidence" || flashed === "result" || undefined}
                  >
                    <h2>What the Angel saw</h2>
                    <div
                      className="jf-proof-list"
                      {...questCiteAttr(q, { part: "evidence", where: `${qBase}, evidence of the Angel`, disabled: citeDisabled })}
                    >
                      {q.evidence.map((ev, i) => (
                        <ProofEntry key={i} text={ev} place={place} />
                      ))}
                    </div>
                  </Plate>
                )}

                {checkedTasks.length > 0 && (
                  <Plate
                    as="section"
                    tone="calm"
                    cut="md"
                    aria-label="Commands and checks"
                    data-target="checks"
                    data-flash={flashed === "checks" || undefined}
                  >
                    <h2>Commands and checks</h2>
                    <ol className="qp-proof-checks">
                      {checkedTasks.map(t => {
                        const tc = (t as TaskWithChecks).checks
                        return (
                          <li key={t.id} className="qp-proof-check">
                            <div className="qp-proof-check-head">
                              <b>Part {t.n}: {t.title}</b>
                              <div className="qp-proof-check-links">
                                {scope && t.check?.thread && <a className="agent-open" href={agentHref(scope, q.id, t.check.thread)}>Open the check</a>}
                                {scope && !t.check?.thread && t.run?.thread && <a className="agent-open" href={agentHref(scope, q.id, t.run.thread)}>Open</a>}
                              </div>
                            </div>
                            {t.checked && (
                              <div className="task-checked">
                                <ProofEntry text={t.checked} place={place} />
                              </div>
                            )}
                            {!!tc?.length && (
                              <ul className="qp-proof-cmds">
                                {tc.map((c, idx) => (
                                  <li key={idx} className="qp-proof-cmd">
                                    <div className="qp-proof-cmd-what"><Markdown text={c.what} place={place} /></div>
                                    {c.saw && <div className="qp-proof-cmd-saw"><Markdown text={c.saw} place={place} /></div>}
                                  </li>
                                ))}
                              </ul>
                            )}
                          </li>
                        )
                      })}
                    </ol>
                  </Plate>
                )}

                {!shouldShowJudgeFight(q) && laterFindings.length > 0 && (
                  <Plate
                    as="section"
                    tone="calm"
                    cut="md"
                    aria-label="Small things left"
                    data-target="later"
                    data-flash={flashed === "later" || undefined}
                  >
                    <h2>Small things left</h2>
                    <ul
                      className="gq-list"
                      {...questCiteAttr(q, { part: "later", where: `${qBase}, small things left`, disabled: citeDisabled })}
                    >
                      {laterFindings.map(f => <li key={f.n} data-finding={f.n}><Markdown text={f.text} place={place} /></li>)}
                    </ul>
                    {canAct && (q.state === "going" || q.state === "delivered") && q.laterQuest === undefined && (
                      <div className="gq-orders">
                        <Button kind="quiet" size="sm" onClick={() => tell("later")}>Make a quest of it</Button>
                      </div>
                    )}
                    {q.laterQuest !== undefined && (
                      <p className="gq-dim">
                        {laterQuest
                          ? <>Made into <a href={`#${questPath(laterQuest)}`}>Quest {q.laterQuest}</a>.</>
                          : <>Made into Quest {q.laterQuest}.</>}
                      </p>
                    )}
                  </Plate>
                )}

                {!shouldShowJudgeFight(q) && allShots.length > 0 && (
                  <Plate
                    as="section"
                    tone="calm"
                    cut="md"
                    aria-label="Pictures"
                    data-target="shots"
                    data-flash={flashed === "shots" || undefined}
                  >
                    <ProofShots shots={allShots} label="Pictures" />
                  </Plate>
                )}
              </div>
            )}
          </div>
        </div>

        <TipAnnouncer />
        <ToastStack />
        <KeysHelp />
      </main>
    )
  }

  // ========================================================================
  // VICTORY MODE (Live quest: lit arterial RED, zero table of 9 numbers!)
  // ========================================================================
  if (isLive) {
    return (
      <main
        ref={mainRef}
        className="gq-page gq-page-live"
        data-quest={q.id}
        data-state={q.state}
        data-tab={activeTab}
        data-guest={guest || undefined}
      >
        {tabsBar}
        <div className="gq-scroll">
          <div id={panelId} role={guest ? undefined : "tabpanel"} aria-labelledby={guest ? undefined : activeTabId} className="gq-shell gq-victory-shell">
            {locked && !guest && (
              <Plate tone="wait" cut="sm" className="gq-archived" role="status">
                <p>This workspace is archived. Nothing runs.</p>
                <Button kind="main" size="sm" onClick={onRestore ?? (() => order("project", { id: q.project, archived: false }))}>
                  Bring it back
                </Button>
              </Plate>
            )}

            {/* Single compact nav strip integrated above the lit Victory Hero */}
            <header className="gq-live-nav">
              <Button kind="quiet" size="sm" icon={<Glyph name="back" size={15} />} aria-label={backLabel} onClick={goBack}>
                {backShort}
              </Button>
              <span className="gq-crumb">
                {project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={18} />}
                <span className="gq-crumb-text">
                  {scopeName}{scopeName ? " · " : ""}#{q.n}
                </span>
              </span>
              <Tag tone="run" size="md" shape="bolt">
                {q.report ? "Answered" : project?.live ? "Live" : "Delivered"}
              </Tag>
            </header>

            {/* The best second of the day: quest sigil lit up, what is new, Try it, proof, small beaten Judge */}
            {goneCite && <CiteGoneBanner cite={goneCite} onClose={() => setGoneCite(undefined)} />}
            {q.report ? (
              <Plate as="section" tone="calm" cut="lg" className="gq-report">
                <h1
                  ref={headingRef}
                  tabIndex={-1}
                  className="gq-title"
                  {...questCiteAttr(q, { disabled: citeDisabled })}
                >
                  {q.title}
                </h1>
                {activeCiteJump && activeCiteJump.req.cite.quest === q.id && reportLookup === "loading" &&
                  <p role="status">Finding the passage…</p>}
                {activeCiteJump && activeCiteJump.req.cite.quest === q.id && reportLookup === "retry" &&
                  <div role="alert" className="report-body">Could not load the passage. <Button onClick={() => {
                    setReportLookup(undefined)
                    setActiveCiteJump({ ...activeCiteJump })
                  }}>Retry</Button></div>}
                <ReportView
                  quest={q.id}
                  folds={reportFolds.current}
                  report={q.report}
                  canAct={canAct}
                  tell={tell}
                  cite={questCiteAttr(q, { part: "report", where: `${qBase}, report`, disabled: citeDisabled })}
                  linkOf={n => {
                    const made = allQuests?.find(x => x.project === q.project && x.n === n)
                    return made && `#${questPath(made)}`
                  }}
                />
              </Plate>
            ) : <VictoryHero
              onMark={markProof}
              q={q}
              tasks={tasks}
              project={project}
             
              laterQuest={laterQuest}
              laterHref={laterQuest ? `#${questPath(laterQuest)}` : undefined}
              summary={q.built?.trim() || glance.gets}
              guest={guest}
              canAct={canAct}
              citeDisabled={citeDisabled}
              citeOpen={fightCiteOpen}
              flashed={flashed}
              now={clockNow}
              headingRef={headingRef}
              place={place}
              scope={scope}
              tell={tell}
              onTry={handleTry}
            />}

            <TakeBack key={q.id} q={q} live={!!project?.live} canAct={canAct} tell={tell} />

            {!q.report && proofSection}

            {/* Victory mode returns early without QuestOrders, so additions render once here. */}
            {isLive && !guest && <QuestAdditionsList additions={additions} />}

            {!guest && q.planFile && (
              <a className="gk-btn gq-plan-file" data-kind="quiet" data-size="md" href={folderHref(q.planFile)}>
                <Glyph name="file" size={14} />
                <span className="gk-btn-label">Plan in the folder</span>
              </a>
            )}

            {/* Quiet developer line (no 9-box table!) */}
            {!guest && <QuietDevLine chips={devChips} onOpen={openDetails} />}

            {/* Everything else cleanly folded */}
            <details
              className="gq-fold"
              open={victoryMoreOpen || undefined}
              onToggle={e => {
                const next = e.currentTarget.open
                if (next !== victoryMoreOpen) {
                  setVictoryMoreOpen(next)
                  feel(next ? "open" : "close")
                }
              }}
            >
              <summary className="gq-fold-head">
                <span className="gq-fold-left">
                  <Glyph name="down" size={14} className="gq-fold-chev" />
                  <span className="gq-fold-title">{q.small ? "Parts & history" : "Parts, plan & history"}</span>
                </span>
                {tasks.length > 0 && <span className="gq-sec-sub gk-num">{tasks.length} {tasks.length === 1 ? "part" : "parts"}</span>}
              </summary>
              {victoryMoreOpen && (
                <div className="gq-fold-body gq-victory-more">
                  {tasks.length > 0 && (
                    <PartsMap
                      onMark={markProof}
                      q={q}
                      tasks={tasks}
                      citeDisabled={citeDisabled}
                      guest={guest}
                      now={clockNow}
                      scope={scope}
                      place={place}
                      taskCounts={taskCounts}
                      selectedId={selectedTaskId}
                      onSelect={setSelectedTaskId}
                      showDoneMap={true}
                      onToggleDoneMap={() => {}}
                      flashedTaskId={flashed?.startsWith("task:") ? flashed.slice(5) : undefined}
                    />
                  )}
                  {planSection}
                  {askedSection}
                  <StepBreakdown stepList={stepList} questEta={questEta} guest={guest} />
                  {devDetailsSection}
                </div>
              )}
            </details>
          </div>
        </div>

        <TipAnnouncer />
        <ToastStack />
        <KeysHelp />
      </main>
    )
  }

  // ========================================================================
  // ACTIVE / WAITING / STUCK / ASKING MODE
  // 1440px: 3 balanced columns (zero empty holes!)
  // 390x844 phone: Unified head -> You -> Now -> Left -> Quiet dev line -> Quiet controls
  // ========================================================================

  const hasPulse = glance.now.length > 0 || glance.left.length > 0
  const hasBattlefield = showFight || tasks.length > 0 || !!proofSection

  return (
    <main
      ref={mainRef}
      className="gq-page"
      data-quest={q.id}
      data-state={q.state}
      data-tab={activeTab}
      data-needs={(canAct && status.needs) || undefined}
      data-guest={guest || undefined}
    >
      {tabsBar}
      <div className="gq-scroll">
        <div id={panelId} role={guest ? undefined : "tabpanel"} aria-labelledby={guest ? undefined : activeTabId} className="gq-shell">
          {locked && !guest && (
            <Plate tone="wait" cut="sm" className="gq-archived" role="status">
              <p>This workspace is archived. Nothing runs.</p>
              <Button kind="main" size="sm" onClick={onRestore ?? (() => order("project", { id: q.project, archived: false }))}>
                Bring it back
              </Button>
            </Plate>
          )}

          {goneCite && <CiteGoneBanner cite={goneCite} onClose={() => setGoneCite(undefined)} />}

          {/* 3-Column Strategy HUD at 1440px; single ordered first-sight flow on phone */}
          <div className="gq-board" data-has-battle={hasBattlefield || undefined}>
            {/* COLUMN 1: Unified Head + You + Open Plan (when asking) + Asked + Quiet Controls */}
            <div className="gq-col-identity">
              {/* Unified Top Bar + HUD Head (ONE place for Back, Sigil, State, single ETA) */}
              <Plate as="header" tone={effectiveTone} cut="lg" className="gq-hud">
                <div className="gq-head-bar">
                  <Button kind="quiet" size="sm" icon={<Glyph name="back" size={14} />} aria-label={backLabel} onClick={goBack}>
                    {backShort}
                  </Button>
                  <span className="gq-crumb">
                    {project && <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={16} />}
                    {scopeName && <span className="gq-crumb-text">{scopeName}</span>}
                    {scopeName && <span className="gq-crumb-sep" aria-hidden="true">·</span>}
                    <span className="gq-crumb-num gk-num">#{q.n}</span>
                  </span>
                  <div className="gq-head-status">
                    <Tag
                      tone={effectiveTone}
                      size="sm"
                      pulse={effectiveTone === "run"}
                      shape={effectiveTone === "bad" ? "repair" : effectiveTone === "you" ? "bolt" : "dot"}
                    >
                      {angelWords(glance.state)}
                    </Tag>
                  </div>
                </div>

                <div className="gq-hud-main">
                  <QuestSigilArt q={q} size={46} className="face" />
                  <div className="gq-hud-titles">
                    <h1
                      ref={headingRef}
                      tabIndex={-1}
                      className="gq-title"
                      {...questCiteAttr(q, { disabled: citeDisabled })}
                    >
                      {q.title}
                    </h1>
                    {!isGoLive && glance.gets && normProse(angelWords(glance.gets)) !== normProse(q.title) && (() => {
                      const getsText = angelWords(glance.gets)
                      const getsIsPlan = !!q.plan?.summary && normProse(getsText) === normProse(q.plan.summary)
                      const getsIsBuilt = !getsIsPlan && !!q.built && normProse(getsText) === normProse(q.built)
                      const getsCite = getsIsPlan
                        ? questCiteAttr(q, { part: "plan", where: `${qBase}, plan`, disabled: citeDisabled })
                        : getsIsBuilt
                          ? questCiteAttr(q, { part: "built", where: `${qBase}, what was built`, disabled: citeDisabled })
                          : questCiteAttr(q, { part: "asked", where: `${qBase}, what was asked`, disabled: citeDisabled })
                      return <p className="gq-gets" {...getsCite}>{getsText}</p>
                    })()}
                    {q.joined !== undefined && (() => {
                      const into = allQuests?.find(o => o.n === q.joined)
                      const text = `Joined with quest ${q.joined}, which does it now.`
                      return <p className="gq-gets">{into ? <a className="gq-joined" href={`#w/${into.project}/quest/${into.id}`}>{text}</a> : text}</p>
                    })()}
                  </div>
                </div>

                {(() => {
                  if (!glance.why) return null
                  const rawWhy = angelWords(glance.why)
                  const whyText = questEta ? rawWhy.replace(/,\s*which is live in [^.]+\.?$/i, ".") : rawWhy
                  if (canAct && glance.you) {
                    if (q.state === "asking") return null
                    const youNorm = normProse(angelWords(glance.you.text))
                    const whyNorm = normProse(whyText)
                    if (youNorm.includes(whyNorm) || whyNorm.includes(youNorm)) return null
                  }
                  return (
                    <p
                      className="gq-why-banner"
                      data-tone={effectiveTone}
                      {...questCiteAttr(q, { part: "why", where: `${qBase}, status`, disabled: citeDisabled })}
                    >
                      {whyText}
                    </p>
                  )
                })()}

                {questEta && <EtaLine eta={questEta} large />}

                {/* Single clean progress vein (no duplicate ring, no duplicate numbers or state sentence!) */}
                <div
                  className="gq-vein"
                  data-tone={effectiveTone}
                  data-way=""
                  role="progressbar"
                  aria-label="Quest progress"
                  aria-valuemin={0}
                  aria-valuemax={100}
                  aria-valuenow={Math.round(glance.progress * 100)}
                >
                  <span className="gq-vein-fill" style={{ transform: `scaleX(${Math.max(0.02, Math.min(1, glance.progress))})` }} />
                </div>
              </Plate>

              {q.undo && <TakeBack key={q.id} q={q} live={!!project?.live} canAct={canAct} tell={tell} />}

              {/* Gold You Plate — or GoLiveCard in state push? — above everything else when owner must act */}
              {isGoLive ? (
                <GoLiveCard
                  quest={q}
                  moves={goLiveMoves}
                  onMove={handleMove}
                  expandedMoveId={composerMode === "change" ? "change" : undefined}
                  composer={composerMode === "change" ? (
                    <form
                      className="gq-composer"
                      onSubmit={e => {
                        e.preventDefault()
                        const text = goLiveDraft.trim()
                        if (!text) return
                        if (tell("say", text)) {
                          const sorted = sortsThroughGod(q) && q.help?.state !== "asked" && !q.help?.question
                          if (sorted) handleSentAddition(hide(text).trim())
                          feel("send")
                          pushToast(sorted ? "Addition arrived, sorting now." : "Change sent to the Leader.", { tone: "run" })
                          setGoLiveDraft("")
                          setComposerMode(null)
                        }
                      }}
                    >
                      <textarea
                        className="gq-textarea"
                        name="text"
                        rows={3}
                        autoFocus
                        maxLength={8000}
                        value={goLiveDraft}
                        onChange={e => setGoLiveDraft(e.target.value)}
                        aria-label="What to change"
                        placeholder="What should be different?"
                        onKeyDown={e => {
                          if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                            e.preventDefault()
                            e.currentTarget.form?.requestSubmit()
                          } else if (e.key === "Escape") {
                            e.preventDefault()
                            e.stopPropagation()
                            setComposerMode(null)
                          }
                        }}
                      />
                      <div className="gq-composer-foot">
                        <Button type="submit" kind="main" size="sm" disabled={!goLiveDraft.trim()}>
                          Send
                        </Button>
                        <Button kind="quiet" size="sm" onClick={() => setComposerMode(null)}>
                          Cancel
                        </Button>
                      </div>
                    </form>
                  ) : undefined}
                />
              ) : canAct && glance.you ? (
                <You
                  text={angelWords(glance.you.text)}
                  moves={glance.you.moves.map(m => ({ ...m, say: angelWords(m.say), tip: angelWords(m.tip) }))}
                  onMove={handleMove}
                />
              ) : null}

              {/* When asking, open Plan sits immediately under You */}
              {q.state === "asking" && planSection}
              {q.state === "asking" && tasks.some(t => t.role !== "scout") && <PlanProofs q={q} tasks={tasks} citeDisabled={citeDisabled} />}

              {/* Desktop-only placement of Asked & folded Plan inside Column 1 so Col 1 is rich & balanced */}
              <div className="gq-desktop-only gq-col-stack">
                {(canAct || additions.length > 0) && (
                  <QuestOrders
                    q={q}
                    status={status}
                    youMoves={isGoLive ? goLiveMoves : glance.you?.moves}
                    tell={tell}
                    canAct={canAct}
                    composerMode={isGoLive ? null : composerMode}
                    onComposerMode={setComposerMode}
                    additions={additions}
                    onSentAddition={handleSentAddition}
                    draft={draft}
                    onDraft={setDraft}
                    shown={!narrow}
                  />
                )}
                {q.state !== "asking" && planSection}
                {askedSection}
              </div>
            </div>

            {/* COLUMN 2: Live Pulse (Now + Left) + Quiet Developer Line + Quiet Controls (phone) + Steps + Dev Details */}
            <div className="gq-col-pulse">
              {hasPulse && (
                <div className="gq-pulse-stack">
                  <QuestNow
                    items={glance.now}
                    hero={hero}
                    now={clockNow}
                    onSelect={d => {
                      const taskMatch = /^(?:task|check)-(\d+)$/.exec(d.key)
                      const task = taskMatch
                        ? tasks.find(t => t.n === Number(taskMatch[1]))
                        : tasks.find(t => t.id === d.key || `${t.id}-check` === d.key)
                      if (task) selectPart(task.id)
                      else if (d.kind === "judge" || d.key === "short-check") jumpTo('[data-target="rounds"]')
                      else jumpTo('[data-target="details"]', true)
                    }}
                  />
                  <QuestLeft
                    items={glance.left}
                    nowItems={glance.now}
                    nothingToDo={canAct && !glance.you}
                    onItem={l => {
                      const nMatch = /^(?:open|join)-(\d+)$/.exec(l.key)
                      const byN = nMatch ? tasks.find(t => t.n === Number(nMatch[1])) : undefined
                      if (byN) selectPart(byN.id)
                      else if (tasks.some(t => t.id === l.key)) selectPart(l.key)
                      else if (l.key.startsWith("finding-") || l.key === "step-judge" || l.key === "step-short") jumpTo('[data-target="rounds"]')
                      else if (l.key === "step-approve-plan") { setPlanOpen(true); jumpTo('[data-target="plan"]') }
                      else if (l.key === "open-more") jumpTo('[data-target="way"]')
                    }}
                  />
                </div>
              )}

              {/* Quiet frameless developer line (under Now & Left) */}
              {!guest && <QuietDevLine chips={devChips} onOpen={openDetails} />}

              {/* Phone-only controls row: at the END of the first screen (below Now, Left, and quiet dev line) */}
              {(canAct || additions.length > 0) && (
                <div className="gq-mobile-only">
                  <QuestOrders
                    q={q}
                    status={status}
                    youMoves={isGoLive ? goLiveMoves : glance.you?.moves}
                    tell={tell}
                    canAct={canAct}
                    composerMode={isGoLive ? null : composerMode}
                    onComposerMode={setComposerMode}
                    additions={additions}
                    onSentAddition={handleSentAddition}
                    draft={draft}
                    onDraft={setDraft}
                    shown={narrow}
                  />
                </div>
              )}

              {/* Desktop edge telemetry: Steps & Developer Details sit cleanly right in Column 2 */}
              <div className="gq-desktop-only gq-col-stack">
                <StepBreakdown stepList={stepList} questEta={questEta} guest={guest} />
                {showStandaloneShots && (
                  <Plate tone="calm" cut="md" className="gq-side-card">
                    <ProofShots shots={looseShots} label="Pictures" onMark={markProof} />
                  </Plate>
                )}
                {devDetailsSection}
              </div>
            </div>

            {/* COLUMN 3: The Battlefield (Judge's Fight & Parts Map) */}
            {hasBattlefield && (
              <div className="gq-col-battle">
                {showFight && (
                  <JudgeFight
                    onMark={markProof}
                    q={q}
                    tasks={tasks}
                    project={project}
                   
                    laterQuest={laterQuest}
                    laterHref={laterQuest ? `#${questPath(laterQuest)}` : undefined}
                    guest={guest}
                    canAct={canAct}
                    citeDisabled={citeDisabled}
                    citeOpen={fightCiteOpen}
                    flashed={flashed}
                    now={clockNow}
                    place={place}
                    scope={scope}
                    tell={tell}
                    onSelectTask={selectPart}
                    onTry={handleTry}
                  />
                )}

                {proofSection}

                {tasks.length > 0 && (
                  <PartsMap
                    onMark={markProof}
                    q={q}
                    tasks={tasks}
                    citeDisabled={citeDisabled}
                    guest={guest}
                    now={clockNow}
                    scope={scope}
                    place={place}
                    taskCounts={taskCounts}
                    selectedId={selectedTaskId}
                    onSelect={setSelectedTaskId}
                    showDoneMap={showDoneMap}
                    onToggleDoneMap={() => setShowDoneMap(v => !v)}
                    flashedTaskId={flashed?.startsWith("task:") ? flashed.slice(5) : undefined}
                  />
                )}
              </div>
            )}

            {/* Mobile-only lower stack (Plan, Asked, Steps, Pictures, Developer details) */}
            <div className="gq-mobile-only gq-col-stack">
              {q.state !== "asking" && planSection}
              {askedSection}
              <StepBreakdown stepList={stepList} questEta={questEta} guest={guest} />
              {showStandaloneShots && (
                <Plate tone="calm" cut="md" className="gq-side-card">
                  <ProofShots shots={looseShots} label="Pictures" onMark={markProof} />
                </Plate>
              )}
              {devDetailsSection}
            </div>
          </div>
        </div>
      </div>

      <TipAnnouncer />
      <ToastStack />
      <KeysHelp />
    </main>
  )
}

// Per-quest cache for quest-level changes summary (files + line counts) to avoid repeat Git reads across tab switches.
const questSummaryCache = new Map<string, { files: string[]; count: TaskChangeCount }>()

/** Connected drop-in QuestPage matching the app route props. */
export function QuestPage({ project, questId, target, backTo, backLabel, backShort }: {
  project?: Project
  questId: string
  target?: string
  backTo: string
  backLabel: string
  backShort: string
}) {
  const live = useLive()
  const role = useRole()
  const guest = role === "guest"
  const jumpSeq = useJumpSeq()
  const allTasks = useAllTasks()
  const q = live.quest.find(x => x.id === questId && x.project === project?.id)
  const locked = useProjectArchived(q?.project)
  const tasks = useTasks(questId)
  const hero = useLeader(q?.hero)
  const questProject = project ?? (q ? live.project.find(p => p.id === q.project) : undefined)

  const usualMap = useMemo(
    () => q && !guest ? usual(live.quest, allTasks, q.project, { live: !!questProject?.live }) : undefined,
    [q?.project, guest, live.quest, allTasks, questProject?.live],
  )

  const titleOf = useMemo(() => {
    if (!q) return undefined
    const byN = new Map(live.quest.filter(x => x.project === q.project && x.n !== undefined).map(x => [x.n!, x.title]))
    return (n: number) => byN.get(n)
  }, [q?.project, live.quest])

  const laterQuest = useMemo(() => {
    if (!q || q.laterQuest === undefined) return undefined
    return live.quest.find(x => x.project === q.project && x.n === q.laterQuest)
  }, [q?.project, q?.laterQuest, live.quest])

  const qNotes = useMemo(
    () => (q && !guest ? questNotes(live.tavern, q.project, q.id) : undefined),
    [live.tavern, q?.project, q?.id, guest],
  )

  const tell = useCallback(
    (what: string, text?: string) => (q && !guest ? order("quest", { id: q.id, what, text }) : false),
    [q?.id, guest],
  )

  const summaryKey = q && !guest && !q.may ? `${q.id}:${q.state}:${q.commit ?? ""}:${tasks.map(t => t.commit ?? "").join(",")}` : ""
  const [summaryInfo, setSummaryInfo] = useState<{ files: string[]; count: TaskChangeCount } | undefined>(() =>
    summaryKey ? questSummaryCache.get(summaryKey) : undefined,
  )

  const needsFilesForPlace = useMemo(() => !guest && q ? questHasLocalPaths(q, tasks) : false, [guest, q, tasks])
  const hasLikelyChanges = useMemo(
    () => !guest && !!(q && (q.commit || tasks.some(t => t.commit || t.run?.branch))),
    [guest, q, tasks],
  )

  useEffect(() => {
    if (guest || !q || !summaryKey) {
      setSummaryInfo(undefined)
      return
    }
    const cached = questSummaryCache.get(summaryKey)
    if (cached) {
      setSummaryInfo(cached)
      return
    }
    if (!needsFilesForPlace && !hasLikelyChanges) {
      setSummaryInfo(undefined)
      return
    }
    const ac = new AbortController()
    fetch(`/changes/${encodeURIComponent(q.id)}/quest`, { signal: ac.signal, credentials: "same-origin", cache: "no-store" })
      .then(async res => {
        if (!res.ok || ac.signal.aborted) return
        const data = await res.json() as { files?: { path: string }[]; total?: number; added?: number; removed?: number }
        if (ac.signal.aborted) return
        const paths = Array.isArray(data.files) ? data.files.map(f => f.path) : []
        const info = {
          files: paths,
          count: {
            files: typeof data.total === "number" ? data.total : paths.length,
            added: typeof data.added === "number" ? data.added : 0,
            removed: typeof data.removed === "number" ? data.removed : 0,
          },
        }
        questSummaryCache.set(summaryKey, info)
        setSummaryInfo(info)
      })
      .catch(() => {})
    return () => ac.abort()
  }, [guest, q?.id, summaryKey, needsFilesForPlace, hasLikelyChanges])

  return <>
    <QuestPageView
      q={q}
      questId={questId}
      tasks={tasks}
      quests={live.quest}
      allTasks={allTasks}
      messages={live.message}
      servers={live.server}
      hero={hero}
      project={questProject}
     
      leaders={live.leader}
      users={live.user}
      media={live.media}
      notes={qNotes}
      me={guest ? undefined : live.me}
      usualMap={usualMap}
      titleOf={titleOf}
      laterQuest={laterQuest}
      locked={locked}
      guest={guest}
      backTo={backTo}
      backLabel={backLabel}
      backShort={backShort}
      target={target}
      jumpSeq={jumpSeq}
      tell={tell}
      onGo={go}
      changedFiles={needsFilesForPlace ? summaryInfo?.files : undefined}
      questChanges={summaryInfo?.count}
    />
    <style>{fightCss}</style>
  </>
}

export { formatMs, questGlance }
