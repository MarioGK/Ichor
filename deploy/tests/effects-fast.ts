/**
 * Effects cost nothing one feels: 60 quests on a phone with a processor four times slower: what the page has to do for one frame fits into 16.7 ms.
 * Measured while missed deliveries replay, while a moment plays on a card, during foreground delivery, and while board filters switch.
 * The stage with its pictures is not part of the first page, and nothing runs once all is over, or while the page is hidden.
 *
 * Repeatable comparison mode:
 *   bun deploy/tests/effects-fast.ts --compare --require-browser [--samples=3]
 * Runs the same scripted 60-quest workloads at phone (390x844) and desktop (1440x900) widths for at least three samples each,
 * reporting medians for script, style and layout cost per frame, actual frame intervals and long frames (>50 ms),
 * with simulated 4x phone CPU cost explicitly separated from native browser observations.
 * Portable to pre-change checkouts: relies only on fake-live.ts, page-kit.ts, pace.ts and stable board/effect DOM selectors.
 */
import { fakeLive, god, leader, part, quest } from "../fake-live.ts"
import { findChromium, withPage, type Page } from "../page-kit.ts"
import { within } from "../pace.ts"

const BUDGET_MS = 16.7
const LONG_FRAME_MS = 50
const SIMULATED_PHONE_CPU_FACTOR = 4
const MIN_COMPARE_SAMPLES = 3
const MAX_SAMPLES_PER_SESSION = 4

export type PerformanceSnapshot = {
  scriptMs: number
  styleMs: number
  layoutMs: number
}

export type IntervalSummary = {
  frames: number
  intervalsMs: number[]
  medianFrameIntervalMs: number
  maxFrameIntervalMs: number
  longFrames: number
}

export type RawSample = {
  scriptPerFrameMs: number
  stylePerFrameMs: number
  layoutPerFrameMs: number
  nativeWorkPerFrameMs: number
  simulatedPhoneWorkPerFrameMs: number
  frames: number
  intervalsMs: number[]
  medianFrameIntervalMs: number
  maxFrameIntervalMs: number
  longFrames: number
}

export type WorkloadSummary = {
  samples: number
  native: {
    scriptPerFrameMs: number
    stylePerFrameMs: number
    layoutPerFrameMs: number
    workPerFrameMs: number
    medianFrameIntervalMs: number
    maxFrameIntervalMs: number
    longFrames: number
    frames: number
  }
  simulated4xPhone: {
    scriptPerFrameMs: number
    stylePerFrameMs: number
    layoutPerFrameMs: number
    workPerFrameMs: number
  }
}

export type CliOptions = {
  compare: boolean
  requireBrowser: boolean
  samples: number
}

type WorkloadKey = "return" | "progress" | "delivery" | "interaction"
type ViewportSpec = {
  name: "phone" | "desktop"
  width: number
  height: number
  scale: number
  mobile: boolean
  touch: boolean
}

const VIEWPORTS: Record<ViewportSpec["name"], ViewportSpec> = {
  phone: { name: "phone", width: 390, height: 844, scale: 2, mobile: true, touch: true },
  desktop: { name: "desktop", width: 1440, height: 900, scale: 1, mobile: false, touch: false },
}

const WORKLOAD_LABELS: Record<WorkloadKey, string> = {
  return: "60-quest return",
  progress: "part fills on card",
  delivery: "foreground delivery",
  interaction: "board filter interaction",
}

const WORKLOAD_ORDER: readonly WorkloadKey[] = ["return", "progress", "delivery", "interaction"]

let passed = 0
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
  passed++
}

function round1(n: number): number {
  return Math.round(n * 10) / 10
}

export function median(values: readonly number[]): number {
  if (values.length === 0) throw new Error("Cannot compute median of an empty sample list.")
  for (const v of values) {
    if (!Number.isFinite(v)) throw new Error(`Non-finite sample value: ${String(v)}`)
  }
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2
}

