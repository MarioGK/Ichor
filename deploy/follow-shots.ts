/**
 * Generates visual inspection PNGs at 390 px and 1440 px, dark and light, using deploy/page.ts and invented data:
 * - Actions on a message (desktop hover; phone holding)
 * - Reply line above the writing box
 * - A sent reply with its reply line
 * - Lit-up original message after tapping a reply line (phone & desktop, dark & light)
 * - The "New since your last visit" line with its "To the end" button (phone & desktop, dark & light)
 * - The list of Gods with urgent, working, delivered, and quiet workspaces
 *
 * Usage: bun deploy/follow-shots.ts [folder]
 */
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { defaults as rentDefaults } from "../src/elastic.ts"
import { byKey, leaders, project as sampleProject } from "./made-up.ts"
import { findChromium, startBrowser, startIchor, type SeedDoc } from "./page.ts"

const outDir = resolve(process.argv[2] || join(process.env.HOME || homedir(), "ichor", "shots"))
mkdirSync(outDir, { recursive: true })

const chromeBin = findChromium()
if (!chromeBin) {
  console.error("Chromium not installed; cannot generate follow-shots.")
  process.exit(1)
}

const now = Date.now()
const ago = (min: number) => now - min * 60_000

const docs: SeedDoc[] = [
  { kind: "user", doc: { id: "owner", name: "Nora", email: "nora@example.invalid", role: "owner", at: ago(1000), looked: { "w:lantern": ago(1), "w:bramble": ago(40) } } },
  { kind: "user", doc: { id: "guest-1", name: "Owen", email: "owen@example.invalid", role: "guest", at: ago(900) } },
  // 4 invented workspaces covering urgent, working, delivered, and quiet
  {
    kind: "project",
    doc: {
      ...sampleProject,
      id: "lantern",
      name: "Lantern",
      url: "https://example.invalid/lantern.git",
      live: "https://lantern.example.invalid/health",
      archived: undefined,
    },
  },
  {
    kind: "project",
    doc: {
      ...sampleProject,
      id: "bramble",
      name: "Bramble",
      url: "https://example.invalid/bramble.git",
      live: undefined,
      archived: undefined,
    },
  },
  {
    kind: "project",
    doc: {
      ...sampleProject,
      id: "cinder",
      name: "Cinder Notes",
      url: "https://example.invalid/cinder.git",
      live: undefined,
      archived: undefined,
    },
  },
  {
    kind: "project",
    doc: {
      ...sampleProject,
      id: "quill",
      name: "Quill Book",
      url: "https://example.invalid/quill.git",
      live: undefined,
      archived: undefined,
    },
  },
  {
    kind: "room",
    doc: {
      id: "room-studio",
      name: "Studio Floor",
      owner: "owner",
      members: ["owner", "guest-1"],
      gods: ["lantern", "bramble"],
      at: ago(500),
    },
  },
  ...leaders.slice(0, 2).map(l => ({ kind: "leader", doc: l })),
  // Urgent quest on Lantern
  {
    kind: "quest",
    doc: {
      ...byKey.asking!,
      id: "q-lantern-font",
      n: 4,
      project: "lantern",
      title: "Make the font larger",
      at: ago(45),
      events: [{ at: ago(40), what: "planned" }],
      plan: { summary: "Increase body text to 16 px on phones and tighten card margins.", tests: [], risks: [], assumed: [] },
    },
  },
  // Two working quests on Bramble
  { kind: "quest", doc: { id: "q-bramble-1", n: 1, project: "bramble", title: "Sync offline reading list", goal: "g", state: "working", round: 1, at: ago(30) } },
  { kind: "quest", doc: { id: "q-bramble-2", n: 2, project: "bramble", title: "Add plain-text export", goal: "g", state: "judging", round: 1, at: ago(22) } },
  // Delivered 12 min ago on Cinder Notes
  { kind: "quest", doc: { id: "q-cinder-done", n: 2, project: "cinder", title: "Export plain notes", goal: "g", state: "delivered", round: 1, at: ago(40), ended: ago(12), built: "Added plain-text export." } },
  // Messages in Lantern (showing a normal message, a sent reply with its line, a state line + quest card)
  { kind: "message", doc: { id: "m-l-1", project: "lantern", from: "you", by: "owner", text: "Can we make reading easier on a 390 px phone screen?", at: ago(38) } },
  { kind: "message", doc: { id: "m-l-2", project: "lantern", from: "god", text: "I can raise the body font size and keep every tap target at least 44 px tall.", at: ago(36) } },
  {
    kind: "message",
    doc: {
      id: "m-l-3",
      project: "lantern",
      from: "you",
      by: "owner",
      text: "Yes, do that and keep the blood-red accent subtle.",
      re: { message: "m-l-2", project: "lantern", from: "god", text: "I can raise the body font size and keep every tap target at least 44 px tall." },
      at: ago(34),
      note: "done",
      became: { kind: "quest", quest: "q-lantern-font" },
    },
  },
  { kind: "message", doc: { id: "asking-q-lantern-font-0-0-aaa", project: "lantern", from: "god", quest: "q-lantern-font", text: "Plan for quest 4 is ready.", at: ago(30) } },
  {
    kind: "message",
    doc: {
      id: "m-l-4",
      project: "lantern",
      from: "god",
      text: "The plan for quest 4 is ready whenever you want to give it a Go.",
      re: { quest: "q-lantern-font", project: "lantern", from: "quest", text: "Make the font larger" },
      at: ago(24),
    },
  },
  // Messages for other Gods (Bramble has read history + 14 unread messages so it opens at the blood-red line with "To the end")
  ...Array.from({ length: 6 }, (_, i): SeedDoc => ({
    kind: "message",
    doc: {
      id: `m-bramble-old-${i + 1}`,
      project: "bramble",
      from: i % 2 === 0 ? "you" : "god",
      ...(i % 2 === 0 ? { by: "owner" } : {}),
      text: i === 5
        ? "Offline sync cache looks solid now — I will start on the plain-text exporter next."
        : `Earlier reading note ${i + 1} on offline sync and export layout.`,
      at: ago(50 - i * 2),
    },
  })),
  ...Array.from({ length: 14 }, (_, i): SeedDoc => ({
    kind: "message",
    doc: {
      id: `m-bramble-new-${i + 1}`,
      project: "bramble",
      from: "god",
      text: i === 0
        ? "Two tasks are running on the north server: syncing the offline reading list and wiring plain-text export."
        : i === 13
          ? "Finished the draft export check; waiting for the second build to settle."
          : `Update ${i + 1}: verified offline queue replay and compact export headers across dark and light screens.`,
      at: ago(38 - i * 2),
    },
  })),
  { kind: "message", doc: { id: "m-cinder", project: "cinder", from: "you", by: "owner", text: "Please add plain-text export.", at: ago(25) } },
  { kind: "message", doc: { id: "done-q-cinder-done-0-0-bbb", project: "cinder", from: "god", quest: "q-cinder-done", text: "Delivered Export plain notes.", at: ago(12) } },
  { kind: "message", doc: { id: "m-quill", project: "quill", from: "you", by: "owner", text: "Keep ledger columns aligned to the right.", at: ago(55) } },
  { kind: "message", doc: { id: "m-studio", project: "lantern", room: "room-studio", from: "you", by: "guest-1", text: "Ready to review the spacing notes.", at: ago(9) } },
  { kind: "server", doc: { id: "local", ssh: null, on: true, load: { at: ago(0), online: true, cores: 4, load1: 0.4, freeGb: 8, totalGb: 16, diskGb: 50 } } },
  { kind: "settings", doc: { id: "main", rent: { ...rentDefaults } } },
]

