/**
 * Browser & unit tests for Reply and Copy on every message (Quest 20 Task 6):
 * 1. Pure unit checks for copy text, reply labels, and DraftReply parsing
 * 2. Headless Chromium checks (skipped cleanly without Chromium; one Chromium, under a minute):
 *    - Desktop 1440px (dark & light) + narrow 780px: hover toolbar inside .item, 0 shift, 0 overlap,
 *      rendered only on hovered/focused item; aria-labels name author/quest; WCAG AA contrast
 *    - Keyboard: 1 roving tab stop in stream, ArrowUp/Down/Home/End, R/Enter reply, C copy,
 *      Tab reaches Reply/Copy buttons, Escape goes to composer, keys inside card links/buttons/folds untouched
 *    - Copy equals m.text verbatim (markdown, newlines), file-only gives filenames, quest card gives
 *      "Quest N: title" (guest: without number), status sentence, and summary; "Copied" toast + SR status
 *    - Reply bar above composer: who + first words, 44px cancel button, synchronous textarea focus,
 *      replaces on new Reply, isolated per chat, survives reload, gone after cross or send
 *    - Sent reply shows plain-text ReplyQuote on top of bubble (no jump button yet)
 *    - Offline & reconnect: reply written offline shows in Outbox with reply line and arrives with `re`
 *      after reconnect; server refusal shows sentence and Edit restores reply line
 *    - Phone 360px & 390px (dark & light): real touch hold (~450ms), >10px move cancels, short tap /
 *      button hold ignored, picture hold works with contextmenu suppressed only on pictures,
 *      survives pointercancel & contextmenu, text stays selectable, >=48px buttons, 0 horizontal overflow,
 *      hold bar over stream (no jump), dismisses on tap elsewhere / scroll / Escape / action,
 *      archived chat offers only Copy above archived notice
 *    - Guest in isolated browser context: sees only own room, replies without @name, both Owner and Guest see ReplyQuote
 */
import { defaults as rentDefaults } from "../../src/elastic.ts"
import type { Media, Message, Project, Quest, Room, User } from "../../src/types.ts"
import { parseDraftReply } from "../../src/web/outbox.ts"
import {
  copyTextForMessage,
  copyTextForQuest,
  draftReplyForMessage,
  draftReplyForQuest,
  formatReplyRef,
} from "../../src/web/reply.tsx"
import { byKey, project as sampleProject } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type SeedDoc } from "../page.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

// --- 1. Pure unit checks ---
{
  const users: User[] = [
    { id: "owner", name: "Owner", email: "o@e.com", role: "owner", at: 1 },
    { id: "guest-1", name: "Maya", email: "m@e.com", role: "guest", at: 2 },
  ]
  const projects: Project[] = [{ ...sampleProject, id: "lantern", name: "Lantern" }]
  const room: Room = { id: "r1", name: "Hall", owner: "owner", members: ["owner", "guest-1"], gods: ["lantern"], at: 1 }
  const media: Media[] = [
    { id: "med-1", name: "banner.png", type: "image/png", size: 120, by: "owner", at: 1, project: "lantern" },
    { id: "med-2", name: "notes.txt", type: "text/plain", size: 40, by: "owner", at: 2, project: "lantern" },
  ]
  const rawMd = "  **Keep** `exact` [link](https://example.invalid)\nSecond line  "
  const mdMsg: Message = { id: "m-md", project: "lantern", from: "you", by: "owner", text: rawMd, at: 10 }
  eq(copyTextForMessage(mdMsg, media), rawMd, "copyTextForMessage keeps exact m.text")

  const fileOnly: Message = { id: "m-f", project: "lantern", from: "you", by: "owner", text: "", media: ["med-1", "med-2"], at: 11 }
  eq(copyTextForMessage(fileOnly, media), "banner.png\nnotes.txt", "file-only message copies file names")

  const drFile = draftReplyForMessage(fileOnly, { users, projects, media, meId: "owner" })
  eq(drFile.message, "m-f", "draftReplyForMessage id")
  eq(drFile.who, "You", "draftReplyForMessage who")
  eq(drFile.text, "banner.png (+1 more)", "draftReplyForMessage file preview")

  const qAsk: Quest = {
    id: "q-4", n: 4, project: "lantern", title: "Tighten mobile spacing", goal: "g",
    state: "asking", round: 1, at: 100,
    plan: { summary: "Reduce margins on narrow screens.", tests: [], risks: [], assumed: [] },
  }
  const ownerCopy = copyTextForQuest(qAsk, { tasks: [], project: projects[0] })
  need(ownerCopy.startsWith("Quest 4: Tighten mobile spacing\n"), `owner quest copy head wrong: ${ownerCopy}`)
  need(ownerCopy.includes("Reduce margins on narrow screens."), `owner quest copy missing summary: ${ownerCopy}`)

  const guestCopy = copyTextForQuest(qAsk, { tasks: [], project: projects[0], guest: true })
  need(guestCopy.startsWith("Tighten mobile spacing\n") && !guestCopy.includes("Quest 4"), `guest quest copy must omit number: ${guestCopy}`)
  need(guestCopy.includes("Reduce margins on narrow screens."), `guest quest copy missing summary: ${guestCopy}`)

  eq(draftReplyForQuest(qAsk).who, "Quest 4", "owner draft quest who")
  eq(draftReplyForQuest(qAsk, { guest: true }).who, "Quest", "guest draft quest who")

  const refRoom = formatReplyRef(
    { message: "m1", from: "you", by: "owner", text: "Hello room" },
    { users, projects, quests: [qAsk], meId: "guest-1", room, guest: true },
  )
  eq(refRoom.who, "Owner", "guest sees owner's name in ReplyRef")
  const refSelf = formatReplyRef(
    { message: "m1", from: "you", by: "owner", text: "Hello room" },
    { users, projects, quests: [qAsk], meId: "owner", room },
  )
  eq(refSelf.who, "You", "owner sees You in ReplyRef")

  need(parseDraftReply({ message: "m1", who: "God", text: "Hi" })?.message === "m1", "parseDraftReply message")
  need(parseDraftReply({ quest: "q1", who: "Quest 1", text: "Title" })?.quest === "q1", "parseDraftReply quest")
  need(parseDraftReply({ message: "m1", quest: "q1", who: "x", text: "y" }) === undefined, "parseDraftReply rejects both")
  need(parseDraftReply({ who: "x", text: "y" }) === undefined, "parseDraftReply rejects neither")
}

