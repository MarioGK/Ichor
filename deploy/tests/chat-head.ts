/**
 * The count line in the head of a God's chat can be read whole on the phone:
 * A. without a browser: GodHead marks itself data-wide when its count line is long,
 * B. in Chromium at 360, 390 and 1440 px: the line is not cut, covers nothing and the head stays low.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ScopeCounts } from "../../src/web/counts.ts"
import { GodHead } from "../../src/web/game/chat.tsx"
import { NOW, project } from "../made-up.ts"
import { findChromium, startBrowser } from "../page.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const REPO = resolve(import.meta.dir, "../..")

const scope = (needsYou: number, running: number, waiting: number): ScopeCounts => ({
  needsYou,
  forOwner: needsYou,
  running,
  waiting,
  agentsCount: 0,
  needs: [],
  otherNeeds: [],
  youQuests: [],
  runningQuests: [],
  waitingQuests: [],
  doneQuests: [],
  agents: [],
})

const head = (countsScope: ScopeCounts, more: { thinking?: boolean; archived?: boolean } = {}) =>
  renderToStaticMarkup(createElement(GodHead, {
    project,
    gods: [project],
    quests: [],
    countsScope,
    thinking: more.thinking
      ? [{ project, run: { server: "north", thread: "th-god-1", link: "https://t3.example.invalid/god", model: "atelier/quill:high", started: NOW - 95_000 } }]
      : [],
    archived: more.archived,
    onBack: () => {},
    onBoard: () => {},
    onSettings: () => {},
    now: NOW,
  }))

const isWide = (html: string) => {
  const tag = html.match(/<header class="gchat-head"[^>]*>/)?.[0]
  need(tag, "GodHead must render its header")
  return tag.includes("data-wide")
}

// ==========================================================================
// A. Which head is marked
// ==========================================================================

need(isWide(head(scope(5, 10, 14))), "Three counts must give data-wide")
need(isWide(head(scope(0, 10, 14))), "Running and waiting must give data-wide")
need(isWide(head(scope(5, 10, 0))), "Needs you and running must give data-wide")
need(isWide(head(scope(5, 10, 14), { thinking: true })), "data-wide must stay while the God reads")
need(!isWide(head(scope(0, 3, 0))), "One count must not give data-wide")
need(!isWide(head(scope(2, 0, 0))), "Only needs you must not give data-wide")
need(!isWide(head(scope(0, 0, 0))), "No count must not give data-wide")
need(!isWide(head(scope(5, 10, 14), { archived: true })), "An archived God must not give data-wide")
console.log("chat-head A: data-wide is right")

// ==========================================================================
// B. What is seen
// ==========================================================================

type Measure = {
  text: string
  lineScroll: number
  lineClient: number
  lineHeight: number
  linePosition: string
  headHeight: number
  headPaddingBottom: string
  pickerWidth: number
  overlaps: string[]
  sideways: string[]
  small: string[]
  tapOpens: boolean
}

if (!findChromium()) {
  console.log("chat-head B: skipped, Chromium is not installed")
} else {
  const css = ["src/web/design/tokens.css", "src/web/style.css", "src/web/game/kit.css", "src/web/game/chat.css", "src/web/models.css"]
    .map(f => readFileSync(join(REPO, f), "utf8"))
    .join("\n")
  const cases = [
    { name: "three", html: head(scope(5, 10, 14)) },
    { name: "large", html: head(scope(12, 25, 34)) },
    { name: "one", html: head(scope(0, 3, 0)) },
  ]
  const dir = mkdtempSync(join(tmpdir(), "ichor-chat-head-"))
  const browser = await startBrowser()
  try {
    const page = await browser.newPage()
    for (const width of [360, 390, 1440]) {
      const phone = width <= 820
      await page.setViewport({ width, height: phone ? 800 : 900, mobile: phone, theme: "dark" })
      for (const c of cases) {
        const file = join(dir, `${c.name}-${width}.html`)
        writeFileSync(file, `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><style>${css}</style></head><body><div class="gchat">${c.html}</div></body></html>`)
        const url = pathToFileURL(file).href
        await page.goto(url)
        await page.waitFor(`location.href === ${JSON.stringify(url)} && document.readyState === "complete" && document.querySelector(".gchat-head-line")`, `${c.name} at ${width}px`)
        const m = await page.eval<Measure>(`(() => {
          const header = document.querySelector(".gchat-head");
          const line = header.querySelector(".gchat-head-line");
          const id = header.querySelector(".gchat-head-id");
          // The picker needs the live data of the app, so a stand-in takes its place.
          if (!header.querySelector(".mp-head-models")) id.insertAdjacentHTML("afterend", '<div class="mp-head-models"><button type="button" class="mp-head-btn mp-trigger"><span class="mp-trigger-text"><span class="mp-trigger-val">Atelier Quill, high</span></span></button></div>');
          const seen = el => getComputedStyle(el).display !== "none" && el.getBoundingClientRect().width > 0;
          const l = line.getBoundingClientRect();
          const hit = el => {
            const r = el.getBoundingClientRect();
            return l.left < r.right - 0.1 && l.right > r.left + 0.1 && l.top < r.bottom - 0.1 && l.bottom > r.top + 0.1;
          };
          const name = el => el.getAttribute("aria-label") || el.className;
          const others = [header.querySelector(".gchat-head-title"), header.querySelector(".mp-head-models"), ...[...header.querySelectorAll("button")].filter(b => !b.contains(line))];
          const buttons = [...header.querySelectorAll("button")].filter(seen);
          const at = document.elementFromPoint(l.left + Math.min(l.width, 40) / 2, l.top + l.height / 2);
          return {
            text: line.textContent,
            lineScroll: line.scrollWidth,
            lineClient: line.clientWidth,
            lineHeight: l.height,
            linePosition: getComputedStyle(line).position,
            headHeight: header.getBoundingClientRect().height,
            headPaddingBottom: getComputedStyle(header).paddingBottom,
            pickerWidth: header.querySelector(".mp-head-models").getBoundingClientRect().width,
            overlaps: others.filter(el => seen(el) && hit(el)).map(name),
            sideways: [document.documentElement, document.body, header].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.tagName + " " + el.scrollWidth + ">" + el.clientWidth),
            small: buttons.filter(b => b.getBoundingClientRect().height < 43.5).map(name),
            tapOpens: !!at && id.contains(at),
          };
        })()`)
        const label = `[${c.name} ${width}px]`
        console.log(`${label} "${m.text}": line ${m.lineScroll}/${m.lineClient} px, head ${m.headHeight} px, picker ${m.pickerWidth} px`)
        need(m.lineHeight > 0 && m.lineClient > 0, `${label} the line is not seen`)
        need(m.lineScroll <= m.lineClient, `${label} the line is cut: ${m.lineClient} of ${m.lineScroll} px`)
        need(m.overlaps.length === 0, `${label} the line overlaps: ${m.overlaps.join(", ")}`)
        need(m.sideways.length === 0, `${label} scrolls sideways: ${m.sideways.join(", ")}`)
        need(m.tapOpens, `${label} a tap on the line must reach the name button`)
        if (phone) {
          const most = c.name === "one" ? 60 : 70
          need(Math.abs(m.pickerWidth - 112) < 0.5, `${label} the picker must be 112 px wide, got ${m.pickerWidth}`)
          need(m.headHeight <= most, `${label} the head is ${m.headHeight} px, at most ${most}`)
          need(m.small.length === 0, `${label} lower than 44 px: ${m.small.join(", ")}`)
        } else {
          need(m.linePosition === "static" && m.headPaddingBottom === "8px", `${label} the wide head must be as before`)
        }
      }
    }
  } finally {
    await browser.close()
    rmSync(dir, { recursive: true, force: true })
  }
  console.log("chat-head B: the count line is read whole")
}
