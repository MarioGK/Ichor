/** Orders of the page: say. */
import type { Orders } from "../orders.ts"
import { tooMany } from "../auth.ts"
import { withMemberNote, withoutOwnerAction } from "../owner-action.ts"
import * as shared from "../shared.ts"
import { search } from "../search.ts"
import * as voice from "../voice.ts"
import { no, again, text, id, msgId, list, num, opt, replyTarget, citeTargets } from "../asked.ts"

export const orders = {
  async say(x, me, ws?: unknown) {
    const mid = opt(x.id, msgId)
    const questChat = opt(x.questChat, id)
    const words = x.text === undefined ? "" : text(x.text, 20_000).trim()
    const media = opt(x.media, v => list(v, 10, id)) ?? []
    const re = opt(x.re, replyTarget)
    const rawCites = opt(x.cites, citeTargets)
    if (!words && !media.length && !rawCites?.length) {
      if (mid) no("Say something.")
      return
    }
    // Every word to a God starts agents, so a guest has a limit.
    if (!me.owner && tooMany(`say ${me.id}`, 20)) again("That was too much at once. Wait a moment.")
    // Deferred voice text is not verbatim owner-typed input, so never mint an owner receipt when voice appends text.
    const project = id(x.project)
    shared.checkQuestChat(me, project, questChat)
    const spoken = voice.withText(words, media, me)
    const send = () => shared.say(me, { id: mid, questChat, project, text: spoken, media, re, cites: rawCites }, spoken === words ? ws : undefined)
    // The same words for a God that is not theirs and for one that is not there.
    await (spoken !== words ? withoutOwnerAction(send) : me.owner ? send() : withMemberNote(me, project, words, re?.message, send))
    return mid ? { got: mid } : undefined
  },
  older: (x, me) => {
    const ask = opt(x.ask, v => {
      if (typeof v !== "string" || !/^[A-Za-z0-9_-]{1,32}$/.test(v)) no("Invalid ask id.")
      return v
    })
    const rows = shared.older(me, id(x.project), num(x.before, 0, Number.MAX_SAFE_INTEGER), opt(x.to, id), opt(x.since, v => num(v, 0, Number.MAX_SAFE_INTEGER)), opt(x.questChat, id))
    const media = shared.mediaForDocsSync(me, rows)
    return {
      older: rows,
      ...(media.length && { media }),
      ...(ask !== undefined && { ask }),
    }
  },
  search(x, me) {
    if (tooMany(`search ${me.id}`, me.owner ? 300 : 120)) no("Searching too fast. Wait a moment.")
    const ask = Math.floor(num(x.ask, 0, Number.MAX_SAFE_INTEGER))
    const q = text(x.text, 200)
    const project = opt(x.project, id)
    if (!q.trim() && x.filters === undefined) no("Enter search words or choose a filter.")
    return { found: { ask, hits: search(me, { project, text: q, filters: x.filters }) } }
  },
  typing(x, me) { shared.typing(me, id(x.project)) },
} satisfies Orders