const ichor = await startIchor({ docs, ownerEmail: "nora@example.invalid" })
const browser = await startBrowser({ chromeBin })
const written: string[] = []

try {
  const page = await browser.newPage({ width: 1440, height: 900, mobile: false, theme: "dark" })
  await page.goto(`${ichor.url}/open/${encodeURIComponent(ichor.key)}`)
  await page.waitFor(`document.querySelector(".mn-scroll .mn-row")`, "app ready")
  await page.eval(`location.hash = "#w/lantern/chat"`)
  await page.waitFor(`document.querySelector('.gchat-item[data-msg="m-l-4"]') && document.querySelector(".say textarea")`, "Lantern messages loaded")

  // Start a reply to m-l-2 so the reply line above the composer is visible in every chat screenshot
  await page.eval(`document.querySelector('.gchat-item[data-msg="m-l-2"]').focus()`)
  await page.key("r")
  await page.waitFor(`document.querySelector(".composer-reply")`, "composer reply bar shown")

  // 1 & 2. Desktop 1440px (dark & light): Gods list + sent reply + hovered message with Reply/Copy toolbar + composer reply line
  for (const theme of ["dark", "light"] as const) {
    await page.setViewport({ width: 1440, height: 900, mobile: false, theme })
    await Bun.sleep(100)
    const hoverPos = await page.eval<{ x: number; y: number }>(`(() => {
      const item = document.querySelector('.gchat-item[data-msg="m-l-4"]');
      item.scrollIntoView({ block: "center" });
      const r = item.querySelector(".gchat-msg").getBoundingClientRect();
      return { x: Math.round(r.left + 24), y: Math.round(r.top + 16) };
    })()`)
    await page.mouseMove(hoverPos.x, hoverPos.y)
    await page.waitFor(`document.querySelector('.gchat-item[data-msg="m-l-4"] .msg-actions')`, `desktop hover (${theme})`)
    await Bun.sleep(80)
    const file = join(outDir, `follow-desktop-${theme}.png`)
    await page.screenshot(file)
    written.push(file)
  }

  // 3 & 4. Phone 390px chat (dark & light): sent reply + held message with hold bar + composer reply line
  for (const theme of ["dark", "light"] as const) {
    await page.setViewport({ width: 390, height: 844, mobile: true, theme })
    await page.eval(`location.hash = "#w/lantern/chat"`)
    await page.waitFor(`document.querySelector('.gchat-item[data-msg="m-l-3"]')`, `phone chat (${theme})`)
    await Bun.sleep(100)
    const holdPos = await page.eval<{ x: number; y: number }>(`(() => {
      const item = document.querySelector('.gchat-item[data-msg="m-l-3"]');
      item.scrollIntoView({ block: "center" });
      const r = item.querySelector(".gchat-msg .gchat-msg-body").getBoundingClientRect();
      return { x: Math.round(r.left + 24), y: Math.round(r.top + 14) };
    })()`)
    await page.touchHold(holdPos.x, holdPos.y, { ms: 500 })
    await page.waitFor(`document.querySelector(".hold-bar")`, `phone hold bar (${theme})`)
    await Bun.sleep(80)
    const file = join(outDir, `follow-phone-chat-${theme}.png`)
    await page.screenshot(file)
    written.push(file)
    await page.key("Escape")
    await page.waitFor(`!document.querySelector(".hold-bar")`, "dismiss hold bar")
  }

  // 5 & 6. Lit-up original after jumping via reply line — desktop 1440px (dark & light)
  await page.eval(`document.querySelector(".reply-cancel")?.click()`)
  await page.mouseMove(10, 10)
  for (const theme of ["dark", "light"] as const) {
    await page.setViewport({ width: 1440, height: 900, mobile: false, theme })
    await page.eval(`location.hash = "#w/lantern/chat"`)
    await page.waitFor(`document.querySelector('.gchat-item[data-msg="m-l-3"] .reply-quote-btn')`, `jump desktop ready (${theme})`)
    await Bun.sleep(80)
    const qPos = await page.eval<{ x: number; y: number }>(`(() => {
      const btn = document.querySelector('.gchat-item[data-msg="m-l-3"] .reply-quote-btn');
      btn.scrollIntoView({ block: "center" });
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + 24), y: Math.round(r.top + r.height / 2) };
    })()`)
    await page.mouseClick(qPos.x, qPos.y)
    await page.waitFor(`document.querySelector('.gchat-item[data-item="m-l-2"][data-flash]')`, `desktop lit original (${theme})`)
    await page.mouseMove(10, 10)
    await Bun.sleep(40)
    const file = join(outDir, `follow-jump-desktop-${theme}.png`)
    await page.screenshot(file)
    written.push(file)
  }

  // 7 & 8. Lit-up original after jumping via reply line — phone 390px (dark & light)
  for (const theme of ["dark", "light"] as const) {
    await page.setViewport({ width: 390, height: 844, mobile: true, theme })
    await page.eval(`location.hash = "#w/lantern/chat"`)
    await page.waitFor(`document.querySelector('.gchat-item[data-msg="m-l-3"] .reply-quote-btn')`, `jump phone ready (${theme})`)
    await Bun.sleep(80)
    const qPos = await page.eval<{ x: number; y: number }>(`(() => {
      const btn = document.querySelector('.gchat-item[data-msg="m-l-3"] .reply-quote-btn');
      btn.scrollIntoView({ block: "center" });
      const r = btn.getBoundingClientRect();
      return { x: Math.round(r.left + 24), y: Math.round(r.top + r.height / 2) };
    })()`)
    await page.touchTap(qPos.x, qPos.y)
    await page.waitFor(`document.querySelector('.gchat-item[data-item="m-l-2"][data-flash]')`, `phone lit original (${theme})`)
    await Bun.sleep(40)
    const file = join(outDir, `follow-jump-phone-${theme}.png`)
    await page.screenshot(file)
    written.push(file)
  }

  // 9 & 10. "New since your last visit" line with "To the end" button — desktop 1440px (dark & light)
  await page.setViewport({ width: 1440, height: 900, mobile: false, theme: "dark" })
  await page.eval(`location.hash = "#w/bramble/chat"`)
  await page.waitFor(`document.querySelector(".new-line") && document.querySelector(".fresh")`, "unread line + button ready on desktop")
  for (const theme of ["dark", "light"] as const) {
    await page.setViewport({ width: 1440, height: 900, mobile: false, theme })
    await Bun.sleep(100)
    const file = join(outDir, `follow-unread-desktop-${theme}.png`)
    await page.screenshot(file)
    written.push(file)
  }

  // 11 & 12. "New since your last visit" line with "To the end" button — phone 390px (dark & light)
  for (const theme of ["dark", "light"] as const) {
    await page.setViewport({ width: 390, height: 844, mobile: true, theme })
    await page.waitFor(`document.querySelector(".new-line") && document.querySelector(".fresh")`, `unread line + button on phone (${theme})`)
    await Bun.sleep(100)
    const file = join(outDir, `follow-unread-phone-${theme}.png`)
    await page.screenshot(file)
    written.push(file)
  }

  // 13 & 14. Phone 390px Gods list (dark & light): urgent, working, delivered, quiet
  for (const theme of ["dark", "light"] as const) {
    await page.setViewport({ width: 390, height: 844, mobile: true, theme })
    await page.eval(`location.hash = "#menu"`)
    await page.waitFor(`document.querySelector(".app[data-view=menu]") && document.querySelectorAll(".mn-scroll .mn-row").length >= 4`, `phone gods list (${theme})`)
    await Bun.sleep(100)
    const file = join(outDir, `follow-phone-gods-${theme}.png`)
    await page.screenshot(file)
    written.push(file)
  }

  await page.close()
  for (const f of written) console.log(f)
} finally {
  await browser.close()
  await ichor.close()
}
