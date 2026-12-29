/** ICHOR_RICH_SHOTS=dir bun deploy/tests/rich-output.ts --require-browser [--capture=before]
 * The same fixture runs on the original revision. Use a real local app with disposable data. */
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { plain } from "../../src/blocks.ts"
import { MessageBlocks } from "../../src/web/blocks.tsx"
import { ProofEntry } from "../../src/web/game/fight.tsx"
import { menuPlainSnippet } from "../../src/web/game/menu-snippet.ts"
import { Markdown } from "../../src/web/markdown.tsx"
import { WayPreview } from "../../src/web/way.tsx"
import { NOW, project } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage } from "../page.ts"

const before = process.argv.includes("--capture=before")
const shots = process.env.ICHOR_RICH_SHOTS
const owner = { id: "owner", role: "owner", name: "Owner", email: "owner@example.com", at: NOW }
const fence = (lang: string, body: string) => ["```" + lang, body, "```"].join("\n")
const chart = `<style>
section {display:grid;gap:14px;padding:10px;background:#171a24;border-radius:6px}
h2 {margin:0;font-size:20px} header {display:flex;justify-content:space-between;align-items:center}
span {color:#91dfcf;font-size:20px} div {display:grid;gap:7px}
i {display:block;height:16px;border-radius:2px;background:#948ca1}
</style>
<section>
<header><h2>Review time</h2><span>−42%</span></header>
<div>Previous · 12 min<i></i></div>
<div>Current · 7 min<i style="width:58%;background:#91dfcf"></i></div>
</section>`
const md = [
  "## Release notes", "**Ready** for the next build.",
  "| Check | Time |", "| --- | ---: |", "| Build | 2 min |", "| Review | 7 min |",
  "", "> Both runs used the same workspace.",
].join("\n")
const html = fence("html", chart)
const markdown = fence("markdown", md)
const wide = [
  "### Build comparison", "",
  "| Branch | Compiler | Platform | Status | Checksum |",
  "| --- | --- | --- | --- | --- |",
  "| main | TypeScript | Linux | Ready | `" + "0123456789abcdef".repeat(4) + "` |",
  "", "[Report](https://example.invalid/report) · [Home](#w/elsewhere) · ![Logo](/tracker)",
  "", "~~~html", "<span>Just a sample</span>", "~~~",
].join("\n")
const quest = {
  id: "timing", n: 42, title: "Compare review time", project: project.id, by: owner.id, state: "delivered",
  goal: "Compare both runs.", round: 1, at: NOW, ended: NOW + 1,
  report: { short: "Review took five fewer minutes.", text: "## Two comparable runs\n\n" + html, suggests: [] },
}
const message = (id: string, text: string, n: number) => ({
  kind: "message", doc: { id, project: project.id, from: "god", text, at: NOW + n },
})

// All pre-existing readers (including attached Markdown files) and terminal proof stay literal.
const asText = (s: string) => renderToStaticMarkup(createElement(Markdown, { text: s }))
for (const output of [html, markdown, "<script>attack()</script>", fence("json", "<b>raw</b>")]) {
  for (const markup of [
    asText(output), renderToStaticMarkup(createElement(MessageBlocks, { text: output })),
    renderToStaticMarkup(createElement(ProofEntry, { text: "bun check\n" + output })),
  ]) assert.doesNotMatch(markup, /<iframe|<script|<style|data-rich-output/)
}

if (!before) {
  const agent = (text: string) => renderToStaticMarkup(createElement(MessageBlocks, { text, allowBrackets: true, output: true }))
  for (const text of [html, fence("HTML preview", chart), "~~~html render\n<p>Hello</p>\n~~~"]) {
    assert.match(agent(text), /data-rich-output="HTML"/)
    assert.match(renderToStaticMarkup(createElement(ProofEntry, { text })), /data-rich-output="HTML"/)
    assert.equal(plain(text), "HTML preview")
    assert.equal(menuPlainSnippet(text), "HTML preview")
  }
  for (const text of [markdown, fence("md", md), fence("MD render", md)]) {
    assert.match(agent(text), /data-rich-output="Markdown"/)
    assert.equal(plain(text), "Markdown preview")
    assert.equal(menuPlainSnippet(text), "Markdown preview")
  }
  for (const text of [
    "<script>attack()</script>", "<b>raw</b>", fence("html source", chart), fence("tsx", chart),
    fence("html", "x".repeat(64_001)), fence("html", "   "), "```html\n" + chart, "~~~~html\n<p>Open</p>\n~~~",
  ]) assert.doesNotMatch(agent(text), /data-rich-output|<iframe|<script|<style|<b>raw/)
  for (const snippet of [plain, menuPlainSnippet]) {
    assert.equal(snippet(fence("html", "<b>Human</b>"), { brackets: false }), "<b>Human</b>")
    assert.equal(snippet("Published.\n\n" + markdown), "Published. Markdown preview")
  }
  for (const summary of [html, "The results are ready.\n\n" + html]) {
    const taskView = (expanded: boolean) => renderToStaticMarkup(createElement(WayPreview, {
      task: { summary, done_means: "" }, expanded, toggle() {},
    }))
    assert.match(taskView(false), /HTML preview|The results are ready/)
    assert.doesNotMatch(taskView(false), /&lt;style|data-rich-output/)
    assert.match(taskView(true), /data-rich-output="HTML"/)
  }
  console.log("Closed fences, narrative proof, task summaries and labels. Raw HTML, ordinary code, unfinished, large and command blocks stay literal.")
}

