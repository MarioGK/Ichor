/** Details sheet (phone bottom sheet / desktop right panel) for a quest, wish, folded piece, citadel, or full needs list. */
import { memo, type RefObject } from "react"
import type { Status, StatusAction } from "../../status.ts"
import type { Project, Quest } from "../../types.ts"
import { MainButton, NowNext } from "../now.tsx"
import { Orders, questPath } from "../quest.tsx"
import { Icon, State } from "../ui.tsx"
import type { AtlasState } from "./layout.ts"
import type { NeedEntry } from "./needs.tsx"

export type WishStatusKind =
  | "sending"
  | "with-god"
  | "reading"
  | "failed"
  | "answered"
  | "dropped"
  | "steered"
  | "done"

export type SheetData =
  | {
      kind: "quest"
      quest: Quest
      status: Status
      archived: boolean
      campaignName?: string
    }
  | {
      kind: "wish"
      messageId: string
      projectId: string
      text: string
      statusKind: WishStatusKind
      why?: string
      steeredQuest?: Quest
    }
  | {
      kind: "folded"
      foldId: string
      title: string
      state: AtlasState
      campaignName?: string
      quests: { quest: Quest; sub: string }[]
      wishes: { messageId: string; projectId: string; title: string; sub: string }[]
    }
  | {
      kind: "citadel"
      project: Project
      delivered: number
      stuck: { quest: Quest; status: Status }[]
      archived: boolean
    }
  | {
      kind: "needs"
      entries: NeedEntry[]
    }

export type AtlasSheetViewProps = {
  data: SheetData | null
  open: boolean
  canClose: boolean
  onClose: () => void
  onTell: (questId: string, what: string, text?: string) => boolean
  onAct: (questId: string, act: StatusAction) => void
  onSelectQuest: (questId: string) => void
  sheetRef?: RefObject<HTMLElement | null>
  headingRef?: RefObject<HTMLHeadingElement | null>
}

function wishPill(kind: WishStatusKind): string {
  switch (kind) {
    case "sending": return "Sending"
    case "reading": return "Reading"
    case "with-god": return "With the God"
    case "failed": return "Not answered"
    case "answered": return "Answered"
    case "dropped": return "Set aside"
    case "steered": return "Added to quest"
    case "done": return "Handled"
  }
}

function wishLine(kind: WishStatusKind, why?: string): string {
  switch (kind) {
    case "sending": return "Still being sent to the God."
    case "reading": return "The God is reading this now."
    case "with-god": return "The God has this and will turn it into a quest or reply in chat."
    case "failed": return why ? `Could not be sent: ${why}` : "The God did not answer this yet."
    case "answered": return "The God answered this in chat."
    case "dropped": return why ? `The God set this aside: ${why}` : "The God set this aside."
    case "steered": return "The God added this to an existing quest."
    case "done": return "The God handled this in chat."
  }
}

function sheetPlaceAttr(data: SheetData): string {
  switch (data.kind) {
    case "quest": return data.quest.id
    case "wish": return `wish-${data.messageId}`
    case "folded": return data.foldId
    case "citadel": return "citadel"
    case "needs": return "needs"
  }
}

