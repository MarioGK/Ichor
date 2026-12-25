/**
 * "Since you left" card on top of All Gods.
 * Lists quests that went live since the owner's last "Got it" mark:
 * quest sigil, one plain sentence of what is new, God name + #number,
 * and a "Try it" link when q.look is non-empty and a safe URL exists.
 */
import { useEffect, useMemo, useState } from "react"
import { NEWS_KEY } from "../../reply.ts"
import { isOwner } from "../../rights.ts"
import type { Project, Quest, Task } from "../../types.ts"
import { feel } from "../effects/feel.ts"
import { order, useMark, type State } from "../live.ts"
import { chatMark } from "../seen.ts"
import { questGlance } from "./glance.ts"
import { Button, SigilFrame, type QuestGlance } from "./kit.tsx"
import { liveTryTarget } from "./try.ts"
import "./news.css"

const MAX_COLLAPSED = 5

/** Replaces user-facing "Judge"/"Judging" copy with "Angel" / "With the Angel" (code & data keys stay). */
export function angelWords(text: string): string {
  if (!/judg/i.test(text)) return text
  return text
    .replace(/\bJudging\b/g, "With the Angel")
    .replace(/\bjudging\b/g, "with the Angel")
    .replace(/\bJudge,\s*round\s+(\d+)/g, "With the Angel, round $1")
    .replace(/\bJudged\b/g, "Checked by the Angel")
    .replace(/\bjudged\b/g, "checked by the Angel")
    .replace(/\bA [Jj]udge\b/g, "An Angel")
    .replace(/\ba [Jj]udge\b/g, "an Angel")
    .replace(/\b[Jj]udge\b/g, "Angel")
}

/**
 * Pure selector for quests shown in "Since you left":
 * delivered, no report (answers do not go live), workspace exists & is not archived,
 * (ended ?? at) > mark, sorted newest first. Without a mark returns empty.
 */
export function pickNewsQuests(
  quests: readonly Quest[],
  projects: readonly Project[],
  mark: number | undefined,
): Quest[] {
  if (mark === undefined || !Number.isFinite(mark)) return []
  const activeProjects = new Set<string>()
  for (const p of projects) {
    if (!p.archived) activeProjects.add(p.id)
  }
  const picked: Quest[] = []
  for (const q of quests) {
    if (q.state !== "delivered") continue
    if (q.report) continue
    if (!activeProjects.has(q.project)) continue
    const at = q.ended ?? q.at
    if (!Number.isFinite(at) || !(at > mark)) continue
    picked.push(q)
  }
  picked.sort((a, b) => (b.ended ?? b.at) - (a.ended ?? a.at) || b.n - a.n || a.id.localeCompare(b.id))
  return picked
}

/** Highest end timestamp among the quests shown in the card (used for "Got it"). */
export function newestNewsAt(quests: readonly Quest[]): number {
  let newest = 0
  for (const q of quests) {
    const at = q.ended ?? q.at
    if (Number.isFinite(at) && at > newest) newest = at
  }
  return newest
}

/** Safe external URL for "Try it": shown only when q.look is non-empty and yields a safe link. */
export function newsTryUrl(q: Quest, project?: Project): string | undefined {
  if (!q.look?.trim()) return undefined
  return liveTryTarget(q, project).url
}

export type SinceYouLeftProps = {
  live: State
  tasks: readonly Task[]
  now: number
  /** When true (e.g. SSR or fixture harness), read mark from `live.me` / `live.user` instead of live store. */
  fromPropLive?: boolean
  onOpenQuest: (quest: QuestGlance, projectId: string) => void
  onGotIt?: (at: number) => boolean
}

