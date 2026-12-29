/** Every web stylesheet and page is covered, including lazy routes. */
import { Glob } from "bun"
import ts from "typescript"

function channel(byte: number): number {
  const s = byte / 255
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4
}

function luminance(hex: string): number {
  let s = hex.trim().replace(/^#/, "")
  if (s.length === 3) s = s.replace(/./g, c => c + c)
  if (!/^[0-9a-fA-F]{6}$/.test(s)) throw new Error(`Invalid hex color: ${hex}`)
  const r = parseInt(s.slice(0, 2), 16)
  const g = parseInt(s.slice(2, 4), 16)
  const b = parseInt(s.slice(4, 6), 16)
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b)
}

/** WCAG 2.x contrast ratio between two #rrggbb (or #rgb) colors. */
function ratio(ink: string, ground: string): number {
  const l1 = luminance(ink)
  const l2 = luminance(ground)
  const hi = Math.max(l1, l2)
  const lo = Math.min(l1, l2)
  return (hi + 0.05) / (lo + 0.05)
}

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
  space-half space-hair spin pulse sweep flow flash ignite halo highlight hero-stance dot-delay saving-delay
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

let contrastPairs = 0
function contrast(ink: string, ground: string) {
  const a = values.get(ink)
  const b = values.get(ground)
  if (!a || !b) return
  const pair = `${TOKENS}:${a.line} --${ink} on --${ground} (line ${b.line})`
  try {
    const score = ratio(a.value, b.value)
    contrastPairs++
    if (score < 4.5) errors.push(`${pair} is ${score.toFixed(3)}:1, needs 4.5:1`)
  } catch (error) {
    errors.push(`${pair} ${error}`)
  }
}

