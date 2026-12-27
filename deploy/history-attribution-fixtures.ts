/** Raw store records shared by the SSR check and the independent browser review. */
import type { Kept } from "../src/engine/kept.ts"
import type { Message, User } from "../src/types.ts"
import { NOW, project } from "./made-up.ts"

export const names = {
  global: "Morgan Private", lead: "Grace Hopper", member: "Ada Lovelace",
  writer: "Alexandria Bartholomew-Montgomery-Fitzgerald", editor: "Lin Chen",
  remote: "Quarry Outsider", guest: "Una Guest",
}
export type Account = keyof typeof names
export const team = ["lead", "member", "writer", "editor"]
export const minute = (n: number) => NOW - (60 - n) * 60_000

export function records() {
  const users = Object.entries(names).map(([id, name]): User => ({
    id, name, role: id === "global" ? "owner" : "guest", email: id + "@example.invalid", at: 1,
  }))
  const projects = [
    { ...project, members: [...team], owners: ["lead"] },
    { ...project, id: "quarry", name: "Quarry", members: ["remote"] },
  ]
  const messages: Message[] = []
  function source(id: string, by: string, n: number, extra: Partial<Message> = {}) {
    messages.push({ id, project: project.id, from: "you", by, at: minute(n), note: "done", text: "Source " + id, ...extra })
    return id
  }
  function amendment(id: string, by: Account, n: number, extra?: Partial<Message>) {
    const text = "Refinement " + id
    return { at: minute(n), text, words: text, notes: [source(id, by, n - 1, extra)] }
  }
  const base: Kept = {
    id: "reports", project: project.id, n: 1, title: "Report authors", goal: "Show report authors.",
    state: "working", round: 1, at: minute(5), by: "member",
  }
  const finished: Kept = { ...base, state: "delivered", ended: minute(50), built: "Reports are ready." }
  const foreign = source("remote-note", "remote", 2, { project: "quarry" })
  const quests: Kept[] = [
    { ...base, notes: [source("original", "member", 1)], posting: { notes: 1, creator: "lead" },
      better: [
        amendment("dates", "writer", 10), amendment("titles", "editor", 14), amendment("links", "writer", 18),
        amendment("private-note", "global", 39, { ownerOnly: true, questChat: base.id }),
      ] },
    { ...finished, id: "exports", n: 2, title: "Export reports", notes: [source("export", "member", 3)],
      posting: { notes: 1, creator: "member" }, better: [amendment("format", "member", 22)] },
    { ...finished, id: "legacy", n: 3, title: "Earlier reports", notes: ["lost-note"],
      better: [amendment("retained", "editor", 26)] },
    { ...finished, id: "automatic", n: 4, title: "Scheduled report",
      notes: [source("schedule", "lead", 4, { habit: "daily" })] },
    { ...finished, id: "missing", n: 5, title: "Old ledger", by: "deleted-account",
      notes: [source("orphan", "deleted-account", 2)], posting: { notes: 1, creator: "deleted-account" } },
    { ...finished, id: "mixed", n: 6, title: "Index reports", notes: [foreign] },
    { ...finished, id: "remote-quest", project: "quarry", title: "Quarry ledger", by: "remote", notes: [foreign] },
  ]
  return { users, projects, messages, quests }
}

export function forbidden(owner: boolean, writerVisible = true) {
  const values = ["@example.invalid", "private-note", "remote-note", "remote-quest", "Quarry ledger",
    names.remote, "deleted-account", ...records().messages.map(m => m.text)]
  if (!owner) values.push(names.global)
  if (!writerVisible) values.push(names.writer)
  for (const n of [...(owner ? [] : [38, 39]), ...(writerVisible ? [] : [9, 10, 17, 18])]) {
    const date = new Date(minute(n))
    values.push(String(date.getTime()), date.toISOString(), display(date))
  }
  return values
}

function display(date: Date) {
  return date.toLocaleString([], {
    year: "numeric", month: "short", day: "numeric", hour: "2-digit", minute: "2-digit",
  })
}

/** Expected credits are independent of the saved documents and the production resolver. */
export function expected(id: string, owner: boolean, writerVisible = true) {
  const row = (role: string, label: string, name: string, n: number) => {
    const date = new Date(minute(n))
    return { role, label, name, iso: date.toISOString(), time: display(date) }
  }
  const contribution = (name: string, n: number) => row("contributor", "Contributed by", name, n)
  if (id === "reports") return [
    row("requester", "Requested by", names.member, 1), row("creator", "Created by", names.lead, 5),
    ...(writerVisible ? [contribution(names.writer, 10)] : []),
    contribution(names.editor, 14),
    ...(writerVisible ? [contribution(names.writer, 18)] : []),
    ...(owner ? [contribution(names.global, 39)] : []),
  ]
  if (id === "exports") return [
    row("requester", "Requested by", names.member, 3), row("creator", "Created by", names.member, 5),
    contribution(names.member, 22),
  ]
  if (id === "legacy") return [contribution(names.editor, 26)]
  return []
}