export function summarizeIntervals(timestampsMs: readonly number[], longFrameMs = LONG_FRAME_MS): IntervalSummary {
  if (timestampsMs.length < 2) {
    throw new Error(`Insufficient animation frames captured: got ${timestampsMs.length}, need at least 2.`)
  }
  const intervalsMs: number[] = []
  for (let i = 1; i < timestampsMs.length; i++) {
    const dt = timestampsMs[i]! - timestampsMs[i - 1]!
    if (!Number.isFinite(dt) || dt < 0) throw new Error(`Invalid frame interval: ${String(dt)}`)
    intervalsMs.push(dt)
  }
  const longFrames = intervalsMs.filter(dt => dt > longFrameMs).length
  return {
    frames: timestampsMs.length,
    intervalsMs,
    medianFrameIntervalMs: round1(median(intervalsMs)),
    maxFrameIntervalMs: round1(Math.max(...intervalsMs)),
    longFrames,
  }
}

export function buildSample(
  before: PerformanceSnapshot,
  after: PerformanceSnapshot,
  timestampsMs: readonly number[],
  cpuFactor = SIMULATED_PHONE_CPU_FACTOR,
): RawSample {
  const iv = summarizeIntervals(timestampsMs)
  const frames = Math.max(1, iv.frames)
  const scriptPerFrameMs = Math.max(0, after.scriptMs - before.scriptMs) / frames
  const stylePerFrameMs = Math.max(0, after.styleMs - before.styleMs) / frames
  const layoutPerFrameMs = Math.max(0, after.layoutMs - before.layoutMs) / frames
  const nativeWorkPerFrameMs = scriptPerFrameMs + stylePerFrameMs + layoutPerFrameMs
  const simulatedPhoneWorkPerFrameMs = nativeWorkPerFrameMs * cpuFactor
  return {
    scriptPerFrameMs,
    stylePerFrameMs,
    layoutPerFrameMs,
    nativeWorkPerFrameMs,
    simulatedPhoneWorkPerFrameMs,
    frames: iv.frames,
    intervalsMs: iv.intervalsMs,
    medianFrameIntervalMs: iv.medianFrameIntervalMs,
    maxFrameIntervalMs: iv.maxFrameIntervalMs,
    longFrames: iv.longFrames,
  }
}

export function summarizeSamples(samples: readonly RawSample[], minSamples = 1): WorkloadSummary {
  if (samples.length < minSamples) {
    throw new Error(`Insufficient samples: got ${samples.length}, require at least ${minSamples}.`)
  }
  return {
    samples: samples.length,
    native: {
      scriptPerFrameMs: round1(median(samples.map(s => s.scriptPerFrameMs))),
      stylePerFrameMs: round1(median(samples.map(s => s.stylePerFrameMs))),
      layoutPerFrameMs: round1(median(samples.map(s => s.layoutPerFrameMs))),
      workPerFrameMs: round1(median(samples.map(s => s.nativeWorkPerFrameMs))),
      medianFrameIntervalMs: round1(median(samples.map(s => s.medianFrameIntervalMs))),
      maxFrameIntervalMs: round1(median(samples.map(s => s.maxFrameIntervalMs))),
      longFrames: round1(median(samples.map(s => s.longFrames))),
      frames: Math.round(median(samples.map(s => s.frames))),
    },
    simulated4xPhone: {
      scriptPerFrameMs: round1(median(samples.map(s => s.scriptPerFrameMs * SIMULATED_PHONE_CPU_FACTOR))),
      stylePerFrameMs: round1(median(samples.map(s => s.stylePerFrameMs * SIMULATED_PHONE_CPU_FACTOR))),
      layoutPerFrameMs: round1(median(samples.map(s => s.layoutPerFrameMs * SIMULATED_PHONE_CPU_FACTOR))),
      workPerFrameMs: round1(median(samples.map(s => s.simulatedPhoneWorkPerFrameMs))),
    },
  }
}

export function parseCli(argv: readonly string[]): CliOptions {
  const compare = argv.includes("--compare")
  const requireBrowser = argv.includes("--require-browser") || compare
  const samplesArg = argv.find(a => a.startsWith("--samples="))
  let samples = compare ? MIN_COMPARE_SAMPLES : 1
  if (samplesArg) {
    const raw = samplesArg.slice("--samples=".length)
    const parsed = Number(raw)
    if (!Number.isInteger(parsed) || parsed < 1) {
      throw new Error(`Invalid --samples value "${raw}": expected a positive integer.`)
    }
    samples = parsed
  }
  if (compare && samples < MIN_COMPARE_SAMPLES) {
    throw new Error(`--compare requires at least ${MIN_COMPARE_SAMPLES} samples per workload (got ${samples}).`)
  }
  return { compare, requireBrowser, samples }
}

