import assert from "node:assert/strict"
import type { PageHandle } from "../phone.ts"

type Selection = { start: number; end: number; dir: string }
type Measure = {
  simulated: boolean
  vv: { height: number; offsetTop: number }
  inner: { width: number; height: number }
  band: { top: number; bottom: number }
  pane: { top: number; bottom: number; height: number; width: number; left: number; right: number }
  chat: { top: number; bottom: number; clientHeight: number; scrollHeight: number; scrollTop: number; gap: number }
  say: { top: number; bottom: number; left: number; right: number }
  field: { top: number; bottom: number; left: number; right: number; height: number; scrollHeight: number; clientHeight: number }
  last: { id: string; top: number; bottom: number; left: number; right: number } | null
  draft: string
  selection: Selection
  focused: boolean
  scroll: { x: number; y: number }
  overflow: number
}

const INSTALL = `(() => {
  const vv = window.visualViewport;
  if (!vv) throw new Error("Missing visualViewport");
  const field = document.querySelector(".gchat .say textarea");
  const pane = document.querySelector(".chatpane.gchat");
  if (!(field instanceof HTMLTextAreaElement) || !(pane instanceof HTMLElement)) throw new Error("Chat composer or pane missing");
  const heightDescriptor = Object.getOwnPropertyDescriptor(vv, "height");
  const offsetDescriptor = Object.getOwnPropertyDescriptor(vv, "offsetTop");
  const original = {
    value: field.value,
    start: field.selectionStart,
    end: field.selectionEnd,
    dir: field.selectionDirection || "none",
    focused: document.activeElement === field,
    style: field.style.cssText,
    scrollTop: field.scrollTop,
  };
  const write = value => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  };
  const apply = (height, offset, mode) => {
    Object.defineProperty(vv, "height", { configurable: true, value: height });
    Object.defineProperty(vv, "offsetTop", { configurable: true, value: offset });
    if (mode === "scroll") vv.dispatchEvent(new Event("scroll"));
    else if (mode === "resize") vv.dispatchEvent(new Event("resize"));
    else { vv.dispatchEvent(new Event("resize")); vv.dispatchEvent(new Event("scroll")); }
  };
  const restoreViewport = () => {
    if (heightDescriptor) Object.defineProperty(vv, "height", heightDescriptor);
    else delete vv.height;
    if (offsetDescriptor) Object.defineProperty(vv, "offsetTop", offsetDescriptor);
    else delete vv.offsetTop;
    vv.dispatchEvent(new Event("resize"));
    vv.dispatchEvent(new Event("scroll"));
  };
  const measure = () => {
    const bandTop = Math.max(0, vv.offsetTop);
    const bandBottom = Math.min(window.innerHeight, bandTop + vv.height);
    const paneRect = pane.getBoundingClientRect();
    const chat = pane.querySelector(".chat");
    const say = pane.querySelector(".say");
    if (!chat || !say) throw new Error("Chat scroller or composer missing");
    const view = chat.getBoundingClientRect();
    const rows = chat.querySelectorAll(".gchat-stream > .gchat-item");
    const last = rows[rows.length - 1];
    const lastRect = last ? last.getBoundingClientRect() : null;
    const sayRect = say.getBoundingClientRect();
    const box = field.getBoundingClientRect();
    return {
      simulated: true,
      vv: { height: vv.height, offsetTop: vv.offsetTop },
      inner: { width: window.innerWidth, height: window.innerHeight },
      band: { top: bandTop, bottom: bandBottom },
      pane: { top: paneRect.top, bottom: paneRect.bottom, height: paneRect.height, width: paneRect.width, left: paneRect.left, right: paneRect.right },
      chat: { top: view.top, bottom: view.bottom, clientHeight: chat.clientHeight, scrollHeight: chat.scrollHeight, scrollTop: chat.scrollTop, gap: chat.scrollHeight - chat.clientHeight - chat.scrollTop },
      say: { top: sayRect.top, bottom: sayRect.bottom, left: sayRect.left, right: sayRect.right },
      field: { top: box.top, bottom: box.bottom, left: box.left, right: box.right, height: box.height, scrollHeight: field.scrollHeight, clientHeight: field.clientHeight },
      last: lastRect && last ? { id: last.dataset.msg || "", top: lastRect.top, bottom: lastRect.bottom, left: lastRect.left, right: lastRect.right } : null,
      draft: field.value,
      selection: { start: field.selectionStart, end: field.selectionEnd, dir: field.selectionDirection || "none" },
      focused: document.activeElement === field,
      scroll: { x: window.scrollX, y: window.scrollY },
      overflow: Math.max(document.documentElement.scrollWidth - window.innerWidth, pane.scrollWidth - pane.clientWidth, chat.scrollWidth - chat.clientWidth),
    };
  };
  const restore = () => {
    restoreViewport();
    if (field.value !== original.value) write(original.value);
    field.style.cssText = original.style;
    field.scrollTop = original.scrollTop;
    if (original.focused) field.focus({ preventScroll: true });
    else field.blur();
    try { field.setSelectionRange(original.start, original.end, original.dir); } catch {}
    delete window.__chatKeyboard;
  };
  window.__chatKeyboard = { field, pane, write, apply, restore, measure };
})()`

