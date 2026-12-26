import { join } from "node:path"
import type { Cite, Message } from "../src/types.ts"
import { assertNoOverflow, eq, need, selectSubstring } from "./cite-helpers.ts"
import { tapVisible } from "./cite-touch.ts"
import type { BrowserPage } from "./page.ts"

export const railPassage = "Check the bottom bar on phone while the comment keyboard is open."

export async function touchSelect(page: BrowserPage, selector: string, text: string) {
  const { x, y } = await page.eval<{ x: number; y: number }>(`(() => {
    const root = document.querySelector(${JSON.stringify(selector)});
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const needle = ${JSON.stringify(text)};
    for (let node; (node = walker.nextNode());) {
      const start = node.data.indexOf(needle);
      if (start < 0) continue;
      node.parentElement.scrollIntoView({ block: "center", behavior: "instant" });
      const range = document.createRange();
      range.setStart(node, start);
      range.setEnd(node, start + needle.length);
      const r = range.getClientRects()[0];
      if (!r) continue;
      const x = r.left + r.width / 2, y = r.top + r.height / 2;
      if (root.contains(document.elementFromPoint(x, y))) return { x, y };
    }
    throw new Error("No touch point on " + needle);
  })()`)
  await page.touchStart(x, y)
  try {
    await Bun.sleep(550)
    await selectSubstring(page, selector, text)
  } finally {
    await page.touchEnd()
  }
  await page.waitFor(`document.querySelector(".cite-touch-preview")?.textContent === ${JSON.stringify(text)}`, `touch selection: ${text}`)
}

async function phoneSize(page: BrowserPage, width: number, height: number) {
  await page.setViewport({ width, height, mobile: true, theme: "dark" })
  await page.waitFor(`innerWidth === ${width} && innerHeight === ${height}`, `phone ${width}×${height}`)
  await page.eval("new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))")
  await assertNoOverflow(page, `s1 ${width}×${height}`)
}

const geometry = `
  const box = el => el.getBoundingClientRect();
  const bar = document.querySelector(".cite-touch-bar, .cite-away-bar");
  const b = box(bar);
  const nav = document.querySelector(".mn-phonebar");
  const vv = visualViewport;
  const clear = b.left >= vv.offsetLeft && b.right <= vv.offsetLeft + vv.width + 1 &&
    b.top >= vv.offsetTop && b.bottom <= vv.offsetTop + vv.height + 1 &&
    (!nav?.getClientRects().length || b.bottom <= box(nav).top + 1);
  const visible = el => {
    const r = box(el);
    return el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) &&
      r.left >= b.left && r.right <= b.right + 1 && r.top >= b.top && r.bottom <= b.bottom + 1 &&
      r.height >= 12 && el.scrollHeight <= el.clientHeight + 1 &&
      el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2));
  };
`

export async function checkRailPreview(page: BrowserPage, shots?: string) {
  for (const [width, height] of [[360, 800], [360, 440], [390, 844], [390, 484]] as const) {
    await phoneSize(page, width, height)
    const g = await page.eval<{ source: number; preview: number; usable: number; fits: boolean; ellipsis: boolean; text: string }>(`(() => {
      ${geometry}
      const head = bar.querySelector(".cite-touch-head");
      const who = head.querySelector(".cite-touch-who");
      const preview = head.querySelector(".cite-touch-preview");
      const btn = bar.querySelector(".cite-touch-btn");
      const style = getComputedStyle(who);
      const words = document.createRange();
      words.selectNodeContents(preview);
      const ink = words.getBoundingClientRect();
      return {
        source: box(who).width,
        preview: Math.min(ink.right, box(preview).right) - Math.max(ink.left, box(preview).left),
        usable: box(head).width - parseFloat(getComputedStyle(head).columnGap),
        fits: clear && visible(head) && visible(who) && visible(preview) && visible(btn) &&
          box(who).right <= box(preview).left && head.scrollWidth <= head.clientWidth &&
          !btn.disabled && box(btn).height >= 48 && box(btn).width >= 48,
        ellipsis: who.textContent.startsWith("Quest 8:") && who.scrollWidth > who.clientWidth &&
          style.textOverflow === "ellipsis" && style.overflowX === "hidden" && style.whiteSpace === "nowrap",
        text: preview.textContent,
      };
    })()`)
    const label = `s1 preview ${width}×${height} ${JSON.stringify(g)}`
    eq(g.text, railPassage, label)
    need(g.ellipsis && g.source >= 60 && g.preview >= 140 && g.preview >= g.usable / 2 - 1 && g.fits, label)
    console.log(label)
    if (shots) await page.screenshot(join(shots, `cite-preview-${width}x${height}.png`))
  }
  await phoneSize(page, 390, 844)
}

async function typeNote(page: BrowserPage, note: string) {
  await tapVisible(page, ".cite-away-note", `comment: ${note}`)
  await page.waitFor('document.activeElement?.matches(".cite-away-note")', "one tap focused comment")
  await page.type(note)
  eq(await page.eval<string>("document.activeElement.value"), note, "typed in tapped comment")
}

