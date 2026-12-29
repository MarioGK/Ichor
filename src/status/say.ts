/**
 * Guest status handlers, main say() entry, single-line and grouped wait formatters.
 */
import { proofWaitSentences } from "../proof-waits.ts"
import { needsYou } from "../needs.ts"
import { confirmedDelivery } from "../live-proof.ts"
import { can } from "../rights.ts"
import { caseLookingLine } from "../slow-words.ts"
import type { Quest, QuestState, Task } from "../types.ts"
import { ownerHandlers } from "./owner.ts"
import {
  activeCase,
  ANSWER,
  ANSWER_HINT,
  clip,
  joinList,
  LARGE_PLANNING,
  lookingLine,
  lookOnly,
  MAX_SENTENCE,
  modelChoiceName,
  oneLine,
  openWait,
  rentWaitSentence,
  shownQuestions,
  SMALL_JUDGING,
  SMALL_NEXT,
  SMALL_NOW,
  whoLabel,
  WAIT_RELEASE_SHOP,
  type GroupWaitKind,
  type SayOpts,
  type Status,
} from "./shared.ts"
import { nextAfterJudge, ownerWaitNext, ownerWaitNow, ownerWaitYou } from "./waits.ts"

type GuestFn = (q: Quest, opts: SayOpts) => Status

const guestHandlers: Record<QuestState, GuestFn> = {
  posted: q => q.small
    ? {
        now: SMALL_NOW,
        next: SMALL_NEXT,
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      }
    : {
        now: "This quest is waiting to start.",
        next: "Next, a Leader will plan the work.",
        you: "You have nothing to do.",
        needs: false,
        group: "wait",
      },
  planning: q => q.small
    ? {
        now: SMALL_NOW,
        next: SMALL_NEXT,
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      }
    : {
        now: q.large ? LARGE_PLANNING : "A Leader is planning this quest.",
        next: "Then the plan is reviewed or building begins.",
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      },
  asking: q => q.small
    ? {
        now: "This small change is waiting for approval.",
        next: "Work starts once the owner approves.",
        you: "The owner decides whether to start.",
        needs: false,
        group: "you",
      }
    : {
        now: "The plan is ready for review.",
        next: "Work starts once the owner approves.",
        you: "The owner decides whether to start.",
        needs: false,
        group: "you",
      },
  working: q => q.small
    ? {
        now: SMALL_NOW,
        next: SMALL_NEXT,
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      }
    : {
        now: "The team is working on this quest.",
        next: "Then the Angel tries the whole.",
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      },
  judging: (q, opts) => ({
    now: q.small ? SMALL_JUDGING : "The Angel is checking the finished work.",
    next: nextAfterJudge(opts, true),
    you: "You have nothing to do.",
    needs: false,
    group: "run",
  }),
  "push?": (_q, opts) => ({
    now: "The work passed the Angel and is ready.",
    next: opts.live ? "It goes live once the owner approves." : "Ichor updates the repository once the owner approves.",
    you: "The owner decides when to finish it.",
    needs: false,
    group: "you",
  }),
  pushing: (_q, opts) => ({
    now: "Ichor is updating the repository.",
    next: opts.live ? "Then it goes live." : "It will be finished shortly.",
    you: "You have nothing to do.",
    needs: false,
    group: "run",
  }),
  going: () => ({
    now: "The finished work is going live.",
    next: "It will be finished once the update is live.",
    you: "You have nothing to do.",
    needs: false,
    group: "run",
  }),
  delivered: (q, opts) => ({
    now: confirmedDelivery(q, opts.live) ? "This quest is live." : "The changes are in the repository.",
    next: "Nothing more to do.",
    you: "You have nothing to do.",
    needs: false,
    group: "done",
  }),
  stopped: () => ({
    now: "This quest was stopped.",
    next: "Nothing more will run.",
    you: "The owner decides whether to start it again.",
    needs: false,
    group: "done",
  }),
  stuck: () => ({
    now: "This quest is stuck.",
    next: "It waits until the owner steps in.",
    you: "The owner decides what to do next.",
    needs: false,
    group: "you",
  }),
  paused: () => ({
    now: "This quest is paused.",
    next: "It waits until the owner resumes it.",
    you: "The owner decides when to resume it.",
    needs: false,
    group: "wait",
  }),
}

