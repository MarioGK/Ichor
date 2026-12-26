/**
 * Proactive God notice banner and safe same-project quest link for existing God text rows.
 */
import type { ReactNode } from "react"
import type { Quest } from "../../../types.ts"
import { Icon, type IconName } from "../../icons.tsx"
import { injectStyleOnce } from "../../style-once.ts"
import { questPath } from "../../ui.tsx"
import noticeCss from "./notice.css" with { type: "text" }

injectStyleOnce("chat-notice", noticeCss)

export type NoticeKind = "message" | "progress" | "warning" | "request"
export type MessageNotice = { kind: NoticeKind; quest?: string }

export const NOTICE_KINDS: readonly NoticeKind[] = ["message", "progress", "warning", "request"]

const NOTICE_META: Record<NoticeKind, { label: string; icon: IconName }> = {
  message: { label: "Message", icon: "chat" },
  progress: { label: "Progress", icon: "now" },
  warning: { label: "Warning", icon: "alert" },
  request: { label: "Request", icon: "you" },
}

export function resolveNoticeMeta(kind: string): { label: string; icon: IconName } {
  return Object.prototype.hasOwnProperty.call(NOTICE_META, kind)
    ? NOTICE_META[kind as NoticeKind]
    : NOTICE_META.message
}

/** Resolve notice.quest strictly by ID against current quests in the same project. */
export function resolveNoticeQuest(
  notice: MessageNotice | undefined,
  projectId: string,
  quests: readonly Quest[],
): Quest | undefined {
  if (!notice?.quest) return undefined
  return quests.find(q => q.id === notice.quest && q.project === projectId)
}

export function NoticeBanner({
  notice,
  isAsk,
  needsAnswer,
  waitsForOwner,
  replyAction,
}: {
  notice: MessageNotice
  isAsk: boolean
  needsAnswer: boolean
  waitsForOwner: boolean
  replyAction?: ReactNode
}) {
  const meta = resolveNoticeMeta(notice.kind)
  const askText = isAsk
    ? (needsAnswer ? "Asks for your answer" : waitsForOwner ? "Waits for the owner" : "Question")
    : undefined

  return (
    <div className="gchat-notice-head" data-notice-kind={notice.kind}>
      <span className="gchat-notice-label">
        <Icon name={meta.icon} size={14} />
        <span>{meta.label}</span>
        {askText && <span className="gchat-notice-ask">· {askText}</span>}
      </span>
      {replyAction}
    </div>
  )
}

export function NoticeQuestLink({ quest }: { quest: Quest }) {
  return (
    <a className="gchat-sign gchat-notice-quest" href={`#${questPath(quest)}`}>
      <span>{`Quest ${quest.n}: ${quest.title}`}</span>
    </a>
  )
}
