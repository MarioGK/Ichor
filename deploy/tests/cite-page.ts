/**
 * Browser & unit tests for Cited Passages in Chat (Quest 37 Task 2):
 * 1. Pure unit checks for data-cite encoding, scope rules, DraftCite parsing, wire stripping, and float placement.
 * 2. Headless Chromium checks (skipped cleanly without Chromium; independent scenes run side by side):
 *    - Desktop 1440px: mouse drag selection (appears after mouseup, inside window, never covers text),
 *      rejects multi-message / field selections, trims neighbor whitespace, Tab/Enter/Escape/Q keyboard,
 *      duplicate cite opens existing chip, 3 passages with comments sent & verified via /api/message,
 *      drafts survive chat switch & reload, cites-only message shows "Cited a passage" in Gods list & Board open notes,
 *      WCAG AA contrast under both dark & light OS preference.
 *    - Jumps & highlights: loaded folded long message unfolds + CSS Custom Highlight API, tapping twice works twice,
 *      message >300 old loads & lights up locally (Back works), quest card built unfolds & lights up,
 *      CSS.highlights missing falls back to data-flash, gone message & changed words never jump and open inline
 *      with "This place is gone. This is what was cited.", long cite "Show all".
 *    - Phone 360px & 390px: real touch hold + selection = ONE bar (no floating button), Cite beside Reply & Copy
 *      (>=48px), bar stays without blinking while selection changes and never covers selection, iPhone dropped-selection
 *      trap, touch cites without auto-opening comment so multiple can be cited in a row, 16px comment input,
 *      >=44px remove cross, `cut` badge on >2,000 char passage, 10 chips scroll inside small 360px visual viewport
 *      keeping textarea + Send visible, 0 horizontal overflow.
 *    - Guest in room & scope isolation: guest cites room message & room quest, both owner & guest see it;
 *      after selecting in owner's chat nothing can be cited into a room.
 *    - Offline, reconnect, and Edit after server refusal restoring chips with comments.
 *
 * Pass `--shots DIR` to write desktop and phone screenshots into DIR.
 */
import { join } from "node:path"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import type { Message, Project, Quest, User } from "../../src/types.ts"
import { citeAllowedInChat, citeAttr, placeFloatButton, readCiteSource } from "../../src/web/cite.tsx"
import { parseDraftCite, parseDraftCites, toWireCite } from "../../src/web/outbox.ts"
import { coldCitations } from "../cite-cold.ts"
import { contrastScript, eq, measureDrag, need, parseShotsDir, selectSubstring } from "../cite-helpers.ts"
import { tapVisible, touchPoint } from "../cite-touch.ts"
import { byKey, project as sampleProject } from "../made-up.ts"
import { findChromium, startBrowser, startIchor, type SeedDoc } from "../page.ts"

const shotsDir = parseShotsDir()

// --- 1. Pure unit checks ---
{
  const sourceAt = Date.UTC(2026, 11, 26, 0, 1, 2, 345)
  const attr = citeAttr({ message: "m1", sourceAt, project: "alpha", where: "God", from: "god" })
  need(typeof attr["data-cite"] === "string", "citeAttr produces data-cite string")
  const fakeEl = { getAttribute: (k: string) => (k === "data-cite" ? attr["data-cite"]! : null) } as unknown as Element
  const parsed = readCiteSource(fakeEl)
  eq(parsed?.message, "m1", "readCiteSource message")
  eq(parsed?.project, "alpha", "readCiteSource project")
  eq(parsed?.sourceAt, sourceAt, "data-cite preserves exact source milliseconds")

  // Workspace scope checks
  need(citeAllowedInChat("alpha", { message: "m1", project: "alpha" }), "workspace allows own message")
  need(citeAllowedInChat("alpha", { quest: "q1", project: "alpha", part: "plan" }), "workspace allows own quest plan")
  need(citeAllowedInChat("alpha", { quest: "q1", project: "alpha", task: "t1" }), "workspace allows own task")
  need(!citeAllowedInChat("alpha", { message: "m1", project: "beta" }), "workspace rejects other workspace message")
  need(!citeAllowedInChat("alpha", { quest: "q1", project: "beta" }), "workspace rejects other workspace quest")
  need(!citeAllowedInChat("", { message: "m1", project: "alpha" }), "empty chat rejects cite")

  // Outbox DraftCite parsing keeps only known fields and toWireCite strips display-only fields
  const dc = parseDraftCite({
    ...parsed,
    key: "k1",
    text: "Hello world",
    note: "Check this",
    evilExtra: "DROP_ME",
  })
  need(dc && !("evilExtra" in dc), "parseDraftCite drops unknown fields")
  eq(dc.sourceAt, sourceAt, "source time reaches draft")
  const legacy = { key: "old", message: "m2", where: "God, 00:01 UTC", text: "Earlier passage" }
  const [restored, old] = parseDraftCites(JSON.parse(JSON.stringify([dc, legacy])))
  need(restored && old, "both saved drafts survive restoration")
  eq(restored.sourceAt, sourceAt, "restored draft keeps exact milliseconds")
  eq(old.message, legacy.message, "old draft keeps its jump target")
  eq(old.where, legacy.where, "old draft keeps its label")
  eq(old.sourceAt, undefined, "no date guessed from an old clock label")

  const limit = 8_640_000_000_000_000
  for (const at of [-limit, -1, 0, limit]) {
    eq(parseDraftCite({ ...dc, sourceAt: at })?.sourceAt, at, "valid Date boundary")
  }
  for (const at of [undefined, null, "123", 1.5, NaN, Infinity, -limit - 1, limit + 1]) {
    const raw = JSON.stringify({ message: "m1", project: "alpha", sourceAt: at })
    const source = readCiteSource({ getAttribute: () => raw } as unknown as Element)
    need(source?.message === "m1" && source.sourceAt === undefined, `ignore invalid attribute time ${at}`)
    const draft = parseDraftCite({ ...dc, sourceAt: at })
    need(draft?.message === "m1" && draft.sourceAt === undefined, `ignore invalid draft time ${at}`)
  }

  const wire = toWireCite(restored)
  need(!("sourceAt" in wire), "toWireCite strips the source clock")
  need(!("key" in wire) && !("where" in wire) && !("project" in wire), "toWireCite sends only pointer, passage and comment")
  eq(wire.message, "m1", "toWireCite message")
  eq(wire.text, "Hello world", "toWireCite text")
  eq(wire.note, "Check this", "toWireCite note")

  // Floating button placement never overlaps selection rects and stays in viewport
  const sel = { left: 100, top: 200, right: 320, bottom: 224, width: 220, height: 24 }
  const pos = placeFloatButton(sel, sel, [sel], 74, 32, 1440, 900)
  need(pos.left >= 8 && pos.top >= 8 && pos.left + 74 <= 1432 && pos.top + 32 <= 892, `float out of bounds: ${JSON.stringify(pos)}`)
  const overlaps = !(pos.left + 74 <= sel.left + 1 || pos.left >= sel.right - 1 || pos.top + 32 <= sel.top + 1 || pos.top >= sel.bottom - 1)
  need(!overlaps, `float button overlapped selection: ${JSON.stringify(pos)} vs ${JSON.stringify(sel)}`)
}

// --- 2. Headless Chromium checks ---

const chromeBin = findChromium()
if (!chromeBin) {
  if (process.env.ICHOR_REQUIRE_CHROME === "1") {
    throw new Error("cite-page.ts requires Chromium. Set ICHOR_CHROME to its executable path.")
  }
  console.log("Chromium not installed; skipping browser checks in cite-page.ts.")
  process.exit(0)
}

