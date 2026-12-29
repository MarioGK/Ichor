import type { ReactNode } from "react"
import type { Need } from "../../../needs.ts"
import type { Status } from "../../../status.ts"
import type { Message, Project, Quest, Task } from "../../../types.ts"
import { feel } from "../../effects/feel.ts"
import { go, questPath } from "../../ui.tsx"
import { deliveryLabel } from "../delivery.ts"
import { Button, CountUp, formatMs, Glyph } from "../kit.tsx"
import { QuestArt } from "./art.tsx"
import { OlderLoadNote } from "../history-older.tsx"
import { ChainPlate } from "./chain-plate.tsx"
import type { WaitChainGroup } from "./model.ts"
import { SuggestionCardView } from "./suggestion.tsx"

export function BoardNeedRow({
  need,
  projectName,
  onGo,
}: {
  need: Need
  projectName?: string
  onGo?: (to: string) => void
}) {
  const hash = need.url.indexOf("#")
  const routePath = hash >= 0 ? need.url.slice(hash + 1) : need.url.replace(/^\/+/, "")
  const prefix = projectName ? `${projectName}: ` : ""
  const title = prefix && need.title.startsWith(prefix) ? need.title.slice(prefix.length) : need.title
  const actionLabel = need.kind === "question" ? "Answer" : "Open"
  const open = () => {
    feel("open")
    if (onGo) onGo(routePath)
    else go(routePath)
  }

  return (
    <article
      className="gb-row gb-need-item"
      data-row="you"
      data-needs="true"
      data-need={need.key}
      data-need-kind={need.kind}
    >
      <Button full className="gb-need-open" feelKind={false} onClick={open}>
        <span className="gb-art-svg" aria-hidden="true" style={{ width: 32, height: 32, color: "var(--silver)" }}>
          <Glyph name="bolt" size={18} />
        </span>

        <span className="gb-row-main">
          <span className="gb-row-head">
            <span className="gb-row-title">{title}</span>
          </span>
          {need.body && <span className="gb-row-why">{need.body}</span>}
        </span>
        <span className="gb-need-label">{actionLabel}</span>
      </Button>
    </article>
  )
}

export function NeedsSection({
  youTitle,
  guest,
  quests,
  otherNeeds,
  projectById,
  projectName,
  onGo,
  rowNode,
}: {
  youTitle: string
  guest?: boolean
  quests: readonly Quest[]
  otherNeeds: readonly Need[]
  projectById: ReadonlyMap<string, Project>
  projectName?: string
  onGo?: (to: string) => void
  rowNode: (q: Quest) => ReactNode
}) {
  if (!quests.length && !otherNeeds.length) return null
  return (
    <section className="gb-section" aria-label={youTitle}>
      <div className="gb-section-head">
        <h2 className="gb-section-title group-head" data-group="you" data-needs={!guest || undefined}>
          <span>{youTitle}</span>
          <span className="gb-ftab-n" data-tone="you">{quests.length + otherNeeds.length}</span>
        </h2>
      </div>
      <div className="gb-rows">
        {quests.map(q => rowNode(q))}
        {otherNeeds.map(n => (
          <BoardNeedRow key={n.key} need={n} projectName={n.project ? projectById.get(n.project)?.name : projectName} onGo={onGo} />
        ))}
      </div>
    </section>
  )
}

export function SuggestionsSection({
  suggestions,
  projectById,
  connected,
  onSuggest,
}: {
  suggestions: readonly Message[]
  projectById: ReadonlyMap<string, Project>
  connected: boolean
  onSuggest?: (id: string, what: "do" | "no") => boolean
}) {
  if (!suggestions.length) return null
  return (
    <section className="gb-section" aria-label="Suggestions">
      <div className="gb-section-head">
        <h2 className="gb-section-title group-head" data-group="suggestions">
          <span>Suggestions</span>
          <span className="gb-ftab-n">{suggestions.length}</span>
        </h2>
      </div>
      <div className="gb-rows">
        {suggestions.map(m => (
          <SuggestionCardView key={m.id} m={m} project={projectById.get(m.project)} connected={connected} compact onAct={onSuggest} />
        ))}
      </div>
    </section>
  )
}

export function RunningSection({
  quests,
  rowNode,
}: {
  quests: readonly Quest[]
  rowNode: (q: Quest) => ReactNode
}) {
  if (!quests.length) return null
  return (
    <section className="gb-section" aria-label="Running">
      <div className="gb-section-head">
        <h2 className="gb-section-title group-head" data-group="run">
          <span>Running</span>
          <span className="gb-ftab-n" data-tone="run"><CountUp value={quests.length} /></span>
        </h2>
      </div>
      <div className="gb-rows" data-cols={quests.length >= 2 ? "2" : undefined}>
        {quests.map(q => rowNode(q))}
      </div>
    </section>
  )
}

export function WaitingSection({
  waitGroups,
  waitCount,
  allQuests,
  tasksByQuest,
  statusById,
  projectById,
  activeFirst,
  owner,
  locked,
  chosen,
  selectedId,
  forceExpand,
  tell,
  onSelect,
  rowNode,
}: {
  waitGroups: readonly WaitChainGroup[]
  waitCount: number
  allQuests: readonly Quest[]
  tasksByQuest: ReadonlyMap<string, Task[]>
  statusById: ReadonlyMap<string, Status>
  projectById: ReadonlyMap<string, Project>
  activeFirst?: Quest
  owner: boolean
  locked?: boolean
  chosen: string
  selectedId?: string
  forceExpand: boolean
  tell: (id: string, what: string, text?: string) => boolean
  onSelect: (id: string) => void
  rowNode: (q: Quest) => ReactNode
}) {
  if (!waitGroups.length) return null
  return (
    <section className="gb-section" aria-label="Waiting">
      <div className="gb-section-head">
        <h2 className="gb-section-title group-head" data-group="wait">
          <span>Waiting</span>
          <span className="gb-ftab-n"><CountUp value={waitCount} /></span>
        </h2>
      </div>
      <div className="gb-rows">
        {waitGroups.map(item =>
          item.kind === "chain" ? (
            <ChainPlate
              key={item.key}
              chain={item}
              allQuests={allQuests}
              tasksByQuest={tasksByQuest}
              statusById={statusById}
              projectById={projectById}
              activeFirst={activeFirst}
              owner={owner}
              locked={locked}
              chosen={chosen}
              selectedId={selectedId}
              forceExpand={forceExpand}
              tell={tell}
              onSelect={q => onSelect(q.id)}
            />
          ) : rowNode(item.quest),
        )}
      </div>
    </section>
  )
}

