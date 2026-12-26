import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Quest, Server, Task } from "../src/types.ts"
import type { PageHandle, PhoneFault, RunningIchor } from "./phone.ts"

const server = "phone-work"
const sentence = "This one first: move a waiting quest to the front"
const labels = { test: "Quest 57: " + sentence, sentence, word: "W".repeat(85), save: "Save" }

// A separate worker keeps all four rows within the six shown before "more".
export function seedServerWork(put: (kind: string, doc: Server | Quest | Task) => void, now: number) {
  const at = now - 120_000
  put("server", { id: server, on: true, ssh: "builder@phone.invalid",
    load: { at: now, online: true, cores: 4, load1: 1, freeGb: 6, totalGb: 8 } })
  const common = { project: "harbor", at, round: 1, title: sentence, goal: sentence }
  put("quest", { ...common, id: "phone-test", n: 57, state: "judging", events: [{ what: "step", step: "test", server, at }] })
  put("quest", { ...common, id: "phone-build", n: 58, state: "working" })
  for (const [i, title] of [sentence, labels.word, labels.save].entries()) {
    const id = "phone-builder-" + i
    put("task", { id, quest: "phone-build", n: i + 1, title, brief: title, role: "builder", after: [], tries: 1,
      state: "running", run: { server, started: at, thread: id, link: "https://t3.example.invalid/" + id, model: "atelier/spark" } })
  }
}

// The child's real sampler subtracts 1,600,000,000 reclaimable bytes, leaving 392,294,400 fixed.
export function betaCgroup(home: string) {
  const dir = join(home, "phone-cgroup")
  mkdirSync(dir, { recursive: true })
  for (const [name, value] of Object.entries({
    "cpu.max": "400000 100000",
    "cpu.stat": "usage_usec 10000000",
    "memory.max": "2147483648",
    "memory.current": "1992294400",
    "memory.stat": "active_file 700000000\ninactive_file 800000000\nslab_reclaimable 100000000",
  })) writeFileSync(join(dir, name), value + "\n")
  return dir
}

type Measurements = { lines: Record<string, number>; beta: string; failures: string[] }
export type ServerCheck = Measurements & { engine: PageHandle["engine"]; width: number; safeArea: boolean }

