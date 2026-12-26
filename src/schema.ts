/** The collections at TerraScale. What is searched or sorted there has a field; the rest of a document travels with it. */
import { defineCollection, field } from "@terrascale/sdk"
import type { Kind } from "./types.ts"

const rev = field.whole()
const at = field.whole()
const project = field.text()
export const collections = {
  server: defineCollection({ name: "servers", mode: "hybrid", fields: { rev, on: field.bool() } }),
  project: defineCollection({ name: "projects", mode: "hybrid", fields: { rev, name: field.text(), url: field.text() } }),
  message: defineCollection({ name: "messages", mode: "hybrid", fields: { rev, project, at, note: field.text(), text: field.text({ searchable: true }) }, indexes: [{ name: "by_project", fields: ["project", "at"] }] }),
  quest: defineCollection({ name: "quests", mode: "hybrid", fields: { rev, project, at, n: field.whole(), state: field.text(), title: field.text({ searchable: true }) }, indexes: [{ name: "by_project", fields: ["project", "at"] }] }),
  task: defineCollection({ name: "tasks", mode: "hybrid", fields: { rev, quest: field.text(), n: field.whole(), state: field.text() }, indexes: [{ name: "by_quest", fields: ["quest", "n"] }] }),
  leader: defineCollection({ name: "leaders", mode: "hybrid", fields: { rev, project, name: field.text(), level: field.whole() } }),
  tavern: defineCollection({ name: "tavern", mode: "hybrid", fields: { rev, project, at }, indexes: [{ name: "by_project", fields: ["project", "at"] }] }),
  user: defineCollection({ name: "users", mode: "hybrid", fields: { rev, email: field.text(), role: field.text() } }),
  room: defineCollection({ name: "rooms", mode: "hybrid", fields: { rev, name: field.text(), at } }),
  media: defineCollection({ name: "media", mode: "hybrid", fields: { rev, name: field.text(), type: field.text(), at } }),
  routine: defineCollection({ name: "routines", mode: "hybrid", fields: { rev, project, kind: field.text(), state: field.text(), at } }),
  habit: defineCollection({ name: "habits", mode: "hybrid", fields: { rev, project, on: field.bool(), at } }),
  todo: defineCollection({ name: "todos", mode: "hybrid", fields: { rev, project, state: field.text(), order: field.whole(), at }, indexes: [{ name: "by_project", fields: ["project", "order"] }] }),
  schedule: defineCollection({ name: "schedules", mode: "hybrid", fields: { rev, on: field.bool() } }),
  settings: defineCollection({ name: "settings", mode: "hybrid", fields: { rev } }),
} satisfies Record<Kind, unknown>
export const kinds = Object.keys(collections) as Kind[]
