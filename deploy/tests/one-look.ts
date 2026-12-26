/** Every web stylesheet and page is covered, including lazy routes. */
import { Glob } from "bun"
import { ratio } from "../../src/looks/measure.ts"

const TOKENS = "src/web/design/tokens.css"
const MOVED = [...new Glob("src/web/**/*.css").scanSync(".")].filter(file => file !== TOKENS)
const KIT = "src/web/game/kit.tsx"
const required = `
  ground plate plate-2 raise seam seam-2 shadow scrim road text text-2 dim silver-mid silver silver-bright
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

function reject(file: string, text: string, pattern: RegExp, reason: string) {
  for (const m of text.matchAll(pattern)) {
    errors.push(`${file}:${line(text, m.index)} ${reason}: ${m[0].trim()}`)
  }
}

const rawColour = /#(?:[\da-f]{3,4}|[\da-f]{6}|[\da-f]{8})\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\s*\(/gi
const rawSize = /\bfont(?:-size)?\s*:[^;{}]*?\d+(?:\.\d+)?px\b/gi
for (const file of MOVED) {
  const text = await css(file)
  reject(file, text, rawColour, "use a colour token")
  reject(file, text, rawSize, "use a type token")
  for (const m of text.matchAll(/--([\w-]+)\s*:/g)) {
    if (values.has(m[1]!)) errors.push(`${file}:${line(text, m.index)} redefines --${m[1]}`)
  }
}
for (const file of ["src/web/style.css", "src/web/game/kit.css", "src/web/game/chat.css"]) {
  if (!MOVED.includes(file)) errors.push(`${file}:1 missing stylesheet`)
}
if (!(await css("src/web/style.css")).startsWith('@import "./design/tokens.css";')) {
  errors.push("src/web/style.css:1 import the shared tokens first")
}

// Controls such as map cities and the recording pad need native events. Ordinary
// actions, panels and tabs must come from the kit, including in lazy pages.
const parts = "Button|Plate|Field|Tag|Tabs|Sheet|Dialog|List|Empty|Skeleton|Toast|Meter|Tip"
const duplicate = new RegExp(`\\b(?:function|class|const|let|var)\\s+(?:${parts}|Card|Modal|Badge)\\b`, "g")
const kit = await Bun.file(KIT).text()
for (const name of parts.split("|")) {
  if (!kit.includes(`export function ${name}`)) errors.push(`${KIT}:1 missing shared ${name}`)
}
for (const file of new Glob("src/web/**/*.tsx").scanSync(".")) {
  const text = await Bun.file(file).text()
  reject(file, text, /\bfontSize:\s*(?:\d[\d.]*|["']\d[\d.]*px["'])/g, "use a type token")
  reject(file, text, /\b(?:color|background|backgroundColor|borderColor):\s*["'](?:#|rgba?\(|hsla?\()/gi, "use a colour token")
  if (file === KIT) continue
  reject(file, text, duplicate, "use the shared kit part")
  for (const tag of text.matchAll(/<[a-z]+\b[^<>]*?role=["'](tablist|tab)["'][^<>]*/g)) {
    const part = tag[1] === "tablist" ? "gk-tabs" : "gk-tab"
    if (!tag[0].includes(part)) errors.push(`${file}:${line(text, tag.index)} use Tabs or its shared ${part} style`)
  }
  reject(file, text, /<button\s+(?:type=["']button["']\s+)?onClick=/g, "use Button for ordinary actions")
  for (const action of text.matchAll(/<button\b[^<>]*?\bclassName=["']([^"']+)["']/g)) {
    // Focus restoration in the file viewer requires a native button ref.
    if (action[0].includes("ref={")) continue
    if (action[1]!.split(/\s+/).some(name => ["go", "quiet", "button", "gk-btn"].includes(name))) {
      errors.push(`${file}:${line(text, action.index)} use Button for ${action[1]}`)
    }
  }
  reject(file, text, /\bclassName=["'](?:card|plate|tabs|field|tag|dialog|sheet|toast|skeleton|empty)["']/g, "use the kit")
}

// Standalone recovery has to carry the same stylesheet before the network fails.
if (errors.length) throw new Error(errors.join("\n"))
const { serviceWorkerSource, recoveryStyle } = await import("../../src/recovery-style.ts")
if (!serviceWorkerSource().includes(recoveryStyle) || !recoveryStyle.includes(await Bun.file(TOKENS).text())) {
  throw new Error("src/web/sw.js:1 offline recovery must embed the War Table tokens")
}
console.log(`War Table covers all ${MOVED.length} web stylesheets and shared parts. All 15 contrast pairs meet 4.5:1.`)