// Sent to both engines with toString(). WebKit's eval returns values synchronously.
function measure(worker: string, expected: typeof labels, width: number): Measurements {
  const failures: string[] = []
  const lines: Record<string, number> = {}
  const phone = width < 760
  const machines = [...document.querySelectorAll<HTMLElement>(".sv-machines .sv-machine")]
  const name = (el: Element) => el.querySelector(".sv-mname")?.textContent?.trim()
  const card = machines.find(el => name(el) === worker)
  const own = machines.find(el => el.matches(".sv-own[data-own=true]"))
  const rows = [...(card?.querySelectorAll<HTMLButtonElement>("button.sv-m-agent") ?? [])]
  const labelOf = (row: Element) => row.querySelector<HTMLElement>(".sv-m-agent-does")
  const save = rows.find(row => labelOf(row)?.textContent === expected.save)
  const unit = save && labelOf(save)?.getBoundingClientRect().height
  const box = (el: Element) => el.getBoundingClientRect()

  function visible(el: HTMLElement, key: string) {
    const r = box(el)
    if (!r.width || !r.height || r.left < -0.5 || r.right > innerWidth + 0.5 || r.top < -0.5 || r.bottom > innerHeight + 0.5)
      failures.push(key + " clipped or outside viewport")
    for (let p: HTMLElement | null = el; p; p = p.parentElement) {
      const style = getComputedStyle(p)
      if (style.visibility !== "visible" || Number(style.opacity) === 0) {
        failures.push(key + " hidden")
        break
      }
    }
    const x = r.left + r.width / 2, y = r.top + r.height / 2
    for (const [cx, cy] of [[x, y], [r.left + 2, r.top + 2], [r.right - 2, r.bottom - 2]] as const) {
      if (!el.contains(document.elementFromPoint(cx, cy))) {
        failures.push(key + " covered or clipped")
        break
      }
    }
    return r
  }

  function fits(el: Element, key: string) {
    if (el.scrollWidth > el.clientWidth + 1) failures.push(key + " horizontal overflow " + el.scrollWidth + "/" + el.clientWidth)
  }

  for (const el of document.querySelectorAll("html, body, .sv-page, .sv-body, .sv-machines, .sv-machine, .sv-m-agents, .sv-m-agent, .sv-m-agent-body, .sv-m-agent-time, .sv-own .gk-meter, .sv-own .gk-meter-head"))
    fits(el, el.className || el.tagName)
  if (document.documentElement.scrollWidth > width) failures.push("document wider than " + width)
  if (!unit || !save) failures.push("missing visible Save reference")
  else {
    const range = document.createRange()
    range.selectNodeContents(labelOf(save)!)
    if (range.getClientRects().length !== 1) failures.push("Save must occupy one line")
  }
  const actions = card?.querySelectorAll<HTMLButtonElement>(".sv-m-actions button")
  if (!actions?.length) failures.push("missing worker controls")
  for (const action of actions ?? []) {
    action.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" })
    const r = visible(action, action.textContent ?? "worker control")
    if (action.disabled || (phone && (r.height < 44 || r.width < 44))) failures.push("unusable worker control")
  }
  for (const [key, text] of Object.entries(expected)) {
    const row = rows.find(r => labelOf(r)?.textContent === text)
    const label = row && labelOf(row)
    const time = row?.querySelector<HTMLElement>(".sv-m-agent-time")
    const who = row?.querySelector<HTMLElement>(".sv-m-agent-who")
    if (!row || !label || !time || !who || !who.textContent?.startsWith(key === "test" ? "Test ·" : "Builder ·")) {
      failures.push("missing " + key + " work row or time")
      continue
    }
    row.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" })
    const r = visible(row, key), l = visible(label, key + " label"), t = visible(time, key + " time")
    if (row.disabled || (phone && (r.height < 44 || r.width < 44))) failures.push(key + " unusable target")
    if (!/\d+[smhd]/.test(time.textContent ?? "") || t.height < parseFloat(getComputedStyle(time).fontSize) - 1)
      failures.push(key + " missing or clipped elapsed time")
    if (l.left < r.left || l.right > t.left || l.top < box(who).bottom || l.bottom > r.bottom ||
        t.right > r.right || t.top < r.top || t.bottom > r.bottom) failures.push(key + " row overlap or clipping")
    // Desktop intentionally ellipsizes long labels. Phones clamp them vertically.
    if (phone || key === "save") fits(label, key)
    else if (label.scrollWidth > label.clientWidth && getComputedStyle(label).textOverflow !== "ellipsis")
      failures.push(key + " missing desktop ellipsis")
    const want = phone && key !== "save" ? 2 : 1
    if (unit) lines[key] = Math.round(l.height / unit)
    if (!unit || Math.abs(l.height - unit * want) >= 1) failures.push(key + " expected " + want + " lines, heights " + l.height + "/" + unit)
  }

  function betaMeters(beta: HTMLElement) {
    beta.scrollIntoView({ block: "center", inline: "nearest", behavior: "instant" })
    visible(beta, "Beta")
    const state = beta.querySelector<HTMLElement>(".sv-mstate")
    if (state) visible(state, "Beta state")
    if (state?.textContent !== "Live" || beta.matches("[data-short],[data-stale]") ||
        beta.querySelector('[role=alert], [data-tone=bad], .sv-m-error') || /cache|memory (is )?short/i.test(beta.textContent ?? ""))
      failures.push("Beta stale, warning or cache text")
    if (beta.querySelector("button, a, input, select, [role=button], .sv-m-actions, .sv-m-agents") ||
        machines.some(m => m !== beta && name(m)?.toLowerCase() === "beta")) failures.push("Beta has worker controls or worker entry")
    const meter = (kind: string) => beta.querySelector<HTMLElement>('[role=progressbar][aria-label^="' + kind + '"]')
    const cpu = meter("CPU"), memory = meter("Memory")
    if (!cpu || !memory) {
      failures.push("missing Beta CPU or memory")
      return ""
    }
    for (const el of [cpu, memory]) {
      visible(el, "Beta meter")
      const head = el.querySelector<HTMLElement>(".gk-meter-head")
      const track = el.querySelector<HTMLElement>(".gk-meter-track")
      if (!head || !track) failures.push("missing Beta meter header or track")
      else {
        visible(head, "Beta reading")
        for (const part of head.querySelectorAll<HTMLElement>("span")) visible(part, "Beta value")
        visible(track, "Beta bar")
        if (el === memory) {
          const fill = track.querySelector<HTMLElement>(".gk-meter-fill")
          // The inset fill spans the track's padding box. Keep fractional pixels when excluding its borders.
          const style = getComputedStyle(track)
          const innerWidthPx = box(track).width - parseFloat(style.borderLeftWidth) - parseFloat(style.borderRightWidth)
          if (!fill || Math.round(box(fill).width / innerWidthPx * 100) !== 93) failures.push("Beta bar not 93%")
          else visible(fill, "Beta memory fill")
        }
      }
    }
    if (box(cpu).bottom > box(memory).top) failures.push("Beta meters overlap")
    if (cpu.getAttribute("aria-valuenow") !== "0" || !cpu.textContent?.includes("0.0 / 4") ||
        memory.getAttribute("aria-valuenow") !== "93" || !memory.textContent?.includes("1.9 GB of 2 GB") ||
        !memory.textContent.includes("93%")) failures.push("wrong Beta readings")
    return [cpu, memory].map(el => el.innerText.replace(/\s+/g, " ")).join(" / ")
  }

  if (!own || name(own) !== "beta") failures.push("missing Beta card")
  return { lines, beta: own ? betaMeters(own) : "", failures }
}

