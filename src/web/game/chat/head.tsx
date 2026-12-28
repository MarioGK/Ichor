/**
 * GOD HEAD — One compact row on phone, developer details in Sheet on tap.
 */
import { Fragment, memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import { isMultiRepo, projectRepos } from "../../../repos.ts"
import { eta, usual, type QuestEta, type Usual } from "../../../status.ts"
import type { Leader, Message as MessageDoc, Project, Quest, Routine, Run, Settings, Task, User } from "../../../types.ts"
import { counts, formatCountLine, needsLabel, type ScopeCounts } from "../../counts.ts"
import { feel } from "../../effects/feel.ts"
import { ChatModels } from "../../model-places.tsx"
import { shortModel } from "../../promises.tsx"
import { Icon, WorkspaceLogo } from "../../ui.tsx"
import {
  Button,
  Glyph,
  pushToast,
  Sheet,
  SigilFrame,
  Stats,
  Tag,
  Tip,
  useSlowClock,
  type GodGlance,
  type Stat,
  type Tone,
} from "../kit.tsx"
import { copyRepoText, repoBrowseUrl, repoSummaryTip, safeLiveUrl, shortRepoUrl } from "../repo-ui.ts"
import { serverSummary } from "./helpers.ts"

export type GodHeadMember = { id: string; name: string; here?: boolean; isMe?: boolean }

export type GodHeadProps = {
  project?: Project
  gods: Project[]
  projects?: Project[]
  members?: GodHeadMember[]
  quests: Quest[]
  tasks?: Task[]
  messages?: MessageDoc[]
  users?: User[]
  leaders?: Leader[]
  routines?: Routine[]
  settings?: Settings
  countsScope?: ScopeCounts
  usualMap?: Usual
  thinking: { project: Project; run: Run }[]
  /** Deprecated: counts come from src/web/counts.ts. Kept optional only for caller compatibility. */
  waiting?: number
  guest?: boolean
  archived?: boolean
  glance?: GodGlance
  onBack: () => void
  onBoard: () => void
  /** Opens Plan first for this workspace. */
  onPlan?: () => void
  /** Jumps to outstanding decisions in this workspace or opens Decisions. */
  onDecisions?: () => void
  onSettings?: () => void
  onSelectStat?: (stat: Stat) => void
  /** Buttons at the end, instead of the settings button. */
  actions?: ReactNode
  now?: number
}

export const GodHead = memo(function GodHead({
  project,
  gods,
  projects: allProjectsProp,
  members = [],
  quests,
  tasks = [],
  messages,
  users,
  leaders,
  routines,
  settings,
  countsScope,
  usualMap,
  thinking,
  guest = false,
  archived = false,
  onBack,
  onBoard,
  onPlan,
  onDecisions,
  onSettings,
  onSelectStat,
  actions,
  now: overrideNow,
}: GodHeadProps) {
  const [infoOpen, setInfoOpen] = useState(false)
  const [copiedRepo, setCopiedRepo] = useState<string | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => { if (copyTimerRef.current) clearTimeout(copyTimerRef.current) }, [])
  const etaNow = useSlowClock(overrideNow)
  const title = project?.name ?? "Ichor"
  const activeRun = thinking[0]?.run
  const shared = members.length > 1
  const workspaceRepos = useMemo(
    () => (!guest && project?.url ? projectRepos(project) : []),
    [guest, project],
  )
  const multiRepo = !guest && isMultiRepo(project)

  const scope = useMemo<ScopeCounts>(() => {
    if (countsScope) return countsScope
    const projects = allProjectsProp ?? (gods.length ? gods : (project ? [project] : []))
    const c = counts({
      projects,
      quests,
      tasks,
      messages,
      users,
      leaders,
      routines,
      settings,
      guest,
      now: overrideNow,
    })
    return project ? c.forProject(project.id) : c.all
  }, [countsScope, allProjectsProp, gods, project, quests, tasks, messages, users, leaders, routines, settings, guest, overrideNow])

  const resolvedUsual = useMemo<Usual | undefined>(() => {
    if (usualMap) return usualMap
    if (guest || archived || !project) return undefined
    return usual(quests, tasks, project.id, { live: !!project.live })
  }, [usualMap, guest, archived, project, quests, tasks])

  const nextEta = useMemo<QuestEta | undefined>(() => {
    if (guest || archived || !scope.runningQuests.length) return undefined
    let best: QuestEta | undefined
    const byProj = new Map<string, Usual>()
    for (const q of scope.runningQuests) {
      const p = q.project === project?.id ? project : gods.find(g => g.id === q.project)
      let u = q.project === project?.id ? resolvedUsual : byProj.get(q.project)
      if (!u) {
        u = usual(quests, tasks, q.project, { live: !!p?.live })
        byProj.set(q.project, u)
      }
      const est = eta(q, tasks, u, { now: etaNow, live: !!p?.live, guest, archived })
      if (est?.known && est.short && (!best || est.middle < best.middle)) best = est
    }
    return best
  }, [guest, archived, scope.runningQuests, project, gods, resolvedUsual, quests, tasks, etaNow])

  const runningCount = scope.running
  const waitingCount = scope.waiting
  const needsCount = guest || archived ? 0 : scope.needsYou
  const headTone: Tone = archived
    ? "wait"
    : needsCount > 0
      ? "you"
      : thinking.length > 0 || runningCount > 0
        ? "run"
        : "calm"

  // Who else has this chat open. It stands beside the name, since the line below speaks of the work as soon as there is some.
  const others = members.filter(m => m.here && !m.isMe)
  const hereText = others.length ? `${others.map(m => m.name).join(", ")} ${others.length === 1 ? "is" : "are"} here too` : ""

  const reading = !archived && thinking.length ? (shared ? "The God is reading" : "Reading your note") : ""
  const separator = " · "
  const countLine = archived ? "" : formatCountLine({ ...scope, needsYou: needsCount }, { sep: separator })
  const tones: Tone[] = []
  if (needsCount) tones.push("you")
  if (runningCount) tones.push("run")
  if (waitingCount) tones.push("wait")
  const nextLive = tones.length === 1 && runningCount > 0 ? nextEta?.short : undefined
  const summaryLine = archived ? "Archived"
    : nextLive ? `${countLine}, next live in ${nextLive}`
    : countLine || reading || (others.length === 1 ? `${others[0]!.name} is here too`
      : others.length ? `${others.length} others are here` : "Ready")
  const mixed = !archived && tones.length > 1
  const wideLine = mixed || !!nextLive
  const lineTone = archived || mixed ? undefined : tones[0] ?? (reading ? "run" : undefined)

  // Developer numbers (inline on desktop, in Sheet on phone tap; hidden for guests).
  const devChips = useMemo(() => {
    if (guest) return []
    const primary = project ?? gods[0]
    const srv = serverSummary(primary, activeRun)

    const modelRaw = activeRun?.model || primary?.models?.god || ""
    const modelShort = modelRaw ? shortModel(modelRaw) : "Default"
    const chips: (Stat & { mono?: boolean; action?: () => void })[] = [
      {
        key: "model",
        name: "Model",
        value: modelShort,
        tip: modelRaw ? `God model: ${modelRaw}.` : "Default workspace model.",
        tone: "calm",
        mono: true,
        action: onSettings,
      },
      {
        key: "server",
        name: "Server",
        value: srv.label,
        tip: srv.tip,
        tone: activeRun ? "run" : "calm",
        mono: true,
        action: onSettings,
      },
      ...(multiRepo ? [{
        key: "repos",
        name: "Repos",
        value: String(workspaceRepos.length),
        tip: `${workspaceRepos.length} repositories: ${repoSummaryTip(project)}. Tap to inspect.`,
        tone: "calm" as Tone,
        action: () => setInfoOpen(true),
      }] : []),
      {
        key: "running",
        name: "Running",
        value: String(runningCount),
        tip: runningCount > 0 ? `${runningCount} ${runningCount === 1 ? "quest" : "quests"} running.` : "No quests running.",
        tone: runningCount > 0 ? "run" : "calm",
        action: onBoard,
      },
      {
        key: "waiting",
        name: "Waiting",
        value: String(waitingCount),
        tip: waitingCount > 0 ? `${waitingCount} ${waitingCount === 1 ? "quest" : "quests"} waiting.` : "No quests waiting.",
        tone: waitingCount > 0 ? "wait" : "calm",
        action: onBoard,
      },
      {
        key: "needs",
        name: "Needs you",
        value: String(needsCount),
        tip: needsCount > 0 ? `${needsLabel(needsCount)}.` : "Nothing needs you.",
        tone: needsCount > 0 ? "you" : "calm",
        action: onBoard,
      },
    ]
    if (nextEta?.short) {
      chips.push({
        key: "eta",
        name: "ETA",
        value: nextEta.short,
        tip: nextEta.text,
        tone: "run",
        action: onBoard,
      })
    }
    return chips
  }, [guest, project, gods, activeRun, nextEta, runningCount, waitingCount, needsCount, onSettings, onBoard, multiRepo, workspaceRepos.length])

  const logoId = project?.logo?.show?.id
  const canOpenSheet = !guest
  const godBeingLevel = useMemo(
    () => Math.min(5, Math.max(1, Math.floor(quests.filter(q => q.state === "delivered").length / 10) + 1)),
    [quests],
  )
  const godBeingState = thinking.length > 0 || runningCount > 0 ? "working" : "resting"

  return (
    <>
      <header className="gchat-head" data-tone={headTone} data-wide={wideLine || undefined}>
        <button
          type="button"
          className="gchat-icon-btn gchat-back"
          aria-label="All Gods"
          onClick={e => {
            feel("close", { el: e.currentTarget })
            onBack()
          }}
        >
          <Glyph name="back" size={16} />
        </button>

        <button
          type="button"
          className="gchat-head-id"
          disabled={!canOpenSheet}
          aria-haspopup={canOpenSheet ? "dialog" : undefined}
          aria-expanded={canOpenSheet ? infoOpen : undefined}
          aria-label={`${title}, ${summaryLine}${reading && countLine ? `, ${reading}` : ""}${hereText && !summaryLine.includes(" here") ? `, ${hereText}` : ""}${canOpenSheet ? ". Tap for details" : ""}`}
          onClick={e => {
            if (!canOpenSheet) return
            feel("open", { el: e.currentTarget })
            setInfoOpen(true)
          }}
        >
          <span className="gchat-head-tile">
            {project && logoId ? (
              <WorkspaceLogo projectId={project.id} logoId={logoId} size={34} surface="plate" />
            ) : (
              <SigilFrame
                kind="leader"
                being={project?.name ?? "ichor"}
                beingState={godBeingState}
                level={godBeingLevel}
                tone={godBeingState === "working" ? "run" : "calm"}
                size={34}
                active={thinking.length > 0 || runningCount > 0}
              />
            )}
          </span>

          <span className="gchat-head-who">
            <span className="gchat-head-title-row">
              <h1 className="gchat-head-title">{title}</h1>
              {canOpenSheet && <Glyph name="down" size={12} className="gchat-head-chev" />}
              {hereText && <span className="gchat-here" title={hereText}>
                {others.slice(0, 2).map(m => <span key={m.id} className="gchat-here-one"><b aria-hidden="true">{[...m.name][0]?.toUpperCase()}</b><span>{m.name.split(/\s+/)[0]}</span></span>)}
                {others.length > 2 && <span className="gchat-here-more">+{others.length - 2}</span>}
              </span>}
            </span>
            <span className="gchat-head-line" data-tone={lineTone}>
              {mixed ? countLine.split(separator).map((label, i) => (
                <Fragment key={tones[i]}>{i > 0 && separator}<span data-tone={tones[i]}>{label}</span></Fragment>
              )) : summaryLine}
            </span>
          </span>
        </button>

        {!guest && <ChatModels project={project} gods={gods} archived={archived} />}

        {!guest && devChips.length > 0 && (
          <div className="gchat-devbar" role="group" aria-label="God status numbers">
            {devChips.map(c => (
              <Tip key={c.key} text={c.tip} title={c.name} tone={c.tone}>
                <button
                  type="button"
                  className="gchat-hud-chip"
                  data-tone={c.tone}
                  data-mono={c.mono || undefined}
                  data-key={c.key}
                  onClick={e => {
                    feel("open", { el: e.currentTarget })
                    if (c.key === "repos") setInfoOpen(true)
                    else if (onSelectStat) onSelectStat(c)
                    else c.action?.()
                  }}
                >
                  <span className="gchat-hud-chip-k">{c.name}</span>
                  <span className="gchat-hud-chip-v">{c.value}</span>
                </button>
              </Tip>
            ))}
          </div>
        )}

        <div className="gchat-head-actions">
          {onPlan && !guest && !archived && (
            <button
              type="button"
              className="gchat-icon-btn gchat-plan"
              aria-label="Plan first"
              onClick={e => {
                feel("open", { el: e.currentTarget })
                onPlan()
              }}
            >
              <Glyph name="plan" size={16} />
              <span>Plan first</span>
            </button>
          )}
          {onDecisions && !guest && (
            <button
              type="button"
              className="gchat-icon-btn gchat-decisions"
              data-you={needsCount > 0 || undefined}
              aria-label={needsCount > 0 ? `Decisions, ${needsLabel(needsCount)}` : "Decisions"}
              onClick={e => {
                feel("open", { el: e.currentTarget })
                onDecisions()
              }}
            >
              <Icon name="inbox" size={16} />
              <span className="gchat-decisions-label">Decisions</span>
              {needsCount > 0 && <b className="count">{needsCount}</b>}
            </button>
          )}
          <button
            type="button"
            className="gchat-icon-btn gchat-board"
            data-you={needsCount > 0 || undefined}
            onClick={e => {
              feel("open", { el: e.currentTarget })
              onBoard()
            }}
          >
            <Icon name="quests" size={16} />
            <span>Quests</span>
            {needsCount > 0 && <b className="count">{needsCount}</b>}
          </button>

          {actions ?? (!guest && onSettings && (
            <button
              type="button"
              className="gchat-icon-btn"
              aria-label="Settings of the workspace"
              title="Workspace settings"
              onClick={e => {
                feel("open", { el: e.currentTarget })
                onSettings()
              }}
            >
              <Icon name="tune" size={16} />
            </button>
          ))}
        </div>
      </header>

      <Sheet
        open={infoOpen}
        onClose={() => setInfoOpen(false)}
        title={title}
        subtitle={summaryLine}
        tone={headTone}
        footer={
          !guest && (onSettings || onPlan || onDecisions) ? (
            <div className="gchat-qcard-actions">
              {onPlan && !archived && (
                <Button kind="quiet" onClick={() => { setInfoOpen(false); onPlan() }}>Plan first</Button>
              )}
              <Button kind="quiet" onClick={() => { setInfoOpen(false); onBoard() }}>Quests</Button>
              {onDecisions && (
                <Button kind={needsCount > 0 ? "you" : "quiet"} onClick={() => { setInfoOpen(false); onDecisions() }}>
                  {needsCount > 0 ? `Decisions (${needsCount})` : "Decisions"}
                </Button>
              )}
              {onSettings && (
                <Button kind="quiet" onClick={() => { setInfoOpen(false); onSettings() }}>Settings</Button>
              )}
            </div>
          ) : undefined
        }
      >
        <div className="gchat-sheet-section">
          {!guest && devChips.length > 0 && (
            <Stats
              items={devChips.filter(c => c.key !== "repos")}
              label="God status numbers"
              onSelect={s => {
                setInfoOpen(false)
                if (onSelectStat) onSelectStat(s)
                else devChips.find(c => c.key === s.key)?.action?.()
              }}
            />
          )}
          {shared && (
            <div className="gchat-members" aria-label="People">
              {members.map(m => (
                <span key={m.id} className="gchat-member" data-here={m.here || undefined}>
                  <span className="gchat-member-dot" aria-hidden="true" />
                  <span>{m.isMe ? "You" : m.name}</span>
                </span>
              ))}
            </div>
          )}
          {!guest && workspaceRepos.length > 0 && (
            <section className="gchat-repos" aria-label="Repositories">
              <div className="gchat-repos-head">
                <span className="gchat-repos-title">
                  <Icon name="repo" size={14} />
                  <span>{workspaceRepos.length === 1 ? "Repository" : `Repositories (${workspaceRepos.length})`}</span>
                </span>
                {onSettings && (
                  <Button
                    kind="quiet"
                    size="sm"
                    onClick={() => {
                      setInfoOpen(false)
                      onSettings()
                    }}
                  >
                    Manage
                  </Button>
                )}
              </div>
              <ul className="gchat-repos-list" role="list">
                {workspaceRepos.map(r => {
                  const browse = repoBrowseUrl(r.url)
                  const liveHref = safeLiveUrl(r.live)
                  const copyKey = r.primary ? "primary" : r.id
                  return (
                    <li key={copyKey} className="gchat-repo-card" data-primary={r.primary || undefined}>
                      <div className="gchat-repo-top">
                        <span className="gchat-repo-name">{r.name}</span>
                        <span className="gchat-repo-tags">
                          {workspaceRepos.length > 1 && r.primary && <Tag tone="calm">Primary</Tag>}
                          <Tag tone="calm"><Icon name="branch" size={11} /> {r.branch}</Tag>
                        </span>
                      </div>
                      <div className="gchat-repo-sub">
                        <span className="gchat-repo-url">{shortRepoUrl(r.url)}</span>
                        <span className="gchat-repo-acts">
                          <Button
                            kind="quiet"
                            size="sm"
                            aria-label={`Copy ${r.name} URL`}
                            icon={<Icon name={copiedRepo === copyKey ? "check" : "copy"} size={13} />}
                            onClick={() => {
                              void copyRepoText(r.url).then(ok => {
                                if (!ok) return
                                setCopiedRepo(copyKey)
                                pushToast(`Copied ${r.name} URL`, { tone: "calm" })
                                if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
                                copyTimerRef.current = setTimeout(() => setCopiedRepo(null), 1600)
                              })
                            }}
                          >
                            {copiedRepo === copyKey ? "Copied" : "Copy"}
                          </Button>
                          {browse && (
                            <a
                              className="gchat-repo-ext"
                              href={browse}
                              target="_blank"
                              rel="noreferrer"
                              aria-label={`Open ${r.name} in a new tab`}
                            >
                              <Icon name="out" size={13} />
                              <span>Open</span>
                            </a>
                          )}
                        </span>
                      </div>
                      {liveHref && (
                        <a className="gchat-repo-live" href={liveHref} target="_blank" rel="noreferrer">
                          <span>Live: {liveHref.replace(/^https?:\/\//i, "")}</span>
                          <Icon name="out" size={12} />
                        </a>
                      )}
                    </li>
                  )
                })}
              </ul>
            </section>
          )}
        </div>
      </Sheet>
    </>
  )
})