if (values.get("ground")?.value !== "#000000") errors.push("OLED ground must be black")
for (const name of ["blood", "live", "bright", "blood-bright"]) {
  const hex = values.get(name)?.value ?? ""
  const [r, g, b] = hex.slice(1).match(/../g)?.map(c => parseInt(c, 16)) ?? []
  if (r === undefined || g === undefined || b === undefined || r < 180 || Math.max(g, b) > r / 2 || Math.abs(b - g) > 20) {
    errors.push(`--${name} must stay crimson red (${hex})`)
  }
}
// SVGs inside <image> cannot inherit CSS variables. Keep the fallback badges
// on the same crimson and silver ramp as the rest of the app.
const badgeFills = new Set(["blood-mid", "blood", "blood-bright", "dim", "text-2", "text"].map(k => values.get(k)?.value))
const badges = [...new Glob("src/web/sigils/*.svg").scanSync(".")]
if (!badges.length) errors.push("Workspace badges missing")
for (const file of badges) {
  const svg = await Bun.file(file).text()
  const fills = new Set([...svg.matchAll(/fill="([^"]+)"/g)].map(m => m[1]!))
  if (!fills.has(values.get("blood")?.value ?? "")) errors.push(`${file} needs a crimson base`)
  for (const fill of fills) if (!badgeFills.has(fill)) errors.push(`${file} unknown badge colour ${fill}`)
}
for (const ink of ["text", "text-2", "dim", "blood-bright", "bright"]) {
  for (const ground of ["ground", "plate", "plate-2", "raise", "blood-soft", "mine"]) contrast(ink, ground)
}
contrast("gold", "gold-soft")
contrast("gold-ink", "gold")
contrast("text", "blood")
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
  // Only the kit and chat have sub-grid separators and their own live indicators.
  const compact = file === "src/web/game/kit.css" || file === "src/web/game/chat.css"
  for (const m of text.matchAll(/(?<![\w-])(?:padding[\w-]*|(?:row-|column-)?gap)\s*:[^;{}]+/gi)) {
    for (const px of m[0].matchAll(/[\d.]+px\b/gi)) {
      if (px[0] === "0px" || (compact && /^(1|2)px$/.test(px[0]))) continue
      errors.push(file + ":" + line(text, m.index) + " use spacing tokens: " + m[0].trim())
      break
    }
  }
  reject(file, text, /\btransition(?:-duration|-delay)?\s*:[^;{}]*?\d(?:ms|s)\b/gi, "use --move or --move-fast")
  for (const m of text.matchAll(/\banimation(?:-duration|-delay)?\s*:[^;{}]*?\d(?:ms|s)\b/gi)) {
    if (compact && /^(?:animation: (?:gkSpin 750ms|gkPulse 1\.6s|gchat-pulse 1\.[35]s|gchat-flash 1\.1s)|animation-delay: 0\.(18|36)s)$/.test(m[0])) continue
    errors.push(file + ":" + line(text, m.index) + " use a motion token: " + m[0])
  }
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

// Controls such as the recording pad need native events. Ordinary
// actions, panels and tabs must come from the kit, including in lazy pages.
const parts = "Button|Plate|Field|Tag|Tabs|Sheet|Dialog|List|Empty|Skeleton|Toast|Meter|Tip"
const duplicate = new RegExp(`\\b(?:function|class|const|let|var)\\s+(?:${parts}|Card|Modal|Badge)\\b`, "g")
const kit = await Bun.file(KIT).text()
// Parse labels independently of class names, attribute order and arrows in callbacks.
function checkActions(file: string, text: string) {
  if (!text.includes("<button")) return
  const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX)
  function visit(node: ts.Node) {
    if (ts.isJsxElement(node) && node.openingElement.tagName.getText(source) === "button") {
      const attrs = node.openingElement.attributes.properties
      const has = (name: string) => attrs.some(a => ts.isJsxAttribute(a) && a.name.getText(source) === name)
      const children = node.children.filter(child => !ts.isJsxText(child) || child.text.trim().length > 0)
      const label = children.length === 1 && children.some(child => {
        if (ts.isJsxText(child)) return /[a-z]/i.test(child.text)
        if (!ts.isJsxExpression(child) || !child.expression) return false
        const e = child.expression
        return ts.isStringLiteralLike(e) || (ts.isConditionalExpression(e) &&
          ts.isStringLiteralLike(e.whenTrue) && ts.isStringLiteralLike(e.whenFalse))
      })
      function literal(name: string) {
        for (const a of attrs) {
          if (ts.isJsxAttribute(a) && a.name.getText(source) === name && a.initializer &&
            ts.isStringLiteral(a.initializer)) return a.initializer.text
        }
        return ""
      }
      const classes = literal("className").split(/\s+/)
      const styledAction = classes.some(name => ["go", "quiet", "button", "gk-btn"].includes(name))
      // Preserve focus refs, segmented toggles, menu keyboard navigation and the inline chat reply.
      const specialized = has("ref") || has("aria-pressed") || literal("role") === "menuitem" ||
        (file === "src/web/game/chat.tsx" && classes.includes("gchat-ask-reply"))
      // A retry can have both an icon and a label wrapped in a span.
      const retry = children.some(child => /\bTry again\b/i.test(child.getText(source)))
      if (retry || (!specialized && (label || styledAction))) {
        errors.push(file + ":" + line(text, node.getStart(source)) + " use Button for ordinary actions")
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(source)
}
for (const name of parts.split("|")) {
  if (!kit.includes(`export function ${name}`)) errors.push(`${KIT}:1 missing shared ${name}`)
}
for (const file of new Glob("src/web/**/*.tsx").scanSync(".")) {
  const text = await Bun.file(file).text()
  reject(file, text, /\bfontSize:\s*(?:\d[\d.]*|["']\d[\d.]*px["'])/g, "use a type token")
  reject(file, text, /\b(?:gap|rowGap|columnGap|padding\w*)\s*:\s*(?:[1-9]\d*|["'][^"']*\dpx)/g, "use spacing tokens")
  reject(file, text, /\b(?:transition|animation)(?:Duration|Delay)?\s*:\s*["'][^"']*\d(?:ms|s)\b/g, "use motion tokens")
  reject(file, text, /\b(?:color|background|backgroundColor|borderColor):\s*["'](?:#|rgba?\(|hsla?\()/gi, "use a colour token")
  if (file === KIT) continue
  checkActions(file, text)
  reject(file, text, duplicate, "use the shared kit part")
  for (const tag of text.matchAll(/<[a-z]+\b[^<>]*?role=["'](tablist|tab)["'][^<>]*/g)) {
    const part = tag[1] === "tablist" ? "gk-tabs" : "gk-tab"
    if (!tag[0].includes(part)) errors.push(`${file}:${line(text, tag.index)} use Tabs or its shared ${part} style`)
  }
  reject(file, text, /\bclassName=["'](?:card|plate|tabs|field|tag|dialog|sheet|toast|skeleton|empty)["']/g, "use the kit")
}

// Standalone recovery has to carry the same stylesheet before the network fails.
if (errors.length) throw new Error(errors.join("\n"))
const { serviceWorkerSource, recoveryStyle } = await import("../../src/recovery-style.ts")
if (!serviceWorkerSource().includes(recoveryStyle) || !recoveryStyle.includes(await Bun.file(TOKENS).text())) {
  throw new Error("src/web/sw.js:1 offline recovery must embed the War Table tokens")
}
console.log(`War Table covers all ${MOVED.length} web stylesheets, ${badges.length} badges and shared parts. All ${contrastPairs} contrast pairs meet 4.5:1.`)
