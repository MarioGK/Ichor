/**
 * Collapsible detail drawer rendered inside QuestLineView (proof list, stats,
 * update history, and internal agent links).
 */
import type { Task, Message as MessageDoc, Quest } from "../../../types.ts"
import { badge, type Status } from "../../../status.ts"
import { citeAttr } from "../../cite.tsx"
import { godTurnHref } from "../../places.ts"
import { clock, over, span } from "../../ui.tsx"
import { Glyph, Stats, useClock, type QuestGlance } from "../kit.tsx"
import { asAngel, firstSentenceOf, firstStoredLine, stateLineKind } from "./helpers.ts"

/** Isolated age span: static for finished quests (zero clock subscription), live 1s tick only for active quests. */
function ActiveQuestAge({ at }: { at: number }) {
  const now = useClock()
  return <span className="gchat-qrow-age">{span(Math.max(0, now - at))}</span>
}

export function QuestAge({ q, now: overrideNow }: { q: Quest; now?: number }) {
  if (!q.at) return null
  if (overrideNow !== undefined || over(q)) {
    return <span className="gchat-qrow-age">{span(Math.max(0, (q.ended ?? overrideNow ?? q.at) - q.at))}</span>
  }
  return <ActiveQuestAge at={q.at} />
}

export function QuestFoldDrawer({
  foldId,
  q,
  owner,
  isGoldCard,
  status,
  resolvedGlance,
  showPlanInFold,
  planCite,
  builtCite,
  twoLineDone,
  proven,
  history,
  questLabel,
  focusedMsgId,
  agentLinks,
}: {
  foldId: string
  q: Quest
  tasks?: Task[]
  owner: boolean
  isGoldCard: boolean
  status?: Status
  resolvedGlance?: QuestGlance
  showPlanInFold: boolean
  planCite: Record<string, string | undefined>
  builtCite: Record<string, string | undefined>
  twoLineDone?: [string, string]
  proven: boolean
  history: readonly MessageDoc[]
  questLabel: string
  focusedMsgId?: string
  agentLinks: { key: string; who: string; href: string }[]
}) {
  return (
    <div id={foldId} className="gchat-qfold">
      {!isGoldCard && status && <p className="gchat-qrow-now">{asAngel(status.now || resolvedGlance?.gets || badge(q, { guest: !owner }))}</p>}
      {showPlanInFold && <p className="gchat-qfold-built" {...planCite}>{q.plan!.summary}</p>}
      {q.built && !q.report && <p className="gchat-qfold-built" {...builtCite}>{q.built}</p>}
      {!q.report && (twoLineDone?.[1] || q.look) && <p className="gchat-qfold-look">{twoLineDone?.[1] || q.look}</p>}

      {owner && q.state !== "push?" && !!q.evidence?.length && (
        <div className="gchat-proof-list" aria-label="What the Angel saw" data-proven={proven || undefined}>
          {q.evidence.slice(0, 4).map((ev, i) => (
            <div key={i} className="gchat-proof-item">
              <Glyph name={proven ? "check" : "next"} size={13} />
              <span>{firstSentenceOf(ev, 160)}</span>
            </div>
          ))}
        </div>
      )}

      {owner && resolvedGlance && resolvedGlance.stats.length > 0 && (
        <Stats items={resolvedGlance.stats} dense label={`Stats for quest ${q.n}`} />
      )}

      {owner && history.length > 0 && (
        <div className="gchat-qfold-history" aria-label="Quest updates">
          {history.filter(hm => !q.report || stateLineKind(hm) !== "done").map(hm => {
            const hmCite = hm.text
              ? citeAttr({
                  message: hm.id,
                  sourceAt: hm.at,
                  project: hm.project,
                  where: questLabel,
                  from: "god",
                })
              : {}
            return (
              <div
                key={hm.id}
                className="gchat-qfold-hitem"
                data-msg={hm.id}
                data-flash={focusedMsgId === hm.id ? "true" : undefined}
              >
                <span className="gchat-qfold-htext" {...hmCite}>{firstStoredLine(hm)}</span>
                <time className="gchat-sline-time">{clock(hm.at)}</time>
                {!q.may && hm.from === "god" && hm.turn && hm.project ? <a className="agent-open quiet-open gchat-agent-link" href={godTurnHref(hm.project, hm.turn)}>Open</a> : null}
              </div>
            )
          })}
        </div>
      )}

      {owner && q.why?.trim() && <p className="gchat-qfold-look">{q.why}</p>}

      {agentLinks.length > 0 && (
        <div className="gchat-qfold-links">
          {agentLinks.map(al => (
            <a key={al.key} className="gchat-agent-link" href={al.href}>{al.who}</a>
          ))}
        </div>
      )}
    </div>
  )
}
