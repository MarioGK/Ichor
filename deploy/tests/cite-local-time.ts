import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { StoredTranscript } from "../../src/agents.ts"
import type { Message } from "../../src/types.ts"
import { citeAttr, MessageCites, readCiteSource } from "../../src/web/cite.tsx"
import { clock } from "../../src/web/ui.tsx"
import { assertNoOverflow, eq, need, parseShotsDir, seen, selectSubstring } from "../cite-helpers.ts"
import { project } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type BrowserPage, type IchorApp, type SeedDoc } from "../page.ts"

const timezoneId = "America/Sao_Paulo"
const at = Date.parse("2026-06-15T00:07:00Z")
const turn = Date.parse("2026-06-15T03:42:00Z")
const source = { id: "midnight", project: project.id, at }
const legacy = { message: source.id, project: project.id, from: "god", where: "The God, 00:07 UTC", text: "Check the tide" } as const
const god = { project: project.id, from: "god", turn, where: "God's turn, 03:42 UTC", text: "Watch the pier" } as const
const shots = parseShotsDir()

// Exercise the existing component before loading any new module. On the old tree
// the failure reports the actual UTC label, even on a machine without Chromium.
process.env.TZ = timezoneId
const html = renderToStaticMarkup(createElement(MessageCites, { cites: [{ ...legacy, sourceAt: at }, god] }))
eq(html.match(/class="cite-card-where">([^<]+)/)?.[1], `The God, ${clock(at)}`, "saved message card")
const { citeLabel } = await import("../../src/web/cite-label.ts")
eq(citeLabel(god), `God's turn, ${clock(turn)}`, "legacy turn")
eq(citeLabel({ ...god, sourceAt: at, where: "God's turn" }), citeLabel(god), "turn uses its own start")
eq(citeLabel(legacy), legacy.where, "no invented day")
eq(citeLabel(legacy, [{ ...source, project: "other" }, { ...source, id: "other" }]), legacy.where, "exact pointer only")
eq(citeLabel(legacy, [source]), `The God, ${clock(at)}`, "visible legacy source")
eq(citeLabel({ ...legacy, sourceAt: at }, [{ ...source, at: turn }]), `The God, ${clock(at)}`, "saved epoch first")
for (const bad of [NaN, Infinity, 1.5, 9e15]) {
  eq(citeLabel({ ...legacy, sourceAt: bad }), legacy.where, "invalid source")
  eq(citeLabel({ ...legacy, sourceAt: bad }, [source]), citeLabel(legacy, [source]), "invalid saved time falls back")
  eq(citeLabel({ ...god, turn: bad, sourceAt: at }), god.where, "invalid turn")
}
const quest = { quest: "q", where: "Quest 4: Launch, 00:07 UTC", sourceAt: at }
eq(citeLabel(quest), quest.where, "unrelated suffix")
eq(citeLabel({ ...legacy, where: "Ada, 00:07 UTC team", sourceAt: at }), `Ada, 00:07 UTC team, ${clock(at)}`, "keep interior words")
const attr = citeAttr({ ...legacy, sourceAt: at })
eq(readCiteSource({ getAttribute: () => attr["data-cite"] } as unknown as Element)?.sourceAt, at, "selection time")
console.log("Citation clock, source fallback, selection and legacy labels passed")

const transcript: StoredTranscript = {
  v: 1,
  messages: [
    { turn: 1, who: "told", text: "Check the harbor." },
    { turn: 1, who: "agent", text: "Watch the pier before sunrise.", result: { reply: "The harbor is clear." } },
  ],
  size: 320,
}
const docs: SeedDoc[] = [
  { kind: "user", doc: { id: "owner", email: "owner@example.com", name: "Mario", role: "owner", at: at - 1000 } },
  { kind: "server", doc: { id: "local", ssh: null, on: true } },
  { kind: "project", doc: { ...project, godTurns: [{
    started: turn, ended: turn + 8000, capturedAt: turn + 9000, thread: "tide", server: "local", model: project.models.god,
    state: "done", transcript: "pier", size: transcript.size,
  }] } },
  { kind: "message", doc: { ...source, from: "god", text: "Check the tide before departure." } },
  { kind: "message", doc: { id: "reference", project: project.id, from: "god", text: "Harbor watch started.", turn, at: turn } },
  { kind: "message", doc: {
    id: "legacy", project: project.id, from: "you", by: "owner", text: "Earlier notes.", at: turn + 1000, cites: [legacy, god],
  } },
]

