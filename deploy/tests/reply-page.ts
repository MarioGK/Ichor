/**
 * Browser & unit tests for Reply, Copy, and Jump-to-Original (Quest 20 Tasks 6 & 8):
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
 *    - Sent reply shows clickable ReplyQuote button on top of bubble
 *    - Offline & reconnect: reply written offline shows in message progress with reply line and arrives with `re`
 *      after reconnect; server refusal shows a safe failure message and Edit restores the reply line
 *    - Phone 360px & 390px (dark & light): real touch hold (~450ms), >10px move cancels, short tap /
 *      button hold ignored, picture hold works with contextmenu suppressed only on pictures,
 *      survives pointercancel & contextmenu, text stays selectable, >=48px buttons, 0 horizontal overflow,
 *      hold bar over stream (no jump), dismisses on tap elsewhere / scroll / Escape / action,
 *      archived chat offers only Copy above archived notice
 *    - Guest in isolated browser context: sees only own room, replies without @name, both Owner and Guest see ReplyQuote
 *    - Jump to original: tap & Enter on reply line center & flash loaded message, message >300 old,
 *      old state line (re.message) vs old quest card (re.quest only) including quest posted before first message,
 *      same line twice, original gone sentence without moving scroll, offline says no connection without waiting,
 *      stable quote on arrival and live following after manual return, touch tap vs hold on 44px reply line at 390px,
 *      guest in a >300-message room, search jump by address still works, Back still works
 */
import { homedir } from "node:os"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import type { Media, Message, Project, Quest, User } from "../../src/types.ts"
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

  const refOther = formatReplyRef(
    { message: "m1", from: "you", by: "owner", text: "Hello there" },
    { users, projects, quests: [qAsk], meId: "guest-1", guest: true },
  )
  eq(refOther.who, "Owner", "guest sees owner's name in ReplyRef")
  const refSelf = formatReplyRef(
    { message: "m1", from: "you", by: "owner", text: "Hello there" },
    { users, projects, quests: [qAsk], meId: "owner" },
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
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR4nGP8/x8AAwMCAHwG0LwAAAAASUVORK5CYII=",
  "base64",
)
const now = Date.now()
const ago = (min: number) => now - min * 60_000
const RAW_MD = "**Check** `spacing` on [docs](https://example.invalid)\nLine two stays exact."
const GUEST_TOKEN = "guest-session-token-reply-page-check-1234567890"

const DEEP_COUNT = 320
const WEST_COUNT = 310

const deepDocs: SeedDoc[] = [
  { kind: "project", doc: { ...sampleProject, id: "deep", name: "Deep Archive", url: "https://example.invalid/deep.git", archived: undefined } },
  { kind: "project", doc: { ...sampleProject, id: "west", name: "West Hall", url: "https://example.invalid/west.git", archived: undefined, members: ["guest-1"] } },
  // Quest posted BEFORE the very first message of `deep` (tests the `since` trap).
  {
    kind: "quest",
    doc: {
      id: "q-deep-before",
      n: 1,
      project: "deep",
      title: "Founding quest posted before first message",
      goal: "Founding goal",
      state: "delivered",
      round: 1,
      at: ago(2600),
      ended: ago(2580),
      built: "Built before any chat message.",
    },
  },
  // Old quest with an old state line (older than newest 300).
  {
    kind: "quest",
    doc: {
      id: "q-deep-old-state",
      n: 2,
      project: "deep",
      title: "Old quest with state line",
      goal: "Old state line goal",
      state: "asking",
      round: 1,
      at: ago(2480),
      plan: { summary: "Plan for old quest.", tests: [], risks: [], assumed: [] },
    },
  },
  // Old quest posted BEFORE the very first message of `west` (guest trap check).
  {
    kind: "quest",
    doc: {
      id: "q-rdeep-before",
      n: 3,
      project: "west",
      title: "Quest posted before the first shared note",
      goal: "Founding goal",
      state: "asking",
      round: 1,
      at: ago(2700),
      plan: { summary: "A plan.", tests: [], risks: [], assumed: [] },
    },
  },
  // 320 workspace messages in `deep` (newest 300 loaded initially; 1..20 are older than newest 300).
  ...Array.from({ length: DEEP_COUNT }, (_, idx): SeedDoc => {
    const n = idx + 1
    const id = `m-deep-${String(n).padStart(3, "0")}`
    const at = ago(2500 - n * 5)
    if (n === 5) {
      return { kind: "message", doc: { id, project: "deep", from: "god", text: "Ancient beacon phrase zephyr-9174 for jump and search.", at } }
    }
    if (n === 8) {
      return { kind: "message", doc: { id: "asking-q-deep-old-state-0-0-aaa", project: "deep", from: "god", quest: "q-deep-old-state", text: "Plan for quest 2 is ready.", at } }
    }
    if (n === 260) {
      return { kind: "message", doc: { id: "m-deep-loaded", project: "deep", from: "god", text: "Loaded target message well above the bottom.", at } }
    }
    if (n === 314) {
      return {
        kind: "message",
        doc: {
          id: "m-deep-reply-loaded",
          project: "deep",
          from: "you",
          by: "owner",
          text: "Jumping to a loaded message.",
          re: { message: "m-deep-loaded", project: "deep", from: "god", text: "Loaded target message well above the bottom." },
          at,
        },
      }
    }
    if (n === 315) {
      return {
        kind: "message",
        doc: {
          id: "m-deep-reply-old-msg",
          project: "deep",
          from: "you",
          by: "owner",
          text: "Jumping to message older than 300.",
          re: { message: "m-deep-005", project: "deep", from: "god", text: "Ancient beacon phrase zephyr-9174 for jump and search." },
          at,
        },
      }
    }
    if (n === 316) {
      return {
        kind: "message",
        doc: {
          id: "m-deep-reply-old-line",
          project: "deep",
          from: "you",
          by: "owner",
          text: "Reply to old state line (has message + quest).",
          re: { message: "asking-q-deep-old-state-0-0-aaa", quest: "q-deep-old-state", project: "deep", from: "god", text: "Plan for quest 2 is ready." },
          at,
        },
      }
    }
    if (n === 317) {
      return {
        kind: "message",
        doc: {
          id: "m-deep-reply-old-quest",
          project: "deep",
          from: "you",
          by: "owner",
          text: "Reply to old quest card attached to state line.",
          re: { quest: "q-deep-old-state", project: "deep", from: "quest", text: "Old quest with state line" },
          at,
        },
      }
    }
    if (n === 318) {
      return {
        kind: "message",
        doc: {
          id: "m-deep-reply-before-first",
          project: "deep",
          from: "you",
          by: "owner",
          text: "Reply to quest posted before the first message.",
          re: { quest: "q-deep-before", project: "deep", from: "quest", text: "Founding quest posted before first message" },
          at,
        },
      }
    }
    if (n === 319) {
      return {
        kind: "message",
        doc: {
          id: "m-deep-reply-gone-msg",
          project: "deep",
          from: "you",
          by: "owner",
          text: "Reply to a vanished message.",
          re: { message: "m-deep-vanished-999", project: "deep", from: "god", text: "This message was deleted." },
          at,
        },
      }
    }
    if (n === 320) {
      return {
        kind: "message",
        doc: {
          id: "m-deep-reply-gone-quest",
          project: "deep",
          from: "you",
          by: "owner",
          text: "Reply to a vanished quest.",
          re: { quest: "q-deep-vanished-999", project: "deep", from: "quest", text: "Deleted quest" },
          at,
        },
      }
    }
    return { kind: "message", doc: { id, project: "deep", from: n % 2 ? "you" : "god", ...(n % 2 ? { by: "owner" } : {}), text: `Deep log entry #${n}`, at } }
  }),
  // 310 messages in `west` (guest loads newest 300; 1..10 are older than newest 300).
  ...Array.from({ length: WEST_COUNT }, (_, idx): SeedDoc => {
    const n = idx + 1
    const id = `m-rdeep-${String(n).padStart(3, "0")}`
    const at = ago(2400 - n * 5)
    if (n === 4) {
      return { kind: "message", doc: { id, project: "west", from: "you", by: "owner", text: "Early Deep Hall anchor note.", at } }
    }
    if (n === 308) {
      return {
        kind: "message",
        doc: {
          id: "m-rdeep-reply-quest",
          project: "west",
          from: "you",
          by: "guest-1",
          text: "Checking the founding quest.",
          re: { quest: "q-rdeep-before", project: "west", from: "quest", text: "Quest posted before the first shared note" },
          at,
        },
      }
    }
    if (n === 309) {
      return {
        kind: "message",
        doc: {
          id: "m-rdeep-reply-old",
          project: "west",
          from: "you",
          by: "guest-1",
          text: "Pointing back to the early note.",
          re: { message: "m-rdeep-004", project: "west", from: "you", by: "owner", text: "Early Deep Hall anchor note." },
          at,
        },
      }
    }
    if (n === 310) {
      return {
        kind: "message",
        doc: {
          id: "m-rdeep-reply-gone",
          project: "west",
          from: "you",
          by: "guest-1",
          text: "Pointing to a deleted note.",
          re: { message: "m-rdeep-vanished-999", project: "west", from: "you", by: "owner", text: "Vanished note" },
          at,
        },
      }
    }
    return { kind: "message", doc: { id, project: "west", from: "you", by: n % 2 ? "owner" : "guest-1", text: `History entry #${n}`, at } }
  }),
]