const now = Date.now()
const ago = (min: number) => now - min * 60_000
const GUEST_TOKEN = "guest-session-token-cite-page-check-9876543210"
const LONG_FOLDED_TEXT = [
  "One small quest: tighten the sidebar spacing so every heading reads cleanly on small phones.",
  "Second paragraph explaining how the forged silver borders sit against the true black ground without adding extra height to narrow viewports.",
  "Third paragraph with the secret hidden phrase obsidian-beacon-4242 deep inside the folded body so jumping must unfold it first.",
  "Fourth paragraph confirming that the footer icons remain aligned at 360px width.",
  "Fifth paragraph wrapping up the note with exact pixel measurements for every card.",
].join("\n\n")
const VERY_LONG_PASSAGE = Array.from({ length: 340 }, (_, i) => `seg${String(i).padStart(3, "0")}`).join(" ")
const LONG_CITE_TEXT = [
  "Line one of a multi-line cited passage that clearly exceeds three visible lines on both desktop and phone.",
  "Line two continues the description with enough detail to wrap naturally across the card width.",
  "Line three keeps going so the clamp triggers reliably in Chromium.",
  "Line four holds the hidden tail marker river-stone-8811 that only becomes visible after tapping Show all.",
].join("\n")

const DEEP_COUNT = 320

function makeMainDocs(): SeedDoc[] {
  const deepMsgs: SeedDoc[] = Array.from({ length: DEEP_COUNT }, (_, idx): SeedDoc => {
    const n = idx + 1
    const id = `m-deep-${String(n).padStart(3, "0")}`
    const at = ago(2600 - n * 5)
    if (n === 5) {
      return { kind: "message", doc: { id, project: "deep", from: "god", text: "Ancient archive line cobalt-star-7731 from long ago.", at } }
    }
    if (n === 265) {
      return { kind: "message", doc: { id: "m-deep-folded", project: "deep", from: "god", text: LONG_FOLDED_TEXT, at } }
    }
    if (n === 270) {
      return { kind: "message", doc: { id: "m-deep-changed", project: "deep", from: "god", text: "The updated text replaced the older wording completely.", at } }
    }
    if (n === 316) {
      return {
        kind: "message",
        doc: {
          id: "m-deep-cite-folded",
          project: "deep",
          from: "you",
          by: "owner",
          text: "Check the folded note.",
          cites: [{ message: "m-deep-folded", project: "deep", from: "god", where: "The God, 12:00 UTC", text: "obsidian-beacon-4242 deep inside the folded body", note: "Unfold and light up" }],
          at,
        },
      }
    }
    if (n === 317) {
      return {
        kind: "message",
        doc: {
          id: "m-deep-cite-old",
          project: "deep",
          from: "you",
          by: "owner",
          text: "Pointing to an ancient message.",
          cites: [{ message: "m-deep-005", project: "deep", from: "god", where: "The God, 08:10 UTC", text: "cobalt-star-7731 from long ago.", note: "Check ancient line" }],
          at,
        },
      }
    }
    if (n === 318) {
      return {
        kind: "message",
        doc: {
          id: "m-deep-cite-built",
          project: "deep",
          from: "you",
          by: "owner",
          text: "Check the delivered quest built line.",
          cites: [{ quest: "q-deep-done", project: "deep", from: "quest", part: "built", where: "Quest 1: Delivered forge, what was built", text: "Shipped the forged iron rail cleanly." }],
          at,
        },
      }
    }
    if (n === 295) {
      return {
        kind: "message",
        doc: {
          id: "m-deep-cite-gone",
          project: "deep",
          from: "you",
          by: "owner",
          text: "Checking gone message and changed words.",
          cites: [
            { message: "m-deep-vanished-404", project: "deep", from: "god", where: "The God, 09:00 UTC", text: "Vanished passage alpha-zero-999 that no longer exists." },
            { message: "m-deep-changed", project: "deep", from: "god", where: "The God, 12:20 UTC", text: "Old words that were rewritten away." },
          ],
          at,
        },
      }
    }
    if (n === 320) {
      return {
        kind: "message",
        doc: {
          id: "m-deep-cite-long",
          project: "deep",
          from: "you",
          by: "owner",
          text: "Long cite card check.",
          cites: [{ message: "m-deep-changed", project: "deep", from: "god", where: "The God, 12:20 UTC", text: LONG_CITE_TEXT, note: "Expandable passage" }],
          at,
        },
      }
    }
    return { kind: "message", doc: { id, project: "deep", from: n % 2 ? "you" : "god", ...(n % 2 ? { by: "owner" } : {}), text: `Deep log entry #${n}`, at } }
  })

  return [
    { kind: "user", doc: { id: "owner", name: "Mario", email: "owner@example.com", role: "owner", at: ago(1000) } },
    { kind: "user", doc: { id: "guest-1", name: "Maya", email: "maya@example.com", role: "guest", at: ago(900) } },
    { kind: "project", doc: { ...sampleProject, id: "lantern", name: "Lantern", archived: undefined } },
    { kind: "project", doc: { ...sampleProject, id: "cinder", name: "Cinder", url: "https://example.invalid/cinder.git", archived: undefined } },
    { kind: "project", doc: { ...sampleProject, id: "quietgod", name: "Quiet God", url: "https://example.invalid/quiet.git", archived: undefined } },
    { kind: "project", doc: { ...sampleProject, id: "deep", name: "Deep Archive", url: "https://example.invalid/deep.git", archived: undefined } },
    { kind: "project", doc: { ...sampleProject, id: "forge", name: "Forge", url: "https://example.invalid/forge.git", archived: undefined } },
    { kind: "project", doc: { ...sampleProject, id: "hall", name: "Design Hall", url: "https://example.invalid/hall.git", archived: undefined, members: ["guest-1"] } },
    {
      kind: "quest",
      doc: {
        ...byKey.asking!,
        id: "q-lantern-ask",
        n: 4,
        project: "lantern",
        title: "Tighten mobile card spacing",
        at: ago(30),
        plan: { summary: "Reduce outer margins on narrow phone screens.", tests: [], risks: [], assumed: [] },
      },
    },
    {
      kind: "quest",
      doc: {
        id: "q-lantern-done",
        n: 5,
        project: "lantern",
        title: "Polish dark borders",
        goal: "Polish borders",
        state: "delivered",
        round: 1,
        at: ago(28),
        ended: ago(26),
        built: "Updated every border to forged silver.",
      },
    },
    {
      kind: "quest",
      doc: {
        id: "q-deep-done",
        n: 1,
        project: "deep",
        title: "Delivered forge",
        goal: "Ship forge",
        state: "delivered",
        round: 1,
        at: ago(1000),
        ended: ago(980),
        built: "Shipped the forged iron rail cleanly.",
      },
    },
    {
      kind: "quest",
      doc: {
        id: "q-hall-ask",
        n: 9,
        project: "hall",
        title: "Shared hall header",
        goal: "Center the shared hall header.",
        state: "asking",
        round: 1,
        at: ago(20),
        plan: { summary: "Center the hall header cleanly.", tests: [], risks: [], assumed: [] },
        built: "Built the centered hall header.",
      },
    },
    { kind: "message", doc: { id: "m-lantern-owner", project: "lantern", from: "you", by: "owner", text: "Owner private lantern phrase velvet-shadow-101.", at: ago(25) } },
    { kind: "message", doc: { id: "m-lantern-god", project: "lantern", from: "god", text: "Header spacing is currently 14px and footer padding is 8px.", at: ago(24) } },
    { kind: "message", doc: { id: "m-lantern-long", project: "lantern", from: "god", text: VERY_LONG_PASSAGE, at: ago(22) } },
    { kind: "message", doc: { id: "m-cinder-1", project: "cinder", from: "god", text: "Cinder workspace stands ready.", at: ago(15) } },
    { kind: "message", doc: { id: "m-quiet-1", project: "quietgod", from: "god", text: "Ready to receive a cites-only note.", at: ago(14) } },
    { kind: "message", doc: { id: "m-hall-owner", project: "hall", from: "you", by: "owner", text: "Review the shared header alignment before shipping.", at: ago(12) } },
    { kind: "message", doc: { id: "m-hall-god", project: "hall", from: "god", text: "The hall header uses **centered silver typography** today.", at: ago(11) } },
    { kind: "message", doc: { id: "m-forge-1", project: "forge", from: "god", text: "First forge message about offline queuing.", at: ago(20) } },
    { kind: "message", doc: { id: "m-forge-2", project: "forge", from: "god", text: "Second forge message about reconnect delivery.", at: ago(18) } },
    ...deepMsgs,
    { kind: "server", doc: { id: "local", ssh: null, on: true, load: { at: ago(0), online: true, cores: 4, load1: 0.2, freeGb: 8, totalGb: 16, diskGb: 50 } } },
    { kind: "settings", doc: { id: "main", rent: { ...rentDefaults } } },
  ]
}