function expectThrows(fn: () => unknown, pattern: RegExp, what: string) {
  let failed = false
  try {
    fn()
  } catch (err) {
    failed = pattern.test(err instanceof Error ? err.message : String(err))
  }
  need(failed, what)
}

/** Deterministic focused check of metric aggregation and CLI validation (runs without a browser). */
function verifyMetricAggregation() {
  need(median([9, 1, 5]) === 5, "median handles odd unsorted arrays")
  need(median([10, 2, 8, 4]) === 6, "median handles even unsorted arrays")
  need(median([3.5]) === 3.5, "median handles single-element arrays")
  expectThrows(() => median([]), /empty/i, "median rejects empty sample list")

  const iv = summarizeIntervals([0, 16, 32, 92, 108, 170])
  need(iv.frames === 6, `expected 6 frames, got ${iv.frames}`)
  need(iv.medianFrameIntervalMs === 16, `expected median interval 16 ms, got ${iv.medianFrameIntervalMs}`)
  need(iv.maxFrameIntervalMs === 62, `expected max interval 62 ms, got ${iv.maxFrameIntervalMs}`)
  need(iv.longFrames === 2, `expected 2 long frames (>50 ms), got ${iv.longFrames}`)
  expectThrows(() => summarizeIntervals([0]), /Insufficient animation frames/i, "summarizeIntervals rejects < 2 frames")

  const s1 = buildSample({ scriptMs: 0, styleMs: 0, layoutMs: 0 }, { scriptMs: 6, styleMs: 3, layoutMs: 1.5 }, [0, 16, 32, 48, 64, 80])
  const s2 = buildSample({ scriptMs: 10, styleMs: 5, layoutMs: 2 }, { scriptMs: 22, styleMs: 11, layoutMs: 5 }, [0, 16, 32, 92, 108, 124])
  const s3 = buildSample({ scriptMs: 0, styleMs: 0, layoutMs: 0 }, { scriptMs: 18, styleMs: 9, layoutMs: 6 }, [0, 18, 36, 54, 72, 90])
  const agg = summarizeSamples([s1, s2, s3], MIN_COMPARE_SAMPLES)

  // Native per-frame medians across [1, 2, 3] script, [0.5, 1, 1.5] style, [0.25, 0.5, 1] layout
  need(agg.samples === 3, `expected 3 samples, got ${agg.samples}`)
  need(agg.native.scriptPerFrameMs === 2, `expected native script 2 ms/f, got ${agg.native.scriptPerFrameMs}`)
  need(agg.native.stylePerFrameMs === 1, `expected native style 1 ms/f, got ${agg.native.stylePerFrameMs}`)
  need(agg.native.layoutPerFrameMs === 0.5, `expected native layout 0.5 ms/f, got ${agg.native.layoutPerFrameMs}`)
  need(agg.native.workPerFrameMs === 3.5, `expected native total 3.5 ms/f, got ${agg.native.workPerFrameMs}`)
  need(agg.native.medianFrameIntervalMs === 16, `expected median frame interval 16 ms, got ${agg.native.medianFrameIntervalMs}`)
  need(agg.native.maxFrameIntervalMs === 18, `expected median max frame interval 18 ms, got ${agg.native.maxFrameIntervalMs}`)
  need(agg.native.longFrames === 0, `expected median long frames 0, got ${agg.native.longFrames}`)

  // Simulated 4x phone CPU cost is explicitly separated from native browser observations
  need(agg.simulated4xPhone.scriptPerFrameMs === 8, `expected 4x script 8 ms/f, got ${agg.simulated4xPhone.scriptPerFrameMs}`)
  need(agg.simulated4xPhone.stylePerFrameMs === 4, `expected 4x style 4 ms/f, got ${agg.simulated4xPhone.stylePerFrameMs}`)
  need(agg.simulated4xPhone.layoutPerFrameMs === 2, `expected 4x layout 2 ms/f, got ${agg.simulated4xPhone.layoutPerFrameMs}`)
  need(agg.simulated4xPhone.workPerFrameMs === 14, `expected 4x total 14 ms/f, got ${agg.simulated4xPhone.workPerFrameMs}`)

  expectThrows(() => summarizeSamples([s1, s2], MIN_COMPARE_SAMPLES), /Insufficient samples/i, "summarizeSamples rejects insufficient samples")
  const cmp = parseCli(["--compare"])
  need(cmp.compare && cmp.requireBrowser && cmp.samples === MIN_COMPARE_SAMPLES, "parseCli defaults --compare to required browser and 3 samples")
  expectThrows(() => parseCli(["--compare", "--samples=2"]), /at least 3/i, "parseCli rejects --compare with < 3 samples")
  const def = parseCli([])
  need(!def.compare && !def.requireBrowser && def.samples === 1, "parseCli defaults to standard single-run mode")
}