const element = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
async function show(page: BrowserPage, selector: string) {
  const el = element(selector)
  await page.waitFor(`${el}?.getClientRects().length`, selector, 30000)
  await page.eval(`${el}.scrollIntoView({block:'center',behavior:'instant'})`)
  await Bun.sleep(160)
}

async function press(page: BrowserPage, selector: string, width: number) {
  await show(page, selector)
  const point = await page.eval<[number, number]>(`(() => {
    const e = ${element(selector)}, r = e.getBoundingClientRect(), x = r.left + r.width / 2, y = r.top + r.height / 2
    if (r.height < 44 || !e.contains(document.elementFromPoint(x, y))) throw Error("Small or covered: " + e.outerHTML)
    return [x, y]
  })()`)
  if (width < 600) await page.touchTap(...point)
  else await page.mouseClick(...point)
}

// A frame in the DOM is insufficient evidence. Check the colour of the actual
// chart in the browser screenshot, including in opaque, out-of-process frames.
async function paintedChart(p: BrowserPage, selector: string) {
  await p.waitFor(`!!${element(selector + ' .rich-document[aria-busy=false]')}`, "loaded frame: " + selector, 30000)
  for (const end = Date.now() + 12000; Date.now() < end;) {
    const { data } = await p.cdp("Page.captureScreenshot", { format: "png", captureBeyondViewport: false })
    const painted = await p.eval<number>(`(async () => {
      const image = new Image()
      image.src = "data:image/png;base64," + ${JSON.stringify(data)}
      await image.decode()
      const canvas = document.createElement("canvas")
      canvas.width = innerWidth; canvas.height = innerHeight
      const ctx = canvas.getContext("2d")
      ctx.drawImage(image, 0, 0, innerWidth, innerHeight)
      const r = ${element(selector + " iframe")}.getBoundingClientRect()
      const pixels = ctx.getImageData(r.x, r.y, r.width, r.height).data
      let count = 0
      for (let i=0; i<pixels.length; i+=4)
        if (Math.abs(pixels[i]-145)+Math.abs(pixels[i+1]-223)+Math.abs(pixels[i+2]-207)<8) count++
      return count
    })()`)
    if (painted > 500) {
      console.log(selector, painted, "painted chart pixels")
      return Buffer.from(data, "base64")
    }
    await Bun.sleep(120)
  }
  throw Error("Chart did not paint: " + selector)
}

