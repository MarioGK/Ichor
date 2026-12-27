/**
 * Real-Chromium touch, mouse, pen, keyboard and pixel tests for src/web/mark.tsx and src/web/picture.tsx.
 * Covers drawing accuracy before/after zoom & pan, pinch without stray marks, second-finger stroke cancel,
 * background scroll lock, arrow, text, all 5 colours on white/black/photo, undo & clear (including undo of clear),
 * turned.jpg upright 3024x4032 full-res export without EXIF metadata, unchanged original bytes, single close
 * confirmation & Escape isolation, refused onAttach, SVG/HTML/broken-file refusal, palm rejection, picture viewer,
 * phone/desktop & dark/light screenshots into $HOME/ichor/shots/.
 */
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { deflateSync } from "node:zlib"
import { sniff } from "../../src/media.ts"
import { findChromium, serveModule, withPage } from "../page-kit.ts"

const REPO = resolve(import.meta.dir, "..", "..")
const SAMPLES_DIR = resolve(import.meta.dir, "samples")

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

function sha256(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex")
}

/** Encodes a solid-colour RGB PNG (zero external dependencies) for white/black contrast tests. */
function solidPng(width: number, height: number, r: number, g: number, b: number): Uint8Array {
  const row = new Uint8Array(1 + width * 3)
  row[0] = 0
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = r
    row[1 + x * 3 + 1] = g
    row[1 + x * 3 + 2] = b
  }
  const raw = new Uint8Array(row.length * height)
  for (let y = 0; y < height; y++) raw.set(row, y * row.length)
  const idat = deflateSync(raw)

  const crcTable = new Uint32Array(256)
  for (let n = 0; n < 256; n++) {
    let c = n
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1)
    crcTable[n] = c >>> 0
  }
  const crc32 = (data: Uint8Array) => {
    let c = 0xffffffff
    for (let i = 0; i < data.length; i++) c = crcTable[(c ^ data[i]!) & 0xff]! ^ (c >>> 8)
    return (c ^ 0xffffffff) >>> 0
  }
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length)
    const dv = new DataView(out.buffer)
    dv.setUint32(0, data.length)
    for (let i = 0; i < 4; i++) out[4 + i] = type.charCodeAt(i)
    out.set(data, 8)
    dv.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)))
    return out
  }
  const ihdr = new Uint8Array(13)
  const idv = new DataView(ihdr.buffer)
  idv.setUint32(0, width)
  idv.setUint32(4, height)
  ihdr[8] = 8
  ihdr[9] = 2
  const sig = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const parts = [sig, chunk("IHDR", ihdr), chunk("IDAT", idat), chunk("IEND", new Uint8Array(0))]
  const total = parts.reduce((s, p) => s + p.length, 0)
  const png = new Uint8Array(total)
  let off = 0
  for (const p of parts) { png.set(p, off); off += p.length }
  return png
}

if (!findChromium()) {
  console.log("Chromium not found; skipping browser mark tests.")
  process.exit(0)
}

const turnedPath = join(SAMPLES_DIR, "turned.jpg")
const screenPath = join(SAMPLES_DIR, "screen.png")
const smallGpsPath = join(SAMPLES_DIR, "small-gps.jpg")
const brokenPath = join(SAMPLES_DIR, "broken.jpg")

const turnedBytesBefore = readFileSync(turnedPath)
const turnedHashBefore = sha256(turnedBytesBefore)
const screenHashBefore = sha256(readFileSync(screenPath))

const whitePng = solidPng(600, 400, 255, 255, 255)
const blackPng = solidPng(600, 400, 0, 0, 0)
const svgPayload = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><script>window.__xss=1</script><rect width="200" height="200" fill="#ff0000"/></svg>`
const htmlPayload = `<!doctype html><html><body><script>window.__xss=1</script><p>not a picture</p></body></html>`

const tmp = mkdtempSync(join(tmpdir(), "ichor-mark-test-"))
const harnessTsx = join(tmp, "harness.tsx")

writeFileSync(
  harnessTsx,
  `
