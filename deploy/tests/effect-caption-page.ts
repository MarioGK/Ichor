/**
 * Browser verification for effect captions and ongoing chat and quest-card labels.
 *
 * Usage:
 *   bun deploy/tests/effect-caption-page.ts
 *   bun deploy/tests/effect-caption-page.ts --record --require-webkit
 *
 * Env:
 *   EFFECT_CAPTION_DIR  Output directory for recordings and coverage report (default: ~/ichor/effect-captions).
 */
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { transitionProof } from "../effect-transition-proof.ts"
import { fakeLive, god, leader, part, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"
import type { Quest, Task } from "../../src/types.ts"
import { IMPACT_FACTS, MOMENT_FACTS, MOVE_FACTS, MOTION_FACTS } from "../../src/web/effects/catalogue.ts"
import { taskMoments } from "../../src/web/effects/happened.ts"
import { MOMENTS, MOVE_FEELS, wordsFor } from "../../src/web/effects/types.ts"

const RECORD = process.argv.includes("--record")
const REQUIRE_WEBKIT = process.argv.includes("--require-webkit") || RECORD
const OUT_DIR = process.env.EFFECT_CAPTION_DIR || join(process.env.HOME || tmpdir(), "ichor", "effect-captions")
const VIEWPORTS = [
  { width: 360, height: 800, mobile: true },
  { width: 390, height: 844, mobile: true },
  { width: 1440, height: 900, mobile: false },
] as const

type Engine = "chromium" | "webkit"
type Driver = {
  engine: Engine
  setViewport(width: number, height: number, mobile: boolean): Promise<void>
  setMotion(mode: "normal" | "reduced"): Promise<void>
  goto(url: string): Promise<void>
  eval<T = any>(expr: string): Promise<T>
  waitFor(expr: string, label: string, timeout?: number): Promise<void>
  capturePng(): Promise<Buffer>
  tap(selector: string): Promise<void>
}

type CoverageReport = {
  generatedAt: string
  recordMode: boolean
  engines: Engine[]
  viewports: string[]
  moments: { expected: number; foundInCatalogue: number; foundInSettings: number; missing: string[] }
  moveFeels: { expected: number; foundInCatalogue: number; foundInSettings: number; missing: string[] }
  motions: { expected: number; foundInCatalogue: number; foundInSettings: number; missing: string[] }
  captionContract: {
    sawDataEffectCaption: boolean
    sawDataMoment: boolean
    sawDataQuest: boolean
    minReadingDurationMs: number
    replayGapMs: number[]
    simultaneousObserved: number
    offscreenVisible: boolean
    visibilityRecovered: boolean
  }
  transitions: Awaited<ReturnType<typeof transitionProof>>[]
  frames: string[]
  recordings: string[]
  uncoveredSurfaces: string[]
  failures: string[]
}

const failures: string[] = []
const uncoveredSurfaces = new Set<string>()
const recordings: string[] = []
const framesForReview: string[] = []
let checks = 0

function need(ok: unknown, what: string): asserts ok {
  if (!ok) {
    failures.push(what)
    throw new Error(what)
  }
  checks++
}

class FrameRecorder {
  private dir: string
  private frames: { t: number; file: string }[] = []
  private start = Date.now()
  constructor(private readonly name: string, private readonly driver: Driver) {
    this.dir = join(tmpdir(), `ichor-rec-${name}-${Date.now()}`)
    mkdirSync(this.dir, { recursive: true })
  }
  async snap(label = "") {
    if (!RECORD) return
    const png = await this.driver.capturePng()
    const file = join(this.dir, `${String(this.frames.length).padStart(4, "0")}${label ? "-" + label.replace(/[^a-z0-9_-]/gi, "_") : ""}.png`)
    writeFileSync(file, png)
    if (label.startsWith("transition-")) {
      mkdirSync(OUT_DIR, { recursive: true })
      const path = join(OUT_DIR, this.name + "-" + label.replaceAll(" ", "-") + ".png")
      writeFileSync(path, png)
      framesForReview.push(path)
    }
    this.frames.push({ t: Date.now() - this.start, file })
  }
  async encode(outPath: string): Promise<string> {
    if (this.frames.length < 2) throw new Error(`Recorder ${this.name} captured too few frames (${this.frames.length})`)
    const ffmpeg = Bun.which("ffmpeg")
    const frames = this.frames.map(({ file, t }, i) => {
      const next = this.frames[i + 1]
      return { file, ms: next ? Math.max(50, Math.min(2000, next.t - t)) : 450 }
    })
    if (!ffmpeg) {
      // WebKit supplies its own screenshots too. Chromium only encodes the captured pixels.
      // Decode one frame at a time. A full run of desktop PNGs exceeds a single CDP message.
      const video = await withPage(async page => {
        await page.eval(`(() => {
          window.canvas = document.createElement("canvas")
          window.paint = async (src, ms) => {
            const image = new Image()
            image.src = src
            await image.decode()
            if (!window.encoder) {
              canvas.width = image.width
              canvas.height = image.height
              window.encoder = new MediaRecorder(canvas.captureStream(20), { mimeType: "video/webm;codecs=vp8" })
              window.encoded = new Promise((resolve, reject) => {
                encoder.onerror = () => reject(new Error("Video encoding failed"))
                encoder.ondataavailable = e => resolve(e.data)
              })
              encoder.start()
            }
            canvas.getContext("2d").drawImage(image, 0, 0)
            await new Promise(done => setTimeout(done, ms))
          }
        })()`)
        for (const { file, ms } of frames) {
          await page.eval(`paint("data:image/png;base64,${readFileSync(file).toString("base64")}", ${ms})`)
        }
        return page.eval<string>(`(async () => {
          encoder.stop()
          const blob = await encoded
          const player = document.createElement("video")
          player.muted = true
          player.src = URL.createObjectURL(blob)
          await player.play()
          if (player.videoWidth !== canvas.width || player.videoHeight !== canvas.height)
            throw new Error("Recording dimensions changed")
          return await new Promise((resolve, reject) => {
            const reader = new FileReader()
            reader.onload = () => resolve(reader.result.split(",")[1])
            reader.onerror = () => reject(reader.error)
            reader.readAsDataURL(blob)
          })
        })()`)
      })
      const bytes = Buffer.from(video, "base64")
      need(bytes.length >= 1024, `Empty recording for ${this.name}`)
      const webm = outPath.replace(/\.mp4$/, ".webm")
      writeFileSync(webm, bytes)
      this.discard()
      return webm
    }
    const lines: string[] = []
    for (const f of frames) {
      lines.push(`file '${f.file.replaceAll("'", "'\\''")}'`)
      lines.push(`duration ${(f.ms / 1000).toFixed(3)}`)
    }
    lines.push(`file '${this.frames.at(-1)!.file.replaceAll("'", "'\\''")}'`)
    const listPath = join(this.dir, "frames.txt")
    writeFileSync(listPath, lines.join("\n") + "\n", "utf8")

    const args = [
      "-y",
      "-f", "concat",
      "-safe", "0",
      "-i", listPath,
      "-vf", "pad=ceil(iw/2)*2:ceil(ih/2)*2",
      "-c:v", "libx264",
      "-pix_fmt", "yuv420p",
      "-movflags", "+faststart",
      outPath,
    ]
    const enc = spawnSync(ffmpeg, args, { encoding: "utf8" })
    if (enc.status !== 0) {
      throw new Error(`ffmpeg failed for ${this.name}: ${enc.stderr || enc.stdout}`)
    }
    if (!existsSync(outPath) || statSync(outPath).size < 1024) {
      throw new Error(`Encoded recording is missing or empty: ${outPath}`)
    }
    if (Bun.which("ffprobe")) {
      const probe = spawnSync("ffprobe", [
        "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "stream=codec_name,width,height:format=duration",
        "-of", "json",
        outPath,
      ], { encoding: "utf8" })
      if (probe.status !== 0) {
        throw new Error(`ffprobe failed for ${outPath}: ${probe.stderr || probe.stdout}`)
      }
      const meta = JSON.parse(probe.stdout || "{}")
      const dur = Number(meta.format?.duration ?? 0)
      if (!meta.streams?.length || !(dur > 0)) {
        throw new Error(`Recording is not playable: ${outPath} (${probe.stdout})`)
      }
    }
    rmSync(this.dir, { recursive: true, force: true })
    return outPath
  }
  discard() {
    rmSync(this.dir, { recursive: true, force: true })
  }
}

function wrapChromium(page: Page): Driver {
  return {
    engine: "chromium",
    async setViewport(width, height, mobile) {
      await page.setViewport({ width, height, mobile, touch: mobile, scale: mobile ? 2 : 1 })
    },
    async setMotion(mode) {
      await page.cdp("Emulation.setEmulatedMedia", {
        features: [
          { name: "prefers-color-scheme", value: "dark" },
          { name: "prefers-reduced-motion", value: mode === "reduced" ? "reduce" : "no-preference" },
        ],
      })
      await page.eval(`(() => {
        const cur = JSON.parse(localStorage.getItem("effects") || '{"strength":"strong","sound":false,"volume":40,"offered":true}')
        const next = { ...cur, strength: "strong", anyway: ${mode === "normal"} }
        const val = JSON.stringify(next)
        localStorage.setItem("effects", val)
        dispatchEvent(new StorageEvent("storage", { key: "effects", newValue: val }))
      })()`).catch(() => {})
    },
    goto: url => page.goto(url),
    eval: expr => page.eval(expr),
    waitFor: async (expr, label, timeout = 30_000) => {
      await page.waitFor(expr, { label, timeout })
    },
    async capturePng() {
      const r = await page.cdp("Page.captureScreenshot", { format: "png" })
      return Buffer.from(r.data, "base64")
    },
    async tap(selector) {
      const ok = await page.eval<boolean>(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.scrollIntoView({ block: "center" }); el.click(); return true })()`)
      if (!ok) throw new Error(`Missing tap target: ${selector}`)
    },
  }
}

function wrapWebKit(handle: PageHandle): Driver {
  return {
    engine: "webkit",
    async setViewport(width, height, mobile) {
      await handle.setViewport(width, height, "dark", false, mobile)
    },
    async setMotion(mode) {
      // deploy/phone.ts sets PrefersReducedMotion=Reduce in WebKit; toggle app's anyway flag for normal motion.
      await handle.eval(`(() => {
        const cur = JSON.parse(localStorage.getItem("effects") || '{"strength":"strong","sound":false,"volume":40,"offered":true}')
        const next = { ...cur, strength: "strong", anyway: ${mode === "normal"} }
        const val = JSON.stringify(next)
        localStorage.setItem("effects", val)
        dispatchEvent(new StorageEvent("storage", { key: "effects", newValue: val }))
      })()`).catch(() => {})
    },
    goto: async url => {
      await handle.navigate(url)
      await handle.eval(OBSERVER_SCRIPT)
    },
    eval: expr => handle.eval(expr),
    waitFor: (expr, label, timeout = 30_000) => handle.waitFor(expr, label, timeout),
    async capturePng() {
      if (!handle.picture) throw new Error("WebKit PageHandle has no picture() method")
      return handle.picture()
    },
    async tap(selector) {
      const ok = await handle.eval<boolean>(`(() => { const el = document.querySelector(${JSON.stringify(selector)}); if (!el) return false; el.scrollIntoView({ block: "center" }); el.click(); return true })()`)
      if (!ok) throw new Error(`Missing tap target: ${selector}`)
    },
  }
}

const OBSERVER_SCRIPT = `
  window.__captionEvents = [];
  window.__maxCaptions = 0;
  window.__effectStarts = [];
  const recordNode = node => {
    if (!(node instanceof HTMLElement)) return;
    const isCaption = node.matches("[data-effect-caption]") || node.classList.contains("effect-words");
    if (node.id === "effect") {
      window.__effectStarts.push({ t: performance.now(), name: node.dataset.name || "", quest: node.dataset.quest || "" });
    }
    if (isCaption) {
      window.__maxCaptions = Math.max(window.__maxCaptions, document.querySelectorAll("[data-effect-caption]").length);
      const r = node.getBoundingClientRect();
      window.__captionEvents.push({
        t: performance.now(),
        text: (node.innerText || node.textContent || "").trim(),
        moment: node.dataset.moment || node.closest("[data-name]")?.dataset.name || "",
        quest: node.dataset.quest || node.closest("[data-quest]")?.dataset.quest || "",
        isDataAttr: node.hasAttribute("data-effect-caption"),
        rect: { x: r.x, y: r.y, w: r.width, h: r.height },
      });
    }
    for (const child of node.querySelectorAll?.("[data-effect-caption], .effect-words") || []) recordNode(child);
  };
  const startObserving = () => {
    if (window.__captionObserverInstalled) return;
    window.__captionObserverInstalled = true;
    new MutationObserver(records => {
      for (const rec of records) for (const node of rec.addedNodes) recordNode(node);
    }).observe(document.documentElement, { childList: true, subtree: true });
  };
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startObserving);
  } else {
    startObserving();
  }
`

function makeSeedDocs() {
  const now = Date.now()
  return {
    project: [god("Lantern", { name: "Lantern" })],
    leader: [
      leader("Sable", "Lantern", { name: "Sable", field: "pages", avatar: 2 }),
      leader("Flint", "Lantern", { name: "Flint", field: "api", avatar: 5 }),
    ],
    quest: [
      quest(1, "Lantern", "working", {
        title: "Build the beacon tower with an intentionally long title to verify mobile truncation",
        hero: "Sable",
        round: 1,
        events: [{ at: now - 30_000, what: "posted" }, { at: now - 20_000, what: "taken" }],
      }),
      quest(2, "Lantern", "judging", {
        title: "Angel review gate",
        hero: "Flint",
        round: 1,
        events: [{ at: now - 25_000, what: "posted" }, { at: now - 5_000, what: "judge" }],
      }),
      quest(3, "Lantern", "posted", {
        title: "Queued lantern signal",
        round: 1,
        events: [{ at: now - 15_000, what: "posted" }],
      }),
      quest(4, "Lantern", "asking", {
        title: "Needs owner confirmation",
        hero: "Sable",
        round: 1,
        plan: { summary: "Check layout", assumed: [], risks: [] },
        events: [{ at: now - 10_000, what: "posted" }],
      }),
      quest(5, "Lantern", "delivered", {
        title: "Shipped harbor lamp",
        hero: "Flint",
        ended: now - 120_000,
        round: 1,
        events: [{ at: now - 180_000, what: "posted" }, { at: now - 120_000, what: "delivered" }],
      }),
    ],
    task: [
      part(1, 1, "running", { title: "Raise the tower frame" }),
      part(1, 2, "waiting", { title: "Mount the signal glass" }),
      part(2, 1, "done", { title: "Wire the gate checks" }),
    ],
  }
}

async function verifyCatalogue(report: CoverageReport) {
  // The board's first live update must carry the quest title into the part caption.
  const seed = makeSeedDocs()
  const running = seed.task[0] as Task
  const owner = seed.quest.find(q => q.id === running.quest) as Quest
  const done = { ...running, state: "done" } as const
  const [moment] = taskMoments(running, done, owner, [done, seed.task[1] as Task])
  need(moment?.questTitle === owner.title, "Part completion caption is missing its quest title")

  for (const m of MOMENTS) {
    const fact = MOMENT_FACTS[m.name]
    const sampleWords = wordsFor({ name: m.name, questN: 9, questTitle: "Sample", leaderName: "Sable", level: 4, taskN: 2, count: 3 })
    if (!fact?.tells?.trim() || !sampleWords.trim()) report.moments.missing.push(m.name)
    else report.moments.foundInCatalogue++
  }
  for (const f of MOVE_FEELS) {
    const fact = MOVE_FACTS[f]
    if (!fact?.label?.trim() || !fact?.tells?.trim()) report.moveFeels.missing.push(f)
    else report.moveFeels.foundInCatalogue++
  }
  for (const mf of MOTION_FACTS) {
    if (!mf.look?.trim() || !mf.label?.trim() || !mf.tells?.trim() || !mf.where?.trim()) {
      report.motions.missing.push(mf.look || "(unnamed)")
    } else {
      report.motions.foundInCatalogue++
    }
  }
  need(report.moments.missing.length === 0, `Missing MOMENT_FACTS or wordsFor: ${report.moments.missing.join(", ")}`)
  need(report.moveFeels.missing.length === 0, `Missing MOVE_FACTS: ${report.moveFeels.missing.join(", ")}`)
  need(report.motions.missing.length === 0, `Missing MOTION_FACTS: ${report.motions.missing.join(", ")}`)
}

async function checkLayout(driver: Driver, ctx: string, mobile: boolean) {
  const layout = await driver.eval<{ wide: number; smallControls: string[]; clipped: string[] }>(`(() => {
    const root = document.querySelector(".page") || document.documentElement;
    const wide = Math.max(document.documentElement.scrollWidth - innerWidth, root.scrollWidth - root.clientWidth);
    const controls = [...document.querySelectorAll(".gchat button, .gb-actions button, .tabbar a, .tabbar button")]
      .filter(el => el.getClientRects().length > 0);
    const smallControls = ${mobile}
      ? controls.filter(el => el.getBoundingClientRect().height < 43.5).map(el => (el.textContent || el.getAttribute("aria-label") || el.className).trim().slice(0, 30))
      : [];
    const captions = [...document.querySelectorAll("[data-effect-caption], [data-motion-caption]")]
      .filter(el => el.getClientRects().length > 0 && getComputedStyle(el).visibility !== "hidden" && Number(getComputedStyle(el).opacity) > 0);
    const clipped = captions.filter(el => {
      const r = el.getBoundingClientRect();
      return r.width <= 0 || r.height <= 0 || r.right < 0 || r.left > innerWidth;
    }).map(el => el.getAttribute("data-motion-caption") || el.getAttribute("data-effect-caption") || "caption");
    return { wide, smallControls, clipped };
  })()`)
  need(layout.wide <= 1, `${ctx} scrolls sideways (${layout.wide}px)`)
  need(layout.smallControls.length === 0, `${ctx} has small tap targets: ${layout.smallControls.join(", ")}`)
  need(layout.clipped.length === 0, `${ctx} clipped captions: ${layout.clipped.join(", ")}`)
}

async function runScenario(
  driver: Driver,
  vp: (typeof VIEWPORTS)[number],
  report: CoverageReport,
) {
  const tag = `${driver.engine}-${vp.width}x${vp.height}`
  const live = await fakeLive(makeSeedDocs())
  const recorder = new FrameRecorder(tag, driver)
  try {
    await driver.setViewport(vp.width, vp.height, vp.mobile)
    await driver.goto(`${live.url}/#w/Lantern`)
    await driver.setMotion("normal")
    await driver.waitFor(`!!document.querySelector(".gchat [data-quest]")`, `${tag} quest in chat`)
    need(await driver.eval<boolean>(`document.querySelector(".gchat .chat").clientHeight > 0`),
      `${tag} chat has no visible height`)
    await Bun.sleep(300)
    await recorder.snap("chat-normal")
    await checkLayout(driver, `${tag} chat`, vp.mobile)
    await driver.setMotion("reduced")
    await Bun.sleep(200)
    need(await driver.eval<boolean>(`[...document.querySelectorAll(".gchat [data-quest]")].some(el => el.innerText.includes("#"))`),
      `${tag} reduced motion hid quest numbers in chat`)
    await recorder.snap("chat-reduced")
    await driver.setMotion("normal")

    // --- 3. Board / Quest cards ---
    await driver.goto(`${live.url}/#w/Lantern/board`)
    await driver.waitFor(`document.querySelectorAll(".gb-row").length >= 3`, `${tag} board rows`)
    await Bun.sleep(200)
    await checkLayout(driver, `${tag} board`, vp.mobile)
    await recorder.snap("board-initial")

    const progressBars = await driver.eval<number>(`document.querySelectorAll('[data-motion-caption="progress"]').length`)
    need(progressBars > 0, `${tag} board missing progress labels`)

    // Trigger live task completion & quest update to observe changed/part-done flash labels
    await driver.waitFor(`document.hasFocus() && !document.hidden &&
      !!document.querySelector('.gb-row[data-quest="q1"][data-state="working"]')`, `${tag} foreground board before live updates`)
    live.change("task", "t1-1", { state: "done" })
    await Bun.sleep(250)
    live.change("quest", "q1", { round: 2 })
    await Bun.sleep(300)
    await recorder.snap("board-live-update")

    // Trigger Angel, stuck/failure, asking, delivered/reward & level moments
    live.change("quest", "q1", { state: "judging" })
    await Bun.sleep(150)
    live.change("quest", "q3", { state: "stuck", why: "Tests timed out" })
    await Bun.sleep(150)
    live.change("quest", "q2", { state: "delivered", ended: Date.now() })
    await Bun.sleep(150)
    live.change("leader", "Sable", { level: 4 })
    await driver.waitFor(`!!document.querySelector('[data-effect-caption][data-moment][data-quest="q1"]')`, `${tag} live quest caption`)
    await Bun.sleep(900)
    await recorder.snap("board-moments-burst")

    const dock = await driver.eval<{ overlap: number; width: number; height: number; reachable: boolean }>(`(() => {
      const pane = document.querySelector(".gb-panel").getBoundingClientRect()
      const notice = document.querySelector(".effect-captions [data-effect-caption]").getBoundingClientRect()
      const button = document.querySelector(".board-caption-dismiss")
      const rect = button?.getBoundingClientRect()
      window.__firstBoardNotice = document.querySelector(".effect-captions [data-effect-caption]")
      return {
        overlap: Math.max(0, pane.bottom - notice.top),
        width: rect?.width ?? 0, height: rect?.height ?? 0,
        reachable: !!rect && button.contains(document.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2)),
      }
    })()`)
    need(dock.overlap < 1 && dock.width >= 44 && dock.height >= 44 && dock.reachable,
      `${tag} board update must clear the quest list and have a reachable close button: ${JSON.stringify(dock)}`)
    await driver.tap(".board-caption-dismiss")
    await driver.waitFor("!window.__firstBoardNotice.isConnected", `${tag} dismissed the current update`)

    // Visibility recovery: hide then show document
    await driver.eval(`(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
    })()`)
    await Bun.sleep(150)
    await driver.eval(`(() => {
      Object.defineProperty(document, "hidden", { configurable: true, value: false });
      document.dispatchEvent(new Event("visibilitychange"));
    })()`)
    await Bun.sleep(250)
    const afterVis = await driver.eval<boolean>(`!document.hidden && document.querySelectorAll(".gb-row").length >= 3`)
    if (afterVis) report.captionContract.visibilityRecovered = true
    need(afterVis, `${tag} failed visibility recovery`)

    // Collect caption telemetry on each surface.
    const telemetry = await driver.eval<{
      maxCaptions: number
      captions: { t: number; text: string; moment: string; quest: string; isDataAttr: boolean; rect: { x: number; y: number; w: number; h: number } }[]
      starts: { t: number; name: string; quest: string }[]
    }>(`({ maxCaptions: window.__maxCaptions, captions: window.__captionEvents || [], starts: window.__effectStarts || [] })`)

    const dataAttrCaptions = telemetry.captions.filter(c => c.isDataAttr)
    if (dataAttrCaptions.length > 0) report.captionContract.sawDataEffectCaption = true
    if (telemetry.captions.some(c => c.moment.length > 0)) report.captionContract.sawDataMoment = true
    if (telemetry.captions.some(c => c.quest.length > 0)) report.captionContract.sawDataQuest = true
    report.captionContract.simultaneousObserved = Math.max(report.captionContract.simultaneousObserved, telemetry.maxCaptions)
    need(telemetry.maxCaptions === 1, `${tag} expected one floating caption at a time, saw ${telemetry.maxCaptions}`)
    need(dataAttrCaptions.length > 0, tag + " missing caption telemetry")

    // --- 4. Settings -> Effects exhaustive list ---
    await driver.goto(`${live.url}/#settings/effects`)
    await driver.waitFor(`!!document.querySelector(".fx-lists")`, `${tag} settings effects page`)
    await Bun.sleep(200)
    await checkLayout(driver, `${tag} settings/effects`, vp.mobile)
    const counts = await driver.eval<{ scenes: number; moments: number; feels: number; motions: number }>(`(() => {
      const sections = [...document.querySelectorAll(".fx-lists section")]
      const rows = name => sections.find(s => s.querySelector("h2")?.textContent.trim() === name)?.querySelectorAll(".fx-row").length ?? 0
      return {
        scenes: rows("Contextual scenes"),
        moments: rows("Moments"),
        feels: rows("Answers to a tap"),
        motions: rows("What moves on the pages"),
      };
    })()`)
    need(counts.scenes === IMPACT_FACTS.length, `${tag} Settings/Effects scenes ${counts.scenes} !== ${IMPACT_FACTS.length}`)
    report.moments.foundInSettings = Math.max(report.moments.foundInSettings, counts.moments)
    report.moveFeels.foundInSettings = Math.max(report.moveFeels.foundInSettings, counts.feels)
    report.motions.foundInSettings = Math.max(report.motions.foundInSettings, counts.motions)
    need(counts.moments === MOMENTS.length, `${tag} Settings/Effects moments ${counts.moments} !== ${MOMENTS.length}`)
    need(counts.feels === MOVE_FEELS.length, `${tag} Settings/Effects feels ${counts.feels} !== ${MOVE_FEELS.length}`)
    need(counts.motions === MOTION_FACTS.length, `${tag} Settings/Effects motions ${counts.motions} !== ${MOTION_FACTS.length}`)
    await recorder.snap("settings-effects")

    const transitions = await transitionProof(driver, tag, vp.width, name =>
      recorder.snap(name ? "transition-" + name : ""))
    report.transitions.push(transitions)
    report.captionContract.replayGapMs.push(transitions.replayGapMs)
    const durations = transitions.results.flatMap(batch => batch.rows.map(row => row.ms))
    report.captionContract.minReadingDurationMs = Math.min(report.captionContract.minReadingDurationMs, ...durations)
    if (RECORD) {
      mkdirSync(OUT_DIR, { recursive: true })
      const outFile = join(OUT_DIR, `${tag}.mp4`)
      recordings.push(await recorder.encode(outFile))
    } else {
      recorder.discard()
    }
  } catch (err) {
    recorder.discard()
    throw err
  } finally {
    await live.close()
  }
}

