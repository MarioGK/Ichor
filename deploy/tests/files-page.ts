/**
 * End-to-end real-browser test for attaching any file in the composer tray (God and Room, owner and guest).
 *
 * - Without `ICHOR_PAGE=1`, prints plainly that the page part was not run and exits 0.
 * - With `ICHOR_PAGE=1`, starts real Ichor (`src/main.ts`) via `startIchor()` with throwaway data
 *   and drives headless Chromium:
 *   - Clip input has no `accept`; several files at once and pasted files (including nameless via `nameFor()`).
 *   - Twelve files at once keeps 10 and names how many were left out; empty and >50 MB files are named and never uploaded.
 *   - Chips show middle-truncated name, plain kind, size, marks (`Not run`, `Macros`) and `odd` sentence,
 *     surviving reload and a round-trip through the outbox (`editQueued`) and back, plus legacy/malformed storage checks.
 *   - A ready non-media file opens from its chip with its code word; sending delivers the message and opens from the message too.
 *   - HTML with a script, SVG with a script, and HTML named `photo.png` never draw `<img>` or run scripts (before or after reload);
 *     `photo.png` shows its `odd` sentence; MZ bytes named `report.pdf` are marked as a program.
 *   - Slow connection shows upload progress while typed text stays; cut connection fails and "Try again" retries from memory.
 *   - Guest in their room has the same attaching, viewing, safety and sending flow.
 *   - At 360px and 390px (touch, plus short keyboard-open height) and 1440px, dark and light:
 *     no horizontal page scroll, every tappable button >= 44px, 200-char name and 10 chips fit cleanly.
 *   - With `ICHOR_SHOTS=1`, saves dark & light screenshots at 390px and 1440px into `$HOME/ichor/shots/`.
 */
import { closeSync, copyFileSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { deflateRawSync } from "node:zlib"
import { ATTACHMENT_MAX_BYTES } from "../../src/limits.ts"
import { tooLargeMessage } from "../../src/web/upload-limits.ts"
import { findChromium, launchPage, startIchor, type IchorServer, type Page } from "../page-kit.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

if (process.env.ICHOR_PAGE !== "1") {
  console.log("Page checks in deploy/tests/files-page.ts were not run (set ICHOR_PAGE=1 to run browser checks). 0 checks ran.")
  process.exit(0)
}

function locateChromium(): string | undefined {
  const fromKit = findChromium()
  if (fromKit) return fromKit
  if (existsSync("/nix/store")) {
    try {
      const dirs = readdirSync("/nix/store")
        .filter(d => d.includes("-chromium-"))
        .sort()
      for (let i = dirs.length - 1; i >= 0; i--) {
        const bin = join("/nix/store", dirs[i]!, "bin", "chromium")
        if (existsSync(bin)) return bin
      }
    } catch {}
  }
  return undefined
}

const chromeBin = locateChromium()
if (!chromeBin) {
  console.error("Cannot run deploy/tests/files-page.ts: no Chromium browser was found (checked ICHOR_CHROME, Playwright, and /nix/store).")
  process.exit(1)
}

const SAMPLES_DIR = join(import.meta.dir, "samples", "files")
const shotsDir = process.env.ICHOR_SHOTS
  ? (process.env.ICHOR_SHOTS === "1" ? join(homedir(), "ichor", "shots") : resolve(process.env.ICHOR_SHOTS))
  : undefined
if (shotsDir) mkdirSync(shotsDir, { recursive: true })

const enc = new TextEncoder()

/** Minimal ZIP builder for macro.docm sample. */
function buildZip(entries: { name: string; data: Uint8Array }[]): Uint8Array {
  const locals: Uint8Array[] = []
  const cds: Uint8Array[] = []
  let offset = 0
  for (const e of entries) {
    const nameBytes = enc.encode(e.name)
    const comp = new Uint8Array(deflateRawSync(e.data))
    const crc = (Bun.hash.crc32(e.data) >>> 0)
    const local = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, 8, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, comp.length, true)
    lv.setUint32(22, e.data.length, true)
    lv.setUint16(26, nameBytes.length, true)
    local.set(nameBytes, 30)
    locals.push(local, comp)

    const cd = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, (3 << 8) | 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 8, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, comp.length, true)
    cv.setUint32(24, e.data.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(38, 0o100644 << 16, true)
    cv.setUint32(42, offset, true)
    cd.set(nameBytes, 46)
    cds.push(cd)
    offset += local.length + comp.length
  }
  const cdOffset = offset
  let cdSize = 0
  for (const p of cds) cdSize += p.length
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, cdOffset, true)

  const out = new Uint8Array(offset + cdSize + eocd.length)
  let pos = 0
  for (const p of [...locals, ...cds, eocd]) { out.set(p, pos); pos += p.length }
  return out
}

const PNG_BYTES = new Uint8Array(
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64"),
)
const MZ_BYTES = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, ...enc.encode("FAKE-MZ-PROGRAM-BYTES")])
const DOCM_BYTES = buildZip([
  {
    name: "[Content_Types].xml",
    data: enc.encode('<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>'),
  },
  {
    name: "word/document.xml",
    data: enc.encode('<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Macro document code word: CRIMSON-MACRO-31</w:t></w:r></w:p></w:body></w:document>'),
  },
  {
    name: "word/vbaProject.bin",
    data: enc.encode("FAKE-VBA-PROJECT-BYTES"),
  },
])
const EVIL_HTML_BYTES = enc.encode(
  `<!doctype html><html><head><title>PWNED</title></head><body><script>window.__chipXss = "HTML_SCRIPT"; document.title = "PWNED";</script><img src=x onerror="window.__chipXss='HTML_IMG'"><p>HTML-CHIP-CODE-11</p></body></html>`,
)
const EVIL_SVG_BYTES = enc.encode(
  `<svg xmlns="http://www.w3.org/2000/svg" onload="window.__chipXss='SVG_ONLOAD'"><script>window.__chipXss='SVG_SCRIPT';</script><text>SVG-CHIP-CODE-22</text></svg>`,
)
const FAKE_PNG_HTML_BYTES = enc.encode(
  `<!doctype html><html><body><script>window.__chipXss = "FAKE_PNG_HTML";</script><p>FAKE-PNG-CHIP-33</p></body></html>`,
)

const LONG_NAME_200 = `${"quarterly_design_review_".repeat(8)}XYZ.docx`
need(LONG_NAME_200.length === 200, `Unexpected long name length: ${LONG_NAME_200.length}`)

const tmpFiles = mkdtempSync(join(tmpdir(), "ichor-files-page-"))
const fBrief = join(SAMPLES_DIR, "brief.docx")
const fZip = join(SAMPLES_DIR, "bundle.zip")
const fCalc = join(SAMPLES_DIR, "calc.ts")
const fCsv = join(SAMPLES_DIR, "orders.csv")
const fRealPng = join(tmpFiles, "real.png")
const fEvilHtml = join(tmpFiles, "evil.html")
const fEvilSvg = join(tmpFiles, "evil.svg")
const fFakePng = join(tmpFiles, "photo.png")
const fFakePdfProgram = join(tmpFiles, "report.pdf")
const fMacroDocm = join(tmpFiles, "macro.docm")
function writeSparseFile(path: string, size: number, head?: Uint8Array): void {
  const fd = openSync(path, "w")
  try {
    if (head?.length) writeSync(fd, head, 0, head.length, 0)
    ftruncateSync(fd, size)
  } finally {
    closeSync(fd)
  }
}