const row = (id: string) => `.gchat-item[data-msg="${id}"]`
const get = (selector: string) => `document.querySelector(${JSON.stringify(selector)})`
const click = (page: BrowserPage, selector: string) => page.eval(`${get(selector)}.click()`)
const chat = async (page: BrowserPage, app: IchorApp) => {
  await page.cdp("Emulation.setTimezoneOverride", { timezoneId })
  await page.goto(`${app.url}/open/${encodeURIComponent(app.key)}`)
  await page.waitFor(get(".mn-scroll .mn-row"), "owner signed in", 25_000)
  await page.eval(`location.hash = "#w/lantern/chat"`)
  await page.waitFor(get(row("legacy")), "chat loaded")
}

async function reload(page: BrowserPage, selector: string) {
  await page.eval("window.oldDocument = true")
  await page.reload()
  await page.waitFor(`!window.oldDocument && ${get(selector)}`, "new document with " + selector, 25_000)
}

async function labels(page: BrowserPage, stage: string, expected: string[], id?: string) {
  const selector = id ? `${row(id)} .cite-card-where` : ".cite-chip-where"
  const actual = await page.eval<{ label: string; jump: string }[]>(`[...document.querySelectorAll(${JSON.stringify(selector)})].map(el => ({
    label: el.textContent, jump: el.closest("button").getAttribute("aria-label")
  }))`)
  eq(actual.length, 2, stage)
  for (const [i, { label, jump }] of actual.entries()) {
    eq(label, expected[i]!, stage)
    eq(jump, `Jump to ${label}${id ? ": " + [legacy.text, god.text][i] : ""}`, stage + " accessible jump")
  }
  console.log(stage, actual.map(x => x.label))
}

async function capture(page: BrowserPage, stage: string) {
  const settle = () => page.eval(`new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`)
  for (const width of [360, 390, 1440]) {
    const mobile = width < 500
    await page.setViewport({ width, mobile, height: mobile ? 800 : 900 })
    await settle()
    await assertNoOverflow(page, stage + width)
    if (!shots) continue
    await page.screenshot(join(shots, `cite-time-${stage}-${width}.png`))
    if (!mobile) continue
    // Headless Chromium has no OS keyboard. Tap the real composer and emulate
    // the remaining viewport, saving each scroll position of the citation tray.
    const { x, y } = await page.eval<{ x: number; y: number }>(`(() => {
      const r = document.querySelector(".say textarea").getBoundingClientRect()
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 }
    })()`)
    await page.touchTap(x, y)
    await page.waitFor(`document.activeElement === document.querySelector(".say textarea")`, "touch composer")
    await page.setViewport({ width, mobile, height: 480 })
    await settle()
    await assertNoOverflow(page, stage + " keyboard " + width)
    for (const i of [0, 1]) {
      const selector = stage === "draft" ? ".cite-chip" : ".gchat-item-msg .cite-card"
      await page.eval(`[...document.querySelectorAll("${selector}")].at(${i - 2}).scrollIntoView({block:"nearest"})`)
      await settle()
      await page.screenshot(join(shots, `cite-time-${stage}-${width}-keyboard-${i}.png`))
    }
  }
}

