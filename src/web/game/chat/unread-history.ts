import { REACH_MAX } from "../../../chat-history.ts"
import { seenInOrder, type SeenEntry } from "../../seen.ts"
import type { OlderReply } from "../../live.ts"

export type UnreadPage = { key: string; since: number; before: number; token: symbol }
export type UnreadStatus = "pending" | "ready" | "failed"

// Fresh start includes rows at the divider. A read mark excludes its whole timestamp.
export function unreadSince(mark: number | undefined, cut: number) {
  return mark === undefined ? undefined : Math.max(mark, cut - 1, 0)
}

export function unreadLook(status: UnreadStatus, entries: readonly SeenEntry[], seen: ReadonlySet<string>, intentionalEnd: boolean) {
  return status === "ready" ? seenInOrder(entries, seen, intentionalEnd) : undefined
}

// One instance per reader, chat, visit, divider and connection. Only the live
// store's contiguous cursor counts. A linked message can be arbitrarily older.
export class UnreadHistory {
  private page?: UnreadPage
  private result?: { since: number; before: number; status: UnreadStatus }

  status(since: number | undefined, before: number, full: boolean): UnreadStatus {
    if (since === undefined || !full || before <= since) return "ready"
    return this.result?.since === since && this.result.before === before ? this.result.status : "pending"
  }

  start(key: string, since: number, before: number): UnreadPage {
    this.result = undefined
    return this.page = { key, since, before, token: Symbol() }
  }

  accepts(reply: OlderReply) {
    const page = this.page
    return !!page && reply.token === page.token && reply.key === page.key &&
      reply.since === page.since && reply.to === undefined
  }

  cancel(page: UnreadPage) {
    if (this.page === page) this.page = undefined
  }

  // A timeout, failed send or lost socket has no count. Successful answers
  // are settled only after their messages and cursor have flushed together.
  finish(page: UnreadPage, before: number, count?: number) {
    if (this.page !== page) return false
    this.page = undefined
    const status = count === undefined || before > page.before ? "failed"
      : count === 0 || before <= page.since ? "ready"
      : before >= page.before ? "failed"
      : count < REACH_MAX ? "ready" : "pending"
    this.result = { since: page.since, before, status }
    return true
  }

  retry() {
    if (this.result?.status === "failed") this.result = undefined
  }
}
