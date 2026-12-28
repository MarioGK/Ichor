/**
 * Pure pending-message progress model for God chat.
 * Scoped strictly to the signed-in sender and workspace; zero DOM, React, or browser globals.
 */
import { hide } from "../../../secret.ts"
import type { Message, Project, Quest } from "../../../types.ts"
import type { OutboxItem } from "../../outbox.ts"

export type MessageProgress = {
  id: string
  at: number
  preview: string
  stage: "sending" | "waiting" | "processing" | "clarification" | "failed" | "answered" | "created" | "updated" | "matched" | "dropped"
  quests: Quest[]
  message?: Message
  queued?: OutboxItem
  reply?: Message
  reason?: string
}

export type MessageProgressInput = {
  project: Project
  person?: string
  messages: readonly Message[]
  quests: readonly Quest[]
  outbox: readonly OutboxItem[]
  questionIds: Iterable<string>
  sendingId?: string
}

export const ACTIVE_PROGRESS_STAGES: ReadonlySet<MessageProgress["stage"]> = new Set([
  "sending",
  "waiting",
  "processing",
  "clarification",
  "failed",
])

export function isActiveProgressStage(stage: MessageProgress["stage"]): boolean {
  return ACTIVE_PROGRESS_STAGES.has(stage)
}

function preview(item: Message | OutboxItem) {
  const text = hide(item.text).trim().replace(/\s+/g, " ")
  if (text) return text.length > 120 ? text.slice(0, 119).replace(/[\uD800-\uDBFF]$/, "") + "…" : text
  if (item.media?.length || ("files" in item && item.files?.length)) return "Attachment"
  return item.cites?.length ? "Citation" : "Message"
}

const byAge = (a: MessageProgress, b: MessageProgress) => a.at - b.at

export function messageProgress(input: MessageProgressInput): MessageProgress[] {
  const { project, person, messages, quests, outbox, questionIds, sendingId } = input
  if (!person) return []

  const reading = new Set(project.reading)
  const questions = new Set(questionIds)
  const confirmed = new Map(messages.map(m => [m.id, m]))
  const visible = new Map<string, Quest>()
  const byNote = new Map<string, Set<string>>()
  for (const q of quests) {
    if (q.project !== project.id) continue
    visible.set(q.id, q)
    for (const id of q.notes ?? []) {
      let links = byNote.get(id)
      if (!links) byNote.set(id, links = new Set())
      links.add(q.id)
    }
  }

  const active: MessageProgress[] = []
  const resolved: MessageProgress[] = []
  const pending = new Map<string, OutboxItem>()
  for (const item of outbox) {
    if (item.person === person && item.chat === project.id && item.target.project === project.id && !confirmed.has(item.id)) {
      pending.set(item.id, item)
    }
  }

  // Quest updates can arrive before either the note or its acknowledgement.
  function add(source: { message: Message } | { queued: OutboxItem }) {
    const { id, at } = "message" in source ? source.message : source.queued
    const outcome = "message" in source ? source.message.became : undefined
    const links = new Set<string>()
    if (outcome?.quest) links.add(outcome.quest)
    for (const extra of outcome?.also ?? []) links.add(extra.quest)
    for (const quest of byNote.get(id) ?? []) links.add(quest)
    const linked = [...links].flatMap(key => visible.get(key) ?? [])
    const replyId = outcome && "replyId" in outcome ? outcome.replyId : undefined
    const candidate = typeof replyId === "string" ? confirmed.get(replyId) : undefined
    const reply = candidate?.project === project.id && candidate.from === "god" && !candidate.other
      && !candidate.back && !candidate.todoOnly && (!candidate.to || candidate.to === person) ? candidate : undefined

    let stage: MessageProgress["stage"]
    if (outcome?.kind === "answer") stage = reply && questions.has(reply.id) ? "clarification" : "answered"
    else if (outcome?.kind === "steer") stage = "updated"
    else if (outcome?.kind === "same") stage = "matched"
    else if (outcome?.kind === "dropped") stage = "dropped"
    else if (outcome?.kind === "quest" || linked.length) stage = "created"
    else if ("queued" in source) stage = source.queued.wrong ? "failed" : sendingId === id ? "sending" : "waiting"
    else if (source.message.state === "failed") stage = "failed"
    else if (source.message.note === "open") stage = reading.has(id) ? "processing" : "waiting"
    else return // No recorded outcome for this historical message.

    const row: MessageProgress = { ...source, id, at, stage, quests: linked, preview: "", reply }
    if (stage === "failed") row.reason = "queued" in source ? "Could not send" : "Not answered"
    if (stage === "dropped" && outcome?.why) row.reason = hide(outcome.why).trim()
    if (isActiveProgressStage(stage)) {
      active.push(row)
    } else {
      resolved.push(row)
    }
  }

  for (const message of confirmed.values()) {
    if (message.project !== project.id || message.from !== "you" || message.by !== person) continue
    if (message.habit || message.manualHabit || message.wake || message.todo || message.todoOnly
      || message.other || message.back || message.hops) continue
    add({ message })
  }
  for (const queued of pending.values()) add({ queued })

  const rows = [...active.sort(byAge), ...resolved.sort((a, b) => byAge(b, a)).slice(0, 3)]
  for (const row of rows) row.preview = preview(row.message ?? row.queued!)
  return rows
}