async function journey(page: BrowserPage, app: IchorApp) {
  await chat(page, app)
  eq(await page.eval(`new Date(${at}).getUTCDate()`), 15, "UTC day")
  eq(await page.eval(`new Date(${at}).getDate()`), 14, "previous local day")
  eq(await page.eval(`new Date(${at}).getHours()`), 21, "São Paulo hour")
  const reference = (id: string) => seen(page, `${get(row(id) + " .gchat-msg-time")}?.textContent`, id)
  const first = await reference(source.id)
  const second = await reference("reference")
  need(first !== second, "message and God reference must show distinct clocks")
  const draft = [`God, ${first}`, `God's turn, ${second}`]
  const sent = [`The God, ${first}`, draft[1]!]
  await labels(page, "legacy with visible source", sent, "legacy")

  await selectSubstring(page, row(source.id) + " [data-cite]", legacy.text)
  await page.waitFor(get(".cite-float"), "message selection")
  eq(await page.eval(`${get(".cite-float")}.getAttribute("aria-label")`), `Cite selected passage from ${draft[0]}`, "message selection label")
  await click(page, ".cite-float")
  await page.waitFor(`${get(".cite-note-input")} === document.activeElement`, "message comment")
  await page.type("When do we leave?")
  await page.key("Enter")
  await page.eval(`location.hash = "#w/lantern/god/${turn}"`)
  await page.waitFor(`[...document.querySelectorAll(".ag-said")].some(el => el.textContent.includes("Watch the pier"))`, "turn transcript")
  await selectSubstring(page, ".ag-said", god.text)
  await page.waitFor(get(".cite-float"), "turn selection")
  eq(await page.eval(`${get(".cite-float")}.getAttribute("aria-label")`), `Cite selected passage from ${draft[1]}`, "turn selection label")
  await click(page, ".cite-float")
  await page.waitFor(get(".cite-away-go"), "away bar")
  eq(await page.eval(`${get(".cite-away-passage")}.title`), draft[1], "away title")
  await click(page, ".cite-away-go")
  await page.waitFor(`document.querySelectorAll(".cite-chip").length === 2`, "both drafts")
  await labels(page, "draft", draft)
  await reload(page, ".cite-chip")
  await labels(page, "restored draft", draft)
  await capture(page, "draft")

  await page.eval(`${get(".say textarea")}.focus()`)
  await page.type("Compare both watches.")
  await page.key("Enter")
  const id = await seen(page, `[...document.querySelectorAll(".gchat-item-msg")].find(el =>
    el.textContent.includes("Compare both watches."))?.dataset.msg`, "sent message")
  const read = () => fetch(`${app.url}/api/message/${encodeURIComponent(id)}`, { headers: { authorization: `Bearer ${app.key}` } })
  let response = await read()
  for (let n = 0; response.status === 404 && n < 50; n++) {
    await Bun.sleep(100)
    response = await read()
  }
  need(response.ok, "server acknowledgement " + response.status)
  const stored = await response.json() as Message
  eq(stored.cites?.[0]?.sourceAt, at, "saved source time")
  eq(stored.cites?.[0]?.where, legacy.where, "server message label")
  eq(stored.cites?.[1]?.where, god.where, "server turn label")
  eq(stored.cites?.[1]?.turn, turn, "saved turn")
  const card = row(id) + " .cite-card-where"
  await page.waitFor(`${get(card)}?.textContent.startsWith("The God, ")`, "server replaced optimistic card")
  await labels(page, "acknowledged", sent, id)
  await reload(page, card)
  await labels(page, "reloaded", sent, id)
  await capture(page, "sent")
  return { id, sent, first }
}

// Move the real source beyond the newest 300. A fresh browser context cannot
// get its clock from any previous page, local storage or cached chat history.
async function history(page: BrowserPage, app: IchorApp, result: Awaited<ReturnType<typeof journey>>) {
  await app.stop()
  app.seed(Array.from({ length: 320 }, (_, i) => ({
    kind: "message",
    doc: { id: `filler-${i}`, project: project.id, from: "god", text: `Report ${i}`, at: at + (i + 1) * 1000 },
  })))
  await app.restart()
  await chat(page, app)
  const { id, sent, first } = result
  await page.waitFor(get(row(id) + " .cite-card-main"), "saved cards")
  eq(await page.eval(`Boolean(${get(row(source.id))})`), false, "source outside initial history")
  await labels(page, "saved without history", sent, id)
  await labels(page, "legacy without history", [legacy.where, sent[1]!], "legacy")
  await click(page, row("legacy") + " .cite-card-main")
  const lit = `[...(CSS.highlights.get("ichor-cite") ?? [])].map(r => r.toString()).join("")`
  eq(await seen(page, lit, "legacy message highlight"), legacy.text, "exact old words")
  eq(await page.eval(`${get(row(source.id) + " .gchat-msg-time")}.textContent`), first, "opened source time")
  await labels(page, "legacy after jump", sent, "legacy")
  await click(page, row("legacy") + " .cite-card:nth-child(2) .cite-card-main")
  await page.waitFor(`location.pathname === "/lantern/god/${turn}" && ${get(".ag-said")}`, "legacy turn opened")
  await page.waitFor(`${lit} === ${JSON.stringify(god.text)}`, "exact legacy transcript highlight")
}

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium unavailable. Browser journey and screenshots skipped.")
} else {
  const browser = await startBrowser({ chromeBin })
  try {
    const app = await startIchor({ docs })
    try {
      const dir = join(app.homeDir, "transcripts")
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "pier"), Bun.gzipSync(Buffer.from(JSON.stringify(transcript))))
      const options = { width: 1440, height: 900, isolated: true }
      const page = await browser.newPage(options)
      const result = await journey(page, app)
      await page.close()
      await history(await browser.newPage(options), app, result)
      console.log("São Paulo citation journey and both legacy highlights passed")
    } finally {
      await app.close()
    }
  } finally {
    await browser.close()
  }
}
