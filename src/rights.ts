import type { ActionWhat } from "./status.ts"
import type { Project, Quest, User } from "./types.ts"

export type Right = { who: "all" } | { who: "owner" }
  | { who: "projectOwner"; of: "project" | "quest"; fields: readonly string[] }
  | { who: "member"; of: "project" | "quest" | "leader" | "server"; fields: readonly string[] }
const all = { who: "all" } as const, owner = { who: "owner" } as const
const projectOwner = <const O extends "project" | "quest">(of: O, ...fields: string[]) => ({ who: "projectOwner", of, fields }) as const
const member = <const O extends "project" | "quest" | "leader" | "server">(of: O, ...fields: string[]) => ({ who: "member", of, fields }) as const

export const SETTINGS = ["name", "rule", "servers", "models", "voiceDelivery", "allowed", "fallback"] as const satisfies readonly (keyof Project)[]

export const ORDERS = {
  say: all, brainstorm: all, older: all, "quests.older": all, search: all, typing: all, feast: all, news: all, look: all, "push.look": all, "watch.servers": all,
  "god.captionStyle": all,
  "inbox.priority": owner,
  "inbox.snooze": projectOwner("project", "project", "key", "at", "trigger"),
  "note.retry": projectOwner("project", "project", "id", "retrySeq", "sameAs"),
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
  "agent.say": owner,
  "rent.archive": owner,
  "server.gone": owner, "agent.code": owner, "agent.revoke": owner, "agent.list": owner, "server.quiet": owner, rent: owner, "rent.of": owner, "rent.key": owner, "rent.key.gone": owner, "rent.console": owner, "rent.sleep": owner, "rent.wake": owner, "rent.stop": owner, "rent.go": owner, "rent.end": owner, "rent.retire": owner,
  words: owner, "word.add": owner, word: owner, "word.gone": owner,
  "quest.model": owner, "model.star": owner, "model.hear": owner,
  teach: owner, "teach.allow": owner, "teach.try": owner,
  "memory.add": owner, "memory.forget": owner, "leader.forget": owner, fresh: owner, schedule: owner, "schedule.run": owner, "routine.undo": owner, suggestion: owner, habit: owner, "habit.gone": owner,
  home: owner, "home.local": owner, "home.list": owner, "home.read": owner, "home.save": owner, "home.history": owner, "home.takeBack": owner, "home.refresh": owner,
  todo: owner,
  "skills.draft": owner,
  "skills.list": owner, "skills.gateway": owner, "skills.look": owner, "skills.text": owner, "skills.accept": owner, "skills.take": owner,
  "people.add": projectOwner("project", "project", "email", "role", "peopleRev"),
  "people.unadd": projectOwner("project", "project", "email", "peopleRev"),
  "people.remove": projectOwner("project", "project", "user", "peopleRev"),
  "people.role": owner,
  "people.inviteOwner": owner,
} as const satisfies Record<string, Right>
export type OrderName = keyof typeof ORDERS

export const MOVES = {
  say: "member", change: "member", pause: "member", resume: "member", again: "member", anyway: "member", later: "member", make: "member",
  go: "own", model: "own", stop: "own",
  push: "projectOwner", join: "owner", first: "projectOwner", back: "owner",
} as const satisfies Record<ActionWhat, "member" | "own" | "projectOwner" | "owner">
const NAMES = Object.keys(MOVES) as ActionWhat[]

export function moves(q: Pick<Quest, "by" | "state" | "undo">, me: string, projectOwner = false): ActionWhat[] {
  const own = q.by === me
  return NAMES.filter(m => MOVES[m] === "member" ? m !== "again" || (!q.undo && (q.state !== "stopped" || own))
    : MOVES[m] === "own" ? own : MOVES[m] === "projectOwner" && projectOwner)
}

export const can = (q: Pick<Quest, "may">, what: ActionWhat) => !q.may || q.may.includes(what)

export const isOwner = (me: Pick<User, "role"> | undefined) => !me || me.role === "owner"