export function LiveTodaySection({
  todayWins,
  projectById,
  owner,
  chosen,
  selectedId,
  justLiveIds,
  onSelect,
}: {
  todayWins: readonly Quest[]
  projectById: ReadonlyMap<string, Project>
  owner: boolean
  chosen: string
  selectedId?: string
  justLiveIds: ReadonlyMap<string, number>
  onSelect: (id: string) => void
}) {
  if (!todayWins.length) return null
  const label = (q: Quest) => deliveryLabel(q, projectById.get(q.project)?.live)
  const allLive = todayWins.every(q => label(q) === "Live")
  const heading = allLive ? "Live today" : "Delivered today"
  return (
    <section className="gb-section" aria-label={heading}>
      <div className="gb-section-head">
        <h2 className="gb-section-title" data-group={allLive ? "live" : "done"}>
          <span>{heading}</span>
          <span className="gb-ftab-n" data-tone="done"><CountUp value={todayWins.length} /></span>
        </h2>
      </div>
      <div className="gb-wins-row">
        {todayWins.map(q => {
          const href = `#${questPath(q)}`
          const dur = q.ended && q.at ? formatMs(Math.max(0, q.ended - q.at)) : undefined
          const isSel = q.id === selectedId || q.id === chosen
          const result = label(q)
          const justLive = result === "Live" && justLiveIds.has(q.id)
          const inner = (
            <>
              <QuestArt q={q} live={projectById.get(q.project)?.live} size={26} />
              <div className="gb-win-body">
                <div className="gb-win-top">
                  <span>#{q.n} · {result}</span>
                  {owner && dur && <span>{dur}</span>}
                </div>
                <span className="gb-win-title">{q.title}</span>
              </div>
            </>
          )
          return owner ? (
            <a
              key={q.id}
              href={href}
              className="gb-win-item"
              data-quest={q.id}
              data-state={q.state}
              data-group="done"
              data-live={result === "Live" || undefined}
              data-selected={isSel || undefined}
              data-just-live={justLive || undefined}
              onClick={() => onSelect(q.id)}
            >
              {inner}
            </a>
          ) : (
            <div
              key={q.id}
              className="gb-win-item"
              data-quest={q.id}
              data-state={q.state}
              data-group="done"
              data-live={result === "Live" || undefined}
              data-just-live={justLive || undefined}
            >
              {inner}
            </div>
          )
        })}
      </div>
    </section>
  )
}

export function OlderDoneSection({
  olderDone,
  hasTodayWins,
  effectiveDoneOpen,
  visibleOlderDone,
  hiddenOlderDone,
  moreOnServer = 0,
  loadingMore = false,
  loadError,
  onToggle,
  onShowAll,
  onLoadMore,
  rowNode,
}: {
  olderDone: readonly Quest[]
  hasTodayWins: boolean
  effectiveDoneOpen: boolean
  visibleOlderDone: readonly Quest[]
  hiddenOlderDone: number
  moreOnServer?: number
  loadingMore?: boolean
  loadError?: string
  onToggle?: (next: boolean, el: HTMLElement) => void
  onShowAll: () => void
  onLoadMore?: () => void
  rowNode: (q: Quest) => ReactNode
}) {
  if (!olderDone.length && moreOnServer <= 0) return null
  const totalCount = olderDone.length + moreOnServer
  return (
    <section className="gb-section" aria-label="Done">
      {onToggle ? (
        <button
          type="button"
          className="gb-done-toggle group-head done-toggle"
          data-group="done"
          aria-expanded={effectiveDoneOpen}
          onClick={e => onToggle(!effectiveDoneOpen, e.currentTarget)}
        >
          <span className="gb-done-left">
            <Glyph name="check" size={14} />
            <span>{hasTodayWins ? "Older done" : "Done"}</span>
            <span className="gb-ftab-n done-count">{totalCount}</span>
          </span>
          <Glyph name="down" size={14} className="gb-done-chev" />
        </button>
      ) : hasTodayWins && (
        <h2 className="gb-section-title">Older done</h2>
      )}
      {effectiveDoneOpen && (
        <div className="gb-rows">
          {visibleOlderDone.map(q => rowNode(q))}
          {hiddenOlderDone > 0 && (
            <Button kind="quiet" size="sm" className="show-older" onClick={onShowAll}>
              Show {hiddenOlderDone} older
            </Button>
          )}
          {hiddenOlderDone === 0 && moreOnServer > 0 && onLoadMore && (
            <>
              <OlderLoadNote why={loadError} subject="quests" />
              <Button kind="quiet" size="sm" className="show-older" disabled={loadingMore} onClick={onLoadMore}>
                {loadingMore ? "Loading older…" : loadError ? `Try again (${moreOnServer} more)` : `Load older quests (${moreOnServer} more)`}
              </Button>
            </>
          )}
        </div>
      )}
    </section>
  )
}