type View = {
  page: PageHandle
  server: RunningIchor
  theme: "dark" | "light"
  width: number
  height: number
  safeArea: boolean
}

export async function auditServers(view: View, checks: ServerCheck[]): Promise<PhoneFault[]> {
  const { page, width, height, theme, safeArea } = view
  const faults: PhoneFault[] = []
  const scroll = await page.eval<number[]>(`[scrollX, scrollY, document.querySelector(".sv-page").scrollTop, document.querySelector(".sv-page").scrollLeft]`)
  async function check(w: number, page: PageHandle) {
    const result: ServerCheck = { engine: page.engine, width: w, safeArea: w === width && safeArea, lines: {}, beta: "", failures: [] }
    checks.push(result)
    try {
      if (w !== width) await page.setViewport(w, 844, theme, false, false)
      await page.waitFor(`innerWidth === ${w} && innerHeight === ${w === width ? height : 844}
        && ${JSON.stringify(Object.values(labels))}.every(text => [...document.querySelectorAll(".sv-m-agent-does")].some(el => el.textContent === text))
        && document.querySelectorAll('.sv-own:not([data-stale]) [role=progressbar][aria-valuenow]').length === 2
        && document.body.offsetHeight && document.fonts.status === "loaded"`, "Servers rows, fonts and fresh Beta meters", 8000)
    } catch (e) { result.failures.push(String(e)) }
    try {
      const data = await page.eval<Measurements>(`(${measure.toString()})(${JSON.stringify(server)}, ${JSON.stringify(labels)}, ${w})`)
      result.lines = data.lines
      result.beta = data.beta
      result.failures.push(...data.failures)
    } catch (e) { result.failures.push(String(e)) }
    for (const detail of result.failures)
      faults.push({ engine: page.engine, page: "servers", context: "much owner " + w + "px " + theme, kind: "error", detail })
  }
  const desktop = width === 360 && theme === "dark"
  try {
    await check(width, page)
    // WPE can restore innerHeight while leaving the app and tab bar at zero height.
    // Only the disposable page may leave fixed layout in WebKit.
    if (desktop && page.desktopPage) {
      const separate = await page.desktopPage()
      try {
        await separate.setCookie("ichor", view.server.seeded.ownerToken, view.server.url)
        await separate.navigate(view.server.url + "/#servers")
        await separate.waitFor('document.querySelector(".sv-page")', "desktop Servers route", 20_000)
        await check(1440, separate)
      } finally {
        await separate.close()
      }
    } else if (desktop) await check(1440, page)
  } finally {
    if (desktop && !page.desktopPage) {
      await page.setViewport(width, height, theme, safeArea)
      await page.waitFor(`innerWidth === ${width} && innerHeight === ${height}`, "Servers phone viewport restored", 5000)
    }
    await page.eval(`window.scrollTo(${scroll[0]}, ${scroll[1]}); document.querySelector(".sv-page").scrollTo(${scroll[3]}, ${scroll[2]})`)
  }
  return faults
}

export function missingServerChecks(checks: ServerCheck[], engine: PageHandle["engine"]): PhoneFault[] {
  const faults: PhoneFault[] = []
  for (const width of [360, 390, 1440]) {
    const safe = width === 390 && engine === "chromium"
    if (!checks.some(c => c.engine === engine && c.width === width && (!safe || c.safeArea)))
      faults.push({ engine, page: "servers", context: width + "px", kind: "route", detail: "Missing Servers measurements" })
  }
  return faults
}
