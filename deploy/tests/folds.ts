/** Every fold (<details><summary>) uses the shared forged down icon instead of the browser triangle. */
import { Glob } from "bun"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { Icon } from "../../src/web/icons.tsx"
import { Known } from "../../src/web/settings/known.tsx"

const REPO = join(import.meta.dir, "../..")
const HAS_DOWN = /<(?:Icon|Glyph)\b[^>]*\bname=(?:"down"|'down'|\{"down"\}|\{'down'\})/
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "")

function isFolderFold(src: string, summaryIdx: number): boolean {
  const before = src.slice(Math.max(0, summaryIdx - 300), summaryIdx)
  const openDetails = before.match(/<details\b[^>]*>(?![\s\S]*<details\b)/)
  return /\bclassName=["'][^"']*\bfolder-fold\b/.test(openDetails?.[0] ?? "")
}

const failures: string[] = []

// 1. Scan every src/web/**/*.tsx for <summary ...>...</summary>
const files = [...new Glob("src/web/**/*.tsx").scanSync(REPO)].sort()
let found = 0
for (const file of files) {
  const rel = file.replace(/\\/g, "/")
  const src = readFileSync(join(REPO, rel), "utf8")
  for (const m of src.matchAll(/<summary\b([^>]*)>([\s\S]*?)<\/summary>/g)) {
    found++
    const idx = m.index ?? 0
    const attrs = m[1] ?? ""
    const inner = m[2] ?? ""
    const line = src.slice(0, idx).split("\n").length
    if (rel === "src/web/game/heroes.tsx" && /\bclassName=["'][^"']*\bgh-archived-sum\b/.test(attrs)) continue
    if (rel === "src/web/folder.tsx" && isFolderFold(src, idx)) continue
    if (!HAS_DOWN.test(inner)) {
      failures.push(`${rel}:${line}: <summary> is missing an Icon or Glyph with name="down"`)
    }
  }
}
if (found < 10) {
  failures.push(`Expected at least 10 <summary> elements under src/web/**/*.tsx, found ${found}.`)
}

// 2. Render Known with a title and verify class fold-sum + leading <Icon name="down" size={14} />
const downIcon = renderToStaticMarkup(createElement(Icon, { name: "down", size: 14 }))
const knownHtml = renderToStaticMarkup(createElement(Known, {
  title: "What it knows",
  empty: "Nothing yet.",
  items: [{ id: "k1", text: "One fact." }],
}))
const summaryMatch = knownHtml.match(/<summary([^>]*)>([\s\S]*?)<\/summary>/)
if (!summaryMatch) {
  failures.push("Known with a title did not render a <summary>.")
} else {
  const attrs = summaryMatch[1] ?? ""
  const inner = summaryMatch[2] ?? ""
  const classes = (attrs.match(/\bclass="([^"]*)"/)?.[1] ?? "").split(/\s+/).filter(Boolean)
  if (!classes.includes("fold-sum")) {
    failures.push(`Known summary must have class "fold-sum", got <summary${attrs}>`)
  }
  if (!inner.startsWith(downIcon)) {
    failures.push(`Known summary must start with <Icon name="down" size={14} />, got: ${inner.slice(0, 120)}`)
  }
}

// 3. Verify shared .fold-sum CSS in src/web/icons.css and no display: list-item in src/web/add.css
const iconsCss = stripComments(readFileSync(join(REPO, "src/web/icons.css"), "utf8"))
const foldSumRule = iconsCss.match(/(?:^|[}\n])\s*\.fold-sum\s*\{([^}]*)\}/)
if (!foldSumRule || !/\blist-style\s*:\s*none\b/.test(foldSumRule[1] ?? "")) {
  failures.push("src/web/icons.css: .fold-sum must set list-style: none to hide the browser marker.")
}
const markerRule = iconsCss.match(/\.fold-sum::-webkit-details-marker\s*\{([^}]*)\}/)
if (!markerRule || !/\bdisplay\s*:\s*none\b/.test(markerRule[1] ?? "")) {
  failures.push("src/web/icons.css: .fold-sum::-webkit-details-marker must set display: none.")
}
const closedIconRule = iconsCss.match(/(?:^|[}\n])\s*\.fold-sum\s*>\s*\.icon\s*\{([^}]*)\}/)
if (!closedIconRule || !/(?:\btransform\s*:\s*rotate\([^)]+\)|\brotate\s*:\s*[^;}\s]+)/.test(closedIconRule[1] ?? "")) {
  failures.push("src/web/icons.css: .fold-sum > .icon must turn the icon when closed.")
}
const openIconRule = iconsCss.match(/details\[open\]\s*>\s*\.fold-sum\s*>\s*\.icon\s*\{([^}]*)\}/)
if (!openIconRule || !/(?:\btransform\s*:\s*(?:none|rotate\(0(?:deg)?\))|\brotate\s*:\s*(?:none|0(?:deg)?))/.test(openIconRule[1] ?? "")) {
  failures.push("src/web/icons.css: details[open] > .fold-sum > .icon must turn the icon back when open.")
}

const addCss = stripComments(readFileSync(join(REPO, "src/web/add.css"), "utf8"))
for (const m of addCss.matchAll(/\.add-more\s*>\s*summary\s*\{([^}]*)\}/g)) {
  if (/\bdisplay\s*:\s*list-item\b/.test(m[1] ?? "")) {
    failures.push("src/web/add.css: .add-more > summary must not set display: list-item.")
  }
}

if (failures.length) {
  throw new Error(`Fold icon check failed (${failures.length}):\n- ${failures.join("\n- ")}`)
}
console.log(`All ${found} fold summaries use the shared down icon (2 CSS-hidden folds allowed).`)
