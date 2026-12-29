/** Sculptural being avatar, live Now/Left pulse rows, and quiet developer telemetry line. */
import { memo, useMemo } from "react"
import { clockSay } from "../../../clock.ts"
import { isMultiRepoQuest } from "../../../repos.ts"
import type { QuestStep } from "../../../status.ts"
import type { Leader, Project, Quest, Task } from "../../../types.ts"
import { agentsLabel, counts } from "../../counts.ts"
import { feel } from "../../effects/feel.ts"
import { taskModel } from "../../promises.tsx"
import { StitchMark, svgDataUrl } from "../fight.tsx"
import { formatMs, formatSince, Glyph, Tip, useThemeMode } from "../kit.tsx"
import { useBeing } from "../art.tsx"
import { beingSvg, type BeingState } from "../sigil/being.ts"
import type { SigilTone } from "../sigil/icons.ts"
import { judge } from "../sigil/world.ts"
import type { Doing, Line, QuestGlance } from "../types.ts"
import { questRepoEntries } from "../repo-ui.ts"
import { angelWords, humanDuration, humanModel } from "./helpers.ts"

const BeingAvatar = memo(function BeingAvatar({
  who,
  sigil,
  wearer,
  kind,
  level = 1,
  size = 34,
}: {
  who: string
  sigil?: number
  wearer?: string
  kind: Doing["kind"]
  level?: number
  size?: number
}) {
  const theme = useThemeMode()
  const sigilTone: SigilTone = theme === "light" ? "light" : "dark"
  const seed: string | number = sigil ?? who
  const packReady = useBeing(kind === "judge" ? undefined : seed)

  const svg = useMemo(() => {
    if (kind === "judge") {
      return judge("fighting", { size, tone: sigilTone })
    }
    const state: BeingState = kind === "checker" ? "fighting" : "working"
    return beingSvg(seed, level, state, { wearer, size, theme: theme === "light" ? "light" : "dark" })
  }, [seed, wearer, kind, level, size, theme, sigilTone, packReady])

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

/** Now keys carry the saved task ID. Left uses the part number instead. */
export function doingTask(d: Doing, tasks: readonly Task[]) {
  const id = /^(?:task|check|ichor)-(.+)$/.exec(d.key)?.[1]
  return id ? tasks.find(t => t.id === id) : undefined
}

/** Custom Now section: uses sculptural beings/Angel face, never doubles "Angel Angel" or "Tester Builder". */
export const QuestNow = memo(function QuestNow({
  items,
  hero,
  now,
  actionFor,
}: {
  items: readonly Doing[]
  hero?: Leader
  now: number
  actionFor: (d: Doing) => (() => void) | undefined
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
          const lv = d.level ?? (hero && d.who === hero.name ? hero.level : 1)
          const tip = [d.model && `Model: ${d.model}`, d.server && `Server: ${d.server}`].filter(Boolean).join(" · ")
          const body = (
            <>
              <BeingAvatar who={d.who} sigil={d.sigil} wearer={d.wearer} kind={d.kind} level={lv} size={34} />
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
          const select = actionFor(d)
          const row = select ? (
            <button
              key={d.key}
              type="button"
              className="gq-now-row"
              onClick={e => {
                feel("open", { el: e.currentTarget })
                select()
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
export const QuestLeft = memo(function QuestLeft({
  items,
  nowItems,
  tasks,
  actionFor,
  nothingToDo,
}: {
  nothingToDo?: boolean
  items: readonly Line[]
  nowItems: readonly Doing[]
  tasks: readonly Task[]
  actionFor: (key: string) => (() => void) | undefined
}) {
  // Drop lines that merely repeat what Now is already showing right above
  const nowTexts = nowItems.map(d => d.does.toLowerCase())
  const nowTaskNums = new Set<number>()
  for (const d of nowItems) {
    const task = doingTask(d, tasks)
    if (task) nowTaskNums.add(task.n)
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
          const select = actionFor(l.key)
          const el = select ? (
            <button
              key={l.key}
              type="button"
              className="gq-line"
              data-state={l.state}
              onClick={e => {
                feel("tick", { el: e.currentTarget })
                select()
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

export type DevChip = { key: string; label: string; tip: string }

/** Builds one quiet, human-readable developer line without boxed shouty cards or "P5m B4h58m" letter soup. */
export function buildDevChips(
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
  chips.push({ key: "clock", label: clockSay(q), tip: "The 60-minute budget pauses while waiting for you or when a prerequisite blocks all work." })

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

  // Repositories (when a quest spans multiple repos or targets an extra repo)
  const repoEntries = !q.may && project && isMultiRepoQuest(project, tasks, q) ? questRepoEntries(project, q, tasks) : []
  if (repoEntries.length > 0) {
    chips.push({
      key: "repos",
      label: repoEntries.length === 1 ? repoEntries[0]!.repo.name : `${repoEntries.length} repos`,
      tip: repoEntries.map(e => `${e.repo.name} (${e.branch ?? e.repo.branch})`).join(" · "),
    })
  }

  // Commit (when present)
  const repoCommits = repoEntries.filter(e => e.commit)
  if (repoCommits.length > 1) {
    chips.push({
      key: "commit",
      label: `${repoCommits.length} commits`,
      tip: repoCommits.map(e => `${e.repo.name}: ${e.commit!.slice(0, 7)}`).join(" · "),
    })
  } else if (q.commit || repoCommits[0]?.commit) {
    const sha = q.commit ?? repoCommits[0]!.commit!
    chips.push({
      key: "commit",
      label: `commit ${sha.slice(0, 7)}`,
      tip: `Commit ${sha}`,
    })
  }

  // Human duration of active/main step ("built 4 h 58", "planned 5 min", "tried 10 min")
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

export const QuietDevLine = memo(function QuietDevLine({ chips }: { chips: readonly DevChip[] }) {
  if (!chips.length) return null
  return (
    <span className="gq-dev-strip">
      {chips.map((c, idx) => (
        <span key={c.key} className="gq-dev-chip" title={c.tip}>
          {c.label}
          {idx < chips.length - 1 && <span className="gq-dev-dot" aria-hidden="true"> ·</span>}
        </span>
      ))}
    </span>
  )
})
