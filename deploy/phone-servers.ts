import { mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Quest, Server, Task } from "../src/types.ts"
import type { PageHandle, PhoneFault, RunningIchor } from "./phone.ts"
import { defaults } from "../src/rent-sizes.ts"
import { fakeLive, god } from "./fake-live.ts"
import { findChromium, withPage, type Page } from "./page-kit.ts"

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

type GroupCardExpectation = { id: string; actions: string[]; rental?: RentalState }
type GroupExpectation = { label: string; own: GroupCardExpectation[]; rented: GroupCardExpectation[]; empty: boolean }
type GroupMeasurement = { signature: string; failures: string[] }
type RentalState = NonNullable<Server["rented"]>["state"]
type FixtureLive = Awaited<ReturnType<typeof fakeLive>>
type FixtureVerify = (expected: GroupExpectation, phase: string) => Promise<void>
type GroupFixture = {
  label: string
  servers: Server[]
  initial: GroupExpectation
  run?: (live: FixtureLive, verify: FixtureVerify) => Promise<void>
}

// Sent to Chromium through eval; keep it self-contained.
function groupMachineSignature(): string {
  const machines = document.querySelector(".sv-machines")
  if (!machines) return ""
  const actionText = (card: Element) => [...card.querySelectorAll(".sv-m-actions button")]
    .map(button => (button.textContent ?? "").trim()).join(",")
  return [...machines.children]
    .filter(el => el.matches(".sv-machine:not(.sv-own), .sv-machine-divider"))
    .map(el => el.matches(".sv-machine-divider")
      ? "|divider|"
      : (el.querySelector(".sv-mname")?.textContent ?? "").trim() + "{" + actionText(el) + "}")
    .join(";")
}

function groupSignature(expected: GroupExpectation): string {
  const card = (item: GroupCardExpectation) => `${item.id}{${item.actions.join(",")}}`
  return [
    ...expected.own.map(card),
    ...(expected.own.length > 0 && expected.rented.length > 0 ? ["|divider|"] : []),
    ...expected.rented.map(card),
  ].join(";")
}