/** Pure sheet view (props in, no live store) so deploy/tests/atlas-map.ts can render every state directly. */
export const AtlasSheetView = memo(function AtlasSheetView({
  data,
  open,
  canClose,
  onClose,
  onTell,
  onAct,
  onSelectQuest,
  sheetRef,
  headingRef,
}: AtlasSheetViewProps) {
  if (!data) return null

  const placeId = sheetPlaceAttr(data)
  const isNeeds =
    (data.kind === "quest" && !data.archived && data.status.needs)
    || (data.kind === "citadel" && data.stuck.length > 0)
    || data.kind === "needs"

  return <aside
    ref={sheetRef}
    className="atlas-sheet"
    data-open={open ? "true" : "false"}
    data-kind={data.kind}
    data-place={placeId}
    data-needs={isNeeds || undefined}
    aria-label="Place details"
  >
    <div className="atlas-sheet-grab" aria-hidden="true"><span /></div>

    <header className="atlas-sheet-head">
      <div className="atlas-sheet-meta">
        {data.kind === "quest" && <>
          {data.quest.n !== undefined && <span className="atlas-sheet-num">#{data.quest.n}</span>}
          {data.campaignName && <span className="atlas-sheet-camp">{data.campaignName}</span>}
          <State q={data.quest} waiting={data.status.group === "wait"} />
        </>}
        {data.kind === "wish" && (
          <span className="atlas-sheet-pill" data-failed={data.statusKind === "failed" || undefined}>
            {wishPill(data.statusKind)}
          </span>
        )}
        {data.kind === "folded" && <>
          {data.campaignName && <span className="atlas-sheet-camp">{data.campaignName}</span>}
          <span className="atlas-sheet-pill" data-state={data.state}>{data.title}</span>
        </>}
        {data.kind === "citadel" && (
          <span className="atlas-sheet-pill" data-needs={data.stuck.length > 0 || undefined}>
            {data.stuck.length > 0 ? `${data.stuck.length} stuck` : `${data.delivered} delivered`}
          </span>
        )}
        {data.kind === "needs" && (
          <span className="atlas-needs-lead">
            <b className="atlas-needs-count">{data.entries.length}</b>
            <span>Needs you</span>
          </span>
        )}
      </div>

      {canClose && (
        <button
          type="button"
          className="icon-button atlas-sheet-close"
          aria-label="Close details"
          onClick={onClose}
        >
          <Icon name="close" size={18} />
        </button>
      )}
    </header>

    <div className="atlas-sheet-body">
      {data.kind === "quest" && <>
        <h2 ref={headingRef} tabIndex={-1} className="atlas-sheet-title">{data.quest.title}</h2>
        <NowNext status={data.status} />
      </>}

      {data.kind === "wish" && <>
        <h2 ref={headingRef} tabIndex={-1} className="atlas-sheet-title">Wish</h2>
        <p className="atlas-wish-state">{wishLine(data.statusKind, data.why)}</p>
        <blockquote className="atlas-wish-words">{data.text.trim() || "Attached file"}</blockquote>
      </>}

      {data.kind === "folded" && <>
        <h2 ref={headingRef} tabIndex={-1} className="atlas-sheet-title">
          {data.campaignName ? `${data.campaignName} — ${data.title}` : data.title}
        </h2>
        <ul className="atlas-fold-list">
          {data.quests.map(({ quest, sub }) => (
            <li key={quest.id}>
              <a className="atlas-fold-row" data-place={quest.id} href={`#${questPath(quest)}`}>
                <span className="atlas-fold-num">#{quest.n}</span>
                <span className="atlas-fold-title">{quest.title}</span>
                <span className="atlas-fold-sub">{sub}</span>
              </a>
            </li>
          ))}
          {data.wishes.map(w => (
            <li key={w.messageId}>
              <a className="atlas-fold-row" data-place={`wish-${w.messageId}`} href={`#w/${w.projectId}/chat/${w.messageId}`}>
                <span className="atlas-fold-num">?</span>
                <span className="atlas-fold-title">{w.title}</span>
                <span className="atlas-fold-sub">{w.sub}</span>
              </a>
            </li>
          ))}
        </ul>
      </>}

      {data.kind === "citadel" && <>
        <h2 ref={headingRef} tabIndex={-1} className="atlas-sheet-title">{data.project.name} Citadel</h2>
        <p className="atlas-citadel-summary">
          {data.delivered === 0
            ? "No quests delivered yet."
            : `${data.delivered} ${data.delivered === 1 ? "quest" : "quests"} delivered.`}
          {" "}
          {data.stuck.length > 0
            ? `${data.stuck.length} ${data.stuck.length === 1 ? "quest is" : "quests are"} stuck.`
            : "Nothing is stuck."}
        </p>
        {data.stuck.length > 0 && (
          <ul className="atlas-citadel-stuck">
            {data.stuck.map(({ quest, status }) => (
              <li key={quest.id} className="atlas-citadel-stuck-item" data-place={quest.id}>
                <button
                  type="button"
                  className="atlas-citadel-stuck-open"
                  onClick={() => onSelectQuest(quest.id)}
                >
                  <span className="atlas-citadel-stuck-title">#{quest.n} {quest.title}</span>
                  <span className="atlas-citadel-stuck-you">{status.you}</span>
                </button>
                <div className="atlas-citadel-stuck-acts">
                  {!data.archived && status.act && (
                    <button
                      type="button"
                      className="atlas-need-act"
                      onClick={() => onAct(quest.id, status.act!)}
                    >
                      {status.act.label}
                    </button>
                  )}
                  <a className="button quiet atlas-sheet-open" href={`#${questPath(quest)}`}>Open</a>
                </div>
              </li>
            ))}
          </ul>
        )}
      </>}

      {data.kind === "needs" && <>
        <h2 ref={headingRef} tabIndex={-1} className="atlas-sheet-title">Needs you</h2>
        <ul className="atlas-needs-sheet-list">
          {data.entries.map(entry => (
            <li key={entry.id} className="atlas-need" data-place={entry.id} data-needs="">
              <button type="button" className="atlas-need-open" onClick={() => onSelectQuest(entry.id)}>
                <span className="atlas-need-title">{entry.title}</span>
                <span className="atlas-need-you">{entry.you}</span>
              </button>
              {entry.act && (
                <button
                  type="button"
                  className="atlas-need-act"
                  onClick={() => onAct(entry.id, entry.act!)}
                >
                  {entry.act.label}
                </button>
              )}
            </li>
          ))}
        </ul>
      </>}
    </div>

    {/* Foot with ALL action buttons sits outside the scrolling body so buttons never slide under the bottom bar */}
    {data.kind === "quest" && (
      <footer className="atlas-sheet-foot">
        {!data.archived && (
          <MainButton
            q={data.quest}
            status={data.status}
            tell={(what, text) => onTell(data.quest.id, what, text)}
            canAct={true}
          />
        )}
        {!data.archived && (
          <Orders
            q={data.quest}
            tell={(what, text) => onTell(data.quest.id, what, text)}
            mainAction={data.status.act?.what}
            quiet
          />
        )}
        <a className="button quiet atlas-sheet-open" href={`#${questPath(data.quest)}`}>Open</a>
      </footer>
    )}

    {data.kind === "wish" && (
      <footer className="atlas-sheet-foot">
        <a className="button go atlas-sheet-open" href={`#w/${data.projectId}/chat/${data.messageId}`}>
          Open in chat
        </a>
        {data.steeredQuest && (
          <a className="button quiet atlas-sheet-open" href={`#${questPath(data.steeredQuest)}`}>
            Open quest
          </a>
        )}
      </footer>
    )}

    {data.kind === "citadel" && data.delivered > 0 && (
      <footer className="atlas-sheet-foot">
        <a className="button quiet atlas-sheet-open" href={`#w/${data.project.id}/board`}>Open List</a>
      </footer>
    )}
  </aside>
})