function selectionFor(draft: string, needle: string, length = needle.length): Selection {
  const start = draft.indexOf(needle)
  assert.ok(start >= 0, "draft is missing " + needle)
  return { start, end: start + length, dir: "backward" }
}

async function settle(page: PageHandle): Promise<void> {
  await page.eval("window.__kbFrames = 5; requestAnimationFrame(function tick(){ if (--window.__kbFrames) requestAnimationFrame(tick) }); void 0")
  await page.waitFor("window.__kbFrames === 0", "keyboard layout frames")
}

async function writeDraft(page: PageHandle, draft: string, selection: Selection, minHeight?: number): Promise<void> {
  await page.eval(`window.__chatKeyboard.write(${JSON.stringify(draft)})`)
  if (minHeight !== undefined) {
    await page.waitFor(`window.__chatKeyboard.field.getBoundingClientRect().height > ${minHeight + 8}`, "composer grew")
  }
  await page.eval(`(() => {
    const field = window.__chatKeyboard.field;
    field.focus({ preventScroll: true });
    field.setSelectionRange(${selection.start}, ${selection.end}, ${JSON.stringify(selection.dir)});
  })()`)
  await settle(page)
  await page.waitFor(`(() => {
    const field = window.__chatKeyboard.field;
    return field.value === ${JSON.stringify(draft)} && field === document.activeElement &&
      field.selectionStart === ${selection.start} && field.selectionEnd === ${selection.end} &&
      field.selectionDirection === ${JSON.stringify(selection.dir)} &&
      !document.querySelector(".gchat .say .send").disabled;
  })()`, "draft and selection ready")
}

function verify(m: Measure, expected: { draft: string; selection: Selection }, label: string, tag: string): void {
  const info = `${tag} ${label} simulated visualViewport ${JSON.stringify(m)}`
  assert.equal(m.simulated, true, info)
  assert.equal(m.draft, expected.draft, "draft changed: " + info)
  assert.deepEqual(m.selection, expected.selection, "selection changed: " + info)
  assert.equal(m.focused, true, "composer lost focus: " + info)
  assert.deepEqual(m.scroll, { x: 0, y: 0 }, "page scrolled: " + info)
  assert.ok(m.overflow <= 1, "horizontal overflow " + m.overflow + ": " + info)
  assert.ok(Math.abs(m.chat.gap) <= 2, "chat not at the end gap " + m.chat.gap + ": " + info)
  assert.ok(m.band.bottom > m.band.top, info)
  assert.ok(m.pane.top >= m.band.top - 1 && m.pane.bottom <= m.band.bottom + 1, "pane outside visible viewport: " + info)
  assert.ok(Math.abs(m.pane.height - (m.band.bottom - m.band.top)) <= 1, "pane height does not fit visible viewport: " + info)
  assert.ok(m.say.top >= m.band.top - 1 && m.say.bottom <= m.band.bottom + 1, "composer clipped vertically: " + info)
  assert.ok(m.say.left >= -1 && m.say.right <= m.inner.width + 1, "composer clipped horizontally: " + info)
  assert.ok(m.field.top >= m.say.top - 1 && m.field.bottom <= m.band.bottom + 1, "composer field clipped: " + info)
  assert.ok(m.field.height >= 44, "composer field too short: " + info)
  assert.ok(m.field.scrollHeight <= m.field.clientHeight + 2, "composer field content clipped: " + info)
  assert.ok(m.last, "no last message: " + info)
  const last = m.last!
  const limit = Math.min(m.band.bottom, m.say.top)
  assert.ok(last.bottom <= limit + 2, "latest message covered by composer or keyboard: " + info)
  assert.ok(last.bottom > m.band.top, "latest message above visible viewport: " + info)
  assert.ok(last.left >= -1 && last.right <= m.inner.width + 1, "latest message clipped horizontally: " + info)
  assert.ok(m.chat.top >= m.pane.top - 1 && m.chat.bottom <= m.say.top + 2, "chat scroller outside pane or composer: " + info)
  console.log(`${tag} ${label} simulated visualViewport`, JSON.stringify({
    vv: m.vv, band: m.band, pane: m.pane, say: m.say, last: m.last,
    gap: m.chat.gap, overflow: m.overflow, selection: m.selection, draft: m.draft.split("\n").length,
  }))
}