// Sent to Chromium through eval; keep it self-contained.
function measureGroups(expected: GroupExpectation, width: number): GroupMeasurement {
  const failures: string[] = []
  const page = document.querySelector<HTMLElement>(".sv-page")
  const machines = document.querySelector<HTMLElement>(".sv-machines")
  if (!page || !machines) return { signature: "", failures: ["missing .sv-page or .sv-machines"] }
  const cards = [...machines.querySelectorAll<HTMLElement>(":scope > .sv-machine:not(.sv-own)")]
  const dividers = [...machines.querySelectorAll<HTMLElement>(":scope > .sv-machine-divider")]
  const nameOf = (el: Element) => (el.querySelector(".sv-mname")?.textContent ?? "").trim()
  const actionsOf = (el: Element) => [...el.querySelectorAll<HTMLElement>(".sv-m-actions button")]
    .map(button => (button.textContent ?? "").trim())
  const cardSig = (el: Element) => nameOf(el) + "{" + actionsOf(el).join(",") + "}"
  const sequence = [...machines.children]
    .filter(el => el.matches(".sv-machine:not(.sv-own), .sv-machine-divider"))
    .map(el => el.matches(".sv-machine-divider") ? "|divider|" : cardSig(el))
    .join(";")
  const wantCards = [...expected.own, ...expected.rented]
  const wantSequence = [
    ...expected.own.map(item => item.id + "{" + item.actions.join(",") + "}"),
    ...(expected.own.length > 0 && expected.rented.length > 0 ? ["|divider|"] : []),
    ...expected.rented.map(item => item.id + "{" + item.actions.join(",") + "}"),
  ].join(";")
  if (cards.length !== wantCards.length)
    failures.push(`expected ${wantCards.length} machine cards, got ${cards.length}`)
  if (sequence !== wantSequence)
    failures.push(`card order ${sequence || "(none)"} !== ${wantSequence || "(none)"}`)
  const mixed = expected.own.length > 0 && expected.rented.length > 0
  const allDividers = document.querySelectorAll(".sv-machine-divider")
  if (dividers.length !== (mixed ? 1 : 0) || allDividers.length !== dividers.length)
    failures.push(`expected ${mixed ? 1 : 0} divider, got ${dividers.length} in grid / ${allDividers.length} total`)
  if (mixed) {
    const divider = dividers[0]!
    if (divider.tagName !== "DIV") failures.push(`divider must be a DIV, got ${divider.tagName}`)
    if (divider.getAttribute("aria-hidden") !== "true") failures.push("divider must be aria-hidden")
    if (divider.tabIndex !== -1 || divider.hasAttribute("tabindex")) failures.push("divider must not be focusable")
    if (divider.getAttribute("role")) failures.push("divider must not have a role")
    if (divider.children.length || (divider.textContent ?? "").trim() ||
        divider.querySelector("button, a, input, select, textarea, [role=button]"))
      failures.push("divider must be empty and noninteractive")
    const style = getComputedStyle(divider)
    const rect = divider.getBoundingClientRect()
    const gridRect = machines.getBoundingClientRect()
    if (Math.abs(rect.height - 1) > 0.1) failures.push(`divider height ${rect.height} != 1`)
    if (rect.width < gridRect.width - 1 || Math.abs(rect.left - gridRect.left) > 1 || Math.abs(rect.right - gridRect.right) > 1)
      failures.push(`divider must stretch across grid: line ${rect.left}..${rect.right} (${rect.width}), grid ${gridRect.left}..${gridRect.right} (${gridRect.width})`)
    if (style.gridColumnStart !== "1" || style.gridColumnEnd !== "-1")
      failures.push(`divider must span grid columns, got ${style.gridColumnStart} / ${style.gridColumnEnd}`)
    for (const side of ["marginTop", "marginRight", "marginBottom", "marginLeft"] as const)
      if (style[side] !== "0px") failures.push(`divider ${side} ${style[side]} != 0px`)
    const probe = document.createElement("span")
    probe.style.cssText = "position:fixed;visibility:hidden;background-color:var(--seam)"
    document.body.appendChild(probe)
    const seam = getComputedStyle(probe).backgroundColor
    probe.remove()
    if (style.backgroundColor !== seam)
      failures.push(`divider color ${style.backgroundColor} != var(--seam) ${seam}`)
    const prev = divider.previousElementSibling
    const next = divider.nextElementSibling
    if (prev && prev.matches(".sv-machine") && rect.top < prev.getBoundingClientRect().bottom - 0.5)
      failures.push("divider overlaps the last owned card")
    if (next && next.matches(".sv-machine") && rect.bottom > next.getBoundingClientRect().top + 0.5)
      failures.push("divider overlaps the first rented card")
  }
  const checkCard = (item: GroupCardExpectation, group: string) => {
    const card = cards.find(el => nameOf(el) === item.id)
    if (!card) {
      failures.push(`missing ${group} card ${item.id}`)
      return
    }
    const actions = actionsOf(card)
    if (actions.join(",") !== item.actions.join(","))
      failures.push(`${group} card ${item.id} actions ${actions.join(",") || "(none)"} != ${item.actions.join(",") || "(none)"}`)
    for (const button of card.querySelectorAll<HTMLButtonElement>(".sv-m-actions button"))
      if (button.disabled) failures.push(`${group} card ${item.id} action ${button.textContent?.trim()} is disabled`)
    if (item.rental) {
      const sleep = [...card.querySelectorAll<HTMLButtonElement>(".st-console button")].find(b => b.textContent?.trim() === "Sleep after work")
      if (Boolean(sleep) !== (item.rental === "awake") || sleep?.disabled)
        failures.push(`incorrect sleep control on ${item.rental} machine ${item.id}`)
      if (Boolean(card.textContent?.includes("for disk storage")) !== (item.rental === "asleep") || card.textContent?.includes("Costs nothing now"))
        failures.push(`incorrect storage charges on ${item.id}`)
    }
  }
  expected.own.forEach(item => checkCard(item, "owned"))
  expected.rented.forEach(item => checkCard(item, "rented"))
  const title = document.querySelector('[aria-label="All servers"] .sv-sec-title')?.textContent?.replace(/\s+/g, " ").trim() ?? ""
  const count = `Machines (${wantCards.length})`
  if (!title.includes(count)) failures.push(`count ${title || "(missing)"} must include ${count}`)
  const sectionText = document.querySelector('[aria-label="All servers"]')?.textContent ?? ""
  if (expected.empty && !sectionText.includes("No machines yet. Add a server to run work here."))
    failures.push("missing empty owner message")
  if (!expected.empty && sectionText.includes("No machines yet. Add a server to run work here."))
    failures.push("empty message shown while machines exist")
  const add = [...page.querySelectorAll<HTMLButtonElement>(".sv-head button")]
    .find(button => (button.textContent ?? "").includes("Add server"))
  if (!add || add.disabled) failures.push("Add server control missing or disabled")
  if (page.querySelectorAll('[role="tab"]').length < 2) failures.push("Servers and Orders tabs missing")
  const rentals = page.querySelector('[aria-label="Automatic rentals"]')
  if (page.querySelector(".sv-rent input[role=switch]") || !rentals?.querySelector("h2")?.textContent?.includes("Automatic"))
    failures.push("expected automatic rentals without a manual switch")
  const stop = rentals?.querySelector<HTMLButtonElement>(".srp-head button")
  if (!stop || stop.disabled || stop.textContent?.trim() !== "Stop") failures.push("missing spending stop control")
  const fits = (el: Element, key: string) => {
    const node = el as HTMLElement
    if (node.scrollWidth > node.clientWidth + 1)
      failures.push(`${key} horizontal overflow ${node.scrollWidth}/${node.clientWidth}`)
    const rect = node.getBoundingClientRect()
    if (rect.width > 0 && (rect.left < -1 || rect.right > width + 1))
      failures.push(`${key} extends outside viewport ${rect.left}..${rect.right} of ${width}`)
  }
  if (document.documentElement.scrollWidth > width + 1)
    failures.push(`document horizontal overflow ${document.documentElement.scrollWidth}/${width}`)
  if (document.body.scrollWidth > width + 1)
    failures.push(`body horizontal overflow ${document.body.scrollWidth}/${width}`)
  for (const el of [page, ...page.querySelectorAll(".sv-body, .sv-machines, .sv-machine, .sv-machine-divider")])
    fits(el, el === page ? ".sv-page" : String(el.className) || el.tagName)
  return { signature: sequence, failures }
}

