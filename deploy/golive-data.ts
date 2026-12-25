/**
 * Made-up pre-"Go live" quests and real PNG before/after pictures for phone tests,
 * `deploy/tests/golive-card.ts`, and `deploy/golive-shots.ts`.
 * Kept separate from `deploy/made-up.ts` so existing tests that count `made-up.ts` stay untouched.
 * All names, projects, files and addresses are invented.
 */
import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { analyzeChanges } from "../src/touched.ts"
import type { Media, Message, Project, Quest, Task } from "../src/types.ts"
import { project as baseProject } from "./made-up.ts"

export const GOLIVE_BEFORE_ID = "golive_before_png"
export const GOLIVE_AFTER_ID = "golive_after_png"
export const GOLIVE_MISSING_BEFORE_ID = "golive_missing_before_png"
export const GOLIVE_MISSING_AFTER_ID = "golive_missing_after_png"

// --- Minimal pure-TS PNG encoder (zlib stored/deflate + CRC32 + 5x7 pixel font) ---

const CRC_TABLE = (() => {
  const t = new Uint32Array(256)
  for (let i = 0; i < 256; i++) {
    let c = i
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    t[i] = c >>> 0
  }
  return t
})()

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]!) & 0xff]! ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function adler32(buf: Uint8Array): number {
  let a = 1
  let b = 0
  for (let i = 0; i < buf.length; i++) {
    a = (a + buf[i]!) % 65521
    b = (b + a) % 65521
  }
  return ((b << 16) | a) >>> 0
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
  const out = new Uint8Array(12 + data.length)
  const v = new DataView(out.buffer)
  v.setUint32(0, data.length)
  for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
  out.set(data, 8)
  v.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
  return out
}

function encodeRgbPng(w: number, h: number, rgb: Uint8Array): Uint8Array {
  const raw = new Uint8Array((w * 3 + 1) * h)
  for (let y = 0; y < h; y++) {
    raw[y * (w * 3 + 1)] = 0
    raw.set(rgb.subarray(y * w * 3, (y + 1) * w * 3), y * (w * 3 + 1) + 1)
  }
  const deflated = Bun.deflateSync(raw)
  const z = new Uint8Array(2 + deflated.length + 4)
  z[0] = 0x78
  z[1] = 0x9c
  z.set(deflated, 2)
  new DataView(z.buffer).setUint32(2 + deflated.length, adler32(raw))

  const ihdr = new Uint8Array(13)
  const iv = new DataView(ihdr.buffer)
  iv.setUint32(0, w)
  iv.setUint32(4, h)
  ihdr[8] = 8 // bit depth
  ihdr[9] = 2 // RGB
  const sig = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])
  const parts = [sig, pngChunk("IHDR", ihdr), pngChunk("IDAT", z), pngChunk("IEND", new Uint8Array(0))]
  const total = parts.reduce((n, p) => n + p.length, 0)
  const out = new Uint8Array(total)
  let off = 0
  for (const p of parts) {
    out.set(p, off)
    off += p.length
  }
  return out
}

const FONT_5X7: Record<string, readonly string[]> = {
  A: [".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"],
  B: ["####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."],
  E: ["#####", "#....", "#....", "####.", "#....", "#....", "#####"],
  F: ["#####", "#....", "#....", "####.", "#....", "#....", "#...."],
  O: [".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."],
  R: ["####.", "#...#", "#...#", "####.", "#..#.", "#...#", "#...#"],
  S: [".####", "#....", "#....", ".###.", "....#", "....#", "####."],
  T: ["#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."],
  V: ["#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."],
  " ": [".....", ".....", ".....", ".....", ".....", ".....", "....."],
}

