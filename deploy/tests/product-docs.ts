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
