import type { DraftCite } from "../../src/web/outbox.ts"
import { eq, need } from "../cite-helpers.ts"
import { tapVisible } from "../cite-touch.ts"
import { byKey, project } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage } from "../page.ts"

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.env.ICHOR_REQUIRE_CHROME === "1") throw new Error("Chromium required for linked title drags")
  console.log("Skipping linked title drags without Chromium")
  process.exit(0)
}

const cases = [
  { id: "ask", n: 4, kind: "qcard", title: "Adjust mobile margins today", words: "mobile margins" },
  { id: "done", n: 5, kind: "qrow", title: "Polish silver borders today", words: "silver borders" },
] as const
type Case = typeof cases[number]
const link = (q: Case) => `[data-quest="${q.id}"] a.gchat-${q.kind}-hit[href]`
const chat = "#w/lantern/chat"

async function openChat(page: BrowserPage) {
  await page.eval(`location.hash = "${chat}"`)
  for (const q of cases) {
    await page.waitFor(`document.querySelector('${link(q)} .gchat-qtitle-text')`, q.kind)
  }
  await page.eval("document.fonts.ready.then(() => true)")
  // Returning from a quest slides chat horizontally, moving both drag endpoints.
  await page.waitFor('!document.querySelector(".app > main")?.getAnimations({ subtree: true }).some(a => a.id === "ichor-view-content")', "chat slide finished")
}

async function measure(page: BrowserPage, q: Case) {
  // Range measures the glyphs only. The browser selection comes entirely from CDP input.
  return page.eval<{ x: number; end: number; y: number }>(`(async () => {
    const el = document.querySelector('${link(q)} .gchat-qtitle-text')
    el.scrollIntoView({ block: "center", behavior: "instant" })
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
    const node = el.firstChild
    const words = ${JSON.stringify(q.words)}
    const i = node.data.indexOf(words)
    const range = document.createRange()
    range.setStart(node, i)
    range.setEnd(node, i + words.length)
    const rect = range.getClientRects()[0]
    const x = Math.round(rect.left + 1), end = Math.round(rect.right - 1)
    const y = Math.round(rect.top + rect.height / 2)
    if (![x, end].every(px => el.contains(document.elementFromPoint(px, y)))) throw Error("Title covered")
    return { x, end, y }
  })()`)
}

async function drag(page: BrowserPage, q: Case) {
  const { x, end, y } = await measure(page, q)
  const before = await page.eval<string>("location.href")
  await page.mouseMove(x, y)
  const mouse = (type: string, at: number, buttons: number) =>
    page.cdp("Input.dispatchMouseEvent", { type, x: at, y, button: "left", buttons, clickCount: 1 })
  await mouse("mousePressed", x, 1)
  for (let i = 1; i <= 8; i++) await mouse("mouseMoved", Math.round(x + (end - x) * i / 8), 1)
  await mouse("mouseReleased", end, 0)
  eq(await page.eval("document.body.dataset.dragged || ''"), "", "no native drag")
  eq(await page.eval("location.href"), before, `${q.kind} navigated on release`)
  eq(await page.eval("getSelection().toString()"), q.words, `${q.kind} selection on release`)
  await page.waitFor('document.querySelector(".cite-float")?.getClientRects().length', "Cite after drag")
  eq(await page.eval("location.href"), before, "still in chat")
  eq(await page.eval("getSelection().toString()"), q.words, "selection while Cite is visible")
  return { x, y }
}

async function cite(page: BrowserPage, q: Case) {
  await drag(page, q)
  const { x, y } = await page.eval<{ x: number; y: number }>(`(() => {
    const r = document.querySelector(".cite-float").getBoundingClientRect()
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
  })()`)
  await page.mouseClick(x, y)
  await page.waitFor(`[...document.querySelectorAll(".cite-chip-preview")].some(el => el.textContent.includes("${q.words}"))`, "title chip")
  const drafts = await page.eval<DraftCite[]>(`JSON.parse(localStorage.getItem("cites lantern"))`)
  const draft = drafts.at(-1)
  need(draft, "missing title draft")
  eq(draft.quest, q.id, "quest id")
  eq(draft.project, "lantern", "project")
  eq(draft.part, undefined, "title has no section")
  eq(draft.where, `Quest ${q.n}: ${q.title}`, "source label")
  eq(draft.text, q.words, "exact title words")
  console.log(q.kind, draft.where, draft.text)
}

async function opened(page: BrowserPage, q: Case, action: string) {
  await page.waitFor(`document.querySelector('.gq-page[data-quest="${q.id}"]') && location.pathname === "/lantern/${q.n}"`, action)
  console.log(action, await page.eval("location.pathname"))
}

async function exerciseDesktop(page: BrowserPage) {
  await openChat(page)
  await page.eval(`document.addEventListener("dragstart", () => document.body.dataset.dragged = "yes", { once: true })`)
  for (const q of cases) await cite(page, q)
  for (const q of cases) {
    const { x, y } = await drag(page, q)
    await page.mouseClick(x, y)
    await opened(page, q, "click after selection")

    await openChat(page)
    const focused = `document.activeElement.matches('${link(q)}:focus-visible')`
    for (let i = 0; i < 80 && !await page.eval(focused); i++) await page.key("Tab")
    need(await page.eval(focused), `Tab did not focus ${q.kind}`)
    await page.key("Enter")
    await opened(page, q, "Tab and Enter")
    await openChat(page)
    await drag(page, q)
    need(await page.eval(`document.activeElement.matches('${link(q)}')`), "dragged link has focus")
    await page.key("Enter")
    await opened(page, q, "Enter after selection")
    await openChat(page)
  }
}

const at = Date.now() - 60_000
const [card, row] = cases
const ichor = await startIchor({ docs: [
  { kind: "user", doc: { id: "owner", name: "Mario", email: "owner@example.com", role: "owner", at } },
  { kind: "project", doc: { ...project, id: "lantern", name: "Lantern", archived: undefined } },
  { kind: "message", doc: { id: "hello", project: "lantern", from: "god", text: "Ready.", at } },
  { kind: "quest", doc: { ...byKey.asking!, id: card.id, n: card.n, project: "lantern", title: card.title, at: at + 1000 } },
  { kind: "quest", doc: {
    id: row.id, n: row.n, project: "lantern", title: row.title, goal: row.title,
    state: "delivered", round: 1, at: at + 2000, ended: at + 3000, built: "Updated the borders.",
  } },
] })
try {
  const browser = await startBrowser({ chromeBin })
  try {
    // Start each phone at its native width, without the desktop selection and draft tray.
    for (const width of [1440, 360, 390]) {
      const mobile = width !== 1440
      const page = await browser.newPage({ width, height: mobile ? 844 : 900, mobile, isolated: true })
      try {
        await page.goto(`${ichor.url}/open/${encodeURIComponent(ichor.key)}`)
        await page.waitFor('document.querySelector(".mn-scroll .mn-row")', "owner ready")
        if (!mobile) {
          await exerciseDesktop(page)
          continue
        }
        const q = width === 360 ? card : row
        await openChat(page)
        await tapVisible(page, `${link(q)} .gchat-qtitle-text`, `tap ${q.kind} at ${width}px`)
        await opened(page, q, `tap at ${width}px`)
      } finally {
        await page.close()
      }
    }
  } finally {
    await browser.close()
  }
} finally {
  await ichor.close()
}
