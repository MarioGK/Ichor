import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { checkProductDocs } from "../product-docs.ts"

checkProductDocs()

const root = resolve(import.meta.dir, "..", "..")
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8")
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const guide = read("docs/product/conversation.md")
for (const heading of ["## What happens after Send", "## One wish, one place to follow it", "## Continuity"]) {
  need(guide.includes(heading), `conversation.md must keep the "${heading}" section`)
}

const start = guide.indexOf("## Continuity")
const rest = guide.slice(start + "## Continuity".length)
const next = rest.search(/\n##\s/)
const section = next >= 0 ? rest.slice(0, next) : rest

// Implementation and proof links for proactive follow-ups.
const links = [
  "../../src/todos.ts",
  "../../src/god/prompt.ts",
  "../../deploy/tests/todo-progress.ts",
  "../../deploy/tests/todo-conversation.ts",
  "../../deploy/tests/todo-wake-answer.ts",
  "../../deploy/tests/todo-conflicts.ts",
  "../../deploy/tests/todo-quest-privacy.ts",
]
for (const href of links) {
  need(section.includes(`](${href})`), `Continuity must link ${href}`)
  need(existsSync(resolve(root, "docs/product", href)), `Continuity link target is missing: ${href}`)
}

// The linked implementation keeps the documented owner-only list, limits and wake rules.
const todos = read("src/todos.ts")
for (const marker of [
  "export const MAX_OPEN = 20",
  "export const MAX_TEXT = 200",
  "export const KEEP_ENDED_MS = 7 * 86_400_000",
  "export function buildTodoState",
  "export function todosDue",
  "export function settleClosedTodoWake",
  "export function applyGodTodos",
  "export function setOwnerTodo",
  "recordTodoMissed",
]) need(todos.includes(marker), `src/todos.ts is missing the documented implementation: ${marker}`)

const prompt = read("src/god/prompt.ts")
for (const marker of [
  "const scope = todoScope(p, notes)",
  'const showTodos = scope === "private"',
  "showTodos ? buildTodoState(p, tz) : undefined",
  "todoNews:",
]) need(prompt.includes(marker), `src/god/prompt.ts is missing the owner-only to-do prompt path: ${marker}`)

for (const rel of ["deploy/tests/todo-progress.ts", "deploy/tests/todo-conversation.ts"]) {
  need(read(rel).trim().length > 0, `${rel} must contain the proof for proactive follow-ups`)
}

// Owner-facing limits and behavior stay documented in Continuity.
for (const [topic, re] of [
  ["owner-only list and privacy", /owner-only[\s\S]*members and guests never see/i],
  ["20 open limit", /\b20 open\b/i],
  ["200 character limit", /\b200 characters\b/i],
  ["week of ended history", /\bweek of ended history\b/i],
  ["implicit commitments", /implicit commitment/i],
  ["changing instructions", /changing instructions/i],
  ["deferral", /deferral/i],
  ["duplicate handling", /duplicate handling/i],
  ["quest delivery versus follow-up after delivery", /`with`[\s\S]*`after`/i],
  ["evidence before completing", /\bevidence\b/i],
  ["explicit dates", /explicit date/i],
  ["owner corrections", /owner corrections/i],
  ["recovery when the list is full", /list is full/i],
  ["list maintenance versus idle work", /separate from starting work on an idle thread/i],
] as const) {
  need(re.test(section), `Continuity must keep explaining ${topic}`)
}

const models = read("docs/product/models.md")
const media = read("docs/product/media.md")
const both = `${models}\n${media}`

const voiceLinks = [
  "../../src/voice-delivery.ts",
  "../../src/orders/project.ts",
  "../../src/web/voice-delivery-settings.tsx",
  "../../src/engine/threads.ts",
  "../../src/files.ts",
  "../../deploy/tests/voice-delivery-settings.ts",
  "../../deploy/tests/voice-delivery-controls.ts",
  "../../deploy/tests/voice-delivery-routing.ts",
]
for (const link of voiceLinks)
  assert.ok(both.includes(`](${link})`), `Voice delivery guide is missing ${link}`)

for (const [page, text, phrases] of [
  ["models.md", models, [
    "Settings → Models",
    "Voice delivery",
    "Automatic",
    "Transcript only",
    "Reset to Automatic",
    "Opus 5.6",
    "receiving model",
    "speech-to-text proxy",
    "original recording",
    "recovery",
  ]],
  ["media.md", media, [
    "Voice delivery",
    "Automatic",
    "Transcript only",
    "receives the message",
    "speech-to-text proxy",
    "original recording",
    "recording bytes",
    "try again",
  ]],
] as const) {
  for (const phrase of phrases)
    assert.ok(text.includes(phrase), `${page} is missing "${phrase}"`)
}
