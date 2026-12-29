/** Exhaustive decision tables for what needs the owner. */
import type { Happened, Kind, QuestState, WaitCause } from "./types.ts"

export type RuleEntry = { readonly yes: boolean; readonly why: string }

// The page also loads these tables. Share explanations for identical decisions.
export const progress = { yes: false, why: "Progress only. The current quest state determines whether work needs you." } as const
export const background = { yes: false, why: "Changes here do not create a need on their own." } as const
export const mirror = { yes: false, why: "The quest itself reports this need." } as const
export const notice = { yes: false, why: "Information in chat, with no answer required." } as const

/**
 * Exhaustive decision tables over every quest state, wait cause, quest event, document kind and chat notice prefix.
 * Every entry is typed with `satisfies Record<...>` so TypeScript fails when a new kind is added without deciding it.
 */
export const RULE = {
  questState: {
    posted: { yes: false, why: "Waiting for a Leader to claim it." },
    planning: { yes: false, why: "A Leader is writing the plan." },
    asking: { yes: true, why: "The plan waits for the owner to approve." },
    working: { yes: false, why: "The team is building the quest." },
    judging: { yes: false, why: "The Angel is checking the finished work." },
    pushing: { yes: false, why: "Updating the repository." },
    "push?": { yes: true, why: "Finished work waits for the owner to approve." },
    going: { yes: false, why: "Waiting for the live site to update." },
    delivered: { yes: false, why: "Finished and delivered; stands in chat." },
    stopped: { yes: false, why: "Stopped; nothing waits for the owner." },
    stuck: { yes: true, why: "Work halted and needs the owner to step in." },
    paused: { yes: false, why: "Paused by the owner; resumes when they want." },
  } satisfies Record<QuestState, RuleEntry>,

  waitCause: {
    room: { yes: false, why: "Waits for a free server on its own (unless renting needs the owner)." },
    quest: { yes: false, why: "Waits for another quest to finish first." },
    owner: { yes: true, why: "Work cannot go on until the owner fixes or chooses something." },
    limit: { yes: false, why: "All allowed models hit their limit; retries on its own." },
    git: { yes: false, why: "Temporary project storage wait; retries on its own." },
  } satisfies Record<WaitCause, RuleEntry>,

  event: {
    posted: progress,
    taken: progress,
    planned: progress,
    go: progress,
    added: progress,
    decision: progress,
    leader: progress,
    begun: progress,
    check: progress,
    done: progress,
    again: progress,
    lost: progress,
    judge: progress,
    back: progress,
    passed: progress,
    pushing: progress,
    delivered: progress,
    stuck: { yes: true, why: "Quest halted and needs the owner." },
    paused: progress,
    resumed: progress,
    stopped: progress,
    waits: { yes: false, why: "Wait recorded; only waitCause owner needs the owner." },
    on: { yes: false, why: "A wait ended and work continued." },
    step: progress,
    asks: progress,
    answered: progress,
    large: progress,
  } satisfies Record<Happened["what"], RuleEntry>,

  doc: {
    server: background,
    project: background,
    message: { yes: true, why: "Can be an open God question or an unread failed note." },
    quest: { yes: true, why: "Can wait on the owner for a plan, approval, model, fix or stuck recovery." },
    task: background,
    leader: background,
    tavern: background,
    user: background,
    room: background,
    media: background,
    routine: background,
    habit: background,
    todo: background,
    schedule: background,
    settings: { yes: true, why: "Rented server billing or missing key can block waiting quests." },
  } satisfies Record<Kind, RuleEntry>,

  notice: {
    stuck: mirror,
    fix: mirror,
    wait: mirror,
    asking: mirror,
    push: mirror,
    done: notice,
    cut: notice,
    late: notice,
    "live-check": notice,
    takeback: notice,
    "takeback-no": notice,
    delete: notice,
    "deleted-answer": notice,
    "unrequested-schedule": notice,
    "unrequested-routine": notice,
    "schedule-bad": notice,
    "schedule-when": notice,
    "schedule-err": notice,
    "schedule-run": notice,
    "backs-ask": { yes: true, why: "Two in a row broke the live page, so nothing goes live by itself until the owner says so." },
    told: notice,
    waits: { yes: true, why: "Needs the owner when saved with asks:true and about for an owner-blocked note; otherwise waits on its own." },
    coverage: notice,
    overflow: notice,
    reply: { yes: true, why: "Only an explicit question in a God reply can need an answer." },
    missed: { yes: false, why: "The original request determines whether anyone needs to answer." },
    "habit-bad": notice,
    "habit-often": notice,
    "habit-limit": notice,
    "todo-limit": notice,
    hops: notice,
    tell: notice,
    route: notice,
    suggest: notice,
    "save-bad": notice,
    "save-refused": notice,
    "read-failed": notice,
    "may-not": notice,
    unanswered: notice,
    ask: notice,
    decide: notice,
    settled: notice,
  } satisfies Record<string, RuleEntry>,
} as const
