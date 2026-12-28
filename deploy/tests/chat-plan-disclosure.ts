/**
 * Regression test for full plan disclosure inside QuestGoldCard (Quest #98).
 * - Renders the real QuestLineView with existing fixtures (no imports of new
 *   modules so it runs cleanly on the base commit and reproduces the bug).
 * - Verifies SSR behavior: truncated >180-char plans, multi-sentence <180-char
 *   plans, multiline <180-char plans, short single-sentence plans, empty-preview
 *   plans, missing/whitespace fields, guest/locked restrictions, and non-asking states.
 * - Exercises real browser interaction across Chromium and WebKit at 360, 390,
 *   and 1440 px while recording action callbacks and checking layout/focus/drafts.
 */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Project, Quest, QuestState } from "../../src/types.ts"
import { QuestLineView } from "../../src/web/game/chat.tsx"
import { findChromium } from "../logo-shots.ts"
import { byKey, leaders, NOW, project, tasks, titleOf } from "../made-up.ts"
import { ChromiumBrowser, findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"

const REPO = resolve(import.meta.dir, "../..")

const LONG_TOKEN = "REFUND_RECEIPT_TOKEN_".repeat(5)
const LONG_END = "FINAL-SENTENCE-98: Confirm the refund receipt and close the incident."
const LONG_SUMMARY =
  "Questao operacional em producao, sem codigo: (1) identificar a venda 81 do tenant hype do app loja so leitura via ferramenta interna, " +
  "(2) preparar o documento de evidencia com os valores exatos e conferencia de estorno antes de qualquer alteracao em producao.\n\n" +
  `Referencia sem espacos: ${LONG_TOKEN}\n\n` +
  LONG_END

const MULTI_SHORT_END = "FINAL-MULTI-SHORT: Keep second sentence visible."
const MULTI_SHORT_SUMMARY = `First step inspects sale 81 read-only. ${MULTI_SHORT_END}`
assert.ok(MULTI_SHORT_SUMMARY.length < 180, "multi-sentence fixture must stay under 180 chars")

const LINES_SHORT_END = "FINAL-LINES-SHORT: Keep second line visible."
const LINES_SHORT_SUMMARY = `Line one prepares the evidence note\n${LINES_SHORT_END}`
assert.ok(LINES_SHORT_SUMMARY.length < 180, "multiline fixture must stay under 180 chars")

const SHORT_SUMMARY = byKey.asking!.plan!.summary
const EMPTY_PREVIEW_SUMMARY = "```"

const activeProject: Project = {
  ...project,
  god: { server: "north", thread: "th-god-1", link: "https://t3.example.invalid/god", model: "atelier/quill:high", started: NOW - 95_000 },
}

const leaderById = new Map(leaders.map(l => [l.id, l]))

function makeAsking(id: string, n: number, title: string, summary?: string, withoutPlan = false): Quest {
  const base = byKey.asking!
  return {
    ...base,
    id,
    n,
    title,
    state: "asking",
    plan: withoutPlan
      ? undefined
      : {
          ...base.plan!,
          summary: summary ?? "",
        },
  }
}

function renderQuest(q: Quest, opts: { owner?: boolean; locked?: boolean } = {}): string {
  const actions: string[] = []
  const html = renderToStaticMarkup(createElement(QuestLineView, {
    q,
    tasks: tasks.filter(t => t.quest === q.id),
    hero: q.hero ? leaderById.get(q.hero) : undefined,
    project: activeProject,
    titleOf,
    owner: opts.owner ?? true,
    locked: opts.locked ?? false,
    tell: (what: string, text?: string) => {
      actions.push(`${what}:${text ?? ""}`)
      return true
    },
    now: NOW,
  }))
  assert.equal(actions.length, 0, "rendering must never invoke tell()")
  return html
}

// ==========================================================================
// 1. SSR checks
// ==========================================================================

{
  // Long plan (> 180 chars) reproduces #98 truncation and exposes disclosure with final sentence
  const longHtml = renderQuest(makeAsking("q-long-98", 98, "Hype - Cancelar e estornar a venda 81", LONG_SUMMARY))
  assert.ok(longHtml.includes("gchat-qcard-context"), "asking long plan must render context box")
  assert.ok(longHtml.includes("Show full plan"), "truncated >180-char plan must offer 'Show full plan'")
  assert.ok(longHtml.includes("<details"), "disclosure must use native <details>")
  assert.ok(longHtml.includes("<summary"), "disclosure must use native <summary>")
  assert.ok(longHtml.includes(LONG_END), "expanded <details> must contain the final sentence sentinel")
  assert.ok(longHtml.includes("…"), "collapsed preview must remain visible with ellipsis")

  // Multi-sentence plan (< 180 chars) still exposes disclosure when preview drops sentence 2
  const multiHtml = renderQuest(makeAsking("q-multi-short", 99, "Multi-sentence short plan", MULTI_SHORT_SUMMARY))
  assert.ok(multiHtml.includes("Show full plan"), "multi-sentence <180-char plan must offer 'Show full plan'")
  assert.ok(multiHtml.includes(MULTI_SHORT_END), "multi-sentence <180-char plan must include final sentence")

  // Multiline plan (< 180 chars) still exposes disclosure when preview drops line 2
  const linesHtml = renderQuest(makeAsking("q-lines-short", 100, "Multiline short plan", LINES_SHORT_SUMMARY))
  assert.ok(linesHtml.includes("Show full plan"), "multiline <180-char plan must offer 'Show full plan'")
  assert.ok(linesHtml.includes(LINES_SHORT_END), "multiline <180-char plan must include final line")

  // Short single-sentence plan renders directly without redundant disclosure
  const shortHtml = renderQuest(makeAsking("q-short", 101, "Short single-sentence plan", SHORT_SUMMARY))
  assert.ok(shortHtml.includes("gchat-qcard-context"), "short plan must render context box")
  assert.ok(shortHtml.includes(SHORT_SUMMARY), "short plan must show full summary directly")
  assert.ok(!shortHtml.includes("Show full plan"), "short already-complete plan must not show redundant control")
  assert.ok(!shortHtml.includes("<details"), "short already-complete plan must not render <details>")

  // Empty preview (code-fence-only summary) must not hide the original text
  const emptyPreviewHtml = renderQuest(makeAsking("q-empty-preview", 102, "Fence-only summary", EMPTY_PREVIEW_SUMMARY))
  assert.ok(emptyPreviewHtml.includes("```"), "empty-preview plan must keep the original text visible")
  assert.ok(!emptyPreviewHtml.includes("Show full plan"), "empty-preview plan shown directly must not render redundant control")

  // Missing plan / missing summary / whitespace-only summary
  const noPlanHtml = renderQuest(makeAsking("q-no-plan", 103, "No plan", undefined, true))
  assert.ok(!noPlanHtml.includes("gchat-qcard-context"), "missing plan must not render context box")
  assert.ok(!noPlanHtml.includes("Show full plan"), "missing plan must not render disclosure")

  const emptySummaryHtml = renderQuest(makeAsking("q-empty-summary", 104, "Empty summary", ""))
  assert.ok(!emptySummaryHtml.includes("gchat-qcard-context"), "empty summary must not render context box")

  const wsSummaryHtml = renderQuest(makeAsking("q-ws-summary", 105, "Whitespace summary", "   \n\t  "))
  assert.ok(!wsSummaryHtml.includes("Show full plan"), "whitespace-only summary must not render disclosure")

  // Guest and archived restrictions must hide owner gold card & disclosure
  const guestHtml = renderQuest(makeAsking("q-guest-ask", 106, "Guest asking view", LONG_SUMMARY), { owner: false })
  assert.ok(!guestHtml.includes("Show full plan"), "guest view must not render asking gold card disclosure")
  assert.ok(!guestHtml.includes("#106"), "guest view must hide quest number")
  assert.ok(!guestHtml.includes("data-main-button"), "guest view must hide owner action buttons")
  assert.ok(!guestHtml.includes(LONG_END), "guest view must not reveal restricted plan summary")

  const lockedHtml = renderQuest(makeAsking("q-locked-ask", 107, "Archived asking view", LONG_SUMMARY), { locked: true })
  assert.ok(!lockedHtml.includes("gchat-qcard-context"), "archived workspace must not render gold card context")
  assert.ok(!lockedHtml.includes("Show full plan"), "archived workspace must not render disclosure")

  // Non-asking states must not render asking plan disclosure inside QuestGoldCard context
  const nonAskingStates: QuestState[] = ["working", "judging", "push?", "stuck", "delivered", "stopped", "paused"]
  for (const state of nonAskingStates) {
    const q: Quest = {
      ...makeAsking(`q-state-${state}`, 108, `State ${state}`, LONG_SUMMARY),
      state,
    }
    const html = renderQuest(q)
    assert.ok(!html.includes("Show full plan"), `state=${state} must not render asking plan disclosure`)
    assert.ok(!html.includes("gchat-qcard-context"), `state=${state} must not render asking plan context box`)
  }
}

console.log("ok SSR plan disclosure checks (long, multi-short, lines-short, short, empty-preview, missing, restrictions, non-asking)")

// ==========================================================================
// 2. Real browser matrix (Chromium + WebKit at 360, 390, 1440 px)
// ==========================================================================

const args = process.argv.slice(2)
const requested = args.find(a => !a.startsWith("--"))
if (requested && requested !== "chromium" && requested !== "webkit") {
  throw new Error(`Expected chromium or webkit, got "${requested}"`)
}
const requireChromium = args.includes("--require-chromium") || requested === "chromium"
const requireWebKit = args.includes("--require-webkit") || requested === "webkit"

const sizes = [
  [360, 740],
  [390, 844],
  [1440, 900],
] as const

async function runBrowserJourney(page: PageHandle, engine: "chromium" | "webkit", width: number, height: number) {
  const label = `[${engine} ${width}x${height}]`
  const mobile = width < 600
  await page.setViewport(width, height, "dark", false, mobile)
  await page.waitFor(`document.querySelectorAll(".gchat-qcard").length >= 5`, `${label} quest cards mounted`)

  // Helper to check zero horizontal overflow
  const assertNoOverflow = async (step: string) => {
    const ov = await page.eval<{ doc: number; inner: number }>(`({
      doc: document.documentElement.scrollWidth,
      inner: window.innerWidth,
    })`)
    assert.ok(ov.doc <= ov.inner + 1, `${label} ${step}: horizontal overflow (${ov.doc} > ${ov.inner})`)
  }

  // 1. Collapsed initial state on long plan #98
  const init = await page.eval<{
    summaryText: string | null
    summaryHeight: number
    detailsOpen: boolean
    previewVisible: boolean
    previewHasEllipsis: boolean
    fullVisible: boolean
    shortHasDetails: boolean
    shortHasText: boolean
    actions: number
  }>(`(() => {
    const card = document.querySelector('[data-quest="q-long-98"]');
    const details = card?.querySelector("details");
    const summary = card?.querySelector("summary");
    const preview = card?.querySelector(".gchat-plan-preview");
    const full = card?.querySelector(".gchat-plan-full");
    const shortCard = document.querySelector('[data-quest="q-short"]');
    const rect = summary ? summary.getBoundingClientRect() : null;
    // Chromium can return layout rectangles for content hidden by closed <details>.
    const vis = el => !!el?.checkVisibility() && el.getBoundingClientRect().height > 0;
    return {
      summaryText: summary ? summary.textContent.trim() : null,
      summaryHeight: rect ? rect.height : 0,
      detailsOpen: !!details?.open,
      previewVisible: vis(preview),
      previewHasEllipsis: !!preview?.textContent?.includes("…"),
      fullVisible: vis(full),
      shortHasDetails: !!shortCard?.querySelector("details"),
      shortHasText: !!shortCard?.textContent?.includes(${JSON.stringify(SHORT_SUMMARY)}),
      actions: window.__actions.length,
    };
  })()`)

  assert.equal(init.summaryText, "Show full plan", `${label} collapsed control label`)
  assert.ok(init.summaryHeight >= 44, `${label} collapsed summary height ${init.summaryHeight}px < 44px`)
  assert.equal(init.detailsOpen, false, `${label} starts collapsed`)
  assert.equal(init.previewVisible, true, `${label} preview visible when collapsed`)
  assert.equal(init.previewHasEllipsis, true, `${label} preview keeps ellipsis`)
  assert.equal(init.fullVisible, false, `${label} full text hidden when collapsed`)
  assert.equal(init.shortHasDetails, false, `${label} short plan has no redundant <details>`)
  assert.equal(init.shortHasText, true, `${label} short plan renders full text`)
  assert.equal(init.actions, 0, `${label} initial render calls no actions`)
  await assertNoOverflow("collapsed")

  // 2. Focus ring check on native <summary>
  const focusCheck = await page.eval<{ focused: boolean; outlineStyle: string; outlineWidth: number }>(`(() => {
    const summary = document.querySelector('[data-quest="q-long-98"] summary');
    summary.focus();
    const cs = getComputedStyle(summary);
    return {
      focused: document.activeElement === summary,
      outlineStyle: cs.outlineStyle,
      outlineWidth: parseFloat(cs.outlineWidth) || 0,
    };
  })()`)
  assert.equal(focusCheck.focused, true, `${label} summary must accept keyboard focus`)

  // 3. Expand long plan #98 and verify full text, citation, paragraphs, wrapping, independence
  await page.eval(`document.querySelector('[data-quest="q-long-98"] summary').click()`)
  await page.waitFor(`document.querySelector('[data-quest="q-long-98"] details')?.open === true &&
    document.querySelector('[data-quest="q-long-98"] summary')?.textContent.trim() === "Show less"`, `${label} long plan opened`)

  const opened = await page.eval<{
    summaryText: string | null
    summaryHeight: number
    previewPresent: boolean
    fullVisible: boolean
    hasEnd: boolean
    hasToken: boolean
    hasCite: boolean
    otherOpen: boolean
    actions: number
  }>(`(() => {
    const card = document.querySelector('[data-quest="q-long-98"]');
    const other = document.querySelector('[data-quest="q-long-2"]');
    const summary = card?.querySelector("summary");
    const full = card?.querySelector(".gchat-plan-full");
    const rect = summary ? summary.getBoundingClientRect() : null;
    const vis = el => !!el?.checkVisibility() && el.getBoundingClientRect().height > 0;
    return {
      summaryText: summary ? summary.textContent.trim() : null,
      summaryHeight: rect ? rect.height : 0,
      previewPresent: !!card?.querySelector(".gchat-plan-preview"),
      fullVisible: vis(full),
      hasEnd: !!full?.textContent?.includes(${JSON.stringify(LONG_END)}),
      hasToken: !!full?.textContent?.includes(${JSON.stringify(LONG_TOKEN)}),
      hasCite: !!full?.hasAttribute("data-cite"),
      otherOpen: !!other?.querySelector("details")?.open,
      actions: window.__actions.length,
    };
  })()`)

  assert.equal(opened.summaryText, "Show less", `${label} open control label`)
  assert.ok(opened.summaryHeight >= 44, `${label} open summary height ${opened.summaryHeight}px < 44px`)
  assert.equal(opened.previewPresent, false, `${label} preview removed when expanded`)
  assert.equal(opened.fullVisible, true, `${label} full text visible when expanded`)
  assert.equal(opened.hasEnd, true, `${label} final sentence visible when expanded`)
  assert.equal(opened.hasToken, true, `${label} long unbroken token preserved`)
  assert.equal(opened.hasCite, true, `${label} full plan preserves data-cite`)
  assert.equal(opened.otherOpen, false, `${label} second card remains independently closed`)
  assert.equal(opened.actions, 0, `${label} opening plan calls no actions`)
  await assertNoOverflow("expanded")

  // 4. Draft preservation across collapse/expand
  await page.eval(`(() => {
    const buttons = [...document.querySelectorAll('[data-quest="q-long-98"] button')];
    const changeBtn = buttons.find(b => b.textContent?.includes("Change something"));
    if (!changeBtn) throw new Error("Change something button missing");
    changeBtn.click();
  })()`)
  await page.waitFor(`!!document.querySelector('[data-quest="q-long-98"] textarea')`, `${label} change form opened`)
  await page.eval(`(() => {
    const area = document.querySelector('[data-quest="q-long-98"] textarea');
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(area, "Keep paragraph two intact");
    area.dispatchEvent(new Event("input", { bubbles: true }));
  })()`)

  // Wait for React’s toggle handler too, since the native open flag changes first.
  await page.eval(`document.querySelector('[data-quest="q-long-98"] summary').click()`)
  await page.waitFor(`document.querySelector('[data-quest="q-long-98"] details')?.open === false &&
    document.querySelector('[data-quest="q-long-98"] summary')?.textContent.trim() === "Show full plan"`, `${label} long plan collapsed`)
  const afterCollapse = await page.eval<{ summaryText: string | null; fullVisible: boolean; draft: string; chevExists: boolean; actions: number }>(`(() => {
    const card = document.querySelector('[data-quest="q-long-98"]');
    return {
      summaryText: card?.querySelector("summary")?.textContent?.trim() ?? null,
      fullVisible: card.querySelector(".gchat-plan-full").checkVisibility(),
      draft: card?.querySelector("textarea")?.value ?? "",
      chevExists: !!card?.querySelector(".gchat-chev-btn"),
      actions: window.__actions.length,
    };
  })()`)
  assert.equal(afterCollapse.summaryText, "Show full plan", `${label} control resets to 'Show full plan'`)
  assert.equal(afterCollapse.fullVisible, false, `${label} full text hidden again after collapse`)
  assert.equal(afterCollapse.draft, "Keep paragraph two intact", `${label} draft preserved on collapse`)
  assert.equal(afterCollapse.chevExists, true, `${label} chevron details button preserved`)
  assert.equal(afterCollapse.actions, 0, `${label} collapsing plan calls no actions`)

  // 5. Short multi-sentence and multiline (< 180 chars) expand to show final sentinel
  for (const [id, sentinel] of [
    ["q-multi-short", MULTI_SHORT_END],
    ["q-lines-short", LINES_SHORT_END],
  ] as const) {
    await page.eval(`document.querySelector('[data-quest="${id}"] summary').click()`)
    await page.waitFor(`document.querySelector('[data-quest="${id}"] details')?.open === true`, `${label} ${id} opened`)
    const ok = await page.eval<boolean>(`(() => {
      const full = document.querySelector('[data-quest="${id}"] .gchat-plan-full');
      return !!full?.checkVisibility() && full.getBoundingClientRect().height > 0 && full.textContent.includes(${JSON.stringify(sentinel)});
    })()`)
    assert.equal(ok, true, `${label} ${id} exposes final sentinel`)
    await page.eval(`document.querySelector('[data-quest="${id}"] summary').click()`)
    await page.waitFor(`document.querySelector('[data-quest="${id}"] details')?.open === false`, `${label} ${id} collapsed`)
  }

  // 6. Verify no actions fired anywhere, no overflow, and zero runtime errors
  assert.equal(await page.eval<number>(`window.__actions.length`), 0, `${label} reading plans must never fire actions`)
  await assertNoOverflow("final")
  assert.deepEqual(await page.takeErrors(), [], `${label} unexpected page errors`)
}

async function runBrowserSuite() {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-plan-disclosure-"))
  let server: ReturnType<typeof Bun.serve> | undefined
  try {
    symlinkSync(join(REPO, "node_modules"), join(tmp, "node_modules"))
    const entry = join(tmp, "harness.tsx")
    writeFileSync(entry, `
import React from "react"
import { createRoot } from "react-dom/client"
import { QuestLineView } from ${JSON.stringify(join(REPO, "src/web/game/chat.tsx"))}
import { byKey, leaders, NOW, project, tasks, titleOf } from ${JSON.stringify(join(REPO, "deploy/made-up.ts"))}

const activeProject = {
  ...project,
  god: { server: "north", thread: "th-god-1", link: "https://t3.example.invalid/god", model: "atelier/quill:high", started: NOW - 95_000 },
}
const leaderById = new Map(leaders.map(l => [l.id, l]))
const actions: string[] = []
;(window as any).__actions = actions

const mk = (id: string, n: number, title: string, summary: string) => ({
  ...byKey.asking!,
  id,
  n,
  title,
  state: "asking" as const,
  plan: { ...byKey.asking!.plan!, summary },
})

const items = [
  mk("q-long-98", 98, "Hype - Cancelar e estornar a venda 81", ${JSON.stringify(LONG_SUMMARY)}),
  mk("q-long-2", 109, "Second long plan", ${JSON.stringify(LONG_SUMMARY)}),
  mk("q-multi-short", 99, "Multi-sentence short plan", ${JSON.stringify(MULTI_SHORT_SUMMARY)}),
  mk("q-lines-short", 100, "Multiline short plan", ${JSON.stringify(LINES_SHORT_SUMMARY)}),
  mk("q-short", 101, "Short single-sentence plan", ${JSON.stringify(SHORT_SUMMARY)}),
]

function App() {
  return (
    <main className="chatpane gchat" style={{ padding: "12px", overflowX: "hidden" }}>
      <div className="gchat-stream" style={{ padding: 0, gap: "12px" }}>
        {items.map(q => (
          <QuestLineView
            key={q.id}
            q={q}
            tasks={tasks.filter(t => t.quest === q.id)}
            hero={q.hero ? leaderById.get(q.hero) : undefined}
            project={activeProject}
            titleOf={titleOf}
            owner
            tell={(what, text) => { actions.push(q.id + ":" + what + ":" + (text ?? "")); return true }}
            now={NOW}
          />
        ))}
      </div>
    </main>
  )
}

createRoot(document.getElementById("app")!).render(<App />)
`)

    const built = await Bun.build({
      entrypoints: [entry],
      target: "browser",
      format: "esm",
      splitting: false,
      minify: false,
    })
    assert.ok(built.success, `Bundle failed: ${built.logs.map(l => l.message).join("\n")}`)

    const assets = new Map<string, { body: ArrayBuffer; type: string }>()
    let mainJs = ""
    for (const out of built.outputs) {
      const buf = await out.arrayBuffer()
      const name = basename(out.path)
      if (out.kind === "entry-point") mainJs = new TextDecoder().decode(buf)
      else assets.set(`/${name}`, { body: buf, type: out.type || "application/octet-stream" })
    }

    const cssBundle = [
      readFileSync(join(REPO, "src/web/design/tokens.css"), "utf8"),
      readFileSync(join(REPO, "src/web/style.css"), "utf8"),
      readFileSync(join(REPO, "src/web/game/kit.css"), "utf8"),
      readFileSync(join(REPO, "src/web/game/golive.css"), "utf8"),
      readFileSync(join(REPO, "src/web/game/chat.css"), "utf8"),
      readFileSync(join(REPO, "src/web/game/chat/notice.css"), "utf8"),
      readFileSync(join(REPO, "src/web/effects.css"), "utf8"),
    ].join("\n")

    const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="dark">
<title>Plan Disclosure Test</title>
<link rel="stylesheet" href="/app.css">
</head>
<body><div id="app"></div><script type="module" src="/app.js"></script></body>
</html>`

    server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch(req, s) {
        const p = new URL(req.url).pathname
        if (p === "/live") return s.upgrade(req, { data: undefined }) ? undefined : new Response(null, { status: 400 })
        if (p === "/app.js") return new Response(mainJs, { headers: { "content-type": "application/javascript; charset=utf-8" } })
        if (p === "/app.css") return new Response(cssBundle, { headers: { "content-type": "text/css; charset=utf-8" } })
        const asset = assets.get(p)
        if (asset) return new Response(asset.body, { headers: { "content-type": asset.type } })
        return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } })
      },
      // Chat opens a live connection, but the cards and their actions are local fixtures.
      websocket: { message() {} },
    })
    const url = `http://127.0.0.1:${server.port}`

    const ran: string[] = []
    const skipped: string[] = []

    if (!requested || requested === "chromium") {
      const chromeBin = findChromium()
      if (!chromeBin) {
        const msg = "Chromium unavailable"
        if (requireChromium) throw new Error(msg)
        skipped.push(msg)
        console.log(`skipped ${msg}`)
      } else {
        const browser = await ChromiumBrowser.launch(chromeBin, join(tmp, "chrome"))
        try {
          for (const [width, height] of sizes) {
            const page = await browser.newPage()
            try {
              await page.navigate(url)
              await runBrowserJourney(page, "chromium", width, height)
              ran.push(`chromium-${width}`)
              console.log(`ok [chromium ${width}x${height}] expand, collapse, focus, draft, independence, overflow, 0 actions`)
            } finally {
              await page.close()
            }
          }
        } finally {
          await browser.close()
        }
      }
    }

    if (!requested || requested === "webkit") {
      const wk = findWebKit()
      if (!wk.bin) {
        const msg = `WebKit unavailable: ${wk.why}`
        if (requireWebKit) throw new Error(msg)
        skipped.push(msg)
        console.log(`skipped ${msg}`)
      } else {
        const browser = await WebKitBrowser.launch(wk.bin)
        try {
          for (const [width, height] of sizes) {
            const page = await browser.newPage()
            try {
              await page.navigate(url)
              await runBrowserJourney(page, "webkit", width, height)
              ran.push(`webkit-${width}`)
              console.log(`ok [webkit ${width}x${height}] expand, collapse, focus, draft, independence, overflow, 0 actions`)
            } finally {
              await page.close()
            }
          }
        } finally {
          await browser.close()
        }
      }
    }

    console.log(`Plan disclosure browser summary: ran=[${ran.join(", ")}] skipped=[${skipped.join(", ")}]`)
  } finally {
    server?.stop(true)
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

await runBrowserSuite()