const ichorMain = await startIchor({
  docs: makeMainDocs(),
  sessions: [{ token: GUEST_TOKEN, user: "guest-1", email: "maya@example.com" }],
})
const browser = await startBrowser({ chromeBin })

const started = Date.now()

try {
  await coldCitations(browser, ichorMain)

  // Run independent scenes side by side!
  await Promise.all([
    // =========================================================================
    // SCENE 1: Desktop 1440px — Mouse drag, Keyboard, 3 cites + comments,
    //          Draft reload + chat switch, Server verification, Cites-only labels
    // =========================================================================
    (async () => {
      const page = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true })
      try {
        await page.goto(`${ichorMain.url}/open/${encodeURIComponent(ichorMain.key)}`)
        await page.waitFor(`document.querySelector(".mn-scroll .mn-row")`, "s1 owner ready")
        await page.eval(`location.hash = "#w/lantern/chat"`)
        await page.waitFor(`document.querySelector('.gchat-item[data-msg="m-lantern-god"] .md p')`, "s1 lantern chat loaded")

        // 1a. Real mouse drag on God message: float button must NOT appear while mouse is down, ONLY after mouseup!
        // The message mounts before unread placement and the entrance animation finish.
        // Drag across the rendered glyphs once. A fixed delay can hit a moving message.
        await page.waitFor(`!document.querySelector(".chat[data-placing]") &&
          !document.querySelector(".app > main")?.getAnimations({ subtree: true }).some(a => a.id === "ichor-view-content")`, "s1 chat positioned")
        const { x1, x2, y1, y2, wanted } = await measureDrag(page, '.gchat-item[data-msg="m-lantern-god"] .md p', "Header spacing is currently")
        await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: x1, y: y1 })
        await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: x1, y: y1, button: "left", buttons: 1, clickCount: 1 })
        await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: (x1 + x2) / 2, y: (y1 + y2) / 2, button: "left", buttons: 1 })
        await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x: x2, y: y2, button: "left", buttons: 1 })
        await page.waitFor(`window.getSelection().toString() === ${JSON.stringify(wanted)}`, "s1 drag selected the expected words")
        eq(await page.eval<boolean>(`Boolean(document.querySelector(".cite-float"))`), false, "Cite button must not appear before mouse button is released")
        await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: x2, y: y2, button: "left", buttons: 0, clickCount: 1 })
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "Cite float appeared after mouseup")

        const floatCheck = await page.eval<{ inWindow: boolean; overlaps: boolean; label: string; text: string }>(`(() => {
          const btn = document.querySelector(".cite-float");
          const br = btn.getBoundingClientRect();
          const sel = window.getSelection();
          const sr = sel.getRangeAt(0).getBoundingClientRect();
          const inWindow = br.left >= 0 && br.top >= 0 && br.right <= window.innerWidth && br.bottom <= window.innerHeight;
          const overlaps = !(br.right <= sr.left + 1 || br.left >= sr.right - 1 || br.bottom <= sr.top + 1 || br.top >= sr.bottom - 1);
          return { inWindow, overlaps, label: btn.getAttribute("aria-label") || "", text: sel.toString().trim() };
        })()`)
        need(floatCheck.inWindow, "floating Cite button must stay inside window")
        need(!floatCheck.overlaps, "floating Cite button must never cover selected words")
        need(floatCheck.label.includes("Cite"), `floating Cite button needs descriptive aria-label: ${floatCheck.label}`)
        eq(floatCheck.text, wanted, "desktop drag kept the selected words")

        // Verify dark & light OS preference keep WCAG AA contrast on .cite-float
        for (const theme of ["dark", "light"] as const) {
          await page.setViewport({ width: 1440, height: 900, mobile: false, theme })
          await Bun.sleep(30)
          const fails = await page.eval<{ text: string; ratio: number }[]>(contrastScript(".cite-float"))
          need(fails.length === 0, `cite-float contrast < 4.5 (${theme}): ${JSON.stringify(fails)}`)
        }
        await page.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })

        // 1b. Selection over two messages -> NO Cite button
        await page.eval(`(() => {
          const a = document.querySelector('.gchat-item[data-msg="m-lantern-owner"] .md p').firstChild;
          const b = document.querySelector('.gchat-item[data-msg="m-lantern-god"] .md p').firstChild;
          const r = document.createRange();
          r.setStart(a, 0);
          r.setEnd(b, 10);
          const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
        })()`)
        await Bun.sleep(50)
        eq(await page.eval<boolean>(`Boolean(document.querySelector(".cite-float"))`), false, "selection across two messages must show no Cite")

        // 1c. Selection inside composer textarea -> NO Cite button
        await page.eval(`(() => {
          const ta = document.querySelector(".say textarea");
          ta.focus();
          ta.value = "Draft words inside field";
          ta.setSelectionRange(0, 10);
        })()`)
        await Bun.sleep(50)
        eq(await page.eval<boolean>(`Boolean(document.querySelector(".cite-float"))`), false, "selection inside textarea must show no Cite")
        await page.eval(`(() => {
          const ta = document.querySelector(".say textarea");
          ta.value = "";
          ta.blur();
        })()`)

        // 1d. Select empty slices in both neighboring text nodes, even if controls sit between messages.
        const trimmed = await page.eval<string>(`(() => {
          const source = document.querySelector('.gchat-item[data-msg="m-lantern-god"] .gchat-msg-text[data-cite]');
          const walker = document.createTreeWalker(document.querySelector(".chat"), NodeFilter.SHOW_TEXT);
          walker.currentNode = source;
          const prevNeighbor = walker.previousNode();
          walker.currentNode = source;
          let nextNeighbor;
          do { nextNeighbor = walker.nextNode() } while (nextNeighbor && source.contains(nextNeighbor));
          if (!prevNeighbor || !nextNeighbor) throw Error("Missing neighboring text nodes");
          const r = document.createRange();
          r.setStart(prevNeighbor, prevNeighbor.data.length);
          r.setEnd(nextNeighbor, 0);
          const s = window.getSelection(); s.removeAllRanges(); s.addRange(r);
          return s.toString().trim();
        })()`)
        eq(trimmed, "Header spacing is currently 14px and footer padding is 8px.", "neighbor range includes one message only")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "neighbor empty-space trim shows Cite")

        // Escape closes Cite button
        await page.key("Escape")
        await page.waitFor(`!document.querySelector(".cite-float")`, "Escape closed Cite float")

        // 1e. Cite passage #1 via mouse click -> auto-opens 16px comment field on desktop, announces polite SR text, Enter goes back to textarea!
        await selectSubstring(page, '.gchat-item[data-msg="m-lantern-god"] [data-cite]', "Header spacing is currently 14px")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "float for passage 1")
        const btnPos = await page.eval<{ x: number; y: number }>(`(() => {
          const r = document.querySelector(".cite-float").getBoundingClientRect();
          return { x: Math.round(r.left + r.width / 2), y: Math.round(r.top + r.height / 2) };
        })()`)
        await page.mouseClick(btnPos.x, btnPos.y)
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 1 && document.activeElement?.classList?.contains("cite-note-input")`, "chip 1 added and comment auto-opened")
        const srMsg = await page.eval<string>(`[...document.querySelectorAll('[role="status"][aria-live="polite"]')].map(e => e.textContent).join(" ")`)
        need(srMsg.includes("Cited"), `expected polite SR announcement, got: ${JSON.stringify(srMsg)}`)
        const noteFontSize = await page.eval<number>(`parseFloat(getComputedStyle(document.querySelector(".cite-note-input")).fontSize)`)
        need(noteFontSize >= 16, `comment field font-size must be >=16px, got ${noteFontSize}`)
        await page.type("Bump header to 24px.")
        await page.key("Enter")
        await page.waitFor(`document.activeElement === document.querySelector(".say textarea")`, "Enter in comment returned focus to message textarea")

        // 1f. Citing the SAME passage of the SAME place again opens existing chip instead of adding a duplicate!
        await selectSubstring(page, '.gchat-item[data-msg="m-lantern-god"] [data-cite]', "Header spacing is currently 14px")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "float for duplicate")
        await page.eval(`document.querySelector(".cite-float").click()`)
        await page.waitFor(`document.activeElement?.classList?.contains("cite-note-input")`, "duplicate cite reopened existing comment")
        eq(await page.eval<number>(`document.querySelectorAll(".cite-chip").length`), 1, "duplicate cite must not create a second chip")
        await page.key("Enter")

        // 1g. Cite passage #2 from quest card plan summary using Keyboard (Tab -> Cite, Enter -> cites)
        await selectSubstring(page, '.gchat-qcard[data-quest="q-lantern-ask"] .gchat-qcard-context', "Reduce outer margins on narrow phone screens.")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "float for quest plan")
        await page.key("Tab")
        await page.waitFor(`document.activeElement?.classList?.contains("cite-float")`, "Tab focused floating Cite button")
        await page.key("Enter")
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 2 && document.activeElement?.classList?.contains("cite-note-input")`, "Enter cited quest plan")
        await page.type("Keep 8px outer margin.")
        await page.key("Enter")

        // 1h. Cite passage #3 from delivered quest's `built` (unfold quest card, select, press Q!)
        await page.eval(`document.querySelector('.gchat-qrow[data-quest="q-lantern-done"] .gchat-chev-btn').click()`)
        await page.waitFor(`Boolean(document.querySelector('.gchat-qrow[data-quest="q-lantern-done"] .gchat-qfold-built'))`, "delivered quest unfolded")
        await selectSubstring(page, '.gchat-qrow[data-quest="q-lantern-done"] .gchat-qfold-built', "Updated every border to forged silver.")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "float for built")
        await page.key("q")
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 3 && document.activeElement?.classList?.contains("cite-note-input")`, "Q cited quest built")
        await page.type("Keep silver borders consistent.")
        await page.key("Enter")

        // 1i. Draft persistence: switch chat to Cinder (must have 0 chips), switch back to Lantern (still 3), reload (still 3 with comments!)
        await page.eval(`location.hash = "#w/cinder/chat"`)
        await page.waitFor(`document.querySelector(".gchat-head-title")?.textContent === "Cinder"`, "switched to Cinder")
        eq(await page.eval<number>(`document.querySelectorAll(".cite-chip").length`), 0, "Cinder draft must have 0 chips")

        await page.eval(`location.hash = "#w/lantern/chat"`)
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 3`, "Lantern still has 3 chips after chat switch")
        await page.reload()
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 3`, "Lantern kept all 3 chips across reload", 20_000)
        const notesAfterReload = await page.eval<string[]>(`[...document.querySelectorAll(".cite-chip-note")].map(e => e.textContent.trim())`)
        eq(notesAfterReload.join("|"), "Bump header to 24px.|Keep 8px outer margin.|Keep silver borders consistent.", "comments survived reload")

        // Check Q on roving focused item with NOTHING selected (adds 4th chip, then remove it to keep 3)
        await page.eval(`(() => { window.getSelection()?.removeAllRanges(); document.querySelector('.gchat-item[data-msg="m-lantern-owner"]').focus(); })()`)
        await page.key("q")
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 4`, "Q on focused roving item cited whole item")
        await page.eval(`document.querySelectorAll(".cite-chip-remove")[3].click()`)
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 3`, "removed 4th chip")

        // 1j. Send all 3 passages with their own comments and verify what the server ACTUALLY stored!
        await page.eval(`document.querySelector(".say textarea").focus()`)
        await page.type("Apply all three cited changes.")
        await page.key("Enter")
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 0 && [...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Apply all three cited changes."))`, "3-cite message sent")

        const sentMsgId = await page.eval<string>(`(() => {
          const item = [...document.querySelectorAll(".gchat-item-msg")].find(el => el.textContent.includes("Apply all three cited changes."));
          return item?.getAttribute("data-msg") || "";
        })()`)
        need(sentMsgId.length > 0, "could not find sent 3-cite message id")

        // Verify stored document directly from the server API!
        const storedRes = await fetch(`${ichorMain.url}/api/message/${encodeURIComponent(sentMsgId)}`, {
          headers: { authorization: `Bearer ${ichorMain.key}` },
        })
        need(storedRes.ok, `GET /api/message/${sentMsgId} failed: ${storedRes.status}`)
        const stored = (await storedRes.json()) as Message
        eq(stored.text, "Apply all three cited changes.", "server stored text")
        eq(stored.cites?.length, 3, "server stored 3 cites")
        eq(stored.cites![0]!.message, "m-lantern-god", "cite 1 message pointer")
        eq(stored.cites![0]!.text, "Header spacing is currently 14px", "cite 1 exact passage")
        eq(stored.cites![0]!.note, "Bump header to 24px.", "cite 1 exact comment")
        eq(stored.cites![1]!.quest, "q-lantern-ask", "cite 2 quest pointer")
        eq(stored.cites![1]!.part, "plan", "cite 2 part=plan")
        eq(stored.cites![1]!.text, "Reduce outer margins on narrow phone screens.", "cite 2 exact passage")
        eq(stored.cites![1]!.note, "Keep 8px outer margin.", "cite 2 exact comment")
        eq(stored.cites![2]!.quest, "q-lantern-done", "cite 3 quest pointer")
        eq(stored.cites![2]!.part, "built", "cite 3 part=built")
        eq(stored.cites![2]!.text, "Updated every border to forged silver.", "cite 3 exact passage")
        eq(stored.cites![2]!.note, "Keep silver borders consistent.", "cite 3 exact comment")

        // Verify contrast on sent .cite-card
        const cardFails = await page.eval<{ text: string; ratio: number }[]>(contrastScript(".cite-card"))
        need(cardFails.length === 0, `sent cite-card contrast < 4.5: ${JSON.stringify(cardFails)}`)

        // Screenshot on desktop (showing sent 3-cite message + a composer chip with open comment!)
        if (shotsDir) {
          await selectSubstring(page, '.gchat-item[data-msg="m-lantern-god"] [data-cite]', "footer padding is 8px.")
          await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "float for desktop shot")
          await page.eval(`document.querySelector(".cite-float").click()`)
          await page.waitFor(`document.querySelectorAll(".cite-chip").length === 1`, "chip for desktop shot")
          await page.type("Make footer padding 12px.")
          await page.eval(`(() => { const c = document.querySelector(".chat"); if (c) c.scrollTop = c.scrollHeight; })()`)
          await Bun.sleep(60)
          await page.screenshot(join(shotsDir, "cite-desktop.png"))
          await page.eval(`document.querySelector(".cite-chip-remove").click()`)
        }

        // 1k. Send a cites-only message in Quiet God (no text, no files) -> Gods list & Board open notes show "Cited a passage"
        await page.eval(`location.hash = "#w/quietgod/chat"`)
        await page.waitFor(`document.querySelector('.gchat-item[data-msg="m-quiet-1"]')`, "quietgod chat loaded")
        await selectSubstring(page, '.gchat-item[data-msg="m-quiet-1"] [data-cite]', "Ready to receive a cites-only note.")
        await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "float for cites-only")
        await page.eval(`document.querySelector(".cite-float").click()`)
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 1`, "cites-only chip added")
        eq(await page.eval<boolean>(`document.querySelector(".say .send").disabled`), false, "Send button must be enabled with only cites")
        await page.eval(`document.querySelector(".say .send").click()`)
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 0 && document.querySelectorAll(".cite-card").length >= 1`, "cites-only message sent")
        await page.waitFor(`(() => {
          const godRow = [...document.querySelectorAll('.mn-list[data-list="gods"] .mn-row')].find(r => r.textContent.includes("Quiet God"));
          return godRow?.textContent.includes("Cited a passage");
        })()`, "Gods list shows 'Cited a passage' for cites-only message")
        await page.waitFor(`(() => {
          const note = document.querySelector(".gb-note-text");
          return note?.textContent?.trim() === "Cited a passage";
        })()`, "Board open notes shows 'Cited a passage' instead of 'Attached a file'")
      } finally {
        await page.close()
      }
    })(),

    // =========================================================================
    // SCENE 2: Jumps, Folds, Highlight API, >300 old, Gone & Changed, Fallback
    // =========================================================================
    (async () => {
      const page = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true })
      try {
        await page.goto(`${ichorMain.url}/open/${encodeURIComponent(ichorMain.key)}`)
        await page.waitFor(`document.querySelector(".mn-scroll .mn-row")`, "s2 owner ready")
        await page.eval(`location.hash = "#w/deep/chat"`)
        await page.waitFor(`document.querySelector('.gchat-item[data-msg="m-deep-cite-long"]')`, "s2 deep chat loaded")

        // 2a. Long cite card (>3 lines) has "Show all" button and reveals hidden line 4
        await page.waitFor(`Boolean(document.querySelector('.gchat-item[data-msg="m-deep-cite-long"] .cite-more'))`, "Show all button present on long cite")
        await page.eval(`document.querySelector('.gchat-item[data-msg="m-deep-cite-long"] .cite-more').click()`)
        await page.waitFor(`document.querySelector('.gchat-item[data-msg="m-deep-cite-long"] .cite-card-passage')?.hasAttribute("data-full")`, "Show all expanded cite card")

        // Row 295 is outside the 24 most recent entries. Wait for its cards
        // before checking that the expanded conversation has settled at the end.
        await page.waitFor(`document.querySelectorAll('.gchat-item[data-msg="m-deep-cite-gone"] .cite-card-main').length === 2`, "older citation row mounted")
        await page.waitFor(`(() => {
          const chat = document.querySelector(".chat")
          return chat.scrollHeight - chat.clientHeight - chat.scrollTop <= 2
        })()`, "chat followed expanded citation")

        // 2b. Gone message & changed-words message: NEVER jump (scrollTop unchanged), open full passage with exact plain line
        await page.eval(`document.querySelector('.gchat-item[data-msg="m-deep-cite-gone"]').scrollIntoView({ block: "center" })`)
        await page.waitFor(`(() => {
          const row = document.querySelector('.gchat-item[data-msg="m-deep-cite-gone"]').getBoundingClientRect()
          const chat = document.querySelector(".chat").getBoundingClientRect()
          return !!document.querySelector(".scroller .fresh") && row.top >= chat.top && row.bottom <= chat.bottom
        })()`, "gone citation visible away from the end")
        const beforeGoneScroll = await page.eval<number>(`document.querySelector(".chat").scrollTop`)
        await page.eval(`document.querySelectorAll('.gchat-item[data-msg="m-deep-cite-gone"] .cite-card-main')[0].click()`)
        await page.waitFor(`document.querySelectorAll('.gchat-item[data-msg="m-deep-cite-gone"] .cite-gone-line')[0]?.textContent?.trim() === "This place is gone. This is what was cited."`, "gone message shows inline gone line")
        const afterGoneScroll1 = await page.eval<number>(`document.querySelector(".chat").scrollTop`)
        need(Math.abs(afterGoneScroll1 - beforeGoneScroll) <= 2, `gone message must not empty-jump (moved ${Math.abs(afterGoneScroll1 - beforeGoneScroll)}px)`)

        // Changed words (message exists, words don't) -> also opens inline gone line without jumping!
        await page.eval(`document.querySelectorAll('.gchat-item[data-msg="m-deep-cite-gone"] .cite-card-main')[1].click()`)
        await page.waitFor(`document.querySelectorAll('.gchat-item[data-msg="m-deep-cite-gone"] .cite-gone-line').length === 2`, "changed words shows inline gone line")
        const afterGoneScroll2 = await page.eval<number>(`document.querySelector(".chat").scrollTop`)
        need(Math.abs(afterGoneScroll2 - afterGoneScroll1) <= 2, `changed-words cite must not empty-jump (moved ${Math.abs(afterGoneScroll2 - afterGoneScroll1)}px)`)

        // 2c. Jump to folded long message -> unfolds it and highlights exact words via CSS Custom Highlight API!
        await page.eval(`document.querySelector('.gchat-item[data-msg="m-deep-cite-folded"] .cite-card-main').click()`)
        await page.waitFor(`Boolean(CSS.highlights?.get("ichor-cite")?.size) && document.querySelector('.gchat-item[data-msg="m-deep-folded"]')?.textContent.includes("obsidian-beacon-4242")`, "folded message unfolded and lit via CSS Custom Highlight API")
        const litText1 = await page.eval<string>(`(() => {
          const h = CSS.highlights.get("ichor-cite");
          return [...h].map(r => r.toString()).join(" ");
        })()`)
        need(litText1.includes("obsidian-beacon-4242"), `highlighted text wrong: ${litText1}`)

        // Tapping twice works twice!
        await page.eval(`document.querySelector('.gchat-item[data-msg="m-deep-cite-folded"] .cite-card-main').click()`)
        await Bun.sleep(100)
        await page.waitFor(`Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "tapping cite chip twice lights up again")

        // 2d. Jump to message OLDER than newest 300 (m-deep-005) -> loads older, jumps locally (hash stays #w/deep/chat), lights up exact passage!
        eq(await page.eval<boolean>(`Boolean(document.querySelector('.gchat-item[data-msg="m-deep-005"]'))`), false, "m-deep-005 must not be loaded initially")
        const hashBefore = await page.eval<string>(`location.pathname + location.hash`)
        await page.eval(`document.querySelector('.gchat-item[data-msg="m-deep-cite-old"] .cite-card-main').click()`)
        await page.waitFor(`(() => {
          const target = document.querySelector('.gchat-item[data-msg="m-deep-005"]')
          const ranges = [...(CSS.highlights?.get("ichor-cite") ?? [])]
          return target && ranges.some(r => target.contains(r.startContainer)) &&
            ranges.map(r => r.toString()).join(" ").includes("cobalt-star-7731")
        })()`, "Highlight cobalt-star-7731 in the newly opened message")
        eq(await page.eval<string>(`location.pathname + location.hash`), hashBefore, "local cite jump must keep hash so Back works")

        // 2e. Jump to quest card `built` -> unfolds quest card and lights up exact words!
        await page.eval(`document.querySelector('.gchat-item[data-msg="m-deep-cite-built"] .cite-card-main').click()`)
        await page.waitFor(`(() => {
          const target = document.querySelector('.gchat-qrow[data-quest="q-deep-done"] .gchat-qfold-built')
          const ranges = [...(CSS.highlights?.get("ichor-cite") ?? [])]
          return target && ranges.some(r => target.contains(r.startContainer)) &&
            ranges.map(r => r.toString()).join(" ").includes("Shipped the forged iron rail cleanly.")
        })()`, "Highlight Shipped the forged iron rail cleanly. in the newly opened quest card")

        // 2f. Fallback when CSS Custom Highlight API is missing -> uses data-flash="true" on whole item!
        await page.eval(`(() => { window.__origHighlight = window.Highlight; window.Highlight = undefined; })()`)
        await page.eval(`document.querySelector('.gchat-item[data-msg="m-deep-cite-old"] .cite-card-main').click()`)
        await page.waitFor(`document.querySelector('.gchat-item[data-msg="m-deep-005"]')?.getAttribute("data-flash") === "true"`, "fallback data-flash lit whole item when Highlight API missing")
        await page.eval(`(() => { window.Highlight = window.__origHighlight; })()`)
      } finally {
        await page.close()
      }
    })(),
  ])

  await Promise.all([
    // =========================================================================
    // SCENE 3: Phone 360px & 390px — Touch hold + selection = ONE bar,
    //          no blink on selection change, never covers selection,
    //          iPhone trap, touch multi-cite, 10 chips + small visual viewport
    // =========================================================================
    (async () => {
      const page = await browser.newPage({ width: 390, height: 844, mobile: true, theme: "dark", isolated: true })
      try {
        await page.goto(`${ichorMain.url}/open/${encodeURIComponent(ichorMain.key)}`)
        await page.waitFor(`document.querySelector(".mn-scroll .mn-row")`, "s3 owner ready")
        await page.eval(`location.hash = "#w/lantern/chat"`)
        await page.waitFor(`document.querySelector('.gchat-item[data-msg="m-lantern-god"]')`, "s3 lantern phone loaded")

        for (const [width, height, theme] of [[390, 844, "dark"], [360, 800, "light"]] as const) {
          await page.setViewport({ width, height, mobile: true, theme })
          // A compatibility click after the previous hold can fold the message.
          await page.eval(`document.querySelector('.gchat-item[data-msg="m-lantern-god"] .gchat-fold-btn[aria-expanded="false"]')?.click()`)
          await page.waitFor(`document.querySelector('.gchat-item[data-msg="m-lantern-god"] .md p')`, `message rendered at ${width}px`)

          // Real touch hold on message text + system selection -> ONE bar (.hold-bar), NO .cite-float, Cite beside Reply & Copy >= 48px
          const pt = await page.eval<{ x: number; y: number }>(`(() => {
            const p = document.querySelector('.gchat-item[data-msg="m-lantern-god"] .md p');
            p.scrollIntoView({ block: "center" });
            const r = p.getBoundingClientRect();
            return { x: Math.round(r.left + 20), y: Math.round(r.top + 10) };
          })()`)
          // Chrome's compatibility click on release clears any scripted selection.
          await page.touchHold(pt.x, pt.y, { ms: 500 })
          await selectSubstring(page, '.gchat-item[data-msg="m-lantern-god"] [data-cite]', "Header spacing")
          await page.waitFor(`Boolean(document.querySelector(".hold-bar .hold-btn-cite"))`, `touch HoldBar got Cite at ${width}px`)

          const touchBar = await page.eval<{
            bars: number
            floats: number
            btns: { text: string; h: number }[]
            coversSel: boolean
            overflow: number
          }>(`(() => {
            const bars = document.querySelectorAll(".hold-bar, .cite-touch-bar").length;
            const floats = document.querySelectorAll(".cite-float").length;
            const bar = document.querySelector(".hold-bar");
            const br = bar.getBoundingClientRect();
            const sr = window.getSelection().getRangeAt(0).getBoundingClientRect();
            const coversSel = !(br.top >= sr.bottom - 1 || br.bottom <= sr.top + 1);
            const btns = [...bar.querySelectorAll("button")].map(b => ({ text: b.textContent.trim(), h: Math.round(b.getBoundingClientRect().height) }));
            const overflow = Math.max(document.documentElement.scrollWidth - document.documentElement.clientWidth, document.querySelector(".chat").scrollWidth - document.querySelector(".chat").clientWidth);
            return { bars, floats, btns, coversSel, overflow };
          })()`)
          eq(touchBar.bars, 1, `must be ONE bar at ${width}px`)
          eq(touchBar.floats, 0, `must NOT show floating mouse Cite over system menu on touch at ${width}px`)
          eq(touchBar.btns.map(b => b.text).join(","), "Cite,Reply,Copy", `HoldBar buttons at ${width}px`)
          need(touchBar.btns.every(b => b.h >= 48), `all HoldBar buttons >= 48px at ${width}px: ${JSON.stringify(touchBar.btns)}`)
          need(!touchBar.coversSel, `HoldBar must never cover selection at ${width}px`)
          need(touchBar.overflow <= 0, `horizontal overflow at ${width}px: ${touchBar.overflow}`)

          // Dragging handles / changing selection: install MutationObserver to verify HoldBar NEVER blinks/disappears!
          await page.eval(`(() => {
            window.__barRemoved = 0;
            const host = document.querySelector(".scroller");
            window.__barObs = new MutationObserver(() => {
              if (!document.querySelector(".hold-bar .hold-btn-cite")) window.__barRemoved++;
            });
            window.__barObs.observe(host, { childList: true, subtree: true });
          })()`)
          await selectSubstring(page, '.gchat-item[data-msg="m-lantern-god"] [data-cite]', "Header spacing is currently 14px")
          await Bun.sleep(50)
          await selectSubstring(page, '.gchat-item[data-msg="m-lantern-god"] [data-cite]', "Header spacing is currently 14px and footer")
          await Bun.sleep(50)
          const blinked = await page.eval<number>(`(() => { window.__barObs.disconnect(); return window.__barRemoved; })()`)
          eq(blinked, 0, `HoldBar blinked ${blinked} times while selection changed at ${width}px`)

          // Dismiss before next width check
          await page.key("Escape")
          await page.waitFor(`!document.querySelector(".hold-bar")`, `Escape closed bar at ${width}px`)
        }

        // iPhone trap + multi-cite on touch (at 390px):
        // Touch Cite -> browser drops selection -> lift finger -> STILL cites and does NOT auto-open comment!
        await page.setViewport({ width: 390, height: 844, mobile: true, theme: "dark" })
        await selectSubstring(page, '.gchat-item[data-msg="m-lantern-god"] [data-cite]', "Header spacing is currently 14px")
        await page.waitFor(`Boolean(document.querySelector(".hold-bar .hold-btn-cite"))`, "touch bar for iPhone trap")
        const citeButton = ".hold-bar .hold-btn-cite"
        const citePoint = await touchPoint(page, citeButton, "Cite before selection drops")
        await page.touchStart(citePoint.x, citePoint.y)
        await page.eval(`window.getSelection().removeAllRanges()`)
        await Bun.sleep(30)
        await page.touchEnd()
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 1`, "iPhone dropped-selection trap still cited")
        eq(await page.eval<boolean>(`Boolean(document.querySelector(".cite-note-input"))`), false, "touch cite must NOT auto-open comment field")
        eq(await page.eval<string>(`window.getSelection().toString()`), "", "selection cleared after citing")

        // Cite a 2nd passage right away in a row, AND a very long passage (>2,000 chars) to check `cut` badge!
        const unfold = '.gchat-item[data-msg="m-lantern-long"] .gchat-fold-btn[aria-expanded="false"]'
        if (await page.eval(`Boolean(document.querySelector(${JSON.stringify(unfold)}))`)) {
          await tapVisible(page, unfold, "unfold long message")
        }
        await page.waitFor(`document.querySelector('.gchat-item[data-msg="m-lantern-long"]')?.textContent?.includes("seg339")`, "unfolded long message")
        await selectSubstring(page, '.gchat-item[data-msg="m-lantern-long"] [data-cite]', VERY_LONG_PASSAGE)
        await page.waitFor(`Boolean(document.querySelector(".hold-bar .hold-btn-cite"))`, "touch bar for long passage")
        await tapVisible(page, citeButton, "Cite long passage")
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 2`, "2nd chip added on touch")
        need(await page.eval<boolean>(`Boolean(document.querySelector(".cite-cut-tag"))`), "long >2000 char passage chip must show 'cut'")

        eq(await page.eval(`document.querySelector(".cite-note-input") === null`), true, "second touch Cite stays closed")

        const composer = ".say .write textarea"
        const notes: [string, string] = ["", ""]
        for (const width of [390, 360]) {
          await page.setViewport({ width, height: width === 390 ? 844 : 800, mobile: true, theme: "dark" })
          await tapVisible(page, composer, `focus message at ${width}px`)
          need(await page.eval(`document.activeElement.matches("${composer}")`), "message field starts focused")
          // First transfer focus from the composer, then directly from the other comment.
          for (const index of [0, 1] as const) {
            const chip = `.cite-chip:nth-child(${index + 1})`
            const label = `chip ${index + 1} at ${width}px`
            const text = `Note ${index + 1} at ${width}.`
            await tapVisible(page, chip + " .cite-chip-body", label)
            await page.type(text)
            notes[index] += text
            const input = chip + " .cite-note-input"
            need(await page.eval(`document.activeElement.matches("${input}")`), `${label} focused on first tap`)
            eq(await page.eval(`document.activeElement.value`), notes[index], `${label} accepts immediate typing`)
            eq(await page.eval(`document.querySelector("${composer}").value`), "", `${label} leaves message untouched`)
            eq(await page.eval(`JSON.parse(localStorage.getItem("cites lantern"))[${index}].note`), notes[index], `${label} saved`)
            if (index === 0) {
              if (shotsDir && width === 390) await page.screenshot(join(shotsDir, "cite-phone-390.png"))
              await page.setViewport({ width, height: 360, mobile: true, theme: "dark" })
            }
            await page.waitFor(`(() => {
              const el = document.querySelector("${input}");
              if (!el || document.activeElement !== el) return false;
              const r = el.getBoundingClientRect(), tray = el.closest(".cite-tray").getBoundingClientRect();
              return innerHeight === 360 && tray.height < el.closest(".cite-chip").getBoundingClientRect().height
                && r.top >= Math.max(0, tray.top) - 1 && r.bottom <= Math.min(innerHeight, tray.bottom) + 1
                && r.left >= 0 && r.right <= innerWidth && r.height >= 44 && parseFloat(getComputedStyle(el).fontSize) >= 16
                && document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
            })()`, `${label} focused 16px comment visible above keyboard`)
            need(await page.eval(`[...document.querySelectorAll("${chip} button")].every(b => {
              const r = b.getBoundingClientRect();
              return r.width >= 44 && r.height >= 44;
            })`), `${label} jump, remove and comment targets >=44px`)
            need(await page.eval(`[document.documentElement, ...document.querySelectorAll(".chat, .say, .cite-tray")]
              .every(el => el.scrollWidth <= el.clientWidth)`), `${label} no horizontal overflow`)
            if (shotsDir) await page.screenshot(join(shotsDir, `cite-note-${width}-${index + 1}.png`))
          }
          await tapVisible(page, ".cite-chip[data-editing] .cite-chip-body", `close comment at ${width}px`)
          eq(await page.eval(`document.querySelector(".cite-note-input") === null`), true, "one tap closes comment")
        }

        // Fill up to 10 chips and test small visual viewport (360 x 360 = open phone keyboard!) -> textarea & Send stay visible, 0 overflow!
        await page.eval(`(() => {
          const list = [];
          for (let i = 0; i < 10; i++) {
            list.push({ key: "k" + i, message: "m-lantern-god", project: "lantern", where: "God", text: "Passage number " + (i + 1) + " for keyboard height check.", note: i === 0 ? "First note" : undefined });
          }
          localStorage.setItem("cites lantern", JSON.stringify(list));
        })()`)
        await page.reload()
        await page.setViewport({ width: 360, height: 360, mobile: true, theme: "dark" })
        await page.waitFor(`document.querySelectorAll(".cite-chip").length === 10`, "10 chips loaded at 360x360", 20_000)
        await Bun.sleep(60)

        const kbCheck = await page.eval<{
          trayScrolls: boolean
          taVisible: boolean
          sendVisible: boolean
          overflow: number
        }>(`(() => {
          const tray = document.querySelector(".cite-tray");
          const ta = document.querySelector(".say textarea").getBoundingClientRect();
          const send = document.querySelector(".say .send").getBoundingClientRect();
          const overflow = document.documentElement.scrollWidth - document.documentElement.clientWidth;
          return {
            trayScrolls: tray.scrollHeight > tray.clientHeight,
            taVisible: ta.top >= 0 && ta.bottom <= window.innerHeight + 1 && ta.height >= 40,
            sendVisible: send.top >= 0 && send.bottom <= window.innerHeight + 1 && send.width >= 44 && send.height >= 44,
            overflow,
          };
        })()`)
        need(kbCheck.trayScrolls, "10 chips must scroll inside limited height at 360x360")
        need(kbCheck.taVisible, `textarea must stay visible with 10 chips at 360x360: ${JSON.stringify(kbCheck)}`)
        need(kbCheck.sendVisible, `Send button must stay visible with 10 chips at 360x360: ${JSON.stringify(kbCheck)}`)
        need(kbCheck.overflow <= 0, `no sideways scrolling with 10 chips at 360px: ${kbCheck.overflow}`)

        if (shotsDir) {
          await page.screenshot(join(shotsDir, "cite-phone-360-kb.png"))
        }

        const start = await touchPoint(page, ".cite-chip:first-child .cite-chip-body", "scroll from chip body")
        await page.touchStart(start.x, start.y)
        for (const dy of [12, 28, 48, 68]) await page.touchMove(start.x, start.y - dy)
        await page.touchEnd()
        await page.waitFor(`document.querySelector(".cite-tray").scrollTop > 0`, "finger scrolled citation tray")
        need(await page.eval(`!document.querySelector(".cite-note-input")`), "scrolling a chip must not open it")
      } finally {
        await page.close()
      }
    })(),

    // =========================================================================
    // SCENE 4: Member in a shared God + Cross-God selection isolation
    // =========================================================================
    (async () => {
      const [ownerPage, guestPage] = await Promise.all([
        browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true }),
        browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true }),
      ])
      try {
        await Promise.all([
          (async () => {
            await ownerPage.goto(`${ichorMain.url}/open/${encodeURIComponent(ichorMain.key)}`)
            await ownerPage.waitFor(`document.querySelector(".mn-scroll .mn-row")`, "s4 owner ready")
          })(),
          (async () => {
            await guestPage.setCookie({ name: "ichor", value: GUEST_TOKEN, url: ichorMain.url })
            await guestPage.goto(`${ichorMain.url}/#w/hall/chat`)
            await guestPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-hall-god"]')`, "s4 member shared chat loaded")
          })(),
        ])

        // 4a. Owner selects in Lantern (#w/lantern/chat), then switches to shared Hall (#w/hall/chat) -> nothing from Lantern can be cited into Hall!
        await ownerPage.eval(`location.hash = "#w/lantern/chat"`)
        await ownerPage.waitFor(`document.querySelector('.gchat-item[data-msg="m-lantern-owner"]')`, "s4 owner lantern loaded")
        await selectSubstring(ownerPage, '.gchat-item[data-msg="m-lantern-owner"] [data-cite]', "velvet-shadow-101")
        await ownerPage.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s4 owner selection active in Lantern")

        await ownerPage.eval(`location.hash = "#w/hall/chat"`)
        await ownerPage.waitFor(`document.querySelector(".gchat-head-title")?.textContent === "Design Hall"`, "s4 owner entered Design Hall")
        eq(await ownerPage.eval<boolean>(`Boolean(document.querySelector(".cite-float"))`), false, "Cite float must disappear when switching Gods")
        await ownerPage.key("q")
        await Bun.sleep(60)
        eq(await ownerPage.eval<number>(`document.querySelectorAll(".cite-chip").length`), 0, "Q in Hall must NOT cite Lantern selection")
        const leakedSources = await ownerPage.eval<boolean>(`[...document.querySelectorAll("[data-cite]")].some(el => {
          const s = JSON.parse(el.getAttribute("data-cite") || "{}");
          return s.project !== "hall";
        })`)
        eq(leakedSources, false, "every [data-cite] in Design Hall must belong to Design Hall")

        // 4b. Member cites message + quest title in Design Hall and sends -> both Member and Owner see it live!
        await selectSubstring(guestPage, '.gchat-item[data-msg="m-hall-god"] [data-cite]', "centered silver typography")
        await guestPage.waitFor(`Boolean(document.querySelector(".cite-float"))`, "member float on hall god msg")
        await guestPage.eval(`document.querySelector(".cite-float").click()`)
        await guestPage.waitFor(`document.querySelectorAll(".cite-chip").length === 1`, "member chip 1")
        await guestPage.type("Love the typography.")
        await guestPage.key("Enter")

        await selectSubstring(guestPage, '[data-quest="q-hall-ask"] .gchat-qtitle-text', "Shared hall header")
        await guestPage.waitFor(`Boolean(document.querySelector(".cite-float"))`, "member float on hall quest title")
        await guestPage.eval(`document.querySelector(".cite-float").click()`)
        await guestPage.waitFor(`document.querySelectorAll(".cite-chip").length === 2`, "member chip 2")
        await guestPage.key("Enter")

        await guestPage.type("Looks ready from my side.")
        await guestPage.key("Enter")
        await guestPage.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Looks ready from my side."))`, "member sent shared-God cite message")
        await ownerPage.waitFor(`[...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Looks ready from my side.") && m.querySelectorAll(".cite-card").length === 2)`, "owner saw member cites live")

        // Member taps their own cite card -> lights up exact passage in shared chat!
        await guestPage.eval(`(() => {
          const msg = [...document.querySelectorAll(".gchat-msg")].find(m => m.textContent.includes("Looks ready from my side."));
          msg.querySelector(".cite-card-main").click();
        })()`)
        await guestPage.waitFor(`Boolean(CSS.highlights?.get("ichor-cite")?.size)`, "member cite jump lit up passage")
      } finally {
        await Promise.all([ownerPage.close(), guestPage.close()])
      }
    })(),
  ])

  // =========================================================================
  // SCENE 5: Offline & Reconnect + Edit after Server Refusal (reuses single Ichor server)
  // =========================================================================
  {
    const page = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark", isolated: true })
    try {
      await page.goto(`${ichorMain.url}/open/${encodeURIComponent(ichorMain.key)}`)
      await page.waitFor(`document.querySelector(".mn-scroll .mn-row")`, "s5 owner ready")
      await page.eval(`location.hash = "#w/forge/chat"`)
      await page.waitFor(`document.querySelector('.gchat-item[data-msg="m-forge-2"]')`, "s5 forge chat loaded")

      // Cite a passage with a comment before going offline
      await selectSubstring(page, '.gchat-item[data-msg="m-forge-1"] [data-cite]', "offline queuing")
      await page.waitFor(`Boolean(document.querySelector(".cite-float"))`, "s5 float")
      await page.eval(`document.querySelector(".cite-float").click()`)
      await page.waitFor(`document.querySelectorAll(".cite-chip").length === 1`, "s5 chip added")
      await page.type("Must survive offline.")
      await page.key("Enter")

      // Stop server -> send while offline -> waiting outbox item shows cite!
      await ichorMain.stop()
      await page.waitFor(`document.querySelector(".say .note")?.textContent?.includes("No connection")`, "s5 offline notice")
      await page.type("Sent while disconnected.")
      await page.key("Enter")
      await page.waitFor(`(() => {
        const row = document.querySelector(".gchat-mp[data-offline] .gchat-mp-row:has(.outbox-cite)");
        if (!row?.querySelector(".gchat-mp-status")?.textContent.includes("Waiting for connection")) return false;
        const visible = (selector, text) => {
          const el = row.querySelector(selector);
          if (el?.textContent.trim() !== text || el.scrollWidth > el.clientWidth) return false;
          const r = el.getBoundingClientRect();
          return document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2) === el;
        };
        return visible(".outbox-cite-text", "offline queuing") && visible(".outbox-cite-note", "Must survive offline.");
      })()`, "s5 outbox shows cite offline")
      eq(await page.eval<number>(`document.querySelectorAll(".cite-chip").length`), 0, "composer cites cleared after queuing")

      // Restart server -> outbox drains and message arrives WITH cite + comment!
      await ichorMain.restart()
      await page.waitFor(`!document.querySelector(".gchat-mp-row .outbox-cite") && [...document.querySelectorAll(".gchat-msg")].some(m => m.textContent.includes("Sent while disconnected.") && m.querySelector(".cite-card-note")?.textContent?.includes("Must survive offline."))`, "s5 offline cite delivered after reconnect")

      // Refusal + Edit brings cite chips and comments back!
      await ichorMain.stop()
      await page.waitFor(`document.querySelector(".say .note")?.textContent?.includes("No connection")`, "s5 offline for refusal")
      await page.eval(`(() => {
        localStorage.setItem("ichor.outbox", JSON.stringify([{
          id: "888888888888888888888881",
          person: "owner",
          chat: "forge",
          target: { project: "forge" },
          text: "Refused cite message",
          cites: [{ key: "bad1", message: "missing-msg-404", project: "forge", where: "God", text: "Vanished line", note: "Keep this comment on edit" }],
          at: Date.now(),
        }]));
        window.dispatchEvent(new StorageEvent("storage", { key: "ichor.outbox" }));
      })()`)
      const refusedRow = '.gchat-mp-row[data-message-id="888888888888888888888881"]'
      await page.waitFor(`document.querySelector('${refusedRow} .outbox-cite-text')?.textContent === "Vanished line"`, "s5 seeded bad cite in outbox")
      await ichorMain.restart()
      // Chat keeps transport details private. Verify the exact refusal on the same saved item.
      await page.waitFor(`(() => {
        const row = document.querySelector('${refusedRow}[data-stage="failed"]');
        if (!row?.querySelector(".gchat-mp-status")?.textContent.includes("Failed")) return false;
        const saved = JSON.parse(localStorage.getItem("ichor.outbox") || "[]").find(m => m.id === row.dataset.messageId);
        return row.querySelector(".gchat-mp-reason")?.textContent === "Could not send" && saved?.wrong === "What you cited is not here.";
      })()`, "s5 server refused missing cite")
      await page.eval(`[...document.querySelectorAll('${refusedRow} .gchat-mp-actions button')].find(b => b.textContent.trim() === "Edit").click()`)
      await page.waitFor(`document.querySelectorAll(".cite-chip").length === 1 && document.querySelector(".cite-chip-note")?.textContent?.trim() === "Keep this comment on edit" && document.querySelector(".say textarea").value === "Refused cite message"`, "s5 Edit restored cite chip, comment and text")
    } finally {
      await page.close()
    }
  }

  const sec = ((Date.now() - started) / 1000).toFixed(1)
  console.log(`All cite-page checks passed in ${sec}s (desktop 1440px mouse/keyboard/3 cites+comments/server verify/reload/chat switch/cites-only labels, jumps >300/folded/quest built/Highlight API/twice/fallback/gone/changed, phone 360&390px touch hold+selection one bar/no blink/iPhone trap/10 chips small visual viewport, guest room & owner-chat isolation, offline/reconnect/refusal Edit).${shotsDir ? ` Shots written to ${shotsDir}.` : ""}`)
} finally {
  await Promise.all([browser.close(), ichorMain.close()])
}
