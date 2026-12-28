/**
 * End-to-end Chromium touch page test for Quest 19 (Pictures, videos, resumable uploads, and marking):
 * - Starts the real Ichor server (`src/main.ts`) with throwaway data and a local stand-in speech service.
 * - Tests phone touch (390x844, plus 360px overflow check) and desktop (1440x900) in dark & light themes:
 *   1. Real samples: photo.heic (tiled/rotated + GPS), turned.jpg (rotated + GPS), screen.png (sharp text),
 *      talk.mp4 (stills + speech), silent.mp4 (stills, no error), broken.jpg, broken.heic, broken.mp4.
 *   2. Verifies stored files on disk/DB: content type, size, no GPS/location, upright pixels, HEIF worker on-demand only.
 *   3. Verifies marking in six places with touch:
 *      - attached picture in tray (original kept, copy not re-encoded, 10-file limit keeps drawing open and says so)
 *      - picture in a message (opens in Ichor's Picture viewer, not a new tab; old HEIC stays a saveable file)
 *      - picture in a room as a guest (uploads with that room, guest cannot read owner's workspace files)
 *      - proof picture on QuestPage (same Picture viewer, Attach opens God's workspace with quest prefix, keeps existing draft, unsent)
 *      - God's [pictures 12] and the Proof tab's standalone Pictures plate in another workspace
 *        (exact prefix, draft and original kept, unsent copy, discard keeps tray, long drafts keep drawing, archived viewers have no Mark)
 *   4. Cancel upload mid-flight, go offline mid-upload and resume when online, reload survival (ready vs in-flight),
 *      >500 MB pre-upload refusal (0 requests), SVG/HTML safety, voice recording transcription via /media/up,
 *      and hanging speech service bounded wait (early Send waits then sends with stills + missing note).
 *   5. Optional `--shots` flag writes phone/desktop dark/light screenshots into `$HOME/ichor/shots/`.
 */
import { createHash } from "node:crypto"
import { closeSync, existsSync, ftruncateSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync, writeSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { sniff } from "../../src/media.ts"
import { ATTACHMENT_MAX_BYTES } from "../../src/limits.ts"
import type { Media, Message, Project, Quest, User } from "../../src/types.ts"
import { findChromium, launchPage, startIchor, type IchorServer, type Page } from "../page-kit.ts"

const REPO = resolve(import.meta.dir, "../..")
const SAMPLES = join(REPO, "deploy/tests/samples")
const WANT_SHOTS = process.argv.includes("--shots") || process.env.ICHOR_MEDIA_SHOTS === "1"
const SHOTS_DIR = process.env.ICHOR_SHOTS_DIR || join(homedir(), "ichor", "shots")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(`media-page check failed: ${what}`)
}

function sha256Hex(bytes: Uint8Array | string): string {
  return createHash("sha256").update(bytes).digest("hex")
}

/** Checks JPEG bytes for any EXIF GPS IFD tag (0x8825) or XMP GPS markers. */
function hasJpegLocation(bytes: Uint8Array): boolean {
  const txt = Buffer.from(bytes).toString("latin1")
  if (/exif:GPS|GPSLatitude|GPSLongitude|photoshop:City/i.test(txt)) return true
  // Scan APP1 Exif segments for GPS IFD pointer tag 0x8825.
  let off = 2
  while (off + 4 < bytes.length && bytes[off] === 0xff) {
    const marker = bytes[off + 1]!
    if (marker === 0xda || marker === 0xd9) break
    const len = (bytes[off + 2]! << 8) | bytes[off + 3]!
    if (len < 2 || off + 2 + len > bytes.length) break
    if (marker === 0xe1 && txt.slice(off + 4, off + 10) === "Exif\0\0") {
      const tiff = bytes.subarray(off + 10, off + 2 + len)
      if (tiff.length >= 8) {
        const le = tiff[0] === 0x49 && tiff[1] === 0x49
        const u16 = (i: number) => le ? (tiff[i]! | (tiff[i + 1]! << 8)) : ((tiff[i]! << 8) | tiff[i + 1]!)
        const u32 = (i: number) => le
          ? ((tiff[i]! | (tiff[i + 1]! << 8) | (tiff[i + 2]! << 16) | (tiff[i + 3]! << 24)) >>> 0)
          : (((tiff[i]! << 24) | (tiff[i + 1]! << 16) | (tiff[i + 2]! << 8) | tiff[i + 3]!) >>> 0)
        const ifd0 = u32(4)
        if (ifd0 + 2 <= tiff.length) {
          const count = u16(ifd0)
          for (let i = 0; i < count; i++) {
            const e = ifd0 + 2 + i * 12
            if (e + 12 > tiff.length) break
            if (u16(e) === 0x8825) return true
          }
        }
      }
    }
    off += 2 + len
  }
  return false
}

/** Reads JPEG SOF dimensions and EXIF orientation (1 if absent). */
function jpegInfo(bytes: Uint8Array): { width: number; height: number; orientation: number } {
  let width = 0, height = 0, orientation = 1
  const txt = Buffer.from(bytes).toString("latin1")
  let off = 2
  while (off + 4 < bytes.length && bytes[off] === 0xff) {
    const marker = bytes[off + 1]!
    if (marker === 0xda || marker === 0xd9) break
    const len = (bytes[off + 2]! << 8) | bytes[off + 3]!
    if (len < 2 || off + 2 + len > bytes.length) break
    if (marker === 0xe1 && txt.slice(off + 4, off + 10) === "Exif\0\0") {
      const tiff = bytes.subarray(off + 10, off + 2 + len)
      if (tiff.length >= 8) {
        const le = tiff[0] === 0x49 && tiff[1] === 0x49
        const u16 = (i: number) => le ? (tiff[i]! | (tiff[i + 1]! << 8)) : ((tiff[i]! << 8) | tiff[i + 1]!)
        const u32 = (i: number) => le
          ? ((tiff[i]! | (tiff[i + 1]! << 8) | (tiff[i + 2]! << 16) | (tiff[i + 3]! << 24)) >>> 0)
          : (((tiff[i]! << 24) | (tiff[i + 1]! << 16) | (tiff[i + 2]! << 8) | tiff[i + 3]!) >>> 0)
        const ifd0 = u32(4)
        if (ifd0 + 2 <= tiff.length) {
          const count = u16(ifd0)
          for (let i = 0; i < count; i++) {
            const e = ifd0 + 2 + i * 12
            if (e + 12 > tiff.length) break
            if (u16(e) === 0x0112) orientation = u16(e + 8)
          }
        }
      }
    } else if (marker >= 0xc0 && marker <= 0xc3 && off + 9 <= bytes.length) {
      height = (bytes[off + 5]! << 8) | bytes[off + 6]!
      width = (bytes[off + 7]! << 8) | bytes[off + 8]!
    }
    off += 2 + len
  }
  return { width, height, orientation }
}

// Newly uploaded media lives in Files. Older seeded attachments still live on disk.
function storedBytes(server: IchorServer, key: string): Uint8Array {
  return server.ts.objectBytes("ichor_media", key) ?? readFileSync(join(server.home, "media", key))
}

/** Reads docs directly from the running server's fake TerraScale store. */
function readDbDocs<T>(server: IchorServer, kind: string): T[] {
  return server.ts.docs<T>(kind)
}

async function checkNoHorizontalScroll(page: Page, label: string) {
  const res = await page.eval<{ sw: number; iw: number }>(`({ sw: document.documentElement.scrollWidth, iw: window.innerWidth })`)
  need(res.sw <= res.iw + 1, `${label}: horizontal overflow scrollWidth=${res.sw} > innerWidth=${res.iw}`)
}

async function checkWaitingTrayVisible(page: Page, label: string, opts?: { desktop?: boolean }) {
  await checkNoHorizontalScroll(page, label)
  const res = await page.eval<{
    iw: number
    ih: number
    waitFound: boolean
    waitInScreen: boolean
    waitRect?: { l: number; r: number; t: number; b: number; w: number; h: number }
    trayRect?: { l: number; r: number; t: number; b: number }
    sendRect?: { l: number; r: number; t: number; b: number; w: number; h: number }
    sendInScreen: boolean
    dictateInScreen: boolean
    removeH: number
  }>(`(() => {
    const iw = window.innerWidth, ih = window.innerHeight;
    const tray = document.querySelector(".tray");
    const tr = tray?.getBoundingClientRect();
    const candidates = [
      ...document.querySelectorAll(".tray li[data-wait] small"),
      ...document.querySelectorAll(".tray-status"),
    ].filter(el => (el.textContent ?? "").includes("Waits for the connection, then goes on"));
    let waitInScreen = false;
    let waitRect;
    for (const el of candidates) {
      const r = el.getBoundingClientRect();
      const rect = { l: Math.round(r.left), r: Math.round(r.right), t: Math.round(r.top), b: Math.round(r.bottom), w: Math.round(r.width), h: Math.round(r.height) };
      if (!waitRect) waitRect = rect;
      const inViewport = r.width > 0 && r.height > 0 && r.left >= -1 && r.right <= iw + 1 && r.top >= -1 && r.bottom <= ih + 1;
      const insideTray = !el.closest(".tray") || (!!tr && r.left >= tr.left - 1 && r.right <= tr.right + 1 && r.top >= tr.top - 1 && r.bottom <= tr.bottom + 1);
      if (inViewport && insideTray) {
        waitInScreen = true;
        waitRect = rect;
        break;
      }
    }
    const send = document.querySelector(".say .send");
    const sr = send?.getBoundingClientRect();
    const sendInScreen = !!sr && sr.width > 0 && sr.height > 0 && sr.left >= -1 && sr.right <= iw + 1 && sr.top >= -1 && sr.bottom <= ih + 1;
    const dict = document.querySelector(".say .voice-btn");
    const dr = dict?.getBoundingClientRect();
    const dictateInScreen = !dict || (!!dr && dr.width > 0 && dr.height > 0 && dr.left >= -1 && dr.right <= iw + 1 && dr.top >= -1 && dr.bottom <= ih + 1);
    const rem = document.querySelector(".tray li[data-wait] .tray-remove")?.getBoundingClientRect();
    return {
      iw, ih,
      waitFound: candidates.length > 0,
      waitInScreen,
      waitRect,
      trayRect: tr ? { l: Math.round(tr.left), r: Math.round(tr.right), t: Math.round(tr.top), b: Math.round(tr.bottom) } : undefined,
      sendRect: sr ? { l: Math.round(sr.left), r: Math.round(sr.right), t: Math.round(sr.top), b: Math.round(sr.bottom), w: Math.round(sr.width), h: Math.round(sr.height) } : undefined,
      sendInScreen,
      dictateInScreen,
      removeH: Math.round(rem?.height ?? 0),
    };
  })()`)
  need(res.waitFound, `${label}: waiting text element not found: ${JSON.stringify(res)}`)
  need(res.waitInScreen, `${label}: waiting file text lies outside screen or clipped by tray: ${JSON.stringify(res)}`)
  need(res.sendInScreen, `${label}: Send button not inside screen: ${JSON.stringify(res)}`)
  need(res.dictateInScreen, `${label}: Dictate button not inside screen: ${JSON.stringify(res)}`)
  if (!opts?.desktop) {
    need((res.sendRect?.h ?? 0) >= 44 && res.removeH >= 44, `${label}: touch targets smaller than 44px: ${JSON.stringify(res)}`)
  }
}

