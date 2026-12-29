/** What a member of a God may do: one table of every order, one of every move on a quest. Pure, for the server and the page.
 *  What they may see is in `member.ts`. A new order without a row does not compile, so nobody gets one by accident. */
import type { ActionWhat } from "./status.ts"
import type { Project, Quest, User } from "./types.ts"

/** "all": whoever is signed in and in some God; the order itself looks at what they name.
 *  "member": only for a God of theirs, and only with the fields that are named here. "projectOwner": the same scope with a current grant. "owner": global only. */
export type Right = { who: "all" } | { who: "owner" }
  | { who: "projectOwner"; of: "project" | "quest"; fields: readonly string[] }
  | { who: "member"; of: "project" | "quest" | "leader" | "server"; fields: readonly string[] }
const all = { who: "all" } as const, owner = { who: "owner" } as const
const projectOwner = <const O extends "project" | "quest">(of: O, ...fields: string[]) => ({ who: "projectOwner", of, fields }) as const
const member = <const O extends "project" | "quest" | "leader" | "server">(of: O, ...fields: string[]) => ({ who: "member", of, fields }) as const

/** What of a God's settings a member may change. Not here, so only for the owner: the repository and its branch, whether and
 *  where it goes live, the archive, and the words about models: the God reads them as the owner's own, so they could tell it
 *  to do in the owner's name what a member may not. */
export const SETTINGS = ["name", "rule", "servers", "models", "voiceDelivery", "allowed", "fallback"] as const satisfies readonly (keyof Project)[]

export const ORDERS = {
  // Talking and looking.
  say: all, brainstorm: all, older: all, "quests.older": all, search: all, typing: all, feast: all, news: all, look: all, "push.look": all, "watch.servers": all,
  "god.captionStyle": all,
  "inbox.priority": owner,
  "inbox.snooze": projectOwner("project", "project", "key", "at", "trigger"),
  "note.retry": projectOwner("project", "project", "id", "retrySeq", "sameAs"),
  // The daily work.
  "quest.retryPreview": member("quest", "id", "what", "ticket"),
  "quest.watch": member("quest", "id", "watching"),
  "quest.deadline": owner,
  quest: member("quest", "id", "what", "text", "confirmation", "clientId"),
  project: member("project", "id", ...SETTINGS),
  "project.delete": owner,
  logo: member("project", "project", "pick", "file"),
  server: member("server", "id", "on"),
  leader: member("leader", "id", "name", "field", "avatar"),
  tavern: member("project", "project", "text", "clientId"),
  answer: projectOwner("quest", "quest", "question", "text"),
  // Servers and money.
  "agent.say": owner,
  "rent.archive": owner,
  "server.gone": owner, "agent.code": owner, "agent.revoke": owner, "agent.list": owner, "server.quiet": owner, rent: owner, "rent.of": owner, "rent.key": owner, "rent.key.gone": owner, "rent.console": owner, "rent.sleep": owner, "rent.wake": owner, "rent.stop": owner, "rent.go": owner, "rent.end": owner, "rent.retire": owner,
  // Models: quest overrides, favourite stars and hearing checks stay owner-only.
  words: owner, "word.add": owner, word: owner, "word.gone": owner,
  "quest.model": owner, "model.star": owner, "model.hear": owner,
  // The rules about models: the God reads them as the owner's own words.
  teach: owner, "teach.allow": owner, "teach.try": owner,
  // Memory and schedules: adding to memory (the God trusts it like the owner's words), taking it away, schedules, routines, starting afresh, and what the nightly care suggests or did.
  "memory.add": owner, "memory.forget": owner, "leader.forget": owner, fresh: owner, schedule: owner, "schedule.run": owner, "routine.undo": owner, suggestion: owner, habit: owner, "habit.gone": owner,
  // The God's own folder holds things of all Gods.
  home: owner, "home.local": owner, "home.list": owner, "home.read": owner, "home.save": owner, "home.history": owner, "home.takeBack": owner, "home.refresh": owner,
  // Only the owner gets the read-only explanation for legacy to-do orders.
  todo: owner,
  // Skills: the library and server sync stay owner-only.
  "skills.draft": owner,
  "skills.list": owner, "skills.gateway": owner, "skills.look": owner, "skills.text": owner, "skills.accept": owner, "skills.take": owner,
  // People and access.
  "people.add": projectOwner("project", "project", "email", "role", "peopleRev"),
  "people.unadd": projectOwner("project", "project", "email", "peopleRev"),
  "people.remove": projectOwner("project", "project", "user", "peopleRev"),
  "people.role": owner,
  "people.inviteOwner": owner,
} as const satisfies Record<string, Right>
export type OrderName = keyof typeof ORDERS

/** Every move on a quest. "own": only on a quest that came from their own wish. */
export const MOVES = {
  say: "member", change: "member", pause: "member", resume: "member", again: "member", anyway: "member", later: "member", make: "member",
  go: "own", model: "own", stop: "own",
  push: "projectOwner", join: "owner", first: "projectOwner", back: "owner",
} as const satisfies Record<ActionWhat, "member" | "own" | "projectOwner" | "owner">
const NAMES = Object.keys(MOVES) as ActionWhat[]

/** The moves of a member on this quest. What the owner stopped is started again only by the owner, and what was taken back is never just started again. */
export function moves(q: Pick<Quest, "by" | "state" | "undo">, me: string, projectOwner = false): ActionWhat[] {
  const own = q.by === me
  return NAMES.filter(m => MOVES[m] === "member" ? m !== "again" || (!q.undo && (q.state !== "stopped" || own))
    : MOVES[m] === "own" ? own : MOVES[m] === "projectOwner" && projectOwner)
}

/** Whether the one who looks may do this. Only what a member is sent says what they may; the owner may do all. */
export const can = (q: Pick<Quest, "may">, what: ActionWhat) => !q.may || q.may.includes(what)

/** Whether this is the owner. Without anybody it is a page that is shown for a check, which is the owner's. */
export const isOwner = (me: Pick<User, "role"> | undefined) => !me || me.role === "owner"