function makeReadingBarPng(kind: "before" | "after"): Uint8Array {
  const w = 480
  const h = 300
  const rgb = new Uint8Array(w * h * 3)

  const fillRect = (x0: number, y0: number, rw: number, rh: number, r: number, g: number, b: number) => {
    const x1 = Math.min(w, Math.max(0, x0 + rw))
    const y1 = Math.min(h, Math.max(0, y0 + rh))
    for (let y = Math.max(0, y0); y < y1; y++) {
      for (let x = Math.max(0, x0); x < x1; x++) {
        const i = (y * w + x) * 3
        rgb[i] = r
        rgb[i + 1] = g
        rgb[i + 2] = b
      }
    }
  }

  const drawText = (text: string, x0: number, y0: number, scale: number, r: number, g: number, b: number) => {
    let cx = x0
    for (const ch of text.toUpperCase()) {
      const glyph = FONT_5X7[ch] ?? FONT_5X7[" "]!
      for (let gy = 0; gy < 7; gy++) {
        for (let gx = 0; gx < 5; gx++) {
          if (glyph[gy]![gx] === "#") fillRect(cx + gx * scale, y0 + gy * scale, scale, scale, r, g, b)
        }
      }
      cx += 6 * scale
    }
  }

  // Dark forged reading-page background
  fillRect(0, 0, w, h, 10, 11, 14)
  // Top header bar
  fillRect(0, 0, w, 50, 20, 22, 28)
  fillRect(0, 50, w, 2, 42, 46, 58)
  // Badge text in header ("BEFORE" or "AFTER")
  const badgeColor: [number, number, number] = kind === "before" ? [170, 179, 197] : [255, 85, 101]
  drawText(kind === "before" ? "BEFORE" : "AFTER", 20, 14, 3, ...badgeColor)

  // Mockup article card lines
  fillRect(24, 74, 432, 118, 16, 18, 24)
  fillRect(40, 92, 260, 14, 210, 214, 224)
  fillRect(40, 118, 380, 10, 112, 118, 134)
  fillRect(40, 138, 340, 10, 112, 118, 134)
  fillRect(40, 158, 290, 10, 112, 118, 134)

  // Bottom reading bar: narrow cramped button (before) vs wide clear red Save button (after)
  fillRect(0, 214, w, 86, 15, 17, 23)
  fillRect(0, 214, w, 2, 46, 51, 64)
  if (kind === "before") {
    // Small cramped grey Save button on the far left
    fillRect(24, 242, 92, 32, 44, 48, 60)
    fillRect(24, 242, 92, 2, 94, 102, 120)
    drawText("SAVE", 46, 251, 2, 210, 214, 224)
    // Unused blank space on right with subtle divider
    fillRect(130, 254, 140, 8, 42, 46, 58)
  } else {
    // Full-width clear arterial-red Save button easy to tap on phones
    fillRect(24, 230, 432, 54, 212, 19, 40)
    fillRect(24, 230, 432, 3, 255, 102, 117)
    drawText("SAVE", 204, 246, 3, 255, 255, 255)
  }

  return encodeRgbPng(w, h, rgb)
}

export const goLiveBeforeBytes = makeReadingBarPng("before")
export const goLiveAfterBytes = makeReadingBarPng("after")

export const goLiveMediaBytes: { id: string; bytes: Uint8Array }[] = [
  { id: GOLIVE_BEFORE_ID, bytes: goLiveBeforeBytes },
  { id: GOLIVE_AFTER_ID, bytes: goLiveAfterBytes },
]

export const GOLIVE_NOW = Date.UTC(2026, 11, 25, 18, 0, 0)

export function makeGoLiveProject(id = "lantern"): Project {
  return {
    ...baseProject,
    id,
    name: "Lantern Reading Studio",
    url: "https://example.invalid/atelier-collective/lantern-reading-studio.git",
    live: "https://lantern-studio.example.invalid/health",
    push: "ask",
  }
}

export const goLiveProject: Project = makeGoLiveProject("lantern")