// --- 2. Live headless Chromium checks ---

const chromeBin = findChromium()
if (!chromeBin) {
  console.log("Chromium not installed; skipping browser checks in reply-page.ts.")
  process.exit(0)
}

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a8XQAAAAASUVORK5CYII=",
  "base64",
)
const now = Date.now()
const ago = (min: number) => now - min * 60_000
const RAW_MD = "**Check** `spacing` on [docs](https://example.invalid)\nLine two stays exact."
const GUEST_TOKEN = "guest-session-token-reply-page-check-1234567890"

const docs: SeedDoc[] = [
  { kind: "user", doc: { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: ago(1000) } },
  { kind: "user", doc: { id: "guest-1", name: "Maya", email: "maya@example.com", role: "guest", at: ago(900) } },
  { kind: "project", doc: { ...sampleProject, id: "lantern", name: "Lantern", archived: undefined } },
  { kind: "project", doc: { ...sampleProject, id: "cinder", name: "Cinder Notes", url: "https://example.invalid/cinder.git", archived: undefined } },
  { kind: "project", doc: { ...sampleProject, id: "vault", name: "Old Vault", url: "https://example.invalid/vault.git", archived: ago(200) } },
  { kind: "room", doc: { id: "room-hall", name: "Design Hall", owner: "owner", members: ["owner", "guest-1"], gods: ["lantern"], at: ago(500) } },
  { kind: "media", doc: { id: "med-banner", name: "banner.png", type: "image/png", size: PNG_1X1.length, by: "owner", at: ago(20), project: "lantern" } },
  {
    kind: "quest",
    doc: {
      ...byKey.asking!,
      id: "q-ask",
      n: 4,
      project: "lantern",
      title: "Tighten mobile card spacing",
      at: ago(30),
      plan: { summary: "Reduce outer card margins for narrow screens.", tests: [], risks: [], assumed: [] },
    },
  },
  {
    kind: "quest",
    doc: {
      id: "q-room",
      n: 9,
      project: "lantern",
      room: "room-hall",
      title: "Polish shared gallery header",
      goal: "Polish header",
      state: "asking",
      round: 1,
      at: ago(22),
      plan: { summary: "Center title and tighten padding.", tests: [], risks: [], assumed: [] },
    },
  },
  { kind: "message", doc: { id: "m-owner-md", project: "lantern", from: "you", by: "owner", text: RAW_MD, at: ago(25) } },
  { kind: "message", doc: { id: "m-god-1", project: "lantern", from: "god", text: "Ready to adjust the mobile spacing whenever you say go.", at: ago(24) } },
  { kind: "message", doc: { id: "m-pic", project: "lantern", from: "you", by: "owner", text: "", media: ["med-banner"], at: ago(20) } },
  { kind: "message", doc: { id: "asking-q-ask-0-0-aaa", project: "lantern", from: "god", quest: "q-ask", text: "Plan for quest 4 is ready.", at: ago(18) } },
  {
    kind: "message",
    doc: {
      id: "m-seeded-reply",
      project: "lantern",
      from: "you",
      by: "owner",
      text: "Looks good, keep the crimson accent.",
      re: { message: "m-god-1", project: "lantern", from: "god", text: "Ready to adjust the mobile spacing whenever you say go." },
      at: ago(15),
    },
  },
  { kind: "message", doc: { id: "m-cinder-1", project: "cinder", from: "you", by: "owner", text: "Private Cinder secret note.", at: ago(10) } },
  { kind: "message", doc: { id: "m-vault-1", project: "vault", from: "god", text: "Archived workspace message stays copyable.", at: ago(210) } },
  { kind: "message", doc: { id: "m-room-owner", project: "lantern", room: "room-hall", from: "you", by: "owner", text: "Let us review the shared header today.", at: ago(12) } },
  { kind: "message", doc: { id: "m-room-god", project: "lantern", room: "room-hall", from: "god", text: "Posted the header plan in Design Hall.", at: ago(11) } },
  { kind: "server", doc: { id: "local", ssh: null, on: true, load: { at: ago(0), online: true, cores: 4, load1: 0.3, freeGb: 8, totalGb: 16, diskGb: 50 } } },
  { kind: "settings", doc: { id: "main", rent: { ...rentDefaults } } },
]

const ichor = await startIchor({
  docs,
  sessions: [{ token: GUEST_TOKEN, user: "guest-1", email: "maya@example.com" }],
  media: [{ id: "med-banner", bytes: PNG_1X1 }],
})
const browser = await startBrowser({ chromeBin })

const installClipboardSpy = async (page: Awaited<ReturnType<typeof browser.newPage>>) => {
  await page.eval(`(() => {
    window.__copied = [];
    const orig = navigator.clipboard?.writeText?.bind(navigator.clipboard);
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: async text => {
          window.__copied.push(text);
          try { if (orig) await orig(text); } catch {}
        },
      },
    });
  })()`)
}