async function waitForGroup(page: Page, expected: GroupExpectation) {
  const want = groupSignature(expected)
  await page.waitFor(`(${groupMachineSignature.toString()})() === ${JSON.stringify(want)}`, {
    label: `${expected.label} card order and controls`,
    timeout: 8000,
  })
}

/** Browser coverage for the mixed, normal-only, rented-only and empty Servers grids on isolated live fixtures. */
export async function auditMachineGroups(): Promise<PhoneFault[]> {
  const chromeBin = findChromium()
  if (!chromeBin) return []
  const faults: PhoneFault[] = []
  const at = Date.now()
  const ownCard = (id: string, paused = false): GroupCardExpectation => ({
    id,
    actions: [paused ? "Use again" : "Pause", "Remove"],
  })
  const rentCard = (id: string, state: RentalState): GroupCardExpectation => ({
    id,
    actions: [], rental: state,
  })
  const expect = (label: string, own: GroupCardExpectation[], rented: GroupCardExpectation[], empty = false): GroupExpectation => ({
    label, own, rented, empty,
  })
  const ownServer = (id: string, more: Partial<Server> = {}): Server => ({
    id,
    ssh: `builder@${id}`,
    on: true,
    load: { at, online: true, cores: 8, load1: 1, freeGb: 10, totalGb: 16, diskGb: 120 },
    ...more,
  })
  const rentedServer = (id: string, state: RentalState, more: Partial<Server> = {}): Server => ({
    id,
    ssh: `ichor@${id}`,
    on: true,
    ...(state === "awake" ? { load: { at, online: true, cores: 8, load1: 2, freeGb: 8, totalGb: 16, diskGb: 60 } } : {}),
    rented: {
      instance: `inst-${id}`,
      project: "harbor", size: { cpu: 8, type: "performance", memory_gb: 32, disk_gb: 40 },
      state,
      made: at - 120_000,
      ...(state === "asleep" ? { idle_since: at - 60_000 } : {}),
    },
    ...more,
  })

  const betaGods = ownServer("beta-gods", { only: "gods" })
  const delta = ownServer("delta")
  const husk = ownServer("husk")
  const rentA = rentedServer("rent-a", "awake")
  const rentB = rentedServer("rent-b", "asleep")
  const rentC = rentedServer("rent-c", "awake")
  const rentD = rentedServer("rent-d", "making")
  const rentE = rentedServer("rent-e", "leaving")

  const mixedInitial = expect(
    "mixed",
    [ownCard("beta-gods"), ownCard("delta"), ownCard("husk")],
    [
      rentCard("rent-a", "awake"),
      rentCard("rent-c", "awake"),
      rentCard("rent-d", "making"),
      rentCard("rent-e", "leaving"),
      rentCard("rent-b", "asleep"),
    ],
  )
  const mixedChanged = expect(
    "mixed live sorted",
    [ownCard("beta-gods"), ownCard("husk"), ownCard("delta", true)],
    [
      rentCard("rent-c", "awake"),
      rentCard("rent-d", "making"),
      rentCard("rent-e", "leaving"),
      rentCard("rent-a", "asleep"),
      rentCard("rent-b", "asleep"),
    ],
  )
  const normalInitial = expect("normal-only", [ownCard("beta-gods"), ownCard("delta"), ownCard("husk")], [])
  const normalWithRent = expect(
    "normal-only live",
    [ownCard("beta-gods"), ownCard("delta"), ownCard("husk")],
    [rentCard("rent-live", "awake")],
  )
  const rentedInitial = expect(
    "rented-only",
    [],
    [rentCard("rent-a", "awake"), rentCard("rent-c", "awake"), rentCard("rent-b", "asleep")],
  )
  const rentedWithOwn = expect(
    "rented-only live",
    [ownCard("delta")],
    [rentCard("rent-a", "awake"), rentCard("rent-c", "awake"), rentCard("rent-b", "asleep")],
  )
  const emptyInitial = expect("empty", [], [], true)
  const emptyOwn = expect("empty live owned", [ownCard("beta-gods")], [])
  const emptyMixed = expect("empty live mixed", [ownCard("beta-gods")], [rentCard("rent-a", "awake")])
  const emptyConverted = expect("empty live rental becomes owned", [ownCard("beta-gods"), ownCard("rent-a")], [])

  const fixtures: GroupFixture[] = [
    {
      label: "mixed",
      servers: [rentB, husk, rentC, delta, rentA, betaGods, rentD, rentE],
      initial: mixedInitial,
      run: async (live, verify) => {
        live.change("server", "delta", { on: false })
        live.change("server", "rent-a", {
          rented: { ...rentA.rented, state: "asleep", idle_since: at - 60_000 },
        })
        await verify(mixedChanged, "live change")
        live.say("server", delta)
        live.say("server", rentA)
        await verify(mixedInitial, "live restore")
      },
    },
    {
      label: "normal-only",
      servers: [husk, delta, betaGods],
      initial: normalInitial,
      run: async (live, verify) => {
        live.say("server", rentedServer("rent-live", "awake"))
        await verify(normalWithRent, "live add rented")
        live.drop("server", "rent-live")
        await verify(normalInitial, "live remove rented")
      },
    },
    {
      label: "rented-only",
      servers: [rentB, rentA, rentC],
      initial: rentedInitial,
      run: async (live, verify) => {
        live.say("server", ownServer("delta"))
        await verify(rentedWithOwn, "live add owned")
        live.drop("server", "delta")
        await verify(rentedInitial, "live remove owned")
      },
    },
    {
      label: "empty",
      servers: [],
      initial: emptyInitial,
      run: async (live, verify) => {
        live.say("server", betaGods)
        await verify(emptyOwn, "live add owned")
        live.say("server", rentA)
        await verify(emptyMixed, "live add rented")
        live.change("server", "rent-a", { rented: undefined })
        await verify(emptyConverted, "live rented becomes owned")
        live.drop("server", "rent-a")
        live.drop("server", "beta-gods")
        await verify(emptyInitial, "live clear")
      },
    },
  ]
  const viewport = (width: number) => ({ width, height: width < 760 ? 844 : 900, mobile: width < 760, touch: width < 760 })

  await withPage({ chromeBin, viewport: viewport(1440), theme: "dark" }, async page => {
    for (const fixture of fixtures) {
      const live = await fakeLive({
        server: fixture.servers, project: [god("harbor")], settings: [{ id: "main", rent: { ...defaults, on: true } }],
      })
      try {
        await page.setViewport(viewport(360))
        await page.goto(`${live.url}/#servers`)
        await page.waitFor(
          `Boolean(document.querySelector(".sv-page .sv-machines")) && document.fonts.status === "loaded"`,
          { label: `Servers ${fixture.label} fixture`, timeout: 15_000 },
        )
        for (const width of [360, 390, 1440]) {
          await page.setViewport(viewport(width))
          await page.waitFor(`innerWidth === ${width}`, { label: `Servers ${fixture.label} ${width}px`, timeout: 5000 })
          await page.eval(`window.__machineFixtureMarker = "alive"`)
          const verify: FixtureVerify = async (expected, phase) => {
            await waitForGroup(page, expected)
            const result = await page.eval<GroupMeasurement>(
              `(${measureGroups.toString()})(${JSON.stringify(expected)}, ${width})`,
            )
            const marker = await page.eval<string>("window.__machineFixtureMarker")
            const context = `groups ${fixture.label} ${width}px ${phase}`
            if (marker !== "alive")
              faults.push({ engine: "chromium", page: "servers", context, kind: "error", detail: "fixture page reloaded during live update" })
            for (const detail of result.failures)
              faults.push({ engine: "chromium", page: "servers", context, kind: "error", detail })
          }
          await verify(fixture.initial, "initial")
          if (fixture.run) await fixture.run(live, verify)
        }
      } catch (e) {
        faults.push({
          engine: "chromium",
          page: "servers",
          context: `groups ${fixture.label}`,
          kind: "error",
          detail: e instanceof Error ? e.message : String(e),
        })
      } finally {
        live.close()
      }
    }
  })
  return faults
}