async function clickCenter(page: Page, selector: string, opts?: { touch?: boolean }) {
  const rect = await page.eval<{ x: number; y: number; w: number; h: number; hit: string; inside: boolean; trayRect?: any } | null>(`(() => {
    const el = document.querySelector(${JSON.stringify(selector)});
    if (!el) return null;
    el.scrollIntoView({ block: "nearest", inline: "center" });
    const r = el.getBoundingClientRect();
    const x = r.left + r.width / 2, y = r.top + r.height / 2;
    const hit = document.elementFromPoint(x, y);
    const inside = !!hit && (hit === el || el.contains(hit));
    const tray = el.closest(".tray")?.getBoundingClientRect();
    return { x, y, w: r.width, h: r.height, hit: hit ? (hit.tagName + "." + hit.className) : "none", inside, trayRect: tray ? { l: tray.left, r: tray.right, t: tray.top, b: tray.bottom } : undefined };
  })()`)
  need(rect && rect.w > 0 && rect.h > 0, `Element not visible: ${selector}`)
  if (!rect.inside) throw new Error(`Element covered or clipped for ${selector}: ${JSON.stringify(rect)}`)
  if (opts?.touch) await page.tap({ x: rect.x, y: rect.y })
  else {
    await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x: rect.x, y: rect.y, button: "left", buttons: 1, clickCount: 1 })
    await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x: rect.x, y: rect.y, button: "left", buttons: 0, clickCount: 1 })
  }
  return rect
}

async function drawOnOpenMark(page: Page, opts?: { touch?: boolean }) {
  try {
    await page.waitFor(`!!document.querySelector(".mark-dialog[open] .mark-photo")`, { timeout: 12_000, label: "Mark dialog ready" })
  } catch (e) {
    const diag = await page.eval<unknown>(`({
      open: !!document.querySelector(".mark-dialog[open]"),
      empty: document.querySelector(".mark-dialog .mark-empty")?.textContent ?? null,
      banner: document.querySelector(".mark-dialog .mark-banner")?.textContent ?? null,
      trayCount: document.querySelectorAll(".tray li").length,
      errs: window.__errs ?? [],
      scroll: { sx: window.scrollX, sy: window.scrollY, trayL: document.querySelector(".tray")?.scrollLeft },
    })`)
    throw new Error(`${(e as Error).message} — diag=${JSON.stringify(diag)}`)
  }
  const stage = await page.eval<{ x: number; y: number; w: number; h: number }>(`(() => {
    const r = document.querySelector(".mark-stage").getBoundingClientRect();
    return { x: r.left, y: r.top, w: r.width, h: r.height };
  })()`)
  const pts: [number, number][] = [
    [stage.x + stage.w * 0.25, stage.y + stage.h * 0.35],
    [stage.x + stage.w * 0.55, stage.y + stage.h * 0.45],
    [stage.x + stage.w * 0.72, stage.y + stage.h * 0.6],
  ]
  if (opts?.touch) await page.drag(pts, { steps: 6, delayMs: 12 })
  else await page.mouseDrag(pts, { steps: 6, delayMs: 12 })
  await page.waitFor(`!document.querySelector('.mark-top .mark-btn-go')?.disabled`, { timeout: 5_000, label: "Attach enabled after stroke" })
}

const messageShot = ".md-pictures .shot-open"
const picturesFold = '[data-tab="proof"] details.gq-fold:has([data-target="shots"])'
const plateShot = '[data-tab="proof"] [data-target="shots"] .jf-shot-btn'
const markButton = '.pic-dialog[open] button[aria-label="Mark picture"]'
const closePicture = '.pic-dialog[open] button[aria-label="Close picture"]'

async function setDraft(page: Page, words: string) {
  await page.eval(`(() => {
    const ta = document.querySelector(".say textarea");
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
    setter.call(ta, ${JSON.stringify(words)});
    ta.dispatchEvent(new Event("input", { bubbles: true }));
  })()`)
  await page.waitFor(`document.querySelector(".say textarea")?.value === ${JSON.stringify(words)}`, { label: "Draft set" })
}

async function clearDraft(page: Page) {
  await clickCenter(page, ".tray li .tray-remove", { touch: true })
  await page.waitFor(`!document.querySelector(".tray li")`, { label: "Quest tray cleared" })
  await setDraft(page, "")
}

async function waitForPictureTarget(page: Page, selector: string) {
  // Draft and tray changes resize the chat after React commits. Scroll the lazy
  // image into view and wait for a stable touch target before sending a real tap.
  await page.waitFor(`(async () => {
    const button = document.querySelector(${JSON.stringify(selector)})
    if (!button || document.querySelector(".app > main")?.getAnimations().length) return false
    button.scrollIntoView({ block: "center", behavior: "instant" })
    const frame = () => new Promise(requestAnimationFrame)
    await frame()
    const before = button.getBoundingClientRect()
    await frame()
    const after = button.getBoundingClientRect()
    const img = button.querySelector("img")
    return button.isConnected && img?.complete && img.naturalWidth > 0 &&
      before.x === after.x && before.y === after.y && before.width === after.width && before.height === after.height &&
      button.contains(document.elementFromPoint(after.x + after.width / 2, after.y + after.height / 2))
  })()`, { label: `${selector} visible and still` })
}

async function openQuestPicture(page: Page, quest: Quest, selector: string) {
  const path = selector === plateShot ? `quest/${quest.id}/proof` : "chat"
  const hash = `#w/${quest.project}/${path}`
  if (selector === plateShot) {
    await page.eval(`location.hash = ${JSON.stringify(hash)}`)
    const fold = `document.querySelector(${JSON.stringify(picturesFold)})`
    await page.waitFor(`!!${fold}`, { label: `${hash} has a Pictures disclosure` })
    need(!await page.eval<boolean>(`${fold}.open`), `${hash} Pictures must be collapsed on arrival`)
    await clickCenter(page, picturesFold + " > summary", { touch: true })
    await page.waitFor(`${fold}?.open`, { label: `${hash} Pictures opened on tap` })
  }
  const shot = quest.shots![0]!
  await page.waitFor(`document.querySelector(${JSON.stringify(selector + " img")})?.getAttribute("src") === "/media/${shot.id}"`,
    { label: `${hash} shows ${shot.id} in ${selector}` })
  await waitForPictureTarget(page, selector)
  await clickCenter(page, selector, { touch: true })
  await page.waitFor(`document.querySelector(".pic-dialog[open] .pic-photo")?.getAttribute("src") === "/media/${shot.id}"`,
    { label: `${hash} picture ready` })
}

async function discardQuestDrawing(page: Page, quest: Quest, selector: string) {
  await clickCenter(page, '.mark-dialog[open] .mark-top button[aria-label="Close"]', { touch: true })
  await page.waitFor(`!!document.querySelector(".mark-confirm")`, { label: "Confirm discard" })
  await clickCenter(page, ".mark-confirm .mark-btn-go", { touch: true })
  await page.waitFor(`!document.querySelector(".mark-dialog[open]")`, { label: "Drawing discarded" })
  await clickCenter(page, closePicture, { touch: true })
  await page.waitFor(`!document.querySelector(".pic-dialog[open]")`, { label: "Picture closed" })
  if (selector === plateShot) await page.eval(`location.hash = "#w/${quest.project}/chat"`)
  await page.waitFor(`!!document.querySelector(".say textarea")`, { label: "Back to draft" })
}

async function checkLongQuestDraft(page: Page, quest: Quest, selector: string) {
  const words = "Note ".repeat(3994) + "ENDOFNOTES" // 19,980 characters before the quest line
  await setDraft(page, words)
  await openQuestPicture(page, quest, selector)
  await clickCenter(page, markButton, { touch: true })
  await drawOnOpenMark(page, { touch: true })
  const uploads = () => page.eval<number>(`performance.getEntriesByType("resource").filter(r => r.name.includes("/media/up")).length`)
  const before = await uploads()
  await clickCenter(page, ".mark-dialog[open] .mark-top .mark-btn-go", { touch: true })
  await page.waitFor(`document.querySelector('.mark-dialog[open] .mark-banner[role="alert"]')?.textContent.includes("20,000") &&
    document.querySelector('.mark-dialog[open] button[aria-label="Undo"]:enabled') &&
    !!document.querySelector('.mark-dialog[open] .mark-top .mark-btn-go:enabled')`,
    { label: `${selector} explains the draft limit and keeps the drawing editable` })
  await discardQuestDrawing(page, quest, selector)
  need(await page.eval<string>(`document.querySelector(".say textarea").value`) === words, `${selector} truncated the long draft`)
  need(await page.eval<boolean>(`!document.querySelector(".tray li")`) && await uploads() === before,
    `${selector} attached or uploaded despite the draft limit`)
  await setDraft(page, "")
}

async function checkQuestMark(page: Page, server: IchorServer, quest: Quest, selector: string, message: Message, original: Uint8Array, chat: string) {
  const words = `Keep these notes for ${quest.title}.`
  const expected = `About quest ${quest.n}, "${quest.title}": \n${words}`
  const shot = quest.shots![0]!
  const media = () => readDbDocs<Media>(server, "media")
  const messages = () => readDbDocs<Message>(server, "message").filter(m => m.from === "you")
  const before = new Set(media().map(m => m.id))
  const sent = messages().length
  if (await page.eval<string>("location.pathname") !== chat) await page.eval(`location.hash = "#w/${quest.project}/chat"`)
  await page.waitFor(`!!document.querySelector('[data-msg="${message.id}"]') &&
    !!document.querySelector(".say textarea") && !document.querySelector(".tray li")`, { label: `${chat} empty tray` })
  await setDraft(page, words)
  await openQuestPicture(page, quest, selector)
  await clickCenter(page, markButton, { touch: true })
  await drawOnOpenMark(page, { touch: true })
  await clickCenter(page, ".mark-dialog[open] .mark-top .mark-btn-go", { touch: true })
  await page.waitFor(`location.pathname === ${JSON.stringify(chat)} && !document.querySelector(".pic-dialog[open]") &&
    document.querySelectorAll(".tray li").length === 1 && !!document.querySelector('.tray li[data-state="ready"][data-media-id]')`,
    { timeout: 12_000, label: `${selector} uploaded one copy to ${chat}` })
  const id = await page.eval<string>(`document.querySelector(".tray li").dataset.mediaId`)
  // The upload response can reach the tray before the asynchronous document write.
  const deadline = Date.now() + 5000
  let copy = media().find(m => m.id === id)
  while (!copy && Date.now() < deadline) {
    await Bun.sleep(25)
    copy = media().find(m => m.id === id)
  }
  need(copy && !before.has(id) && copy.project === quest.project && copy.name.includes("-marked"),
    `${selector} wrong marked copy: ${JSON.stringify(copy)}`)
  const bytes = (key: string) => storedBytes(server, key)
  need(sha256Hex(bytes(shot.id)) === sha256Hex(original) && sha256Hex(bytes(id)) !== sha256Hex(original),
    `${selector} original changed or copy identical`)
  const checkDraft = async () => {
    const draft = await page.eval<string>(`document.querySelector(".say textarea")?.value ?? ""`)
    need(draft === expected, `${selector} expected ${JSON.stringify(expected)}, got ${JSON.stringify(draft)}`)
    const ids = await page.eval<string[]>(`[...document.querySelectorAll(".tray li")].map(li => li.dataset.mediaId)`)
    need(ids.length === 1 && ids[0] === id && messages().length === sent, `${selector} changed tray or sent a message`)
  }
  await checkDraft()

  // Discard a second drawing with a populated draft and tray.
  const uploaded = media().length
  await openQuestPicture(page, quest, selector)
  await clickCenter(page, markButton, { touch: true })
  await drawOnOpenMark(page, { touch: true })
  await discardQuestDrawing(page, quest, selector)
  await checkDraft()
  need(media().length === uploaded, `${selector} discard uploaded a copy`)
  await clearDraft(page)
  await checkLongQuestDraft(page, quest, selector)
  need(media().length === uploaded && messages().length === sent, `${selector} long draft uploaded or sent`)
}