const contrastScript = (theme: "dark" | "light", selector: string) => `(() => {
  const rootBg = ${JSON.stringify(theme)} === "light" ? [1,1,1,1] : [0,0,0,1];
  let ctx = null;
  function parse(s) {
    if (!s || s === "transparent" || s === "none") return [0,0,0,0];
    const m = s.match(/^color\\(\\s*srgb\\s+([^\\s/]+)\\s+([^\\s/]+)\\s+([^\\s/]+)(?:\\s*\\/\\s*([^\\s)]+))?\\s*\\)$/i);
    if (m) { const ch = v => v.endsWith("%") ? parseFloat(v)/100 : parseFloat(v); return [ch(m[1]), ch(m[2]), ch(m[3]), m[4] !== undefined ? ch(m[4]) : 1]; }
    if (!ctx) { const c = document.createElement("canvas"); c.width = 1; c.height = 1; ctx = c.getContext("2d", { willReadFrequently: true }); }
    ctx.clearRect(0,0,1,1); ctx.fillStyle = s; ctx.fillRect(0,0,1,1);
    const d = ctx.getImageData(0,0,1,1).data; return [d[0]/255, d[1]/255, d[2]/255, d[3]/255];
  }
  function over(fg, bg) {
    const a = Math.max(0, Math.min(1, fg[3])), o = a + bg[3]*(1-a);
    if (o <= 0) return [0,0,0,0];
    return [(fg[0]*a + bg[0]*bg[3]*(1-a))/o, (fg[1]*a + bg[1]*bg[3]*(1-a))/o, (fg[2]*a + bg[2]*bg[3]*(1-a))/o, o];
  }
  const lin = c => { const v = Math.max(0, Math.min(1, c)); return v <= 0.04045 ? v/12.92 : Math.pow((v+0.055)/1.055, 2.4); };
  const lum = rgb => 0.2126*lin(rgb[0]) + 0.7152*lin(rgb[1]) + 0.0722*lin(rgb[2]);
  const ratio = (a, b) => { const l1 = lum(a), l2 = lum(b); return (Math.max(l1,l2)+0.05)/(Math.min(l1,l2)+0.05); };
  function effBg(el) {
    const chain = []; for (let c = el; c && c.nodeType === 1; c = c.parentElement) chain.push(c);
    chain.reverse(); let bg = rootBg;
    for (const n of chain) { const c = parse(getComputedStyle(n).backgroundColor); if (c[3] > 0) bg = over(c, bg); }
    return bg;
  }
  const fails = [];
  for (const root of document.querySelectorAll(${JSON.stringify(selector)})) {
    const w = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n;
    while ((n = w.nextNode())) {
      const txt = (n.nodeValue || "").trim();
      if (!txt) continue;
      const el = n.parentElement;
      if (!el || getComputedStyle(el).display === "none") continue;
      const bg = effBg(el), fg = over(parse(getComputedStyle(el).color), bg), cr = ratio(fg, bg);
      if (cr < 4.5) fails.push({ text: txt.slice(0, 32), ratio: Number(cr.toFixed(2)) });
    }
  }
  return fails;
})()`

