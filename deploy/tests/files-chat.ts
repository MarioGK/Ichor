/**
 * End-to-end real-browser test for opening and downloading files in God and Quest pages.
 *
 * - Without `ICHOR_PAGE=1` (as in `bun run check`), prints plainly that browser checks were skipped and exits 0.
 * - With `ICHOR_PAGE=1`, starts real Ichor (`src/main.ts`) via `startIchor()` with throwaway data,
 *   uploads real sample files via `POST /media` and sends messages with them, then drives headless Chromium:
 *   - Every sample card shows name, plain kind, and size; tapping opens the viewer with its code word
 *     (and drawn canvas pixels for the PDF).
 *   - Old files without `kind` still open; missing media documents render cleanly without breaking.
 *   - Program and macro marks and `odd` sentences appear on the card and in the viewer.
 *   - Downloading via the card / picture / sound Download button (`?download=1`) returns identical bytes (SHA-256).
 *   - Scripts in HTML and SVG never execute in the card, in the viewer, or when opened directly;
 *     HTML named `photo.png` and SVG files are never drawn as `<img>` and show `odd` when mismatched.
 *   - Guests can view and download files of their God (signed in via OAuth like `deploy/smoke.ts`)
 *     and get 404 for files of another God.
 *   - `pdf.js` is requested only when a PDF is opened.
 *   - Escape and browser Back close only the viewer and leave the page route untouched (chat and quest page).
 *   - At 360px and 390px (touch) and 1440px, in dark and light themes: no horizontal scroll,
 *     tappable targets are at least 44px, and a 200-letter filename truncates cleanly in the middle.
 */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { deflateRawSync } from "node:zlib"
import { PDF_PATH, type Kind } from "../../src/kinds.ts"
import { findChromium, launchPage, startIchor, type IchorServer, type Page } from "../page-kit.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

if (process.env.ICHOR_PAGE !== "1") {
  console.log("Page checks in deploy/tests/files-chat.ts were not run (set ICHOR_PAGE=1 to run browser checks).")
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
  console.error("Cannot run deploy/tests/files-chat.ts: no Chromium browser was found (checked ICHOR_CHROME, Playwright, and /nix/store).")
  process.exit(1)
}

const SAMPLES_DIR = join(import.meta.dir, "samples", "files")
type SampleSpec = { file: string; kind: Kind; codeWord: string; where: string; how: string }
const MANIFEST = JSON.parse(readFileSync(join(SAMPLES_DIR, "files.json"), "utf8")) as SampleSpec[]

const shotsDir = process.env.ICHOR_SHOTS
  ? (process.env.ICHOR_SHOTS === "1" ? join(homedir(), "ichor", "shots") : resolve(process.env.ICHOR_SHOTS))
  : undefined
if (shotsDir) mkdirSync(shotsDir, { recursive: true })

const enc = new TextEncoder()
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex")

/** Minimal ZIP builder for macro.docm test sample. */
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

/** Valid tiny 8kHz mono PCM WAV file. */
function makeWav(): Uint8Array {
  const samples = 400
  const dataSize = samples * 2
  const buf = new Uint8Array(44 + dataSize)
  const v = new DataView(buf.buffer)
  buf.set(enc.encode("RIFF"), 0)
  v.setUint32(4, 36 + dataSize, true)
  buf.set(enc.encode("WAVEfmt "), 8)
  v.setUint32(16, 16, true)
  v.setUint16(20, 1, true)
  v.setUint16(22, 1, true)
  v.setUint32(24, 8000, true)
  v.setUint32(28, 16000, true)
  v.setUint16(32, 2, true)
  v.setUint16(34, 16, true)
  buf.set(enc.encode("data"), 36)
  v.setUint32(40, dataSize, true)
  for (let i = 0; i < samples; i++) {
    v.setInt16(44 + i * 2, Math.round(Math.sin(i * 0.25) * 4000), true)
  }
  return buf
}

/** Valid 1x1 crimson PNG. */
const PNG_BYTES = new Uint8Array(
  Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC", "base64"),
)

const WAV_BYTES = makeWav()

const EXE_BYTES = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, ...enc.encode("NOT-A-REAL-EXE-PAYLOAD")])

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
  `<!doctype html><html><head><title>PWNED</title></head><body><script>window.__ichorXss = "HTML_SCRIPT_RAN"; document.title = "PWNED";</script><img src=x onerror="window.__ichorXss='HTML_IMG_RAN'"><p>HTML-SAFE-CODE-88</p></body></html>`,
)

const FAKE_PNG_HTML_BYTES = enc.encode(
  `<!doctype html><html><body><script>window.__ichorXss = "FAKE_PNG_HTML_RAN";</script><p>FAKE-PNG-CODE-99</p></body></html>`,
)

const EVIL_SVG_BYTES = enc.encode(
  `<svg xmlns="http://www.w3.org/2000/svg" onload="window.__ichorXss='SVG_ONLOAD_RAN'"><script>window.__ichorXss='SVG_SCRIPT_RAN';</script><text>SVG-SAFE-CODE-77</text></svg>`,
)

const NAME_200 = `${"quarterly_status_report_".repeat(8)}Xend.txt`
need(NAME_200.length === 200, `Expected 200-letter name, got ${NAME_200.length}`)
const LONG_NAME_BYTES = enc.encode("Long name file content: LONG-NAME-CODE-200\n")

const LEGACY_TXT_BYTES = enc.encode("Legacy file without kind field: LEGACY-NO-KIND-11\n")
const LEGACY_SVG_BYTES = enc.encode(`<svg xmlns="http://www.w3.org/2000/svg" onload="window.__ichorXss='LEGACY_SVG_RAN'"><script>window.__ichorXss='LEGACY_SVG_SCRIPT'</script><text>LEGACY-SVG-CODE-12</text></svg>`)

