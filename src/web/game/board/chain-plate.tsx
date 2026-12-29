/**
 * Dependency chain plate ("8 wait for Quest 11") for the forged Quest Board.
 */
import { memo, useMemo, useState } from "react"
import { badge, canBeFirst, needsYou, type Status } from "../../../status.ts"
import type { Project, Quest, Task } from "../../../types.ts"
import { busy, Icon, questPath } from "../../ui.tsx"
import { Button, FirstMark, Tag, type Tone } from "../kit.tsx"
import { angelWords, QuestArt } from "./art.tsx"
import { isFirstActive, isMovedUpActive, type WaitChainGroup } from "./model.ts"

const CHAIN_PREVIEW = 3

export const ChainPlate = memo(function ChainPlate({
  chain,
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
}: {
  chain: Extract<WaitChainGroup, { kind: "chain" }>
  allQuests: readonly Quest[]
  tasksByQuest: ReadonlyMap<string, Task[]>
  statusById: ReadonlyMap<string, Status>
  projectById?: ReadonlyMap<string, Project>
  activeFirst?: Quest
  owner: boolean
  locked?: boolean
  chosen: string
  selectedId?: string
  forceExpand?: boolean
  tell: (id: string, what: string, text?: string) => boolean
  onSelect?: (q: Quest) => void
}) {
  const containsFocus = chain.quests.some(q => q.id === chosen || q.id === selectedId)
  const [expanded, setExpanded] = useState(() => !!(forceExpand || containsFocus))
  const isOpen = expanded || forceExpand || containsFocus
  const priorityCount = owner
    ? chain.quests.filter(q => {
        const qLocked = !!(locked || projectById?.get(q.project)?.archived)
        const canAct = owner && !qLocked
        return isFirstActive(q, canAct, activeFirst, allQuests) || isMovedUpActive(q, canAct, activeFirst, allQuests)
      }).length
    : 0
  const previewCount = Math.max(CHAIN_PREVIEW, priorityCount)
  const shown = isOpen ? chain.quests : chain.quests.slice(0, previewCount)
  const hiddenCount = Math.max(0, chain.quests.length - shown.length)
  const bq = chain.blockerQuest
  const blockerHref = owner && bq ? `#${questPath(bq)}` : undefined
  const blockerTone: Tone = bq
    ? needsYou(bq)
      ? "you"
      : bq.state === "stuck"
        ? !owner ? "bad" : bq.help?.state === "looking" ? "run" : bq.help?.state === "waiting" ? "wait" : "bad"
        : busy(bq)
          ? "run"
          : "wait"
    : "wait"

  const chainSet = useMemo(() => new Set([chain.blockerN, ...chain.extraBlockers]), [chain.blockerN, chain.extraBlockers])

  return (
    <section className="gb-chain" data-chain={chain.blockerN}>
      <div className="gb-chain-head">
        {bq && <QuestArt q={bq} live={projectById?.get(bq.project)?.live} size={28} />}
        <div className="gb-chain-main">
          <div className="gb-chain-title">
            <Icon name="queue" size={14} />
            <span>
              <strong className="gk-num">{chain.quests.length}</strong> wait for Quest {chain.blockerN}
            </span>
            {bq && (
              <Tag tone={blockerTone} pulse={blockerTone === "run"}>
                {angelWords(badge(bq, { guest: !owner }))}
              </Tag>
            )}
          </div>
          {(bq || chain.extraBlockers.length > 0) && (
            <p className="gb-chain-blocker">
              {bq && (blockerHref ? <a href={blockerHref}>{bq.title}</a> : <span>{bq.title}</span>)}
              {chain.extraBlockers.length > 0 && (
                <span>
                  {bq ? " · " : ""}Also behind {chain.extraBlockers.slice(0, 4).map(n => `#${n}`).join(", ")}
                  {chain.extraBlockers.length > 4 ? ` +${chain.extraBlockers.length - 4}` : ""}
                </span>
              )}
            </p>
          )}
        </div>
        {chain.quests.length > previewCount && (
          <Button
            kind="quiet"
            size="sm"
            aria-expanded={isOpen}
            onClick={() => setExpanded(v => !v)}
          >
            {isOpen ? "Collapse" : `Show all ${chain.quests.length}`}
          </Button>
        )}
      </div>

      <div className="gb-chain-list">
        {shown.map(q => {
          const href = `#${questPath(q)}`
          const isSel = q.id === selectedId || q.id === chosen
          const qLocked = !!(locked || projectById?.get(q.project)?.archived)
          const qCanAct = owner && !qLocked
          const isFirst = isFirstActive(q, qCanAct, activeFirst, allQuests)
          const isMovedUp = isMovedUpActive(q, qCanAct, activeFirst, allQuests)
          const qTasks = tasksByQuest.get(q.id) ?? []
          const effectiveQ = (q.first && !isFirst) || (q.firstFor !== undefined && !isMovedUp)
            ? { ...q, first: undefined, firstFor: undefined }
            : q
          const canFirst = qCanAct && canBeFirst(effectiveQ, qTasks, { guest: !owner, archived: qLocked })
          const st = statusById.get(q.id)
          const extraForRow = (q.behind ?? []).filter(n => !chainSet.has(n))
          return (
            <div
              key={q.id}
              className="gb-wait-row"
              data-quest={q.id}
              data-state={q.state}
              data-group="wait"
              data-first={isFirst || undefined}
              data-moved-up={isMovedUp || undefined}
              data-selected={isSel || undefined}
              onClick={e => {
                if ((e.target as Element)?.closest("button, a")) return
                onSelect?.(q)
              }}
            >
              <div className="gb-wait-row-body">
                <div className="gb-wait-row-title">
                  <span className="gb-qnum">#{q.n}</span>
                  {isFirst && <FirstMark />}
                  {owner ? <a href={href}>{q.title}</a> : <span>{q.title}</span>}
                </div>
                {(isFirst || isMovedUp) && st ? (
                  <span className="gb-wait-row-sub gb-wait-row-first">{angelWords(st.now)}</span>
                ) : extraForRow.length > 0 ? (
                  <span className="gb-wait-row-sub">
                    Also waits for {extraForRow.map(n => `#${n}`).join(", ")}
                  </span>
                ) : null}
              </div>
              {canFirst && (
                <div className="gb-wait-row-acts">
                  <Button
                    kind="quiet"
                    size="sm"
                    tip="Move this quest and what it waits for to the front of the line."
                    onClick={() => tell(q.id, "first")}
                  >
                    This one first
                  </Button>
                </div>
              )}
            </div>
          )
        })}
        {hiddenCount > 0 && (
          <Button kind="quiet" size="sm" onClick={() => setExpanded(true)}>
            +{hiddenCount} more waiting for Quest {chain.blockerN}
          </Button>
        )}
      </div>
    </section>
  )
})