async function main() {
  const chrome = findChromium()
  need(chrome, "Chromium not found")

  // Stand-in speech service: returns real transcript normally, or hangs forever when `speechHang = true`.
  let speechHang = false
  let speechCalls = 0
  const speechServer = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    async fetch(r) {
      const url = new URL(r.url)
      if (url.pathname === "/audio/transcriptions" && r.method === "POST") {
        speechCalls++
        if (speechHang) {
          await new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 120_000)
            r.signal.addEventListener("abort", () => { clearTimeout(timer); resolve() }, { once: true })
          })
          return new Response("timed out", { status: 504 })
        }
        const form = await r.formData()
        const f = form.get("file")
        const fname = f instanceof File ? f.name : "audio"
        const text = fname.startsWith("voice-")
          ? "Check the harbor lights at dusk."
          : "The harbor beacon turns amber before the cargo ferry docks at pier seven."
        return Response.json({ text })
      }
      return new Response("not found", { status: 404 })
    },
  })

  const tmpFiles = mkdtempSync(join(tmpdir(), "ichor-media-page-"))
  const now = Date.now()

  const proj: Project = {
    id: "proj-1",
    name: "Harbor",
    url: "https://example.invalid/harbor.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: { god: "claudeAgent/claude-opus-5-6:medium", leader: "claudeAgent/claude-opus-5-6:high", party: "claudeAgent/claude-opus-5-6:medium", judge: "claudeAgent/claude-opus-5-6:high", helper: "claudeAgent/claude-haiku-5-5:low" },
  }
  const guestUser: User = { id: "guest-1", name: "Marina", email: "marina@example.invalid", role: "guest", at: now - 60_000 }
  const ownerUser: User = { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: now - 120_000 }
  const sharedProj: Project = {
    ...proj,
    id: "proj-2",
    name: "Pier Crew",
    url: "https://example.invalid/pier.git",
    members: ["guest-1"],
  }

  const seedScreenPath = join(SAMPLES, "screen.png")
  const seedTurnedPath = join(SAMPLES, "turned.jpg")
  const seedHeicPath = join(SAMPLES, "photo.heic")
  const seedScreenBytes = readFileSync(seedScreenPath)
  const seedTurnedBytes = readFileSync(seedTurnedPath)
  const seedHeicBytes = readFileSync(seedHeicPath)

  const mediaMsgPic: Media = { id: "m_msg_pic", name: "dashboard.png", type: "image/png", size: seedScreenBytes.length, by: "owner", at: now - 50_000, project: "proj-1" }
  const mediaOldHeic: Media = { id: "m_old_heic", name: "legacy.heic", type: "image/heic", size: seedHeicBytes.length, by: "owner", at: now - 49_000, project: "proj-1" }
  const mediaRoomPic: Media = { id: "m_room_pic", name: "pier.jpg", type: "image/jpeg", size: seedTurnedBytes.length, by: "owner", at: now - 48_000, project: "proj-2" }
  const mediaProofPic: Media = { id: "m_proof_pic", name: "proof-screen.png", type: "image/png", size: seedScreenBytes.length, by: "owner", at: now - 47_000, project: "proj-1" }

  const msgOwner: Message = { id: "100000000000000000000001", project: "proj-1", from: "you", by: "owner", text: "Current harbor board and old iPhone photo.", media: ["m_msg_pic", "m_old_heic"], at: now - 40_000 }
  const msgRoom: Message = { id: "100000000000000000000002", project: "proj-2", from: "you", by: "owner", text: "Photo from pier seven.", media: ["m_room_pic"], at: now - 35_000 }

  const quest12: Quest = {
    id: "q-12",
    n: 12,
    project: "proj-1",
    title: "Fix harbor status card",
    goal: "Show live harbor telemetry without clipping.",
    state: "delivered",
    round: 1,
    at: now - 30_000,
    ended: now - 10_000,
    built: "Updated the harbor status card layout.",
    look: "Check the harbor diagnostics table on phone and desktop.",
    shots: [{ id: "m_proof_pic", what: "Phone diagnostics table in dark mode", by: "judge" }],
  }

  const msgGod: Message = {
    id: "100000000000000000000003", project: proj.id, from: "god", at: now - 9_000,
    text: "Here is the updated board.\n\n[pictures 12]",
  }
  // No fight, proof row or Before/After pair can claim this picture.
  const platePic: Media = { ...mediaProofPic, id: "m_plate_pic", project: sharedProj.id }
  const quest13: Quest = {
    id: "q-13", n: 13, project: sharedProj.id, title: "Check pier signage",
    goal: "Make the berth numbers readable.", state: "working", round: 1, at: now - 8_000,
    shots: [{ id: platePic.id, what: "Pier signs", by: "builder" }],
  }
  const archived: Project = { ...proj, id: "proj-3", name: "Old port", archived: now }
  const oldPic: Media = { ...mediaProofPic, id: "m_old_proof", project: archived.id }
  const oldQuest: Quest = {
    ...quest13, id: "q-old", n: 12, project: archived.id, title: "Old port map",
    shots: [{ id: oldPic.id, what: "Old map", by: "builder" }],
  }
  const oldGod: Message = { ...msgGod, id: "100000000000000000000004", project: archived.id }

  const guestToken = "guest-session-token-media-page-test-0001"

  // Create synthetic files for >500 MB (sparse, no giant RAM buffer), cancel/offline, SVG/HTML, and voice tests.
  const big500Path = join(tmpFiles, "huge-video.mp4")
  {
    // Valid MP4 ftyp header + sparse length of ATTACHMENT_MAX_BYTES + 1 (524288001 bytes)
    const head = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x69, 0x73, 0x6f, 0x32])
    const fd = openSync(big500Path, "w")
    try {
      writeSync(fd, head, 0, head.length, 0)
      ftruncateSync(fd, ATTACHMENT_MAX_BYTES + 1)
    } finally {
      closeSync(fd)
    }
  }
  const chunked5MbPath = join(tmpFiles, "notes-5mb.txt")
  const chunked5MbBytes = new Uint8Array(5 * 1024 * 1024)
  for (let i = 0; i < chunked5MbBytes.length; i++) chunked5MbBytes[i] = 65 + (i % 26)
  writeFileSync(chunked5MbPath, chunked5MbBytes)

  const cancel4MbPath = join(tmpFiles, "cancel-4mb.txt")
  writeFileSync(cancel4MbPath, chunked5MbBytes.subarray(0, 4 * 1024 * 1024))

  const svgFakePath = join(tmpFiles, "evil.png")
  writeFileSync(svgFakePath, `<svg xmlns="http://www.w3.org/2000/svg" onload="window.__xss=1"><script>window.__xss=1</script></svg>`)
  const htmlFakePath = join(tmpFiles, "evil.jpg")
  writeFileSync(htmlFakePath, `<!doctype html><html><body><script>window.__xss=2</script></body></html>`)

  const wavVoicePath = join(tmpFiles, "voice-test.wav")
  {
    const samples = 8000
    const buf = new ArrayBuffer(44 + samples * 2)
    const dv = new DataView(buf)
    const w = (off: number, s: string) => { for (let i = 0; i < s.length; i++) dv.setUint8(off + i, s.charCodeAt(i)) }
    w(0, "RIFF"); dv.setUint32(4, 36 + samples * 2, true); w(8, "WAVE"); w(12, "fmt ")
    dv.setUint32(16, 16, true); dv.setUint16(20, 1, true); dv.setUint16(22, 1, true)
    dv.setUint32(24, 16000, true); dv.setUint32(28, 32000, true); dv.setUint16(32, 2, true); dv.setUint16(34, 16, true)
    w(36, "data"); dv.setUint32(40, samples * 2, true)
    writeFileSync(wavVoicePath, new Uint8Array(buf))
  }

  const server = await startIchor({
    docs: [
      { kind: "user", id: ownerUser.id, doc: ownerUser as unknown as Record<string, unknown> },
      { kind: "user", id: guestUser.id, doc: guestUser as unknown as Record<string, unknown> },
      { kind: "project", id: proj.id, doc: proj as unknown as Record<string, unknown> },
      { kind: "project", id: sharedProj.id, doc: sharedProj as unknown as Record<string, unknown> },
      { kind: "media", id: mediaMsgPic.id, doc: mediaMsgPic as unknown as Record<string, unknown> },
      { kind: "media", id: mediaOldHeic.id, doc: mediaOldHeic as unknown as Record<string, unknown> },
      { kind: "media", id: mediaRoomPic.id, doc: mediaRoomPic as unknown as Record<string, unknown> },
      { kind: "media", id: mediaProofPic.id, doc: mediaProofPic as unknown as Record<string, unknown> },
      { kind: "message", id: msgOwner.id, doc: msgOwner as unknown as Record<string, unknown> },
      { kind: "message", id: msgRoom.id, doc: msgRoom as unknown as Record<string, unknown> },
      { kind: "project", id: archived.id, doc: archived as unknown as Record<string, unknown> },
      { kind: "media", id: platePic.id, doc: platePic as unknown as Record<string, unknown> },
      { kind: "media", id: oldPic.id, doc: oldPic as unknown as Record<string, unknown> },
      { kind: "message", id: msgGod.id, doc: msgGod as unknown as Record<string, unknown> },
      { kind: "message", id: oldGod.id, doc: oldGod as unknown as Record<string, unknown> },
      { kind: "quest", id: quest13.id, doc: quest13 as unknown as Record<string, unknown> },
      { kind: "quest", id: oldQuest.id, doc: oldQuest as unknown as Record<string, unknown> },
      { kind: "quest", id: quest12.id, doc: quest12 as unknown as Record<string, unknown> },
    ],
    media: {
      "m_msg_pic": seedScreenPath,
      "m_old_heic": seedHeicPath,
      "m_room_pic": seedTurnedPath,
      "m_proof_pic": seedScreenPath,
      [platePic.id]: seedScreenPath,
      [oldPic.id]: seedScreenPath,
    },
    env: {
      ICHOR_SPEECH_TIMEOUT_MS: "2000",
      SPEECH: JSON.stringify({ url: `http://127.0.0.1:${speechServer.port}`, token: "test-token", model: "whisper-1" }),
    },
    beforeStart(_ichorHome, ts) {
      ts.seedSession({ token: guestToken, user: guestUser.id, email: guestUser.email, via: "ts", until: Date.now() + 86_400_000 })
    },
  })

  const cspViolations: string[] = []
  let heifRequests = 0

  let page: Page | undefined
  let guestPage: Page | undefined
  let lazyPage: Page | undefined
  let stallPage: Page | undefined
  try {
    const indexHtml = await fetch(server.url).then(r => r.text())
    const entryScript = indexHtml.match(/<script[^>]+src="([^"]+)"/)?.[1]
    need(entryScript && entryScript.startsWith("/chunk-") && entryScript.endsWith(".js"), `Could not find entry script in built HTML: ${indexHtml.slice(0, 300)}`)

    const chunkTextCache = new Map<string, string>()
    const chunkText = async (path: string): Promise<string> => {
      const cached = chunkTextCache.get(path)
      if (cached !== undefined) return cached
      const txt = await fetch(`${server.url}${path}`).then(r => r.text())
      chunkTextCache.set(path, txt)
      return txt
    }
    const mediaMarkersIn = async (paths: string[]) => {
      const found = new Set<string>()
      for (const p of paths) {
        const txt = await chunkText(p)
        if (txt.includes("Mark picture")) found.add("picture")
        if (txt.includes("Attach marked copy")) found.add("mark")
        if (txt.includes("heif-1.23.7")) found.add("photo")
        if (txt.includes("Timed out reading video.")) found.add("film")
        if (txt.includes("/media/up")) found.add("upload")
      }
      return [...found].sort()
    }
    const loadedChunkPaths = async (p: Page) =>
      await p.eval<string[]>(`
        [...new Set(performance.getEntriesByType("resource")
          .map(r => { try { return new URL(r.name).pathname } catch { return "" } })
          .filter(p => /^\\/chunk-.*\\.js$/.test(p)))]
      `)

    page = await launchPage({ viewport: "phone", theme: "dark" })
    await server.signIn(page, "w/proj-1/chat")
    await page.waitFor(`!!document.querySelector(".say textarea")`, { timeout: 12_000, label: "God composer ready" })

    // Track CSP violations & network requests inside page.
    await page.eval(`(() => {
      window.__csp = [];
      window.__errs = [];
      document.addEventListener("securitypolicyviolation", e => window.__csp.push(e.violatedDirective + " " + e.blockedURI));
      addEventListener("error", e => window.__errs.push(String(e.message)));
      addEventListener("unhandledrejection", e => window.__errs.push(String(e.reason)));
    })()`)

    // Monitor lazy media JS chunks and HEIF worker fetches via Resource Timing before any media action.
    const initialChunks = await loadedChunkPaths(page)
    const initialMedia = await mediaMarkersIn(initialChunks)
    need(
      initialMedia.length === 0,
      `First page loaded lazy media chunks upfront: ${JSON.stringify(initialMedia)} in ${JSON.stringify(initialChunks)}`,
    )
    const initialHeif = await page.eval<number>(`performance.getEntriesByType("resource").filter(r => r.name.includes("heif-1.23.7")).length`)
    need(initialHeif === 0, `HEIF decoder loaded on first page load (${initialHeif} requests)`)

    // Check 360px and 390px overflow on initial chat view.
    await page.setViewport({ width: 360, height: 800, scale: 3, mobile: true, touch: true })
    await Bun.sleep(100)
    await checkNoHorizontalScroll(page, "360px initial God chat")
    await page.setViewport("phone")
    await Bun.sleep(100)
    await checkNoHorizontalScroll(page, "390px initial God chat")

    // --- 1. Old HEIC in message stays a saveable file, NOT a broken <img> ---
    const oldHeicCheck = await page.eval<{ hasAttach: boolean; brokenImg: boolean; downloadAttr: string | null }>(`(() => {
      const a = document.querySelector('a.attached[href="/media/m_old_heic"]');
      const img = document.querySelector('img[src="/media/m_old_heic"]');
      return { hasAttach: !!a, brokenImg: !!img, downloadAttr: a ? a.getAttribute("download") : null };
    })()`)
    need(oldHeicCheck.hasAttach && !oldHeicCheck.brokenImg && oldHeicCheck.downloadAttr === "legacy.heic",
      `Old HEIC in message did not stay a saveable file: ${JSON.stringify(oldHeicCheck)}`)

    // --- 2. Message picture opens in Ichor's Picture viewer (no new tab), with Mark -> attaches to God's box ---
    const msgPicRect = await clickCenter(page, 'button.shot[aria-label="Open dashboard.png"]', { touch: true })
    need(msgPicRect.h >= 44, "Message picture button smaller than 44px")
    await page.waitFor(`!!document.querySelector(".pic-dialog[open] .pic-photo")`, { timeout: 10_000, label: "Message Picture viewer open" })

    if (WANT_SHOTS) {
      await page.shot(join(SHOTS_DIR, "viewer-msg-phone-dark.png"))
      await page.setTheme("light")
      await Bun.sleep(100)
      await page.shot(join(SHOTS_DIR, "viewer-msg-phone-light.png"))
      await page.setViewport({ width: 1440, height: 900, scale: 2, mobile: false, touch: false })
      await Bun.sleep(150)
      await page.shot(join(SHOTS_DIR, "viewer-msg-desktop-light.png"))
      await page.setTheme("dark")
      await Bun.sleep(100)
      await page.shot(join(SHOTS_DIR, "viewer-msg-desktop-dark.png"))
      await page.setViewport("phone")
      await Bun.sleep(150)
    }

    await clickCenter(page, '.pic-dialog[open] button[aria-label="Mark picture"]', { touch: true })
    await drawOnOpenMark(page, { touch: true })
    await clickCenter(page, '.mark-dialog[open] .mark-top .mark-btn-go', { touch: true })
    await page.waitFor(`!document.querySelector(".mark-dialog[open]") && !document.querySelector(".pic-dialog[open]")`, { timeout: 10_000, label: "Viewer & Mark closed after message mark" })
    await page.waitFor(`document.querySelectorAll(".tray li").length === 1 && !document.querySelector(".tray li .chip-bar")`, { timeout: 10_000, label: "Marked message copy uploaded in tray" })
    const markedMsgName = await page.eval<string>(`document.querySelector(".tray li b")?.textContent ?? ""`)
    need(markedMsgName.includes("marked"), `Expected marked copy name in tray, got "${markedMsgName}"`)

    // Check touch target heights on tray Mark and Remove buttons.
    const trayBtnHeights = await page.eval<{ markH: number; removeH: number }>(`(() => {
      const m = document.querySelector(".tray .tray-btn")?.getBoundingClientRect();
      const x = document.querySelector(".tray .tray-remove")?.getBoundingClientRect();
      return { markH: m?.height ?? 0, removeH: x?.height ?? 0 };
    })()`)
    need(trayBtnHeights.markH >= 44 && trayBtnHeights.removeH >= 44, `Tray buttons too small for touch: ${JSON.stringify(trayBtnHeights)}`)
    // Clear tray before sample battery.
    await clickCenter(page, ".tray li .tray-remove", { touch: true })
    await page.waitFor(`document.querySelectorAll(".tray li").length === 0`, { timeout: 5_000, label: "Tray cleared" })

    // --- 3. Attach real samples: turned.jpg, screen.png, photo.heic, talk.mp4, silent.mp4, broken.mp4 ---
    await page.chooseFiles('.say input[type="file"]', [
      join(SAMPLES, "turned.jpg"),
      join(SAMPLES, "screen.png"),
      join(SAMPLES, "photo.heic"),
      join(SAMPLES, "talk.mp4"),
      join(SAMPLES, "silent.mp4"),
      join(SAMPLES, "broken.mp4"),
    ])

    // Wait for all 6 files to finish (all ready, no progress bars left).
    await page.waitFor(`(() => {
      const items = [...document.querySelectorAll(".tray li")];
      return items.length === 6 && items.every(li => !li.querySelector(".chip-bar") && !li.hasAttribute("data-wrong"));
    })()`, { timeout: 45_000, label: "6 real samples prepared and uploaded" })

    const heifAfter = await page.eval<number>(`performance.getEntriesByType("resource").filter(r => r.name.includes("heif-1.23.7")).length`)
    heifRequests = heifAfter
    need(heifAfter >= 1, `Expected on-demand HEIF worker fetch for photo.heic, got ${heifAfter}`)

    // Verify broken.mp4 shows a quiet missing note in tray, while silent.mp4 and talk.mp4 do not.
    const trayInfo = await page.eval<Array<{ name: string; sub: string; hasMark: boolean }>>(`
      [...document.querySelectorAll(".tray li")].map(li => ({
        name: li.querySelector("b")?.textContent ?? "",
        sub: li.querySelector("small")?.textContent ?? "",
        hasMark: !!li.querySelector('button.tray-btn[aria-label^="Mark "]'),
      }))
    `)
    need(trayInfo.find(x => x.name === "photo.jpg")?.hasMark === true, `photo.heic did not convert to markable photo.jpg: ${JSON.stringify(trayInfo)}`)
    need(trayInfo.find(x => x.name === "turned.jpg")?.hasMark === true, `turned.jpg missing Mark: ${JSON.stringify(trayInfo)}`)
    need(trayInfo.find(x => x.name === "screen.png")?.hasMark === true, `screen.png missing Mark: ${JSON.stringify(trayInfo)}`)
    need(trayInfo.find(x => x.name === "talk.mp4")?.hasMark === false, `talk.mp4 must not have Mark`)
    need(!/No stills|No spoken/i.test(trayInfo.find(x => x.name === "silent.mp4")?.sub ?? ""), `silent.mp4 showed unexpected missing note: ${JSON.stringify(trayInfo)}`)
    need(/No stills/i.test(trayInfo.find(x => x.name === "broken.mp4")?.sub ?? ""), `broken.mp4 did not show quiet missing note: ${JSON.stringify(trayInfo)}`)

    // --- 4. Mark an attached picture (turned.jpg) in the tray -> adds second copy, original stays, NOT re-encoded ---
    await clickCenter(page, 'button.tray-btn[aria-label="Mark turned.jpg"]', { touch: true })
    await drawOnOpenMark(page, { touch: true })
    if (WANT_SHOTS) {
      await page.shot(join(SHOTS_DIR, "mark-photo-phone-dark.png"))
      await page.setTheme("light")
      await Bun.sleep(100)
      await page.shot(join(SHOTS_DIR, "mark-photo-phone-light.png"))
      await page.setViewport({ width: 1440, height: 900, scale: 2, mobile: false, touch: false })
      await Bun.sleep(150)
      await page.shot(join(SHOTS_DIR, "mark-photo-desktop-light.png"))
      await page.setTheme("dark")
      await Bun.sleep(100)
      await page.shot(join(SHOTS_DIR, "mark-photo-desktop-dark.png"))
      await page.setViewport("phone")
      await Bun.sleep(150)
    }
    await clickCenter(page, '.mark-dialog[open] .mark-top .mark-btn-go', { touch: true })
    await page.waitFor(`!document.querySelector(".mark-dialog[open]")`, { timeout: 10_000, label: "Tray Mark closed" })
    await page.waitFor(`(() => {
      const items = [...document.querySelectorAll(".tray li")];
      return items.length === 7 && items.every(li => !li.querySelector(".chip-bar") && !li.hasAttribute("data-wrong"));
    })()`, { timeout: 15_000, label: "Marked tray copy added alongside original" })

    // Verify 10-file limit keeps drawing open and says so!
    await page.chooseFiles('.say input[type="file"]', [
      join(SAMPLES, "small-gps.jpg"),
      join(SAMPLES, "small-gps.jpg"),
      join(SAMPLES, "small-gps.jpg"),
    ])
    await page.waitFor(`document.querySelectorAll(".tray li").length === 10 && !document.querySelector(".tray li .chip-bar")`, { timeout: 20_000, label: "10 files in tray" })
    await clickCenter(page, 'button.tray-btn[aria-label="Mark screen.png"]', { touch: true })
    await drawOnOpenMark(page, { touch: true })
    await clickCenter(page, '.mark-dialog[open] .mark-top .mark-btn-go', { touch: true })
    await page.waitFor(`!!document.querySelector(".mark-dialog[open] .mark-banner")`, { timeout: 20_000, label: "10-file banner shown while Mark stays open" })
    const tenMsg = await page.eval<string>(`document.querySelector(".mark-dialog[open] .mark-banner")?.textContent ?? ""`)
    need(tenMsg.includes("10 files"), `Unexpected 10-file message: "${tenMsg}"`)
    // Close Mark (confirm discard once).
    await clickCenter(page, '.mark-dialog[open] .mark-top button[aria-label="Close"]', { touch: true })
    await page.waitFor(`!!document.querySelector(".mark-confirm")`, { timeout: 5_000, label: "Close confirmation shown" })
    await clickCenter(page, '.mark-confirm .mark-btn-go', { touch: true })
    await page.waitFor(`!document.querySelector(".mark-dialog[open]")`, { timeout: 5_000, label: "Mark closed after confirm" })

    // Remove the 3 extra small-gps copies, then send the 7 sample files in one message!
    for (let i = 0; i < 3; i++) {
      await clickCenter(page, 'button.tray-remove[aria-label="Remove small-gps.jpg"]', { touch: true })
      await Bun.sleep(60)
    }
    await page.waitFor(`document.querySelectorAll(".tray li").length === 7`, { timeout: 5_000, label: "7 sample files left" })
    await clickCenter(page, ".say .send", { touch: true })
    await page.waitFor(`document.querySelectorAll(".tray li").length === 0`, { timeout: 10_000, label: "Sample message sent" })

    // Wait for message to render in chat and verify NO still image ever shows in the chat!
    await page.waitFor(`document.querySelectorAll(".chat video").length >= 3`, { timeout: 10_000, label: "Videos rendered in chat" })
    const chatStills = await page.eval<number>(`document.querySelectorAll('.chat img[alt^="still-"]').length`)
    need(chatStills === 0, `Found ${chatStills} still images in chat`)

    // --- 5. Verify stored files in DB & on disk (type, size, no place, upright, stills, words) ---
    const allMedia = readDbDocs<Media>(server, "media")
    const findStored = (pred: (m: Media) => boolean, label: string) => {
      const m = allMedia.find(pred)
      need(m, `Missing stored media: ${label}`)
      return { doc: m, bytes: storedBytes(server, m.id) }
    }

    // photo.heic -> photo.jpg (upright <= 2048px, JPEG, no GPS)
    const stHeic = findStored(m => m.name === "photo.jpg" && m.project === "proj-1", "converted photo.heic")
    need(stHeic.doc.type === "image/jpeg" && sniff(stHeic.bytes) === "image/jpeg", `photo.jpg wrong type: ${stHeic.doc.type}`)
    const heicJpgInfo = jpegInfo(stHeic.bytes)
    need(heicJpgInfo.orientation === 1 && heicJpgInfo.height > heicJpgInfo.width && Math.max(heicJpgInfo.width, heicJpgInfo.height) <= 2048,
      `photo.jpg not upright <=2048: ${JSON.stringify(heicJpgInfo)}`)
    need(!hasJpegLocation(stHeic.bytes), "photo.jpg still has GPS location")

    // turned.jpg -> upright <= 2048px JPEG, no GPS
    const stTurned = findStored(m => m.name === "turned.jpg" && m.project === "proj-1", "turned.jpg")
    const turnedJpgInfo = jpegInfo(stTurned.bytes)
    need(turnedJpgInfo.orientation === 1 && turnedJpgInfo.height > turnedJpgInfo.width && Math.max(turnedJpgInfo.width, turnedJpgInfo.height) <= 2048,
      `turned.jpg not upright <=2048: ${JSON.stringify(turnedJpgInfo)}`)
    need(!hasJpegLocation(stTurned.bytes), "turned.jpg still has GPS location")

    // turned-marked.jpg -> exists alongside turned.jpg, upright, larger/different bytes
    const stTurnedMarked = findStored(m => m.name.startsWith("turned") && m.name.includes("marked") && m.project === "proj-1", "turned-marked.jpg")
    need(stTurnedMarked.doc.id !== stTurned.doc.id && stTurnedMarked.doc.type === "image/jpeg", "turned-marked.jpg invalid")

    // screen.png -> byte-for-byte PNG preserved
    const stScreen = findStored(m => m.name === "screen.png" && m.project === "proj-1", "screen.png")
    need(stScreen.doc.type === "image/png" && Buffer.from(stScreen.bytes).equals(seedScreenBytes), "screen.png was altered")

    // talk.mp4 -> ordered stills + spoken words
    const stTalk = findStored(m => m.name === "talk.mp4" && m.project === "proj-1", "talk.mp4")
    need(stTalk.doc.film && stTalk.doc.film.stills.length >= 2, `talk.mp4 missing stills: ${JSON.stringify(stTalk.doc.film)}`)
    for (let i = 1; i < stTalk.doc.film.stills.length; i++) {
      need(stTalk.doc.film.stills[i]!.at > stTalk.doc.film.stills[i - 1]!.at, "talk.mp4 stills not strictly ordered")
    }
    need(stTalk.doc.film.words?.includes("harbor beacon"), `talk.mp4 missing spoken words: ${JSON.stringify(stTalk.doc.film)}`)

    // silent.mp4 -> ordered stills, no words, no missing error
    const stSilent = findStored(m => m.name === "silent.mp4" && m.project === "proj-1", "silent.mp4")
    need(stSilent.doc.film && stSilent.doc.film.stills.length >= 2 && !stSilent.doc.film.missing?.length && !stSilent.doc.film.words,
      `silent.mp4 unexpected film: ${JSON.stringify(stSilent.doc.film)}`)

    // broken.mp4 -> 0 stills, plain missing note
    const stBrokenMp4 = findStored(m => m.name === "broken.mp4" && m.project === "proj-1", "broken.mp4")
    need(stBrokenMp4.doc.film && stBrokenMp4.doc.film.stills.length === 0 && (stBrokenMp4.doc.film.missing?.length ?? 0) >= 1,
      `broken.mp4 unexpected film: ${JSON.stringify(stBrokenMp4.doc.film)}`)

    // --- 6. Broken photos (broken.jpg, broken.heic), SVG/HTML safety, and >500 MB refusal (0 requests) ---
    await page.chooseFiles('.say input[type="file"]', [
      join(SAMPLES, "broken.jpg"),
      join(SAMPLES, "broken.heic"),
      svgFakePath,
      htmlFakePath,
    ])
    await page.waitFor(`(() => {
      const items = [...document.querySelectorAll(".tray li")];
      if (items.length !== 4) return false;
      const byName = new Map(items.map(li => [li.querySelector("b")?.textContent ?? "", li]));
      const bJpg = byName.get("broken.jpg");
      const bHeic = byName.get("broken.heic");
      const eSvg = byName.get("evil.png");
      const eHtml = byName.get("evil.jpg");
      return !!bJpg?.hasAttribute("data-wrong")
        && !!bHeic?.hasAttribute("data-wrong")
        && eSvg?.getAttribute("data-state") === "ready" && eSvg?.getAttribute("data-warn") === "true"
        && eHtml?.getAttribute("data-state") === "ready" && eHtml?.getAttribute("data-warn") === "true";
    })()`, { timeout: 15_000, label: "Broken photos rejected & SVG/HTML safely warned" })

    const xssCheck = await page.eval<{ xss: unknown; imgs: number; svgOdd: string; htmlOdd: string }>(`(() => {
      const items = [...document.querySelectorAll(".tray li")];
      const byName = new Map(items.map(li => [li.querySelector("b")?.textContent ?? "", li]));
      return {
        xss: window.__xss ?? null,
        imgs: document.querySelectorAll('.tray img').length,
        svgOdd: byName.get("evil.png")?.querySelector(".chip-odd")?.textContent ?? "",
        htmlOdd: byName.get("evil.jpg")?.querySelector(".chip-odd")?.textContent ?? "",
      };
    })()`)
    need(
      xssCheck.xss === null && xssCheck.imgs === 0 && /SVG/i.test(xssCheck.svgOdd) && /web page/i.test(xssCheck.htmlOdd),
      `SVG/HTML or broken photo rendered as image, ran script, or missed odd warning: ${JSON.stringify(xssCheck)}`,
    )

    // Remove all 4 items.
    while ((await page.eval<number>(`document.querySelectorAll(".tray li").length`)) > 0) {
      await clickCenter(page, ".tray li .tray-remove", { touch: true })
      await Bun.sleep(40)
    }

    // >500 MB file (524288001 bytes) must be refused BEFORE any upload request is made.
    const upBeforeBig = await page.eval<number>(`performance.getEntriesByType("resource").filter(r => r.name.includes("/media")).length`)
    await page.chooseFiles('.say input[type="file"]', [big500Path])
    await page.waitFor(`(document.querySelector(".say .note")?.textContent ?? "").includes("huge-video.mp4")`, { timeout: 8_000, label: ">500 MB refused in composer note" })
    const bigText = await page.eval<string>(`document.querySelector(".say .note")?.textContent ?? ""`)
    const upAfterBig = await page.eval<number>(`performance.getEntriesByType("resource").filter(r => r.name.includes("/media")).length`)
    const bigTrayCount = await page.eval<number>(`document.querySelectorAll(".tray li").length`)
    need(bigText.includes("500 MB") && bigTrayCount === 0 && upAfterBig === upBeforeBig, `>500 MB refusal sent requests or wrong text: "${bigText}" (tray=${bigTrayCount}, ${upBeforeBig}->${upAfterBig})`)

    // --- 7. Cancel an upload mid-flight ---
    await page.setNetwork({ offline: false, latency: 120, download: 256 * 1024, upload: 120 * 1024 })
    await page.chooseFiles('.say input[type="file"]', [cancel4MbPath])
    await page.waitFor(`document.querySelectorAll(".tray li").length === 1 && !!document.querySelector(".tray li .chip-bar")`, { timeout: 8_000, label: "4 MB upload started" })
    await Bun.sleep(300)
    await clickCenter(page, ".tray li .tray-remove", { touch: true })
    await page.waitFor(`document.querySelectorAll(".tray li").length === 0`, { timeout: 5_000, label: "Upload cancelled and removed" })
    await page.setNetwork("online")

    // --- 8. Go offline mid-upload, capture tray screenshot, go back online and resume ---
    // Attach a ready photo and video first so the tray screenshot shows a photo, a video, and a waiting upload together!
    await page.chooseFiles('.say input[type="file"]', [join(SAMPLES, "small-gps.jpg"), join(SAMPLES, "silent.mp4")])
    await page.waitFor(`document.querySelectorAll(".tray li").length === 2 && !document.querySelector(".tray li .chip-bar")`, { timeout: 20_000, label: "Photo + video ready in tray" })

    await page.setNetwork({ offline: false, latency: 80, download: 512 * 1024, upload: 400 * 1024 })
    await page.chooseFiles('.say input[type="file"]', [chunked5MbPath])
    await page.waitFor(`(() => {
      const sub = document.querySelectorAll(".tray li")[2]?.querySelector("small")?.textContent ?? "";
      return /of 5 MB/.test(sub);
    })()`, { timeout: 12_000, label: "5 MB upload showing byte progress" })

    // Drop connection mid-upload!
    await page.setNetwork("offline")
    await page.waitFor(`(() => {
      const sub = document.querySelectorAll(".tray li")[2]?.querySelector("small")?.textContent ?? "";
      return sub.includes("Waits for the connection");
    })()`, { timeout: 15_000, label: "Waiting for connection label" })
    await Bun.sleep(120)

    await checkWaitingTrayVisible(page, "390x844 tray with 3 files (photo, video, waiting)")
    await page.setViewport({ width: 360, height: 800, scale: 3, mobile: true, touch: true })
    await Bun.sleep(120)
    await checkWaitingTrayVisible(page, "360x800 tray with 3 files (photo, video, waiting)")
    await page.setViewport({ width: 360, height: 420, scale: 3, mobile: true, touch: true })
    await Bun.sleep(120)
    await checkWaitingTrayVisible(page, "360x420 low-screen tray with 3 files")
    await page.setViewport({ width: 390, height: 420, scale: 3, mobile: true, touch: true })
    await Bun.sleep(120)
    await checkWaitingTrayVisible(page, "390x420 low-screen tray with 3 files")
    await page.setViewport({ width: 1440, height: 900, scale: 2, mobile: false, touch: false })
    await Bun.sleep(150)
    await checkWaitingTrayVisible(page, "1440x900 desktop tray with 3 files", { desktop: true })
    await page.setViewport("phone")
    await Bun.sleep(150)

    if (WANT_SHOTS) {
      await page.shot(join(SHOTS_DIR, "tray-phone-dark.png"))
      await page.setTheme("light")
      await Bun.sleep(100)
      await page.shot(join(SHOTS_DIR, "tray-phone-light.png"))
      await page.setViewport({ width: 1440, height: 900, scale: 2, mobile: false, touch: false })
      await Bun.sleep(150)
      await page.shot(join(SHOTS_DIR, "tray-desktop-light.png"))
      await page.setTheme("dark")
      await Bun.sleep(100)
      await page.shot(join(SHOTS_DIR, "tray-desktop-dark.png"))
      await page.setViewport("phone")
      await Bun.sleep(150)
    }

    // Bring connection back online -> resumes and finishes!
    await page.setNetwork("online")
    // Reconnecting can briefly remove the progress bar before the upload is ready.
    // Verify the exact item in the tray and wait for the store's asynchronous write.
    const deadline = Date.now() + 30_000
    const resumedId = await page.waitFor<string>(`(() => {
      const items = [...document.querySelectorAll(".tray li")];
      return items.length === 3 && items.every(li => li.dataset.state === "ready" && li.dataset.mediaId &&
        !li.querySelector(".chip-bar") && !li.hasAttribute("data-wrong")) && items[2].dataset.mediaId;
    })()`, { timeout: 30_000, label: "5 MB upload resumed and finished" })
    const resumed = () => readDbDocs<Media>(server, "media").find(m => m.id === resumedId)
    let st5mb = resumed()
    while (!st5mb && Date.now() < deadline) {
      await Bun.sleep(25)
      st5mb = resumed()
    }
    need(st5mb?.name === "notes-5mb.txt", "notes-5mb.txt not stored after offline resume")
    need(sha256Hex(storedBytes(server, st5mb.id)) === sha256Hex(chunked5MbBytes), "Resumed 5 MB file hash mismatch")

    // --- 8b. Ten files with an offline waiting upload: waiting text & Send stay inside 360/390px and 420px height ---
    await page.chooseFiles('.say input[type="file"]', [
      join(SAMPLES, "small-gps.jpg"),
      join(SAMPLES, "small-gps.jpg"),
      join(SAMPLES, "small-gps.jpg"),
      join(SAMPLES, "small-gps.jpg"),
      join(SAMPLES, "small-gps.jpg"),
      join(SAMPLES, "small-gps.jpg"),
    ])
    await page.waitFor(`(() => {
      const items = [...document.querySelectorAll(".tray li")];
      return items.length === 9 && items.every(li => !li.querySelector(".chip-bar") && !li.hasAttribute("data-wrong"));
    })()`, { timeout: 25_000, label: "9 ready files in tray" })

    await page.setNetwork({ offline: false, latency: 80, download: 512 * 1024, upload: 400 * 1024 })
    await page.chooseFiles('.say input[type="file"]', [cancel4MbPath])
    await page.waitFor(`(() => {
      const sub = document.querySelectorAll(".tray li")[9]?.querySelector("small")?.textContent ?? "";
      return /of 4 MB/.test(sub);
    })()`, { timeout: 12_000, label: "10th file showing byte progress" })

    await page.setNetwork("offline")
    await page.waitFor(`(() => {
      const sub = document.querySelectorAll(".tray li")[9]?.querySelector("small")?.textContent ?? "";
      return sub.includes("Waits for the connection");
    })()`, { timeout: 15_000, label: "10th file waiting offline" })
    await Bun.sleep(120)

    await checkWaitingTrayVisible(page, "390x844 tray with 10 files")
    await page.setViewport({ width: 360, height: 800, scale: 3, mobile: true, touch: true })
    await Bun.sleep(120)
    await checkWaitingTrayVisible(page, "360x800 tray with 10 files")
    await page.setViewport({ width: 360, height: 420, scale: 3, mobile: true, touch: true })
    await Bun.sleep(120)
    await checkWaitingTrayVisible(page, "360x420 low-screen tray with 10 files")
    await page.setViewport({ width: 390, height: 420, scale: 3, mobile: true, touch: true })
    await Bun.sleep(120)
    await checkWaitingTrayVisible(page, "390x420 low-screen tray with 10 files")
    await page.setViewport("phone")
    await Bun.sleep(120)

    // Screen reader live region announces the state change (not every percent).
    const srText = await page.eval<string>(`document.querySelector(".tray-sr")?.textContent ?? ""`)
    need(srText.includes("Waits for the connection"), `Screen reader region missing waiting state: "${srText}"`)

    // If the user scrolls back to card 1 while card 10 waits, the waiting status stays visible without scrolling,
    // and tapping the status bar jumps straight back to card 10.
    await page.eval(`(() => {
      const ul = document.querySelector(".tray");
      if (ul) { ul.scrollTop = 0; ul.scrollLeft = 0; ul.dispatchEvent(new Event("scroll")); }
    })()`)
    await Bun.sleep(100)
    await checkWaitingTrayVisible(page, "390x844 tray with 10 files after scrolling to start")
    await clickCenter(page, ".tray-status", { touch: true })
    await Bun.sleep(100)
    await checkWaitingTrayVisible(page, "390x844 tray with 10 files after tapping status bar")

    // Cancel the 10th waiting upload and remove the 6 extra small-gps copies before reload test.
    await clickCenter(page, 'button.tray-remove[aria-label="Remove cancel-4mb.txt"]', { touch: true })
    await page.waitFor(`document.querySelectorAll(".tray li").length === 9`, { timeout: 5_000, label: "10th file cancelled" })
    await page.setNetwork("online")
    // Remove the fixture copies in reverse order, preserving the original at index zero.
    // The previous touch verified cancellation. Avoid tapping a moving tray while it reflows.
    for (let i = 8; i >= 3; i--) {
      await page.eval(`document.querySelectorAll(".tray li")[${i}].querySelector('button.tray-remove[aria-label="Remove small-gps.jpg"]').click()`)
      await page.waitFor(`document.querySelectorAll(".tray li").length === ${i}`, { label: "Extra attachment removed" })
    }
    await page.waitFor(`document.querySelectorAll(".tray li").length === 3`, { timeout: 5_000, label: "Back to 3 ready files" })

    // --- 9. Reload survival: ready files survive, in-flight file says plainly choose it again ---
    await page.setNetwork({ offline: false, latency: 20, download: -1, upload: 50 * 1024 })
    await page.chooseFiles('.say input[type="file"]', [cancel4MbPath])
    await page.waitFor(`document.querySelectorAll(".tray li").length === 4 && !!document.querySelectorAll(".tray li")[3]?.querySelector(".chip-bar")`, { timeout: 12_000, label: "4th file uploading" })
    await page.reload()
    await page.setNetwork("online")
    await page.waitFor(`document.querySelectorAll(".tray li").length === 4`, { timeout: 20_000, label: "Reload restored ready + interrupted files" })
    const afterReload = await page.eval<Array<{ name: string; sub: string; wrong: boolean }>>(`
      [...document.querySelectorAll(".tray li")].map(li => ({
        name: li.querySelector("b")?.textContent ?? "",
        sub: li.querySelector("small")?.textContent ?? "",
        wrong: li.hasAttribute("data-wrong"),
      }))
    `)
    need(afterReload.filter(x => !x.wrong).length === 3, `Expected 3 ready files to survive reload: ${JSON.stringify(afterReload)}`)
    const interrupted = afterReload.find(x => x.name === "cancel-4mb.txt")
    need(interrupted?.wrong && /choose it again/i.test(interrupted.sub), `In-flight file did not say to choose again: ${JSON.stringify(interrupted)}`)

    // Clear tray
    while ((await page.eval<number>(`document.querySelectorAll(".tray li").length`)) > 0) {
      await clickCenter(page, ".tray li .tray-remove", { touch: true })
      await Bun.sleep(40)
    }

    // --- 10. Hanging speech service + early Send: waits bounded time, then sends with stills + missing note ---
    speechHang = true
    await page.chooseFiles('.say input[type="file"]', [join(SAMPLES, "talk.mp4")])
    // Send early as soon as talk.mp4 enters the tray!
    await page.waitFor(`document.querySelectorAll(".tray li").length === 1`, { timeout: 8_000, label: "Hanging talk.mp4 in tray" })
    await clickCenter(page, ".say .send", { touch: true })
    await page.waitFor(`(document.querySelector(".say .note")?.textContent ?? "").includes("Sends when the files are through") || document.querySelectorAll(".tray li").length === 0`, { timeout: 5_000, label: "Early send queued" })
    // Must complete and auto-send within ~10s (ICHOR_SPEECH_TIMEOUT_MS=2000).
    const tHang0 = Date.now()
    await page.waitFor(`document.querySelectorAll(".tray li").length === 0`, { timeout: 18_000, label: "Early send finished despite hanging speech" })
    const hangElapsed = Date.now() - tHang0
    speechHang = false

    const hungVideos = readDbDocs<Media>(server, "media").filter(m => m.name === "talk.mp4" && m.project === "proj-1")
    const hungVid = hungVideos.sort((a, b) => b.at - a.at)[0]
    need(hungVid?.film && hungVid.film.stills.length >= 2 && hungVid.film.missing?.some(m => /took too long/i.test(m)),
      `Hanging speech video missing stills or timeout note: ${JSON.stringify(hungVid?.film)}`)

    // --- 11. Voice recording through /media/up still returns transcribed text ---
    const voiceRes = await page.eval<{ ok: boolean; text?: string; id?: string }>(`(async () => {
      const wav = new Uint8Array(${JSON.stringify([...readFileSync(wavVoicePath)])});
      const r = await fetch("/media/up?name=voice-check.wav&size=" + wav.length + "&type=audio/wav&project=proj-1&done=1", {
        method: "POST",
        headers: { "content-type": "audio/wav" },
        body: wav,
      });
      const j = await r.json();
      return { ok: r.ok, text: j.text, id: j.id };
    })()`)
    need(voiceRes.ok && voiceRes.text === "Check the harbor lights at dusk.", `Voice via /media/up did not transcribe: ${JSON.stringify(voiceRes)}`)

    // --- 12. Proof picture on QuestPage -> same viewer with Mark -> Attach opens God's box with quest prefix & keeps existing words ---
    // Put existing words in God's box first to verify they are left alone.
    await setDraft(page, "Please also tighten the header spacing.")

    await page.eval(`location.hash = "#w/proj-1/quest/q-12"`)
    await page.waitFor(`!!document.querySelector(".jf-victory-hero .gq-fold-head")`, { timeout: 10_000, label: "Quest 12 verification details fold visible" })
    const q12FoldOpen = await page.eval<boolean>(`Boolean(document.querySelector(".jf-victory-hero .gq-fold")?.open)`)
    if (!q12FoldOpen) {
      await clickCenter(page, ".jf-victory-hero .gq-fold-head", { touch: true })
      await page.waitFor(`Boolean(document.querySelector(".jf-victory-hero .gq-fold")?.open)`, { timeout: 5_000, label: "Quest 12 verification details opened" })
    }
    await page.waitFor(`!!document.querySelector(".jf-shot-btn")`, { timeout: 10_000, label: "Quest 12 proof shot visible" })
    need((await page.eval<number>(`document.querySelectorAll(".shot-dialog, .jf-lightbox").length`)) === 0, "Old .shot-dialog still present")

    await clickCenter(page, ".jf-shot-btn", { touch: true })
    await page.waitFor(`!!document.querySelector(".pic-dialog[open] .pic-photo")`, { timeout: 10_000, label: "Proof shot opened in shared Picture viewer" })
    await clickCenter(page, '.pic-dialog[open] button[aria-label="Mark picture"]', { touch: true })
    await drawOnOpenMark(page, { touch: true })

    if (WANT_SHOTS) {
      await page.shot(join(SHOTS_DIR, "mark-proof-phone-dark.png"))
      await page.setTheme("light")
      await Bun.sleep(100)
      await page.shot(join(SHOTS_DIR, "mark-proof-phone-light.png"))
      await page.setViewport({ width: 1440, height: 900, scale: 2, mobile: false, touch: false })
      await Bun.sleep(150)
      await page.shot(join(SHOTS_DIR, "mark-proof-desktop-light.png"))
      await page.setTheme("dark")
      await Bun.sleep(100)
      await page.shot(join(SHOTS_DIR, "mark-proof-desktop-dark.png"))
      await page.setViewport("phone")
      await Bun.sleep(150)
    }

    await clickCenter(page, '.mark-dialog[open] .mark-top .mark-btn-go', { touch: true })
    await page.waitFor(`location.pathname === "/harbor/chat" && !!document.querySelector(".say textarea")`, { timeout: 10_000, label: "Proof mark opened God workspace" })
    await page.waitFor(`document.querySelectorAll(".tray li").length === 1 && !document.querySelector(".tray li .chip-bar")`, { timeout: 12_000, label: "Marked proof copy uploaded in God tray" })

    const proofDraft = await page.eval<string>(`document.querySelector(".say textarea")?.value ?? ""`)
    need(proofDraft.startsWith(`About quest 12, "Fix harbor status card": `), `Proof prefix missing: "${proofDraft}"`)
    need(proofDraft.includes("Please also tighten the header spacing."), `Existing draft words were lost: "${proofDraft}"`)

    // Confirm nothing was sent by itself.
    const ownerMsgs = readDbDocs<Message>(server, "message").filter(m => m.project === "proj-1")
    need(!ownerMsgs.some(m => m.text.includes("About quest 12")), "Proof mark sent itself instead of staying in draft")

    await clearDraft(page)
    await checkQuestMark(page, server, quest12, messageShot, msgGod, seedScreenBytes, "/harbor/chat")
    await checkQuestMark(page, server, quest13, plateShot, msgRoom, seedScreenBytes, "/pier-crew/chat")
    await page.eval(`location.hash = "#w/${archived.id}/chat"`)
    for (const selector of [messageShot, plateShot]) {
      await openQuestPicture(page, oldQuest, selector)
      need(!await page.eval<boolean>(`!!document.querySelector(${JSON.stringify(markButton)})`), `Archived ${selector} exposed Mark`)
      await clickCenter(page, closePicture, { touch: true })
      await page.waitFor(`!document.querySelector(".pic-dialog[open]")`, { label: "Archived picture closed" })
    }

    // --- 13. Member in a shared workspace: mark picture (uploads with proj-2) & verify strict file isolation ---
    guestPage = await launchPage({ viewport: "phone", theme: "dark" })
    await guestPage.cdp("Network.setCookie", {
      name: "ichor",
      value: guestToken,
      url: server.url,
      httpOnly: true,
      sameSite: "Lax",
    })
    await guestPage.goto(`${server.url}/#w/proj-2/chat`)
    await guestPage.waitFor(`!!document.querySelector('button.shot[aria-label="Open pier.jpg"]')`, { timeout: 12_000, label: "Member sees shared workspace picture" })

    await clickCenter(guestPage, 'button.shot[aria-label="Open pier.jpg"]', { touch: true })
    await guestPage.waitFor(`!!document.querySelector(".pic-dialog[open] .pic-photo")`, { timeout: 10_000, label: "Member opened Picture viewer" })
    await clickCenter(guestPage, '.pic-dialog[open] button[aria-label="Mark picture"]', { touch: true })
    await drawOnOpenMark(guestPage, { touch: true })
    await clickCenter(guestPage, '.mark-dialog[open] .mark-top .mark-btn-go', { touch: true })
    await guestPage.waitFor(`!document.querySelector(".mark-dialog[open]") && document.querySelectorAll(".tray li").length === 1 && !document.querySelector(".tray li .chip-bar")`, { timeout: 12_000, label: "Member marked copy uploaded to shared workspace" })

    // Verify the member's marked copy belongs to proj-2 (not proj-1) and can be sent by the member.
    await clickCenter(guestPage, ".say .send", { touch: true })
    await guestPage.waitFor(`document.querySelectorAll(".tray li").length === 0`, { timeout: 10_000, label: "Member sent marked copy in shared workspace" })

    const guestMarked = readDbDocs<Media>(server, "media").find(m => m.by === "guest-1" && m.project === "proj-2" && m.name.includes("marked"))
    need(guestMarked && guestMarked.project === "proj-2", `Member marked copy missing or wrong project: ${JSON.stringify(guestMarked)}`)

    // Guest isolation: guest can read room files, gets 404 on owner workspace files (photos, stills, proof).
    const isolation = await guestPage.eval<{ roomOk: number; ownerPic: number; ownerProof: number; ownerStill: number; ownerVideo: number }>(`(async () => {
      const get = async (id) => (await fetch("/media/" + encodeURIComponent(id))).status;
      return {
        roomOk: await get(${JSON.stringify(guestMarked.id)}),
        ownerPic: await get(${JSON.stringify(stHeic.doc.id)}),
        ownerProof: await get("m_proof_pic"),
        ownerStill: await get(${JSON.stringify(stTalk.doc.film!.stills[0]!.id)}),
        ownerVideo: await get(${JSON.stringify(stTalk.doc.id)}),
      };
    })()`)
    need(
      isolation.roomOk === 200 &&
      isolation.ownerPic === 404 &&
      isolation.ownerProof === 404 &&
      isolation.ownerStill === 404 &&
      isolation.ownerVideo === 404,
      `Guest media isolation failed: ${JSON.stringify(isolation)}`,
    )

    // --- 14. On-demand chunk loading, saveData prefetch suppression, failing-chunk recovery, and stalled-chunk timeout ---
    lazyPage = await launchPage({ viewport: "phone", theme: "dark" })
    // Enable saveData on this page so idle prefetch stays quiet while we test each chunk on demand, on failure, and on stall.
    await lazyPage.cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: `Object.defineProperty(navigator, "connection", { configurable: true, get: () => ({ saveData: true, effectiveType: "4g" }) });`,
    })
    await server.signIn(lazyPage, "w/proj-1/chat")
    await lazyPage.waitFor(`!!document.querySelector('button.shot[aria-label="Open dashboard.png"]')`, { timeout: 12_000, label: "Lazy check page ready" })

    const chunks0 = await loadedChunkPaths(lazyPage)
    const media0 = await mediaMarkersIn(chunks0)
    need(media0.length === 0, `Lazy page loaded media chunks upfront: ${JSON.stringify(media0)}`)

    // Write draft text that must survive every chunk failure, stall, and retry.
    await lazyPage.eval(`(() => {
      const ta = document.querySelector(".say textarea");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, "Keep my draft words.");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)

    // 14a. Picture viewer chunk fails -> plain sentence & Try again -> unblocked Try again loads picture chunk.
    await lazyPage.cdp("Network.setBlockedURLs", { urls: ["*chunk-*.js"] })
    await clickCenter(lazyPage, 'button.shot[aria-label="Open dashboard.png"]', { touch: true })
    await lazyPage.waitFor(`!!document.querySelector('.pic-dialog[open] .media-host-card[role="alert"]')`, { timeout: 8_000, label: "Picture chunk error shown" })
    const picFail = await lazyPage.eval<{ text: string; retryH: number; draft: string }>(`({
      text: document.querySelector('.pic-dialog[open] .media-host-card[role="alert"] p')?.textContent ?? "",
      retryH: document.querySelector('.pic-dialog[open] .media-host-btn-go')?.getBoundingClientRect().height ?? 0,
      draft: document.querySelector('.say textarea')?.value ?? "",
    })`)
    need(/picture viewer could not load/i.test(picFail.text) && picFail.retryH >= 44 && picFail.draft === "Keep my draft words.",
      `Picture chunk failure UI wrong: ${JSON.stringify(picFail)}`)

    await lazyPage.cdp("Network.setBlockedURLs", { urls: [] })
    await clickCenter(lazyPage, '.pic-dialog[open] .media-host-btn-go', { touch: true })
    await lazyPage.waitFor(`!!document.querySelector(".pic-dialog[open] .pic-photo")`, { timeout: 10_000, label: "Picture loaded after Try again" })
    const chunksAfterPic = await loadedChunkPaths(lazyPage)
    const mediaAfterPic = await mediaMarkersIn(chunksAfterPic)
    need(mediaAfterPic.includes("picture") && !mediaAfterPic.includes("mark"),
      `Picture chunk did not load cleanly on demand: ${JSON.stringify(mediaAfterPic)}`)

    // 14b. Mark drawing chunk fails -> plain sentence & Try again -> unblocked Try again loads mark chunk.
    await lazyPage.cdp("Network.setBlockedURLs", { urls: ["*chunk-*.js"] })
    await clickCenter(lazyPage, '.pic-dialog[open] button[aria-label="Mark picture"]', { touch: true })
    await lazyPage.waitFor(`!!document.querySelector('.mark-dialog[open] .media-host-card[role="alert"]')`, { timeout: 8_000, label: "Mark chunk error shown" })
    const markFail = await lazyPage.eval<{ text: string; retryH: number; picStillOpen: boolean }>(`({
      text: document.querySelector('.mark-dialog[open] .media-host-card[role="alert"] p')?.textContent ?? "",
      retryH: document.querySelector('.mark-dialog[open] .media-host-btn-go')?.getBoundingClientRect().height ?? 0,
      picStillOpen: !!document.querySelector('.pic-dialog[open]'),
    })`)
    need(/drawing tools could not load/i.test(markFail.text) && markFail.retryH >= 44 && markFail.picStillOpen,
      `Mark chunk failure UI wrong: ${JSON.stringify(markFail)}`)

    await lazyPage.cdp("Network.setBlockedURLs", { urls: [] })
    await clickCenter(lazyPage, '.mark-dialog[open] .media-host-btn-go', { touch: true })
    await lazyPage.waitFor(`!!document.querySelector(".mark-dialog[open] .mark-photo")`, { timeout: 10_000, label: "Mark loaded after Try again" })
    const chunksAfterMark = await loadedChunkPaths(lazyPage)
    const mediaAfterMark = await mediaMarkersIn(chunksAfterMark)
    need(mediaAfterMark.includes("mark"), `Mark chunk did not load on demand: ${JSON.stringify(mediaAfterMark)}`)

    // Close Mark then Picture with Escape.
    await lazyPage.press("Escape")
    await lazyPage.waitFor(`!document.querySelector(".mark-dialog[open]")`, { timeout: 5_000, label: "Mark closed" })
    await lazyPage.press("Escape")
    await lazyPage.waitFor(`!document.querySelector(".pic-dialog[open]")`, { timeout: 5_000, label: "Picture closed" })

    // 14c. Photo chunk fails -> plain sentence & Try again, file + draft kept -> unblocked Try again succeeds.
    await lazyPage.cdp("Network.setBlockedURLs", { urls: ["*chunk-*.js"] })
    await lazyPage.chooseFiles('.say input[type="file"]', [join(SAMPLES, "turned.jpg")])
    await lazyPage.waitFor(`!!document.querySelector(".tray li[data-wrong][data-retry]")`, { timeout: 8_000, label: "Photo chunk error shown in tray" })
    const photoFail = await lazyPage.eval<{ text: string; retryH: number; draft: string }>(`({
      text: document.querySelector(".tray li[data-wrong] .chip-error, .tray li[data-wrong] small")?.textContent ?? "",
      retryH: document.querySelector(".tray li .tray-retry")?.getBoundingClientRect().height ?? 0,
      draft: document.querySelector(".say textarea")?.value ?? "",
    })`)
    need(/photo tools/i.test(photoFail.text) && photoFail.retryH >= 44 && photoFail.draft === "Keep my draft words.",
      `Photo chunk failure UI wrong: ${JSON.stringify(photoFail)}`)

    await lazyPage.cdp("Network.setBlockedURLs", { urls: [] })
    await clickCenter(lazyPage, ".tray li .tray-retry", { touch: true })
    await lazyPage.waitFor(`document.querySelectorAll(".tray li").length === 1 && !document.querySelector(".tray li .chip-bar") && !document.querySelector(".tray li[data-wrong]")`, { timeout: 15_000, label: "Photo uploaded after Try again" })
    const chunksAfterPhoto = await loadedChunkPaths(lazyPage)
    const mediaAfterPhoto = await mediaMarkersIn(chunksAfterPhoto)
    need(mediaAfterPhoto.includes("photo") && mediaAfterPhoto.includes("upload"),
      `Photo/upload chunks did not load on demand: ${JSON.stringify(mediaAfterPhoto)}`)
    await clickCenter(lazyPage, ".tray li .tray-remove", { touch: true })
    await lazyPage.waitFor(`document.querySelectorAll(".tray li").length === 0`, { timeout: 5_000, label: "Lazy tray cleared" })

    // 14d & 14e (run side by side in one ~20s window): a chunk that STALLS (never answers, never fails)
    // hits the ~20s time limit for both an opening card (Picture) and attach.ts (video tools), keeps
    // the attached file and draft text, and a later Try again succeeds via ?retry=1 even while the first request stays stalled.
    stallPage = await launchPage({ viewport: "phone", theme: "dark" })
    await stallPage.cdp("Page.addScriptToEvaluateOnNewDocument", {
      source: `Object.defineProperty(navigator, "connection", { configurable: true, get: () => ({ saveData: true, effectiveType: "4g" }) });`,
    })
    await server.signIn(stallPage, "w/proj-1/chat")
    await stallPage.waitFor(`!!document.querySelector('button.shot[aria-label="Open dashboard.png"]')`, { timeout: 12_000, label: "Stall check page ready" })
    await stallPage.eval(`(() => {
      const ta = document.querySelector(".say textarea");
      const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set;
      setter.call(ta, "Keep stall draft.");
      ta.dispatchEvent(new Event("input", { bubbles: true }));
    })()`)

    await waitForPictureTarget(stallPage, 'button.shot[aria-label="Open dashboard.png"]')
    // Pause every /chunk-*.js request (never continue or fail); ?retry=N does not match *chunk-*.js so Try again bypasses the stall.
    await Promise.all([
      lazyPage.cdp("Fetch.enable", { patterns: [{ urlPattern: "*chunk-*.js" }] }),
      stallPage.cdp("Fetch.enable", { patterns: [{ urlPattern: "*chunk-*.js" }] }),
    ])

    const [filmStallMs, picStallMs] = await Promise.all([
      (async () => {
        const t0 = Date.now()
        await lazyPage!.chooseFiles('.say input[type="file"]', [join(SAMPLES, "silent.mp4")])
        await lazyPage!.waitFor(`!!document.querySelector(".tray li[data-wrong][data-retry]")`, { timeout: 30_000, label: "Stalled video chunk timed out in tray" })
        const elapsed = Date.now() - t0
        const filmFail = await lazyPage!.eval<{ text: string; retryH: number; draft: string; count: number }>(`({
          text: document.querySelector(".tray li[data-wrong] .chip-error, .tray li[data-wrong] small")?.textContent ?? "",
          retryH: document.querySelector(".tray li .tray-retry")?.getBoundingClientRect().height ?? 0,
          draft: document.querySelector(".say textarea")?.value ?? "",
          count: document.querySelectorAll(".tray li").length,
        })`)
        need(
          elapsed >= 18_000 && /video tools/i.test(filmFail.text) && filmFail.retryH >= 44 && filmFail.count === 1 && filmFail.draft === "Keep my draft words.",
          `Stalled video chunk UI/timeout wrong (${elapsed}ms): ${JSON.stringify(filmFail)}`,
        )
        await clickCenter(lazyPage!, ".tray li .tray-retry", { touch: true })
        await lazyPage!.waitFor(`document.querySelectorAll(".tray li").length === 1 && !document.querySelector(".tray li .chip-bar") && !document.querySelector(".tray li[data-wrong]")`, { timeout: 15_000, label: "Video finished after stalled-chunk Try again" })
        await lazyPage!.cdp("Fetch.disable")
        return elapsed
      })(),
      (async () => {
        const t0 = Date.now()
        await clickCenter(stallPage!, 'button.shot[aria-label="Open dashboard.png"]', { touch: true })
        await stallPage!.waitFor(`!!document.querySelector('.pic-dialog[open] .media-host-card[role="status"]')`, { timeout: 3_000, label: "Picture loading state shown immediately" })
        await stallPage!.waitFor(`!!document.querySelector('.pic-dialog[open] .media-host-card[role="alert"]')`, { timeout: 30_000, label: "Stalled picture chunk timed out" })
        const elapsed = Date.now() - t0
        const picStall = await stallPage!.eval<{ text: string; retryH: number; draft: string }>(`({
          text: document.querySelector('.pic-dialog[open] .media-host-card[role="alert"] p')?.textContent ?? "",
          retryH: document.querySelector('.pic-dialog[open] .media-host-btn-go')?.getBoundingClientRect().height ?? 0,
          draft: document.querySelector('.say textarea')?.value ?? "",
        })`)
        need(
          elapsed >= 18_000 && /picture viewer could not load/i.test(picStall.text) && picStall.retryH >= 44 && picStall.draft === "Keep stall draft.",
          `Stalled picture chunk UI/timeout wrong (${elapsed}ms): ${JSON.stringify(picStall)}`,
        )
        await clickCenter(stallPage!, '.pic-dialog[open] .media-host-btn-go', { touch: true })
        await stallPage!.waitFor(`!!document.querySelector(".pic-dialog[open] .pic-photo")`, { timeout: 10_000, label: "Picture opened after stalled-chunk Try again" })
        await stallPage!.cdp("Fetch.disable")
        return elapsed
      })(),
    ])

    const chunksAfterFilm = await loadedChunkPaths(lazyPage)
    const mediaAfterFilm = await mediaMarkersIn(chunksAfterFilm)
    need(mediaAfterFilm.includes("film"), `Film chunk did not load on demand: ${JSON.stringify(mediaAfterFilm)}`)
    need((await lazyPage.eval<string>(`document.querySelector(".say textarea")?.value ?? ""`)) === "Keep my draft words.",
      "Draft words were lost across chunk failures and stall")

    // 14f. Idle prefetch on normal connection (guestPage stayed open idle while lazyPage & stallPage ran).
    const prefetched = await (async () => {
      const deadline = Date.now() + 12_000
      while (Date.now() < deadline) {
        const got = await mediaMarkersIn(await loadedChunkPaths(guestPage!))
        if (got.length === 5) return got
        await Bun.sleep(250)
      }
      return await mediaMarkersIn(await loadedChunkPaths(guestPage!))
    })()
    need(prefetched.length === 5, `Idle prefetch did not warm all 5 lazy media chunks on normal connection: ${JSON.stringify(prefetched)}`)

    // Verify CSP stayed clean across the entire run.
    const violations = await page.eval<string[]>(`window.__csp ?? []`)
    cspViolations.push(...violations)
    need(cspViolations.length === 0, `CSP violations occurred: ${cspViolations.join("; ")}`)

    // Verify zero mention of T3 Code in any composer/tray/viewer text.
    const pageText = await page.eval<string>(`document.body.innerText`)
    need(!/\bT3 Code\b/i.test(pageText), "Found 'T3 Code' text on page")

    console.log(
      `PASS media-page: HEIC(${heicJpgInfo.width}x${heicJpgInfo.height}, ${heifRequests} heif req), ` +
      `turned(${turnedJpgInfo.width}x${turnedJpgInfo.height}), screen.png(exact), ` +
      `talk.mp4(${stTalk.doc.film!.stills.length} stills + words), silent.mp4(${stSilent.doc.film!.stills.length} stills), ` +
      `broken(jpg/heic/mp4), 6x Mark(tray/msg/guest-room/proof/God pictures/Proof plate), discard, long draft preserved, archived read-only, cancel, offline-resume(5MB), reload, >500MB(0 req), ` +
      `hanging-speech(${hangElapsed}ms), voice-via-up, SVG/HTML, guest-isolation, ` +
      `lazy-chunks(0->pic->mark->photo+up->film, fail+retry, stall-timeout(film ${filmStallMs}ms, pic ${picStallMs}ms)+retry, idle-prefetch=5/5)` +
      (WANT_SHOTS ? `, shots -> ${SHOTS_DIR}` : ""),
    )
  } finally {
    await stallPage?.close().catch(() => {})
    await lazyPage?.close().catch(() => {})
    await guestPage?.close().catch(() => {})
    await page?.close().catch(() => {})
    await server.close().catch(() => {})
    speechServer.stop(true)
    rmSync(tmpFiles, { recursive: true, force: true })
  }
}

await main()
