/**
 * Verifies `deploy/page-kit.ts` helpers (touch with two pointers, second finger landing mid-drag,
 * mouse drag, pen pointer, keys, file input, offline/slow network, CSP parity, screenshots, and
 * starting + signing into real Ichor) and checks every sample in `deploy/tests/samples/` against
 * `samples.json` (including Chromium playback of talk.mp4/talk.webm/silent.mp4, upright decoding
 * and corner colours of turned.jpg, PNG dimensions, and broken-file rejection).
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { sniff } from "../../src/media.ts"
import { findChromium, ichorCsp, serveModule, startIchor, withPage } from "../page-kit.ts"

const SAMPLES_DIR = resolve(import.meta.dir, "samples")

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

interface CornerSpec {
  name: string
  rgb: [number, number, number]
}

interface SampleEntry {
  kind: "image" | "video" | "broken"
  mime: string
  bytes: number
  width: number | null
  height: number | null
  rawWidth?: number
  rawHeight?: number
  turn: number | null
  tiled?: boolean
  place: boolean
  corners?: Record<"topLeft" | "topRight" | "bottomLeft" | "bottomRight", CornerSpec>
  length: number | null
  hasAudio?: boolean
  cutTimes: number[] | null
  spokenWords: string | null
  broken?: boolean
  made: string
}

interface SamplesManifest {
  files: Record<string, SampleEntry>
}

// --- 1. Static checks on samples.json, file bytes, content sniffing, and CSP ---

const manifestPath = join(SAMPLES_DIR, "samples.json")
need(existsSync(manifestPath), "deploy/tests/samples/samples.json is missing")
const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as SamplesManifest

const REQUIRED = [
  "photo.heic",
  "boat.heic",
  "turned.jpg",
  "small-gps.jpg",
  "screen.png",
  "photo.png",
  "talk.mp4",
  "talk.webm",
  "silent.mp4",
  "broken.jpg",
  "broken.heic",
  "broken.mp4",
]

let totalBytes = statSync(manifestPath).size
for (const name of REQUIRED) {
  const entry = manifest.files[name]
  need(entry, `samples.json missing entry for ${name}`)
  need(typeof entry.made === "string" && entry.made.length > 10, `${name}: missing 'made' description`)
  const full = join(SAMPLES_DIR, name)
  need(existsSync(full), `Missing sample file: ${name}`)
  const size = statSync(full).size
  need(size === entry.bytes, `${name}: size mismatch (disk=${size}, samples.json=${entry.bytes})`)
  totalBytes += size
  const head = new Uint8Array(readFileSync(full).subarray(0, 4096))
  const sniffed = sniff(head, entry.mime)
  need(sniffed === entry.mime, `${name}: sniff() returned ${sniffed}, expected ${entry.mime}`)
}
need(totalBytes <= 1_572_864, `Samples total size too large: ${totalBytes} bytes (> 1.5 MiB)`)

// Check HEIC tiling/rotation/EXIF boxes and JPEG EXIF/GPS markers in raw bytes
const photoHeicBuf = readFileSync(join(SAMPLES_DIR, "photo.heic"))
need(photoHeicBuf.includes(Buffer.from("grid")), "photo.heic must be stored as a tiled grid")
need(photoHeicBuf.includes(Buffer.from("irot")), "photo.heic must contain an irot rotation box")
need(photoHeicBuf.includes(Buffer.from("Exif")), "photo.heic must contain EXIF metadata")
const turnedJpgBuf = readFileSync(join(SAMPLES_DIR, "turned.jpg"))
need(turnedJpgBuf.includes(Buffer.from("Exif")), "turned.jpg must contain EXIF metadata")
const smallGpsBuf = readFileSync(join(SAMPLES_DIR, "small-gps.jpg"))
need(smallGpsBuf.includes(Buffer.from("Exif")), "small-gps.jpg must contain EXIF metadata")

// Check ichorCsp() reads the exact string from src/main.ts
const csp = ichorCsp()
need(csp.includes("script-src 'self'") && csp.includes("object-src 'none'"), `Unexpected CSP: ${csp}`)

// --- 2. Browser checks via deploy/page-kit.ts ---

if (!findChromium()) {
  console.log("Static sample & manifest checks passed (Chromium not found, skipping browser checks).")
  process.exit(0)
}

const tmp = mkdtempSync(join(tmpdir(), "ichor-page-kit-test-"))
const harnessTsx = join(tmp, "harness.tsx")
writeFileSync(
  harnessTsx,
  `
import React from "react"
import { createRoot } from "react-dom/client"

declare global {
  interface Window {
    __events: Array<{ kind: string; pointerType?: string; pointerId?: number; x?: number; y?: number; touches?: number; key?: string; ctrl?: boolean }>
    __fileInfo: { name: string; size: number } | null
  }
}

window.__events = []
window.__fileInfo = null

function App() {
  const [typed, setTyped] = React.useState("")
  return (
    <div style={{ margin: 0, padding: 8, fontFamily: "system-ui" }}>
      <div
        id="pad"
        style={{ width: 320, height: 320, background: "#222", touchAction: "none" }}
        onPointerDown={e => window.__events.push({ kind: "pointerdown", pointerType: e.pointerType, pointerId: e.pointerId, x: Math.round(e.clientX), y: Math.round(e.clientY) })}
        onPointerMove={e => window.__events.push({ kind: "pointermove", pointerType: e.pointerType, pointerId: e.pointerId, x: Math.round(e.clientX), y: Math.round(e.clientY) })}
        onPointerUp={e => window.__events.push({ kind: "pointerup", pointerType: e.pointerType, pointerId: e.pointerId, x: Math.round(e.clientX), y: Math.round(e.clientY) })}
        onTouchStart={e => window.__events.push({ kind: "touchstart", touches: e.touches.length })}
        onTouchMove={e => window.__events.push({ kind: "touchmove", touches: e.touches.length })}
        onTouchEnd={e => window.__events.push({ kind: "touchend", touches: e.touches.length })}
      />
      <input
        id="txt"
        value={typed}
        onChange={e => setTyped(e.target.value)}
        onKeyDown={e => window.__events.push({ kind: "keydown", key: e.key, ctrl: e.ctrlKey })}
      />
      <input
        id="file"
        type="file"
        onChange={e => {
          const f = e.target.files?.[0]
          window.__fileInfo = f ? { name: f.name, size: f.size } : null
        }}
      />
    </div>
  )
}

createRoot(document.getElementById("app")!).render(<App />)
`,
)

const modServer = await serveModule({
  entry: harnessTsx,
  title: "PageKit Harness",
  extraFiles: { "/samples/": SAMPLES_DIR },
  fetch(_req, url) {
    if (url.pathname === "/custom-ping") return Response.json({ pong: true })
  },
})

let ichor: Awaited<ReturnType<typeof startIchor>> | undefined
try {
  // Verify CSP header parity on served module page
  const rootRes = await fetch(modServer.url)
  need(rootRes.headers.get("content-security-policy") === csp, "serveModule CSP drifted from src/main.ts")
  const pingRes = await fetch(`${modServer.url}/custom-ping`).then(r => r.json()) as { pong?: boolean }
  need(pingRes.pong === true, "serveModule custom fetch handler failed")

  await withPage({ viewport: "phone", theme: "dark" }, async page => {
    await page.goto(modServer.url)
    await page.waitFor(`Boolean(document.getElementById("pad"))`, { label: "harness mounted" })

    // Viewport & theme checks
    const phoneState = await page.eval<{ w: number; h: number; dpr: number; touch: number; dark: boolean }>(`({
      w: innerWidth, h: innerHeight, dpr: devicePixelRatio, touch: navigator.maxTouchPoints,
      dark: matchMedia("(prefers-color-scheme: dark)").matches,
    })`)
    need(phoneState.w === 390 && phoneState.h === 844 && phoneState.dpr === 3, `Phone viewport mismatch: ${JSON.stringify(phoneState)}`)
    need(phoneState.touch >= 2 && phoneState.dark, `Phone touch/theme mismatch: ${JSON.stringify(phoneState)}`)

    await page.setTheme("light")
    const isLight = await page.eval<boolean>(`matchMedia("(prefers-color-scheme: light)").matches`)
    need(isLight, "setTheme('light') did not switch prefers-color-scheme")

    // Tap & one-finger touch drag
    await page.eval(`window.__events = []`)
    await page.tap([60, 60])
    const tapEv = await page.eval<Array<{ kind: string; pointerType?: string }>>(`window.__events`)
    need(tapEv.some(e => e.kind === "pointerdown" && e.pointerType === "touch") && tapEv.some(e => e.kind === "pointerup"), `tap failed: ${JSON.stringify(tapEv)}`)

    await page.eval(`window.__events = []`)
    await page.drag([[40, 80], [160, 80], [160, 180]], { steps: 3, delayMs: 5 })
    const dragMoves = await page.eval<number>(`window.__events.filter(e => e.kind === "pointermove" && e.pointerType === "touch").length`)
    need(dragMoves >= 4, `one-finger drag had too few moves: ${dragMoves}`)

    // Two-finger pinch & move
    await page.eval(`window.__events = []`)
    await page.pinch([[100, 140], [220, 140]], [[60, 160], [260, 160]], { steps: 4, delayMs: 5 })
    const pinchRes = await page.eval<{ maxTouches: number; pointerIds: number }>(`({
      maxTouches: Math.max(0, ...window.__events.filter(e => e.touches != null).map(e => e.touches)),
      pointerIds: new Set(window.__events.filter(e => e.kind === "pointerdown" && e.pointerType === "touch").map(e => e.pointerId)).size,
    })`)
    need(pinchRes.maxTouches === 2 && pinchRes.pointerIds === 2, `pinch must send 2 pointers: ${JSON.stringify(pinchRes)}`)

    // Second finger landing mid-drag
    await page.eval(`window.__events = []`)
    await page.dragWithSecondFinger({
      firstBefore: [[50, 90], [100, 90]],
      firstEnd: [120, 110],
      second: [[200, 180], [240, 220]],
      steps: 3,
      delayMs: 5,
    })
    const midRes = await page.eval<{ hadOneMoveBeforeTwo: boolean; endedZero: boolean }>(`(() => {
      const ev = window.__events;
      const firstOneMove = ev.findIndex(e => e.kind === "touchmove" && e.touches === 1);
      const secondStart = ev.findIndex(e => e.kind === "touchstart" && e.touches === 2);
      const twoMove = ev.findIndex(e => e.kind === "touchmove" && e.touches === 2);
      const lastEnd = ev.filter(e => e.kind === "touchend").at(-1);
      return {
        hadOneMoveBeforeTwo: firstOneMove >= 0 && secondStart > firstOneMove && twoMove > secondStart,
        endedZero: lastEnd?.touches === 0,
      };
    })()`)
    need(midRes.hadOneMoveBeforeTwo && midRes.endedZero, `dragWithSecondFinger sequence wrong: ${JSON.stringify(midRes)}`)

    // Mouse drag & pen pointer drag
    await page.eval(`window.__events = []`)
    await page.mouseDrag([[60, 60], [160, 110]], { steps: 3, delayMs: 5 })
    const mouseOk = await page.eval<boolean>(`window.__events.some(e => e.kind === "pointerdown" && e.pointerType === "mouse") && window.__events.some(e => e.kind === "pointermove" && e.pointerType === "mouse")`)
    need(mouseOk, "mouseDrag did not emit mouse pointer events")

    await page.eval(`window.__events = []`)
    await page.penDrag([[70, 70], [180, 130]], { steps: 3, delayMs: 5 })
    const penOk = await page.eval<boolean>(`window.__events.some(e => e.kind === "pointerdown" && e.pointerType === "pen") && window.__events.some(e => e.kind === "pointermove" && e.pointerType === "pen") && window.__events.some(e => e.kind === "pointerup" && e.pointerType === "pen")`)
    need(penOk, "penDrag did not emit pointerType='pen' events")

    // Keys & shortcuts
    await page.eval(`window.__events = []; document.getElementById("txt").focus()`)
    await page.keys("hi!")
    const typedVal = await page.eval<string>(`document.getElementById("txt").value`)
    need(typedVal === "hi!", `keys("hi!") failed: got ${JSON.stringify(typedVal)}`)
    await page.press("z", { ctrl: true })
    const ctrlZ = await page.eval<boolean>(`window.__events.some(e => e.kind === "keydown" && e.key.toLowerCase() === "z" && e.ctrl)`)
    need(ctrlZ, `press("z", { ctrl: true }) did not emit Ctrl+Z keydown`)

    // File chooser (DOM.setFileInputFiles)
    await page.chooseFiles("#file", [join(SAMPLES_DIR, "small-gps.jpg")])
    const chosen = await page.waitFor<{ name: string; size: number }>(`window.__fileInfo`, { label: "file input change" })
    need(chosen.name === "small-gps.jpg" && chosen.size === manifest.files["small-gps.jpg"]!.bytes, `chooseFiles mismatch: ${JSON.stringify(chosen)}`)

    // Offline & slow network emulation
    await page.setNetwork("offline")
    const offlineFailed = await page.eval<boolean>(`fetch("/custom-ping").then(() => false, () => true)`)
    need(offlineFailed, "setNetwork('offline') did not block fetch")
    await page.setNetwork("slow")
    const slowOk = await page.eval<boolean>(`fetch("/custom-ping").then(r => r.ok, () => false)`)
    need(slowOk, "setNetwork('slow') broke fetch")
    await page.setNetwork("online")

    // Screenshot to file
    const shotFile = join(tmp, "check.png")
    await page.shot(shotFile)
    const shotBytes = readFileSync(shotFile)
    need(shotBytes.length > 500 && sniff(shotBytes.subarray(0, 16)) === "image/png", "shot() did not write a valid PNG")

    // --- 3. Verify sample media facts in Chromium ---

    // Turned JPEG shows upright (3024x4032) with exact corner colours (Red TL, Green TR, Blue BL, Yellow BR)
    const turnedCheck = await page.eval<{ w: number; h: number; tl: number[]; tr: number[]; bl: number[]; br: number[] }>(`(async () => {
      const img = new Image();
      img.src = "/samples/turned.jpg";
      await img.decode();
      const c = document.createElement("canvas");
      c.width = 302; c.height = 403;
      const ctx = c.getContext("2d");
      ctx.drawImage(img, 0, 0, c.width, c.height);
      const px = (x, y) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
      return { w: img.naturalWidth, h: img.naturalHeight, tl: px(15, 15), tr: px(287, 15), bl: px(15, 388), br: px(287, 388) };
    })()`)
    const tj = manifest.files["turned.jpg"]!
    need(turnedCheck.w === tj.width && turnedCheck.h === tj.height, `turned.jpg not upright: got ${turnedCheck.w}x${turnedCheck.h}, expected ${tj.width}x${tj.height}`)
    const closeRgb = (a: number[], b: [number, number, number]) => Math.abs(a[0]! - b[0]) < 25 && Math.abs(a[1]! - b[1]) < 25 && Math.abs(a[2]! - b[2]) < 25
    need(closeRgb(turnedCheck.tl, tj.corners!.topLeft.rgb), `turned.jpg TL not red: ${turnedCheck.tl}`)
    need(closeRgb(turnedCheck.tr, tj.corners!.topRight.rgb), `turned.jpg TR not green: ${turnedCheck.tr}`)
    need(closeRgb(turnedCheck.bl, tj.corners!.bottomLeft.rgb), `turned.jpg BL not blue: ${turnedCheck.bl}`)
    need(closeRgb(turnedCheck.br, tj.corners!.bottomRight.rgb), `turned.jpg BR not yellow: ${turnedCheck.br}`)

    // small-gps.jpg, screen.png, photo.png dimensions
    for (const imgName of ["small-gps.jpg", "screen.png", "photo.png"] as const) {
      const spec = manifest.files[imgName]!
      const dim = await page.eval<{ w: number; h: number }>(`(async () => {
        const img = new Image();
        img.src = "/samples/${imgName}";
        await img.decode();
        return { w: img.naturalWidth, h: img.naturalHeight };
      })()`)
      need(dim.w === spec.width && dim.h === spec.height, `${imgName} size mismatch: got ${dim.w}x${dim.h}, expected ${spec.width}x${spec.height}`)
    }
    need(Math.max(manifest.files["photo.png"]!.width!, manifest.files["photo.png"]!.height!) > 2048, "photo.png long side must exceed 2048")

    // talk.mp4 plays with expected duration, dimensions, and uneven visual cuts (including small dialog at 2.6s)
    const mp4 = await page.eval<{
      w: number; h: number; duration: number; played: boolean
      s1Bg: number[]; s2Bg: number[]; s3Bg: number[]; s2Dialog: number[]; s3Dialog: number[]; s4Bg: number[]
    }>(`(async () => {
      const v = document.createElement("video");
      v.muted = true; v.playsInline = true; v.preload = "auto";
      v.src = "/samples/talk.mp4";
      document.body.appendChild(v);
      await new Promise((ok, fail) => { v.onloadeddata = ok; v.onerror = () => fail(new Error("talk.mp4 failed to load")); });
      await v.play();
      await new Promise(r => setTimeout(r, 250));
      const played = v.currentTime > 0.05;
      v.pause();
      await new Promise(r => requestAnimationFrame(() => r(undefined)));
      const c = document.createElement("canvas");
      c.width = v.videoWidth; c.height = v.videoHeight;
      const ctx = c.getContext("2d", { willReadFrequently: true });
      const sampleAt = async (t) => {
        if (Math.abs(v.currentTime - t) < 0.02) {
          await new Promise((ok, fail) => {
            v.onseeked = ok; v.onerror = () => fail(new Error("seek failed"));
            v.currentTime = t === 0 ? 0.5 : 0;
          });
        }
        const frameReady = typeof v.requestVideoFrameCallback === "function"
          ? new Promise((ok) => {
              let done = false;
              let handle = 0;
              const timer = setTimeout(() => {
                if (done) return;
                done = true;
                v.cancelVideoFrameCallback?.(handle);
                ok(undefined);
              }, 1500);
              const onFrame = (_now, meta) => {
                if (done) return;
                if (Math.abs(meta.mediaTime - t) <= 0.15) {
                  done = true;
                  clearTimeout(timer);
                  ok(undefined);
                } else {
                  handle = v.requestVideoFrameCallback(onFrame);
                }
              };
              handle = v.requestVideoFrameCallback(onFrame);
            })
          : Promise.resolve();
        await new Promise((ok, fail) => {
          v.onseeked = ok; v.onerror = () => fail(new Error("seek failed"));
          v.currentTime = t;
        });
        await frameReady;
        ctx.drawImage(v, 0, 0);
        const px = (x, y) => [...ctx.getImageData(x, y, 1, 1).data.slice(0, 3)];
        return { bg: px(10, 10), dialog: px(560, 210) };
      };
      const f1 = await sampleAt(1.0);
      const f2 = await sampleAt(2.3);
      const f3 = await sampleAt(5.0);
      const f4 = await sampleAt(9.5);
      v.remove();
      return {
        w: v.videoWidth, h: v.videoHeight, duration: v.duration, played,
        s1Bg: f1.bg, s2Bg: f2.bg, s3Bg: f3.bg, s2Dialog: f2.dialog, s3Dialog: f3.dialog, s4Bg: f4.bg,
      };
    })()`)
    const talkSpec = manifest.files["talk.mp4"]!
    need(mp4.w === talkSpec.width && mp4.h === talkSpec.height, `talk.mp4 dimensions mismatch: ${mp4.w}x${mp4.h}`)
    need(Math.abs(mp4.duration - talkSpec.length!) < 0.2, `talk.mp4 duration mismatch: ${mp4.duration}`)
    need(mp4.played, "talk.mp4 did not advance while playing in Chromium")
    const diff = (a: number[], b: number[]) => Math.abs(a[0]! - b[0]!) + Math.abs(a[1]! - b[1]!) + Math.abs(a[2]! - b[2]!)
    need(diff(mp4.s1Bg, mp4.s2Bg) > 200, `talk.mp4 cut at 2.0s not visible: ${JSON.stringify(mp4)}`)
    need(diff(mp4.s2Bg, mp4.s3Bg) < 30 && diff(mp4.s2Dialog, mp4.s3Dialog) > 120, `talk.mp4 localized dialog change at 2.6s not visible: ${JSON.stringify(mp4)}`)
    need(diff(mp4.s3Bg, mp4.s4Bg) > 200, `talk.mp4 cut at 9.0s not visible: ${JSON.stringify(mp4)}`)

    // talk.webm & silent.mp4 metadata + silent has no decoded audio
    const webm = await page.eval<{ w: number; h: number; duration: number }>(`(async () => {
      const v = document.createElement("video");
      v.muted = true; v.src = "/samples/talk.webm";
      await new Promise((ok, fail) => { v.onloadedmetadata = ok; v.onerror = () => fail(new Error("talk.webm failed")); });
      return { w: v.videoWidth, h: v.videoHeight, duration: v.duration };
    })()`)
    need(webm.w === 640 && webm.h === 360 && Math.abs(webm.duration - 10.0) < 0.25, `talk.webm mismatch: ${JSON.stringify(webm)}`)

    const silent = await page.eval<{ w: number; h: number; duration: number; audioBytes: number }>(`(async () => {
      const v = document.createElement("video");
      v.muted = true; v.playsInline = true; v.src = "/samples/silent.mp4";
      document.body.appendChild(v);
      await new Promise((ok, fail) => { v.onloadeddata = ok; v.onerror = () => fail(new Error("silent.mp4 failed")); });
      await v.play();
      await new Promise(r => setTimeout(r, 200));
      const audioBytes = v.webkitAudioDecodedByteCount ?? 0;
      v.pause(); v.remove();
      return { w: v.videoWidth, h: v.videoHeight, duration: v.duration, audioBytes };
    })()`)
    need(silent.w === 640 && silent.h === 360 && Math.abs(silent.duration - 5.0) < 0.2 && silent.audioBytes === 0, `silent.mp4 mismatch: ${JSON.stringify(silent)}`)

    // Broken files fail decoding despite valid magic headers
    const brokenRejected = await page.eval<{ jpg: boolean; mp4: boolean }>(`(async () => {
      const jpg = await new Promise(r => { const i = new Image(); i.onload = () => r(false); i.onerror = () => r(true); i.src = "/samples/broken.jpg"; });
      const mp4 = await new Promise(r => { const v = document.createElement("video"); v.onloadeddata = () => r(false); v.onerror = () => r(true); v.src = "/samples/broken.mp4"; });
      return { jpg, mp4 };
    })()`)
    need(brokenRejected.jpg && brokenRejected.mp4, `Broken files should fail decode: ${JSON.stringify(brokenRejected)}`)

    // --- 4. Start real Ichor with seeded doc and sign in via /open/<key> ---
    ichor = await startIchor({
      docs: [
        {
          kind: "project",
          id: "w-kit",
          doc: {
            id: "w-kit",
            name: "KitSpace",
            url: "https://github.com/acme/kitspace",
            branch: "main",
            rule: "any",
            servers: [],
            push: "ask",
            models: {
              god: "claude/opus:medium",
              leader: "claude/opus:high",
              party: "claude/sonnet:medium",
              judge: "claude/opus:high",
              helper: "claude/haiku:low",
            },
          },
        },
      ],
    })
    await page.setViewport("desktop")
    await page.setTheme("dark")
    await ichor.signIn(page, "w/w-kit")
    await page.waitFor(`document.body.innerText.includes("KitSpace")`, { label: "signed-in Ichor shows seeded workspace" })
  })
} finally {
  await ichor?.close()
  modServer.close()
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`All page-kit checks passed (${REQUIRED.length} samples, ${(totalBytes / 1024).toFixed(1)} KB total).`)