try {
  const ownerPage = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark" })
  await ownerPage.goto(`${ichor.url}/open/${encodeURIComponent(ichor.key)}`)
  await ownerPage.waitFor(`document.querySelector(".say textarea")`, "owner app ready")
  await ownerPage.eval(`location.hash = "#w/lantern"`)
  await ownerPage.waitFor(`document.querySelectorAll(".item[data-item]").length >= 6`, "lantern stream rendered")
  await installClipboardSpy(ownerPage)

  // --- A. Desktop 1440px: 0 buttons at rest, hover on every item kind (own, god, state line, quest card) without shift/overlap/clip ---
  {
    await ownerPage.mouseMove(10, 10)
    await Bun.sleep(40)
    const restButtons = await ownerPage.eval<number>(`document.querySelectorAll(".msg-actions").length`)
    eq(restButtons, 0, "at rest no desktop action buttons should be rendered")

    const checkHoverItem = async (selector: string, label: string) => {
      const before = await ownerPage.eval<{
        x: number; y: number
        content: { left: number; right: number; top: number; bottom: number }
      }>(`(() => {
        const item = document.querySelector(${JSON.stringify(selector)});
        item.scrollIntoView({ block: "center" });
        const content = item.querySelector(":scope > .msg, :scope > .state-line, :scope > .quest");
        const cr = content.getBoundingClientRect();
        return {
          x: Math.round(cr.left + Math.min(40, cr.width / 2)),
          y: Math.round(cr.top + Math.min(20, cr.height / 2)),
          content: { left: cr.left, right: cr.right, top: cr.top, bottom: cr.bottom },
        };
      })()`)
      await ownerPage.mouseMove(before.x, before.y)
      await ownerPage.waitFor(`document.querySelector(${JSON.stringify(selector)} + " .msg-actions") || document.querySelector(${JSON.stringify(selector)})?.querySelector(".msg-actions")`, `hover toolbar on ${label}`)
      const after = await ownerPage.eval<{
        toolbars: number
        btns: { text: string; label: string }[]
        shift: number
        overlap: boolean
        clipped: boolean
      }>(`(() => {
        const item = document.querySelector(${JSON.stringify(selector)});
        const content = item.querySelector(":scope > .msg, :scope > .state-line, :scope > .quest");
        const bar = item.querySelector(".msg-actions");
        const ir = item.getBoundingClientRect();
        const cr = content.getBoundingClientRect();
        const br = bar.getBoundingClientRect();
        const prev = ${JSON.stringify(before.content)};
        const shift = Math.max(Math.abs(cr.left - prev.left), Math.abs(cr.right - prev.right), Math.abs(cr.top - prev.top), Math.abs(cr.bottom - prev.bottom));
        const overlap = !(br.right <= cr.left + 0.5 || br.left >= cr.right - 0.5 || br.bottom <= cr.top + 0.5 || br.top >= cr.bottom - 0.5);
        const clipped = br.left < ir.left - 0.5 || br.right > ir.right + 0.5 || br.top < ir.top - 0.5 || br.bottom > ir.bottom + 0.5;
        return {
          toolbars: document.querySelectorAll(".msg-actions").length,
          btns: [...bar.querySelectorAll("button")].map(b => ({ text: b.textContent.trim(), label: b.getAttribute("aria-label") || "" })),
          shift,
          overlap,
          clipped,
        };
      })()`)
      eq(after.toolbars, 1, `${label}: only 1 toolbar rendered`)
      eq(after.btns.map(b => b.text).join(","), "Reply,Copy", `${label}: toolbar has Reply,Copy`)
      need(after.btns.every(b => b.label.length > 6), `${label}: aria-labels must name author or quest: ${JSON.stringify(after.btns)}`)
      need(after.shift < 0.5, `${label}: hover moved text by ${after.shift}px`)
      need(!after.overlap, `${label}: toolbar overlapped item content`)
      need(!after.clipped, `${label}: toolbar extended outside .item box`)
    }

    await checkHoverItem(`.item[data-msg="m-owner-md"]`, "own message")
    await checkHoverItem(`.item[data-msg="m-god-1"]`, "god message")
    await checkHoverItem(`.item[data-msg="asking-q-ask-0-0-aaa"]`, "state line")
    await checkHoverItem(`.item-quest[data-item="quest-q-ask"]`, "quest card")

    // Narrow desktop pane (780px) on quest card filling full width
    await ownerPage.setViewport({ width: 780, height: 800, mobile: false, theme: "dark" })
    await Bun.sleep(60)
    await checkHoverItem(`.item-quest[data-item="quest-q-ask"]`, "narrow desktop quest card")
    await ownerPage.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
    await ownerPage.mouseMove(10, 10)
    await Bun.sleep(40)
  }

  // --- B. Copy by mouse: exact m.text, file-only message, quest card ---
  {
    // Copy own markdown message
    const pos = await ownerPage.eval<{ x: number; y: number }>(`(() => {
      const item = document.querySelector('.item[data-msg="m-owner-md"]');
      item.scrollIntoView({ block: "center" });
      const r = item.querySelector(".msg").getBoundingClientRect();
      return { x: r.left + 20, y: r.top + 15 };
    })()`)
    await ownerPage.mouseMove(pos.x, pos.y)
    await ownerPage.waitFor(`document.querySelector('.item[data-msg="m-owner-md"] .msg-actions')`, "md hover actions")
    await ownerPage.eval(`document.querySelector('.item[data-msg="m-owner-md"] .msg-actions button:last-child').click()`)
    await ownerPage.waitFor(`window.__copied.length === 1 && document.querySelector(".copy-toast")?.textContent === "Copied"`, "copied toast")
    const copiedMd = await ownerPage.eval<string>(`window.__copied[0]`)
    eq(copiedMd, RAW_MD, "copied text must equal m.text verbatim")
    const srCopy = await ownerPage.eval<string>(`document.querySelector('.copy-live [role="status"]').textContent`)
    eq(srCopy, "Copied", "screen reader status announces Copied")

    // Copy file-only message
    const picPos = await ownerPage.eval<{ x: number; y: number }>(`(() => {
      const item = document.querySelector('.item[data-msg="m-pic"]');
      item.scrollIntoView({ block: "center" });
      const r = item.querySelector(".msg").getBoundingClientRect();
      return { x: r.left + 20, y: r.top + 15 };
    })()`)
    await ownerPage.mouseMove(picPos.x, picPos.y)
    await ownerPage.waitFor(`document.querySelector('.item[data-msg="m-pic"] .msg-actions')`, "pic hover actions")
    await ownerPage.eval(`document.querySelector('.item[data-msg="m-pic"] .msg-actions button:last-child').click()`)
    await ownerPage.waitFor(`window.__copied.length === 2`, "pic copied")
    eq(await ownerPage.eval<string>(`window.__copied[1]`), "banner.png", "file-only copy gives file name")

    // Copy quest card
    const qPos = await ownerPage.eval<{ x: number; y: number }>(`(() => {
      const item = document.querySelector('.item-quest[data-item="quest-q-ask"]');
      item.scrollIntoView({ block: "center" });
      const r = item.querySelector(".quest").getBoundingClientRect();
      return { x: r.left + 30, y: r.top + 20 };
    })()`)
    await ownerPage.mouseMove(qPos.x, qPos.y)
    await ownerPage.waitFor(`document.querySelector('.item-quest[data-item="quest-q-ask"] .msg-actions')`, "quest hover actions")
    await ownerPage.eval(`document.querySelector('.item-quest[data-item="quest-q-ask"] .msg-actions button:last-child').click()`)
    await ownerPage.waitFor(`window.__copied.length === 3`, "quest copied")
    const copiedQ = await ownerPage.eval<string>(`window.__copied[2]`)
    need(copiedQ.startsWith("Quest 4: Tighten mobile card spacing\n") && copiedQ.includes("Reduce outer card margins for narrow screens."), `copied quest card wrong: ${copiedQ}`)
    await ownerPage.mouseMove(10, 10)
  }

  // --- C. Keyboard: one roving tab stop, arrows, Home/End, Tab to Reply/Copy, R/Enter/C, Escape, inner controls untouched ---
  {
    const tabZeroCount = await ownerPage.eval<number>(`document.querySelectorAll('.chat[tabindex="0"], .stream .item[tabindex="0"]').length`)
    eq(tabZeroCount, 1, "stream must have exactly one roving tab stop")

    await ownerPage.eval(`document.querySelector('.stream .item[tabindex="0"]').focus()`)
    const lastKey = await ownerPage.eval<string>(`document.activeElement?.getAttribute("data-item")`)
    eq(lastKey, "m-seeded-reply", "initial roving stop is last item")

    // Home -> first item (m-owner-md)
    await ownerPage.key("Home")
    await ownerPage.waitFor(`document.activeElement?.getAttribute("data-item") === "m-owner-md"`, "Home moved to first item")
    eq(await ownerPage.eval<number>(`document.querySelectorAll('.stream .item[tabindex="0"]').length`), 1, "still 1 tab stop after Home")

    // ArrowDown -> m-god-1
    await ownerPage.key("ArrowDown")
    await ownerPage.waitFor(`document.activeElement?.getAttribute("data-item") === "m-god-1"`, "ArrowDown moved to second item")

    // ArrowUp -> m-owner-md
    await ownerPage.key("ArrowUp")
    await ownerPage.waitFor(`document.activeElement?.getAttribute("data-item") === "m-owner-md"`, "ArrowUp moved back to first item")

    // C copies current item verbatim
    await ownerPage.key("c")
    await ownerPage.waitFor(`window.__copied.length === 4`, "keyboard C copied")
    eq(await ownerPage.eval<string>(`window.__copied[3]`), RAW_MD, "keyboard C copied exact m.text")

    // Tab reaches Reply, then Copy of current item
    await ownerPage.key("Tab")
    await ownerPage.waitFor(`document.activeElement?.textContent?.trim() === "Reply"`, "Tab reached Reply button")
    await ownerPage.key("Tab")
    await ownerPage.waitFor(`document.activeElement?.textContent?.trim() === "Copy"`, "second Tab reached Copy button")

    // Escape goes to the writing box
    await ownerPage.key("Escape")
    await ownerPage.waitFor(`document.activeElement === document.querySelector(".say textarea")`, "Escape focused writing box")

    // Focus a link inside QuestCard: pressing 'c' or 'r' must NOT trigger message copy/reply
    const countBefore = await ownerPage.eval<number>(`window.__copied.length`)
    await ownerPage.eval(`document.querySelector('.item-quest[data-item="quest-q-ask"] .quest-title-link').focus()`)
    await ownerPage.key("c")
    await ownerPage.key("r")
    await Bun.sleep(60)
    eq(await ownerPage.eval<number>(`window.__copied.length`), countBefore, "c inside quest link must not copy message")
    eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".composer-reply"))`), false, "r inside quest link must not start reply")

    // End -> last item, then R starts reply and focuses composer synchronously
    await ownerPage.eval(`document.querySelector('.stream .item[tabindex="0"]').focus()`)
    await ownerPage.key("End")
    await ownerPage.waitFor(`document.activeElement?.getAttribute("data-item") === "m-seeded-reply"`, "End moved to last item")
    await ownerPage.key("r")
    await ownerPage.waitFor(`document.querySelector(".composer-reply") && document.activeElement === document.querySelector(".say textarea")`, "R started reply and focused textarea")
  }

  // --- D. Reply line above composer: cancel size >=44px, replace, per-chat isolation, reload survival, sending, sent ReplyQuote ---
  {
    const cancelRect = await ownerPage.eval<{ w: number; h: number; label: string }>(`(() => {
      const b = document.querySelector(".reply-cancel");
      const r = b.getBoundingClientRect();
      return { w: Math.round(r.width), h: Math.round(r.height), label: b.getAttribute("aria-label") || "" };
    })()`)
    need(cancelRect.w >= 44 && cancelRect.h >= 44 && cancelRect.label.length > 0, `reply cancel button must be >=44px with label: ${JSON.stringify(cancelRect)}`)

    // Replace reply by replying to God's message via Enter
    await ownerPage.eval(`document.querySelector('.item[data-msg="m-god-1"]').focus()`)
    await ownerPage.key("Enter")
    await ownerPage.waitFor(`document.querySelector(".composer-reply-who")?.textContent === "God" && document.activeElement === document.querySelector(".say textarea")`, "Enter replaced reply with God")

    // Reply never leaks to another chat
    await ownerPage.eval(`location.hash = "#w/cinder"`)
    await ownerPage.waitFor(`document.querySelector(".who h1")?.textContent === "Cinder Notes"`, "switched to Cinder")
    eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".composer-reply"))`), false, "reply must not move to another chat")

    // Back to Lantern -> still there, and survives full reload!
    await ownerPage.eval(`location.hash = "#w/lantern"`)
    await ownerPage.waitFor(`document.querySelector(".composer-reply-who")?.textContent === "God"`, "reply still present on Lantern")
    await ownerPage.reload()
    await ownerPage.waitFor(`document.querySelector(".composer-reply-who")?.textContent === "God"`, "reply survived reload")
    await installClipboardSpy(ownerPage)

    // Cross removes it
    await ownerPage.eval(`document.querySelector(".reply-cancel").click()`)
    await ownerPage.waitFor(`!document.querySelector(".composer-reply")`, "cancel cross removed reply bar")

    // Reply to Quest card and send -> reply bar gone, sent message shows ReplyQuote (plain div, not button)
    await ownerPage.eval(`document.querySelector('.item-quest[data-item="quest-q-ask"]').focus()`)
    await ownerPage.key("r")
    await ownerPage.waitFor(`document.querySelector(".composer-reply-who")?.textContent?.startsWith("Quest 4")`, "replying to Quest 4")
    await ownerPage.type("Keep the top margin compact too.")
    await ownerPage.key("Enter")
    await ownerPage.waitFor(`!document.querySelector(".composer-reply") && [...document.querySelectorAll(".msg")].some(m => m.textContent.includes("Keep the top margin compact too."))`, "quest reply sent")
    const sentQuote = await ownerPage.eval<{ tag: string; text: string }>(`(() => {
      const msg = [...document.querySelectorAll(".msg")].find(m => m.textContent.includes("Keep the top margin compact too."));
      const q = msg?.querySelector(".reply-quote");
      return { tag: q?.tagName || "", text: q?.textContent?.trim() || "" };
    })()`)
    eq(sentQuote.tag, "DIV", "sent ReplyQuote without onOpen must be plain text (DIV, not BUTTON)")
    need(sentQuote.text.includes("Quest 4") && sentQuote.text.includes("Tighten mobile card spacing"), `sent quest quote wrong: ${sentQuote.text}`)
  }

  // --- E. Offline reply & reconnect + Refusal edit restores reply line ---
  {
    await ownerPage.eval(`document.querySelector('.item[data-msg="m-owner-md"]').focus()`)
    await ownerPage.key("r")
    await ownerPage.waitFor(`document.querySelector(".composer-reply-who")?.textContent === "You"`, "reply set before offline")

    // Stop Ichor so socket closes cleanly
    await ichor.stop()
    await ownerPage.waitFor(`document.querySelector(".say .note")?.textContent?.includes("No connection")`, "composer offline notice")
    await ownerPage.type("Written offline as a reply.")
    await ownerPage.key("Enter")
    await ownerPage.waitFor(`document.querySelector(".outbox .outbox-reply") && document.querySelector(".outbox-text")?.textContent?.includes("Written offline as a reply.")`, "outbox shows reply line offline")
    eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".composer-reply"))`), false, "composer reply cleared after queuing")

    // Restart Ichor -> outbox drains and message arrives WITH re!
    await ichor.restart()
    await ownerPage.waitFor(`!document.querySelector(".outbox") && [...document.querySelectorAll(".msg")].some(m => m.textContent.includes("Written offline as a reply."))`, "offline reply delivered after reconnect")
    const offlineQuote = await ownerPage.eval<string>(`(() => {
      const msg = [...document.querySelectorAll(".msg")].find(m => m.textContent.includes("Written offline as a reply."));
      return msg?.querySelector(".reply-quote")?.textContent?.trim() || "";
    })()`)
    need(offlineQuote.includes("You") && offlineQuote.includes("Check"), `offline reply arrived without re snapshot: ${offlineQuote}`)

    // Refused reply: queue a reply pointing to a missing message id while offline, reconnect -> refusal shows, Edit brings reply line back!
    await ichor.stop()
    await ownerPage.waitFor(`document.querySelector(".say .note")?.textContent?.includes("No connection")`, "offline for refusal test")
    await ownerPage.eval(`(() => {
      localStorage.setItem("ichor.outbox", JSON.stringify([{
        id: "999999999999999999999991",
        person: "owner",
        chat: "lantern",
        target: { project: "lantern" },
        text: "Reply to vanished message",
        re: { message: "does-not-exist-999", who: "God", text: "Vanished note" },
        at: Date.now(),
      }]));
      window.dispatchEvent(new StorageEvent("storage", { key: "ichor.outbox" }));
    })()`)
    await ownerPage.waitFor(`document.querySelector(".outbox .outbox-reply")`, "seeded offline reply visible in outbox")
    await ichor.restart()
    await ownerPage.waitFor(`document.querySelector(".outbox li[data-wrong] .outbox-state")?.textContent?.includes("not here")`, "server refusal sentence shown")
    await ownerPage.eval(`document.querySelector(".outbox li[data-wrong] .outbox-actions button").click()`)
    await ownerPage.waitFor(`document.querySelector(".composer-reply-text")?.textContent === "Vanished note" && document.querySelector(".say textarea").value === "Reply to vanished message"`, "Edit restored reply line and text")
    await ownerPage.eval(`document.querySelector(".reply-cancel").click()`)
    await ownerPage.eval(`(() => {
      const ta = document.querySelector(".say textarea");
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(ta, "");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)
  }

  // --- F. Dark & Light WCAG AA contrast on reply bar, reply quote, desktop toolbar ---
  {
    await ownerPage.eval(`document.querySelector('.item[data-msg="m-god-1"]').focus()`)
    await ownerPage.key("r")
    await ownerPage.waitFor(`document.querySelector(".composer-reply")`, "composer reply open for contrast")
    const pos = await ownerPage.eval<{ x: number; y: number }>(`(() => {
      const r = document.querySelector('.item[data-msg="m-god-1"] .msg').getBoundingClientRect();
      return { x: r.left + 20, y: r.top + 15 };
    })()`)
    await ownerPage.mouseMove(pos.x, pos.y)
    await ownerPage.waitFor(`document.querySelector('.item[data-msg="m-god-1"] .msg-actions')`, "actions visible for contrast")
    for (const theme of ["dark", "light"] as const) {
      await ownerPage.setViewport({ width: 1440, height: 900, mobile: false, theme })
      await Bun.sleep(60)
      const fails = await ownerPage.eval<{ text: string; ratio: number }[]>(contrastScript(theme, ".composer-reply, .reply-quote, .msg-actions"))
      need(fails.length === 0, `desktop reply contrast < 4.5:1 (${theme}): ${JSON.stringify(fails)}`)
    }
    await ownerPage.eval(`document.querySelector(".reply-cancel").click()`)
    await ownerPage.mouseMove(10, 10)
  }

  // --- G. Archived chat: desktop has only Copy ---
  {
    await ownerPage.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
    await ownerPage.eval(`location.hash = "#w/vault"`)
    await ownerPage.waitFor(`document.querySelector('.item[data-msg="m-vault-1"]') && document.querySelector(".archived-bar")`, "archived workspace loaded")
    const pos = await ownerPage.eval<{ x: number; y: number }>(`(() => {
      const r = document.querySelector('.item[data-msg="m-vault-1"] .msg').getBoundingClientRect();
      return { x: r.left + 20, y: r.top + 15 };
    })()`)
    await ownerPage.mouseMove(pos.x, pos.y)
    await ownerPage.waitFor(`document.querySelector('.item[data-msg="m-vault-1"] .msg-actions')`, "archived hover actions")
    const archBtns = await ownerPage.eval<string[]>(`[...document.querySelectorAll('.item[data-msg="m-vault-1"] .msg-actions button')].map(b => b.textContent.trim())`)
    eq(archBtns.join(","), "Copy", "archived chat must only show Copy")
  }

  // --- H. Phone 360px & 390px: real touch hold, >10px move cancels, pointercancel/contextmenu survive, text selectable, >=48px buttons, 0 overflow, picture hold, archived hold ---
  {
    for (const [width, theme] of [[360, "dark"], [390, "light"]] as const) {
      await ownerPage.setViewport({ width, height: 800, mobile: true, theme })
      await ownerPage.eval(`location.hash = "#w/lantern"`)
      await ownerPage.waitFor(`document.querySelector('.item[data-msg="m-god-1"]')`, `lantern phone ${width}px`)
      await Bun.sleep(80)

      // No sideways scrolling
      const overflow = await ownerPage.eval<number>(`Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.querySelector(".chat").scrollWidth - document.querySelector(".chat").clientWidth)`)
      need(overflow <= 0, `horizontal overflow at ${width}px (${theme}): ${overflow}`)

      const target = await ownerPage.eval<{ x: number; y: number; scrollTop: number; userSelect: string }>(`(() => {
        const item = document.querySelector('.item[data-msg="m-god-1"]');
        item.scrollIntoView({ block: "center" });
        const p = item.querySelector(".md p");
        const r = p.getBoundingClientRect();
        return {
          x: Math.round(r.left + 24),
          y: Math.round(r.top + 10),
          scrollTop: document.querySelector(".chat").scrollTop,
          userSelect: getComputedStyle(p).userSelect,
        };
      })()`)
      need(target.userSelect !== "none", `message text must stay selectable (got user-select: ${target.userSelect})`)

      // 1. Short tap does not open hold bar
      await ownerPage.touchTap(target.x, target.y)
      await Bun.sleep(100)
      eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".hold-bar"))`), false, "short tap must not open hold bar")

      // 2. Moving >10px cancels hold
      await ownerPage.touchHold(target.x, target.y, { ms: 520, move: { dx: 0, dy: 24, atMs: 120 } })
      await Bun.sleep(60)
      eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".hold-bar"))`), false, "moving >10px must cancel hold")

      // 3. Real touch hold (~500ms) survives pointercancel + contextmenu, opens hold bar with >=48px buttons, doesn't jump, doesn't steal focus/selection!
      await ownerPage.touchStart(target.x, target.y)
      await Bun.sleep(180)
      await ownerPage.eval(`(() => {
        const p = document.querySelector('.item[data-msg="m-god-1"] .md p');
        p.dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerType: "touch" }));
        const cm = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
        p.dispatchEvent(cm);
        window.__textContextPrevented = cm.defaultPrevented;
      })()`)
      await ownerPage.waitFor(`document.querySelector(".hold-bar")`, `hold bar appeared at ${width}px`)
      await ownerPage.touchEnd()
      eq(await ownerPage.eval<boolean>(`window.__textContextPrevented`), false, "contextmenu must NOT be prevented on selectable text")

      const barCheck = await ownerPage.eval<{
        btns: { text: string; h: number }[]
        held: boolean
        jumped: boolean
        focusedInBar: boolean
        overflow: number
        selectedText: string
      }>(`(() => {
        const bar = document.querySelector(".hold-bar");
        const btns = [...bar.querySelectorAll("button")].map(b => ({ text: b.textContent.trim(), h: Math.round(b.getBoundingClientRect().height) }));
        const p = document.querySelector('.item[data-msg="m-god-1"] .md p');
        const range = document.createRange();
        range.selectNodeContents(p);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return {
          btns,
          held: document.querySelector('.item[data-msg="m-god-1"]').hasAttribute("data-held"),
          jumped: Math.abs(document.querySelector(".chat").scrollTop - ${target.scrollTop}) > 2,
          focusedInBar: bar.contains(document.activeElement),
          overflow: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.querySelector(".chat").scrollWidth - document.querySelector(".chat").clientWidth),
          selectedText: sel.toString().trim(),
        };
      })()`)
      eq(barCheck.btns.map(b => b.text).join(","), "Reply,Copy", `phone hold bar buttons at ${width}px`)
      need(barCheck.btns.every(b => b.h >= 48), `phone hold bar buttons must be >=48px at ${width}px: ${JSON.stringify(barCheck.btns)}`)
      need(barCheck.held, "held item must be highlighted with data-held")
      need(!barCheck.jumped, "opening hold bar must not jump the stream")
      need(!barCheck.focusedInBar, "hold bar must not steal focus")
      need(barCheck.overflow <= 0, `overflow with hold bar at ${width}px: ${barCheck.overflow}`)
      need(barCheck.selectedText.includes("Ready to adjust"), `text selection must still work while hold bar is open: ${barCheck.selectedText}`)

      // Contrast check on hold bar in dark & light
      const barFails = await ownerPage.eval<{ text: string; ratio: number }[]>(contrastScript(theme, ".hold-bar"))
      need(barFails.length === 0, `phone hold-bar contrast < 4.5:1 (${theme}): ${JSON.stringify(barFails)}`)

      // Tap elsewhere (header title, not the Back button) dismisses hold bar
      await ownerPage.touchTap(180, 28)
      await ownerPage.waitFor(`!document.querySelector(".hold-bar")`, "tap elsewhere dismissed hold bar")

      // Hold again and tap Reply -> opens composer reply bar & synchronously focuses textarea
      await ownerPage.touchHold(target.x, target.y, { ms: 500 })
      await ownerPage.waitFor(`document.querySelector(".hold-bar")`, "second hold bar")
      const replyBtn = await ownerPage.eval<{ x: number; y: number }>(`(() => {
        const r = document.querySelector(".hold-btn-reply").getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`)
      await ownerPage.touchTap(replyBtn.x, replyBtn.y)
      await ownerPage.waitFor(`!document.querySelector(".hold-bar") && document.querySelector(".composer-reply") && document.activeElement === document.querySelector(".say textarea")`, "phone Reply opened bar and focused textarea")
      const overflowWithReply = await ownerPage.eval<number>(`document.documentElement.scrollWidth - document.documentElement.clientWidth`)
      need(overflowWithReply <= 0, `horizontal overflow with composer reply bar at ${width}px: ${overflowWithReply}`)
      await ownerPage.eval(`document.querySelector(".reply-cancel").click()`)
    }

    // Hold on picture works and suppresses browser contextmenu ONLY there; hold on button does nothing
    await ownerPage.setViewport({ width: 390, height: 800, mobile: true, theme: "dark" })
    const picTarget = await ownerPage.eval<{ x: number; y: number; prevented: boolean }>(`(() => {
      const img = document.querySelector('.item[data-msg="m-pic"] .shot img');
      img.scrollIntoView({ block: "center" });
      const r = img.getBoundingClientRect();
      const cm = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      img.dispatchEvent(cm);
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2), prevented: cm.defaultPrevented };
    })()`)
    need(picTarget.prevented, "contextmenu must be suppressed on pictures")
    await ownerPage.touchHold(picTarget.x, picTarget.y, { ms: 500 })
    await ownerPage.waitFor(`document.querySelector(".hold-bar")`, "picture hold opened hold bar")
    await ownerPage.key("Escape")
    await ownerPage.waitFor(`!document.querySelector(".hold-bar")`, "Escape dismissed hold bar")

    const btnTarget = await ownerPage.eval<{ x: number; y: number }>(`(() => {
      const btn = document.querySelector(".item-quest button");
      btn.scrollIntoView({ block: "center" });
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`)
    await ownerPage.touchHold(btnTarget.x, btnTarget.y, { ms: 500 })
    await Bun.sleep(60)
    eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".hold-bar"))`), false, "hold on button must do nothing")

    // Archived chat on phone: hold bar sits above .archived-bar and has only Copy
    await ownerPage.eval(`location.hash = "#w/vault"`)
    await ownerPage.waitFor(`document.querySelector('.item[data-msg="m-vault-1"]') && document.querySelector(".archived-bar")`, "archived chat on phone")
    const archTarget = await ownerPage.eval<{ x: number; y: number }>(`(() => {
      const r = document.querySelector('.item[data-msg="m-vault-1"] .msg').getBoundingClientRect();
      return { x: Math.round(r.left + 20), y: Math.round(r.top + 15) };
    })()`)
    await ownerPage.touchHold(archTarget.x, archTarget.y, { ms: 500 })
    await ownerPage.waitFor(`document.querySelector(".hold-bar")`, "archived hold bar")
    const archPhone = await ownerPage.eval<{ btns: string[]; aboveNotice: boolean }>(`(() => {
      const bar = document.querySelector(".hold-bar");
      const notice = document.querySelector(".archived-bar");
      return {
        btns: [...bar.querySelectorAll("button")].map(b => b.textContent.trim()),
        aboveNotice: bar.getBoundingClientRect().bottom <= notice.getBoundingClientRect().top + 1,
      };
    })()`)
    eq(archPhone.btns.join(","), "Copy", "archived phone hold bar has only Copy")
    need(archPhone.aboveNotice, "archived hold bar must sit above the archived notice")
  }

  // --- I. Guest in isolated browser context: sees only room, replies without @name, both Owner and Guest see ReplyQuote ---
  {
    // Put Owner in Design Hall first so we verify live broadcast to everyone in the room
    await ownerPage.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
    await ownerPage.eval(`location.hash = "#r/room-hall"`)
    await ownerPage.waitFor(`document.querySelector(".who h1")?.textContent === "Design Hall"`, "owner in Design Hall")

    const guestPage = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true })
    await guestPage.setCookie({ name: "ichor", value: GUEST_TOKEN, url: ichor.url })
    await guestPage.goto(ichor.url)
    await guestPage.waitFor(`document.querySelector(".who h1")?.textContent === "Design Hall"`, "guest landed in Design Hall")
    await installClipboardSpy(guestPage)

    const guestSeesPrivate = await guestPage.eval<boolean>(`document.body.innerText.includes("Cinder Notes") || document.body.innerText.includes("Private Cinder secret")`)
    need(!guestSeesPrivate, "guest must never see owner workspaces or private messages")

    // Guest copies room quest card -> omits Quest 9 number
    await guestPage.eval(`document.querySelector(".item-quest").focus()`)
    await guestPage.key("c")
    await guestPage.waitFor(`window.__copied.length === 1`, "guest copied room quest")
    const gq = await guestPage.eval<string>(`window.__copied[0]`)
    need(gq.startsWith("Polish shared gallery header\n") && !gq.includes("Quest 9"), `guest quest copy must omit quest number: ${gq}`)

    // Guest replies to Owner's room message (no @name added)
    await guestPage.eval(`document.querySelector('.item[data-msg="m-room-owner"]').focus()`)
    await guestPage.key("r")
    await guestPage.waitFor(`document.querySelector(".composer-reply-who")?.textContent === "Owner"`, "guest composer shows Owner")
    eq(await guestPage.eval<string>(`document.querySelector(".say textarea").value`), "", "reply in room must not insert @name")
    await guestPage.type("I checked the spacing and it looks clean.")
    await guestPage.key("Enter")

    // Both Guest and Owner see the sent reply with its ReplyQuote!
    await guestPage.waitFor(`[...document.querySelectorAll(".msg")].some(m => m.textContent.includes("I checked the spacing and it looks clean.") && m.querySelector(".reply-quote"))`, "guest sees own reply with quote")
    await ownerPage.waitFor(`[...document.querySelectorAll(".msg")].some(m => m.textContent.includes("I checked the spacing and it looks clean.") && m.querySelector(".reply-quote"))`, "owner sees guest reply with quote")
    const ownerSawQuote = await ownerPage.eval<string>(`(() => {
      const m = [...document.querySelectorAll(".msg")].find(x => x.textContent.includes("I checked the spacing and it looks clean."));
      return m?.querySelector(".reply-quote")?.textContent?.trim() || "";
    })()`)
    need(ownerSawQuote.includes("You") && ownerSawQuote.includes("Let us review the shared header today."), `owner should see "You" in quote of own message: ${ownerSawQuote}`)

    await guestPage.close()
  }

  await ownerPage.close()
  console.log("All reply-page checks passed (desktop hover/narrow, 1 roving tab stop keyboard, verbatim Copy, persistent Reply bar, offline/reconnect + refusal Edit, 360/390px phone hold + selection + 48px targets, dark/light AA contrast, archived chat, guest room reply).")
} finally {
  await browser.close()
  await ichor.close()
}
