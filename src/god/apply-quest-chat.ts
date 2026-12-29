import { chatDecision } from "./decision.ts"
import { separateRequest } from "./refinement.ts"
import { isOwnerNote } from "../decide.ts"
import { clean } from "../quest-text.ts"
import { writtenAsk } from "../god-suggestion.ts"
import { godChoices, withLostChoices } from "../quick-answer.ts"
import { refinementStage, tryImprove } from "../same.ts"
import { all, get, save } from "../store.ts"
import type { Project, Quest, Run, RunTurn } from "../types.ts"
import { close, freshAt, tag, type Answer, type Note } from "./shared.ts"
import { attachOptionImages, type GodVisuals } from "./visuals.ts"

// Only the owner's own words can supply work. Never expand "it" from a
// quotation, a previous suggestion, a citation or the model's proposed goal.
export function questChatRefinement(text: string, q: Quest) {
  const words = text.trim().replace(/[.!]$/, "").trim()
  if (separateRequest(words) || /[?？"'“”‘’`\n\r;.!]/u.test(words)
    || /\bfor\s+(?:discussion|brainstorming)\s+only\b/i.test(words)
    || /\b(if|unless|when|once|after|before|later|tomorrow|eventually|maybe|perhaps|would|could|should|might|whether|or|not|never|instead of|example|suppose|imagine|brainstorm|discuss|consider|explore|outline|analysis|draft|hypothetical|ideas?|pros and cons|plans?|planning|proposals?|options?|alternatives?|approve|push|deploy|delete|pause|resume|stop|schedule|another quest|new quest|other quest|pending|provided|assuming|without implementing)\b/i.test(words)) return false
  for (const ref of words.matchAll(/(?:\b(?:quest\s*#?|q)|#)\s*(\d+)/gi)) if (Number(ref[1]) !== q.n) return false
  const change = /^(?:please[ ,]+)?(?:implement|apply|add|change|update|make|fix|replace|remove|increase|reduce|rename)\s+(.+)$/i.exec(words)?.[1]?.trim()
  return !!change && change.split(/[\s,:]+/).some(word => /\p{L}/u.test(word)
    && !/^(this|that|the|these|those|it|my|our|proposed|suggested|above|same|changes?|refinements?|ideas?|suggestions?|now|please|to|quest|q\d+)$/i.test(word))
}

const present = (x: unknown) => Array.isArray(x) ? x.length > 0 : !!x

// No general command interpreter runs on this path, even on malformed turns.
export function applyQuestChat(p: Project, notes: Note[], a: Answer, run: Run, turn: RunTurn, visuals?: GodVisuals) {
  const result = (left: Note[]) => ({ left, turn, nextNotes: left, newlySaved: false, unhandled: left.length > 0 })
  const retry = () => result(notes.filter(n => get("message", n.id)?.note === "open"))
  const workspace = get("project", p.id)
  const input = notes[0]
  const m = input && get("message", input.id)
  if (!workspace || workspace.archived || !input || !m || !m.questChat || notes.length !== 1
    || turn.notes.length !== 1 || turn.notes[0] !== m.id || m.project !== p.id || input.project !== p.id
    || input.questChat !== m.questChat || input.text !== m.text || input.by !== m.by || input.retrySeq !== m.retrySeq
    || !m.by || !isOwnerNote(m) || m.other || !m.ownerOnly || m.at < freshAt(workspace) || m.note !== "open") return retry()

  const q = get("quest", m.questChat)
  const selected = q?.project === p.id ? q : undefined
  const prefix = `reply-${m.id}-`
  const previous = all("message").find(r => r.project === p.id && r.from === "god" && r.ownerOnly
    && r.questChat === m.questChat && r.id.startsWith(prefix) && /^\d+$/.test(r.id.slice(prefix.length)))
  const id = prefix + turn.started
  const finish = (text: string, asks = false, target?: Quest, offered?: Answer, attachVisuals = false) => {
    const withVisuals = attachVisuals && offered && visuals?.optionImages.size ? attachOptionImages(offered, visuals.optionImages) : offered
    const choices = withVisuals ? godChoices(text, withVisuals) : {}
    const suggestion = asks && offered && !choices.answers ? writtenAsk(text, a) : undefined
    const media = attachVisuals && visuals?.mediaIds.length ? visuals.mediaIds : undefined
    if (!previous && !get("message", id)) save("message", {
      id, project: p.id, from: "god", questChat: m.questChat, ownerOnly: true,
      text: asks && offered ? withLostChoices(text, offered, choices.answers) : text, ...(media && { media }), asks, ...choices, ...(suggestion && { suggestion }),
      turn: run.started, at: Math.max(Date.now(), m.at),
    })
    close(m, target ? target.id === selected?.id ? "steer" : "quest" : "answer", target)
    return result([])
  }
  if (!selected) return finish("That quest is no longer available here. Nothing changed.")

  // An interrupted write may have recorded the improvement or follow-up
  // before the reply and note settlement reached storage.
  const recorded = all("quest").find(x => x.project === p.id && x.notes?.includes(m.id))
  const report = (target: Quest) => {
    if (target.id === selected.id) {
      if (!turn.done.steers?.some(x => x.notes.includes(m.id))) {
        turn.done.steers = [...(turn.done.steers ?? []), { quest: target.n, questId: target.id, resultId: target.id, do: "add", text: m.text, notes: [m.id] }]
      }
      return finish(`I added your request to quest ${selected.n}.`, false, target)
    }
    if (!turn.done.quests?.some(x => x.notes.includes(m.id))) {
      turn.done.quests = [...(turn.done.quests ?? []), { n: target.n, questId: target.id, title: target.title, notes: [m.id] }]
    }
    return finish(`I opened quest ${target.n} as a follow-up to quest ${selected.n}.`, false, target)
  }
  if (recorded) {
    if (recorded.id === selected.id || recorded.goal.startsWith(`Builds on quest ${selected.n} (`) || recorded.goal.startsWith(`Builds on quest ${selected.n},`)) return report(recorded)
    return finish("I could not verify the original target. I made no further changes.")
  }
  if (previous) return finish(previous.text)
  if (get("message", id)) return retry()
  if (turn.done.steers?.some(s => s.notes.includes(m.id)) || turn.done.quests?.some(x => x.notes.includes(m.id))) {
    return finish("This request was already handled. I did not apply it again.")
  }

  const matches = (x: unknown) => x === m.id || x === tag(m.id) || x === `[${tag(m.id)}]`
  const note = Array.isArray(a.notes) && a.notes.length === 1 ? a.notes[0] : undefined
  const kind = typeof note?.became === "string" ? note.became.split(":")[0].trim() : note?.as
  const bound = matches(note?.id)
  const same = (n: unknown) => n === selected.n || n === String(selected.n)
  const steer = Array.isArray(a.steer) && a.steer.length === 1 ? a.steer[0] : undefined
  const add = kind === "steer" && same(note.quest) && !present(a.quests)
    && (!present(a.steer) || (steer?.do === "add" && same(steer.quest) && (steer.note === undefined || matches(steer.note))))
  const follow = Array.isArray(a.quests) && a.quests.length === 1 ? a.quests[0] : undefined
  const linked = kind === "quest" && same(note.quest) && !present(a.steer) && refinementStage(selected) !== "open"
    && Array.isArray(follow?.notes) && follow.notes.length === 1 && matches(follow.notes[0])
  const other = [a.answer, a.remember, a.tell, a.routines, a.todo, a.schedule, a.save, a.read, a.fix].some(present)
  if (bound && (add || linked) && !other && !a.asks && !selected.joined && questChatRefinement(m.text, selected)) {
    const target = tryImprove(selected, { decision: chatDecision(selected, "add", [m], turn.done, turn.notes)?.decision, text: m.text, media: m.media, by: m.by, note: true, notes: [m.id], privateSource: true })
    if (typeof target === "string") return finish(target, true)
    if (target.notes?.includes(m.id)) return report(target)
    if (target.id !== selected.id) return finish(`Quest ${target.n} already covers your request.`, false, target)
    return finish("That request is already on this quest. I left it unchanged.")
  }

  const reply = clean(a.reply, 8_000)
  const claimsAction = /^(?:done|applied|implemented|saved|scheduled|approved|created|updated|started)\b|\bI(?:’ve|'ve| have)? (?:just |already )?(?:applied|implemented|changed|added|saved|scheduled|approved|created|updated|started|paused|deleted|opened a quest)\b/i.test(reply)
  if (claimsAction || other || present(a.steer) || present(a.quests) || kind === "steer" || kind === "quest") {
    return finish("Nothing changed. What exact refinement, if any, do you want me to apply to this quest now?", true)
  }
  if (!reply || !bound || kind !== "answer") return retry()
  return finish(reply, a.asks === true, undefined, a.asks === true ? a : undefined, true)
}