const MP4_HEAD = new Uint8Array([
  0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70,
  0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00,
  0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32,
])
const JPEG_HEAD = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])

const fSlowPayload = join(tmpFiles, "release-notes.txt")
const fLongDocx = join(tmpFiles, LONG_NAME_200)
const fTooBigBin = join(tmpFiles, "too-big.bin")
const fTooBigPhoto = join(tmpFiles, "too-big-photo.jpg")
const fTooBigVideo = join(tmpFiles, "too-big-video.mp4")
const fExact500 = join(tmpFiles, "exact-500mb.bin")
const batchFiles: string[] = [fLongDocx]

writeFileSync(fRealPng, PNG_BYTES)
writeFileSync(fEvilHtml, EVIL_HTML_BYTES)
writeFileSync(fEvilSvg, EVIL_SVG_BYTES)
writeFileSync(fFakePng, FAKE_PNG_HTML_BYTES)
writeFileSync(fFakePdfProgram, MZ_BYTES)
writeFileSync(fMacroDocm, DOCM_BYTES)
writeFileSync(fSlowPayload, "SLOW-UPLOAD-PAYLOAD-LINE\n".repeat(48_000)) // ~1.2 MB
writeSparseFile(fTooBigBin, ATTACHMENT_MAX_BYTES + 1)
writeSparseFile(fTooBigPhoto, ATTACHMENT_MAX_BYTES + 1, JPEG_HEAD)
writeSparseFile(fTooBigVideo, ATTACHMENT_MAX_BYTES + 1, MP4_HEAD)
writeSparseFile(fExact500, ATTACHMENT_MAX_BYTES)
copyFileSync(fBrief, fLongDocx)
for (let i = 2; i <= 12; i++) {
  const p = join(tmpFiles, `batch-${String(i).padStart(2, "0")}.txt`)
  writeFileSync(p, `Batch file ${i} content\n`)
  batchFiles.push(p)
}

let checks = 0
const check = (ok: unknown, what: string) => { need(ok, what); checks++ }

const GUEST_TOKEN = "guest-session-token-files-page-000000000001"
const GUEST_COOKIE = `ichor=${GUEST_TOKEN}`

type ChipSnap = {
  name: string
  kind: string
  size: string
  state: string
  prog: string
  odd: string
  error: string
  marks: string[]
  hasImg: boolean
  imgLoaded: boolean
  hasRetry: boolean
  hasOpen: boolean
  mediaId: string
}

async function readChips(p: Page): Promise<ChipSnap[]> {
  return await p.eval<ChipSnap[]>(`(() => [...document.querySelectorAll('.tray li.chip')].map(li => {
    const img = li.querySelector('img');
    return {
      name: li.querySelector('b')?.textContent || '',
      kind: li.querySelector('.chip-kind')?.textContent?.trim() || '',
      size: li.querySelector('.chip-size')?.textContent?.trim() || '',
      state: li.getAttribute('data-state') || '',
      prog: li.querySelector('.chip-prog')?.textContent?.trim() || '',
      odd: li.querySelector('.chip-odd')?.textContent?.trim() || '',
      error: li.querySelector('.chip-error')?.textContent?.trim() || '',
      marks: [...li.querySelectorAll('.chip-mark')].map(m => m.getAttribute('data-mark') || ''),
      hasImg: !!img,
      imgLoaded: !!img && img.complete && img.naturalWidth > 0,
      hasRetry: !!li.querySelector('.chip-retry'),
      hasOpen: !!li.querySelector('.chip-open'),
      mediaId: li.getAttribute('data-media-id') || '',
    };
  }))()`)
}

async function clearTray(p: Page) {
  await p.eval(`(() => {
    for (const btn of [...document.querySelectorAll('.tray .chip-remove')]) btn.click();
  })()`)
  await p.waitFor(`document.querySelectorAll('.tray li').length === 0`, { timeout: 6_000, label: "tray cleared" })
}

async function setViewportAndWait(p: Page, vp: { width: number; height: number; scale?: number; mobile?: boolean; touch?: boolean }) {
  await p.setViewport(vp)
  await p.waitFor(`window.innerWidth === ${vp.width} && window.innerHeight === ${vp.height}`, { timeout: 4_000, label: `viewport ${vp.width}x${vp.height}` })
}

async function openChipByName(p: Page, name: string, useTouch = false) {
  const pt = await p.eval<{ x: number; y: number } | null>(`(async () => {
    const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === ${JSON.stringify(name)});
    const btn = li?.querySelector('.chip-open');
    if (!btn) return null;
    btn.scrollIntoView({ block: 'center', inline: 'nearest' });
    // Let the tray settle after resizing from the short keyboard viewport before taking touch coordinates.
    if (${useTouch}) await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`)
  need(pt, `Openable chip button not found for ${name}`)
  if (useTouch) {
    await p.tap(pt)
  } else {
    await p.eval(`(() => {
      const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === ${JSON.stringify(name)});
      li?.querySelector('.chip-open')?.click();
    })()`)
  }
  await p.waitFor(`!!document.querySelector('[role="dialog"].vf-sheet')`, { timeout: 10_000, label: `viewer opened from chip ${name}` })
}

async function closeViewer(p: Page) {
  await p.eval(`document.querySelector('[role="dialog"].vf-sheet .vf-close')?.click()`)
  await p.waitFor(`!document.querySelector('[role="dialog"].vf-sheet')`, { timeout: 6_000, label: "viewer closed" })
}

async function switchTheme(p: Page, theme: "dark" | "light") {
  await p.setTheme(theme)
  await p.waitFor(`matchMedia('(prefers-color-scheme: ${theme})').matches`, { timeout: 4_000, label: `theme ${theme}` })
}

async function setTextarea(p: Page, value: string) {
  await p.eval(`(() => {
    const ta = document.querySelector('.say textarea');
    if (!ta) throw new Error('Composer textarea not found');
    ta.focus();
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set;
    setter.call(ta, ${JSON.stringify(value)});
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  })()`)
  await p.waitFor(`document.querySelector('.say textarea')?.value === ${JSON.stringify(value)}`, { timeout: 4_000, label: "textarea updated" })
}

const now = Date.now()
let ichor: IchorServer | undefined
let page: Page | undefined
let guestPage: Page | undefined

const tStart = Date.now()