/** A quest that was taken back is over until the owner has it repaired. Only the owner may ask for that. */
function takenBackSay(q: Quest, opts: SayOpts): Status {
  const now = "This quest was taken back. It is not live any more."
  if (opts.guest || !can(q, "back")) {
    return { now, next: "Nothing more will run.", you: "The owner decides whether to have it repaired.", needs: false, group: "done" }
  }
  if (opts.archived) {
    return { now, next: "Nothing runs while the workspace is archived.", you: "Restore the workspace to have it repaired.", needs: false, group: "done" }
  }
  if (q.undo?.state === "bringing") {
    return { now, next: "Its work is brought back for the repair.", you: "You have nothing to do.", needs: false, group: "done" }
  }
  return { now, next: "Nothing more runs until you have it repaired.", you: "Open the quest to have it repaired.", needs: false, group: "done" }
}

function sayAll(q: Quest, tasks: Task[], opts: SayOpts): Status {
  if (q.joined !== undefined && q.state === "stopped") {
    return { now: `Joined with quest ${q.joined}, which does it now.`, next: "Nothing more will run here.", you: "You have nothing to do.", needs: false, group: "done" }
  }
  if (q.state === "stopped" && q.undo) return takenBackSay(q, opts)
  if (opts.archived) {
    const done = q.state === "delivered" || q.state === "stopped"
    const now = q.state === "delivered"
      ? "This workspace is archived. This quest was delivered."
      : q.state === "stopped"
        ? "This workspace is archived. This quest was stopped."
        : "This workspace is archived, so this quest is on hold."
    return {
      now,
      next: "Nothing runs while the workspace is archived.",
      you: opts.guest
        ? "The owner decides whether to restore it."
        : done
          ? "Restore the workspace if you want to work here again."
          : "Restore the workspace to continue this quest.",
      needs: false,
      group: done ? "done" : "wait",
    }
  }

  const at = opts.now ?? Date.now()
  const openQs = q.state !== "delivered" && q.state !== "stopped" ? shownQuestions(q, at) : []

  if (opts.guest) {
    if (openQs.length > 0 && q.state !== "asking" && q.state !== "push?" && q.state !== "stuck") {
      return {
        now: "An agent asks a question.",
        next: "Work continues once the owner answers.",
        you: "The owner answers this question.",
        needs: false,
        group: "you",
      }
    }
    return q.state === "delivered" && q.report ? { ...guestHandlers.delivered(q, opts), now: ANSWER } : guestHandlers[q.state](q, opts)
  }

  const active = q.state !== "delivered" && q.state !== "stopped" && q.state !== "paused"
  const stateNeeds = q.state === "asking" || q.state === "push?" || q.state === "stuck"

  if (active && !stateNeeds && q.wants) {
    const pick = q.wants.models.find(m => m.until === undefined)
    if (pick) {
      const label = `Use ${modelChoiceName(pick.model, opts.modelNames)}`
      return {
        now: "The current model reached its limit, so a choice is needed.",
        next: "Once you choose a model, work continues.",
        you: clip(`Choose a model to continue, or press ${label}.`, MAX_SENTENCE),
        needs: true,
        group: "you",
        act: { what: "model", text: pick.model, label },
      }
    }
    return {
      now: "All allowed models reached their limit.",
      next: "Work continues on its own once a limit resets.",
      you: "You have nothing to do, or allow another model in settings.",
      needs: false,
      group: "wait",
    }
  }

  if (active && !stateNeeds) {
    const w = openWait(q)
    if (w.open && w.cause === "owner") {
      return {
        now: ownerWaitNow(q),
        next: ownerWaitNext(q, opts),
        you: ownerWaitYou(q),
        needs: true,
        group: "you",
      }
    }
  }

  if (active && !stateNeeds && openQs.length > 0) {
    const q0 = openQs[0]!
    const nowText = openQs.length > 1
      ? `${openQs.length} agents ask you something.`
      : q0.kind === "approval"
        ? `${whoLabel(q0.who, q0.task)} waits for a permission.`
        : `${whoLabel(q0.who, q0.task)} asks you something.`
    return {
      now: nowText,
      next: "Work continues once you answer.",
      you: ANSWER_HINT,
      needs: true,
      group: "you",
    }
  }

  const hCase = activeCase(q)
  if (hCase && q.help!.state === "asked") {
    return {
      now: clip(q.help!.question || caseLookingLine(hCase), MAX_SENTENCE),
      next: hCase.what === "twice"
        ? (q.may ? "It waits for the owner's answer before going on." : "It waits for your answer before going on.")
        : (q.may ? "Work goes on while it waits for the owner's answer." : "Work goes on while it waits for your answer."),
      you: ANSWER_HINT,
      needs: true,
      group: "you",
    }
  }

  const qTasks = tasks.length && tasks.every(t => t.quest === q.id) ? tasks : tasks.filter(t => t.quest === q.id)
  let out: Status
  if (q.report || (lookOnly(qTasks) && !(!q.anyway && q.behind?.length))) {
    if (q.state === "delivered") out = { ...ownerHandlers.delivered(q, qTasks, opts), now: ANSWER }
    else if (q.state === "working") out = { ...ownerHandlers.working(q, qTasks, opts), now: "Looking for the answer.", next: "Then the answer comes here." }
    else out = ownerHandlers[q.state](q, qTasks, opts)
  } else {
    out = ownerHandlers[q.state](q, qTasks, opts)
  }
  if (hCase && q.help!.state === "looking") {
    return {
      ...out,
      now: lookingLine(q.help!, hCase),
      you: "You have nothing to do.",
      needs: false,
      group: "run",
      act: undefined,
    }
  }
  return out
}