const docs: SeedDoc[] = [
  ...deepDocs,
  { kind: "user", doc: { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: ago(1000) } },
  { kind: "user", doc: { id: "guest-1", name: "Maya", email: "maya@example.com", role: "guest", at: ago(900) } },
  { kind: "project", doc: { ...sampleProject, id: "lantern", name: "Lantern", archived: undefined } },
  { kind: "project", doc: { ...sampleProject, id: "cinder", name: "Cinder Notes", url: "https://example.invalid/cinder.git", archived: undefined } },
  { kind: "project", doc: { ...sampleProject, id: "vault", name: "Old Vault", url: "https://example.invalid/vault.git", archived: ago(200) } },
  { kind: "project", doc: { ...sampleProject, id: "hall", name: "Design Hall", url: "https://example.invalid/hall.git", archived: undefined, members: ["guest-1"] } },
  { kind: "media", doc: { id: "medbanner", name: "banner.png", type: "image/png", size: PNG_1X1.length, by: "owner", at: ago(20), project: "lantern" } },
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
      id: "q-hall",
      n: 9,
      project: "hall",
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
  { kind: "quest", doc: { ...byKey.delivered!, id: "q-short", n: 165, project: "lantern", title: "Remember where I stopped reading", at: ago(23), ended: ago(22), liveProof: undefined } },
  { kind: "message", doc: { id: "done-q-short-1", project: "lantern", from: "god", quest: "q-short", text: "Quest 165 is ready.", at: ago(22) } },
  { kind: "message", doc: { id: "m-pic", project: "lantern", from: "you", by: "owner", text: "", media: ["medbanner"], at: ago(20) } },
  { kind: "message", doc: { id: "asking-q-ask-0-0-aaa", project: "lantern", from: "god", quest: "q-ask", text: "Plan for quest 4 is ready.", at: ago(18) } },
  { kind: "message", doc: { id: "done-q-orphan-0-0-aaa", project: "lantern", from: "god", quest: "q-orphan-gone", text: "Earlier quest update kept on the timeline.", at: ago(17) } },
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
  { kind: "message", doc: { id: "m-hall-owner", project: "hall", from: "you", by: "owner", text: "Let us review the shared header today.", at: ago(12) } },
  { kind: "message", doc: { id: "m-hall-god", project: "hall", from: "god", text: "Posted the header plan in Design Hall.", at: ago(11) } },
  { kind: "server", doc: { id: "local", ssh: null, on: true, load: { at: ago(0), online: true, cores: 4, load1: 0.3, freeGb: 8, totalGb: 16, diskGb: 50 } } },
  { kind: "settings", doc: { id: "main", rent: { ...rentDefaults } } },
]