const cookieOf = (r: Response, name: string) =>
  r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""

function connectLive(port: number, cookie: string, origin: string) {
  const told: any[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
  return {
    told,
    async until<T>(what: string, find: (m: any, all: any[]) => T, timeoutMs = 5_000): Promise<NonNullable<T>> {
      for (const end = Date.now() + timeoutMs; Date.now() < end; await Bun.sleep(10)) {
        for (const m of told) {
          const hit = find(m, told)
          if (hit) return hit as NonNullable<T>
        }
      }
      throw new Error(what)
    },
    order: (order: string, x: object) => ws.send(JSON.stringify({ order, ...x })),
    close: () => ws.close(),
  }
}

let browserChecks = 0
const bCheck = (ok: unknown, what: string) => { need(ok, what); browserChecks++ }

async function openCard(p: Page, mediaId: string, useTouch = false) {
  const pt = await p.eval<{ x: number; y: number } | null>(`(() => {
    const btns = [...document.querySelectorAll('[data-media-id=${JSON.stringify(mediaId)}] .fc-open')];
    const btn = btns.find(el => { const r = el.getBoundingClientRect(); return r.width > 0 && r.height > 0; });
    if (!btn) return null;
    btn.scrollIntoView({ block: 'center', inline: 'nearest' });
    const r = btn.getBoundingClientRect();
    return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  })()`)
  need(pt, `Visible card open button not found for media ${mediaId}`)
  if (useTouch) {
    await p.tap(pt)
  } else {
    await p.eval(`(() => {
      const btns = [...document.querySelectorAll('[data-media-id=${JSON.stringify(mediaId)}] .fc-open')];
      btns.find(el => el.getBoundingClientRect().width > 0)?.click();
    })()`)
  }
  await p.waitFor(`!!document.querySelector('[role="dialog"].vf-sheet')`, { timeout: 10_000, label: `viewer dialog for ${mediaId}` })
}

async function closeViewerViaButton(p: Page) {
  await p.eval(`document.querySelector('[role="dialog"].vf-sheet .vf-close')?.click()`)
  await p.waitFor(`!document.querySelector('[role="dialog"].vf-sheet')`, { timeout: 6_000, label: "viewer closed" })
}

async function fetchDownloadViaLink(p: Page, mediaId: string): Promise<{ href: string; status: number; disposition: string; hash: string }> {
  const res = await p.eval<{ href: string; status: number; disposition: string; b64: string } | null>(`(async () => {
    const link = document.querySelector('[data-media-id=${JSON.stringify(mediaId)}] a[data-download="true"]');
    if (!link) return null;
    const href = link.getAttribute('href') || '';
    const r = await fetch(href);
    const buf = new Uint8Array(await r.arrayBuffer());
    let bin = '';
    for (let i = 0; i < buf.length; i++) bin += String.fromCharCode(buf[i]);
    return {
      href,
      status: r.status,
      disposition: r.headers.get('content-disposition') || '',
      b64: btoa(bin),
    };
  })()`)
  need(res, `Download link missing for media ${mediaId}`)
  const bytes = new Uint8Array(Buffer.from(res.b64, "base64"))
  return { href: res.href, status: res.status, disposition: res.disposition, hash: sha256(bytes) }
}

const GUEST_TOKEN = "guest-session-token-files-chat-000000000001"
const GUEST_COOKIE = `ichor=${GUEST_TOKEN}`

const now = Date.now()
let ichor: IchorServer | undefined
let page: Page | undefined
let guestPage: Page | undefined

const tStart = Date.now()

try {
  ichor = await startIchor({
    env: {
      ICHOR_OWNER: "owner@example.com",
    },
    beforeStart(ichorHome) {
      const adb = new Database(join(ichorHome, "auth.db"), { create: true })
      adb.run("CREATE TABLE IF NOT EXISTS sessions (hash TEXT PRIMARY KEY, user TEXT, email TEXT, via TEXT, until INTEGER)")
      adb.run(
        "INSERT OR REPLACE INTO sessions VALUES (?, ?, ?, ?, ?)",
        [createHash("sha256").update(GUEST_TOKEN).digest("hex"), "guest-1", "guest@example.com", "ts", Date.now() + 86_400_000],
      )
      adb.close()
    },
    docs: [
      {
        kind: "user",
        id: "guest-1",
        doc: {
          id: "guest-1",
          name: "Guest",
          email: "guest@example.com",
          role: "guest",
          at: now - 60_000,
        },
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
      {
        kind: "project",
        id: "hall",
        doc: { id: "hall", name: "Hall", url: "https://example.invalid/hall.git", branch: "main", rule: "any", servers: [], push: "alone", models: { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" }, members: ["guest-1"] },
      },
      // Legacy files stored without `kind`
      {
        kind: "media",
        id: "legacy_txt",
        doc: {
          id: "legacy_txt",
          name: "legacy-note.txt",
          type: "text/plain",
          size: LEGACY_TXT_BYTES.byteLength,
          by: "owner",
          at: now - 50_000,
          project: "p1",
        },
      },
      {
        kind: "media",
        id: "legacy_svg",
        doc: {
          id: "legacy_svg",
          name: "vector.svg",
          type: "image/svg+xml",
          size: LEGACY_SVG_BYTES.byteLength,
          by: "owner",
          at: now - 49_000,
          project: "p1",
        },
      },
      // Legacy media claiming image/png with .svg extension -> must NEVER be drawn as <img>
      {
        kind: "media",
        id: "legacy_png_svg",
        doc: {
          id: "legacy_png_svg",
          name: "mask.svg",
          type: "image/png",
          size: PNG_BYTES.byteLength,
          by: "owner",
          at: now - 48_000,
          project: "p1",
        },
      },
      {
        kind: "quest",
        id: "q1",
        doc: {
          id: "q1",
          n: 1,
          project: "p1",
          title: "Attachments on quest page",
          goal: "Open and download files attached to a quest.",
          state: "working",
          round: 1,
          at: now - 40_000,
          media: ["legacy_txt", "legacy_svg"],
        },
      },
      {
        kind: "message",
        id: "m_legacy",
        doc: {
          id: "m_legacy",
          project: "p1",
          from: "you",
          by: "owner",
          text: "Older files and one whose document is missing.",
          media: ["legacy_txt", "legacy_svg", "legacy_png_svg", "missing_doc_99"],
          at: now - 35_000,
        },
      },
    ],
    media: {
      legacy_txt: LEGACY_TXT_BYTES,
      legacy_svg: LEGACY_SVG_BYTES,
      legacy_png_svg: PNG_BYTES,
    },
  })

  const stay = (path: string, init: RequestInit = {}) => fetch(ichor!.url + path, { redirect: "manual", ...init })
  const ownerCookie = cookieOf(await stay(`/open/${ichor.key}`), "ichor")
  need(ownerCookie, "Owner sign-in failed")

  type Uploaded = { id: string; name: string; type: string; size: number; kind?: Kind; odd?: string; macros?: boolean; hash: string; codeWord?: string }
  const uploadFile = async (
    name: string,
    bytes: Uint8Array,
    scope: { project?: string },
    contentType = "application/octet-stream",
    codeWord?: string,
  ): Promise<Uploaded> => {
    const qs = new URLSearchParams({ name })
    if (scope.project) qs.set("project", scope.project)
    const r = await fetch(`${ichor!.url}/media?${qs.toString()}`, {
      method: "POST",
      body: bytes as unknown as BodyInit,
      headers: { cookie: ownerCookie, origin: ichor!.url, "content-type": contentType },
    })
    if (!r.ok) throw new Error(`POST /media failed for ${name}: ${r.status} ${await r.text()}`)
    const doc = await r.json() as Uploaded
    return { ...doc, hash: sha256(bytes), codeWord }
  }

  // Upload all 7 readable samples from deploy/tests/samples/files/
  const samplesByFile = new Map<string, Uploaded>()
  for (const s of MANIFEST) {
    if (s.file === "locked.pdf") continue
    const raw = new Uint8Array(readFileSync(join(SAMPLES_DIR, s.file)))
    samplesByFile.set(s.file, await uploadFile(s.file, raw, { project: "p1" }, "application/octet-stream", s.codeWord))
  }

  const upPic = await uploadFile("pic.png", PNG_BYTES, { project: "p1" }, "image/png")
  const upWav = await uploadFile("tone.wav", WAV_BYTES, { project: "p1" }, "audio/wav")
  const upExe = await uploadFile("installer.exe", EXE_BYTES, { project: "p1" }, "application/octet-stream")
  const upDocm = await uploadFile("macro.docm", DOCM_BYTES, { project: "p1" }, "application/vnd.ms-word.document.macroEnabled.12", "CRIMSON-MACRO-31")
  const upHtml = await uploadFile("evil.html", EVIL_HTML_BYTES, { project: "p1" }, "text/html", "HTML-SAFE-CODE-88")
  const upFakePng = await uploadFile("photo.png", FAKE_PNG_HTML_BYTES, { project: "p1" }, "image/png", "FAKE-PNG-CODE-99")
  const upSvg = await uploadFile("evil.svg", EVIL_SVG_BYTES, { project: "p1" }, "image/svg+xml", "SVG-SAFE-CODE-77")
  const upLong = await uploadFile(NAME_200, LONG_NAME_BYTES, { project: "p1" }, "text/plain", "LONG-NAME-CODE-200")

  // Files of a shared God
  const briefBytes = new Uint8Array(readFileSync(join(SAMPLES_DIR, "brief.docx")))
  const hallDoc = await uploadFile("room-brief.docx", briefBytes, { project: "hall" }, "application/octet-stream", "AMBER-LANTERN-41")
  const hallPic = await uploadFile("room-pic.png", PNG_BYTES, { project: "hall" }, "image/png")

  // Send messages via real WS `say` order + invite guest
  const ownerWs = connectLive(ichor.port, ownerCookie, ichor.url)
  await ownerWs.until("Owner WS hello", m => m.docs && m)

  const sendMsg = async (id: string, payload: { project?: string; text: string; media: string[] }) => {
    ownerWs.order("say", { id, ...payload })
    await ownerWs.until(`Message ${id} saved`, m => m.kind === "message" && m.doc?.id === id && m.doc)
  }

  await sendMsg("aaaaaaaaaaaaaaaaaaaa0001", {
    project: "p1",
    text: "Spreadsheets, slides, code, CSV and PDF.",
    media: [
      samplesByFile.get("budget.xlsx")!.id,
      samplesByFile.get("deck.pptx")!.id,
      samplesByFile.get("orders.csv")!.id,
      samplesByFile.get("calc.ts")!.id,
      samplesByFile.get("guide.pdf")!.id,
    ],
  })
  await sendMsg("aaaaaaaaaaaaaaaaaaaa0002", {
    project: "p1",
    text: "Picture, sound and macro Word file.",
    media: [upPic.id, upWav.id, upDocm.id],
  })
  await sendMsg("aaaaaaaaaaaaaaaaaaaa0003", {
    project: "p1",
    text: "HTML, disguised PNG, SVG and 200-letter name.",
    media: [upHtml.id, upFakePng.id, upSvg.id, upLong.id],
  })
  // Showcase message at the bottom of the stream (Word, zip, program) for the 390px phone screenshot!
  await sendMsg("aaaaaaaaaaaaaaaaaaaa0004", {
    project: "p1",
    text: "Here are the brief, archive, and installer.",
    media: [
      samplesByFile.get("brief.docx")!.id,
      samplesByFile.get("bundle.zip")!.id,
      upExe.id,
    ],
  })
  await sendMsg("aaaaaaaaaaaaaaaaaaaa0005", {
    project: "hall",
    text: "Shared files.",
    media: [hallDoc.id, hallPic.id],
  })

  ownerWs.close()
  const guestCookie = GUEST_COOKIE

  // ---------------------------------------------------------------------------
  // 1. Launch headless Chromium & open owner's God conversation (#w/p1/chat)
  // ---------------------------------------------------------------------------
  try {
    page = await launchPage({ chromeBin, viewport: { width: 1440, height: 900, scale: 1 }, theme: "dark" })
  } catch (err) {
    console.error(`Cannot run deploy/tests/files-chat.ts: Chromium failed to start (${err instanceof Error ? err.message : String(err)}).`)
    process.exit(1)
  }

  await ichor.signIn(page, "w/p1/chat")
  await page.waitFor(
    `document.querySelectorAll('.fc-card').length >= 14 && !!document.querySelector('[data-media-id=${JSON.stringify(upExe.id)}]')`,
    { timeout: 12_000, label: "all attachment cards rendered in God conversation" },
  )

  // Verify no XSS script ran on render
  bCheck(await page.eval<boolean>(`window.__ichorXss === undefined && document.title !== "PWNED"`), "No script ran from HTML or SVG attachments on render")

  // Verify pdf.js has NOT been requested yet before opening any PDF
  const pdfBefore = await page.eval<string[]>(`performance.getEntriesByType('resource').map(e => e.name).filter(n => n.includes(${JSON.stringify(PDF_PATH)}))`)
  bCheck(pdfBefore.length === 0, `pdf.js must not be requested before opening a PDF, saw: ${JSON.stringify(pdfBefore)}`)

  // Verify missing media document renders fallback cleanly without breaking
  const missingOk = await page.eval<boolean>(`(() => {
    const a = document.querySelector('a.attached[href="/media/missing_doc_99"]');
    return !!a && (a.textContent || '').includes('Attached file');
  })()`)
  bCheck(missingOk, "Missing media doc renders legacy fallback cleanly")

  // Verify every card shows name, kind in plain words, and size (+ marks & odd)
  const expectedCards: { id: string; name: string; kind: string; mark?: string; oddIncludes?: string }[] = [
    { id: samplesByFile.get("brief.docx")!.id, name: "brief.docx", kind: "Word" },
    { id: samplesByFile.get("budget.xlsx")!.id, name: "budget.xlsx", kind: "Excel" },
    { id: samplesByFile.get("deck.pptx")!.id, name: "deck.pptx", kind: "PowerPoint" },
    { id: samplesByFile.get("guide.pdf")!.id, name: "guide.pdf", kind: "PDF" },
    { id: samplesByFile.get("orders.csv")!.id, name: "orders.csv", kind: "Table" },
    { id: samplesByFile.get("calc.ts")!.id, name: "calc.ts", kind: "Code" },
    { id: samplesByFile.get("bundle.zip")!.id, name: "bundle.zip", kind: "Zip" },
    { id: upExe.id, name: "installer.exe", kind: "Program", mark: "program" },
    { id: upDocm.id, name: "macro.docm", kind: "Word", mark: "macros" },
    { id: upHtml.id, name: "evil.html", kind: "Web page" },
    { id: upFakePng.id, name: "photo.png", kind: "Web page", oddIncludes: "Named as a picture, but it is a web page." },
    { id: upSvg.id, name: "evil.svg", kind: "SVG" },
    { id: upLong.id, name: NAME_200, kind: "Text" },
    { id: "legacy_txt", name: "legacy-note.txt", kind: "Text" },
    { id: "legacy_svg", name: "vector.svg", kind: "SVG" },
    { id: "legacy_png_svg", name: "mask.svg", kind: "SVG" },
  ]

  for (const exp of expectedCards) {
    const info = await page.eval<{
      ok: boolean
      name: string
      kind: string
      size: string
      hasMark: boolean
      odd: string
      hasImg: boolean
    }>(`(() => {
      const card = document.querySelector('.fc-card[data-media-id=${JSON.stringify(exp.id)}]');
      if (!card) return { ok: false, name: '', kind: '', size: '', hasMark: false, odd: '', hasImg: false };
      const name = card.querySelector('.fc-name .sr-only')?.textContent || card.querySelector('.fc-name')?.textContent || '';
      const kind = card.querySelector('.fc-kind')?.textContent?.trim() || '';
      const size = card.querySelector('.fc-size')?.textContent?.trim() || '';
      const hasMark = ${exp.mark ? `!!card.querySelector('.fc-mark[data-mark=${JSON.stringify(exp.mark)}]')` : "true"};
      const odd = card.querySelector('.fc-odd')?.textContent?.trim() || '';
      const hasImg = !!card.querySelector('img');
      return { ok: true, name, kind, size, hasMark, odd, hasImg };
    })()`)
    bCheck(
      info.ok && info.name === exp.name && info.kind === exp.kind && /\d+\s*(B|KB|MB)/.test(info.size) && info.hasMark && !info.hasImg,
      `Card mismatch for ${exp.name}: ${JSON.stringify(info)}`,
    )
    if (exp.oddIncludes) {
      bCheck(info.odd.includes(exp.oddIncludes), `Card ${exp.name} missing odd sentence "${exp.oddIncludes}", got "${info.odd}"`)
    }
  }

  // Verify HTML named photo.png and all SVGs are NEVER drawn as <img> anywhere in the page
  const forbiddenImgs = await page.eval<string[]>(`(() => {
    const bad = new Set(${JSON.stringify([upFakePng.id, upHtml.id, upSvg.id, "legacy_svg", "legacy_png_svg"])});
    return [...document.querySelectorAll('img')].map(img => img.getAttribute('src') || '').filter(s => [...bad].some(id => s.includes(id)));
  })()`)
  bCheck(forbiddenImgs.length === 0, `HTML/SVG must never be drawn as <img>, found: ${JSON.stringify(forbiddenImgs)}`)

  // Verify real picture (pic.png) and sound (tone.wav) stay inline with quiet >=44px Download not overlapping controls
  await page.waitFor(`(() => { const i = document.querySelector('[data-media-id=${JSON.stringify(upPic.id)}] img'); return !!i && i.complete && i.naturalWidth > 0 })()`, { timeout: 10_000, label: "picture loaded" })
  const mediaCheck = await page.eval<{
    picImg: boolean
    picDlH: number
    picNoOverlap: boolean
    wavAudio: boolean
    wavDlH: number
    wavNoOverlap: boolean
  }>(`(() => {
    const pic = document.querySelector('[data-media-id=${JSON.stringify(upPic.id)}]');
    const img = pic?.querySelector('img');
    const picDl = pic?.querySelector('a[data-download="true"]');
    const imgR = img?.getBoundingClientRect();
    const picDlR = picDl?.getBoundingClientRect();
    const picNoOverlap = !!imgR && !!picDlR && (picDlR.top >= imgR.bottom - 1 || picDlR.left >= imgR.right - 1);

    const wav = document.querySelector('[data-media-id=${JSON.stringify(upWav.id)}]');
    const audio = wav?.querySelector('audio');
    const playBtn = wav?.querySelector('.vm-play');
    const wavDl = wav?.querySelector('a[data-download="true"]');
    const playR = playBtn?.getBoundingClientRect();
    const wavDlR = wavDl?.getBoundingClientRect();
    const wavNoOverlap = !!playR && !!wavDlR && (wavDlR.top >= playR.bottom - 1 || wavDlR.left >= playR.right - 1);

    return {
      picImg: !!img && img.complete && img.naturalWidth > 0,
      picDlH: picDlR?.height ?? 0,
      picNoOverlap,
      wavAudio: !!audio && !!playBtn && (playR?.height ?? 0) >= 43.5,
      wavDlH: wavDlR?.height ?? 0,
      wavNoOverlap,
    };
  })()`)
  bCheck(mediaCheck.picImg && mediaCheck.picDlH >= 43.5 && mediaCheck.picNoOverlap, `Picture card invalid: ${JSON.stringify(mediaCheck)}`)
  bCheck(mediaCheck.wavAudio && mediaCheck.wavDlH >= 43.5 && mediaCheck.wavNoOverlap, `Sound card invalid: ${JSON.stringify(mediaCheck)}`)

  // ---------------------------------------------------------------------------
  // 2. Open every non-PDF sample in the viewer and verify its code word & safety
  // ---------------------------------------------------------------------------
  const nonPdfViews: { id: string; name: string; codeWord: string; switchTab?: string; expectWarn?: string }[] = [
    { id: samplesByFile.get("brief.docx")!.id, name: "brief.docx", codeWord: "AMBER-LANTERN-41" },
    { id: samplesByFile.get("budget.xlsx")!.id, name: "budget.xlsx", codeWord: "COBALT-COMPASS-72", switchTab: "Details" },
    { id: samplesByFile.get("deck.pptx")!.id, name: "deck.pptx", codeWord: "VELVET-HARBOR-83" },
    { id: samplesByFile.get("orders.csv")!.id, name: "orders.csv", codeWord: "SAFFRON-QUARTZ-19" },
    { id: samplesByFile.get("calc.ts")!.id, name: "calc.ts", codeWord: "COPPER-PRISM-65" },
    { id: samplesByFile.get("bundle.zip")!.id, name: "bundle.zip", codeWord: "INDIGO-ANCHOR-96" },
    { id: upDocm.id, name: "macro.docm", codeWord: "CRIMSON-MACRO-31", expectWarn: "macros" },
    { id: upExe.id, name: "installer.exe", codeWord: "never opened or run", expectWarn: "Program file" },
    { id: upHtml.id, name: "evil.html", codeWord: "HTML-SAFE-CODE-88" },
    { id: upFakePng.id, name: "photo.png", codeWord: "FAKE-PNG-CODE-99", expectWarn: "Named as a picture, but it is a web page." },
    { id: upSvg.id, name: "evil.svg", codeWord: "SVG-SAFE-CODE-77" },
    { id: "legacy_txt", name: "legacy-note.txt", codeWord: "LEGACY-NO-KIND-11" },
  ]

  for (const item of nonPdfViews) {
    await openCard(page, item.id)
    if (item.switchTab) {
      await page.waitFor(`!!document.querySelector('[role="dialog"].vf-sheet [role="tab"]')`, { timeout: 6_000, label: `tabs for ${item.name}` })
      await page.eval(`(() => {
        const tabs = [...document.querySelectorAll('[role="dialog"].vf-sheet [role="tab"]')];
        tabs.find(t => t.textContent?.trim() === ${JSON.stringify(item.switchTab)})?.click();
      })()`)
    }
    await page.waitFor(
      `(document.querySelector('[role="dialog"].vf-sheet')?.textContent || '').includes(${JSON.stringify(item.codeWord)})`,
      { timeout: 8_000, label: `code word ${item.codeWord} in ${item.name}` },
    )
    if (item.expectWarn) {
      const hasWarn = await page.eval<boolean>(
        `(document.querySelector('[role="dialog"].vf-sheet .vf-banners')?.textContent || '').toLowerCase().includes(${JSON.stringify(item.expectWarn.toLowerCase())})`,
      )
      bCheck(hasWarn, `Viewer for ${item.name} missing warning banner "${item.expectWarn}"`)
    }
    bCheck(await page.eval<boolean>(`window.__ichorXss === undefined && document.title !== "PWNED"`), `No XSS after opening ${item.name}`)

    // Capture desktop viewer shots on brief.docx (dark & light) and verify viewer.css is loaded
    if (item.name === "brief.docx") {
      const styled = await page.eval<boolean>(`(() => {
        const back = document.querySelector('.vf-back');
        return !!back && getComputedStyle(back).position === 'fixed';
      })()`)
      bCheck(styled, "viewer.css styles must be active on opened viewer")
      if (shotsDir) {
        await page.shot(join(shotsDir, "files-viewer-1440-dark.png"))
        await page.setTheme("light")
        await Bun.sleep(100)
        await page.shot(join(shotsDir, "files-viewer-1440-light.png"))
        await page.setTheme("dark")
        await Bun.sleep(80)
      }
    }

    await closeViewerViaButton(page)
  }

  // Confirm pdf.js STILL has not been requested after opening every non-PDF file!
  const pdfStillZero = await page.eval<string[]>(`performance.getEntriesByType('resource').map(e => e.name).filter(n => n.includes(${JSON.stringify(PDF_PATH)}))`)
  bCheck(pdfStillZero.length === 0, `pdf.js must remain unrequested after opening non-PDFs, saw: ${JSON.stringify(pdfStillZero)}`)

  // ---------------------------------------------------------------------------
  // 3. Open guide.pdf -> pdf.js requested ONLY now, canvas pixels drawn, Escape & Back keep route
  // ---------------------------------------------------------------------------
  const pdfId = samplesByFile.get("guide.pdf")!.id
  await openCard(page, pdfId)
  await page.waitFor(`(() => {
    const p = document.querySelector('[role="dialog"].vf-sheet .vf-pdf-page[data-page="1"][data-drawn="true"]');
    const c = p?.querySelector('canvas');
    return !!c && c.width > 0 && c.height > 0;
  })()`, { timeout: 15_000, label: "guide.pdf page 1 canvas drawn" })

  const pdfResources = await page.eval<string[]>(`performance.getEntriesByType('resource').map(e => e.name).filter(n => n.includes(${JSON.stringify(PDF_PATH)}))`)
  bCheck(pdfResources.some(n => n.includes("pdf.min.mjs")), `pdf.min.mjs must be requested when PDF opens, saw: ${JSON.stringify(pdfResources)}`)
  bCheck(!pdfResources.some(n => n.endsWith(".wasm")), `No .wasm asset may be requested, saw: ${JSON.stringify(pdfResources)}`)

  const darkPixels = await page.eval<number>(`(() => {
    const c = document.querySelector('[role="dialog"].vf-sheet .vf-pdf-page[data-page="1"] canvas');
    if (!c) return 0;
    const ctx = c.getContext('2d');
    if (!ctx) return 0;
    const d = ctx.getImageData(0, 0, c.width, c.height).data;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) {
      if (d[i] < 220 || d[i + 1] < 220 || d[i + 2] < 220) n++;
    }
    return n;
  })()`)
  bCheck(darkPixels > 200, `guide.pdf page 1 canvas must have drawn pixels, got ${darkPixels}`)

  // Escape closes ONLY the viewer and leaves hash at #w/p1/chat
  const hashBeforeEsc = await page.eval<string>(`location.pathname`)
  await page.press("Escape")
  await page.waitFor(`!document.querySelector('[role="dialog"].vf-sheet')`, { timeout: 6_000, label: "Escape closes viewer" })
  bCheck((await page.eval<string>(`location.pathname`)) === hashBeforeEsc, `Escape changed route from ${hashBeforeEsc}`)

  // Browser Back closes ONLY the viewer and leaves hash at #w/p1/chat
  await openCard(page, samplesByFile.get("calc.ts")!.id)
  await page.eval(`history.back()`)
  await page.waitFor(`!document.querySelector('[role="dialog"].vf-sheet')`, { timeout: 6_000, label: "Back closes viewer" })
  bCheck((await page.eval<string>(`location.pathname`)) === hashBeforeEsc, `Back changed route from ${hashBeforeEsc}`)

  // ---------------------------------------------------------------------------
  // 4. Download byte-for-byte equality (SHA-256) for samples, picture, and sound
  // ---------------------------------------------------------------------------
  const downloadTargets: { id: string; name: string; hash: string }[] = [
    ...[...samplesByFile.values()].map(u => ({ id: u.id, name: u.name, hash: u.hash })),
    { id: upPic.id, name: upPic.name, hash: upPic.hash },
    { id: upWav.id, name: upWav.name, hash: upWav.hash },
    { id: upExe.id, name: upExe.name, hash: upExe.hash },
    { id: upDocm.id, name: upDocm.name, hash: upDocm.hash },
    { id: upHtml.id, name: upHtml.name, hash: upHtml.hash },
    { id: upFakePng.id, name: upFakePng.name, hash: upFakePng.hash },
    { id: upSvg.id, name: upSvg.name, hash: upSvg.hash },
    { id: "legacy_txt", name: "legacy-note.txt", hash: sha256(LEGACY_TXT_BYTES) },
  ]
  for (const t of downloadTargets) {
    const dl = await fetchDownloadViaLink(page, t.id)
    bCheck(
      dl.href.endsWith("?download=1") && dl.status === 200 && dl.disposition.toLowerCase().startsWith("attachment;") && dl.hash === t.hash,
      `Download verification failed for ${t.name}: status=${dl.status} href=${dl.href} disp=${dl.disposition} hashMatch=${dl.hash === t.hash}`,
    )
  }

  // ---------------------------------------------------------------------------
  // 5. Desktop & Phone screenshots + 360px / 390px (touch) / 1440px dark & light layout checks
  // ---------------------------------------------------------------------------
  const viewports: { name: string; vp: { width: number; height: number; scale: number; mobile: boolean; touch: boolean } }[] = [
    { name: "1440px", vp: { width: 1440, height: 900, scale: 1, mobile: false, touch: false } },
    { name: "390px", vp: { width: 390, height: 844, scale: 2, mobile: true, touch: true } },
    { name: "360px", vp: { width: 360, height: 800, scale: 2, mobile: true, touch: true } },
  ]

  for (const { name: vpName, vp } of viewports) {
    await page.setViewport(vp)
    for (const theme of ["dark", "light"] as const) {
      await page.setTheme(theme)
      await Bun.sleep(100)

      // Scroll the chat's scrollable container all the way to the bottom so the showcase message (Word, zip, program) is fully visible
      await page.eval(`(() => {
        const el = document.querySelector('[data-media-id=${JSON.stringify(upExe.id)}]');
        let p = el?.parentElement;
        while (p) {
          if (p.scrollHeight > p.clientHeight + 4) {
            p.scrollTop = p.scrollHeight;
            break;
          }
          p = p.parentElement;
        }
      })()`)
      await Bun.sleep(60)

      const layout = await page.eval<{
        docOverflow: boolean
        streamOverflow: boolean
        smallTargets: { cls: string; w: number; h: number }[]
        longCardOk: boolean
        longTailVisible: boolean
        longCardRight: number
        winW: number
      }>(`(() => {
        const winW = window.innerWidth;
        const docOverflow = document.documentElement.scrollWidth > winW + 1;
        const stream = document.querySelector('.gchat-stream');
        const streamOverflow = !!stream && stream.scrollWidth > stream.clientWidth + 1;
        const smallTargets = [];
        for (const el of document.querySelectorAll('.fc-open, .fc-dl, .fc-media-dl')) {
          const r = el.getBoundingClientRect();
          if (r.width === 0 && r.height === 0) continue;
          if (r.height < 43.5 || r.width < 43.5) {
            smallTargets.push({ cls: el.className, w: Math.round(r.width * 10) / 10, h: Math.round(r.height * 10) / 10 });
          }
        }
        const longCard = document.querySelector('.fc-card[data-media-id=${JSON.stringify(upLong.id)}]');
        const longR = longCard?.getBoundingClientRect();
        const tail = longCard?.querySelector('.filename-tail');
        const tailR = tail?.getBoundingClientRect();
        return {
          docOverflow,
          streamOverflow,
          smallTargets,
          longCardOk: !!longR && longR.left >= -1 && longR.right <= winW + 1 && longR.height >= 44,
          longTailVisible: !!tail && (tail.textContent || '').endsWith('.txt') && !!tailR && tailR.width > 0 && tailR.right <= (longR?.right ?? 0) + 1,
          longCardRight: Math.round(longR?.right ?? -1),
          winW,
        };
      })()`)

      bCheck(!layout.docOverflow && !layout.streamOverflow, `${vpName} ${theme}: horizontal overflow detected: ${JSON.stringify(layout)}`)
      bCheck(layout.smallTargets.length === 0, `${vpName} ${theme}: tap targets under 44px: ${JSON.stringify(layout.smallTargets)}`)
      bCheck(layout.longCardOk && layout.longTailVisible, `${vpName} ${theme}: 200-letter filename card broken: ${JSON.stringify(layout)}`)

      if (shotsDir && (vpName === "390px" || vpName === "1440px")) {
        await page.shot(join(shotsDir, `files-chat-${vpName}-${theme}.png`))
      }
    }
  }

  // Test real touch tap at 390px to open the viewer + capture 390px dark/light viewer shots + check viewer overflow & buttons
  await page.setViewport({ width: 390, height: 844, scale: 2, mobile: true, touch: true })
  await page.setTheme("dark")
  await Bun.sleep(80)
  await openCard(page, samplesByFile.get("brief.docx")!.id, true)
  await page.waitFor(`(document.querySelector('[role="dialog"].vf-sheet')?.textContent || '').includes('AMBER-LANTERN-41')`, { timeout: 8_000, label: "touch tap opened brief.docx" })
  const phoneViewer = await page.eval<{ overflow: boolean; smallBtns: number }>(`(() => {
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
    const smallBtns = [...document.querySelectorAll('[role="dialog"].vf-sheet .vf-btn')].filter(el => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && (r.width < 43.5 || r.height < 43.5);
    }).length;
    return { overflow, smallBtns };
  })()`)
  bCheck(!phoneViewer.overflow && phoneViewer.smallBtns === 0, `390px viewer layout issue: ${JSON.stringify(phoneViewer)}`)
  if (shotsDir) {
    await page.shot(join(shotsDir, "files-viewer-390px-dark.png"))
    await page.setTheme("light")
    await Bun.sleep(100)
    await page.shot(join(shotsDir, "files-viewer-390px-light.png"))
    await page.setTheme("dark")
  }
  await closeViewerViaButton(page)

  // ---------------------------------------------------------------------------
  // 6. Quest page (#w/p1/quest/q1): legacy files open, SVG not drawn, Escape keeps quest route
  // ---------------------------------------------------------------------------
  await page.setViewport({ width: 390, height: 844, scale: 2, mobile: true, touch: true })
  await page.goto(`${ichor.url}/#w/p1/quest/q1`)
  await page.waitFor(`!!document.querySelector('.fc-card[data-media-id="legacy_txt"]') && !!document.querySelector('.fc-card[data-media-id="legacy_svg"]')`, { timeout: 10_000, label: "quest page file cards" })

  const questCheck = await page.eval<{ overflow: boolean; svgImgs: number }>(`(() => ({
    overflow: document.documentElement.scrollWidth > window.innerWidth + 1,
    svgImgs: [...document.querySelectorAll('img')].filter(i => (i.getAttribute('src') || '').includes('legacy_svg')).length,
  }))()`)
  bCheck(!questCheck.overflow && questCheck.svgImgs === 0, `Quest page attachment check failed: ${JSON.stringify(questCheck)}`)

  await openCard(page, "legacy_txt", true)
  await page.waitFor(`(document.querySelector('[role="dialog"].vf-sheet')?.textContent || '').includes('LEGACY-NO-KIND-11')`, { timeout: 8_000, label: "quest page legacy file opened" })
  await page.press("Escape")
  await page.waitFor(`!document.querySelector('[role="dialog"].vf-sheet')`, { timeout: 6_000, label: "Escape closed quest viewer" })
  bCheck((await page.eval<string>(`location.pathname`)) === "/forge/1-attachments-on-quest-page", "Escape in quest page viewer must keep quest route")

  // ---------------------------------------------------------------------------
  // 7. Direct navigation to HTML & SVG media URLs leaves no XSS mark
  // ---------------------------------------------------------------------------
  for (const [labelName, mediaId] of [["evil.html", upHtml.id], ["evil.svg", upSvg.id], ["photo.png (HTML)", upFakePng.id]] as const) {
    await page.goto(`${ichor.url}/media/${mediaId}`)
    const safe = await page.eval<boolean>(`window.__ichorXss === undefined && document.title !== "PWNED" && document.querySelectorAll('script').length === 0`)
    bCheck(safe, `Direct open of /media/${mediaId} (${labelName}) executed script or rendered HTML`)
  }

  // ---------------------------------------------------------------------------
  // 8. A member in their God: can view and download its files, gets 404 for those of another
  // ---------------------------------------------------------------------------
  guestPage = await launchPage({ chromeBin, viewport: { width: 390, height: 844, scale: 2, mobile: true, touch: true }, theme: "dark" })
  const [gName, ...gRest] = guestCookie.split("=")
  await guestPage.cdp("Network.setCookie", {
    name: gName!,
    value: gRest.join("="),
    url: ichor.url,
    httpOnly: true,
    sameSite: "Lax",
  })
  await guestPage.goto(`${ichor.url}/#w/hall/chat`)
  await guestPage.waitFor(
    `!!document.querySelector('.fc-card[data-media-id=${JSON.stringify(hallDoc.id)}]') && !!document.querySelector('[data-media-id=${JSON.stringify(hallPic.id)}] img')`,
    { timeout: 12_000, label: "guest attachments rendered" },
  )

  // Guest opens Word document in viewer
  await openCard(guestPage, hallDoc.id, true)
  await guestPage.waitFor(`(document.querySelector('[role="dialog"].vf-sheet')?.textContent || '').includes('AMBER-LANTERN-41')`, { timeout: 8_000, label: "guest viewer shows AMBER-LANTERN-41" })
  await guestPage.press("Escape")
  await guestPage.waitFor(`!document.querySelector('[role="dialog"].vf-sheet')`, { timeout: 6_000, label: "guest Escape closes viewer" })
  bCheck((await guestPage.eval<string>(`location.pathname`)) === "/hall/chat", "Guest Escape must leave the route untouched")

  // Guest downloads files with matching bytes
  const gDocDl = await fetchDownloadViaLink(guestPage, hallDoc.id)
  const gPicDl = await fetchDownloadViaLink(guestPage, hallPic.id)
  bCheck(gDocDl.status === 200 && gDocDl.hash === hallDoc.hash, `Guest doc download mismatch: ${JSON.stringify(gDocDl)}`)
  bCheck(gPicDl.status === 200 && gPicDl.hash === hallPic.hash, `Guest pic download mismatch: ${JSON.stringify(gPicDl)}`)

  // Guest gets 404 for owner's workspace file of another God
  const ownerBriefId = samplesByFile.get("brief.docx")!.id
  const guestBlocked = await guestPage.eval<{ raw: number; dl: number; view: number }>(`(async () => {
    const a = await fetch('/media/${ownerBriefId}');
    const b = await fetch('/media/${ownerBriefId}?download=1');
    const c = await fetch('/media/${ownerBriefId}/view');
    return { raw: a.status, dl: b.status, view: c.status };
  })()`)
  bCheck(
    guestBlocked.raw === 404 && guestBlocked.dl === 404 && guestBlocked.view === 404,
    `Guest must get 404 for a file of another God, got: ${JSON.stringify(guestBlocked)}`,
  )

  // Guest layout at 390px has no horizontal overflow
  const guestOverflow = await guestPage.eval<boolean>(`document.documentElement.scrollWidth > window.innerWidth + 1`)
  bCheck(!guestOverflow, "Guest page scrolled sideways at 390px")

  const secs = ((Date.now() - tStart) / 1000).toFixed(1)
  console.log(`All ${browserChecks} browser checks in deploy/tests/files-chat.ts passed in ${secs}s.`)
} finally {
  await guestPage?.close()
  await page?.close()
  await ichor?.close()
}