async function main() {
  const report: CoverageReport = {
    generatedAt: new Date().toISOString(),
    recordMode: RECORD,
    engines: [],
    viewports: VIEWPORTS.map(v => `${v.width}x${v.height}`),
    moments: { expected: MOMENTS.length, foundInCatalogue: 0, foundInSettings: 0, missing: [] },
    moveFeels: { expected: MOVE_FEELS.length, foundInCatalogue: 0, foundInSettings: 0, missing: [] },
    motions: { expected: MOTION_FACTS.length, foundInCatalogue: 0, foundInSettings: 0, missing: [] },
    captionContract: {
      sawDataEffectCaption: false,
      sawDataMoment: false,
      sawDataQuest: false,
      minReadingDurationMs: Infinity,
      replayGapMs: [],
      simultaneousObserved: 0,
      offscreenVisible: true,
      visibilityRecovered: false,
    },
    transitions: [],
    frames: framesForReview,
    recordings,
    uncoveredSurfaces: [],
    failures,
  }

  await verifyCatalogue(report)

  const chromium = findChromium()
  if (!chromium) {
    throw new Error("Chromium is unavailable. Cannot run effect-caption-page.ts.")
  }
  // The cache preserved by src/proving.ts can contain only Chromium, even
  // when the worker image supplies WebKit separately in /opt/browsers.
  const caches = new Set([
    process.env.PLAYWRIGHT_BROWSERS_PATH?.trim(),
    process.env.XDG_CACHE_HOME && join(process.env.XDG_CACHE_HOME, "ms-playwright"),
    "/opt/browsers",
    "/ms-playwright",
  ])
  let webkit = findWebKit()
  for (const cache of caches) {
    if (webkit.bin) break
    if (!cache) continue
    let entries: string[]
    try { entries = readdirSync(cache) } catch { continue }
    const wrappers = entries.filter(name => name.startsWith("webkit-"))
      .map(name => join(cache, name, "pw_run.sh")).filter(path => existsSync(path))
    if (wrappers.length) webkit = findWebKit(wrappers)
  }
  // "not found" lets Ichor retry a missing tool on a project server (src/proving.ts).
  if (REQUIRE_WEBKIT && !webkit.bin) {
    throw new Error(`Runnable WebKit browser not found (required). ${webkit.why}`)
  }

  report.engines.push("chromium")

  await withPage({}, async page => {
    await page.cdp("Page.addScriptToEvaluateOnNewDocument", { source: OBSERVER_SCRIPT })
    const driver = wrapChromium(page)
    for (const vp of VIEWPORTS) {
      await runScenario(driver, vp, report)
    }
  })

  if (!webkit.bin) {
    console.log(`SKIP WebKit in fast mode: ${webkit.why}`)
  } else {
    report.engines.push("webkit")
    const browser = await WebKitBrowser.launch(webkit.bin)
    try {
      for (const vp of VIEWPORTS) {
        const handle = await browser.newPage({ active: true })
        try {
          const driver = wrapWebKit(handle)
          await runScenario(driver, vp, report)
        } finally {
          await handle.close()
        }
      }
    } finally {
      await browser.close()
    }
  }

  if (RECORD) {
    for (const engine of ["chromium", "webkit"]) for (const width of [360, 390, 1440]) {
      const run = report.transitions.find(t => t.tag.startsWith(engine + "-" + width + "x"))
      need(run, "Missing transition coverage for " + engine + " " + width)
      const stem = join(OUT_DIR, run.tag)
      need(recordings.some(file => (file === stem + ".mp4" || file === stem + ".webm") && statSync(file).size >= 1024),
        "Missing recording " + stem)
      need(framesForReview.filter(file => file.startsWith(stem + "-transition-") && statSync(file).size > 0).length >= 10,
        "Missing transition frames " + stem)
    }
    need(recordings.length === 6, `Expected 6 playable recordings (Chromium + WebKit x 360/390/1440), got ${recordings.length}`)
  }

  report.uncoveredSurfaces = [...uncoveredSurfaces]
  mkdirSync(OUT_DIR, { recursive: true })
  const reportPath = join(OUT_DIR, "coverage-report.json")
  writeFileSync(reportPath, JSON.stringify(report, null, 2) + "\n", "utf8")

  console.log(`Effect captions: ${checks} checks passed across [${report.engines.join(", ")}] at [${report.viewports.join(", ")}].`)
  console.log(`Catalogue: MOMENTS ${report.moments.foundInSettings}/${report.moments.expected}, MOVE_FEELS ${report.moveFeels.foundInSettings}/${report.moveFeels.expected}, MOTION_FACTS ${report.motions.foundInSettings}/${report.motions.expected}.`)
  for (const run of report.transitions) for (const { scenario, rows } of run.results) {
    console.log(run.tag, scenario, rows.map(r => r.label + " " + Math.round(r.ms) + "ms " + r.contrast.toFixed(1) + ":1").join(", "))
  }
  console.log(`Report: ${reportPath}`)
  for (const r of recordings) console.log(`Recording: ${r}`)
  if (report.uncoveredSurfaces.length > 0) {
    console.log(`Uncovered surfaces (${report.uncoveredSurfaces.length}):`)
    for (const s of report.uncoveredSurfaces) console.log(`  - ${s}`)
  }
}

main().catch(err => {
  console.error(err)
  process.exit(1)
})