export async function checkChatKeyboard(page: PageHandle): Promise<void> {
  const tag = `${page.engine} ${await page.eval<number>("innerWidth")}px`
  await page.eval(INSTALL)
  try {
    let draft = ["Draft 1", "Draft 2", "Draft 3", "Draft 4"].join("\n")
    let selection = selectionFor(draft, "Draft 2")
    let expected = { draft, selection }
    await writeDraft(page, draft, selection)
    const base = await settle(page).then(() => page.eval<Measure>("window.__chatKeyboard.measure()"))
    verify(base, expected, "open", tag)

    const innerHeight = base.inner.height
    const keyboard = Math.round(innerHeight * 0.56)
    const room = innerHeight - keyboard
    assert.ok(keyboard >= 240 && room >= 80, "viewport too small for keyboard check: " + JSON.stringify(base.inner))
    const apply = async (height: number, offset: number, mode: string): Promise<Measure> => {
      await page.eval(`window.__chatKeyboard.apply(${height}, ${offset}, ${JSON.stringify(mode)})`)
      await settle(page)
      return page.eval<Measure>("window.__chatKeyboard.measure()")
    }

    let m = await apply(keyboard, 0, "resize")
    verify(m, expected, "shrink", tag)

    m = await apply(keyboard, Math.floor(room * 0.5), "resize")
    verify(m, expected, "pan", tag)

    m = await apply(keyboard, room, "scroll")
    verify(m, expected, "offset-only scroll to max pan", tag)

    m = await apply(keyboard, 0, "scroll")
    verify(m, expected, "offset-only scroll back", tag)

    const beforeGrowth = m.field.height
    const grown = ["Draft 1", "Draft 2", "Draft 3", "Draft 4", "Draft 5", "Draft 6", "Draft 7"].join("\n")
    const grownSelection = selectionFor(grown, "Draft 6")
    draft = grown
    selection = grownSelection
    expected = { draft, selection }
    await writeDraft(page, draft, selection, beforeGrowth)
    await settle(page)
    m = await page.eval<Measure>("window.__chatKeyboard.measure()")
    assert.ok(m.field.height > beforeGrowth + 8, "composer did not grow: " + JSON.stringify(m))
    verify(m, expected, "composer growth", tag)

    const grownHeight = Math.round(innerHeight * 0.78)
    const growOffset = Math.floor((innerHeight - grownHeight) * 0.5)
    m = await apply(grownHeight, growOffset, "resize")
    verify(m, expected, "viewport growth", tag)

    m = await apply(innerHeight, 0, "resize")
    verify(m, expected, "dismissal", tag)
    assert.ok(Math.abs(m.pane.height - innerHeight) <= 1, "pane did not return to full height after dismissal: " + JSON.stringify(m))
    const fullPaneHeight = m.pane.height

    for (let cycle = 1; cycle <= 2; cycle++) {
      m = await apply(keyboard, 0, "resize")
      verify(m, expected, `repeat ${cycle} shrink`, tag)
      m = await apply(keyboard, room, "scroll")
      verify(m, expected, `repeat ${cycle} pan`, tag)
      m = await apply(innerHeight, 0, "resize")
      verify(m, expected, `repeat ${cycle} dismissal`, tag)
      assert.ok(Math.abs(m.pane.height - fullPaneHeight) <= 1, `accumulated size loss after cycle ${cycle}: ` + JSON.stringify(m))
    }
  } finally {
    await page.eval("(() => { if (window.__chatKeyboard) window.__chatKeyboard.restore(); })()").catch(() => {})
    await settle(page).catch(() => {})
    await page.eval("delete window.__kbFrames").catch(() => {})
  }
  await settle(page)
  await page.waitFor(`(() => {
    const chat = document.querySelector(".chat");
    return !window.__chatKeyboard && chat && chat.scrollHeight - chat.clientHeight - chat.scrollTop <= 2;
  })()`, "restored chat at the end")
  console.log(tag, "keyboard check PASS (simulated visualViewport: shrink, pan, offset-only scroll, composer growth, viewport growth, dismissal, repeated resizing)")
}