async function run() {
  const chromeBin = findChromium()
  if (!chromeBin) {
    if (process.argv.includes("--require-browser")) throw Error("Chrome required")
    console.log("Rich output browser check skipped, Chrome unavailable")
    return
  }
  if (shots) mkdirSync(shots, { recursive: true })
  const requests: string[] = []
  const trap = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(r) {
    requests.push(r.url)
    return new Response("unexpected")
  } })
  try {
    const url = `http://127.0.0.1:${trap.port}/track`
    const hostile = `<base href="${url}"><meta http-equiv=refresh content="0;url=${url}">
      <link rel=preload as=image href="${url}"><script>parent.document.title="lost";fetch("${url}")</script>
      <img src="${url}" srcset="${url} 1x" onerror="alert(1)">
      <style>@import "${url}"; body{background:url(${url})}</style>
      <form action="${url}"><input autofocus><button>Submit</button></form>
      <iframe src="${url}"></iframe><object data="${url}"></object>
      <svg onload="alert(1)"><image href="${url}"/><foreignObject><input autofocus></foreignObject></svg>
      <a target="_top" href="${url}" ping="${url}">Link text</a>
      <p style="background:url(&#x2f;track)" onclick="alert(1)">Local text</p>`
    const privateMessage = message("quest-answer", "Only this quest.\n\n" + html, 5)
    const app = await startIchor({
      docs: [
        { kind: "user", doc: owner }, { kind: "project", doc: project }, { kind: "quest", doc: quest },
        { ...privateMessage, doc: { ...privateMessage.doc, questChat: quest.id, ownerOnly: true } },
        message("wide", fence("md preview", wide), 8),
        message("definition", fence("md", "[note]: /somewhere"), 9),
        message("unsafe", fence("html", hostile), 10),
        message("empty", fence("html", "<script>alert(1)</script>"), 11),
        message("literal", fence("html source", "<b>Literal</b>") + "\n\n```html\n<h1>Not finished</h1>", 12),
        { kind: "message", doc: { ...message("request", fence("html", "<b>Human example</b>"), 13).doc, from: "you", by: owner.id } },
        message("notes", markdown, 14),
        message("answer", "## A shorter review\n\nThe same checks finished **5 minutes earlier**.\n\n" + html, 15),
      ],
      sessions: [{ token: "rich", user: owner.id, email: owner.email }],
    })
    try {
      const browser = await startBrowser({ chromeBin })
      try {
        for (const width of [360, 390, 1440]) {
          const page = await browser.newPage({ width, height: width === 360 ? 740 : 844, mobile: width < 600, isolated: true })
          const shot = async (state: string) => {
            await page.eval(`Promise.allSettled(document.getAnimations()
              .filter(a => a.id === "ichor-view-content" || a.animationName === "gkFadeIn")
              .map(a => a.finished)).then(() => true)`)
            const output: Record<string, string> = { chat: "[data-msg=answer]", "quest-chat": "[data-msg=quest-answer]",
              report: ".gq-report", expanded: "[role=dialog]" }
            const selector = !before && output[state]
            const png = selector ? await paintedChart(page, selector) : undefined
            if (shots) {
              const file = join(shots, `${before ? "before" : "after"}-${width}-${state}.png`)
              if (png) writeFileSync(file, png)
              else await page.screenshot(file)
            }
            const overflow = await page.eval(`[document.documentElement, ...document.querySelectorAll(
              ".gchat-msg, .gq-report, .rich-output, .rich-output-bar, .rich-expanded, .rich-output [role=tablist]"
            )].filter(e => e.offsetWidth && e.scrollWidth > e.clientWidth + 1).map(e => [e.className,e.scrollWidth,e.clientWidth])`)
            assert.deepEqual(overflow, [], width + " " + state + " overflow " + JSON.stringify(overflow))
          }
          const wait = (css: string) => page.waitFor(`!!${element(css)}`, css, 30000)
          const answer = "[data-msg=answer]"
          const frame = answer + " iframe"
          try {
            await page.setCookie({ name: "ichor", value: "rich", url: app.url })
            await page.goto(app.url + "/#w/lantern/chat")
            await show(page, answer)
            await shot("chat")
            assert.equal(await page.eval("!!document.querySelector('[data-msg=quest-answer]')"), false)
            if (before) {
              assert.equal(await page.eval(`${element(answer + " pre")}?.textContent`), chart)
              assert.equal(await page.eval("document.querySelectorAll('iframe').length"), 0)
              console.log(width, "Before: HTML shown as code in God chat")
            } else {
              assert.ok(await page.eval(`!!${element(frame)}`), "God chat must render a closed HTML fence")
              await checkControls(page, width, shot)
              await show(page, "[data-msg=unsafe]")
              await wait("[data-msg=unsafe] iframe")
              const doc = await page.eval<string>(`${element("[data-msg=unsafe] iframe")}.srcdoc`)
              assert.ok(doc.includes("Local text") && doc.includes("Link text"))
              assert.doesNotMatch(doc, /track|<script|<form|<iframe|<object|<link|<image|<foreignObject|<input|<button|href=|\son\w+=|refresh|@import|url\(/i)
              assert.equal(await page.eval("document.querySelectorAll('[data-msg=literal] iframe,[data-msg=request] iframe,[data-msg=empty] iframe').length"), 0)
              assert.equal(await page.eval("document.querySelectorAll('[data-msg=literal] pre').length"), 2)
              assert.equal(await page.eval("document.querySelector('[data-msg=empty] pre')?.textContent"), "<script>alert(1)</script>")
              assert.deepEqual(requests, [])
            }
            await page.eval('location.hash="#w/lantern/quest/timing"')
            await wait(".gq-report .report-fold > summary")
            assert.equal(await page.eval("document.querySelectorAll('.gq-report iframe').length"), 0)
            await press(page, ".gq-report .report-fold > summary", width)
            await show(page, ".gq-report .report-fold .md")
            if (!before) await wait(".gq-report iframe")
            await shot("report")
            if (!before) {
              await page.eval('location.hash="#w/lantern/quest/timing/chat"')
              await wait("[data-msg=quest-answer] iframe")
              assert.equal(await page.eval("!!document.querySelector('[data-msg=answer]')"), false)
              await shot("quest-chat")
              console.log(width, "God chat, quest chat and report. Preview, Source, copy, draft retention, expand, keyboard, wide table, sandbox, zero tracker requests")
            }
          } catch (error) {
            if (shots) await page.screenshot(join(shots, "diagnostic-" + width + ".png"))
            console.error(await page.eval("document.body.innerText.slice(0,900)"))
            throw error
          } finally { await page.close() }
        }
      } finally { await browser.close() }
    } finally { await app.close() }
  } finally { trap.stop(true) }
  assert.deepEqual(requests, [])
}