export function SinceYouLeft({
  live,
  tasks,
  now,
  fromPropLive = false,
  onOpenQuest,
  onGotIt,
}: SinceYouLeftProps) {
  const storeMark = useMark(NEWS_KEY)
  const mark = fromPropLive ? chatMark(live.me, live.user, NEWS_KEY) : storeMark
  const [expanded, setExpanded] = useState(false)

  const notOwner = !isOwner(live.me)
  const projectById = useMemo(() => new Map(live.project.map(p => [p.id, p])), [live.project])

  const items = useMemo(
    () => (notOwner ? [] : pickNewsQuests(live.quest, live.project, mark)),
    [notOwner, live.quest, live.project, mark],
  )

  useEffect(() => {
    if (items.length <= MAX_COLLAPSED && expanded) setExpanded(false)
  }, [items.length, expanded])

  const visible = useMemo(
    () => (expanded ? items : items.slice(0, MAX_COLLAPSED)),
    [items, expanded],
  )

  const tasksByQuest = useMemo(() => {
    if (!visible.length) return new Map<string, Task[]>()
    const wanted = new Set(visible.map(q => q.id))
    const map = new Map<string, Task[]>()
    for (const t of tasks) {
      if (!wanted.has(t.quest)) continue
      let arr = map.get(t.quest)
      if (!arr) map.set(t.quest, arr = [])
      arr.push(t)
    }
    return map
  }, [tasks, visible])

  const rows = useMemo(
    () =>
      visible.map(q => {
        const project = projectById.get(q.project)!
        const glance = questGlance(q, {
          tasks: tasksByQuest.get(q.id) ?? [],
          project,
          quests: live.quest,
          leaders: live.leader,
          servers: live.server,
          now,
        })
        return {
          quest: q,
          project,
          glance,
          sentence: angelWords(glance.gets),
          tryUrl: newsTryUrl(q, project),
        }
      }),
    [visible, projectById, tasksByQuest, live.quest, live.leader, live.server, now],
  )

  if (notOwner || !items.length) return null

  const newestAt = newestNewsAt(items)
  const hasMore = items.length > MAX_COLLAPSED

  const handleGotIt = (el: HTMLElement) => {
    feel("press", { el })
    if (onGotIt) onGotIt(newestAt)
    else order("news", { at: newestAt })
  }

  return (
    <section
      className="nw-card"
      data-news="true"
      data-expanded={expanded || undefined}
      aria-label="Since you left"
    >
      <div className="nw-head">
        <div className="nw-head-left">
          <h2 className="nw-title">Since you left</h2>
          <span className="nw-count" aria-label={`${items.length} new`}>{items.length}</span>
        </div>
        <Button
          kind="main"
          className="nw-got"
          onClick={e => handleGotIt(e.currentTarget)}
        >
          Got it
        </Button>
      </div>

      <ul className="nw-list">
        {rows.map(({ quest, project, glance, sentence, tryUrl }) => (
          <li key={quest.id} className="nw-row" data-news-quest={quest.id}>
            <button
              type="button"
              className="nw-row-main"
              onClick={e => {
                feel("open", { el: e.currentTarget })
                onOpenQuest(glance, project.id)
              }}
            >
              <SigilFrame
                kind="quest"
                tone="done"
                size={32}
                quest={{
                  id: quest.id,
                  n: quest.n,
                  title: quest.title,
                  sigil: quest.plan?.sigil,
                  sigilState: "live",
                }}
              />
              <span className="nw-row-body">
                <span className="nw-row-gets">{sentence}</span>
                <span className="nw-row-meta">
                  <span className="nw-row-god">{project.name}</span>
                  <span aria-hidden="true">·</span>
                  <span className="nw-row-num">#{quest.n}</span>
                </span>
              </span>
            </button>
            {tryUrl && (
              <a
                className="nw-try"
                href={tryUrl}
                target="_blank"
                rel="noreferrer"
                onClick={e => feel("send", { el: e.currentTarget })}
              >
                Try it
              </a>
            )}
          </li>
        ))}
      </ul>

      {hasMore && (
        <div className="nw-foot">
          <button
            type="button"
            className="nw-more"
            aria-expanded={expanded}
            onClick={e => {
              feel("switch", { el: e.currentTarget })
              setExpanded(v => !v)
            }}
          >
            {expanded ? "Show fewer" : `Show all ${items.length}`}
          </button>
        </div>
      )}
    </section>
  )
}