function makeBoardFixture() {
  const now = Date.now(), h = 3600e3
  return fakeLive({
    user: [{ id: "me", name: "Olive", email: "", role: "owner", at: 1, feast: now - 60_000 }],
    project: [god("Lantern"), god("Harbor")],
    leader: [leader("Sable", "Lantern")],
    quest: Array.from({ length: 60 }, (_, i) => quest(i + 1, "Lantern", i < 14 ? "asking" : i < 34 ? "working" : "delivered", {
      hero: "Sable",
      round: 2,
      title: `A quest with a longer name, number ${i + 1}`,
      ...(i >= 34 ? { ended: now - (i < 44 ? .5 : 3) * h } : {}),
      ...(i < 14 ? { plan: { summary: "s", tests: [], risks: [], assumed: [] }, events: [{ at: now - h, what: "planned" }] } : {}),
    })),
    task: Array.from({ length: 20 }, (_, i) => [part(i + 15, 1, "done"), part(i + 15, 2, "running"), part(i + 15, 3, "waiting")]).flat(),
  })
}

async function readMetrics(page: Page): Promise<PerformanceSnapshot> {
  const all = (await page.cdp("Performance.getMetrics")).metrics as { name: string; value: number }[]
  const pick = (name: string) => {
    const metric = all.find(m => m.name === name)
    if (!metric) throw new Error(`Missing CDP performance metric: ${name}`)
    return metric.value * 1000
  }
  return {
    scriptMs: pick("ScriptDuration"),
    styleMs: pick("RecalcStyleDuration"),
    layoutMs: pick("LayoutDuration"),
  }
}

/** Captures 900 ms of real requestAnimationFrame timestamps and CDP script/style/layout time. */
async function captureWindow(page: Page, during?: () => Promise<void>): Promise<RawSample> {
  const before = await readMetrics(page)
  await page.eval(`(() => {
    window.__capture = new Promise(done => {
      const ts = []
      const f = now => {
        ts.push(now)
        if (now - ts[0] < 900) requestAnimationFrame(f)
        else done(ts)
      }
      requestAnimationFrame(f)
    })
    return true
  })()`)
  if (during) await during()
  const timestamps = await page.eval<number[]>(`window.__capture`)
  const after = await readMetrics(page)
  return buildSample(before, after, timestamps)
}

function formatSummaryLine(vp: ViewportSpec, key: WorkloadKey, s: WorkloadSummary): string {
  const native = `native script=${s.native.scriptPerFrameMs}ms style=${s.native.stylePerFrameMs}ms layout=${s.native.layoutPerFrameMs}ms total=${s.native.workPerFrameMs}ms/f interval=${s.native.medianFrameIntervalMs}ms (max ${s.native.maxFrameIntervalMs}ms) long(>${LONG_FRAME_MS}ms)=${s.native.longFrames} frames=${s.native.frames}`
  const sim = `simulated_4x_phone script=${s.simulated4xPhone.scriptPerFrameMs}ms style=${s.simulated4xPhone.stylePerFrameMs}ms layout=${s.simulated4xPhone.layoutPerFrameMs}ms total=${s.simulated4xPhone.workPerFrameMs}ms/f`
  return `[${vp.name} ${vp.width}x${vp.height}] ${WORKLOAD_LABELS[key]} (n=${s.samples}): ${native} | ${sim}`
}

