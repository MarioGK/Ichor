import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { checkProductDocs } from "../product-docs.ts"

checkProductDocs()

const dir = join(import.meta.dir, "..", "..", "docs", "product")
const read = (page: string) => readFileSync(join(dir, page), "utf8")
const models = read("models.md")
const media = read("media.md")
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