export async function checkRailNote(page: BrowserPage, note: string, shots?: string) {
  await typeNote(page, note)
  for (const [width, height] of [[360, 440], [390, 484]] as const) {
    await phoneSize(page, width, height)
    const ok = await page.eval<boolean>(`(() => {
      ${geometry}
      const input = bar.querySelector(".cite-away-note");
      const passage = bar.querySelector(".cite-away-passage");
      return clear && visible(input) && input === document.activeElement && input.value === ${JSON.stringify(note)}
        && visible(passage) && box(passage).width >= 140 && passage.textContent === ${JSON.stringify(railPassage)};
    })()`)
    need(ok, `s1 ${width}×${height}: focused comment or passage lost or obscured`)
    if (shots) await page.screenshot(join(shots, `cite-comment-${width}x${height}.png`))
  }
  await phoneSize(page, 390, 844)
}

export async function sentCard(page: BrowserPage, note: string) {
  const item = `[...document.querySelectorAll(".cite-card-note")].find(el => el.textContent === ${JSON.stringify(note)})?.closest(".gchat-item-msg")`
  await page.waitFor(`!document.querySelector(".cite-chip") && (${item})?.dataset.msg`, `sent: ${note}`)
  const id = await page.eval<string>(`(${item}).dataset.msg`)
  return { id, selector: `.gchat-item-msg[data-msg=${JSON.stringify(id)}] .cite-card-main` }
}

export function checkTranscript(cite: Cite, turn: number | undefined, text: string, note?: string) {
  eq(cite.text, text, `s5 ${text} passage`)
  eq(cite.note, note, `s5 ${text} comment`)
  eq(cite.turn, turn, `s5 ${text} God turn`)
  eq(cite.agent, turn === undefined ? "thr-ag-1" : undefined, `s5 ${text} agent`)
  eq(cite.quest, turn === undefined ? "q-ag-1" : undefined, `s5 ${text} quest`)
}

async function checkDestination(page: BrowserPage, turn: number | undefined, text: string) {
  const route = turn === undefined
    ? 'location.pathname.startsWith("/lantern/31-") && location.pathname.endsWith("/agent/thr-ag-1")'
    : `location.pathname === "/lantern/god/${turn}"`
  await page.waitFor(`${route} && [...(CSS.highlights.get("ichor-cite") ?? [])].some(r =>
    r.startContainer.isConnected && r.toString() === ${JSON.stringify(text)})`, `s5 returned to ${text}`)
}

export async function checkKeyboardReturn(page: BrowserPage, id: string, turn: number | undefined, text: string) {
  await page.eval('location.hash = "#w/lantern/chat"')
  const selector = `.gchat-item-msg[data-msg=${JSON.stringify(id)}] .cite-card-main[aria-label$="${text}"]`
  await page.waitFor(`document.querySelector(${JSON.stringify(selector)})`, `s5 keyboard card ${text}`)
  const { x, y } = await page.eval<{ x: number; y: number }>(`(() => {
    const card = document.querySelector(${JSON.stringify(selector)});
    card.scrollIntoView({ block: "center", behavior: "instant" });
    const r = card.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`)
  await page.mouseClick(x, y)
  await checkDestination(page, turn, text)
}

export async function phoneTranscript(
  page: BrowserPage, turn: number | undefined, fetchMessage: (id: string) => Promise<Message>,
  checkBar: (page: BrowserPage, label: string) => Promise<void>,
) {
  const agent = turn === undefined
  const hash = agent ? "#w/lantern/quest/q-ag-1/agent/thr-ag-1" : `#w/lantern/god/${turn}`
  const selector = agent ? '[data-msg="2"] .ag-said' : '[data-msg="1"] .ag-said'
  const text = agent ? "AGENT_SAID_901" : "GOD_TURN_903"
  const note = agent ? "Check the agent alignment on phone." : "Check the God turn on phone."
  await page.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })
  await page.eval(`location.hash = ${JSON.stringify(hash)}`)
  await page.waitFor(`document.querySelector(${JSON.stringify(selector)})?.textContent.includes("${text}")`, `s5 phone ${text}`)
  await touchSelect(page, selector, text)
  await tapVisible(page, ".cite-touch-btn", `s5 phone Cite ${text}`)
  await page.waitFor('document.querySelector(".cite-away-count")?.textContent === "1"', `s5 phone one cite ${text}`)
  await checkBar(page, `s5 phone ${text}`)
  await typeNote(page, note)
  await tapVisible(page, ".cite-away-go", "s5 phone Write to the God")
  await page.waitFor('location.pathname === "/lantern/chat" && document.querySelectorAll(".cite-chip").length === 1', `s5 chip ${text}`)
  await tapVisible(page, ".say .send", `s5 phone Send ${text}`)
  const card = await sentCard(page, note)
  const stored = await fetchMessage(card.id)
  eq(stored.cites?.length, 1, `s5 phone stored ${text}`)
  checkTranscript(stored.cites![0]!, turn, text, note)
  await tapVisible(page, card.selector, `s5 phone jump ${text}`)
  await checkDestination(page, turn, text)
}
