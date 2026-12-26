/** Add each page here as it adopts the shared kit and tokens. */
import { Glob } from "bun"
import { ratio } from "../../src/looks/measure.ts"

const MOVED = [
  "src/web/game/kit.css",
  "src/web/game/chat.css",
]
const TOKENS = "src/web/design/tokens.css"
const required = `
  ground plate plate-2 raise seam seam-2 text text-2 dim silver-mid silver silver-bright
  gold ask gold-soft gold-border gold-ink blood live bright blood-bright blood-border blood-soft
  blood-deep blood-mid mine mine-seam bad bad-bright bad-border bad-soft done done-ink done-border done-soft
  wait wait-soft wait-border calm calm-soft calm-border
  hist-planning hist-preparing hist-building hist-repairing hist-judging hist-room hist-quest hist-owner hist-live hist-other hist-unknown
  font-head font-body mono size-1 size-2 size-3 size-4 size-5 size-6
  space-1 space-2 space-3 space-4 space-5 space-6 tap round cut-sm cut-md cut-lg move-fast move
`.trim().split(/\s+/)

async function css(file: string) {
  const source = Bun.file(file)
  if (!await source.exists()) throw new Error(`${file}:1 missing stylesheet`)
  // Preserve line numbers and offsets when ignoring examples in comments.
  return (await source.text()).replace(/\/\*[\s\S]*?\*\//g, comment => comment.replace(/[^\n]/g, " "))
}

function line(text: string, index: number) {
  return text.slice(0, index).split("\n").length
}

const errors: string[] = []
const source = await css(TOKENS)
const root = /:root\s*\{([^}]*)\}/.exec(source)
if (!root) throw new Error(`${TOKENS}:1 missing :root`)
const values = new Map<string, { value: string, line: number }>()
for (const m of root[1]!.matchAll(/--([\w-]+)\s*:\s*([^;]+)/g)) {
  const offset = source.indexOf("{", root.index) + 1 + m.index
  values.set(m[1]!, { value: m[2]!.trim(), line: line(source, offset) })
}
for (const name of required) {
  if (!values.get(name)?.value) errors.push(`${TOKENS}:${line(source, root.index)} missing --${name} in :root`)
}

function contrast(ink: string, ground: string) {
  const a = values.get(ink)
  const b = values.get(ground)
  if (!a || !b) return
  const pair = `${TOKENS}:${a.line} --${ink} on --${ground} (line ${b.line})`
  try {
    const score = ratio(a.value, b.value)
    if (score < 4.5) errors.push(`${pair} is ${score.toFixed(3)}:1, needs 4.5:1`)
  } catch (error) {
    errors.push(`${pair} ${error}`)
  }
}

for (const ink of ["text", "text-2", "dim"]) {
  for (const ground of ["ground", "plate", "plate-2"]) contrast(ink, ground)
}
contrast("gold", "gold-soft")
contrast("gold-ink", "gold")
contrast("text", "blood")
contrast("blood-bright", "plate")
contrast("bad-bright", "bad-soft")
contrast("done-ink", "done-soft")

const files = new Set(MOVED)
for (const file of new Glob("src/web/**/*.css").scanSync(".")) files.add(file)
let colours = 0
let sizes = 0
for (const file of files) {
  if (file === TOKENS) continue
  const text = await css(file)
  const rawColour = /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(?:rgba?|hsla?)\s*\(/gi
  const rawSize = /\bfont-size\s*:[^;{}]*?\d+(?:\.\d+)?px\b/gi
  for (const pattern of [rawColour, rawSize]) {
    for (const match of text.matchAll(pattern)) {
      if (MOVED.includes(file)) {
        errors.push(`${file}:${line(text, match.index)} use a token for ${match[0]}`)
      } else if (pattern === rawColour) colours++
      else sizes++
    }
  }
}
console.log(`Outside MOVED, ${colours} hand-made colours and ${sizes} pixel font sizes remain.`)
if (errors.length) throw new Error(errors.join("\n"))
console.log(`War Table covers ${MOVED.length} stylesheets. All 15 contrast pairs meet 4.5:1.`)