async function runBatch(
  vp: ViewportSpec,
  batchSamples: number,
  verifyInitial: boolean,
  collect: (key: WorkloadKey, sample: RawSample) => void,
  mode: "standard" | "compare",
) {
  const live = await makeBoardFixture()
  try {
    await withPage({}, async page => {
      const wait = page.waitFor.bind(page)
      page.waitFor = ((x, o) => wait(x, { timeout: 40_000, interval: 25, ...o })) as Page["waitFor"]
      await page.cdp("Emulation.setFocusEmulationEnabled", { enabled: true })
      await page.setViewport({ width: vp.width, height: vp.height, scale: vp.scale, mobile: vp.mobile, touch: vp.touch })
      await page.cdp("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "no-preference" }] })
      await page.goto(`${live.url}/#w/Lantern/board`)
      await page.waitFor(`document.querySelectorAll(".gb-row").length > 20`, { label: `${vp.name} board` })

      if (verifyInitial) {
        const first = await page.eval<string>(`performance.getEntriesByType("resource").filter(r => r.name.endsWith(".js") && r.initiatorType === "script").map(r => r.name).join()`)
        const text = await Promise.all(first.split(",").filter(Boolean).map(u => fetch(u).then(r => r.text())))
        need(text.length > 0 && !text.some(t => t.includes("Quest effect failed")), "The stage comes with the first page.")
        const blinks = await page.eval<number>(`Math.max(0, ...Object.values(Object.groupBy(document.getAnimations().filter(a => a.effect?.getComputedTiming().iterations === Infinity && a.effect.target?.closest("[data-quest]")), a => a.effect.target.closest("[data-quest]").dataset.quest)).map(l => l.length))`)
        need(blinks <= 1, `${blinks} things blink at once on one quest. One sign of life is enough.`)
      }

      // Processor time of the page itself for script, style and layout, without waiting for a full server.
      // Painting is left out: here the processor paints, on a phone the graphics chip. A slow phone needs four times as much.
      await page.cdp("Performance.enable", { timeDomain: "threadTicks" })
      await page.eval(`window.__away = false; Object.defineProperty(document, "hidden", { configurable: true, get: () => window.__away })`)
      const away = (is: boolean) => page.eval(`window.__away = ${is}; document.dispatchEvent(new Event("visibilitychange"))`)

      let nextReturn = 34
      let nextProgress = 15
      let nextDelivery = 19
      // An ordinary delivery paints a local reaction. A confirmed release or
      // progress impact owns the full stage. Measure the requested card only.
      const painted = (name: string, n: number) => {
        const id = `[data-name="${name}"][data-quest-id="q${n}"]`
        return `document.querySelector('#effect${id} canvas, canvas.quest-reaction-overlay${id}:not([data-reaction-notice])')?.width`
      }
      const active = ".back-lights, .effect-scene, #effect, .quest-reaction-overlay"
      const clear = `!document.querySelector("${active}")`
      const settled = `!document.querySelector("${active}, .tap-answer")`

      const runReturnOnce = async (): Promise<RawSample> => {
        await page.waitFor(clear, { label: "clear before return" })
        const before = await page.eval<number>("window.__ichorEffects.met().moments.delivered?.seen ?? 0")
        const returning = [nextReturn--, nextReturn--, nextReturn--]
        await away(true)
        for (const q of returning) {
          live.change("quest", `q${q}`, { state: "delivered", ended: Date.now() })
        }
        await Bun.sleep(1500)
        need(await page.eval(clear), "Something plays while nobody looks.")
        await page.eval(`document.querySelector('.gb-win-item')?.scrollIntoView({ block: "start" })`)
        await away(false)
        // The original revision used return lights for the same three hidden deliveries.
        const first = await page.waitFor<string>(`${painted("delivered", returning[0]!)}
          ? "replay" : ${mode === "compare"} && document.querySelectorAll(".back-light").length >= 2 && "lights"`, { label: "first replay" })
        // The board draws what is new once, with or without effects.
        await Bun.sleep(300)
        const sample = await captureWindow(page)
        if (first === "replay") await page.waitFor(`window.__ichorEffects.met().moments.delivered?.seen === ${before + 3}`, { label: "third replay" })
        await page.waitFor(clear, { label: "the end of replay" })
        if (first === "replay") {
          need(await page.eval(`window.__ichorEffects.met().moments.delivered.seen === ${before + 3}`), "Each missed delivery must play once.")
          const ids = await page.eval<string[]>(`window.__ichorEffects.status().played.slice(-3).map(p => p.questId)`)
          need(ids.join() === returning.map(n => "q" + n).join(), "Wrong replay order: " + ids.join())
        }
        return sample
      }

      const runProgressOnce = async (): Promise<RawSample> => {
        await page.waitFor(clear, { label: "a free stage" })
        const q = nextProgress++
        await page.eval(`document.querySelector('.gb-row[data-quest="q${q}"]')?.scrollIntoView({ block: "center" })`)
        live.change("task", `t${q}-2`, { state: "done" })
        await page.waitFor(painted("vein", q), { label: "the vein" })
        const percent = `document.querySelector('.gb-row[data-quest="q${q}"] .gb-row-percent')`
        await page.eval(`window.__percentNode = ${percent}.firstChild; true`)
        await Bun.sleep(300)
        const sample = await captureWindow(page)
        await page.waitFor(clear, { label: "end of the vein" })
        need(await page.eval(`!!window.__percentNode && ${percent}.firstChild === window.__percentNode`),
          "The count replaced the board's progress text node, so later live changes cannot update it.")
        return sample
      }

      const runDeliveryOnce = async (): Promise<RawSample> => {
        await page.waitFor(clear, { label: "a free stage" })
        const q = nextDelivery++
        await page.eval(`document.querySelector('.gb-row[data-quest="q${q}"]')?.scrollIntoView({ block: "center" })`)
        live.change("quest", `q${q}`, { state: "delivered", ended: Date.now() })
        const tile = `document.querySelector('.gb-win-item[data-quest="q${q}"]')`
        await page.waitFor(`!!${tile}`, { label: "delivery tile" })
        await page.eval(`${tile}.scrollIntoView({ block: "nearest", behavior: "instant" })`)
        await page.waitFor(painted("delivered", q), { label: "foreground delivery" })
        await Bun.sleep(300)
        const sample = await captureWindow(page)
        await page.waitFor(clear, { label: "end of delivery" })
        return sample
      }

      const clickFilter = (group: string) =>
        page.eval(`(() => {
          const btn = document.querySelector('.gb-ftab[data-group="${group}"]')
          if (!btn) throw new Error('Missing board filter button: ${group}')
          btn.click()
        })()`)

      const runInteractionOnce = async (): Promise<RawSample> => {
        await page.waitFor(settled, { label: "clear before interaction" })
        await page.eval(`document.querySelector(".gb-head")?.scrollIntoView({ block: "start" })`)
        await Bun.sleep(100)
        const sample = await captureWindow(page, async () => {
          await clickFilter("run")
          await Bun.sleep(180)
          await clickFilter("you")
          await Bun.sleep(180)
          await clickFilter("all")
          await Bun.sleep(120)
        })
        await page.waitFor(`!document.querySelector(".tap-answer")`, { label: "end of tap answers" })
        return sample
      }

      const runners: Record<WorkloadKey, () => Promise<RawSample>> = {
        return: runReturnOnce,
        progress: runProgressOnce,
        delivery: runDeliveryOnce,
        interaction: runInteractionOnce,
      }

      if (mode === "standard") {
        for (const key of WORKLOAD_ORDER) {
          let lastSample: RawSample | undefined
          await within(WORKLOAD_LABELS[key], BUDGET_MS, async () => {
            lastSample = await runners[key]()
            return round1(lastSample.simulatedPhoneWorkPerFrameMs)
          }, { tries: 4, maxMs: 60_000 })
          collect(key, lastSample!)
          passed++
        }
      } else {
        for (let i = 0; i < batchSamples; i++) {
          for (const key of WORKLOAD_ORDER) {
            const sample = await runners[key]()
            collect(key, sample)
          }
        }
      }

      // Over is over: no picture, no light, no answer is left behind.
      await page.waitFor(settled, { label: "the end of it all" })
      await page.eval(`window.__n = 0; { const r = window.requestAnimationFrame; window.requestAnimationFrame = f => { window.__n++; return r(f) } }`)
      await Bun.sleep(1500)
      const left = await page.eval<number>(`window.__n`)
      need(left < 5, `After the effects something still draws (${vp.name}): ${left} frames in 1.5 s.`)
    })
  } finally {
    live.close()
  }
}

async function runViewport(vp: ViewportSpec, samples: number, mode: "standard" | "compare"): Promise<Record<WorkloadKey, WorkloadSummary>> {
  const bucket: Record<WorkloadKey, RawSample[]> = {
    return: [],
    progress: [],
    delivery: [],
    interaction: [],
  }
  const total = mode === "standard" ? 1 : samples
  let remaining = total
  let firstBatch = true
  while (remaining > 0) {
    const take = Math.min(remaining, MAX_SAMPLES_PER_SESSION)
    await runBatch(vp, take, firstBatch, (key, sample) => bucket[key].push(sample), mode)
    remaining -= take
    firstBatch = false
  }
  const minRequired = mode === "compare" ? samples : 1
  const summaries = {} as Record<WorkloadKey, WorkloadSummary>
  for (const key of WORKLOAD_ORDER) {
    summaries[key] = summarizeSamples(bucket[key], minRequired)
  }
  return summaries
}

async function main() {
  verifyMetricAggregation()
  const cli = parseCli(process.argv.slice(2))

  if (!findChromium()) {
    if (cli.requireBrowser) {
      throw new Error("Effects benchmark requires headless Chromium (--compare / --require-browser), but no browser was found.")
    }
    console.log(`Effects: no browser here, skipped browser run (${passed} aggregation checks passed).`)
    process.exit(0)
  }

  if (!cli.compare) {
    const phone = await runViewport(VIEWPORTS.phone, 1, "standard")
    for (const key of WORKLOAD_ORDER) {
      console.log(formatSummaryLine(VIEWPORTS.phone, key, phone[key]))
    }
    console.log(`Effects are fast: ${passed} checks passed.`)
    return
  }

  const report: Record<ViewportSpec["name"], Record<WorkloadKey, WorkloadSummary>> = {
    phone: await runViewport(VIEWPORTS.phone, cli.samples, "compare"),
    desktop: await runViewport(VIEWPORTS.desktop, cli.samples, "compare"),
  }

  for (const vp of [VIEWPORTS.phone, VIEWPORTS.desktop]) {
    for (const key of WORKLOAD_ORDER) {
      const summary = report[vp.name][key]
      console.log(formatSummaryLine(vp, key, summary))
      need(summary.samples >= cli.samples, `${vp.name} ${key}: insufficient samples (${summary.samples} < ${cli.samples}).`)
      if (vp.name === "phone") {
        need(
          summary.simulated4xPhone.workPerFrameMs <= BUDGET_MS,
          `${vp.name} ${WORKLOAD_LABELS[key]}: simulated 4x phone CPU median ${summary.simulated4xPhone.workPerFrameMs} ms/frame exceeds ${BUDGET_MS} ms budget.`,
        )
      } else {
        need(
          summary.native.workPerFrameMs <= BUDGET_MS,
          `${vp.name} ${WORKLOAD_LABELS[key]}: native work median ${summary.native.workPerFrameMs} ms/frame exceeds ${BUDGET_MS} ms budget.`,
        )
      }
    }
  }

  console.log(`COMPARE_JSON ${JSON.stringify({ samples: cli.samples, budgetMs: BUDGET_MS, longFrameMs: LONG_FRAME_MS, simulatedPhoneCpuFactor: SIMULATED_PHONE_CPU_FACTOR, viewports: report })}`)
  console.log(`Effects comparison passed: ${passed} checks passed (${cli.samples} samples per workload at phone and desktop widths).`)
}

if (import.meta.main) {
  await main()
}