try {
  ichor = await startIchor({
    env: { ICHOR_OWNER: "owner@example.com" },
    beforeStart(_ichorHome, ts) {
      ts.seedSession({ token: GUEST_TOKEN, user: "guest-1", email: "guest@example.com", via: "ts", until: Date.now() + 86_400_000 })
    },
    docs: [
      {
        kind: "user",
        id: "guest-1",
        doc: { id: "guest-1", name: "Guest", email: "guest@example.com", role: "guest", at: now - 60_000 },
      },
      {
        kind: "project",
        id: "p1",
        doc: {
          id: "p1",
          name: "Forge",
          url: "https://example.invalid/forge.git",
          branch: "main",
          rule: "any",
          servers: [],
          push: "alone",
          models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
        },
      },
      // The old room carries members into its matching God. Keep the owner's draft in a private workspace.
      {
        kind: "project",
        id: "hall",
        doc: {
          id: "hall",
          name: "Hall",
          url: "https://example.invalid/hall.git",
          branch: "main",
          rule: "any",
          servers: [],
          push: "alone",
          models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" },
        },
      },
      {
        kind: "room",
        id: "r1",
        doc: {
          id: "r1",
          name: "Hall",
          owner: "owner",
          members: ["owner", "guest-1"],
          gods: ["hall"],
          at: now - 60_000,
        },
      },
    ],
  })

  const countMediaByName = (name: string): number =>
    ichor!.ts.docs<{ name?: string }>("media").filter(m => m.name === name).length

  try {
    page = await launchPage({ chromeBin, viewport: { width: 1440, height: 900, scale: 1 }, theme: "dark" })
  } catch (err) {
    console.error(`Cannot run deploy/tests/files-page.ts: Chromium failed to start (${err instanceof Error ? err.message : String(err)}).`)
    process.exit(1)
  }

  await ichor.signIn(page, "w/p1/chat")
  await page.waitFor(`!!document.querySelector('.say input[type="file"]') && !!document.querySelector('.say textarea')`, {
    timeout: 12_000,
    label: "God composer mounted",
  })

  // ---------------------------------------------------------------------------
  // 1. Clip input has no `accept`, several files at once, pasted files (+ nameless via nameFor), open from chip
  // ---------------------------------------------------------------------------
  const inputAttrs = await page.eval<{ hasAccept: boolean; multiple: boolean }>(`(() => {
    const inp = document.querySelector('.say input[type="file"]');
    return { hasAccept: inp.hasAttribute('accept'), multiple: !!inp.multiple };
  })()`)
  check(!inputAttrs.hasAccept && inputAttrs.multiple, `Clip input must allow multiple files with no accept attribute: ${JSON.stringify(inputAttrs)}`)

  await page.chooseFiles('.say input[type="file"]', [fBrief, fZip, fRealPng])
  await page.waitFor(
    `document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 3`,
    { timeout: 10_000, label: "3 files uploaded at once" },
  )
  const batch1 = await readChips(page)
  const byName1 = new Map(batch1.map(c => [c.name, c]))
  check(byName1.get("brief.docx")?.kind === "Word" && /\d+\s*(B|KB|MB)/.test(byName1.get("brief.docx")?.size ?? "") && !byName1.get("brief.docx")?.hasImg, `brief.docx chip wrong: ${JSON.stringify(byName1.get("brief.docx"))}`)
  check(byName1.get("bundle.zip")?.kind === "Zip" && /\d+\s*(B|KB|MB)/.test(byName1.get("bundle.zip")?.size ?? "") && !byName1.get("bundle.zip")?.hasImg, `bundle.zip chip wrong: ${JSON.stringify(byName1.get("bundle.zip"))}`)
  check(byName1.get("real.png")?.kind === "Picture" && byName1.get("real.png")?.hasImg && !byName1.get("real.png")?.hasOpen, `real.png chip wrong: ${JSON.stringify(byName1.get("real.png"))}`)

  // Paste two files: one named (calc.ts) and one nameless CSV (gets pasted.csv via nameFor())
  const calcText = readFileSync(fCalc, "utf8")
  const csvText = readFileSync(fCsv, "utf8")
  await page.eval(`(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([${JSON.stringify(calcText)}], "calc.ts", { type: "text/typescript" }));
    dt.items.add(new File([${JSON.stringify(csvText)}], "", { type: "text/csv" }));
    const ev = new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true });
    window.dispatchEvent(ev);
  })()`)
  await page.waitFor(
    `document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 5`,
    { timeout: 10_000, label: "pasted files uploaded" },
  )
  const batch2 = await readChips(page)
  const byName2 = new Map(batch2.map(c => [c.name, c]))
  check(byName2.get("calc.ts")?.kind === "Code" && byName2.get("calc.ts")?.hasOpen, `Pasted calc.ts chip wrong: ${JSON.stringify(byName2.get("calc.ts"))}`)
  check(byName2.get("pasted.csv")?.kind === "Table" && byName2.get("pasted.csv")?.hasOpen, `Nameless pasted CSV should become pasted.csv (Table): ${JSON.stringify(batch2)}`)

  // Open code words directly from chips before sending
  await openChipByName(page, "brief.docx")
  await page.waitFor(`(document.querySelector('[role="dialog"].vf-sheet')?.textContent || '').includes('AMBER-LANTERN-41')`, { timeout: 8_000, label: "brief.docx code word from chip" })
  check(true, "brief.docx opened from chip with AMBER-LANTERN-41")
  await closeViewer(page)

  await openChipByName(page, "calc.ts")
  await page.waitFor(`(document.querySelector('[role="dialog"].vf-sheet')?.textContent || '').includes('COPPER-PRISM-65')`, { timeout: 8_000, label: "calc.ts code word from chip" })
  check(true, "calc.ts opened from chip with COPPER-PRISM-65")
  await closeViewer(page)

  // ---------------------------------------------------------------------------
  // 2. Empty file and >500 MB (524288001 bytes) files (bin, photo, video) are refused before network
  // ---------------------------------------------------------------------------
  const exactMsg = tooLargeMessage(ATTACHMENT_MAX_BYTES, "video/mp4", "exact.mp4")
  const overOneMsg = tooLargeMessage(ATTACHMENT_MAX_BYTES + 1, "video/mp4", "over.mp4")
  check(exactMsg.includes("500 MB") && !exactMsg.includes("500.1 MB"), `tooLargeMessage(500 MiB) unexpected: ${exactMsg}`)
  check(overOneMsg.includes("500.1 MB") && overOneMsg.includes("500 MB"), `tooLargeMessage(500 MiB + 1) must round up unambiguously: ${overOneMsg}`)

  const mediaReqsBeforeRefusal = await page.eval<number>(`performance.getEntriesByType("resource").filter(r => r.name.includes("/media")).length`)
  await page.chooseFiles('.say input[type="file"]', [fTooBigBin, fTooBigPhoto, fTooBigVideo])
  await page.waitFor(`(() => {
    const note = document.querySelector('.say .note')?.textContent || '';
    return note.includes('too-big.bin') && note.includes('too-big-photo.jpg') && note.includes('too-big-video.mp4');
  })()`, { timeout: 6_000, label: ">500 MB refusal note for bin, photo, and video" })
  await page.eval(`(() => {
    const dt = new DataTransfer();
    dt.items.add(new File([], "empty.txt", { type: "text/plain" }));
    window.dispatchEvent(new DragEvent("drop", { dataTransfer: dt, bubbles: true, cancelable: true }));
  })()`)
  await page.waitFor(`(document.querySelector('.say .note')?.textContent || '').includes('empty.txt')`, { timeout: 6_000, label: "empty refusal note" })
  const refusalNote = await page.eval<string>(`document.querySelector('.say .note')?.textContent || ''`)
  const mediaReqsAfterRefusal = await page.eval<number>(`performance.getEntriesByType("resource").filter(r => r.name.includes("/media")).length`)
  check(refusalNote.includes("500 MB") && /empty/i.test(refusalNote), `Refusal note missing 500 MB or empty reason: ${refusalNote}`)
  check(mediaReqsAfterRefusal === mediaReqsBeforeRefusal, `>500 MB refusal must send 0 /media requests (${mediaReqsBeforeRefusal} -> ${mediaReqsAfterRefusal})`)
  check((await readChips(page)).length === 5, "Refused files must not be added to tray")
  check(
    countMediaByName("empty.txt") === 0
    && countMediaByName("too-big.bin") === 0
    && countMediaByName("too-big-photo.jpg") === 0
    && countMediaByName("too-big-video.mp4") === 0,
    "Refused empty and >500 MB files must never be uploaded",
  )

  // ---------------------------------------------------------------------------
  // 2b. Exact 500 MB (524288000 bytes): quota 429 open_limit, rate-limit 429 auto-wait, resume, cancel, draft preserved
  // ---------------------------------------------------------------------------
  await setTextarea(page, "Keep my draft across 500 MB recovery")
  await page.eval(`(() => {
    const origFetch = window.fetch.bind(window);
    window.__q162 = { origFetch, begins: 0, deletes: 0, puts: 0, phase: 'open_limit' };
    window.fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : (input instanceof Request ? input.url : String(input));
      const method = (init && init.method) || (input instanceof Request ? input.method : 'GET');
      if (url.includes('/media/up')) {
        if (method === 'POST' && !url.includes('/media/up/')) {
          window.__q162.begins++;
          if (window.__q162.phase === 'open_limit') {
            return new Response(
              JSON.stringify({ code: 'open_limit', wrong: 'Too many uploads are still open. Wait for them to finish or cancel one.' }),
              { status: 429, headers: { 'content-type': 'application/json', 'retry-after': '5' } },
            );
          }
          return new Response(
            JSON.stringify({ key: 'exact500key', at: 0, size: 524288000, part: 2097152 }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (method === 'GET' && url.includes('/media/up/exact500key')) {
          return new Response(
            JSON.stringify({ key: 'exact500key', at: 0 }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (method === 'DELETE' && url.includes('/media/up/exact500key')) {
          window.__q162.deletes++;
          return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
      }
      return origFetch(input, init);
    };
  })()`)

  await page.chooseFiles('.say input[type="file"]', [fExact500])
  await page.waitFor(`(() => {
    const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === 'exact-500mb.bin');
    return !!li && li.getAttribute('data-wrong') === 'true' && !!li.querySelector('.chip-retry');
  })()`, { timeout: 10_000, label: "exact 500 MB open_limit error chip with Try again" })
  const quotaErr = await page.eval<{ error: string; begins: number; draft: string }>(`(() => {
    const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === 'exact-500mb.bin');
    return {
      error: li?.querySelector('.chip-error')?.textContent?.trim() || '',
      begins: window.__q162.begins,
      draft: document.querySelector('.say textarea')?.value || '',
    };
  })()`)
  check(
    quotaErr.begins === 1 && /open|wait|cancel/i.test(quotaErr.error) && quotaErr.draft === "Keep my draft across 500 MB recovery",
    `Exact 500 MB open_limit quota error wrong: ${JSON.stringify(quotaErr)}`,
  )

  // Check error recovery layout at 360px, 390px (touch) and 1440px (plus short keyboard height)
  for (const vp of [
    { name: "360px-err", width: 360, height: 800, scale: 2, mobile: true, touch: true },
    { name: "390px-err", width: 390, height: 844, scale: 2, mobile: true, touch: true },
    { name: "360x340-err", width: 360, height: 340, scale: 2, mobile: true, touch: true },
    { name: "1440px-err", width: 1440, height: 900, scale: 1, mobile: false, touch: false },
  ]) {
    await setViewportAndWait(page, vp)
    const errGeom = await page.eval<{ overflow: boolean; retryH: number; removeH: number; taFont: number }>(`(() => {
      const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === 'exact-500mb.bin');
      const retry = li?.querySelector('.chip-retry')?.getBoundingClientRect();
      const rem = li?.querySelector('.chip-remove')?.getBoundingClientRect();
      const ta = document.querySelector('.say textarea');
      return {
        overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
        retryH: Math.round((retry?.height ?? 0) * 10) / 10,
        removeH: Math.round((rem?.height ?? 0) * 10) / 10,
        taFont: ta ? parseFloat(getComputedStyle(ta).fontSize) : 0,
      };
    })()`)
    check(!errGeom.overflow && errGeom.retryH >= 43.5 && errGeom.removeH >= 43.5, `${vp.name}: error recovery geometry failed: ${JSON.stringify(errGeom)}`)
    if (vp.mobile) check(errGeom.taFont >= 16, `${vp.name}: textarea font ${errGeom.taFont}px < 16px`)
  }
  await setViewportAndWait(page, { width: 1440, height: 900, scale: 1, mobile: false, touch: false })

  // Switch mock to allow begin, return rate-limit 429 on first PUT (must auto-wait), then hold second PUT so we can cancel.
  await page.eval(`(() => {
    window.__q162.phase = 'rate_limit';
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    window.__q162.origOpen = origOpen;
    window.__q162.origSend = origSend;
    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
      this.__q162Put = method === 'PUT' && typeof url === 'string' && url.includes('/media/up/exact500key');
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function(body) {
      if (this.__q162Put) {
        window.__q162.puts++;
        if (window.__q162.puts === 1) {
          this.getResponseHeader = name => name.toLowerCase() === 'retry-after' ? '1' : null;
          Object.defineProperty(this, 'status', { value: 429 });
          Object.defineProperty(this, 'responseText', { value: JSON.stringify({ wrong: 'That was too much at once. Wait a moment.' }) });
          setTimeout(() => this.onload && this.onload(new ProgressEvent('load')), 20);
          return;
        }
        // Hold second PUT open so the UI shows active progress until user cancels.
        setTimeout(() => {
          if (this.upload && this.upload.onprogress) {
            this.upload.onprogress({ loaded: 1024 * 1024, total: 2 * 1024 * 1024 });
          }
        }, 20);
        return;
      }
      return origSend.call(this, body);
    };
  })()`)

  await page.eval(`(() => {
    const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === 'exact-500mb.bin');
    li?.querySelector('.chip-retry')?.click();
  })()`)
  await page.waitFor(`(() => {
    const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === 'exact-500mb.bin');
    return !!li && li.getAttribute('data-wait') === 'true' && !li.hasAttribute('data-wrong');
  })()`, { timeout: 10_000, label: "rate-limit 429 auto-waits without failing" })
  await page.waitFor(`window.__q162.puts >= 2`, { timeout: 10_000, label: "rate-limit 429 automatically retried PUT" })
  await page.eval(`(() => {
    const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === 'exact-500mb.bin');
    li?.querySelector('.chip-remove')?.click();
  })()`)
  await page.waitFor(`![...document.querySelectorAll('.tray li.chip')].some(el => el.querySelector('b')?.textContent === 'exact-500mb.bin')`, { timeout: 6_000, label: "exact 500 MB upload cancelled" })
  await page.waitFor(`window.__q162.deletes >= 1`, { timeout: 4_000, label: "cancel sent DELETE to release server quota" })
  check((await page.eval<string>(`document.querySelector('.say textarea').value`)) === "Keep my draft across 500 MB recovery", "Draft lost during 500 MB quota/rate-limit/cancel")
  await page.eval(`(() => {
    window.fetch = window.__q162.origFetch;
    XMLHttpRequest.prototype.open = window.__q162.origOpen;
    XMLHttpRequest.prototype.send = window.__q162.origSend;
    delete window.__q162;
  })()`)
  await setTextarea(page, "")

  // ---------------------------------------------------------------------------
  // 3. Safety (HTML, SVG, HTML as photo.png, MZ as report.pdf, macro.docm), reload, legacy/malformed storage, outbox round-trip, send
  // ---------------------------------------------------------------------------
  await clearTray(page)
  await page.chooseFiles('.say input[type="file"]', [fBrief, fEvilHtml, fEvilSvg, fFakePng, fFakePdfProgram, fMacroDocm])
  await page.waitFor(
    `document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 6`,
    { timeout: 12_000, label: "6 safety/sample files uploaded" },
  )

  const assertSixChips = async (phase: string) => {
    const chips = await readChips(page!)
    const map = new Map(chips.map(c => [c.name, c]))
    check(chips.length === 6, `${phase}: expected 6 chips, got ${chips.length}`)
    check(chips.every(c => !c.hasImg), `${phase}: HTML/SVG/non-picture chips must never render <img>: ${JSON.stringify(chips.filter(c => c.hasImg))}`)
    check(await page!.eval<boolean>(`window.__chipXss === undefined && document.title !== "PWNED"`), `${phase}: script ran from HTML/SVG`)

    const brief = map.get("brief.docx")
    check(brief?.kind === "Word" && /\d+\s*(B|KB|MB)/.test(brief?.size ?? ""), `${phase}: brief.docx mismatch: ${JSON.stringify(brief)}`)

    const html = map.get("evil.html")
    check(html?.kind === "Web page" && !html.hasImg, `${phase}: evil.html mismatch: ${JSON.stringify(html)}`)

    const svg = map.get("evil.svg")
    check(svg?.kind === "SVG" && !svg.hasImg, `${phase}: evil.svg mismatch: ${JSON.stringify(svg)}`)

    const fakePng = map.get("photo.png")
    check(
      fakePng?.kind === "Web page" && !fakePng.hasImg && fakePng.odd.includes("Named as a picture, but it is a web page."),
      `${phase}: photo.png (HTML) mismatch: ${JSON.stringify(fakePng)}`,
    )

    const prog = map.get("report.pdf")
    check(
      prog?.kind === "Program" && prog.marks.includes("program") && prog.odd.includes("Named as a PDF, but it is a program."),
      `${phase}: report.pdf (MZ) mismatch: ${JSON.stringify(prog)}`,
    )

    const docm = map.get("macro.docm")
    check(
      docm?.kind === "Word" && docm.marks.includes("macros"),
      `${phase}: macro.docm mismatch: ${JSON.stringify(docm)}`,
    )
  }

  await assertSixChips("after upload")

  // Verify localStorage `files p1` keeps kind, odd, macros
  const storedRaw = await page.eval<string>(`localStorage.getItem('files p1') || ''`)
  const storedList = JSON.parse(storedRaw) as Array<{ name: string; kind?: string; odd?: string; macros?: boolean }>
  check(
    storedList.some(f => f.name === "photo.png" && f.kind === "html" && f.odd?.includes("Named as a picture"))
    && storedList.some(f => f.name === "report.pdf" && f.kind === "program" && f.odd?.includes("Named as a PDF"))
    && storedList.some(f => f.name === "macro.docm" && f.kind === "word" && f.macros === true),
    `localStorage files p1 missing kind/odd/macros: ${storedRaw}`,
  )

  // Reload and verify all 6 chips survive with name, kind, size, marks, odd, and zero <img> / zero XSS
  await page.reload()
  await page.waitFor(`document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 6`, { timeout: 10_000, label: "6 chips after reload" })
  await assertSixChips("after reload")

  // Verify legacy localStorage entries without kind/odd/macros keep working and malformed optional fields are rejected
  const savedFilesJson = await page.eval<string>(`localStorage.getItem('files p1') || '[]'`)
  const briefMediaId = (await readChips(page)).find(c => c.name === "brief.docx")!.mediaId
  await page.eval(`(() => {
    const legacyAndBad = [
      { key: "legacy-1", id: ${JSON.stringify(briefMediaId)}, name: "legacy-brief.docx", type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", size: 7091 },
      { key: "legacy-svg", id: ${JSON.stringify(briefMediaId)}, name: "old.svg", type: "image/svg+xml", size: 120 },
      { key: "bad-opts", id: ${JSON.stringify(briefMediaId)}, name: "sanitized.txt", type: "text/plain", size: 12, kind: "not-a-kind", odd: 12345, macros: "yes" },
      { key: "bad-no-id", name: "missing-id.txt", type: "text/plain", size: 10 },
      "not-an-object"
    ];
    localStorage.setItem('files p1', JSON.stringify(legacyAndBad));
  })()`)
  await page.reload()
  await page.waitFor(`document.querySelectorAll('.tray li.chip').length === 3`, { timeout: 10_000, label: "3 valid legacy/sanitized chips after reload" })
  const legChips = await readChips(page)
  const legMap = new Map(legChips.map(c => [c.name, c]))
  check(legMap.get("legacy-brief.docx")?.kind === "Word" && !legMap.get("legacy-brief.docx")?.hasImg, `Legacy docx entry failed: ${JSON.stringify(legMap.get("legacy-brief.docx"))}`)
  check(legMap.get("old.svg")?.kind === "SVG" && !legMap.get("old.svg")?.hasImg, `Legacy svg entry must not render img: ${JSON.stringify(legMap.get("old.svg"))}`)
  check(
    legMap.get("sanitized.txt")?.kind === "Text" && !legMap.get("sanitized.txt")?.odd && legMap.get("sanitized.txt")?.marks.length === 0,
    `Malformed optional fields were not sanitized: ${JSON.stringify(legMap.get("sanitized.txt"))}`,
  )

  // Restore the 6 real entries + a reply to a nonexistent message so the server refuses the queued message
  // (proving real enqueue -> ichor.outbox StoredFile -> server refusal -> editQueued -> tray round-trip!)
  await page.eval(`(() => {
    localStorage.setItem('files p1', ${JSON.stringify(savedFilesJson)});
    localStorage.setItem('reply p1', JSON.stringify({ message: 'vanished-msg-999', who: 'God', text: 'Vanished note' }));
  })()`)
  await page.reload()
  await page.waitFor(`document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 6 && !!document.querySelector('.composer-reply')`, { timeout: 10_000, label: "6 chips and reply restored" })

  await setTextarea(page, "Outbox round-trip with files")
  await page.eval(`document.querySelector('.say .send').click()`)
  const refusedActions = '.gchat-mp-row[data-stage="failed"] .gchat-mp-actions button'
  await page.waitFor(
    `document.querySelectorAll('.tray li').length === 0 && !!document.querySelector('${refusedActions}')`,
    { timeout: 10_000, label: "message refused in outbox with Edit button" },
  )

  // Verify `ichor.outbox` stored all 6 files with kind, odd, macros
  const outboxRaw = await page.eval<string>(`localStorage.getItem('ichor.outbox') || '[]'`)
  const outboxItems = JSON.parse(outboxRaw) as Array<{ files?: Array<{ name: string; kind?: string; odd?: string; macros?: boolean }>; wrong?: string }>
  const qFiles = outboxItems[0]?.files ?? []
  check(
    qFiles.length === 6
    && qFiles.some(f => f.name === "photo.png" && f.kind === "html" && f.odd?.includes("Named as a picture"))
    && qFiles.some(f => f.name === "report.pdf" && f.kind === "program" && f.odd?.includes("Named as a PDF"))
    && qFiles.some(f => f.name === "macro.docm" && f.kind === "word" && f.macros === true),
    `Outbox StoredFile missing kind/odd/macros: ${outboxRaw}`,
  )

  const outboxBtnOk = await page.eval<boolean>(`(() => {
    const btns = [...document.querySelectorAll('${refusedActions}')];
    return btns.length >= 2 && btns.every(b => { const r = b.getBoundingClientRect(); return r.width >= 43.5 && r.height >= 43.5; });
  })()`)
  check(outboxBtnOk, "Outbox Edit/Delete buttons must be at least 44px")

  // Click Edit to bring the 6 files and text back from outbox into composer tray
  await page.eval(`document.querySelector('${refusedActions}').click()`)
  await page.waitFor(`document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 6 && document.querySelector('.say textarea').value === 'Outbox round-trip with files'`, {
    timeout: 6_000,
    label: "editQueued restored 6 files and text",
  })
  await assertSixChips("after outbox editQueued")

  // Cancel the stale reply and send the message; verify it arrives with its files and brief.docx opens from the message too
  await page.eval(`document.querySelector('.composer-reply .reply-cancel')?.click()`)
  await page.waitFor(`!document.querySelector('.composer-reply')`, { timeout: 4_000, label: "reply bar cancelled" })
  await page.eval(`document.querySelector('.say .send').click()`)
  await page.waitFor(`document.querySelectorAll('.tray li').length === 0 && (document.querySelector('.gchat-stream')?.textContent || '').includes('Outbox round-trip with files')`, {
    timeout: 10_000,
    label: "sent message visible in God stream",
  })
  check(await page.eval<boolean>(`window.__chipXss === undefined && document.title !== "PWNED"`), "No script ran after message arrived in stream")

  // Open brief.docx from the sent message card
  await page.waitFor(`!!document.querySelector('.fc-card[data-media-id=${JSON.stringify(briefMediaId)}] .fc-open')`, { timeout: 8_000, label: "brief.docx card in sent message" })
  await page.eval(`document.querySelector('.fc-card[data-media-id=${JSON.stringify(briefMediaId)}] .fc-open').click()`)
  await page.waitFor(`(document.querySelector('[role="dialog"].vf-sheet')?.textContent || '').includes('AMBER-LANTERN-41')`, { timeout: 8_000, label: "brief.docx opened from message" })
  check(true, "brief.docx opened from sent message with AMBER-LANTERN-41")
  await closeViewer(page)

  // ---------------------------------------------------------------------------
  // 4. Slow connection shows progress + typed text stays + optional 4 screenshots (Word, zip, program, uploading)
  // ---------------------------------------------------------------------------
  await page.chooseFiles('.say input[type="file"]', [fBrief, fZip, fFakePdfProgram])
  await page.waitFor(`document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 3`, { timeout: 10_000, label: "3 base chips ready" })

  // Throttle upload so ~1.2 MB file visibly progresses (~10s at 120 KB/s) across checks and screenshots
  await page.setNetwork({ offline: false, latency: 40, download: 2_000_000, upload: 120_000 })
  await page.chooseFiles('.say input[type="file"]', [fSlowPayload])
  await setTextarea(page, "Typed while uploading slow file")

  const sawProgress = await page.waitFor<string>(`(() => {
    const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === 'release-notes.txt');
    if (!li || li.getAttribute('data-state') !== 'uploading') return '';
    const prog = li.querySelector('.chip-prog')?.textContent || '';
    const bar = li.querySelector('.chip-bar i');
    const w = parseFloat(bar?.style.width || '0');
    return prog.includes('Uploading') && w >= 10 && w < 90 ? prog + ' (' + Math.round(w) + '%)' : '';
  })()`, { timeout: 10_000, label: "slow upload progress visible" })
  check(!!sawProgress, `Slow upload progress not visible: ${sawProgress}`)

  // Capture screenshots of the tray with Word, zip, program, and uploading file when ICHOR_SHOTS is enabled
  if (shotsDir) {
    await setViewportAndWait(page, { width: 1440, height: 900, scale: 1, mobile: false, touch: false })
    await switchTheme(page, "dark")
    await page.shot(join(shotsDir, "files-tray-1440-dark.png"))
    await switchTheme(page, "light")
    await page.shot(join(shotsDir, "files-tray-1440-light.png"))

    await setViewportAndWait(page, { width: 390, height: 844, scale: 2, mobile: true, touch: true })
    await switchTheme(page, "dark")
    await page.shot(join(shotsDir, "files-tray-390-dark.png"))
    await switchTheme(page, "light")
    await page.shot(join(shotsDir, "files-tray-390-light.png"))
    const stillUploading = await page.eval<boolean>(`(() => {
      const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === 'release-notes.txt');
      return li?.getAttribute('data-state') === 'uploading';
    })()`)
    check(stillUploading, "Uploading chip finished before all 4 screenshots were captured")
    await switchTheme(page, "dark")
    await setViewportAndWait(page, { width: 1440, height: 900, scale: 1, mobile: false, touch: false })
  }

  // Restore full speed and verify upload finishes and typed text stayed untouched
  await page.setNetwork("online")
  await page.waitFor(`document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 4`, { timeout: 12_000, label: "slow upload finished" })
  check((await page.eval<string>(`document.querySelector('.say textarea').value`)) === "Typed while uploading slow file", "Draft text was lost during slow upload")

  // ---------------------------------------------------------------------------
  // 5. Cut connection waits and auto-resumes; a server failure shows "Try again" and retries from memory
  // ---------------------------------------------------------------------------
  await page.setNetwork("offline")
  await page.chooseFiles('.say input[type="file"]', [fCalc])
  await page.waitFor(`(() => {
    const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === 'calc.ts');
    return !!li && li.getAttribute('data-wait') === 'true' && (li.querySelector('.chip-prog')?.textContent || '').includes('Waits for the connection');
  })()`, { timeout: 8_000, label: "offline upload waiting chip" })
  check((await page.eval<string>(`document.querySelector('.say textarea').value`)) === "Typed while uploading slow file", "Draft text lost while offline upload waited")

  await page.setNetwork("online")
  await page.waitFor(`(() => {
    const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === 'calc.ts');
    return !!li && li.getAttribute('data-state') === 'ready' && !li.hasAttribute('data-wrong') && !li.hasAttribute('data-wait');
  })()`, { timeout: 10_000, label: "offline calc.ts auto-resumed" })
  check((await page.eval<string>(`document.querySelector('.say textarea').value`)) === "Typed while uploading slow file", "Draft text lost after offline auto-resume")

  // Remove calc.ts, fail one server upload with HTTP 500, and verify "Try again" retries from memory without choosing the file anew
  await page.eval(`(() => {
    const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === 'calc.ts');
    li?.querySelector('.chip-remove')?.click();
  })()`)
  await page.waitFor(`![...document.querySelectorAll('.tray li.chip')].some(el => el.querySelector('b')?.textContent === 'calc.ts')`, { timeout: 4_000, label: "calc.ts removed before retry check" })

  await page.eval(`(() => {
    const origOpen = XMLHttpRequest.prototype.open;
    const origSend = XMLHttpRequest.prototype.send;
    let failOnce = true;
    XMLHttpRequest.prototype.open = function(method, url, ...rest) {
      this.__failNext = failOnce && typeof url === 'string' && url.includes('/media/up');
      if (this.__failNext) failOnce = false;
      return origOpen.call(this, method, url, ...rest);
    };
    XMLHttpRequest.prototype.send = function(body) {
      if (this.__failNext) {
        XMLHttpRequest.prototype.open = origOpen;
        XMLHttpRequest.prototype.send = origSend;
        Object.defineProperty(this, 'status', { value: 500 });
        Object.defineProperty(this, 'responseText', { value: JSON.stringify({ wrong: 'Temporary server error.' }) });
        setTimeout(() => this.onload && this.onload(new ProgressEvent('load')), 20);
        return;
      }
      return origSend.call(this, body);
    };
  })()`)

  await page.chooseFiles('.say input[type="file"]', [fCalc])
  await page.waitFor(`(() => {
    const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === 'calc.ts');
    return !!li && li.getAttribute('data-wrong') === 'true' && !!li.querySelector('.chip-retry');
  })()`, { timeout: 8_000, label: "failed upload chip with Try again button" })
  check((await page.eval<string>(`document.querySelector('.say textarea').value`)) === "Typed while uploading slow file", "Draft text lost on failed upload")

  await page.eval(`(() => {
    const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === 'calc.ts');
    li?.querySelector('.chip-retry')?.click();
  })()`)
  await page.waitFor(`(() => {
    const li = [...document.querySelectorAll('.tray li.chip')].find(el => el.querySelector('b')?.textContent === 'calc.ts');
    return !!li && li.getAttribute('data-state') === 'ready' && !li.hasAttribute('data-wrong');
  })()`, { timeout: 10_000, label: "retried calc.ts succeeded" })
  check((await page.eval<string>(`document.querySelector('.say textarea').value`)) === "Typed while uploading slow file", "Draft text lost after retry")

  await openChipByName(page, "calc.ts")
  await page.waitFor(`(document.querySelector('[role="dialog"].vf-sheet')?.textContent || '').includes('COPPER-PRISM-65')`, { timeout: 8_000, label: "retried calc.ts opens with code word" })
  check(true, "Retried file opened from chip with COPPER-PRISM-65")
  await closeViewer(page)

  // ---------------------------------------------------------------------------
  // 6. Twelve files at once -> 10 kept, 2 left out; responsive 360 / 390 / 1440 + short keyboard height, dark & light
  // ---------------------------------------------------------------------------
  await clearTray(page)
  await setTextarea(page, "")
  await page.chooseFiles('.say input[type="file"]', batchFiles)
  await page.waitFor(
    `document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 10 && (document.querySelector('.say .note')?.textContent || '').includes('2 files were left out')`,
    { timeout: 15_000, label: "10 of 12 files kept with 2 left out note" },
  )
  check(true, "12 files at once kept 10 and stated 2 files were left out")

  const viewports = [
    { name: "1440px", width: 1440, height: 900, scale: 1, mobile: false, touch: false },
    { name: "390px", width: 390, height: 844, scale: 2, mobile: true, touch: true },
    { name: "360px", width: 360, height: 800, scale: 2, mobile: true, touch: true },
    { name: "360x340-kb", width: 360, height: 340, scale: 2, mobile: true, touch: true },
  ]

  for (const vp of viewports) {
    await setViewportAndWait(page, vp)
    for (const theme of ["dark", "light"] as const) {
      await switchTheme(page, theme)
      const geom = await page.eval<{
        docOverflow: boolean
        smallTargets: Array<{ label: string; w: number; h: number }>
        longTailOk: boolean
        taFontPx: number
        writeInView: boolean
        chipCount: number
        overlaps: Array<{ a: number; b: number; px: number }>
        hiddenMeta: Array<{ index: number; name: string; why: string }>
      }>(`(() => {
        const winW = window.innerWidth;
        const winH = window.innerHeight;
        const docOverflow = document.documentElement.scrollWidth > winW + 1;
        const smallTargets = [];
        for (const el of document.querySelectorAll('.say button')) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.width < 43.5 || r.height < 43.5) {
            smallTargets.push({ label: el.getAttribute('aria-label') || el.className, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 });
          }
        }
        const tray = document.querySelector('.tray.chip-tray');
        if (tray) tray.scrollTop = 0;
        const chips = [...document.querySelectorAll('.tray li.chip')];
        const firstChip = chips[0];
        const chipR = firstChip?.getBoundingClientRect();
        const tail = firstChip?.querySelector('.filename-tail');
        const tailR = tail?.getBoundingClientRect();
        const longTailOk = !!tail && (tail.textContent || '').endsWith('.docx') && !!tailR && tailR.width > 0 && !!chipR && tailR.right <= chipR.right + 1;
        const ta = document.querySelector('.say textarea');
        const taFontPx = ta ? parseFloat(getComputedStyle(ta).fontSize) : 0;
        const writeR = document.querySelector('.say .write')?.getBoundingClientRect();
        const writeInView = !!writeR && writeR.bottom <= winH + 2 && writeR.top >= 0;

        // Check that no two chips in the same column overlap
        const rects = chips.map(li => li.getBoundingClientRect());
        const overlaps = [];
        for (let i = 0; i < rects.length; i++) {
          for (let j = i + 1; j < rects.length; j++) {
            const a = rects[i], b = rects[j];
            const xOverlap = Math.min(a.right, b.right) - Math.max(a.left, b.left);
            const yOverlap = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
            if (xOverlap > 0.5 && yOverlap > 0.5) {
              overlaps.push({ a: i, b: j, px: Math.round(yOverlap * 10) / 10 });
            }
          }
        }

        // Scroll to each chip and verify its kind and size are visible and uncovered
        const hiddenMeta = [];
        if (tray) {
          for (let i = 0; i < chips.length; i++) {
            const li = chips[i];
            const name = li.querySelector('b')?.textContent || '#' + i;
            const tr0 = tray.getBoundingClientRect();
            const lr0 = li.getBoundingClientRect();
            if (lr0.top < tr0.top || lr0.bottom > tr0.bottom) {
              tray.scrollTop += (lr0.top - tr0.top) - Math.max(0, (tr0.height - lr0.height) / 2);
            }
            const tr = tray.getBoundingClientRect();
            const lr = li.getBoundingClientRect();
            for (const [label, sel] of [['kind', '.chip-kind'], ['size', '.chip-size']]) {
              const el = li.querySelector(sel);
              if (!el || !(el.textContent || '').trim()) {
                hiddenMeta.push({ index: i, name, why: label + ' missing' });
                continue;
              }
              const r = el.getBoundingClientRect();
              if (r.width <= 0 || r.height <= 0) {
                hiddenMeta.push({ index: i, name, why: label + ' zero size' });
                continue;
              }
              if (r.top < lr.top - 0.5 || r.bottom > lr.bottom + 0.5 || r.left < lr.left - 0.5 || r.right > lr.right + 0.5) {
                hiddenMeta.push({ index: i, name, why: label + ' clipped by chip' });
                continue;
              }
              if (r.top < tr.top - 0.5 || r.bottom > tr.bottom + 0.5 || r.left < tr.left - 0.5 || r.right > tr.right + 0.5) {
                hiddenMeta.push({ index: i, name, why: label + ' outside tray' });
                continue;
              }
              const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
              if (!hit || !li.contains(hit)) {
                hiddenMeta.push({ index: i, name, why: label + ' covered by ' + (hit?.tagName || 'none') + '.' + (hit?.className || '') });
              }
            }
          }
          tray.scrollTop = 0;
        }

        return {
          docOverflow,
          smallTargets,
          longTailOk,
          taFontPx,
          writeInView,
          chipCount: chips.length,
          overlaps,
          hiddenMeta,
        };
      })()`)
      check(!geom.docOverflow, `${vp.name} ${theme}: page scrolled sideways: ${JSON.stringify(geom)}`)
      check(geom.smallTargets.length === 0, `${vp.name} ${theme}: tap targets under 44px: ${JSON.stringify(geom.smallTargets)}`)
      check(geom.longTailOk, `${vp.name} ${theme}: 200-char filename ending not visible inside chip: ${JSON.stringify(geom)}`)
      check(geom.writeInView, `${vp.name} ${theme}: composer write bar clipped or off-screen: ${JSON.stringify(geom)}`)
      check(geom.overlaps.length === 0, `${vp.name} ${theme}: chips overlapped in tray: ${JSON.stringify(geom.overlaps)}`)
      check(geom.hiddenMeta.length === 0, `${vp.name} ${theme}: chip kind/size not visible after scrolling: ${JSON.stringify(geom.hiddenMeta)}`)
      if (vp.mobile) {
        check(geom.taFontPx >= 16, `${vp.name} ${theme}: textarea font-size ${geom.taFontPx}px < 16px`)
      }
    }
  }

  // Test touch tap at 390px on a ready chip to open viewer
  await setViewportAndWait(page, { width: 390, height: 844, scale: 2, mobile: true, touch: true })
  await switchTheme(page, "dark")
  await page.eval(`document.querySelector('.tray')?.scrollTo(0, 0)`)
  await openChipByName(page, LONG_NAME_200, true)
  await page.waitFor(`(document.querySelector('[role="dialog"].vf-sheet')?.textContent || '').includes('AMBER-LANTERN-41')`, { timeout: 8_000, label: "touch tap on 390px chip opened brief.docx" })
  check(true, "Touch tap on 390px chip opened viewer")
  await closeViewer(page)

  // ---------------------------------------------------------------------------
  // 7. Guest in their room (#r/r1): attach, view from chip, safety, send & view from message
  // ---------------------------------------------------------------------------
  guestPage = await launchPage({ chromeBin, viewport: { width: 390, height: 844, scale: 2, mobile: true, touch: true }, theme: "dark" })
  const [gName, ...gRest] = GUEST_COOKIE.split("=")
  await guestPage.cdp("Network.setCookie", {
    name: gName!,
    value: gRest.join("="),
    url: ichor.url,
    httpOnly: true,
    sameSite: "Lax",
  })
  await guestPage.goto(`${ichor.url}/#r/r1`)
  await guestPage.waitFor(`!!document.querySelector('.say input[type="file"]') && !!document.querySelector('.say textarea')`, {
    timeout: 12_000,
    label: "member composer mounted",
  })

  await guestPage.chooseFiles('.say input[type="file"]', [fBrief, fFakePng, fFakePdfProgram])
  await guestPage.waitFor(`document.querySelectorAll('.tray li.chip[data-state="ready"]').length === 3`, {
    timeout: 12_000,
    label: "guest 3 files uploaded in room",
  })
  const guestChips = await readChips(guestPage)
  const gMap = new Map(guestChips.map(c => [c.name, c]))
  check(gMap.get("brief.docx")?.kind === "Word" && gMap.get("brief.docx")?.hasOpen, `Guest brief.docx chip wrong: ${JSON.stringify(gMap.get("brief.docx"))}`)
  check(
    gMap.get("photo.png")?.kind === "Web page" && !gMap.get("photo.png")?.hasImg && gMap.get("photo.png")?.odd.includes("Named as a picture"),
    `Guest photo.png (HTML) chip wrong: ${JSON.stringify(gMap.get("photo.png"))}`,
  )
  check(
    gMap.get("report.pdf")?.kind === "Program" && gMap.get("report.pdf")?.marks.includes("program"),
    `Guest report.pdf (MZ) chip wrong: ${JSON.stringify(gMap.get("report.pdf"))}`,
  )
  check(await guestPage.eval<boolean>(`window.__chipXss === undefined && document.title !== "PWNED"`), "Member: script ran from HTML")

  // Guest opens brief.docx from chip via touch tap
  await openChipByName(guestPage, "brief.docx", true)
  await guestPage.waitFor(`(document.querySelector('[role="dialog"].vf-sheet')?.textContent || '').includes('AMBER-LANTERN-41')`, { timeout: 8_000, label: "guest opened brief.docx from chip" })
  check(true, "Guest opened brief.docx from chip with AMBER-LANTERN-41")
  await closeViewer(guestPage)

  // Guest sends message in room and verifies it arrives with files
  const guestBriefId = gMap.get("brief.docx")!.mediaId
  await setTextarea(guestPage, "Member files ready")
  await guestPage.eval(`document.querySelector('.say .send').click()`)
  await guestPage.waitFor(
    `document.querySelectorAll('.tray li').length === 0 && !!document.querySelector('.fc-card[data-media-id=${JSON.stringify(guestBriefId)}] .fc-open')`,
    { timeout: 10_000, label: "guest message with files arrived in room" },
  )
  const guestOverflow = await guestPage.eval<boolean>(`document.documentElement.scrollWidth > window.innerWidth + 1`)
  check(!guestOverflow, "Page of the member scrolled sideways at 390px")

  const secs = ((Date.now() - tStart) / 1000).toFixed(1)
  console.log(`All ${checks} browser checks in deploy/tests/files-page.ts passed in ${secs}s.`)
} finally {
  await guestPage?.close()
  await page?.close()
  await ichor?.close()
  rmSync(tmpFiles, { recursive: true, force: true })
}