const ichor = await startIchor({
  docs,
  sessions: [{ token: GUEST_TOKEN, user: "guest-1", email: "maya@example.com" }],
  media: [{ id: "medbanner", bytes: PNG_1X1 }],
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

// A composer resize or new arrival queues a scroll on the frame after ResizeObserver runs.
const chatLayout = `new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve(true))))`

try {
  const ownerPage = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark" })
  await ownerPage.goto(`${ichor.url}/open/${encodeURIComponent(ichor.key)}`)
  await ownerPage.waitFor(`document.querySelector(".mn-scroll .mn-row")`, "owner app ready")
  await ownerPage.eval(`location.hash = "#w/lantern/chat"`)
  await ownerPage.waitFor(`document.querySelectorAll(".gchat-item[data-item]").length >= 6`, "lantern stream rendered")
  await ownerPage.waitFor(`!document.querySelector(".app > main")?.getAnimations({ subtree: true }).some(a => a.id === "ichor-view-content")`, "lantern slide settled")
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
        const content = item.querySelector(":scope > .gchat-msg, :scope > .gchat-sline, :scope > .gchat-qrow, :scope > .gchat-qcard");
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
        const content = item.querySelector(":scope > .gchat-msg, :scope > .gchat-sline, :scope > .gchat-qrow, :scope > .gchat-qcard");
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
      need(!after.clipped, `${label}: toolbar extended outside .gchat-item box`)
    }

    await checkHoverItem(`.gchat-item[data-msg="m-owner-md"]`, "own message")
    await checkHoverItem(`.gchat-item[data-msg="m-god-1"]`, "god message")
    await checkHoverItem(`.gchat-item[data-msg="done-q-orphan-0-0-aaa"]`, "state line")
    await checkHoverItem(`.gchat-item-quest[data-item="quest-q-ask"]`, "quest card")

    // Narrow desktop pane (780px) on quest card filling full width
    await ownerPage.setViewport({ width: 780, height: 800, mobile: false, theme: "dark" })
    await Bun.sleep(60)
    await checkHoverItem(`.gchat-item-quest[data-item="quest-q-ask"]`, "narrow desktop quest card")
    await ownerPage.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
    await ownerPage.mouseMove(10, 10)
    await Bun.sleep(40)
  }

  // --- B. Copy by mouse: exact m.text, file-only message, quest card ---
  {
    // Copy own markdown message
    const pos = await ownerPage.eval<{ x: number; y: number }>(`(() => {
      const item = document.querySelector('.gchat-item[data-msg="m-owner-md"]');
      item.scrollIntoView({ block: "center" });
      const r = item.querySelector(".gchat-msg").getBoundingClientRect();
      return { x: r.left + 20, y: r.top + 15 };
    })()`)
    await ownerPage.mouseMove(pos.x, pos.y)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-owner-md"] .msg-actions')`, "md hover actions")
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-owner-md"] .msg-actions button:last-child').click()`)
    await ownerPage.waitFor(`window.__copied.length === 1 && document.querySelector(".copy-toast")?.textContent === "Copied"`, "copied toast")
    const copiedMd = await ownerPage.eval<string>(`window.__copied[0]`)
    eq(copiedMd, RAW_MD, "copied text must equal m.text verbatim")
    const srCopy = await ownerPage.eval<string>(`document.querySelector('.copy-live [role="status"]').textContent`)
    eq(srCopy, "Copied", "screen reader status announces Copied")

    // Copy file-only message
    const picPos = await ownerPage.eval<{ x: number; y: number }>(`(() => {
      const item = document.querySelector('.gchat-item[data-msg="m-pic"]');
      item.scrollIntoView({ block: "center" });
      const r = item.querySelector(".gchat-msg").getBoundingClientRect();
      return { x: r.left + 20, y: r.top + 15 };
    })()`)
    await ownerPage.mouseMove(picPos.x, picPos.y)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-pic"] .msg-actions')`, "pic hover actions")
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-pic"] .msg-actions button:last-child').click()`)
    await ownerPage.waitFor(`window.__copied.length === 2`, "pic copied")
    eq(await ownerPage.eval<string>(`window.__copied[1]`), "banner.png", "file-only copy gives file name")

    // Copy quest card
    const qPos = await ownerPage.eval<{ x: number; y: number }>(`(() => {
      const item = document.querySelector('.gchat-item-quest[data-item="quest-q-ask"]');
      item.scrollIntoView({ block: "center" });
      const r = item.querySelector(".gchat-qcard, .gchat-qrow").getBoundingClientRect();
      return { x: r.left + 30, y: r.top + 20 };
    })()`)
    await ownerPage.mouseMove(qPos.x, qPos.y)
    await ownerPage.waitFor(`document.querySelector('.gchat-item-quest[data-item="quest-q-ask"] .msg-actions')`, "quest hover actions")
    await ownerPage.eval(`document.querySelector('.gchat-item-quest[data-item="quest-q-ask"] .msg-actions button:last-child').click()`)
    await ownerPage.waitFor(`window.__copied.length === 3`, "quest copied")
    const copiedQ = await ownerPage.eval<string>(`window.__copied[2]`)
    need(copiedQ.startsWith("Quest 4: Tighten mobile card spacing\n") && copiedQ.includes("Reduce outer card margins for narrow screens."), `copied quest card wrong: ${copiedQ}`)
    await ownerPage.mouseMove(10, 10)
  }

  // --- C. Keyboard: one roving tab stop, arrows, Home/End, Tab to Reply/Copy, R/Enter/C, Escape, inner controls untouched ---
  {
    const tabZeroCount = await ownerPage.eval<number>(`document.querySelectorAll('.chat[tabindex="0"], .gchat-stream .gchat-item[tabindex="0"]').length`)
    eq(tabZeroCount, 1, "stream must have exactly one roving tab stop")

    await ownerPage.eval(`document.querySelector('.gchat-stream .gchat-item[tabindex="0"]').focus()`)
    const lastKey = await ownerPage.eval<string>(`document.activeElement?.getAttribute("data-item")`)
    eq(lastKey, "m-seeded-reply", "initial roving stop is last item")

    // Home -> first item (m-owner-md)
    await ownerPage.key("Home")
    await ownerPage.waitFor(`document.activeElement?.getAttribute("data-item") === "m-owner-md"`, "Home moved to first item")
    eq(await ownerPage.eval<number>(`document.querySelectorAll('.gchat-stream .gchat-item[tabindex="0"]').length`), 1, "still 1 tab stop after Home")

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
    await ownerPage.eval(`document.querySelector('.gchat-item-quest[data-item="quest-q-ask"] .gchat-qcard-hit, .gchat-item-quest[data-item="quest-q-ask"] .gchat-qrow-hit').focus()`)
    await ownerPage.key("c")
    await ownerPage.key("r")
    await Bun.sleep(60)
    eq(await ownerPage.eval<number>(`window.__copied.length`), countBefore, "c inside quest link must not copy message")
    eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".composer-reply"))`), false, "r inside quest link must not start reply")

    // A mouse or keyboard on a narrow screen still needs both actions beside the quest.
    const selector = '.gchat-item[data-item="quest-q-short"]'
    for (const width of [360, 390, 320]) {
      await ownerPage.mouseMove(10, 10)
      await ownerPage.setViewport({ width, height: 800, mobile: false, theme: "dark" })
      await ownerPage.eval(chatLayout)
      await ownerPage.eval(`document.querySelector(${JSON.stringify(selector)}).focus({ preventScroll: true })`)
      await ownerPage.waitFor(`document.querySelector(${JSON.stringify(selector + " .msg-actions")})`, `${width}px quest actions`)
      const layout = await ownerPage.eval<{ number: string; lines: number; title: number; ageFits: boolean; actionsFit: boolean }>(`(() => {
        const item = document.querySelector(${JSON.stringify(selector)});
        const number = item.querySelector(".gchat-qrow-num");
        const range = document.createRange();
        range.selectNodeContents(number);
        const age = item.querySelector(".gchat-qrow-age");
        return {
          number: number.textContent,
          lines: new Set([...range.getClientRects()].map(r => Math.round(r.top))).size,
          title: item.querySelector(".gchat-qrow-title").clientWidth,
          ageFits: age.clientWidth + 1 >= age.scrollWidth,
          actionsFit: item.querySelectorAll(".msg-actions button").length === 2 &&
            [...item.querySelectorAll(".msg-actions button")].every(button => {
              const r = button.getBoundingClientRect();
              return button.getAttribute("aria-label") && r.width >= 44 && r.height >= 44 &&
                r.left >= item.querySelector(".gchat-qrow").getBoundingClientRect().right &&
                r.right <= item.getBoundingClientRect().right + 0.5;
            }),
        };
      })()`)
      eq(layout.number, "#165", `${width}px quest number`)
      need(layout.lines === 1 && layout.title >= 80 && layout.ageFits && layout.actionsFit,
        `${width}px quest number, title, age and actions must fit: ${JSON.stringify(layout)}`)
      await ownerPage.eval(`document.querySelector(${JSON.stringify(selector)}).blur()`)
    }
    await ownerPage.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
    await ownerPage.eval(chatLayout)

    // End -> last item, then R starts reply and focuses composer synchronously
    await ownerPage.eval(`document.querySelector('.gchat-stream .gchat-item[tabindex="0"]').focus()`)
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
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-god-1"]').focus()`)
    await ownerPage.key("Enter")
    await ownerPage.waitFor(`document.querySelector(".composer-reply-who")?.textContent === "God" && document.activeElement === document.querySelector(".say textarea")`, "Enter replaced reply with God")

    // Reply never leaks to another chat
    await ownerPage.eval(`location.hash = "#w/cinder/chat"`)
    await ownerPage.waitFor(`document.querySelector(".gchat-head-title")?.textContent === "Cinder Notes"`, "switched to Cinder")
    eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".composer-reply"))`), false, "reply must not move to another chat")

    // Back to Lantern -> still there, and survives full reload!
    await ownerPage.eval(`location.hash = "#w/lantern/chat"`)
    await ownerPage.waitFor(`document.querySelector(".composer-reply-who")?.textContent === "God"`, "reply still present on Lantern")
    await ownerPage.reload()
    await ownerPage.waitFor(`document.querySelector(".composer-reply-who")?.textContent === "God"`, "reply survived reload")
    await installClipboardSpy(ownerPage)

    // Cross removes it
    await ownerPage.eval(`document.querySelector(".reply-cancel").click()`)
    await ownerPage.waitFor(`!document.querySelector(".composer-reply")`, "cancel cross removed reply bar")

    // Reply to Quest card and send -> reply bar gone, sent message shows clickable ReplyQuote button
    await ownerPage.eval(`document.querySelector('.gchat-item-quest[data-item="quest-q-ask"]').focus()`)
    await ownerPage.key("r")
    await ownerPage.waitFor(`document.querySelector(".composer-reply-who")?.textContent?.startsWith("Quest 4")`, "replying to Quest 4")
    await ownerPage.type("Keep the top margin compact too.")
    await ownerPage.key("Enter")
    await ownerPage.waitFor(`!document.querySelector(".composer-reply") && [...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Keep the top margin compact too."))`, "quest reply sent")
    const sentQuote = await ownerPage.eval<{ tag: string; text: string }>(`(() => {
      const msg = [...document.querySelectorAll(".gchat-msg")].find(m => m.textContent.includes("Keep the top margin compact too."));
      const q = msg?.querySelector(".reply-quote");
      return { tag: q?.tagName || "", text: q?.textContent?.trim() || "" };
    })()`)
    eq(sentQuote.tag, "BUTTON", "sent ReplyQuote with onOpen must be a BUTTON")
    need(sentQuote.text.includes("Quest 4") && sentQuote.text.includes("Tighten mobile card spacing"), `sent quest quote wrong: ${sentQuote.text}`)
  }

  // --- E. Offline reply & reconnect + Refusal edit restores reply line ---
  {
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-owner-md"]').focus()`)
    await ownerPage.key("r")
    await ownerPage.waitFor(`document.querySelector(".composer-reply-who")?.textContent === "You"`, "reply set before offline")

    // Stop Ichor so socket closes cleanly
    await ichor.stop()
    await ownerPage.waitFor(`document.querySelector(".say .note")?.textContent?.includes("No connection")`, "composer offline notice")
    await ownerPage.type("Written offline as a reply.")
    await ownerPage.key("Enter")
    const offlineRow = `[...document.querySelectorAll(".gchat-mp[data-offline] [data-stage=waiting]")]
      .find(row => row.querySelector(".gchat-mp-preview")?.textContent === "Written offline as a reply.")`
    await ownerPage.waitFor(`(${offlineRow})?.querySelector(".outbox-reply")?.textContent.includes("Check")
      && (${offlineRow}).querySelector(".gchat-mp-status")?.textContent.includes("Waiting for connection")`, "progress shows reply line offline")
    const queuedId = await ownerPage.eval<string>(`(${offlineRow}).dataset.messageId`)
    const stored = `JSON.parse(localStorage.getItem("ichor.outbox") || "[]")`
    need(await ownerPage.eval<boolean>(`${stored}.some(m => m.id === "${queuedId}" && m.re?.message === "m-owner-md")`), "offline reply target saved")
    eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".composer-reply"))`), false, "composer reply cleared after queuing")

    // Restart Ichor -> outbox drains and message arrives WITH re!
    await ichor.restart()
    await ownerPage.waitFor(`!${stored}.length && document.querySelector('.gchat-item[data-msg="${queuedId}"] .gchat-msg')
      ?.textContent.includes("Written offline as a reply.")`, "offline reply delivered after reconnect")
    const offlineQuote = await ownerPage.eval<string>(`(() => {
      const msg = [...document.querySelectorAll(".gchat-msg")].find(m => m.textContent.includes("Written offline as a reply."));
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
    const seeded = '.gchat-mp-row[data-message-id="999999999999999999999991"]'
    await ownerPage.waitFor(`document.querySelector('${seeded}[data-stage=waiting] .outbox-reply')?.textContent.includes("Vanished note")`, "seeded offline reply visible in progress")
    await ichor.restart()
    // Progress shows a safe reason. Verify the original server refusal in the saved outbox.
    await ownerPage.waitFor(`document.querySelector('${seeded}[data-stage=failed] .gchat-mp-reason')?.textContent === "Could not send"
      && ${stored}.some(m => m.id === "999999999999999999999991" && m.wrong?.includes("not here"))`, "missing reply refused with safe failure message")
    await ownerPage.eval(`[...document.querySelectorAll('${seeded} .gchat-mp-actions button')].find(b => b.textContent.trim() === "Edit").click()`)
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
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-god-1"]').focus()`)
    await ownerPage.key("r")
    await ownerPage.waitFor(`document.querySelector(".composer-reply")`, "composer reply open for contrast")
    await ownerPage.eval(chatLayout)
    const pos = await ownerPage.eval<{ x: number; y: number }>(`(() => {
      const item = document.querySelector('.gchat-item[data-msg="m-god-1"]');
      item.scrollIntoView({ block: "center" });
      const r = item.querySelector(".gchat-msg").getBoundingClientRect();
      return { x: r.left + 20, y: r.top + 15 };
    })()`)
    await ownerPage.mouseMove(pos.x, pos.y)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-god-1"] .msg-actions')`, "actions visible for contrast")
    for (const theme of ["dark", "light"] as const) {
      await ownerPage.setViewport({ width: 1440, height: 900, mobile: false, theme })
      await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-god-1"] .msg-actions button')?.getBoundingClientRect().height > 0`, `visible toolbar for ${theme} contrast`)
      const fails = await ownerPage.eval<{ text: string; ratio: number }[]>(contrastScript(theme, ".composer-reply, .reply-quote, .msg-actions"))
      need(fails.length === 0, `desktop reply contrast < 4.5:1 (${theme}): ${JSON.stringify(fails)}`)
    }
    await ownerPage.eval(`document.querySelector(".reply-cancel").click()`)
    await ownerPage.mouseMove(10, 10)
  }

  // --- G. Archived chat: desktop has only Copy ---
  {
    await ownerPage.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
    await ownerPage.eval(`location.hash = "#w/vault/chat"`)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-vault-1"]') && document.querySelector(".archived-bar")`, "archived workspace loaded")
    const pos = await ownerPage.eval<{ x: number; y: number }>(`(() => {
      const r = document.querySelector('.gchat-item[data-msg="m-vault-1"] .gchat-msg').getBoundingClientRect();
      return { x: r.left + 20, y: r.top + 15 };
    })()`)
    await ownerPage.mouseMove(pos.x, pos.y)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-vault-1"] .msg-actions')`, "archived hover actions")
    const archBtns = await ownerPage.eval<string[]>(`[...document.querySelectorAll('.gchat-item[data-msg="m-vault-1"] .msg-actions button')].map(b => b.textContent.trim())`)
    eq(archBtns.join(","), "Copy", "archived chat must only show Copy")
  }

  // --- H. Phone 360px & 390px: real touch hold, >10px move cancels, pointercancel/contextmenu survive, text selectable, >=48px buttons, 0 overflow, picture hold, archived hold ---
  {
    for (const [width, theme] of [[360, "dark"], [390, "light"]] as const) {
      await ownerPage.setViewport({ width, height: 800, mobile: true, theme })
      await ownerPage.eval(`location.hash = "#w/lantern/chat"`)
      await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-god-1"]')`, `lantern phone ${width}px`)
      await ownerPage.waitFor(`!document.querySelector(".app > main")?.getAnimations({ subtree: true }).some(a => a.id === "ichor-view-content")`, `lantern phone slide settled ${width}px`)
      await Bun.sleep(80)

      // No sideways scrolling
      const overflow = await ownerPage.eval<number>(`Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.querySelector(".chat").scrollWidth - document.querySelector(".chat").clientWidth)`)
      need(overflow <= 0, `horizontal overflow at ${width}px (${theme}): ${overflow}`)

      const target = await ownerPage.eval<{ x: number; y: number; scrollTop: number; userSelect: string }>(`(() => {
        const item = document.querySelector('.gchat-item[data-msg="m-god-1"]');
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
      await ownerPage.touchHold(target.x, target.y, { ms: 520, move: { dx: 0, dy: 24, atMs: 50 } })
      await Bun.sleep(60)
      eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".hold-bar"))`), false, "moving >10px must cancel hold")

      // Re-read coordinates after the drag gesture in case the 24px swipe scrolled the chat slightly.
      const holdTarget = await ownerPage.eval<{ x: number; y: number; scrollTop: number }>(`(() => {
        const item = document.querySelector('.gchat-item[data-msg="m-god-1"]');
        item.scrollIntoView({ block: "center" });
        const p = item.querySelector(".md p");
        const r = p.getBoundingClientRect();
        return {
          x: Math.round(r.left + 24),
          y: Math.round(r.top + 10),
          scrollTop: document.querySelector(".chat").scrollTop,
        };
      })()`)

      // 3. Real touch hold (~500ms) survives pointercancel + contextmenu, opens hold bar with >=48px buttons, doesn't jump, doesn't steal focus/selection!
      await ownerPage.touchStart(holdTarget.x, holdTarget.y)
      await Bun.sleep(180)
      await ownerPage.eval(`(() => {
        const p = document.querySelector('.gchat-item[data-msg="m-god-1"] .md p');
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
        const p = document.querySelector('.gchat-item[data-msg="m-god-1"] .md p');
        const range = document.createRange();
        range.selectNodeContents(p);
        const sel = window.getSelection();
        sel.removeAllRanges();
        sel.addRange(range);
        return {
          btns,
          held: document.querySelector('.gchat-item[data-msg="m-god-1"]').hasAttribute("data-held"),
          jumped: Math.abs(document.querySelector(".chat").scrollTop - ${holdTarget.scrollTop}) > 2,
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

      // Tap elsewhere (empty stream area) dismisses hold bar
      await ownerPage.touchTap(width - 12, 120)
      await ownerPage.waitFor(`!document.querySelector(".hold-bar")`, "tap elsewhere dismissed hold bar")

      // Hold again and tap Reply -> opens composer reply bar & synchronously focuses textarea
      await ownerPage.touchHold(holdTarget.x, holdTarget.y, { ms: 500 })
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
    // A scroll event during a long press cancels it. Let centering finish before touching the tiny image.
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-pic"] .shot img').scrollIntoView({ block: "center" })`)
    await ownerPage.eval(chatLayout)
    const picTarget = await ownerPage.eval<{ x: number; y: number; prevented: boolean }>(`(() => {
      const img = document.querySelector('.gchat-item[data-msg="m-pic"] .shot img');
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
      const btn = document.querySelector(".gchat-item-quest button");
      btn.scrollIntoView({ block: "center" });
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
    })()`)
    await ownerPage.touchHold(btnTarget.x, btnTarget.y, { ms: 500 })
    await Bun.sleep(60)
    eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".hold-bar"))`), false, "hold on button must do nothing")

    // Archived chat on phone: hold bar sits above .archived-bar and has only Copy
    await ownerPage.eval(`location.hash = "#w/vault/chat"`)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-vault-1"]') && document.querySelector(".archived-bar")`, "archived chat on phone")
    const archTarget = await ownerPage.eval<{ x: number; y: number }>(`(() => {
      const r = document.querySelector('.gchat-item[data-msg="m-vault-1"] .gchat-msg').getBoundingClientRect();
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
    await ownerPage.eval(`location.hash = "#w/hall/chat"`)
    await ownerPage.waitFor(`document.querySelector(".gchat-head-title")?.textContent === "Design Hall"`, "owner in Design Hall")

    const guestPage = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true })
    await guestPage.setCookie({ name: "ichor", value: GUEST_TOKEN, url: ichor.url })
    await guestPage.goto(`${ichor.url}/#w/hall/chat`)
    await guestPage.waitFor(`document.querySelector(".gchat-head-title")?.textContent === "Design Hall"`, "guest landed in Design Hall")
    await installClipboardSpy(guestPage)

    const guestSeesPrivate = await guestPage.eval<boolean>(`document.body.innerText.includes("Cinder Notes") || document.body.innerText.includes("Private Cinder secret")`)
    need(!guestSeesPrivate, "guest must never see owner workspaces or private messages")

    // A member copies a quest card with its number, like the owner
    await guestPage.eval(`document.querySelector(".gchat-item-quest").focus()`)
    await guestPage.key("c")
    await guestPage.waitFor(`window.__copied.length === 1`, "guest copied room quest")
    const gq = await guestPage.eval<string>(`window.__copied[0]`)
    need(gq.startsWith("Quest 9: Polish shared gallery header\n"), `a member copies a quest like the owner: ${gq}`)

    // Guest replies to the owner's message (no @name added)
    await guestPage.eval(`document.querySelector('.gchat-item[data-msg="m-hall-owner"]').focus()`)
    await guestPage.key("r")
    await guestPage.waitFor(`document.querySelector(".composer-reply-who")?.textContent === "Owner"`, "guest composer shows Owner")
    eq(await guestPage.eval<string>(`document.querySelector(".say textarea").value`), "", "a reply must not insert @name")
    await guestPage.type("I checked the spacing and it looks clean.")
    await guestPage.key("Enter")

    // Both Guest and Owner see the sent reply with its ReplyQuote!
    await guestPage.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("I checked the spacing and it looks clean.") && m.querySelector(".reply-quote"))`, "guest sees own reply with quote")
    await ownerPage.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("I checked the spacing and it looks clean.") && m.querySelector(".reply-quote"))`, "owner sees guest reply with quote")
    const ownerSawQuote = await ownerPage.eval<string>(`(() => {
      const m = [...document.querySelectorAll(".gchat-msg")].find(x => x.textContent.includes("I checked the spacing and it looks clean."));
      return m?.querySelector(".reply-quote")?.textContent?.trim() || "";
    })()`)
    need(ownerSawQuote.includes("You") && ownerSawQuote.includes("Let us review the shared header today."), `owner should see "You" in quote of own message: ${ownerSawQuote}`)

    await guestPage.close()
  }

  // --- J. Jump to original: loaded, >300 old message, old state line vs old quest card, before-first-message quest trap,
  //        same line twice, gone original, offline, stable quote on arrival and live following after manual return, touch 390px tap vs hold,
  //        keyboard 1440px Enter, search jump by address, Back, and guest in >300-message room ---
  {
    const inViewScript = (itemKey: string) => `(() => {
      const chat = document.querySelector(".chat");
      const el = document.querySelector('.gchat-item[data-item=${JSON.stringify(itemKey)}]');
      if (!chat || !el) return null;
      const cr = chat.getBoundingClientRect();
      const er = el.getBoundingClientRect();
      return {
        visible: er.bottom > cr.top + 4 && er.top < cr.bottom - 4,
        flash: el.hasAttribute("data-flash"),
        scrollTop: Math.round(chat.scrollTop),
        distFromBottom: Math.round(chat.scrollHeight - chat.scrollTop - chat.clientHeight),
      };
    })()`

    // 1. Desktop 1440px: establish history #w/cinder/chat -> #w/deep/chat so Back can be verified at the end
    await ownerPage.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
    await ownerPage.eval(`location.hash = "#w/cinder/chat"`)
    await ownerPage.waitFor(`document.querySelector(".gchat-head-title")?.textContent === "Cinder Notes"`, "history base Cinder")
    await ownerPage.eval(`location.hash = "#w/deep/chat"`)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-deep-reply-gone-quest"]')`, "Deep Archive loaded")

    // Confirm >300 messages: m-deep-005, asking-q-deep-old-state, and q-deep-before are NOT in DOM yet
    const initiallyLoaded = await ownerPage.eval<{ oldMsg: boolean; oldQuest: boolean; beforeQuest: boolean }>(`({
      oldMsg: Boolean(document.querySelector('.gchat-item[data-item="m-deep-005"]')),
      oldQuest: Boolean(document.querySelector('.gchat-item[data-item="quest-q-deep-old-state"]')),
      beforeQuest: Boolean(document.querySelector('.gchat-item[data-item="quest-q-deep-before"]')),
    })`)
    eq(initiallyLoaded.oldMsg, false, "m-deep-005 must not be loaded initially (>300)")
    eq(initiallyLoaded.oldQuest, false, "old quest must not be loaded initially (>300)")
    eq(initiallyLoaded.beforeQuest, false, "quest before first message must be hidden initially (>300)")

    // 2. Keyboard Enter at 1440px on a loaded reply line -> centers, flashes, address unchanged, button to end appears
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-deep-reply-loaded"] .reply-quote-btn').focus()`)
    await ownerPage.key("Enter")
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-item="m-deep-loaded"][data-flash]')`, "Enter jumped and flashed loaded message")
    const loadedJump = await ownerPage.eval<{ visible: boolean; flash: boolean; distFromBottom: number }>(inViewScript("m-deep-loaded"))
    need(loadedJump?.visible && loadedJump.flash, `loaded message must be visible with data-flash: ${JSON.stringify(loadedJump)}`)
    eq(await ownerPage.eval<string>(`location.pathname`), "/deep-archive/chat", "reply jump must not change address")
    await ownerPage.waitFor(`document.querySelector(".fresh")`, "To the end button visible after jump")
    await ownerPage.eval(`document.querySelector(".fresh").click()`)
    await ownerPage.waitFor(`!document.querySelector(".fresh")`, "To the end button scrolled back to end")

    // 3. Same line twice works twice (including re-flashing)
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-deep-reply-loaded"] .reply-quote-btn').click()`)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-item="m-deep-loaded"][data-flash]')`, "same line jump #2")
    await ownerPage.eval(`document.querySelector(".fresh").click()`)
    await ownerPage.waitFor(`!document.querySelector(".fresh")`, "returned to end after jump #2")
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-deep-reply-loaded"] .reply-quote-btn').click()`)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-item="m-deep-loaded"][data-flash]')`, "same line jump #3")
    await ownerPage.eval(`document.querySelector(".fresh").click()`)
    await ownerPage.waitFor(`!document.querySelector(".fresh")`, "returned to end after jump #3")

    // 4. TRAP: jump from cold 300-msg state to a quest posted BEFORE the very first message of the chat
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-deep-reply-before-first"] .reply-quote-btn').click()`)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-item="quest-q-deep-before"][data-flash]')`, "before-first-message quest jumped and flashed")
    const beforeQuestJump = await ownerPage.eval<{ visible: boolean; flash: boolean }>(inViewScript("quest-q-deep-before"))
    need(beforeQuestJump?.visible && beforeQuestJump.flash, `quest before first message not visible/flashed: ${JSON.stringify(beforeQuestJump)}`)
    await ownerPage.waitFor(`document.querySelector(".fresh")`, "To the end button visible after quest jump")

    // 5. Reload so messages 1..20 are cold again, then jump to a message older than newest 300 (`m-deep-005`)
    await ownerPage.reload()
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-deep-reply-old-msg"]')`, "reloaded Deep Archive")
    eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector('.gchat-item[data-item="m-deep-005"]'))`), false, "m-deep-005 cold again after reload")
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-deep-reply-old-msg"] .reply-quote-btn').click()`)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-item="m-deep-005"][data-flash]')`, "old >300 message fetched and flashed")
    const oldMsgJump = await ownerPage.eval<{ visible: boolean; flash: boolean; scrollTop: number }>(inViewScript("m-deep-005"))
    need(oldMsgJump?.visible && oldMsgJump.flash, `old >300 message not visible/flashed: ${JSON.stringify(oldMsgJump)}`)
    eq(await ownerPage.eval<string>(`location.pathname`), "/deep-archive/chat", "old message jump must not change address")
    await ownerPage.waitFor(`document.querySelector(".fresh")`, "To the end button after old message jump")
    await ownerPage.eval(`document.querySelector(".fresh").click()`)
    await ownerPage.waitFor(`!document.querySelector(".fresh")`, "returned to end from old message")

    // 6. re.message on a state line goes to the state line (unfolded inside quest history); only re.quest goes to the quest card
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-deep-reply-old-line"] .reply-quote-btn').click()`)
    await ownerPage.waitFor(`document.querySelector('[data-msg="asking-q-deep-old-state-0-0-aaa"][data-flash]')`, "re.message jumped to state line")
    eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector('.gchat-item[data-item="quest-q-deep-old-state"][data-flash]'))`), false, "re.message must flash state line, not quest card")
    await ownerPage.eval(`document.querySelector(".fresh").click()`)
    await ownerPage.waitFor(`!document.querySelector(".fresh")`, "back to end after state line")

    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-deep-reply-old-quest"] .reply-quote-btn').click()`)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-item="quest-q-deep-old-state"][data-flash]')`, "re.quest jumped to quest card")
    eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector('[data-msg="asking-q-deep-old-state-0-0-aaa"][data-flash]'))`), false, "re.quest must flash quest card, not state line")
    await ownerPage.eval(`document.querySelector(".fresh").click()`)
    await ownerPage.waitFor(`!document.querySelector(".fresh")`, "back to end after quest card")

    // 7. Original that is gone: plain sentence, reading place does not jump away. The button is gone a little before the end is reached.
    await ownerPage.waitFor(`(() => { const c = document.querySelector(".chat"), top = Math.round(c.scrollTop), same = window.__restAt === top; window.__restAt = top; return same && c.scrollHeight - c.clientHeight - top <= 2 })()`, "the chat rests at its end")
    const scrollBeforeGone = await ownerPage.eval<number>(`Math.round(document.querySelector(".chat").scrollTop)`)
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-deep-reply-gone-msg"] .reply-quote-btn').click()`)
    await ownerPage.waitFor(`document.querySelector('.jump-notice[data-kind="gone"]')?.textContent?.includes("no longer here")`, "gone message plain sentence")
    const scrollAfterGone = await ownerPage.eval<number>(`Math.round(document.querySelector(".chat").scrollTop)`)
    need(Math.abs(scrollAfterGone - scrollBeforeGone) <= 2, `gone message moved scroll from ${scrollBeforeGone} to ${scrollAfterGone}`)

    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-deep-reply-gone-quest"] .reply-quote-btn').click()`)
    await ownerPage.waitFor(`document.querySelector('.jump-notice[data-kind="gone"]')?.textContent?.includes("quest is no longer here")`, "gone quest plain sentence")

    // 8. Without a connection: unloaded original says no connection quickly and does not wait forever; loaded original still jumps!
    await ownerPage.reload()
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-deep-reply-old-msg"]')`, "reloaded before offline jump test")
    await ichor.stop()
    await ownerPage.waitFor(`document.querySelector(".say .note")?.textContent?.includes("No connection")`, "offline before reply jump")
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-deep-reply-old-msg"] .reply-quote-btn').click()`)
    await ownerPage.waitFor(`document.querySelector('.jump-notice[data-kind="offline"]')?.textContent?.includes("No connection")`, "offline unloaded jump reported immediately")
    // Loaded original still works offline!
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-deep-reply-loaded"] .reply-quote-btn').click()`)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-item="m-deep-loaded"][data-flash]')`, "loaded original still jumps while offline")
    await ichor.restart()
    await ownerPage.waitFor(`!document.querySelector(".say .note")?.textContent?.includes("No connection")`, "reconnected after offline jump test")
    await ownerPage.eval(`document.querySelector(".fresh")?.click()`)

    // 9. Search jump by address (#w/deep/chat/m-deep-005) still works + reply jump afterwards wins + Back still works
    await ownerPage.eval(`location.hash = "#w/cinder/chat"`)
    await ownerPage.waitFor(`document.querySelector(".gchat-head-title")?.textContent === "Cinder Notes"`, "before search base")
    await ownerPage.eval(`location.hash = "#w/deep/chat"`)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-deep-reply-loaded"]')`, "at Deep Archive before search")
    // Open search with Ctrl+K and pick m-deep-005
    await ownerPage.key("k", { modifiers: 2 })
    await ownerPage.waitFor(`document.querySelector(".sr-input")`, "search dialog open")
    await ownerPage.type("zephyr-9174")
    await ownerPage.waitFor(`document.querySelector(".sr-hit")`, "search hit for ancient message")
    await ownerPage.key("Enter")
    await ownerPage.waitFor(`location.pathname === "/deep-archive/chat/m-deep-005" && document.querySelector('.gchat-item[data-item="m-deep-005"][data-flash]')`, "search jump by address brought m-deep-005 into view")
    // Now jump by reply line while on #w/deep/chat/m-deep-005 -> reply jump wins and address stays #w/deep/chat/m-deep-005!
    await ownerPage.eval(`document.querySelector(".fresh")?.click()`)
    await ownerPage.waitFor(`!document.querySelector(".fresh")`, "at end before reply-over-search jump")
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-deep-reply-loaded"] .reply-quote-btn').click()`)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-item="m-deep-loaded"][data-flash]')`, "reply jump after search jump won")
    eq(await ownerPage.eval<string>(`location.pathname`), "/deep-archive/chat/m-deep-005", "reply jump left search hash untouched")
    // Back goes straight back to #w/deep/chat, then #w/cinder/chat (no extra history entries from reply jumps!)
    await ownerPage.eval(`history.back()`)
    await ownerPage.waitFor(`location.pathname === "/deep-archive/chat"`, "Back returned from search jump to #w/deep/chat")
    await ownerPage.eval(`history.back()`)
    await ownerPage.waitFor(`location.pathname === "/cinder-notes/chat"`, "Second Back returned to #w/cinder/chat")

    // 10. Phone 390px: tap target >= 44px, 0 overflow, hold on reply line shows Reply/Copy (no jump!), tap jumps!
    await ownerPage.setViewport({ width: 390, height: 800, mobile: true, theme: "dark" })
    await ownerPage.eval(`location.hash = "#w/deep/chat"`)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-deep-reply-loaded"] .reply-quote-btn')`, "phone 390px Deep Archive")
    await ownerPage.waitFor(`!document.querySelector(".app > main")?.getAnimations({ subtree: true }).some(a => a.id === "ichor-view-content") && document.querySelectorAll('.gchat-item[data-item]').length > 24`, "phone 390px Deep Archive settled")
    await Bun.sleep(80)
    await ownerPage.eval(`document.querySelector('.gchat-item[data-msg="m-deep-reply-loaded"] .reply-quote-btn').scrollIntoView({ block: "center" })`)
    await Bun.sleep(100)
    const phoneQuote = await ownerPage.eval<{ x: number; y: number; h: number; overflow: number; scrollTop: number }>(`(() => {
      const btn = document.querySelector('.gchat-item[data-msg="m-deep-reply-loaded"] .reply-quote-btn');
      const r = btn.getBoundingClientRect();
      return {
        x: Math.round(r.left + Math.min(40, r.width / 2)),
        y: Math.round(r.top + r.height / 2),
        h: Math.round(r.height),
        overflow: Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.querySelector(".chat").scrollWidth - document.querySelector(".chat").clientWidth),
        scrollTop: Math.round(document.querySelector(".chat").scrollTop),
      };
    })()`)
    need(phoneQuote.h >= 44, `phone reply line tap target must be >=44px, got ${phoneQuote.h}px`)
    need(phoneQuote.overflow <= 0, `horizontal overflow on phone with reply lines: ${phoneQuote.overflow}`)

    // Holding on the reply line opens HoldBar for that message and does NOT jump!
    await ownerPage.touchHold(phoneQuote.x, phoneQuote.y, { ms: 520 })
    await ownerPage.waitFor(`document.querySelector(".hold-bar")`, "holding reply line opened HoldBar")
    const holdOnQuote = await ownerPage.eval<{ held: boolean; flashedOrig: boolean; jumped: boolean; btns: string[] }>(`({
      held: document.querySelector('.gchat-item[data-msg="m-deep-reply-loaded"]').hasAttribute("data-held"),
      flashedOrig: Boolean(document.querySelector('.gchat-item[data-item="m-deep-loaded"][data-flash]')),
      jumped: Math.abs(document.querySelector(".chat").scrollTop - ${phoneQuote.scrollTop}) > 4,
      btns: [...document.querySelectorAll(".hold-bar button")].map(b => b.textContent.trim()),
    })`)
    need(holdOnQuote.held && !holdOnQuote.flashedOrig && !holdOnQuote.jumped, `hold on reply line must hold message without jumping: ${JSON.stringify(holdOnQuote)}`)
    eq(holdOnQuote.btns.join(","), "Reply,Copy", "hold on reply line shows Reply and Copy")
    await ownerPage.key("Escape")
    await ownerPage.waitFor(`!document.querySelector(".hold-bar")`, "dismissed hold bar on reply line")

    // Short tap on the reply line at 390px jumps to the original and flashes it!
    await ownerPage.touchTap(phoneQuote.x, phoneQuote.y)
    await ownerPage.waitFor(`document.querySelector('.gchat-item[data-item="m-deep-loaded"][data-flash]')`, "touch tap on reply line jumped and flashed")
    await ownerPage.waitFor(`document.querySelector(".fresh")`, "phone To the end button visible after tap jump")

    // 11. Guest in a >300-message room: jump to quest before first message, jump to old >300 message,
    //     keep reading on arrival, return to live chat, and keep missing sources private.
    await ownerPage.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
    await ownerPage.eval(`location.hash = "#w/west/chat"`)
    await ownerPage.waitFor(`document.querySelector(".gchat-head-title")?.textContent === "West Hall"`, "owner in West Hall")

    const capture = process.argv.find(arg => arg.startsWith("--capture-guest="))?.split("=")[1]
    const width = Number(capture ?? 390)
    need([360, 390, 1440].includes(width), "unsupported guest width")
    const guestDeep = await browser.newPage({
      width, height: width === 360 ? 640 : width === 390 ? 800 : 900, mobile: width < 600, theme: "light", isolated: true,
    })
    const activate = width < 600 ? guestDeep.touchTap : guestDeep.mouseClick
    const shot = async (stage: string) => {
      if (capture) await guestDeep.screenshot(`${homedir()}/ichor/shots/reply-page/${width}-${stage}.png`)
    }
    await guestDeep.setCookie({ name: "ichor", value: GUEST_TOKEN, url: ichor.url })
    await guestDeep.goto(`${ichor.url}/#w/west/chat`)
    await guestDeep.waitFor(`document.querySelector('.gchat-item[data-msg="m-rdeep-reply-old"]')`, "guest loaded West Hall")

    eq(await guestDeep.eval<boolean>(`Boolean(document.querySelector('.gchat-item[data-item="m-rdeep-004"]'))`), false, "old message not loaded initially")
    eq(await guestDeep.eval<boolean>(`Boolean(document.querySelector('.gchat-item[data-item="quest-q-rdeep-before"]'))`), false, "quest before first msg hidden initially")

    // Guest taps reply to founding quest (posted before first room message!)
    const gqPos = await guestDeep.eval<{ x: number; y: number }>(`(() => {
      const btn = document.querySelector('.gchat-item[data-msg="m-rdeep-reply-quest"] .reply-quote-btn');
      btn.scrollIntoView({ block: "center" });
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + 30), y: Math.round(r.top + r.height / 2) };
    })()`)
    await activate(gqPos.x, gqPos.y)
    await guestDeep.waitFor(`document.querySelector('.gchat-item[data-item="quest-q-rdeep-before"][data-flash]')`, "guest jumped to founding quest")

    // Reload guest so m-rdeep-004 is unloaded again, then tap reply to old >300 room message
    await guestDeep.reload()
    await guestDeep.waitFor(`document.querySelector('.gchat-item[data-msg="m-rdeep-reply-old"]')`, "guest reloaded West Hall")
    eq(await guestDeep.eval<boolean>(`Boolean(document.querySelector('.gchat-item[data-item="m-rdeep-004"]'))`), false, "m-rdeep-004 unloaded after guest reload")
    const gmPos = await guestDeep.eval<{ x: number; y: number }>(`(() => {
      const btn = document.querySelector('.gchat-item[data-msg="m-rdeep-reply-old"] .reply-quote-btn');
      btn.scrollIntoView({ block: "center" });
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + 30), y: Math.round(r.top + r.height / 2) };
    })()`)
    await activate(gmPos.x, gmPos.y)
    await guestDeep.waitFor(`document.querySelector('.gchat-item[data-item="m-rdeep-004"][data-flash]')`, "guest jumped to old >300 room message")
    await guestDeep.waitFor(`document.querySelector(".fresh")`, "guest To the end button visible")

    // Allow ResizeObserver and its queued layout to run, with a deadline even if frames stop.
    const settleGuest = async () => {
      await guestDeep.eval(`window.framesLeft = 4; requestAnimationFrame(function tick() {
        if (--window.framesLeft) requestAnimationFrame(tick)
      }); void 0`)
      await guestDeep.waitFor("window.framesLeft === 0", "guest chat layout frames")
    }
    const readQuote = async (stage: string, expected?: number) => {
      await settleGuest()
      const state = await guestDeep.eval<{ top: number; visible: boolean; gap: number; available: boolean }>(`(() => {
        const chat = document.querySelector(".chat"), cr = chat.getBoundingClientRect();
        const row = chat.querySelector('.gchat-item[data-item="m-rdeep-004"]').getBoundingClientRect();
        const end = document.querySelector("button.fresh");
        return {
          top: row.top - cr.top,
          visible: row.height > 0 && row.top >= cr.top - 1 && row.bottom <= Math.min(cr.bottom, innerHeight) + 1,
          gap: chat.scrollHeight - chat.clientHeight - chat.scrollTop,
          available: !!end?.offsetHeight && !end.disabled && end.textContent.includes("To the end")
        };
      })()`)
      const info = JSON.stringify({ width, stage, expected, ...state })
      console.log(info)
      need(state.visible && state.gap > 2 && state.available, info)
      if (expected !== undefined) need(Math.abs(state.top - expected) <= 2, info)
      return state.top
    }
    const sendOwner = async (message: string) => {
      await ownerPage.eval(`document.querySelector(".say textarea").focus()`)
      await ownerPage.type(message)
      await ownerPage.key("Enter")
    }
    const latest = (message: string) =>
      `[...document.querySelectorAll(".chat .gchat-item[data-msg]")].at(-1)?.textContent.includes(${JSON.stringify(message)})`
    const waitVisibleEnd = async (message: string, stage: string) => {
      const visibleEnd = `(() => {
        const chat = document.querySelector(".chat");
        const row = [...chat.querySelectorAll(".gchat-item[data-msg]")].at(-1);
        if (!row?.textContent.includes(${JSON.stringify(message)}) || document.querySelector(".fresh")) return false;
        const cr = chat.getBoundingClientRect(), er = row.getBoundingClientRect();
        return Math.abs(chat.scrollHeight - chat.clientHeight - chat.scrollTop) <= 2 &&
          er.height > 0 && er.top >= cr.top - 1 && er.bottom <= Math.min(cr.bottom, innerHeight) + 1;
      })()`
      await guestDeep.waitFor(visibleEnd, stage)
      await settleGuest()
      need(await guestDeep.eval<boolean>(visibleEnd), stage)
      console.log(width, stage)
    }

    const top = await readQuote("guest jumped to quote")
    await guestDeep.eval(`window.dispatchEvent(new Event("resize"))`)
    await readQuote("quote after resize", top)
    await shot("quote")
    const nonce = Date.now()
    const incoming = `Update while reading ${nonce}`
    await sendOwner(incoming)
    await guestDeep.waitFor(latest(incoming), "owner update arrived in guest history")
    await readQuote("quote after confirmed arrival", top)
    await readQuote("quote after further layout", top)
    await shot("arrival")

    const endPos = await guestDeep.eval<{ x: number; y: number }>(`(() => {
      const r = document.querySelector("button.fresh").getBoundingClientRect();
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    })()`)
    await activate(endPos.x, endPos.y)
    await waitVisibleEnd(incoming, "guest returned to the latest message with To the end")
    await shot("return")
    const live = `Next live update ${nonce}`
    await sendOwner(live)
    await waitVisibleEnd(live, "guest followed the next owner message")
    await shot("following")

    await guestDeep.eval(`document.querySelector(".chat").scrollTop -= 500`)
    await guestDeep.waitFor(`document.querySelector(".fresh")?.textContent.includes("To the end")`, "guest browsed up again")
    await guestDeep.eval(`document.querySelector(".fresh").click()`)
    await waitVisibleEnd(live, "guest returned manually after browsing")

    // Missing sources cannot establish that an old owner quote was shared.
    eq(await guestDeep.eval<boolean>(`Boolean(document.querySelector('.gchat-item[data-msg="m-rdeep-reply-gone"]'))`), false, "guest cannot read a reply quoting a missing owner note")
    eq(await guestDeep.eval<boolean>(`document.body.textContent.includes("Vanished note")`), false, "missing source text remains private")

    await guestDeep.close()
  }

  await ownerPage.close()
  console.log("All reply-page checks passed (desktop hover/narrow, 1 roving tab stop keyboard, verbatim Copy, persistent Reply bar, offline/reconnect + refusal Edit, 360/390px phone hold + selection + 48px targets, dark/light AA contrast, archived chat, guest room reply, and jump-to-original for loaded/>300/quest-before-first/gone/offline/touch/keyboard/search/Back/guest).")
} finally {
  await browser.close()
  await ichor.close()
}