/** One place that turns stored quest state into what happens now, what comes next, and what you have to do. */
export function say(q: Quest, tasks: Task[] = [], opts: SayOpts = {}): Status {
  if (opts.guest || opts.archived || !q.may) return sayAll(q, tasks, opts)
  // A member reads the same as the owner, but what only others may do waits for the owner.
  const s = sayAll(q, tasks, opts)
  if (s.group === "you" && !needsYou(q, opts.now)) {
    const g = guestHandlers[q.state](q, opts)
    if (q.state === "asking" || q.state === "push?" || q.state === "stuck") return { ...g, group: "wait" }
    if (shownQuestions(q, opts.now).length > 0) {
      return { now: "An agent asks a question.", next: "Work continues once the owner answers.", you: "The owner answers this question.", needs: false, group: "wait" }
    }
    return { now: "It waits for the owner.", next: s.next, you: "The owner decides how it goes on.", needs: false, group: "wait" }
  }
  if (s.act?.what === "first" && q.projectFirst && can(q, "first")) {
    return { ...s, now: "First in this workspace. " + s.now, act: undefined, you: s.needs ? s.you : "You have nothing to do." }
  }
  if (!s.act || can(q, s.act.what)) return q.state === "judging" ? { ...s, next: nextAfterJudge(opts, true) } : s
  const { act: _, ...rest } = s
  return rest
}

/** One short line for the command line, chat and notifications. */
export function line(s: Status): string {
  if (s.needs) return clip(`${s.now} ${s.you}`, MAX_SENTENCE)
  if (s.group === "done") return clip(s.now, MAX_SENTENCE)
  return clip(`${s.now} ${s.next}`, MAX_SENTENCE)
}