export function makeGoLiveData(opts?: { projectId?: string; now?: number }) {
  const projectId = opts?.projectId ?? "lantern"
  const now = opts?.now ?? GOLIVE_NOW
  const min = (m: number) => now - m * 60_000

  const harmlessCommit = "1111111111111111111111111111111111111111"
  const paymentsCommit = "2222222222222222222222222222222222222222"
  const dataCommit = "3333333333333333333333333333333333333333"
  const unsureCommit = "4444444444444444444444444444444444444444"
  const readingCommit = "5555555555555555555555555555555555555555"
  const longCommit = "6666666666666666666666666666666666666666"
  const missingCommit = "7777777777777777777777777777777777777777"

  const harmlessNotice = analyzeChanges({
    commit: harmlessCommit,
    at: min(2),
    files: [{
      path: "src/web/reading-bar.css",
      status: "M",
      added: [".reading-save { width: 100%; min-height: 54px; }"],
      removed: [".reading-save { width: 92px; min-height: 32px; }"],
    }],
  })

  const paymentsNotice = analyzeChanges({
    commit: paymentsCommit,
    at: min(3),
    files: [
      {
        path: "src/checkout/charge.ts",
        status: "M",
        added: ["const discounted = applyYearlyDiscount(amountCents, 0.15); stripe.charges.create({ amount: discounted })"],
      },
      {
        path: "src/billing/yearly.ts",
        status: "A",
        added: ["export const applyYearlyDiscount = (cents: number, rate: number) => Math.round(cents * (1 - rate))"],
      },
    ],
  })

  const dataNotice = analyzeChanges({
    commit: dataCommit,
    at: min(4),
    files: [{
      path: "db/migrations/014_drop_draft_notes.sql",
      status: "A",
      added: ["DROP TABLE draft_notes;"],
    }],
  })

  const unsureNotice = analyzeChanges({
    commit: unsureCommit,
    at: min(5),
    files: [{
      path: "src/shared/rounding.ts",
      status: "M",
      added: ["export const roundMoney = (v: number) => Math.round(v * 100) / 100"],
      usedBy: ["src/checkout/pay.ts", "tests/rounding.test.ts"],
    }],
  })

  const longNotice = analyzeChanges({
    commit: longCommit,
    at: min(6),
    files: [
      {
        path: "src/billing/superlongunbrokeninvoicinghelperfilename.ts",
        status: "M",
        added: ["export const vatRate = 0.21; stripe.charges.create({ amount: totalCents })"],
      },
      {
        path: "db/migrations/015_receipt_address.sql",
        status: "A",
        added: ["ALTER TABLE receipts ADD COLUMN shipping_label TEXT;"],
      },
    ],
  })

  const missingNotice = analyzeChanges({
    commit: missingCommit,
    at: min(7),
    files: [{
      path: "src/web/banner.css",
      status: "M",
      added: [".banner { padding: 12px; }"],
    }],
  })

  const harmless: Quest = {
    id: "q-golive-harmless",
    n: 71,
    project: projectId,
    title: "Widen the reading bar button",
    goal: "Make the Save button in the reading bar wide and easy to tap on phones.",
    state: "push?",
    round: 1,
    at: min(35),
    commit: harmlessCommit,
    customers: "The Save button in the reading bar is wider and easier to tap on phones.",
    built: "Widened the Save button in the reading bar so it spans the bar on narrow screens.",
    notice: harmlessNotice,
    shots: [
      { id: GOLIVE_BEFORE_ID, what: "Narrow Save button before", by: "judge", pair: "before" },
      { id: GOLIVE_AFTER_ID, what: "Wider Save button after", by: "judge", pair: "after" },
    ],
    evidence: ["Checked the reading bar at 360 px and 390 px; the Save button is 54 px tall with no sideways scroll."],
    events: [
      { at: min(35), what: "posted" },
      { at: min(10), what: "judge" },
      { at: min(2), what: "passed" },
    ],
  }

  const payments: Quest = {
    id: "q-golive-payments",
    n: 72,
    project: projectId,
    title: "Add yearly billing discount at checkout",
    goal: "Apply a 15% discount when a customer chooses yearly billing at checkout.",
    state: "push?",
    round: 1,
    at: min(50),
    commit: paymentsCommit,
    customers: "Customers who pick yearly billing see a 15% discount before paying.",
    built: "Added a 15% yearly discount to checkout totals.",
    notice: paymentsNotice,
    evidence: ["Verified yearly subtotal and checkout receipt math for monthly and yearly plans."],
    events: [
      { at: min(50), what: "posted" },
      { at: min(14), what: "judge" },
      { at: min(3), what: "passed" },
    ],
  }

  const data: Quest = {
    id: "q-golive-data",
    n: 73,
    project: projectId,
    title: "Remove old draft notes table",
    goal: "Drop the retired draft_notes table after moving active notes.",
    state: "push?",
    round: 1,
    at: min(65),
    commit: dataCommit,
    customers: "Customers keep only active reading notes; retired draft rows are permanently removed.",
    built: "Dropped the retired draft_notes table in a new migration.",
    notice: dataNotice,
    evidence: ["Ran the migration on a fresh copy and confirmed active notes remain readable."],
    events: [
      { at: min(65), what: "posted" },
      { at: min(18), what: "judge" },
      { at: min(4), what: "passed" },
    ],
  }

  const unsure: Quest = {
    id: "q-golive-unsure",
    n: 74,
    project: projectId,
    title: "Update shared rounding helper",
    goal: "Keep rounding consistent across summaries and totals.",
    state: "push?",
    round: 1,
    at: min(80),
    commit: unsureCommit,
    customers: "Prices and reading totals round to two decimal places consistently.",
    built: "Updated the shared rounding helper used by summaries and totals.",
    notice: unsureNotice,
    evidence: ["Checked rounding across twenty sample totals."],
    events: [
      { at: min(80), what: "posted" },
      { at: min(20), what: "judge" },
      { at: min(5), what: "passed" },
    ],
  }

  const reading: Quest = {
    id: "q-golive-reading",
    n: 75,
    project: projectId,
    title: "Highlight active chapter in table of contents",
    goal: "Show which chapter is open in the side list.",
    state: "push?",
    round: 1,
    at: min(25),
    commit: readingCommit,
    customers: "Readers see which chapter is currently open in the table of contents.",
    built: "Highlighted the open chapter in the side list.",
    evidence: ["Scrolled through twelve chapters and verified the open row updates."],
    events: [
      { at: min(25), what: "posted" },
      { at: min(8), what: "judge" },
      { at: min(1), what: "passed" },
    ],
  }

  const longWords: Quest = {
    id: "q-golive-long",
    n: 76,
    project: projectId,
    title: "Keep checkout totals, invoice tax previews and saved customer receipt addresses aligned on Superlongunbrokenreadingstudionamephonescreens",
    goal: "Align multi-item bookstore order totals and long receipt identifiers on narrow phone viewports.",
    state: "push?",
    round: 1,
    at: min(95),
    commit: longCommit,
    customers: "Customers reviewing multi-item bookstore orders with Superlongunbrokenreceiptreferenceidentifier0123456789 see every total, tax line and receipt address cleanly.",
    built: "Aligned long order totals, invoice tax previews and saved receipt addresses on narrow screens.",
    notice: longNotice,
    shots: [
      { id: GOLIVE_BEFORE_ID, what: "Crowded narrow order bar before", by: "judge", pair: "before" },
      { id: GOLIVE_AFTER_ID, what: "Aligned full-width order bar after", by: "judge", pair: "after" },
    ],
    evidence: ["Tested long unbroken order identifiers at 360 px and 390 px with zero sideways scroll."],
    events: [
      { at: min(95), what: "posted" },
      { at: min(25), what: "judge" },
      { at: min(6), what: "passed" },
    ],
  }

  const missingShot: Quest = {
    id: "q-golive-missing",
    n: 77,
    project: projectId,
    title: "Adjust banner padding on phone",
    goal: "Tighten banner padding on narrow screens.",
    state: "push?",
    round: 1,
    at: min(40),
    commit: missingCommit,
    customers: "The top banner takes slightly less height on phones.",
    built: "Tightened banner padding.",
    notice: missingNotice,
    shots: [
      { id: GOLIVE_MISSING_BEFORE_ID, what: "Banner before", by: "judge", pair: "before" },
      { id: GOLIVE_MISSING_AFTER_ID, what: "Banner after", by: "judge", pair: "after" },
    ],
    events: [
      { at: min(40), what: "posted" },
      { at: min(7), what: "passed" },
    ],
  }

  const quests: Quest[] = [harmless, payments, data, unsure, reading, longWords]

  const tasks: Task[] = quests.map((q, i) => ({
    id: `t-${q.id}-1`,
    quest: q.id,
    n: 1,
    title: `Build ${q.title.slice(0, 48)}`,
    plain: q.built ?? q.goal,
    brief: q.goal,
    role: "builder",
    after: [],
    state: "done",
    tries: 1,
    run: {
      server: "north",
      thread: `th-gl-${i + 1}`,
      link: `https://t3.example.invalid/gl-${i + 1}`,
      model: "atelier/spark:medium",
      started: min(30 - i),
      ended: min(12 - i),
    },
  }))

  const media: Media[] = [
    { id: GOLIVE_BEFORE_ID, name: "before.png", type: "image/png", size: goLiveBeforeBytes.byteLength, by: "owner", project: projectId, at: min(10) },
    { id: GOLIVE_AFTER_ID, name: "after.png", type: "image/png", size: goLiveAfterBytes.byteLength, by: "owner", project: projectId, at: min(10) },
  ]

  const messages: Message[] = [
    {
      id: `push-${harmless.id}-0-0-gl1`,
      project: projectId,
      from: "god",
      quest: harmless.id,
      text: "The Angel passed Widen the reading bar button.",
      at: min(2),
    },
  ]

  return {
    quests,
    byKey: { harmless, payments, data, unsure, reading, longWords, missingShot },
    tasks,
    media,
    mediaBytes: goLiveMediaBytes,
    messages,
  }
}

/** Writes the made-up before/after PNG files into `ichorHome/media`. */
export function writeGoLiveMedia(ichorHome: string) {
  const dir = join(ichorHome, "media")
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  for (const m of goLiveMediaBytes) writeFileSync(join(dir, m.id), m.bytes)
}