async function checkControls(p: BrowserPage, width: number, shot: (name: string) => Promise<void>) {
  const root = "[data-msg=answer] "
  const iframe = element(root + "iframe")
  const draft = "Keep my unsent reply"
  const composer = element(".say textarea")
  await p.eval(`(() => {
    Object.defineProperty(navigator, "clipboard", { value: { writeText: async s => { window.copied = s } } })
    ${composer}.focus({preventScroll: true})
  })()`)
  await p.type(draft)
  await p.waitFor(`${composer}.value === ${JSON.stringify(draft)}`, "draft typed")
  assert.ok(await p.eval(`(() => {
    const f = ${iframe}
    return f.getAttribute('sandbox') === '' && !f.hasAttribute('src') && f.referrerPolicy === 'no-referrer' &&
      f.contentDocument === null && f.srcdoc.includes("default-src 'none'") && f.srcdoc.includes("form-action 'none'") &&
      f.srcdoc.includes('Review time')
  })()`))
  await press(p, root + "[role=tab]:last-child", width)
  await p.waitFor(`${element(root + "pre")}?.textContent === ${JSON.stringify(chart)}`, "original HTML source")
  await shot("source")
  await press(p, root + "button[aria-label='Copy source']", width)
  assert.equal(await p.eval("window.copied"), chart)
  await p.waitFor("!document.querySelector('.gk-toast')", "copy confirmation clears")
  await p.eval(`${element(root + "[role=tab]:last-child")}.focus()`)
  await p.key("ArrowLeft")
  await p.waitFor(`!!${iframe}`, "arrow key returns to preview")
  await press(p, root + "button[aria-label^=Expand]", width)
  await p.waitFor("!!document.querySelector('[role=dialog] iframe')", "expanded HTML")
  await shot("expanded")
  await p.key("Escape")
  await p.waitFor("!document.querySelector('[role=dialog]')", "Escape closes preview")
  assert.equal(await p.eval(`${composer}.value`), draft)
  await show(p, "[data-msg=notes]")
  await p.waitFor("!!document.querySelector('[data-msg=notes] .md-table')", "Markdown table")
  assert.ok(await p.eval("!!document.querySelector('[data-msg=notes] blockquote')"))
  await shot("markdown")
  await show(p, "[data-msg=wide]")
  const widePanel = "[data-msg=wide] .rich-panel"
  await p.waitFor(`!!${element(widePanel + " .md-table")}`, "wide Markdown table")
  assert.equal(await p.eval(`${element(widePanel)}.querySelectorAll("th").length`), 5)
  assert.equal(await p.eval(`${element(widePanel)}.querySelector("pre")?.textContent`), "<span>Just a sample</span>")
  assert.equal(await p.eval(`!!${element(widePanel)}.querySelector("a, img, iframe")`), false)
  await shot("wide")
  await press(p, "[data-msg=wide] button[aria-label='Expand Markdown']", width)
  await p.waitFor("!!document.querySelector('[role=dialog] .md-table')", "expanded Markdown table")
  if (width < 600) assert.equal(await p.eval(`(() => {
    const t = document.querySelector('[role=dialog] .md-table-wrap')
    return t.scrollWidth <= t.clientWidth + 1 && t.querySelector('.md-cell-heading').offsetWidth > 0
  })()`), true, "wide phone table keeps each value with its heading")
  await shot("wide-expanded")
  await press(p, "[role=dialog] [role=tab]:last-child", width)
  await p.waitFor("!!document.querySelector('[role=dialog] .rich-source')", "expanded Markdown source")
  assert.equal(await p.eval("document.querySelector('[role=dialog] .rich-source').textContent"), wide)
  await shot("wide-source")
  await press(p, "[role=dialog] .gk-sheet-close", width)
  await p.waitFor("!document.querySelector('[role=dialog]')", "close restores chat")
  assert.equal(await p.eval(`${composer}.value`), draft)
  await show(p, "[data-msg=definition]")
  await p.waitFor("!!document.querySelector('[data-msg=definition] .rich-panel pre')", "reference-only Markdown falls back to text")
}

await run()