import React, { useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import "${join(REPO, "src/web/style.css")}"
import { Mark, MARK_COLORS } from "${join(REPO, "src/web/mark.tsx")}"
import { closePicture, openPicture, Pictures } from "${join(REPO, "src/web/picture.tsx")}"

interface MarkReq {
  src: string
  name: string
  type?: string
  blob?: Blob
}

declare global {
  interface Window {
    __api: {
      openMark(req: MarkReq): void
      closeMark(): void
      openPic(req: { src: string; name: string; type?: string; caption?: string; withMark?: boolean; blob?: Blob }): void
      closePic(): void
      setAttachReply(reply: true | string): void
      clearAttached(): void
      getAttached(): { name: string; type: string; size: number; ms: number; hasExif: boolean; w: number; h: number; head: number[] } | null
      sampleAttached(points: Array<[number, number]>): Promise<Array<[number, number, number, number]>>
      sampleAttachedBox(x0: number, y0: number, x1: number, y1: number, step?: number): Promise<{ minDiff: number; maxDiff: number; changed: number; total: number; samples: Array<[number, number, number]> }>
      getOverlayNonZeroCount(): number
      getPhotoBox(): { left: number; top: number; width: number; height: number; naturalWidth: number; naturalHeight: number; stageLeft: number; stageTop: number; stageWidth: number; stageHeight: number } | null
      getPicPhotoBox(): { left: number; top: number; width: number; height: number; stageWidth: number; stageHeight: number } | null
      makeBlobUrl(kind: "png" | "svg-as-svg" | "svg-as-png" | "html-as-jpg"): { url: string; blob: Blob }
      getEscapes(): number
      resetEscapes(): void
      getCspViolations(): string[]
      isMarkOpen(): boolean
      isPicOpen(): boolean
      colors(): Array<{ id: string; name: string; fill: string; edge: string }>
    }
    __xss?: number
  }
}

let setMarkState: React.Dispatch<React.SetStateAction<MarkReq | null>>
let attachReply: true | string = true
let lastFile: File | null = null
let lastMeta: { name: string; type: string; size: number; ms: number; hasExif: boolean; w: number; h: number; head: number[] } | null = null
let lastImg: HTMLImageElement | null = null
let escaped = 0
const cspViolations: string[] = []

addEventListener("securitypolicyviolation", e => {
  cspViolations.push(\`\${e.violatedDirective}: \${e.blockedURI}\`)
})

addEventListener("keydown", e => {
  if (e.key === "Escape" && !e.defaultPrevented) escaped++
})

async function recordAttached(file: File, ms: number) {
  lastFile = file
  const buf = new Uint8Array(await file.arrayBuffer())
  let hasExif = false
  for (let i = 0; i + 4 <= buf.length; i++) {
    if (buf[i] === 0x45 && buf[i + 1] === 0x78 && buf[i + 2] === 0x69 && buf[i + 3] === 0x66) {
      hasExif = true
      break
    }
  }
  const url = URL.createObjectURL(file)
  const img = new Image()
  await new Promise<void>((ok, fail) => {
    img.onload = () => ok()
    img.onerror = () => fail(new Error("Exported file failed to decode"))
    img.src = url
  })
  lastImg = img
  lastMeta = {
    name: file.name,
    type: file.type,
    size: file.size,
    ms,
    hasExif,
    w: img.naturalWidth,
    h: img.naturalHeight,
    head: [...buf.subarray(0, 16)],
  }
}

function Harness() {
  const [markReq, setMarkReq] = useState<MarkReq | null>(null)
  setMarkState = setMarkReq

  useEffect(() => {
    window.__api = {
      openMark(req) { setMarkState(req) },
      closeMark() { setMarkState(null) },
      openPic(req) {
        openPicture({
          src: req.src,
          name: req.name,
          type: req.type,
          caption: req.caption,
          blob: req.blob,
          onMark: req.withMark ? async (file) => {
            const t0 = performance.now()
            if (attachReply === true) {
              await recordAttached(file, performance.now() - t0)
              return true
            }
            return attachReply
          } : undefined,
        })
      },
      closePic() { closePicture() },
      setAttachReply(reply) { attachReply = reply },
      clearAttached() { lastFile = null; lastMeta = null; lastImg = null },
      getAttached() { return lastMeta },
      async sampleAttached(points) {
        if (!lastImg) throw new Error("No attached image")
        const c = document.createElement("canvas")
        c.width = lastImg.naturalWidth
        c.height = lastImg.naturalHeight
        const ctx = c.getContext("2d")!
        ctx.drawImage(lastImg, 0, 0)
        const out = points.map(([x, y]) => {
          const d = ctx.getImageData(Math.min(c.width - 1, Math.max(0, Math.round(x))), Math.min(c.height - 1, Math.max(0, Math.round(y))), 1, 1).data
          return [d[0]!, d[1]!, d[2]!, d[3]!] as [number, number, number, number]
        })
        c.width = 0; c.height = 0
        return out
      },
      async sampleAttachedBox(x0, y0, x1, y1, step = 2) {
        if (!lastImg) throw new Error("No attached image")
        const c = document.createElement("canvas")
        c.width = lastImg.naturalWidth
        c.height = lastImg.naturalHeight
        const ctx = c.getContext("2d")!
        ctx.drawImage(lastImg, 0, 0)
        const w = Math.max(1, Math.round(x1 - x0))
        const h = Math.max(1, Math.round(y1 - y0))
        const data = ctx.getImageData(Math.round(x0), Math.round(y0), w, h).data
        const bgR = data[0]!, bgG = data[1]!, bgB = data[2]!
        let minDiff = 999, maxDiff = 0, changed = 0, total = 0
        const samples: Array<[number, number, number]> = []
        for (let y = 0; y < h; y += step) {
          for (let x = 0; x < w; x += step) {
            const idx = (y * w + x) * 4
            const r = data[idx]!, g = data[idx + 1]!, b = data[idx + 2]!
            const d = Math.abs(r - bgR) + Math.abs(g - bgG) + Math.abs(b - bgB)
            if (d < minDiff) minDiff = d
            if (d > maxDiff) maxDiff = d
            if (d > 40) {
              changed++
              if (samples.length < 24) samples.push([r, g, b])
            }
            total++
          }
        }
        c.width = 0; c.height = 0
        return { minDiff, maxDiff, changed, total, samples }
      },
      getOverlayNonZeroCount() {
        const c = document.querySelector<HTMLCanvasElement>(".mark-canvas")
        if (!c || !c.width || !c.height) return 0
        const ctx = c.getContext("2d")
        if (!ctx) return 0
        const d = ctx.getImageData(0, 0, c.width, c.height).data
        let n = 0
        for (let i = 3; i < d.length; i += 16) if (d[i]! > 20) n++
        return n
      },
      getPhotoBox() {
        const img = document.querySelector<HTMLImageElement>(".mark-photo")
        const stage = document.querySelector<HTMLElement>(".mark-stage")
        if (!img || !stage) return null
        const r = img.getBoundingClientRect()
        const sr = stage.getBoundingClientRect()
        return {
          left: r.left, top: r.top, width: r.width, height: r.height,
          naturalWidth: img.naturalWidth, naturalHeight: img.naturalHeight,
          stageLeft: sr.left, stageTop: sr.top, stageWidth: sr.width, stageHeight: sr.height,
        }
      },
      getPicPhotoBox() {
        const img = document.querySelector<HTMLImageElement>(".pic-photo")
        const stage = document.querySelector<HTMLElement>(".pic-stage")
        if (!img || !stage) return null
        const r = img.getBoundingClientRect()
        const sr = stage.getBoundingClientRect()
        return { left: r.left, top: r.top, width: r.width, height: r.height, stageWidth: sr.width, stageHeight: sr.height }
      },
      makeBlobUrl(kind) {
        if (kind === "png") {
          const c = document.createElement("canvas")
          c.width = 120; c.height = 90
          const ctx = c.getContext("2d")!
          ctx.fillStyle = "#406080"; ctx.fillRect(0, 0, 120, 90)
          const b64 = c.toDataURL("image/png").split(",")[1]!
          const bin = atob(b64)
          const bytes = new Uint8Array(bin.length)
          for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
          const blob = new Blob([bytes], { type: "image/png" })
          return { url: URL.createObjectURL(blob), blob }
        }
        if (kind === "svg-as-svg") {
          const blob = new Blob([\`${svgPayload}\`], { type: "image/svg+xml" })
          return { url: URL.createObjectURL(blob), blob }
        }
        if (kind === "svg-as-png") {
          const blob = new Blob([\`${svgPayload}\`], { type: "image/png" })
          return { url: URL.createObjectURL(blob), blob }
        }
        const blob = new Blob([\`${htmlPayload}\`], { type: "image/jpeg" })
        return { url: URL.createObjectURL(blob), blob }
      },
      getEscapes() { return escaped },
      resetEscapes() { escaped = 0 },
      getCspViolations() { return [...cspViolations] },
      isMarkOpen() { return !!document.querySelector(".mark-dialog[open]") },
      isPicOpen() { return !!document.querySelector(".pic-dialog[open]") },
      colors() { return MARK_COLORS.map(c => ({ ...c })) },
    }
  }, [])

  let attachStart = 0
  return (
    <div id="bg-scroll" style={{ height: "100dvh", overflowY: "auto", padding: 16 }}>
      <div style={{ height: 2600 }}>
        <h1>Background Page</h1>
        <button id="trigger" type="button">Open</button>
        <p style={{ marginTop: 1200 }}>Far below</p>
      </div>
      {markReq && (
        <Mark
          src={markReq.src}
          name={markReq.name}
          type={markReq.type}
          blob={markReq.blob}
          onAttach={async (file) => {
            if (attachReply === true) {
              await recordAttached(file, attachStart ? performance.now() - attachStart : 0)
              return true
            }
            return attachReply
          }}
          onClose={() => setMarkReq(null)}
        />
      )}
      <Pictures />
    </div>
  )
}

// Track click timing on Attach button accurately for 12MP benchmark.
addEventListener("click", e => {
  const el = e.target instanceof Element ? e.target.closest('button[aria-label="Attach marked copy"]') : null
  if (el) (window as any).__attachClickedAt = performance.now()
}, true)

createRoot(document.getElementById("app")!).render(<Harness />)
`,
)

const modServer = await serveModule({
  entry: harnessTsx,
  title: "Mark & Picture Test",
  extraFiles: {
    "/media/turned.jpg": { file: turnedPath, type: "image/jpeg" },
    "/media/screen.png": { file: screenPath, type: "image/png" },
    "/media/small-gps.jpg": { file: smallGpsPath, type: "image/jpeg" },
    "/media/broken.jpg": { file: brokenPath, type: "image/jpeg" },
    "/media/white.png": { body: whitePng, type: "image/png" },
    "/media/black.png": { body: blackPng, type: "image/png" },
    "/media/svg-honest.svg": { body: svgPayload, type: "image/svg+xml" },
    "/media/svg-disguised.png": { body: svgPayload, type: "image/png" },
    "/media/html-disguised.jpg": { body: htmlPayload, type: "image/jpeg" },
  },
})

const shotsDir = join(process.env.HOME || homedir(), "ichor", "shots")
mkdirSync(shotsDir, { recursive: true })

let turnedAttachMs = 0

try {
  await withPage({ viewport: "phone", theme: "dark" }, async page => {
    await page.goto(modServer.url)
    await page.waitFor(`Boolean(window.__api)`, { label: "harness ready" })

    const clickBtn = async (selector: string) => {
      const pt = await page.eval<{ x: number; y: number } | null>(`(() => {
        const el = document.querySelector(${JSON.stringify(selector)});
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
      })()`)
      need(pt, `Button not found: ${selector}`)
      await page.tap([pt.x, pt.y])
    }

    // Closing the dialog also schedules history.back(). Its popstate must precede the next editor.
    const waitMarkClosed = () => page.waitFor(
      `!document.querySelector(".mark-dialog") && !history.state?.ichorMark`,
      { label: "mark dialog and history entry closed" },
    )

    const waitMarkReady = async () => {
      await page.waitFor(`Boolean(document.querySelector(".mark-photo") && window.__api.getPhotoBox()?.width > 20)`, { label: "mark image ready" })
      await Bun.sleep(40)
    }

    // =========================================================================
    // 1. Turned 12MP JPEG (3024x4032 upright): draw with finger, zoom & pan,
    //    draw again after zoom/pan, verify pixels & upright corners & no EXIF,
    //    report attach timing, verify original bytes unchanged.
    // =========================================================================
    await page.eval(`document.getElementById("trigger").focus()`)
    await page.eval(`window.__api.openMark({ src: "/media/turned.jpg", name: "turned.jpg", type: "image/jpeg" })`)
    await waitMarkReady()

    // Check phone layout at 390px: no horizontal overflow, all buttons >= 44px high
    const phoneMetrics = await page.eval<{ overflow: boolean; smallBtns: string[] }>(`(() => {
      const dlg = document.querySelector(".mark-dialog");
      const btns = [...dlg.querySelectorAll("button")].filter(b => b.offsetParent !== null);
      const small = btns.filter(b => {
        const r = b.getBoundingClientRect();
        return r.height < 44 || r.width < 44;
      }).map(b => b.getAttribute("aria-label") || b.textContent?.trim() || "btn");
      return { overflow: dlg.scrollWidth > dlg.clientWidth + 1, smallBtns: small };
    })()`)
    need(!phoneMetrics.overflow, "Phone 390px Mark dialog overflows horizontally")
    need(phoneMetrics.smallBtns.length === 0, `Phone buttons smaller than 44px: ${phoneMetrics.smallBtns.join(", ")}`)

    // Verify 360px phone has no overflow and >= 44px buttons too
    await page.setViewport({ width: 360, height: 780, scale: 3, mobile: true, touch: true })
    await Bun.sleep(60)
    const narrowMetrics = await page.eval<{ overflow: boolean; smallBtns: string[] }>(`(() => {
      const dlg = document.querySelector(".mark-dialog");
      const btns = [...dlg.querySelectorAll("button")].filter(b => b.offsetParent !== null);
      const small = btns.filter(b => {
        const r = b.getBoundingClientRect();
        return r.height < 44 || r.width < 44;
      }).map(b => b.getAttribute("aria-label") || b.textContent?.trim() || "btn");
      return { overflow: dlg.scrollWidth > dlg.clientWidth + 1, smallBtns: small };
    })()`)
    need(!narrowMetrics.overflow, "Phone 360px Mark dialog overflows horizontally")
    need(narrowMetrics.smallBtns.length === 0, `360px phone buttons smaller than 44px: ${narrowMetrics.smallBtns.join(", ")}`)
    await page.setViewport("phone")
    await page.waitFor(`window.__api.getPhotoBox()?.width > 360`, { label: "390 refit" })
    await Bun.sleep(40)

    const box0 = await page.eval<any>(`window.__api.getPhotoBox()`)
    need(box0.naturalWidth === 3024 && box0.naturalHeight === 4032, `turned.jpg not shown upright: ${box0.naturalWidth}x${box0.naturalHeight}`)

    // First verify pinch-zoom leaves NO mark AND second finger landing mid-drag cancels begun stroke
    await page.dragWithSecondFinger({
      firstBefore: [
        [box0.left + box0.width * 0.35, box0.top + box0.height * 0.45],
        [box0.left + box0.width * 0.42, box0.top + box0.height * 0.45],
      ],
      firstEnd: [box0.left + box0.width * 0.25, box0.top + box0.height * 0.40],
      second: [
        [box0.left + box0.width * 0.65, box0.top + box0.height * 0.55],
        [box0.left + box0.width * 0.80, box0.top + box0.height * 0.65],
      ],
      steps: 6,
      delayMs: 10,
    })
    await Bun.sleep(60)
    const afterPinch = await page.eval<{ nonZero: number; width: number; bgScroll: number }>(`({
      nonZero: window.__api.getOverlayNonZeroCount(),
      width: window.__api.getPhotoBox().width,
      bgScroll: document.getElementById("bg-scroll").scrollTop,
    })`)
    need(afterPinch.nonZero === 0, `Second-finger pinch left stray mark pixels: ${afterPinch.nonZero}`)
    need(afterPinch.width > box0.width * 1.15, `Two-finger pinch did not zoom: before=${box0.width}, after=${afterPinch.width}`)
    need(afterPinch.bgScroll === 0, `Background page scrolled during pinch: ${afterPinch.bgScroll}`)

    // Reset to whole picture via button
    await clickBtn('button[aria-label="Show whole picture"]')
    await Bun.sleep(50)
    const boxReset = await page.eval<any>(`window.__api.getPhotoBox()`)
    need(Math.abs(boxReset.width - box0.width) < 3, `Whole picture button did not reset zoom: ${boxReset.width} vs ${box0.width}`)

    // Draw stroke #1 (Yellow) across the center of turned.jpg BEFORE zooming
    await clickBtn('button[aria-label="Yellow"]')
    const s1y = boxReset.top + boxReset.height * 0.5
    const s1x0 = boxReset.left + boxReset.width * 0.25
    const s1x1 = boxReset.left + boxReset.width * 0.75
    await page.drag([[s1x0, s1y], [s1x1, s1y]], { steps: 6, delayMs: 8 })
    await Bun.sleep(50)

    // Verify background page did not scroll during vertical touch drag either
    const bgScrollAfterDrag = await page.eval<number>(`document.getElementById("bg-scroll").scrollTop`)
    need(bgScrollAfterDrag === 0, `Background scrolled during drawing: ${bgScrollAfterDrag}`)

    // Pinch-zoom AND move (shift midpoint up-left), then draw stroke #2 (Red) at a known screen point
    await page.pinch(
      [[boxReset.left + boxReset.width * 0.35, boxReset.top + boxReset.height * 0.55], [boxReset.left + boxReset.width * 0.65, boxReset.top + boxReset.height * 0.55]],
      [[boxReset.left + boxReset.width * 0.15, boxReset.top + boxReset.height * 0.40], [boxReset.left + boxReset.width * 0.80, boxReset.top + boxReset.height * 0.40]],
      { steps: 8, delayMs: 10 },
    )
    await Bun.sleep(60)
    const boxZoomed = await page.eval<any>(`window.__api.getPhotoBox()`)
    need(boxZoomed.width > boxReset.width * 1.4, `Pinch zoom too small: ${boxZoomed.width} vs ${boxReset.width}`)

    await clickBtn('button[aria-label="Red"]')
    // Pick a screen line strictly inside the visible stage & photo rect after zoom+move
    const zScreenX0 = Math.max(boxZoomed.stageLeft + 40, boxZoomed.left + 40)
    const zScreenX1 = Math.min(boxZoomed.stageLeft + boxZoomed.stageWidth - 40, boxZoomed.left + boxZoomed.width - 40)
    const zScreenY = boxZoomed.stageTop + boxZoomed.stageHeight * 0.55
    // Compute the exact expected image coordinates for the midpoint of this zoomed stroke!
    const expectedImgX = ((zScreenX0 + zScreenX1) / 2 - boxZoomed.left) / boxZoomed.width * 3024
    const expectedImgY = (zScreenY - boxZoomed.top) / boxZoomed.height * 4032
    await page.drag([[zScreenX0, zScreenY], [zScreenX1, zScreenY]], { steps: 6, delayMs: 8 })
    await Bun.sleep(50)

    // Attach 12MP turned.jpg and measure exact wall-clock time
    const tAttachStart = performance.now()
    await clickBtn('button[aria-label="Attach marked copy"]')
    await page.waitFor(`window.__api.getAttached() !== null`, { timeout: 15_000, label: "12MP attach finished" })
    turnedAttachMs = Math.round(performance.now() - tAttachStart)

    const attachedTurned = await page.eval<any>(`window.__api.getAttached()`)
    need(attachedTurned.name === "turned-marked.jpg", `Wrong marked filename: ${attachedTurned.name}`)
    need(attachedTurned.type === "image/jpeg", `Wrong marked MIME: ${attachedTurned.type}`)
    need(attachedTurned.w === 3024 && attachedTurned.h === 4032, `Marked turned.jpg wrong size: ${attachedTurned.w}x${attachedTurned.h}`)
    need(!attachedTurned.hasExif, "Marked turned.jpg still contains EXIF metadata!")
    need(attachedTurned.head[0] === 0xff && attachedTurned.head[1] === 0xd8 && attachedTurned.head[2] === 0xff, "Marked copy is not valid JPEG bytes")
    need(!(await page.eval<boolean>(`window.__api.isMarkOpen()`)), "Mark should close after successful attach")

    // Verify upright corners AND both marks at their exact image coordinates!
    const pxCheck = await page.eval<Array<[number, number, number, number]>>(`window.__api.sampleAttached([
      [120, 120],
      [2900, 120],
      [120, 3900],
      [2900, 3900],
      [1512, 2016],
      [${Math.round(expectedImgX)}, ${Math.round(expectedImgY)}],
    ])`)
    const [tl, tr, bl, br, yellowMid, redZoomedMid] = pxCheck
    // Red TL, Green TR, Blue BL, Yellow BR
    need(tl![0] > 180 && tl![1] < 80 && tl![2] < 80, `Exported TL not red (not upright): ${tl}`)
    need(tr![1] > 130 && tr![0] < 80 && tr![2] < 90, `Exported TR not green (not upright): ${tr}`)
    need(bl![2] > 180 && bl![0] < 80 && bl![1] < 120, `Exported BL not blue (not upright): ${bl}`)
    need(br![0] > 190 && br![1] > 160 && br![2] < 80, `Exported BR not yellow (not upright): ${br}`)
    // Yellow mark at center (1512, 2016)
    need(yellowMid![0] > 210 && yellowMid![1] > 175 && yellowMid![2] < 80, `Yellow stroke not at expected center: ${yellowMid}`)
    // Red mark drawn after zoom+pan at exact mapped image coords
    need(redZoomedMid![0] > 185 && redZoomedMid![1] < 90 && redZoomedMid![2] < 100, `Zoomed red stroke not at expected image pixel (${Math.round(expectedImgX)},${Math.round(expectedImgY)}): ${redZoomedMid}`)

    // Verify focus returned to trigger button after close
    const activeAfterClose = await page.eval<string>(`document.activeElement?.id || ""`)
    need(activeAfterClose === "trigger", `Focus did not return to trigger button: got "${activeAfterClose}"`)

    // Verify large-canvas refusal fallback (simulates older iPhone refusing huge canvas):
    // 1) Refusing > 9M px falls back to <= 8M px and still attaches a valid non-empty upright JPEG.
    // 2) Refusing every canvas size never attaches an empty file and shows a plain-English message.
    await page.eval(`(() => {
      window.__origToBlob = HTMLCanvasElement.prototype.toBlob;
      HTMLCanvasElement.prototype.toBlob = function(cb, type, q) {
        if (this.width * this.height > 9_000_000) return cb(null);
        return window.__origToBlob.call(this, cb, type, q);
      };
      window.__api.clearAttached();
      window.__api.openMark({ src: "/media/turned.jpg", name: "turned.jpg", type: "image/jpeg" });
    })()`)
    await waitMarkReady()
    const fbBox = await page.eval<any>(`window.__api.getPhotoBox()`)
    await page.drag([[fbBox.left + 80, fbBox.top + 120], [fbBox.left + 220, fbBox.top + 120]], { steps: 4, delayMs: 6 })
    await Bun.sleep(40)
    await clickBtn('button[aria-label="Attach marked copy"]')
    await page.waitFor(`window.__api.getAttached() !== null`, { timeout: 10_000, label: "fallback attach finished" })
    await waitMarkClosed()
    const fbAttached = await page.eval<any>(`window.__api.getAttached()`)
    need(fbAttached.size > 5000 && fbAttached.w * fbAttached.h <= 8_050_000 && fbAttached.w < fbAttached.h, `Fallback resize wrong: ${JSON.stringify(fbAttached)}`)

    await page.eval(`(() => {
      HTMLCanvasElement.prototype.toBlob = function(cb) { return cb(null); };
      window.__api.clearAttached();
      window.__api.openMark({ src: "/media/small-gps.jpg", name: "small-gps.jpg", type: "image/jpeg" });
    })()`)
    await waitMarkReady()
    const fbBox2 = await page.eval<any>(`window.__api.getPhotoBox()`)
    await page.drag([[fbBox2.left + 80, fbBox2.top + 80], [fbBox2.left + 160, fbBox2.top + 80]], { steps: 4, delayMs: 6 })
    await Bun.sleep(40)
    await clickBtn('button[aria-label="Attach marked copy"]')
    await page.waitFor(`Boolean(document.querySelector(".mark-banner[role=alert]"))`, { label: "all-canvas-fail error shown" })
    need((await page.eval<any>(`window.__api.getAttached()`)) === null, "Must never attach an empty picture when canvas fails")
    await page.eval(`HTMLCanvasElement.prototype.toBlob = window.__origToBlob; window.__api.closeMark()`)
    await waitMarkClosed()

    // =========================================================================
    // 2. All 5 colours on white.png AND black.png (contrasting edges make every
    //    colour clearly visible on both pure white and pure black), PNG stays PNG.
    // =========================================================================
    const colors = await page.eval<Array<{ id: string; name: string; fill: string; edge: string }>>(`window.__api.colors()`)
    need(colors.length === 5, `Expected 5 colours, got ${colors.length}`)

    for (const bg of ["white", "black"] as const) {
      await page.eval(`window.__api.clearAttached(); window.__api.openMark({ src: "/media/${bg}.png", name: "${bg}.png", type: "image/png" })`)
      await waitMarkReady()
      const b = await page.eval<any>(`window.__api.getPhotoBox()`)
      for (let i = 0; i < colors.length; i++) {
        await clickBtn(`button[aria-label="${colors[i]!.name}"]`)
        const y = b.top + b.height * (0.15 + i * 0.17)
        await page.drag([[b.left + b.width * 0.15, y], [b.left + b.width * 0.85, y]], { steps: 5, delayMs: 6 })
        await Bun.sleep(25)
      }
      await clickBtn('button[aria-label="Attach marked copy"]')
      await page.waitFor(`window.__api.getAttached() !== null`, { label: `${bg}.png attached` })
      await waitMarkClosed()
      const meta = await page.eval<any>(`window.__api.getAttached()`)
      need(meta.name === `${bg}-marked.png` && meta.type === "image/png", `PNG should stay PNG: ${JSON.stringify(meta)}`)
      need(meta.w === 600 && meta.h === 400, `${bg}.png dimensions changed: ${meta.w}x${meta.h}`)

      for (let i = 0; i < colors.length; i++) {
        const cy = Math.round(400 * (0.15 + i * 0.17))
        const stats = await page.eval<{ maxDiff: number; changed: number }>(`window.__api.sampleAttachedBox(120, ${Math.max(0, cy - 22)}, 480, ${Math.min(400, cy + 22)}, 2)`)
        need(stats.changed > 80 && stats.maxDiff > 120, `Colour ${colors[i]!.name} not clearly visible on ${bg}.png: ${JSON.stringify(stats)}`)
      }
    }

    // =========================================================================
    // 3. Arrow, Text (font-size >= 16px, empty text places nothing, Enter commits,
    //    tap elsewhere commits), Undo, Clear, Undo-after-Clear, Refused onAttach,
    //    Closing confirmation (X, Escape, Back gesture) & Escape isolation.
    // =========================================================================
    await page.eval(`window.__api.clearAttached(); window.__api.resetEscapes(); window.__api.openMark({ src: "/media/white.png", name: "white.png", type: "image/png" })`)
    await waitMarkReady()
    const bw = await page.eval<any>(`window.__api.getPhotoBox()`)

    // Closing with nothing drawn closes at once (no confirm dialog)
    await clickBtn('button[aria-label="Close"]')
    await Bun.sleep(40)
    need(!(await page.eval<boolean>(`window.__api.isMarkOpen()`)), "Empty Mark should close at once without asking")

    // Reopen and draw an Arrow, Text (empty ignored, real text placed), and test Undo + Clear + Undo-Clear
    await page.eval(`window.__api.openMark({ src: "/media/white.png", name: "white.png", type: "image/png" })`)
    await waitMarkReady()

    // Arrow tool
    await clickBtn('button[aria-label="Arrow"]')
    await clickBtn('button[aria-label="Blue"]')
    await page.drag(
      [[bw.left + bw.width * 0.15, bw.top + bw.height * 0.25], [bw.left + bw.width * 0.75, bw.top + bw.height * 0.25]],
      { steps: 5, delayMs: 8 },
    )
    await Bun.sleep(40)
    const afterArrow = await page.eval<number>(`window.__api.getOverlayNonZeroCount()`)
    need(afterArrow > 10, `Arrow drew nothing (nonZero=${afterArrow})`)

    // Text tool: tap, check input font-size >= 16px, press Enter on empty -> places nothing
    await clickBtn('button[aria-label="Text"]')
    await clickBtn('button[aria-label="Green"]')
    await page.tap([bw.left + bw.width * 0.2, bw.top + bw.height * 0.65])
    await page.waitFor(`Boolean(document.querySelector(".mark-text-input"))`, { label: "text input opened" })
    const inputFontPx = await page.eval<number>(`parseFloat(getComputedStyle(document.querySelector(".mark-text-input")).fontSize)`)
    need(inputFontPx >= 16, `Text input font-size must be >= 16px for iOS, got ${inputFontPx}px`)
    await page.press("Enter")
    await Bun.sleep(40)
    const afterEmptyText = await page.eval<number>(`window.__api.getOverlayNonZeroCount()`)
    need(afterEmptyText === afterArrow, "Empty text should place nothing")

    // Place real text via Enter
    await page.tap([bw.left + bw.width * 0.2, bw.top + bw.height * 0.65])
    await page.waitFor(`Boolean(document.querySelector(".mark-text-input"))`, { label: "text input opened again" })
    await page.keys("Fix button")
    await page.press("Enter")
    await Bun.sleep(40)
    const afterText = await page.eval<number>(`window.__api.getOverlayNonZeroCount()`)
    need(afterText > afterArrow, `Text did not draw on canvas: before=${afterArrow}, after=${afterText}`)

    // Place second text and commit by tapping elsewhere
    await page.tap([bw.left + bw.width * 0.2, bw.top + bw.height * 0.82])
    await page.waitFor(`Boolean(document.querySelector(".mark-text-input"))`, { label: "second text input opened" })
    await page.keys("Here")
    await page.tap([bw.left + bw.width * 0.85, bw.top + bw.height * 0.12])
    await Bun.sleep(40)
    const afterText2 = await page.eval<number>(`window.__api.getOverlayNonZeroCount()`)
    need(afterText2 > afterText, "Tapping elsewhere did not commit text")

    // Undo via Ctrl+Z removes second text
    await page.press("z", { ctrl: true })
    await Bun.sleep(40)
    const afterCtrlZ = await page.eval<number>(`window.__api.getOverlayNonZeroCount()`)
    need(afterCtrlZ === afterText, `Ctrl+Z did not undo last mark: got ${afterCtrlZ}, expected ${afterText}`)

    // Clear removes everything, AND Undo restores everything!
    await clickBtn('button[aria-label="Clear"]')
    await Bun.sleep(40)
    need((await page.eval<number>(`window.__api.getOverlayNonZeroCount()`)) === 0, "Clear did not empty canvas")
    await clickBtn('button[aria-label="Undo"]')
    await Bun.sleep(40)
    const afterUndoClear = await page.eval<number>(`window.__api.getOverlayNonZeroCount()`)
    need(afterUndoClear === afterText, `Undo after Clear did not restore marks: got ${afterUndoClear}, expected ${afterText}`)

    // Refused onAttach keeps the drawing open and shows the plain sentence
    await page.eval(`window.__api.setAttachReply("A message takes 10 files at most.")`)
    await clickBtn('button[aria-label="Attach marked copy"]')
    await page.waitFor(`document.querySelector(".mark-banner")?.textContent?.includes("10 files at most")`, { label: "refused onAttach banner" })
    need(await page.eval<boolean>(`window.__api.isMarkOpen()`), "Mark closed when onAttach returned an error string")
    const afterRefused = await page.eval<number>(`window.__api.getOverlayNonZeroCount()`)
    need(afterRefused > afterArrow, `Drawing was lost after refused onAttach: got ${afterRefused}, expected > ${afterArrow}`)

    // Now allow attach and verify arrow + text pixels actually appear in the exported PNG!
    await page.eval(`window.__api.setAttachReply(true)`)
    await clickBtn('button[aria-label="Attach marked copy"]')
    await page.waitFor(`window.__api.getAttached() !== null`, { label: "arrow+text PNG attached" })
    const arrowStats = await page.eval<{ changed: number }>(`window.__api.sampleAttachedBox(80, 70, 470, 130, 2)`)
    const textStats = await page.eval<{ changed: number }>(`window.__api.sampleAttachedBox(90, 230, 420, 290, 2)`)
    need(arrowStats.changed > 80, `Arrow missing in exported PNG: ${JSON.stringify(arrowStats)}`)
    need(textStats.changed > 80, `Text missing in exported PNG: ${JSON.stringify(textStats)}`)

    // Closing with something drawn asks ONCE ("Throw the drawing away?", "Keep drawing", "Throw away"),
    // Escape never leaks to page behind, and back gesture asks too.
    await page.eval(`window.__api.resetEscapes(); window.__api.openMark({ src: "/media/white.png", name: "white.png", type: "image/png" })`)
    await waitMarkReady()
    await page.drag([[bw.left + 80, bw.top + 80], [bw.left + 180, bw.top + 120]], { steps: 4, delayMs: 6 })
    await Bun.sleep(40)

    // Escape opens confirm and does NOT reach background page
    await page.press("Escape")
    await page.waitFor(`document.body.innerText.includes("Throw the drawing away?")`, { label: "confirm prompt on Escape" })
    need((await page.eval<number>(`window.__api.getEscapes()`)) === 0, "Escape leaked to page behind Mark!")
    const confirmBtns = await page.eval<string[]>(`[...document.querySelectorAll(".mark-confirm button")].map(b => b.textContent?.trim() || "")`)
    need(confirmBtns.includes("Keep drawing") && confirmBtns.includes("Throw away"), `Unexpected confirm buttons: ${confirmBtns}`)

    // Keep drawing dismisses confirm and keeps drawing intact
    await clickBtn('.mark-confirm button:first-of-type')
    await Bun.sleep(40)
    need(await page.eval<boolean>(`window.__api.isMarkOpen()`), "Keep drawing closed Mark")
    need((await page.eval<number>(`window.__api.getOverlayNonZeroCount()`)) > 0, "Keep drawing lost strokes")

    // Browser back gesture (popstate) with marks drawn asks once instead of losing work
    await page.eval(`history.back()`)
    await page.waitFor(`document.body.innerText.includes("Throw the drawing away?")`, { label: "confirm prompt on back gesture" })
    await clickBtn('.mark-confirm button:last-of-type')
    await Bun.sleep(50)
    need(!(await page.eval<boolean>(`window.__api.isMarkOpen()`)), "Throw away did not close Mark")

    // =========================================================================
    // 4. Safety: SVG (honest & disguised as PNG), HTML disguised as JPEG,
    //    broken.jpg, blob SVG, and cross-origin URL are all refused; valid blob PNG works.
    // =========================================================================
    const refusedCases: Array<{ label: string; expr: string }> = [
      { label: "SVG honest /media", expr: `window.__api.openMark({ src: "/media/svg-honest.svg", name: "svg-honest.svg", type: "image/svg+xml" })` },
      { label: "SVG disguised as PNG /media", expr: `window.__api.openMark({ src: "/media/svg-disguised.png", name: "fake.png", type: "image/png" })` },
      { label: "HTML disguised as JPEG /media", expr: `window.__api.openMark({ src: "/media/html-disguised.jpg", name: "fake.jpg", type: "image/jpeg" })` },
      { label: "broken.jpg", expr: `window.__api.openMark({ src: "/media/broken.jpg", name: "broken.jpg", type: "image/jpeg" })` },
      { label: "blob SVG honest", expr: `(() => { const b = window.__api.makeBlobUrl("svg-as-svg"); window.__api.openMark({ src: b.url, name: "x.svg", type: "image/svg+xml" }); })()` },
      { label: "blob SVG disguised as PNG", expr: `(() => { const b = window.__api.makeBlobUrl("svg-as-png"); window.__api.openMark({ src: b.url, name: "x.png", type: "image/png" }); })()` },
      { label: "cross-origin URL", expr: `window.__api.openMark({ src: "https://example.com/media/a.png", name: "a.png", type: "image/png" })` },
      { label: "non-/media/ path", expr: `window.__api.openMark({ src: "/index.html", name: "a.png", type: "image/png" })` },
    ]
    for (const c of refusedCases) {
      await page.eval(c.expr)
      await page.waitFor(`Boolean(document.querySelector(".mark-empty[role=alert]"))`, { label: `refused: ${c.label}` })
      const hasPhoto = await page.eval<boolean>(`Boolean(document.querySelector(".mark-photo"))`)
      need(!hasPhoto, `${c.label} must NOT render <img>`)
      await clickBtn('.mark-empty button')
      await Bun.sleep(30)
    }
    need(!(await page.eval<number>(`window.__xss || 0`)), "XSS executed from SVG/HTML!")

    // Valid blob: PNG opens and draws cleanly with zero CSP violations
    await page.eval(`(() => { const b = window.__api.makeBlobUrl("png"); window.__api.openMark({ src: b.url, name: "clip.png", type: "image/png", blob: b.blob }); })()`)
    await waitMarkReady()
    await clickBtn('button[aria-label="Close"]')
    await Bun.sleep(30)

    // =========================================================================
    // 5. Picture viewer (<Pictures /> + openPicture): whole picture, pinch zoom,
    //    double-tap zoom, no external links, Mark over Picture, SVG refused too.
    // =========================================================================
    await page.eval(`window.__api.openPic({ src: "/media/svg-disguised.png", name: "bad.png", type: "image/png", withMark: true })`)
    await page.waitFor(`Boolean(document.querySelector(".pic-empty[role=alert]"))`, { label: "Picture refuses disguised SVG" })
    await clickBtn('.pic-empty button')
    await Bun.sleep(30)

    await page.eval(`window.__api.clearAttached(); window.__api.openPic({ src: "/media/small-gps.jpg", name: "small-gps.jpg", type: "image/jpeg", caption: "Judge check of the new home screen", withMark: true })`)
    await page.waitFor(`Boolean(document.querySelector(".pic-photo") && window.__api.getPicPhotoBox()?.width > 20)`, { label: "Picture opened" })
    const linkCount = await page.eval<number>(`document.querySelectorAll(".pic-dialog a[href]").length`)
    need(linkCount === 0, `Picture viewer must have no links leaving Ichor, found ${linkCount}`)

    const pBox0 = await page.eval<any>(`window.__api.getPicPhotoBox()`)
    // Double-tap zooms in
    const tapPt: [number, number] = [pBox0.left + pBox0.width * 0.5, pBox0.top + pBox0.height * 0.5]
    await page.tap(tapPt)
    await Bun.sleep(60)
    await page.tap(tapPt)
    await Bun.sleep(60)
    const pBoxDbl = await page.eval<any>(`window.__api.getPicPhotoBox()`)
    need(pBoxDbl.width > pBox0.width * 1.8, `Double-tap did not zoom Picture: ${pBoxDbl.width} vs ${pBox0.width}`)

    // Double-tap again resets to whole picture
    await page.tap(tapPt)
    await Bun.sleep(60)
    await page.tap(tapPt)
    await Bun.sleep(60)
    const pBoxBack = await page.eval<any>(`window.__api.getPicPhotoBox()`)
    need(Math.abs(pBoxBack.width - pBox0.width) < 3, `Second double-tap did not reset Picture: ${pBoxBack.width} vs ${pBox0.width}`)

    // Two-finger pinch zooms Picture
    await page.pinch(
      [[pBox0.left + pBox0.width * 0.35, pBox0.top + pBox0.height * 0.5], [pBox0.left + pBox0.width * 0.65, pBox0.top + pBox0.height * 0.5]],
      [[pBox0.left + pBox0.width * 0.15, pBox0.top + pBox0.height * 0.5], [pBox0.left + pBox0.width * 0.85, pBox0.top + pBox0.height * 0.5]],
      { steps: 6, delayMs: 8 },
    )
    await Bun.sleep(50)
    const pBoxPinch = await page.eval<any>(`window.__api.getPicPhotoBox()`)
    need(pBoxPinch.width > pBox0.width * 1.4, `Pinch did not zoom Picture: ${pBoxPinch.width} vs ${pBox0.width}`)

    // Open Mark over Picture, verify Escape closes Mark (not Picture!) when empty, then reopen Mark, draw and attach (closes both!)
    await clickBtn('button[aria-label="Mark picture"]')
    await waitMarkReady()
    await page.press("Escape")
    await Bun.sleep(40)
    need(!(await page.eval<boolean>(`window.__api.isMarkOpen()`)), "Escape did not close empty Mark over Picture")
    need(await page.eval<boolean>(`window.__api.isPicOpen()`), "Escape closed Picture underneath Mark!")

    await clickBtn('button[aria-label="Mark picture"]')
    await waitMarkReady()
    const mb = await page.eval<any>(`window.__api.getPhotoBox()`)
    await page.drag([[mb.left + 40, mb.top + 60], [mb.left + 160, mb.top + 120]], { steps: 4, delayMs: 6 })
    await Bun.sleep(40)
    await clickBtn('button[aria-label="Attach marked copy"]')
    await page.waitFor(`window.__api.getAttached() !== null`, { label: "Mark over Picture attached" })
    await Bun.sleep(50)
    need(!(await page.eval<boolean>(`window.__api.isMarkOpen()`)) && !(await page.eval<boolean>(`window.__api.isPicOpen()`)), "Attaching from Mark over Picture should close both")

    // =========================================================================
    // 6. Phone screenshots (dark & light) with realistic marks on screen.png
    // =========================================================================
    await page.setViewport("phone")
    await page.setTheme("dark")
    await page.eval(`window.__api.openMark({ src: "/media/screen.png", name: "screen.png", type: "image/png" })`)
    await waitMarkReady()
    const sb = await page.eval<any>(`window.__api.getPhotoBox()`)
    await clickBtn('button[aria-label="Red"]')
    await clickBtn('button[aria-label="Pen"]')
    await page.drag([
      [sb.left + sb.width * 0.18, sb.top + sb.height * 0.28],
      [sb.left + sb.width * 0.82, sb.top + sb.height * 0.28],
      [sb.left + sb.width * 0.82, sb.top + sb.height * 0.36],
      [sb.left + sb.width * 0.18, sb.top + sb.height * 0.36],
      [sb.left + sb.width * 0.18, sb.top + sb.height * 0.28],
    ], { steps: 4, delayMs: 6 })
    await clickBtn('button[aria-label="Arrow"]')
    await clickBtn('button[aria-label="Yellow"]')
    await page.drag([[sb.left + sb.width * 0.65, sb.top + sb.height * 0.56], [sb.left + sb.width * 0.35, sb.top + sb.height * 0.40]], { steps: 5, delayMs: 6 })
    await clickBtn('button[aria-label="Text"]')
    await clickBtn('button[aria-label="White"]')
    await page.tap([sb.left + sb.width * 0.20, sb.top + sb.height * 0.62])
    await page.waitFor(`Boolean(document.querySelector(".mark-text-input"))`, { label: "text input for phone shot" })
    await page.keys("Check this row")
    await page.press("Enter")
    await Bun.sleep(60)
    await page.shot(join(shotsDir, "mark-phone-dark.png"))

    await page.setTheme("light")
    await Bun.sleep(60)
    await page.shot(join(shotsDir, "mark-phone-light.png"))

    // Discard and switch to Desktop (1440x900) for mouse, pen + palm rejection, wheel zoom, and desktop shots
    await clickBtn('button[aria-label="Close"]')
    await page.waitFor(`document.body.innerText.includes("Throw the drawing away?")`, { label: "confirm close phone" })
    await clickBtn('.mark-confirm button:last-of-type')
    await Bun.sleep(40)

    // =========================================================================
    // 7. Desktop: mouse drawing, wheel zoom, pen drawing + palm rejection,
    //    and desktop dark & light screenshots.
    // =========================================================================
    await page.setViewport({ width: 1440, height: 900, scale: 2, mobile: false, touch: true })
    await page.setTheme("dark")
    await page.eval(`window.__api.clearAttached(); window.__api.openMark({ src: "/media/small-gps.jpg", name: "small-gps.jpg", type: "image/jpeg" })`)
    await waitMarkReady()
    const db = await page.eval<any>(`window.__api.getPhotoBox()`)

    // Mouse drag draws cleanly
    await clickBtn('button[aria-label="Red"]')
    await clickBtn('button[aria-label="Pen"]')
    await page.mouseDrag([[db.left + 80, db.top + 80], [db.left + 260, db.top + 140]], { steps: 5, delayMs: 6 })
    await Bun.sleep(40)
    const afterMouse = await page.eval<number>(`window.__api.getOverlayNonZeroCount()`)
    need(afterMouse > 10, `Mouse drag drew nothing: ${afterMouse}`)

    // Pen drag draws, and a resting palm touch right during/after pen draws NOTHING
    await clickBtn('button[aria-label="Blue"]')
    await page.penDrag([[db.left + 120, db.top + 220], [db.left + 320, db.top + 260]], { steps: 5, delayMs: 6 })
    await Bun.sleep(30)
    const afterPen = await page.eval<number>(`window.__api.getOverlayNonZeroCount()`)
    need(afterPen > afterMouse, `Pen drag drew nothing: before=${afterMouse}, after=${afterPen}`)

    // Immediate resting palm touch within palm-rejection window right after pen activity must draw nothing
    await page.drag([[db.left + 360, db.top + 320], [db.left + 440, db.top + 380]], { steps: 3, delayMs: 5 })
    await Bun.sleep(30)
    const afterPalm = await page.eval<number>(`window.__api.getOverlayNonZeroCount()`)
    need(afterPalm === afterPen, `Palm touch immediately after pen should draw nothing: before=${afterPen}, after=${afterPalm}`)

    // Wheel zoom on desktop
    await page.cdp("Input.dispatchMouseEvent", {
      type: "mouseWheel",
      x: db.left + db.width / 2,
      y: db.top + db.height / 2,
      deltaX: 0,
      deltaY: -240,
    })
    await Bun.sleep(60)
    const dbZoom = await page.eval<any>(`window.__api.getPhotoBox()`)
    need(dbZoom.width > db.width * 1.15, `Wheel did not zoom Mark on desktop: ${dbZoom.width} vs ${db.width}`)

    // Reset zoom, add arrow + text for clean desktop screenshots (dark & light)
    await clickBtn('button[aria-label="Show whole picture"]')
    await Bun.sleep(50)
    await clickBtn('button[aria-label="Arrow"]')
    await clickBtn('button[aria-label="Yellow"]')
    await page.mouseDrag([[db.left + db.width * 0.72, db.top + db.height * 0.72], [db.left + db.width * 0.45, db.top + db.height * 0.42]], { steps: 5, delayMs: 6 })
    await Bun.sleep(50)
    await page.shot(join(shotsDir, "mark-desktop-dark.png"))

    await page.setTheme("light")
    await Bun.sleep(60)
    await page.shot(join(shotsDir, "mark-desktop-light.png"))

    // Verify zero CSP violations across the entire test suite!
    const cspErrs = await page.eval<string[]>(`window.__api.getCspViolations()`)
    need(cspErrs.length === 0, `CSP violations occurred: ${cspErrs.join("; ")}`)
  })

  // Verify original fixture files on disk were never modified
  need(sha256(readFileSync(turnedPath)) === turnedHashBefore, "turned.jpg original bytes changed!")
  need(sha256(readFileSync(screenPath)) === screenHashBefore, "screen.png original bytes changed!")

  // Verify all 4 screenshots exist and are valid PNGs
  for (const s of ["mark-phone-dark.png", "mark-phone-light.png", "mark-desktop-dark.png", "mark-desktop-light.png"]) {
    const p = join(shotsDir, s)
    need(existsSync(p), `Missing screenshot ${p}`)
    const head = readFileSync(p).subarray(0, 16)
    need(sniff(head) === "image/png", `Screenshot ${p} is not a valid PNG`)
  }
} finally {
  modServer.close()
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`All mark & picture browser tests passed (12MP turned.jpg attach: ${turnedAttachMs}ms; screenshots in ${shotsDir}).`)
