import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { checkProductDocs } from "../product-docs.ts"

checkProductDocs()

const dir = join(import.meta.dir, "..", "..", "docs", "product")
const readPage = (page: string) => readFileSync(join(dir, page), "utf8")
const models = readPage("models.md")
const media = readPage("media.md")
const both = `${models}\n${media}`

const voiceLinks = [
  "../../src/voice-delivery.ts",
  "../../src/types.ts",
  "../../src/orders/project.ts",
  "../../src/web/voice-delivery-settings.tsx",
  "../../src/engine/threads.ts",
  "../../src/files.ts",
  "../../src/sound.ts",
  "../../src/hearing.ts",
  "../../src/t3.ts",
  "../../src/web/voice-message.tsx",
  "../../src/web/attach.ts",
  "../../deploy/tests/voice-delivery-settings.ts",
  "../../deploy/tests/voice-delivery-controls.ts",
  "../../deploy/tests/voice-delivery-routing.ts",
  "../../deploy/tests/voice-message.ts",
  "../../deploy/tests/large-audio-hearing.ts",
  "../../deploy/tests/model-hearing.ts",
  "../../deploy/tests/sound.ts",
  "../../deploy/tests/voice-send-parity.ts",
]
for (const link of voiceLinks)
  assert.ok(both.includes(`](${link})`), `Voice delivery guide is missing ${link}`)

for (const [page, text, phrases] of [
  ["models.md", models, [
    "Settings → Models",
    "Voice delivery",
    "Automatic",
    "Transcript only",
    "Audio without transcription",
    "three choices",
    "Reset to Automatic",
    "Opus 5.6",
    "workspace access",
    "receiving model",
    "actual provider route",
    "fresh hearing evidence",
    "30 days",
    "typed text",
    "Dictation",
    "speech-to-text proxy",
    "original recording",
    "playback",
    "never silently transcribes",
    "incomplete message",
    "10 files",
    "50 MB",
    "8 sound attachments",
    "20 MB",
    "30 MB",
    "10 MB",
    "Hears sound",
    "Details",
    "Owner-only",
    "Try again",
    "uncertain-delivery reconciliation",
    "recovery",
  ]],
  ["media.md", media, [
    "Voice delivery",
    "Automatic",
    "Transcript only",
    "Audio without transcription",
    "three choices",
    "workspace access",
    "receives the message",
    "fresh hearing evidence",
    "30 days",
    "typed text",
    "Dictation",
    "speech-to-text proxy",
    "original recording",
    "playback",
    "recording bytes",
    "never silently transcribes",
    "incomplete message",
    "10 files",
    "50 MB",
    "8 sound attachments",
    "20 MB",
    "30 MB",
    "10 MB",
    "Hears sound",
    "Details",
    "Try again",
    "Sound delivery is unknown",
    "speech proxy and try again",
  ]],
] as const) {
  for (const phrase of phrases)
    assert.ok(text.includes(phrase), `${page} is missing "${phrase}"`)
}

const root = resolve(import.meta.dir, "..", "..")
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8")
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const guide = read("docs/product/conversation.md")
const heading = "## What happens after Send"
const at = guide.indexOf(heading)
need(at >= 0, `conversation.md must keep the "${heading}" section`)
const rest = guide.slice(at + heading.length)
const next = rest.search(/\n##\s/)
const section = next >= 0 ? rest.slice(0, next) : rest

// Implementation and proof links for the live map message list.
for (const href of [
  "../../src/web/atlas/message-progress.tsx",
  "../../deploy/tests/atlas-message-progress.ts",
]) {
  need(section.includes(`](${href})`), `What happens after Send must link ${href}`)
  need(existsSync(resolve(root, "docs/product", href)), `What happens after Send link target is missing: ${href}`)
}
need(read("src/web/atlas/message-progress.tsx").trim().length > 0, "src/web/atlas/message-progress.tsx must contain the map message list")
need(read("deploy/tests/atlas-message-progress.ts").trim().length > 0, "deploy/tests/atlas-message-progress.ts must contain the map message list proof")

for (const [topic, re] of [
  ["the signed-in person's map list", /signed-in person[\s\S]*own pending messages/i],
  ["real sending, waiting, processing, clarification and failure states", /\*\*Sending\*\*[\s\S]*\*\*Waiting\*\*[\s\S]*\*\*Processing\*\*[\s\S]*\*\*Clarification\*\*[\s\S]*\*\*Failed\*\*/],
  ["no invented percentages", /never invents percentages/i],
  ["clarification through the existing requests strip", /requests strip[\s\S]*\*\*Answer\*\*[\s\S]*(?:does not add a second answer form|existing question controls)/i],
  ["offline recovery across reloads", /slow or offline[\s\S]*across reloads[\s\S]*when the connection returns/i],
  ["eligible Try again versus rejected Edit and Delete", /\*\*Try again\*\*[\s\S]*\*\*Edit\*\*[\s\S]*\*\*Delete\*\*/],
  ["direct answers", /direct answer[\s\S]*answered/i],
  ["existing quest matches and updates", /created, matched or updated/i],
  ["multiple quest links", /multiple quests from one message/i],
  ["folded latest three outcomes", /latest three outcomes stay visible[\s\S]*older outcomes are folded/i],
  ["privacy of the list", /only the signed-in person’s own messages|No other member’s outgoing messages/i],
] as const) {
  need(re.test(section), `What happens after Send must explain ${topic}`)
}
