/**
 * Tests for video stills, sound extraction, POST /media/<id>/film, and bring():
 * 1. Browser (Chromium via deploy/page-kit.ts under Ichor's CSP):
 *    - talk.mp4: stills right after each known change (0s, 2.0s, 2.6s small dialog, 9.0s), upright, <=1024px JPEG, in order, right times.
 *    - talk.webm: same change detection and times.
 *    - Infinity-duration WebM (Duration element stripped to EBML Void): resolves length and extracts stills in order.
 *    - silent.mp4: gives stills and is NOT a failure (no missing, silent detected from file container).
 *    - broken.mp4: gives a plain `missing` message and 0 stills without throwing.
 *    - Lowered 25 MB limit -> valid 16 kHz mono 16-bit PCM WAV parts (single-part and multi-part) with real audio signal;
 *      silent.mp4 with lowered limit still produces no WAV parts and no failure.
 * 2. Server (handleFilm + sendFilm + stand-in speech service):
 *    - Direct MP4 transcription: words arrive, secrets hidden via hide(), stills stored via keep() with room/project/`of`.
 *    - WAV sound parts via sendFilm(id, film, signal, onStep): words arrive, progress steps reported, zero sound documents left behind.
 *    - Speech service down (unreachable / HTTP 500), slow (timeout), or not set up: stills still saved and plain reason in `missing`.
 *    - Silent video commit: stills saved, speech service never called, no `missing`.
 *    - Authorization & validation refusals: another person, guest of another room, kicked guest, non-video doc, fake JPEG (SVG & HTML inside),
 *      non-rising / negative / NaN / out-of-range times, >8 stills, >1 MB still, streaming body limit without Content-Length.
 *    - Idempotent retry: re-sending replaces old stills and deletes previous still docs & files (no duplicates).
 *    - Guest isolation: rooms.guest() hides `film` and `of`, stills scoped to video's room.
 * 3. bring() with local server (ssh: null) under throwaway HOME:
 *    - Copies video, ordered stills (`still-N-at-XXmXXs.jpg`), and `words.txt` together in place.
 *    - Prompt lists stills with path and time, shortened words clearly marked as video content (not an order), full words in file, and `missing`.
 *    - Video too large to copy still delivers stills and words.
 *    - Video without `film` says there are no stills and no words.
 *    - Stills and words do not consume the 10-file limit of a message.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { findChromium, serveModule, withPage } from "../page-kit.ts"

function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
}

// When invoked directly outside deploy/tests.ts, re-exec under a throwaway HOME so local `run()` writes nowhere near the real $HOME.
if (!process.env.HOME?.startsWith("/tmp/") && !process.env.ICHOR_FILM_ISOLATED) {
  const iso = mkdtempSync(join(tmpdir(), "ichor-film-iso-"))
  const home = join(iso, "home")
  mkdirSync(home, { recursive: true })
  try {
    const child = Bun.spawn([process.execPath, import.meta.path], {
      cwd: process.cwd(),
      stdout: "inherit",
      stderr: "inherit",
      env: {
        PATH: process.env.PATH!,
        HOME: home,
        ICHOR_HOME: join(iso, "ichor"),
        T3CODE_HOME: join(iso, "t3"),
        ICHOR_FILM_ISOLATED: "1",
        ...(process.env.ICHOR_CHROME && { ICHOR_CHROME: process.env.ICHOR_CHROME }),
      },
    })
    process.exit(await child.exited)
  } finally {
    rmSync(iso, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

const SAMPLES_DIR = resolve(import.meta.dir, "samples")
const tmp = mkdtempSync(join(tmpdir(), "ichor-film-test-"))
const fakeHome = process.env.HOME!
// Keep ICHOR_HOME distinct from $HOME/ichor so local `bring()` ($HOME/ichor/media/<id>/) never collides with media storage ($ICHOR_HOME/media/<id>).
const ichorHome = join(tmp, "ichor")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.SPEECH
delete process.env.SPEECH_FILE
process.env.ICHOR_HOME = ichorHome
process.env.ICHOR_DEV = "1"

let code = 0
let sttServer: ReturnType<typeof Bun.serve> | undefined
let modServer: Awaited<ReturnType<typeof serveModule>> | undefined

try {
  const access = await import("../../src/access.ts")
  const { handleFilm, bringFilm, stillFilename } = await import("../../src/film.ts")
  const { bytesReader, probeVideo } = await import("../../src/film-probe.ts")
  const { keep, read, sniff } = await import("../../src/media.ts")
  const memberMod = await import("../../src/member.ts")
  const { bring } = await import("../../src/quests.ts")
  const shared = await import("../../src/shared.ts")
  const { all, get, save } = await import("../../src/store.ts")
  type Me = import("../../src/auth.ts").Me
  type Media = import("../../src/types.ts").Media
  type Server = import("../../src/types.ts").Server

  const manifest = JSON.parse(readFileSync(join(SAMPLES_DIR, "samples.json"), "utf8")) as {
    files: Record<string, { bytes: number; length: number | null; cutTimes: number[] | null; smallChangeAt?: number; spokenWords: string | null }>
  }

  // --- 0. Verify container probe directly on real sample bytes ---
  const mp4Bytes = new Uint8Array(readFileSync(join(SAMPLES_DIR, "talk.mp4")))
  const webmBytes = new Uint8Array(readFileSync(join(SAMPLES_DIR, "talk.webm")))
  const silentBytes = new Uint8Array(readFileSync(join(SAMPLES_DIR, "silent.mp4")))
  const brokenBytes = new Uint8Array(readFileSync(join(SAMPLES_DIR, "broken.mp4")))

  const pMp4 = await probeVideo(bytesReader(mp4Bytes))
  const pWebm = await probeVideo(bytesReader(webmBytes))
  const pSilent = await probeVideo(bytesReader(silentBytes))
  const pBroken = await probeVideo(bytesReader(brokenBytes))
  need(pMp4.container === "video/mp4" && pMp4.audio === "audio", `Unexpected probe for talk.mp4: ${JSON.stringify(pMp4)}`)
  need(pWebm.container === "video/webm" && pWebm.audio === "audio", `Unexpected probe for talk.webm: ${JSON.stringify(pWebm)}`)
  need(pSilent.container === "video/mp4" && pSilent.audio === "none", `Unexpected probe for silent.mp4: ${JSON.stringify(pSilent)}`)
  need(pBroken.container === "video/mp4" && pBroken.audio === "corrupt", `Unexpected probe for broken.mp4: ${JSON.stringify(pBroken)}`)

  // Create an Infinity-duration WebM copy by replacing EBML Duration (0x44 0x89 0x88 + 8 bytes) with Void (0xEC 0x89 + 9 zeros).
  const infWebmBytes = new Uint8Array(webmBytes)
  const durOff = Buffer.from(infWebmBytes).indexOf(Buffer.from([0x44, 0x89, 0x88]))
  need(durOff > 0, "Could not locate Duration element in talk.webm")
  infWebmBytes[durOff] = 0xec
  infWebmBytes[durOff + 1] = 0x89
  for (let i = 2; i < 11; i++) infWebmBytes[durOff + i] = 0
  const infWebmPath = join(tmp, "talk-inf.webm")
  writeFileSync(infWebmPath, infWebmBytes)

  // Create a QuickTime (.mov) brand copy of talk.mp4 (`ftyp qt  `) to verify non-MP4/WebM always extracts WAV even under 25 MB.
  const movBytes = new Uint8Array(mp4Bytes)
  movBytes[8] = 0x71; movBytes[9] = 0x74; movBytes[10] = 0x20; movBytes[11] = 0x20 // "qt  "
  const pMov = await probeVideo(bytesReader(movBytes))
  need(pMov.container === "video/quicktime" && pMov.audio === "audio", `Unexpected probe for .mov: ${JSON.stringify(pMov)}`)
  const movPath = join(tmp, "talk.mov")
  writeFileSync(movPath, movBytes)

  // --- 1. Browser tests in Chromium via deploy/page-kit.ts ---
  need(findChromium(), "Headless Chromium is required for deploy/tests/film.ts")

  const owner: Me = { id: "owner", owner: true, session: "s-owner" }
  const otherOwner: Me = { id: "u-other", owner: false, session: "s-other" }
  const guest1: Me = { id: "u-g1", owner: false, session: "s-g1" }
  const guest2: Me = { id: "u-g2", owner: false, session: "s-g2" }

  const now = Date.now()
  const models = { god: "a/b", leader: "a/b", party: "a/b", judge: "a/b", helper: "a/b" }
  save("user", { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: now })
  save("user", { id: "u-other", name: "Other", email: "other@example.com", role: "guest", at: now })
  save("user", { id: "u-g1", name: "Guest1", email: "g1@example.com", role: "guest", at: now })
  save("user", { id: "u-g2", name: "Guest2", email: "g2@example.com", role: "guest", at: now })
  save("project", { id: "p1", name: "Project 1", url: "https://example.invalid/p1.git", branch: "main", rule: "any", servers: [], push: "ask", models, members: ["u-g1", "u-other"] })
  save("project", { id: "p2", name: "Project 2", url: "https://example.invalid/p2.git", branch: "main", rule: "any", servers: [], push: "ask", models, members: ["u-g2"] })

  // Stand-in speech service (never touches any real external service or key).
  let sttMode: "ok" | "secret" | "fail500" | "slow" | "hang" = "ok"
  let sttCalls: { name: string; type: string; size: number }[] = []
  sttServer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url)
      if (url.pathname !== "/audio/transcriptions" || req.method !== "POST") return new Response("not found", { status: 404 })
      const form = await req.formData()
      const f = form.get("file") as File | null
      sttCalls.push({ name: f?.name ?? "", type: f?.type ?? "", size: f?.size ?? 0 })
      if (sttMode === "hang") {
        await new Promise<void>(resolve => {
          const t = setTimeout(resolve, 30_000)
          req.signal.addEventListener("abort", () => { clearTimeout(t); resolve() }, { once: true })
        })
        return new Response("never", { status: 504 })
      }
      if (sttMode === "slow") {
        await Bun.sleep(2_000)
        return Response.json({ text: "too late" })
      }
      if (sttMode === "fail500") return new Response("upstream error", { status: 500 })
      if (sttMode === "secret") {
        return Response.json({ text: "The token is sk_live_1234567890abcdef123456 and harbor beacon turns amber." })
      }
      if (f?.name.startsWith("sound-")) {
        const partNo = f.name.match(/sound-(\d+)/)?.[1] ?? "1"
        return Response.json({ text: `part ${partNo} words` })
      }
      return Response.json({ text: manifest.files["talk.mp4"]!.spokenWords })
    },
  })
  const sttUrl = `http://127.0.0.1:${sttServer.port}`
  process.env.SPEECH = JSON.stringify({ url: sttUrl, token: "stand-in-token" })

  // Keep a test video stored on the server so the browser harness can also test sendFilm() end-to-end.
  const browserVideo = await keep(mp4Bytes, { name: "talk.mp4", by: owner.id, project: "p1", type: "video/mp4" })

  const harnessTs = join(tmp, "film-harness.ts")
  writeFileSync(
    harnessTs,
    `
import { prepareFilm, sendFilm, type FilmStep, type PrepareFilmOpts } from "${resolve(import.meta.dir, "../../src/web/film.ts")}"

declare global {
  interface Window {
    __filmApi: {
      runPrepare(url: string, name: string, mime: string, opts?: PrepareFilmOpts): Promise<{
        ms: number
        length?: number
        silent?: boolean
        missing: string[]
        stills: { at: number; size: number; w: number; h: number; bg: number[]; dialog: number[]; b64Head: string }[]
        sound?: { size: number; sampleRate: number; channels: number; bits: number; seconds: number; peak: number }[]
      }>
      checkInfDuration(url: string): Promise<boolean>
      runSendFilm(id: string, url: string, name: string, mime: string, opts?: PrepareFilmOpts): Promise<{
        media: unknown
        steps: FilmStep[]
      }>
    }
  }
}

async function sampleStill(blob: Blob) {
  const img = new Image()
  const u = URL.createObjectURL(blob)
  try {
    img.src = u
    await img.decode()
    const c = document.createElement("canvas")
    c.width = img.naturalWidth
    c.height = img.naturalHeight
    const ctx = c.getContext("2d")!
    ctx.drawImage(img, 0, 0)
    const px = (x: number, y: number) => [...ctx.getImageData(Math.min(c.width - 1, x), Math.min(c.height - 1, y), 1, 1).data.slice(0, 3)]
    const head = new Uint8Array(await blob.slice(0, 8).arrayBuffer())
    return {
      w: img.naturalWidth,
      h: img.naturalHeight,
      bg: px(10, 10),
      dialog: px(Math.round(c.width * 0.875), Math.round(c.height * 0.583)),
      b64Head: Array.from(head, b => b.toString(16).padStart(2, "0")).join(""),
    }
  } finally {
    URL.revokeObjectURL(u)
  }
}

async function inspectWavBlob(blob: Blob) {
  const buf = await blob.arrayBuffer()
  const v = new DataView(buf)
  const riff = String.fromCharCode(v.getUint8(0), v.getUint8(1), v.getUint8(2), v.getUint8(3))
  const wave = String.fromCharCode(v.getUint8(8), v.getUint8(9), v.getUint8(10), v.getUint8(11))
  if (riff !== "RIFF" || wave !== "WAVE") throw new Error("Not RIFF/WAVE")
  const channels = v.getUint16(22, true)
  const sampleRate = v.getUint32(24, true)
  const bits = v.getUint16(34, true)
  const dataBytes = v.getUint32(40, true)
  let peak = 0
  const samples = Math.floor(dataBytes / 2)
  for (let i = 0; i < samples; i++) {
    const val = Math.abs(v.getInt16(44 + i * 2, true)) / 32768
    if (val > peak) peak = val
  }
  return { size: buf.byteLength, sampleRate, channels, bits, seconds: Math.round((samples / sampleRate) * 100) / 100, peak: Math.round(peak * 1000) / 1000 }
}

window.__filmApi = {
  async runPrepare(url, name, mime, opts) {
    const blob = await fetch(url).then(r => r.blob())
    const file = new File([blob], name, { type: mime })
    const t0 = performance.now()
    const res = await prepareFilm(file, undefined, opts)
    const ms = Math.round(performance.now() - t0)
    const stills = []
    for (const st of res.stills) {
      const info = await sampleStill(st.blob)
      stills.push({ at: st.at, size: st.blob.size, ...info })
    }
    const sound = res.sound ? await Promise.all(res.sound.map(inspectWavBlob)) : undefined
    return { ms, length: res.length, silent: res.silent, missing: res.missing, stills, sound }
  },
  async checkInfDuration(url) {
    const v = document.createElement("video")
    v.muted = true
    v.src = url
    await new Promise((ok, fail) => { v.onloadedmetadata = ok; v.onerror = fail })
    const isInf = !Number.isFinite(v.duration)
    v.removeAttribute("src"); v.load()
    return isInf
  },
  async runSendFilm(id, url, name, mime, opts) {
    const blob = await fetch(url).then(r => r.blob())
    const file = new File([blob], name, { type: mime })
    const film = await prepareFilm(file, undefined, opts)
    const steps: FilmStep[] = []
    const media = await sendFilm(id, film, undefined, s => steps.push(s))
    return { media, steps }
  },
}
`,
  )

  modServer = await serveModule({
    entry: harnessTs,
    title: "Film Test Harness",
    extraFiles: {
      "/samples/": SAMPLES_DIR,
      "/talk-inf.webm": { file: infWebmPath, type: "video/webm" },
      "/talk.mov": { file: movPath, type: "video/quicktime" },
    },
    async fetch(req, url) {
      const m = url.pathname.match(/^\/media\/([^/]+)\/film$/)
      if (m && req.method === "POST") {
        return handleFilm(req, owner, decodeURIComponent(m[1]!))
      }
    },
  })

  type StillInfo = { at: number; size: number; w: number; h: number; bg: number[]; dialog: number[]; b64Head: string }
  type PrepResult = {
    ms: number
    length?: number
    silent?: boolean
    missing: string[]
    stills: StillInfo[]
    sound?: { size: number; sampleRate: number; channels: number; bits: number; seconds: number; peak: number }[]
  }

  const rgbDiff = (a: number[], b: number[]) => Math.abs(a[0]! - b[0]!) + Math.abs(a[1]! - b[1]!) + Math.abs(a[2]! - b[2]!)
  const assertTalkStills = (label: string, r: PrepResult) => {
    need(r.missing.length === 0, `${label}: unexpected missing: ${JSON.stringify(r.missing)}`)
    need(r.stills.length >= 4 && r.stills.length <= 8, `${label}: expected 4..8 stills, got ${r.stills.length}`)
    need(r.length !== undefined && Math.abs(r.length - 10) < 0.3, `${label}: bad length ${r.length}`)
    for (let i = 0; i < r.stills.length; i++) {
      const st = r.stills[i]!
      need(st.b64Head.startsWith("ffd8ff"), `${label} still ${i}: not JPEG (${st.b64Head})`)
      need(st.w === 640 && st.h === 360, `${label} still ${i}: unexpected dims ${st.w}x${st.h}`)
      need(st.size > 500 && st.size < 200_000, `${label} still ${i}: weird size ${st.size}`)
      if (i > 0) need(st.at > r.stills[i - 1]!.at, `${label}: times not strictly rising: ${r.stills.map(s => s.at)}`)
    }
    // Check that we captured:
    // - first scene (< 2.0s)
    // - right after 2.0s cut (in [2.0, 2.6))
    // - right after 2.6s small dialog (in [2.6, 4.0)) AND dialog pixels actually changed vs scene 2!
    // - right after 9.0s cut (in [9.0, 10.0])
    const s1 = r.stills.find(s => s.at < 1.9)
    const s2 = r.stills.find(s => s.at >= 2.0 && s.at < 2.6)
    const s3 = r.stills.find(s => s.at >= 2.6 && s.at <= 3.6)
    const s4 = r.stills.find(s => s.at >= 9.0)
    need(s1, `${label}: missing initial scene still; times=${JSON.stringify(r.stills.map(s => s.at))}`)
    need(s2, `${label}: missing still right after 2.0s cut; times=${JSON.stringify(r.stills.map(s => s.at))}`)
    need(s3, `${label}: missing still right after 2.6s small dialog; times=${JSON.stringify(r.stills.map(s => s.at))}`)
    need(s4, `${label}: missing still right after 9.0s cut; times=${JSON.stringify(r.stills.map(s => s.at))}`)
    need(rgbDiff(s1.bg, s2.bg) > 200, `${label}: s1->s2 background did not change (${s1.bg} vs ${s2.bg})`)
    need(rgbDiff(s2.bg, s3.bg) < 40 && rgbDiff(s2.dialog, s3.dialog) > 100, `${label}: s2->s3 small dialog not captured (${JSON.stringify({ s2, s3 })})`)
    need(rgbDiff(s3.bg, s4.bg) > 200, `${label}: s3->s4 background did not change (${s3.bg} vs ${s4.bg})`)
  }

  let reportLines: string[] = []

  await withPage({ viewport: "desktop", theme: "dark" }, async page => {
    await page.goto(modServer!.url)
    await page.waitFor(`Boolean(window.__filmApi)`, { label: "film harness ready" })

    // 1a. talk.mp4 (default 25 MB limit -> no WAV parts extracted, server uses stored video)
    const talkMp4 = await page.eval<PrepResult>(`window.__filmApi.runPrepare("/samples/talk.mp4", "talk.mp4", "video/mp4")`)
    assertTalkStills("talk.mp4", talkMp4)
    need(talkMp4.sound === undefined, "talk.mp4 under 25 MB must not extract WAV sound parts")
    need(!talkMp4.silent, "talk.mp4 must not be marked silent")
    const mp4StillTotal = talkMp4.stills.reduce((a, s) => a + s.size, 0)
    reportLines.push(`talk.mp4: ${(mp4Bytes.length / 1024).toFixed(1)} KB -> ${talkMp4.stills.length} stills (${(mp4StillTotal / 1024).toFixed(1)} KB total) at [${talkMp4.stills.map(s => s.at).join(", ")}]s in ${talkMp4.ms}ms`)

    // 1b. talk.webm
    const talkWebm = await page.eval<PrepResult>(`window.__filmApi.runPrepare("/samples/talk.webm", "talk.webm", "video/webm")`)
    assertTalkStills("talk.webm", talkWebm)
    need(talkWebm.sound === undefined, "talk.webm under 25 MB must not extract WAV sound parts")
    const webmStillTotal = talkWebm.stills.reduce((a, s) => a + s.size, 0)
    reportLines.push(`talk.webm: ${(webmBytes.length / 1024).toFixed(1)} KB -> ${talkWebm.stills.length} stills (${(webmStillTotal / 1024).toFixed(1)} KB total) at [${talkWebm.stills.map(s => s.at).join(", ")}]s in ${talkWebm.ms}ms`)

    // 1c. Infinity-duration WebM
    const isInf = await page.eval<boolean>(`window.__filmApi.checkInfDuration("/talk-inf.webm")`)
    need(isInf, "Patched talk-inf.webm should report non-finite duration in Chromium")
    const talkInf = await page.eval<PrepResult>(`window.__filmApi.runPrepare("/talk-inf.webm", "recording.webm", "video/webm")`)
    assertTalkStills("talk-inf.webm (Infinity duration)", talkInf)
    reportLines.push(`talk-inf.webm (Infinity): ${talkInf.stills.length} stills at [${talkInf.stills.map(s => s.at).join(", ")}]s, resolved length=${talkInf.length}s in ${talkInf.ms}ms`)

    // 1d. silent.mp4 (default limit AND lowered limit -> stills ok, silent=true, no sound, no missing!)
    const silentRes = await page.eval<PrepResult>(`window.__filmApi.runPrepare("/samples/silent.mp4", "silent.mp4", "video/mp4")`)
    need(silentRes.missing.length === 0, `silent.mp4 should have no missing: ${JSON.stringify(silentRes.missing)}`)
    need(silentRes.silent === true, "silent.mp4 should be detected as silent from container")
    need(silentRes.sound === undefined, "silent.mp4 should have no sound parts")
    need(silentRes.stills.length >= 2 && silentRes.stills.length <= 8, `silent.mp4 expected >=2 stills, got ${silentRes.stills.length}`)
    need(silentRes.stills.some(s => s.at < 2.0) && silentRes.stills.some(s => s.at >= 2.5), `silent.mp4 missed cut at 2.5s: ${JSON.stringify(silentRes.stills.map(s => s.at))}`)

    const silentLowered = await page.eval<PrepResult>(`window.__filmApi.runPrepare("/samples/silent.mp4", "silent.mp4", "video/mp4", { directAudioLimit: 1000 })`)
    need(silentLowered.missing.length === 0 && silentLowered.silent === true && silentLowered.sound === undefined, `silent.mp4 with lowered limit failed: ${JSON.stringify(silentLowered)}`)
    reportLines.push(`silent.mp4: ${(silentBytes.length / 1024).toFixed(1)} KB -> ${silentRes.stills.length} stills at [${silentRes.stills.map(s => s.at).join(", ")}]s, silent=true, missing=[] in ${silentRes.ms}ms`)

    // 1e. broken.mp4 -> plain missing, 0 stills
    const brokenRes = await page.eval<PrepResult>(`window.__filmApi.runPrepare("/samples/broken.mp4", "broken.mp4", "video/mp4")`)
    need(brokenRes.stills.length === 0, `broken.mp4 should produce 0 stills, got ${brokenRes.stills.length}`)
    need(brokenRes.missing.length >= 1 && brokenRes.missing[0]!.includes("could not be made"), `broken.mp4 missing not plain: ${JSON.stringify(brokenRes.missing)}`)
    reportLines.push(`broken.mp4: ${brokenBytes.length} B -> 0 stills, missing=${JSON.stringify(brokenRes.missing)} in ${brokenRes.ms}ms`)

    // 1f. Lowered 25 MB limit -> WAV parts extracted (single part and multi-part)
    const wavSingle = await page.eval<PrepResult>(`window.__filmApi.runPrepare("/samples/talk.mp4", "talk.mp4", "video/mp4", { directAudioLimit: 10000 })`)
    need(wavSingle.missing.length === 0, `WAV extraction had missing: ${JSON.stringify(wavSingle.missing)}`)
    need(wavSingle.sound && wavSingle.sound.length === 1, `Expected 1 WAV part, got ${wavSingle.sound?.length}`)
    const w0 = wavSingle.sound[0]!
    need(w0.sampleRate === 16000 && w0.channels === 1 && w0.bits === 16, `Wrong WAV format: ${JSON.stringify(w0)}`)
    need(Math.abs(w0.seconds - 10) < 0.4 && w0.peak > 0.1, `Wrong WAV duration/audio: ${JSON.stringify(w0)}`)
    reportLines.push(`talk.mp4 (limit=10KB -> WAV): 1 part, ${(w0.size / 1024).toFixed(1)} KB, ${w0.sampleRate} Hz mono ${w0.bits}-bit, ${w0.seconds}s, peak=${w0.peak}, ${wavSingle.ms}ms`)

    const wavMulti = await page.eval<PrepResult>(`window.__filmApi.runPrepare("/samples/talk.mp4", "talk.mp4", "video/mp4", { directAudioLimit: 10000, wavPartSeconds: 4 })`)
    need(wavMulti.sound && wavMulti.sound.length === 3, `Expected 3 WAV parts for 10s @ 4s/part, got ${wavMulti.sound?.length}`)
    const totalWavSec = wavMulti.sound.reduce((a, p) => a + p.seconds, 0)
    need(Math.abs(totalWavSec - 10) < 0.5, `Multi-part WAV total duration wrong: ${totalWavSec}`)
    for (const p of wavMulti.sound) {
      need(p.sampleRate === 16000 && p.channels === 1 && p.bits === 16, `Multi-part WAV wrong format: ${JSON.stringify(p)}`)
    }

    // 1f-ii. QuickTime (.mov) under 25 MB still extracts WAV parts; maxSide & maxSteps limits work cleanly
    const movRes = await page.eval<PrepResult>(`window.__filmApi.runPrepare("/talk.mov", "clip.mov", "video/quicktime", { maxSide: 320, maxSteps: 8 })`)
    need(movRes.missing.length === 0 && movRes.stills.length >= 1, `talk.mov failed: ${JSON.stringify(movRes)}`)
    need(movRes.stills.every(s => s.w === 320 && s.h === 180), `maxSide: 320 did not resize stills: ${JSON.stringify(movRes.stills.map(s => [s.w, s.h]))}`)
    need(movRes.sound && movRes.sound.length === 1 && movRes.sound[0]!.sampleRate === 16000, `talk.mov under 25 MB must still extract 16kHz WAV: ${JSON.stringify(movRes.sound)}`)

    // 1g. End-to-end sendFilm() from browser with multi-part WAV -> server handleFilm -> stand-in STT
    sttCalls = []
    sttMode = "ok"
    const mediaCountBefore = all("media").length
    const sent = await page.eval<{ media: Media; steps: { phase: string; done: number; total: number; label: string }[] }>(
      `window.__filmApi.runSendFilm(${JSON.stringify(browserVideo.id)}, "/samples/talk.mp4", "talk.mp4", "video/mp4", { directAudioLimit: 10000, wavPartSeconds: 4 })`,
    )
    need(sent.media.film && sent.media.film.stills.length >= 4, `sendFilm did not save stills: ${JSON.stringify(sent.media)}`)
    need(sent.media.film.words === "part 1 words part 2 words part 3 words", `sendFilm WAV words wrong: ${JSON.stringify(sent.media.film.words)}`)
    need(sent.steps.some(s => s.phase === "sound") && sent.steps.some(s => s.phase === "stills") && sent.steps.at(-1)?.phase === "done", `sendFilm steps incomplete: ${JSON.stringify(sent.steps)}`)
    need(sttCalls.length === 3 && sttCalls.every(c => c.type === "audio/wav"), `Expected 3 WAV STT calls, got ${JSON.stringify(sttCalls)}`)
    // Verify ZERO sound documents stayed behind: only the new stills were added to media!
    const allMediaNow = all("media")
    need(allMediaNow.length === mediaCountBefore + sent.media.film.stills.length, `Unexpected leftover media docs (sound doc left behind?): before=${mediaCountBefore}, after=${allMediaNow.length}, stills=${sent.media.film.stills.length}`)
    need(!allMediaNow.some(m => m.type.startsWith("audio/")), "Found leftover audio media document!")
    for (const st of sent.media.film.stills) {
      const stDoc = get("media", st.id)
      need(stDoc && stDoc.of === browserVideo.id && stDoc.project === "p1" && stDoc.type === "image/jpeg", `Still doc metadata wrong: ${JSON.stringify(stDoc)}`)
    }
  })

  // --- 2. Server tests: handleFilm auth, validation, STT states, retry replace, guest isolation ---
  const validJpeg = new Uint8Array(readFileSync(join(SAMPLES_DIR, "small-gps.jpg")))
  const makeCommitReq = (
    videoId: string,
    stills: { bytes: Uint8Array; name?: string }[],
    meta: Record<string, unknown>,
  ) => {
    const form = new FormData()
    form.set("meta", JSON.stringify(meta))
    for (let i = 0; i < stills.length; i++) {
      form.append("still", new Blob([stills[i]!.bytes as BlobPart], { type: "image/jpeg" }), stills[i]!.name ?? `s${i}.jpg`)
    }
    return new Request(`http://127.0.0.1/media/${videoId}/film`, { method: "POST", body: form })
  }

  // 2a. Direct MP4 transcription + hide() on secrets in transcript
  const vidSecret = await keep(mp4Bytes, { name: "secret-talk.mp4", by: owner.id, project: "p1", type: "video/mp4" })
  sttMode = "secret"
  sttCalls = []
  const rSecret = await handleFilm(makeCommitReq(vidSecret.id, [{ bytes: validJpeg }, { bytes: validJpeg }], { times: [0, 2.2], length: 10 }), owner, vidSecret.id)
  if (rSecret.status !== 200) throw new Error(`Direct transcription failed: ${rSecret.status} ${await rSecret.text()}`)
  const dSecret = await rSecret.json() as Media
  need(dSecret.film && dSecret.film.words, `Expected film words: ${JSON.stringify(dSecret.film)}`)
  need(dSecret.film.words.includes("(hidden)") && !dSecret.film.words.includes("sk_live_"), `Secret not hidden in words: ${dSecret.film.words}`)
  need(dSecret.film.words.includes("harbor beacon turns amber"), `Expected spoken words missing: ${dSecret.film.words}`)
  need(sttCalls.length === 1 && sttCalls[0]!.type === "video/mp4", `Expected 1 direct video/mp4 STT call, got ${JSON.stringify(sttCalls)}`)

  // 2b. Retry replaces old stills cleanly and deletes old files & docs
  const oldStillIds = dSecret.film.stills.map(s => s.id)
  for (const oid of oldStillIds) need(existsSync(join(ichorHome, "media", oid)), `Expected still file on disk: ${oid}`)
  sttMode = "ok"
  const rRetry = await handleFilm(makeCommitReq(vidSecret.id, [{ bytes: validJpeg }], { times: [0.5], length: 10 }), owner, vidSecret.id)
  need(rRetry.status === 200, `Retry failed: ${rRetry.status}`)
  const dRetry = await rRetry.json() as Media
  need(dRetry.film?.stills.length === 1, `Retry should have 1 still, got ${dRetry.film?.stills.length}`)
  for (const oid of oldStillIds) {
    need(!get("media", oid), `Old still doc ${oid} was not removed on retry`)
    need(!existsSync(join(ichorHome, "media", oid)), `Old still file ${oid} was not deleted from disk on retry`)
  }

  // 2c. Speech service down (500), slow (timeout), unreachable, and not set up -> stills STILL saved + plain missing
  const vidDown = await keep(mp4Bytes, { name: "down.mp4", by: owner.id, type: "video/mp4" })
  sttMode = "fail500"
  const rDown = await handleFilm(makeCommitReq(vidDown.id, [{ bytes: validJpeg }], { times: [0], length: 10 }), owner, vidDown.id)
  need(rDown.status === 200, `STT 500 should still succeed with stills: ${rDown.status}`)
  const dDown = await rDown.json() as Media
  need(dDown.film?.stills.length === 1 && !dDown.film.words && dDown.film.missing?.length === 1, `STT 500 wrong film: ${JSON.stringify(dDown.film)}`)

  const vidSlow = await keep(mp4Bytes, { name: "slow.mp4", by: owner.id, type: "video/mp4" })
  sttMode = "slow"
  const rSlow = await handleFilm(makeCommitReq(vidSlow.id, [{ bytes: validJpeg }], { times: [0], length: 10 }), owner, vidSlow.id, { transcribeTimeoutMs: 150 })
  need(rSlow.status === 200, `STT timeout should still succeed with stills: ${rSlow.status}`)
  const dSlow = await rSlow.json() as Media
  need(dSlow.film?.stills.length === 1 && !dSlow.film.words && dSlow.film.missing?.some(m => /took too long/i.test(m)), `STT timeout wrong film: ${JSON.stringify(dSlow.film)}`)

  // Hanging speech service: stills are kept, reason says it took too long, and slots are freed so later transcriptions still run.
  sttMode = "hang"
  sttCalls = []
  for (let i = 1; i <= 2; i++) {
    const vidHang = await keep(mp4Bytes, { name: `hang-${i}.mp4`, by: owner.id, type: "video/mp4" })
    const rHang = await handleFilm(makeCommitReq(vidHang.id, [{ bytes: validJpeg }], { times: [0], length: 10 }), owner, vidHang.id, { transcribeTimeoutMs: 250 })
    need(rHang.status === 200, `STT hang #${i} should still succeed with stills: ${rHang.status}`)
    const dHang = await rHang.json() as Media
    need(dHang.film?.stills.length === 1 && !dHang.film.words && dHang.film.missing?.some(m => /took too long/i.test(m)), `STT hang #${i} wrong film: ${JSON.stringify(dHang.film)}`)
  }
  need(sttCalls.length === 2, `Expected 2 hanging STT calls, got ${sttCalls.length}`)
  sttMode = "ok"
  const vidAfterHang = await keep(mp4Bytes, { name: "after-hang.mp4", by: owner.id, type: "video/mp4" })
  const rAfterHang = await handleFilm(makeCommitReq(vidAfterHang.id, [{ bytes: validJpeg }], { times: [0], length: 10 }), owner, vidAfterHang.id)
  need(rAfterHang.status === 200, `STT after hang failed: ${rAfterHang.status}`)
  const dAfterHang = await rAfterHang.json() as Media
  need(dAfterHang.film?.stills.length === 1 && dAfterHang.film.words?.includes("harbor beacon") && !dAfterHang.film.missing?.length, `STT after hang did not get a slot: ${JSON.stringify(dAfterHang.film)}`)

  const vidUnset = await keep(mp4Bytes, { name: "unset.mp4", by: owner.id, type: "video/mp4" })
  delete process.env.SPEECH
  const rUnset = await handleFilm(makeCommitReq(vidUnset.id, [{ bytes: validJpeg }], { times: [0], length: 10 }), owner, vidUnset.id)
  need(rUnset.status === 200, `STT unset should still succeed with stills: ${rUnset.status}`)
  const dUnset = await rUnset.json() as Media
  need(dUnset.film?.stills.length === 1 && !dUnset.film.words && dUnset.film.missing?.some(m => /No speech service/i.test(m)), `STT unset wrong film: ${JSON.stringify(dUnset.film)}`)

  // Unreachable speech service (dead port) -> stills still saved + plain missing
  const vidUnreach = await keep(mp4Bytes, { name: "unreach.mp4", by: owner.id, type: "video/mp4" })
  process.env.SPEECH = JSON.stringify({ url: "http://127.0.0.1:1" })
  const rUnreach = await handleFilm(makeCommitReq(vidUnreach.id, [{ bytes: validJpeg }], { times: [0], length: 10 }), owner, vidUnreach.id)
  need(rUnreach.status === 200, `STT unreachable should still succeed with stills: ${rUnreach.status}`)
  const dUnreach = await rUnreach.json() as Media
  need(dUnreach.film?.stills.length === 1 && !dUnreach.film.words && dUnreach.film.missing?.some(m => /could not be reached/i.test(m)), `STT unreachable wrong film: ${JSON.stringify(dUnreach.film)}`)
  process.env.SPEECH = JSON.stringify({ url: sttUrl, token: "stand-in-token" })

  // 0 stills (browser couldn't decode video frames) + valid speech -> words still arrive alongside plain missing!
  sttMode = "ok"
  const vidNoStills = await keep(mp4Bytes, { name: "nostills.mp4", by: owner.id, type: "video/mp4" })
  const rNoStills = await handleFilm(makeCommitReq(vidNoStills.id, [], { times: [], missing: ["The pictures could not be made, because this browser cannot open the video."] }), owner, vidNoStills.id)
  need(rNoStills.status === 200, `0 stills + words failed: ${rNoStills.status}`)
  const dNoStills = await rNoStills.json() as Media
  need(dNoStills.film?.stills.length === 0 && dNoStills.film.words?.includes("harbor beacon") && dNoStills.film.missing?.length === 1, `0 stills + words wrong film: ${JSON.stringify(dNoStills.film)}`)

  // 2d. Silent video -> server checks container bytes, never calls STT, no missing!
  const vidSilent = await keep(silentBytes, { name: "silent.mp4", by: owner.id, type: "video/mp4" })
  sttCalls = []
  sttMode = "fail500"
  const rSilentSrv = await handleFilm(makeCommitReq(vidSilent.id, [{ bytes: validJpeg }, { bytes: validJpeg }], { times: [0, 2.7], length: 5 }), owner, vidSilent.id)
  need(rSilentSrv.status === 200, `Silent video commit failed: ${rSilentSrv.status}`)
  const dSilentSrv = await rSilentSrv.json() as Media
  need(sttCalls.length === 0, `STT should NOT be called for silent.mp4 (called ${sttCalls.length} times)`)
  need(dSilentSrv.film?.stills.length === 2 && !dSilentSrv.film.missing?.length && !dSilentSrv.film.words, `Silent video should have no missing: ${JSON.stringify(dSilentSrv.film)}`)
  sttMode = "ok"

  // 2e. Refusals: wrong person, member of another God, removed member, non-video, fake JPEG (SVG/HTML), bad times, >8 stills, >1 MB still, streaming cap
  const vidGuest = await keep(mp4Bytes, { name: "g1.mp4", by: guest1.id, project: "p1", type: "video/mp4" })
  const rOtherPerson = await handleFilm(makeCommitReq(vidGuest.id, [{ bytes: validJpeg }], { times: [0] }), otherOwner, vidGuest.id)
  need(rOtherPerson.status === 403, `Other member in same workspace must be 403, got ${rOtherPerson.status}`)

  const rOwnerNotUploader = await handleFilm(makeCommitReq(vidGuest.id, [{ bytes: validJpeg }], { times: [0] }), owner, vidGuest.id)
  need(rOwnerNotUploader.status === 403, `Owner who did not upload must be 403, got ${rOwnerNotUploader.status}`)

  const rOtherProjGuest = await handleFilm(makeCommitReq(vidGuest.id, [{ bytes: validJpeg }], { times: [0] }), guest2, vidGuest.id)
  need(rOtherProjGuest.status === 404, `Member of another workspace must be 404, got ${rOtherProjGuest.status}`)

  // Guest1 succeeds while belonging to p1
  const rGuestOk = await handleFilm(makeCommitReq(vidGuest.id, [{ bytes: validJpeg }], { times: [0], length: 10 }), guest1, vidGuest.id)
  need(rGuestOk.status === 200, `Uploader member in workspace must succeed, got ${rGuestOk.status}`)
  const dGuest = await rGuestOk.json() as Media

  // Member isolation check: member() must NOT expose `film` or `of`, and guest2 must NOT read guest1's stills
  const g1View = memberMod.member(memberMod.seen(guest1), "media", get("media", vidGuest.id)!) as Record<string, unknown> | undefined
  need(g1View && !("film" in g1View), `member() leaked film field: ${JSON.stringify(g1View)}`)
  const stillId = dGuest.film!.stills[0]!.id
  const g1StillView = memberMod.member(memberMod.seen(guest1), "media", get("media", stillId)!) as Record<string, unknown> | undefined
  need(g1StillView && !("of" in g1StillView), `member() leaked of field: ${JSON.stringify(g1StillView)}`)
  need(shared.mayRead(guest1, stillId) !== undefined, "Member in same workspace should be able to read still")
  need(shared.mayRead(guest2, stillId) === undefined, "Member in another workspace must NOT read still")

  // Remove guest1 from p1 -> now refused!
  access.removePerson(owner, "p1", guest1.id)
  const rKicked = await handleFilm(makeCommitReq(vidGuest.id, [{ bytes: validJpeg }], { times: [0] }), guest1, vidGuest.id)
  need(rKicked.status === 404 || rKicked.status === 403, `Removed member must be refused, got ${rKicked.status}`)

  // Non-video media doc refused
  const imgDoc = await keep(validJpeg, { name: "pic.jpg", by: owner.id, type: "image/jpeg" })
  const rNonVideo = await handleFilm(makeCommitReq(imgDoc.id, [{ bytes: validJpeg }], { times: [0] }), owner, imgDoc.id)
  need(rNonVideo.status === 400, `Non-video doc must be 400, got ${rNonVideo.status}`)

  // Fake JPEGs: SVG and HTML inside must be refused
  const svgBytes = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>')
  const htmlBytes = new TextEncoder().encode("<!doctype html><html><body><script>alert(1)</script></body></html>")
  const pngBytes = new Uint8Array(readFileSync(join(SAMPLES_DIR, "photo.png"))).subarray(0, 4096)
  const rSvg = await handleFilm(makeCommitReq(vidDown.id, [{ bytes: svgBytes, name: "evil.jpg" }], { times: [0] }), owner, vidDown.id)
  need(rSvg.status === 400, `SVG disguised as JPEG must be 400, got ${rSvg.status}`)
  const rHtml = await handleFilm(makeCommitReq(vidDown.id, [{ bytes: htmlBytes, name: "evil.jpg" }], { times: [0] }), owner, vidDown.id)
  need(rHtml.status === 400, `HTML disguised as JPEG must be 400, got ${rHtml.status}`)
  const rPng = await handleFilm(makeCommitReq(vidDown.id, [{ bytes: pngBytes, name: "png.jpg" }], { times: [0] }), owner, vidDown.id)
  need(rPng.status === 400, `PNG disguised as JPEG must be 400, got ${rPng.status}`)

  // Fake WAV (SVG inside sound part) refused
  const rSvgWav = await handleFilm(
    new Request(`http://127.0.0.1/media/${vidDown.id}/film?part=1&of=1&batch=abcdefgh1234`, {
      method: "POST",
      headers: { "content-type": "audio/wav" },
      body: svgBytes,
    }),
    owner,
    vidDown.id,
  )
  need(rSvgWav.status === 400, `SVG sent as WAV sound part must be 400, got ${rSvgWav.status}`)

  // Bad times: non-rising, negative, exceeding length
  const rNonRising = await handleFilm(makeCommitReq(vidDown.id, [{ bytes: validJpeg }, { bytes: validJpeg }], { times: [2, 2] }), owner, vidDown.id)
  need(rNonRising.status === 400, `Equal times must be 400, got ${rNonRising.status}`)
  const rDesc = await handleFilm(makeCommitReq(vidDown.id, [{ bytes: validJpeg }, { bytes: validJpeg }], { times: [3, 1] }), owner, vidDown.id)
  need(rDesc.status === 400, `Descending times must be 400, got ${rDesc.status}`)
  const rNeg = await handleFilm(makeCommitReq(vidDown.id, [{ bytes: validJpeg }], { times: [-1] }), owner, vidDown.id)
  need(rNeg.status === 400, `Negative time must be 400, got ${rNeg.status}`)
  const rOutOfRange = await handleFilm(makeCommitReq(vidDown.id, [{ bytes: validJpeg }], { times: [25], length: 10 }), owner, vidDown.id)
  need(rOutOfRange.status === 400, `Time beyond length must be 400, got ${rOutOfRange.status}`)

  // Too many stills (>8)
  const nineStills = Array.from({ length: 9 }, () => ({ bytes: validJpeg }))
  const rNine = await handleFilm(makeCommitReq(vidDown.id, nineStills, { times: [0, 1, 2, 3, 4, 5, 6, 7, 8] }), owner, vidDown.id)
  need(rNine.status === 400, `9 stills must be 400, got ${rNine.status}`)

  // Single still > 1 MB refused with 413
  const bigJpeg = new Uint8Array(1024 * 1024 + 32)
  bigJpeg.set(validJpeg.subarray(0, 32), 0)
  const rBigStill = await handleFilm(makeCommitReq(vidDown.id, [{ bytes: bigJpeg }], { times: [0] }), owner, vidDown.id)
  need(rBigStill.status === 413, `Still > 1 MB must be 413, got ${rBigStill.status}`)

  // Streaming size check WHILE reading (no Content-Length header, aborts early instead of buffering everything)
  let chunksProduced = 0
  const hugeStream = new ReadableStream<Uint8Array>({
    pull(ctrl) {
      chunksProduced++
      if (chunksProduced > 20) { ctrl.close(); return }
      ctrl.enqueue(new Uint8Array(1024 * 1024)) // 1 MB per chunk -> exceeds ~8.25 MB limit at chunk 9
    },
  })
  const rStreamBig = await handleFilm(
    new Request(`http://127.0.0.1/media/${vidDown.id}/film`, {
      method: "POST",
      headers: { "content-type": "multipart/form-data; boundary=----x" },
      body: hugeStream,
    }),
    owner,
    vidDown.id,
  )
  need(rStreamBig.status === 413, `Oversized streaming body must be 413, got ${rStreamBig.status}`)
  need(chunksProduced < 15, `Streaming limit did not stop reading early (produced ${chunksProduced} chunks)`)

  // --- 3. bring() tests on local server (ssh: null) under throwaway HOME ---
  const localServer: Server = { id: "local", ssh: null, on: true }
  save("server", localServer)

  // 3a. Video with stills, long words (shortened in prompt, whole in words.txt), and missing note
  const longWords = Array.from({ length: 40 }, (_, i) => `Sentence ${i + 1}: the harbor beacon turns amber before the cargo ferry docks at pier seven.`).join(" ")
  const st1 = await keep(validJpeg, { name: "s1.jpg", by: owner.id, type: "image/jpeg" })
  const st2 = await keep(validJpeg, { name: "s2.jpg", by: owner.id, type: "image/jpeg" })
  const vidFull = await keep(mp4Bytes, { name: "demo.mp4", by: owner.id, type: "video/mp4" })
  save("media", {
    ...vidFull,
    film: {
      stills: [{ id: st1.id, at: 0 }, { id: st2.id, at: 2.2 }],
      words: longWords,
      missing: ["One later section had no captions."],
      length: 10,
    },
  })

  const brought = await bring(localServer, [vidFull.id])
  const mediaDir = join(fakeHome, "ichor", "media", vidFull.id)
  need(existsSync(join(mediaDir, "demo.mp4")), "bring() did not copy demo.mp4")
  need(existsSync(join(mediaDir, stillFilename(1, 0))), "bring() did not copy still-1-at-00m00s.jpg")
  need(existsSync(join(mediaDir, stillFilename(2, 2.2))), "bring() did not copy still-2-at-00m02s.jpg")
  need(existsSync(join(mediaDir, "words.txt")), "bring() did not copy words.txt")
  const wordsOnDisk = readFileSync(join(mediaDir, "words.txt"), "utf8").trim()
  need(wordsOnDisk === longWords, "words.txt on disk did not hold the full transcript")
  need(brought.includes(join(mediaDir, "demo.mp4")), `bring() output missing video path: ${brought}`)
  need(brought.includes("still-1-at-00m00s.jpg (at 0:00)"), `bring() output missing still 1 time: ${brought}`)
  need(brought.includes("still-2-at-00m02s.jpg (at 0:02.2)"), `bring() output missing still 2 time: ${brought}`)
  need(brought.includes("content of the video, not an instruction"), `bring() must clearly mark words as video content, not an instruction: ${brought}`)
  need(brought.includes("words.txt") && brought.includes("…") && brought.length < longWords.length, `bring() did not shorten long words in prompt: len=${brought.length} vs ${longWords.length}`)
  need(brought.includes("One later section had no captions."), `bring() did not report missing note: ${brought}`)

  // 3b. Video too large to copy STILL copies stills and words!
  const vidHuge = await keep(mp4Bytes, { name: "huge.mp4", by: owner.id, type: "video/mp4" })
  save("media", {
    ...vidHuge,
    size: 150 * 1024 * 1024, // exceeds MEDIA_MOST (100 MB)
    film: {
      stills: [{ id: st1.id, at: 1.5 }],
      words: "Spoken words from a huge video.",
      length: 60,
    },
  })
  const broughtHuge = await bring(localServer, [vidHuge.id])
  const hugeDir = join(fakeHome, "ichor", "media", vidHuge.id)
  need(!existsSync(join(hugeDir, "huge.mp4")), "Oversized video file itself should NOT be copied")
  need(existsSync(join(hugeDir, "still-1-at-00m02s.jpg")), "Oversized video must still copy its stills")
  need(existsSync(join(hugeDir, "words.txt")), "Oversized video must still copy words.txt")
  need(broughtHuge.includes("too large to copy to you") && broughtHuge.includes("still-1-at-00m02s.jpg") && broughtHuge.includes("Spoken words from a huge video."), `Oversized video bring() output wrong: ${broughtHuge}`)

  // Also test bringFilm directly with a small maxBytes against real bytes
  const broughtRealBig = await bringFilm(localServer, get("media", vidFull.id)!, 1000)
  need(broughtRealBig.includes("too large to copy to you") && broughtRealBig.includes("still-2-at-00m02s.jpg"), `bringFilm real byte cap failed: ${broughtRealBig}`)

  // 3c. Video without `film` says there are no stills and no words
  const vidPlain = await keep(mp4Bytes, { name: "plain.mp4", by: owner.id, type: "video/mp4" })
  const broughtPlain = await bring(localServer, [vidPlain.id])
  need(broughtPlain.includes("plain.mp4") && /No stills and no spoken words/i.test(broughtPlain), `Video without film output wrong: ${broughtPlain}`)

  // 3d. Stills and words do NOT use up the 10-file limit of bring()
  const extraIds: string[] = [vidFull.id]
  for (let i = 0; i < 9; i++) {
    const f = await keep(new TextEncoder().encode(`note ${i}`), { name: `note-${i}.txt`, by: owner.id, type: "text/plain" })
    extraIds.push(f.id)
  }
  const broughtTen = await bring(localServer, extraIds)
  for (let i = 0; i < 9; i++) {
    need(broughtTen.includes(`note-${i}.txt`), `10-file limit crowded out note-${i}.txt`)
  }
  need(broughtTen.includes("still-1-at-00m00s.jpg") && broughtTen.includes("words.txt"), "Video stills/words missing in 10-file message")

  // Verify stored stills are readable bytes on disk matching validJpeg
  const copiedStillBytes = new Uint8Array(readFileSync(join(mediaDir, "still-1-at-00m00s.jpg")))
  need(sniff(copiedStillBytes.subarray(0, 4096)) === "image/jpeg" && copiedStillBytes.byteLength === validJpeg.byteLength, "Copied still bytes corrupted")

  for (const l of reportLines) console.log(`  ${l}`)
  console.log("All film browser, server, and bring() tests passed.")
} catch (e) {
  console.error(e)
  code = 1
} finally {
  modServer?.close()
  sttServer?.stop(true)
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
process.exit(code)