/** One plain wait sentence for a single quest, shared by conversation, card and notification. */
export function waitLine(q: Quest, tasks: Task[] = [], opts: SayOpts = {}): string {
  const s = say(q, tasks, opts)
  if (!opts.guest && !q.anyway && q.behind?.length) return clip(`${s.now} ${s.you}`, MAX_SENTENCE)
  if (!opts.guest && q.wait?.key.startsWith("rent:")) {
    return clip(
      rentWaitSentence(q.wait.rentWhy, {
        owner: q.wait.owner,
        halted: q.wait.key === "rent:halted",
        rentOn: true,
      }),
      MAX_SENTENCE,
    )
  }
  return line(s)
}

const groupWaitSentences: Record<Exclude<GroupWaitKind, "rent">, string> = {
  ...proofWaitSentences,
  "workshop:queue": "Waiting for a free workshop to compile and test the changes.",
  get "workshop:release"() { return WAIT_RELEASE_SHOP },
  "server:down": "No server answers right now. Work continues once a server is back.",
  "server:full": "All servers are full right now. Work continues as soon as one has room.",
  "server:fail": "A server stopped answering right now. Work continues once a server is back.",
  git: "Waiting for the project storage right now. Work continues once it answers.",
  "owner:no-server": "No active server is allowed for this workspace. Allow an active server in workspace settings so work can continue.",
  "owner:disk": "The disk is full on every server. Free some disk space on a server so work can continue.",
  "owner:git-access": "Project storage refused access. Check project access or sign-in so work can continue.",
  "owner:rent-off": "Renting is off, so the rented server cannot wake. Turn renting back on in server settings so work can continue.",
}

const MAX_GROUP_LINE = 200

/** One plain message naming several quests of one workspace that share a server, storage, or rent wait. */
export function groupWaitLine(
  quests: readonly Pick<Quest, "n" | "title">[],
  kind: GroupWaitKind,
  opts?: { rentWhy?: string; rentOwner?: boolean; rentHalted?: boolean; rentOn?: boolean },
): string {
  const sentence = kind === "rent"
    ? rentWaitSentence(opts?.rentWhy, { owner: opts?.rentOwner, halted: opts?.rentHalted, rentOn: opts?.rentOn })
    : groupWaitSentences[kind]
  const sorted = [...quests].sort((a, b) => a.n - b.n)
  if (!sorted.length) return clip(sentence, MAX_GROUP_LINE)
  if (sorted.length === 1) {
    const q = sorted[0]!
    const head = `Quest ${q.n}: `
    const sep = " — "
    const title = oneLine(q.title)
    const room = MAX_GROUP_LINE - head.length - sep.length - sentence.length
    if (title && room >= 12) return `${head}${clip(title, room)}${sep}${sentence}`
    return clip(title ? `${head}${clip(title, 40)}${sep}${sentence}` : `${head}${sentence}`, MAX_GROUP_LINE)
  }
  const nums = sorted.map(q => String(q.n))
  const fullHead = `Quests ${joinList(nums)} — `
  if (fullHead.length + sentence.length <= MAX_GROUP_LINE) return `${fullHead}${sentence}`
  const shown = nums.slice(0, 3)
  const rest = nums.length - shown.length
  const compactHead = rest > 0
    ? `${nums.length} quests (${shown.join(", ")} and ${rest} more) — `
    : `Quests ${joinList(shown)} — `
  return clip(`${compactHead}${sentence}`, MAX_GROUP_LINE)
}

/** Plain message when post-delivery or post-stop cleanup stops retrying after repeated errors. */
export function cleanupGiveUpLine(q: Pick<Quest, "n" | "title">): string {
  const sentence = "Cleanup could not finish after several tries, so Ichor stopped trying."
  const head = `Quest ${q.n}: `
  const sep = " — "
  const title = oneLine(q.title)
  const room = MAX_SENTENCE - head.length - sep.length - sentence.length
  if (title && room >= 12) return `${head}${clip(title, room)}${sep}${sentence}`
  return clip(`${head}${sentence}`, MAX_SENTENCE)
}
