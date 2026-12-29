/**
 * Isolated browser scenario for Quest 126 delay explanations on the real owner quest page.
 * Renders QuestPageView + EtaLine with the real src/status.ts eta() formatter and real stylesheets
 * using local fixtures from ./eta-delay-fixtures.ts (delayCases()).
 *
 * Modes:
 *   bun deploy/tests/eta-delay-page.ts --pairs-only       Assert and save both owner transitions at all three widths
 *   bun deploy/tests/eta-delay-page.ts --capture=before   Record before-state PNGs & DOM without failing assertions
 *   bun deploy/tests/eta-delay-page.ts --capture=after    Record after-state PNGs & DOM without failing assertions
 *   bun deploy/tests/eta-delay-page.ts                    Assert wording, absences, exclusions, /eta/seen & layout
 */
import { startEstimate } from "../../src/status/eta.ts"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { ETA_STEP_MS } from "../../src/eta.ts"
import { eta, type QuestEta, type Usual } from "../../src/status.ts"
import type { Quest, Task } from "../../src/types.ts"
import { findChromium, serveModule } from "../page-kit.ts"
import { ChromiumBrowser, findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"
import { delayCases, replayCases } from "./eta-delay-fixtures.ts"

type CaptureMode = "before" | "after"
type Phase = "before" | "after"
type ViewerRole = "owner" | "guest" | "archived" | "member"

type RawCase = {
  id?: string
  key?: string
  name?: string
  label?: string
  kind?: string
  quest: Quest
  tasks: Task[]
  usualMap: Usual
  beforeAt: number
  afterAt: number
}

type DelayCase = {
  slug: string
  label: string
  searchText: string
  quest: Quest
  tasks: Task[]
  usualMap: Usual
  beforeAt: number
  afterAt: number
}

type ReplayMode = "transition" | "repeat" | "hidden"
type ReplayPhase = {
  now: number
  quest: Quest
  tasks: Task[]
  live: boolean
}
type ReplayExpect = {
  revision: boolean | "auto"
  direction?: "later" | "earlier"
  bound?: "middleMin" | "upperMin"
  reason?: string | null
}
type ReplayScenario = {
  slug: string
  name: string
  mode: ReplayMode
  before: ReplayPhase
  after: ReplayPhase
  usualMap: Usual
  expect: ReplayExpect
}

type ViewportSpec = {
  width: number
  height: number
  mobile: boolean
  label: string
}

type SeenRecord = {
  method: string
  contentType: string
  keys: string[]
  quest?: unknown
  form?: unknown
  text?: unknown
}

type RectBox = {
  left: number
  top: number
  right: number
  bottom: number
  width: number
  height: number
}

type DomReport = {
  innerWidth: number
  innerHeight: number
  docScrollWidth: number
  docScrollHeight: number
  scrollContainerOverflow: boolean
  scrollContainerWidth: number
  scrollContainerScrollWidth: number
  visibilityState: string
  wrapperHidden: boolean
  hasEtaLine: boolean
  ariaLive: string | null
  dataKnown: string | null
  dataLonger: string | null
  dataRevised: string | null
  mainText: string | null
  stepText: string | null
  longerText: string | null
  hasMark: boolean
  markText: string | null
  markVisible: boolean
  clockReplay: string | null
  hasRevision: boolean
  revisionText: string | null
  revisionBound: string | null
  revisionDirection: string | null
  revisionReason: string | null
  revisionAriaLive: string | null
  revisionMark: boolean
  revisionMarkVisible: boolean
  pageText: string
  etaRect: RectBox | null
  mainRect: RectBox | null
  stepRect: RectBox | null
  longerRect: RectBox | null
  markRect: RectBox | null
  revisionRect: RectBox | null
  revisionMarkRect: RectBox | null
  clippedParts: string[]
}

type ParsedMain = {
  target: "live" | "done"
  start: "shown" | "go" | "decision"
  middleMin?: number
  upperMin?: number
}

type IndependentRevision = {
  bound: "middleMin" | "upperMin"
  previousMin: number
  currentMin: number
  deltaMin: number
  direction: "later" | "earlier"
  start: "shown" | "go" | "decision"
  target: "live" | "done"
}

type ParsedRevision = {
  bound: "middleMin" | "upperMin"
  previousMin: number
  currentMin: number
  deltaMin: number
  direction: "later" | "earlier"
  reason?: string
}

type ReplayPlan = {
  scenario: ReplayScenario
  beforeOwner?: QuestEta
  afterOwner?: QuestEta
  expected?: IndependentRevision
}

const VIEWPORTS: readonly ViewportSpec[] = [
  { width: 360, height: 844, mobile: true, label: "360x844 touch" },
  { width: 390, height: 844, mobile: true, label: "390x844 touch" },
  { width: 1440, height: 900, mobile: false, label: "1440x900 desktop" },
]

const captureArg = process.argv.find(a => a.startsWith("--capture="))?.slice("--capture=".length)
if (captureArg !== undefined && captureArg !== "before" && captureArg !== "after") {
  throw new Error(`Invalid --capture value "${captureArg}". Use --capture=before or --capture=after.`)
}
const captureMode = captureArg as CaptureMode | undefined
const pairsOnly = process.argv.includes("--pairs-only")
const modeDir = captureMode ?? "assert"
const shotsRoot = resolve(process.env.SHOTS || join(homedir(), "ichor", "shots"), "eta-delay", modeDir)
const REQUIRED_REPLAY = new Set(["angel", "unexplained"])
const savedShots = new Set<string>()
const evidenceLines: string[] = []

function emitEvidence(line: string) {
  console.log(line)
  evidenceLines.push(line)
}

const REPO = resolve(import.meta.dir, "../..")
const WEB = join(REPO, "src/web")

function slugify(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "")
  return cleaned || "case"
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
}

function assertCaseShape(raw: unknown, hint: string): RawCase {
  if (!isRecord(raw)) throw new Error(`delayCases() entry "${hint}" must be an object.`)
  const quest = raw.quest
  const tasks = raw.tasks
  const usualMap = raw.usualMap
  const beforeAt = raw.beforeAt
  const afterAt = raw.afterAt
  if (!isRecord(quest) || typeof quest.id !== "string") {
    throw new Error(`delayCases() entry "${hint}" is missing a valid quest object.`)
  }
  if (!Array.isArray(tasks)) {
    throw new Error(`delayCases() entry "${hint}" is missing a tasks array.`)
  }
  if (!isRecord(usualMap)) {
    throw new Error(`delayCases() entry "${hint}" is missing a usualMap object.`)
  }
  if (typeof beforeAt !== "number" || !Number.isFinite(beforeAt)) {
    throw new Error(`delayCases() entry "${hint}" is missing a finite beforeAt timestamp.`)
  }
  if (typeof afterAt !== "number" || !Number.isFinite(afterAt)) {
    throw new Error(`delayCases() entry "${hint}" is missing a finite afterAt timestamp.`)
  }
  return raw as unknown as RawCase
}

function loadCases(): DelayCase[] {
  const raw: unknown = delayCases()
  const entries: Array<[string, RawCase]> = []
  if (Array.isArray(raw)) {
    raw.forEach((item, index) => {
      const checked = assertCaseShape(item, `index ${index}`)
      const key = String(checked.id ?? checked.key ?? checked.name ?? checked.quest.id ?? `case-${index}`)
      entries.push([key, checked])
    })
  } else if (isRecord(raw)) {
    for (const [key, item] of Object.entries(raw)) {
      entries.push([key, assertCaseShape(item, key)])
    }
  } else {
    throw new Error("delayCases() must return an array or keyed object of cases.")
  }

  if (entries.length === 0) {
    throw new Error("delayCases() returned no cases.")
  }

  const seenSlugs = new Set<string>()
  return entries.map(([key, c], index) => {
    const label = String(c.label ?? c.name ?? key)
    let slug = slugify(key)
    if (seenSlugs.has(slug)) slug = `${slug}-${index}`
    seenSlugs.add(slug)
    const searchText = [key, c.id, c.key, c.name, c.label, c.kind, c.quest.id, c.quest.title]
      .filter((v): v is string => typeof v === "string" && v.length > 0)
      .map(v => v.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_./-]+/g, " "))
      .join(" ")
      .toLowerCase()
    return {
      slug,
      label,
      searchText,
      quest: c.quest,
      tasks: c.tasks,
      usualMap: c.usualMap,
      beforeAt: c.beforeAt,
      afterAt: c.afterAt,
    }
  })
}

const isStaleOrAmbiguous = (c: DelayCase) =>
  /\b(stale|earlier|previous|old[-_\s]?(?:event|retry|angel)|ambig|multiple|mixed|competing|conflict)\b/.test(c.searchText)

const isUnexplained = (c: DelayCase) =>
  /\b(unexplained|unknown|missing|no[-_\s]?reason|without[-_\s]?reason|bare|plain|unproven)\b/.test(c.searchText)
  && !isStaleOrAmbiguous(c)

const isConfirmedAngel = (c: DelayCase) =>
  /\b(angel|judge|sent[-_\s]?back|review)\b/.test(c.searchText)
  && !isUnexplained(c)
  && !isStaleOrAmbiguous(c)

function isReplayPhase(value: unknown): value is ReplayPhase {
  if (!isRecord(value)) return false
  return typeof value.now === "number" && Number.isFinite(value.now)
    && isRecord(value.quest) && typeof value.quest.id === "string"
    && Array.isArray(value.tasks)
    && typeof value.live === "boolean"
}

function loadReplayScenarios(): ReplayScenario[] {
  const raw: unknown = replayCases()
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error("replayCases() must return a non-empty array of replay scenarios.")
  }
  const seen = new Set<string>()
  return raw.map((item, index) => {
    if (!isRecord(item)) throw new Error(`replayCases() entry ${index} must be an object.`)
    const name = typeof item.name === "string" && item.name ? item.name : `replay-${index}`
    const mode = item.mode
    if (mode !== "transition" && mode !== "repeat" && mode !== "hidden") {
      throw new Error(`replayCases() entry "${name}" has an invalid mode.`)
    }
    const before = item.before
    const after = item.after
    const usualMap = item.usualMap
    const expectRaw = item.expect
    if (!isReplayPhase(before) || !isReplayPhase(after)) {
      throw new Error(`replayCases() entry "${name}" is missing replay phases.`)
    }
    if (!isRecord(usualMap)) {
      throw new Error(`replayCases() entry "${name}" is missing usualMap.`)
    }
    if (!isRecord(expectRaw)) {
      throw new Error(`replayCases() entry "${name}" is missing expect.`)
    }
    if (typeof expectRaw.revision !== "boolean" && expectRaw.revision !== "auto") {
      throw new Error(`replayCases() entry "${name}" has an invalid expect.revision.`)
    }
    let slug = slugify(name)
    if (seen.has(slug)) slug = `${slug}-${index}`
    seen.add(slug)
    return {
      slug,
      name,
      mode,
      before,
      after,
      usualMap: usualMap as unknown as Usual,
      expect: expectRaw as unknown as ReplayExpect,
    }
  })
}

function pickRequiredCases(cases: DelayCase[]): {
  angel: DelayCase
  unexplained: DelayCase
  stale: DelayCase[]
  transitions: DelayCase[]
} {
  const angel = cases.find(isConfirmedAngel)
  const unexplained = cases.find(isUnexplained)
  const names = cases.map(c => `${c.slug} ("${c.label}")`).join(", ")
  if (!angel) {
    throw new Error(`delayCases() is missing a confirmed Angel retry case. Found: ${names}`)
  }
  if (!unexplained) {
    throw new Error(`delayCases() is missing an unexplained delay case. Found: ${names}`)
  }
  if (angel.slug === unexplained.slug) {
    throw new Error(`Confirmed Angel retry and unexplained delay matched the same case "${angel.slug}".`)
  }
  const stale = cases.filter(isStaleOrAmbiguous)
  return { angel, unexplained, stale, transitions: [angel, unexplained] }
}

/** Lossless JSON encoding preserving Map, Set, and Float64Array inside Forecast/EtaModel. */
function encodeFixtureJson(value: unknown): string {
  return JSON.stringify(value, (_key, v: unknown) => {
    if (v instanceof Map) return { __t: "Map", v: Array.from(v.entries()) }
    if (v instanceof Set) return { __t: "Set", v: Array.from(v.values()) }
    if (v instanceof Float64Array) return { __t: "Float64Array", v: Array.from(v) }
    return v
  })
}

/** Share identical seeded usualMap inputs across replay scenarios without duplicating the forecast. */
function packReplayFixtures(scenarios: ReplayScenario[]): string {
  const maps: Usual[] = []
  const indices = new Map<Usual, number>()
  const packed = scenarios.map(sc => {
    let index = indices.get(sc.usualMap)
    if (index === undefined) {
      index = maps.length
      maps.push(sc.usualMap)
      indices.set(sc.usualMap, index)
    }
    return { ...sc, usualMap: index }
  })
  return encodeFixtureJson({ usualMaps: maps, cases: packed })
}

function expectedEta(c: DelayCase, phase: Phase, role: ViewerRole): QuestEta | undefined {
  const now = phase === "before" ? c.beforeAt : c.afterAt
  return startEstimate(eta(c.quest, c.tasks, c.usualMap, {
    now,
    live: Boolean(c.usualMap.live),
    guest: role === "guest",
    archived: role === "archived",
  }))
}

function parseEtaAmount(value: string): number | undefined {
  const m = value.trim().match(/^(\d+)\s*(min|h)(?:\s+(\d+))?$/)
  if (!m) return undefined
  const n = Number(m[1])
  if (!Number.isFinite(n)) return undefined
  if (m[2] === "min") return m[3] === undefined ? n : undefined
  const rem = m[3] === undefined ? 0 : Number(m[3])
  return Number.isFinite(rem) ? n * 60 + rem : undefined
}

/** Parse the visible main estimate separately from the revision comparison. */
function parseMainText(text: string): ParsedMain | undefined {
  const lead = text.match(/^(Live|Done)\b/)?.[1]
  if (!lead) return undefined
  const clean = text
    .replace(/,\s*with\b[\s\S]*$/, "")
    .replace(/\s+after (?:your Go|you decide)\b[\s\S]*$/, "")
  const amount = (label: "about" | "at most") => {
    const m = clean.match(new RegExp(`\\b${label}\\s+(\\d+)\\s*(min|h)(?:\\s+(\\d+))?`))
    if (!m) return undefined
    const n = Number(m[1])
    if (!Number.isFinite(n)) return undefined
    if (m[2] === "min") return m[3] === undefined ? n : undefined
    const rem = m[3] === undefined ? 0 : Number(m[3])
    return Number.isFinite(rem) ? n * 60 + rem : undefined
  }
  return {
    target: lead === "Live" ? "live" : "done",
    start: /after you choose Start\b/.test(text) ? "go" : /after you decide\b/.test(text) ? "decision" : "shown",
    middleMin: amount("about"),
    upperMin: amount("at most"),
  }
}

/**
 * Independent clock-and-bound arithmetic for the replay. It deliberately does not
 * import the new comparison helper, so the same test runs against both checkouts.
 */
function independentRevision(
  previous: { questId: string; text: string; middle: number; high: number; now: number },
  current: { questId: string; text: string; middle: number; high: number; now: number },
): IndependentRevision | undefined {
  const a = parseMainText(previous.text)
  const b = parseMainText(current.text)
  if (!a || !b) return undefined
  if (previous.questId !== current.questId || a.start !== b.start || a.target !== b.target) return undefined
  const beforeAt = Math.floor(previous.now / ETA_STEP_MS) * ETA_STEP_MS
  const afterAt = Math.floor(current.now / ETA_STEP_MS) * ETA_STEP_MS
  if (afterAt < beforeAt) return undefined
  const elapsed = a.start === "shown" ? afterAt - beforeAt : 0
  const minute = 60_000
  for (const bound of ["middleMin", "upperMin"] as const) {
    const previousMin = a[bound]
    const currentMin = b[bound]
    if (previousMin === undefined || currentMin === undefined) continue
    if (!Number.isInteger(previousMin) || !Number.isInteger(currentMin) || previousMin <= 0 || currentMin <= 0) continue
    if (previousMin === currentMin) continue
    const shift = (currentMin - previousMin) * minute + elapsed
    const deltaMin = Math.sign(shift) * Math.round(Math.abs(shift) / minute)
    if (!deltaMin) continue
    const previousRaw = bound === "middleMin" ? previous.middle : previous.high
    const currentRaw = bound === "middleMin" ? current.middle : current.high
    const movement = currentRaw - previousRaw + elapsed
    if (!Number.isFinite(movement) || Math.sign(deltaMin) * movement < minute / 2) continue
    return {
      bound,
      previousMin,
      currentMin,
      deltaMin,
      direction: deltaMin > 0 ? "later" : "earlier",
      start: a.start,
      target: a.target,
    }
  }
  return undefined
}

/** Parse the rendered `.eta-line-revision` wording independently of product helpers. */
function parseRevisionText(text: string): ParsedRevision | undefined {
  const m = text.match(/^Was (about|at most) (.+?), now (about|at most) (.+?) \((.+)\)\.$/)
  if (!m) return undefined
  const label = m[1]
  if (label !== m[3]) return undefined
  const previousMin = parseEtaAmount(m[2]!)
  const currentMin = parseEtaAmount(m[4]!)
  if (previousMin === undefined || currentMin === undefined) return undefined
  const tail = m[5]!
  const becauseAt = tail.indexOf(" because ")
  const deltaPart = becauseAt >= 0 ? tail.slice(0, becauseAt) : tail
  const reason = becauseAt >= 0 ? tail.slice(becauseAt + " because ".length) : undefined
  const d = deltaPart.match(/^(\d+) (minute|minutes|hour|hours)(?: (\d+) (minute|minutes))? (later|earlier)$/)
  if (!d) return undefined
  const direction = d[5] as "later" | "earlier"
  let amount = Number(d[1]) * (d[2]!.startsWith("hour") ? 60 : 1)
  if (d[3] !== undefined) {
    if (!d[2]!.startsWith("hour") || !d[4]?.startsWith("minute")) return undefined
    amount += Number(d[3])
  }
  if (!Number.isFinite(amount) || amount <= 0) return undefined
  return {
    bound: label === "about" ? "middleMin" : "upperMin",
    previousMin,
    currentMin,
    deltaMin: direction === "later" ? amount : -amount,
    direction,
    ...(reason !== undefined && { reason }),
  }
}

function expectedReplayEta(sc: ReplayScenario, phase: "before" | "after", role: ViewerRole): QuestEta | undefined {
  const p = sc[phase]
  return startEstimate(eta(p.quest, p.tasks, sc.usualMap, {
    now: p.now,
    live: p.live,
    guest: role === "guest",
    archived: role === "archived",
  }))
}

function planReplayCases(scenarios: ReplayScenario[]): Map<string, ReplayPlan> {
  const plans = new Map<string, ReplayPlan>()
  for (const scenario of scenarios) {
    const beforeOwner = expectedReplayEta(scenario, "before", "owner")
    const afterOwner = expectedReplayEta(scenario, "after", "owner")
    assert.ok(beforeOwner?.known, `${scenario.slug}: replay fixture must have a known before estimate`)
    assert.ok(afterOwner?.known, `${scenario.slug}: replay fixture must have a known after estimate`)
    const expected = scenario.mode === "repeat"
      ? undefined
      : independentRevision(
          {
            questId: scenario.before.quest.id,
            text: beforeOwner.text,
            middle: beforeOwner.middle,
            high: beforeOwner.high,
            now: scenario.before.now,
          },
          {
            questId: scenario.after.quest.id,
            text: afterOwner.text,
            middle: afterOwner.middle,
            high: afterOwner.high,
            now: scenario.after.now,
          },
        )
    if (scenario.expect.revision === true) {
      assert.ok(expected, `${scenario.slug}: fixture expects a revision, but independent arithmetic found none`)
    } else if (scenario.expect.revision === false) {
      assert.equal(expected, undefined, `${scenario.slug}: fixture expects no revision, but independent arithmetic found one`)
    }
    if (expected) {
      if (scenario.expect.direction !== undefined) {
        assert.equal(expected.direction, scenario.expect.direction, `${scenario.slug}: fixture direction mismatch`)
      }
      if (scenario.expect.bound !== undefined) {
        assert.equal(expected.bound, scenario.expect.bound, `${scenario.slug}: fixture bound mismatch`)
      }
    }
    plans.set(scenario.slug, { scenario, beforeOwner, afterOwner, expected })
  }
  const angel = plans.get("angel")?.expected
  const unexplained = plans.get("unexplained")?.expected
  assert.ok(angel && unexplained, "replayCases() must include both required transitions")
  assert.deepEqual(
    {
      bound: angel.bound,
      previousMin: angel.previousMin,
      currentMin: angel.currentMin,
      deltaMin: angel.deltaMin,
      direction: angel.direction,
    },
    {
      bound: unexplained.bound,
      previousMin: unexplained.previousMin,
      currentMin: unexplained.currentMin,
      deltaMin: unexplained.deltaMin,
      direction: unexplained.direction,
    },
    "identified delay and unexplained fixtures must share the same independent numeric transition",
  )
  return plans
}

function buildHarnessSource(): string {
  const styleImports = [
    join(WEB, "style.css"),
    join(WEB, "icons.css"),
    join(WEB, "effects.css"),
    join(WEB, "promises.css"),
    join(WEB, "change-count.css"),
    join(WEB, "game/kit.css"),
  ].map(p => `import ${JSON.stringify(p)}`).join("\n")

  const textCssImports = [
    ["agentCss", join(WEB, "agent.css")],
    ["questCss", join(WEB, "game/quest.css")],
    ["attributionCss", join(WEB, "game/quest/attribution.css")],
    ["fightCss", join(WEB, "game/fight.css")],
  ].map(([name, p]) => `import ${name} from ${JSON.stringify(p)} with { type: "text" }`).join("\n")

  return `
import "./fixture-connection.ts"
${styleImports}
${textCssImports}
import { createElement } from "react"
import { flushSync } from "react-dom"
import { createRoot } from "react-dom/client"
import { QuestPageView } from ${JSON.stringify(join(WEB, "game/quest.tsx"))}
import { useLiveStore } from ${JSON.stringify(join(WEB, "live.ts"))}

function decodeFixtureJson(text) {
  return JSON.parse(text, (_key, v) => {
    if (v && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 2 && "__t" in v && "v" in v) {
      if (v.__t === "Map") return new Map(v.v)
      if (v.__t === "Set") return new Set(v.v)
      if (v.__t === "Float64Array") return new Float64Array(v.v)
    }
    return v
  })
}

function makeProjectFor(projectId, live, archivedAt) {
  return {
    id: projectId,
    name: projectId ? "Workspace " + projectId : "Fixture Workspace",
    url: "https://example.invalid/fixture.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    live: live ? "https://example.invalid/health" : undefined,
    models: {
      god: "atelier/quill:high",
      leader: "atelier/quill:high",
      party: "atelier/spark:medium",
      judge: "atelier/quill:high",
      helper: "atelier/reed:low",
    },
    ...(archivedAt !== undefined ? { archived: archivedAt } : {}),
  }
}

function makeProject(c, archived) {
  return makeProjectFor(c.quest.project, Boolean(c.usualMap.live), archived ? c.beforeAt - 60_000 : undefined)
}

function makeLeaderFor(quest, at) {
  if (!quest.hero) return undefined
  return {
    id: quest.hero,
    project: quest.project,
    name: "Guide",
    field: "Delivery",
    avatar: 1,
    xp: 0,
    level: 1,
    delivered: 0,
    memory: [],
    skills: [],
    at: at - 3_600_000,
  }
}

function makeLeader(c) {
  return makeLeaderFor(c.quest, c.beforeAt)
}

function makeViewer(role) {
  if (role === "guest") return { id: "guest-1", name: "Guest", email: "guest@example.invalid", role: "guest", at: 1 }
  if (role === "member") return { id: "member-1", name: "Member", email: "member@example.invalid", role: "member", at: 1 }
  if (role === "archived") return { id: "owner-archived", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 }
  return { id: "owner-1", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 }
}

const app = document.getElementById("app")
const root = createRoot(app)
const params = new URLSearchParams(location.search)
const wantedSlug = params.get("case") || ""
const wantedReplay = params.get("replay") || ""
const phase = params.get("phase") === "before" ? "before" : "after"
const role = params.get("role") || "owner"

const noopTell = () => true
const noop = () => {}

async function boot() {
  if (wantedReplay) {
    await bootReplay(wantedReplay)
    return
  }
  const res = await fetch("/cases.json?case=" + encodeURIComponent(wantedSlug), { cache: "no-store" })
  if (!res.ok) throw new Error("Failed to load /cases.json: " + res.status)
  const active = decodeFixtureJson(await res.text())
  if (active.slug !== wantedSlug) throw new Error("Wrong fixture case for " + wantedSlug)

  const guest = role === "guest"
  const locked = role === "archived"
  const me = makeViewer(role)
  const project = makeProject(active, locked)
  const leader = makeLeader(active)
  const leaders = leader ? [leader] : []
  const now = phase === "before" ? active.beforeAt : active.afterAt
  const cur = useLiveStore.getState()
  useLiveStore.setState({
    me,
    state: "open",
    seen: true,
    project: [project],
    quest: [active.quest],
    task: active.tasks,
    leader: leaders,
    user: [me],
    snap: {
      ...cur.snap,
      me,
      state: "open",
      seen: true,
      project: [project],
      quest: [active.quest],
      task: active.tasks,
      leader: leaders,
      user: [me],
    },
  })

  flushSync(() => {
    root.render(createElement(
      "div",
      { style: { height: "100%", minWidth: 0 } },
      createElement("style", null, agentCss),
      createElement(QuestPageView, {
        q: active.quest,
        tasks: active.tasks,
        quests: [active.quest],
        allTasks: active.tasks,
        hero: leader,
        project,
        leaders,
        users: [me],
        media: [],
        me,
        usualMap: active.usualMap,
        guest,
        locked,
        backTo: "w/" + project.id + "/board",
        backLabel: "Back to the quest board",
        backShort: "Board",
        now,
        connected: true,
        tell: noopTell,
        onBack: noop,
        onGo: noop,
      }),
      createElement("style", null, questCss),
      createElement("style", null, attributionCss),
      createElement("style", null, fightCss),
    ))
  })

  const etaMain = document.querySelector(".eta-line-main")
  if (etaMain && typeof etaMain.scrollIntoView === "function") {
    etaMain.scrollIntoView({ block: "center", inline: "nearest" })
  }
  window.__etaDelayReady = {
    slug: active.slug,
    label: active.label,
    phase,
    role,
    now,
  }
}

async function bootReplay(wanted) {
  const res = await fetch("/replay.json", { cache: "no-store" })
  if (!res.ok) throw new Error("Failed to load /replay.json: " + res.status)
  const payload = decodeFixtureJson(await res.text())
  const cases = payload && payload.cases
  if (!Array.isArray(cases) || cases.length === 0) throw new Error("replay fixture payload has no cases")
  const active = cases.find(c => c.slug === wanted) || cases[0]
  if (!active) throw new Error("No replay fixture found for " + wanted)
  const usualMap = payload.usualMaps && payload.usualMaps[active.usualMap]
  if (!usualMap) throw new Error("Replay fixture is missing usualMap for " + active.slug)

  const guest = role === "guest"
  const locked = role === "archived"
  const me = makeViewer(role)
  let currentPhase = "before"
  let hidden = false

  function projectFor(phase) {
    return makeProjectFor(phase.quest.project, phase.live, locked ? phase.now - 60_000 : undefined)
  }

  function setStore(phase, project) {
    const leader = makeLeaderFor(phase.quest, phase.now)
    const leaders = leader ? [leader] : []
    const cur = useLiveStore.getState()
    useLiveStore.setState({
      me,
      state: "open",
      seen: true,
      project: [project],
      quest: [phase.quest],
      task: phase.tasks,
      leader: leaders,
      user: [me],
      snap: {
        ...cur.snap,
        me,
        state: "open",
        seen: true,
        project: [project],
        quest: [phase.quest],
        task: phase.tasks,
        leader: leaders,
        user: [me],
      },
    })
  }

  function render() {
    const phase = active[currentPhase]
    const project = projectFor(phase)
    const leader = makeLeaderFor(phase.quest, phase.now)
    const leaders = leader ? [leader] : []
    flushSync(() => {
      root.render(createElement(
        "div",
        { style: { height: "100%", minWidth: 0 }, hidden: hidden || undefined, "data-replay-wrapper": "1" },
        createElement("style", null, agentCss),
        createElement(QuestPageView, {
          q: phase.quest,
          tasks: phase.tasks,
          quests: [phase.quest],
          allTasks: phase.tasks,
          hero: leader,
          project,
          leaders,
          users: [me],
          media: [],
          me,
          usualMap,
          guest,
          locked,
          backTo: "w/" + project.id + "/board",
          backLabel: "Back to the quest board",
          backShort: "Board",
          now: phase.now,
          connected: true,
          tell: noopTell,
          onBack: noop,
          onGo: noop,
        }),
        createElement("style", null, questCss),
        createElement("style", null, attributionCss),
        createElement("style", null, fightCss),
      ))
    })
    if (!hidden) {
      const etaMain = document.querySelector(".eta-line-main")
      if (etaMain && typeof etaMain.scrollIntoView === "function") {
        etaMain.scrollIntoView({ block: "center", inline: "nearest" })
      }
    }
  }

  const first = active.before
  setStore(first, projectFor(first))
  render()

  window.__etaReplay = {
    get() {
      return {
        slug: active.slug,
        name: active.name,
        role,
        phase: currentPhase,
        hidden,
        now: active[currentPhase].now,
      }
    },
    setPhase(next) {
      if (next !== "before" && next !== "after") throw new Error("Unknown replay phase " + next)
      const session = useLiveStore.getState()
      if (session.state !== "open" || session.me?.id !== me.id) {
        throw new Error("Replay session changed before " + next + ": " + session.state)
      }
      currentPhase = next
      const phase = active[next]
      setStore(phase, projectFor(phase))
      render()
      return window.__etaReplay.get()
    },
    setHidden(value) {
      hidden = Boolean(value)
      render()
      return window.__etaReplay.get()
    },
    repeat(times) {
      const n = Math.max(1, Number(times) || 1)
      for (let i = 0; i < n; i++) render()
      return window.__etaReplay.get()
    },
  }
  window.__etaDelayReady = {
    mode: "replay",
    slug: active.slug,
    name: active.name,
    role,
    phase: currentPhase,
    now: active.before.now,
  }
}

boot().catch(err => {
  window.__etaDelayError = String(err && err.stack ? err.stack : err)
  console.error(err)
})
`
}

async function measureDom(page: PageHandle): Promise<DomReport> {
  return page.eval<DomReport>(`(() => {
    const rectOf = el => {
      if (!el) return null
      const r = el.getBoundingClientRect()
      return {
        left: Math.round(r.left * 10) / 10,
        top: Math.round(r.top * 10) / 10,
        right: Math.round(r.right * 10) / 10,
        bottom: Math.round(r.bottom * 10) / 10,
        width: Math.round(r.width * 10) / 10,
        height: Math.round(r.height * 10) / 10,
      }
    }
    const iw = window.innerWidth
    const ih = window.innerHeight
    const scroller = document.querySelector(".gq-scroll")
    const scW = scroller ? scroller.clientWidth : iw
    const scSW = scroller ? scroller.scrollWidth : document.documentElement.scrollWidth
    const line = document.querySelector(".eta-line")
    const main = line ? line.querySelector(".eta-line-main") : null
    const step = line ? line.querySelector(".eta-line-step") : null
    const longer = line ? line.querySelector(".eta-line-longer") : null
    const mark = line ? line.querySelector(".eta-line-mark") : null
    const longerSpan = longer ? [...longer.querySelectorAll("span")].find(s => !s.classList.contains("eta-line-mark")) : null
    // Watch history shares the class but compares clock times, not visible bounds.
    const clockReplay = line?.querySelector(".eta-line-revision[data-delta]")
    const revision = line?.querySelector(".eta-line-revision:not([data-delta])")
    const revisionSpan = revision ? [...revision.querySelectorAll("span")].find(s => !s.classList.contains("eta-line-mark")) : null
    const revisionMark = revision ? revision.querySelector(".eta-line-mark") : null

    const clippedParts = []
    const checkClip = (name, el) => {
      if (!el) return
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) clippedParts.push(name + ":zero-size")
      if (r.left < -1) clippedParts.push(name + ":left=" + Math.round(r.left))
      if (r.right > iw + 1) clippedParts.push(name + ":right=" + Math.round(r.right) + ">" + iw)
      if (el.scrollWidth > el.clientWidth + 1) {
        clippedParts.push(name + ":scroll=" + Math.round(el.scrollWidth) + ">" + Math.round(el.clientWidth))
      }
    }
    checkClip("eta-line", line)
    checkClip("eta-line-main", main)
    checkClip("eta-line-step", step)
    checkClip("eta-line-longer", longer)
    checkClip("eta-line-mark", mark)
    checkClip("eta-line-clock", clockReplay)
    checkClip("eta-line-revision", revision)
    checkClip("eta-line-revision-mark", revisionMark)

    const visibleOf = el => {
      if (!el) return false
      const r = el.getBoundingClientRect()
      const style = getComputedStyle(el)
      return r.width > 0 && r.height > 0 && style.display !== "none" &&
        style.visibility !== "hidden" && Number(style.opacity) > 0
    }
    const markRect = rectOf(mark)
    const markVisible = visibleOf(mark)
    const revisionMarkRect = rectOf(revisionMark)
    const revisionMarkVisible = visibleOf(revisionMark)

    const pageRoot = document.querySelector(".gq-page")
    const replayWrapper = document.querySelector("[data-replay-wrapper]")
    return {
      innerWidth: iw,
      innerHeight: ih,
      docScrollWidth: document.documentElement.scrollWidth,
      docScrollHeight: document.documentElement.scrollHeight,
      scrollContainerOverflow: scSW > scW + 1,
      scrollContainerWidth: scW,
      scrollContainerScrollWidth: scSW,
      visibilityState: document.visibilityState,
      wrapperHidden: Boolean(replayWrapper && replayWrapper.hasAttribute("hidden")),
      hasEtaLine: Boolean(line),
      ariaLive: line ? line.getAttribute("aria-live") : null,
      dataKnown: line ? line.getAttribute("data-known") : null,
      dataLonger: line ? line.getAttribute("data-longer") : null,
      dataRevised: line ? line.getAttribute("data-revised") : null,
      mainText: main ? (main.textContent ?? "").trim() : null,
      stepText: step ? (step.textContent ?? "").trim() : null,
      longerText: longerSpan ? (longerSpan.textContent ?? "").trim() : longer ? (longer.textContent ?? "").trim() : null,
      hasMark: Boolean(mark),
      markText: mark ? (mark.textContent ?? "").trim() : null,
      markVisible,
      clockReplay: clockReplay?.textContent?.trim() ?? null,
      hasRevision: Boolean(revision),
      revisionText: revision ? (revisionSpan ? (revisionSpan.textContent ?? "").trim() : (revision.textContent ?? "").trim()) : null,
      revisionBound: revision ? revision.getAttribute("data-bound") : null,
      revisionDirection: revision ? revision.getAttribute("data-direction") : null,
      revisionReason: revision ? revision.getAttribute("data-reason") : null,
      revisionAriaLive: revision ? revision.getAttribute("aria-live") : null,
      revisionMark: Boolean(revisionMark),
      revisionMarkVisible,
      pageText: pageRoot ? (pageRoot.textContent ?? "") : "",
      etaRect: rectOf(line),
      mainRect: rectOf(main),
      stepRect: rectOf(step),
      longerRect: rectOf(longer),
      markRect,
      revisionRect: rectOf(revision),
      revisionMarkRect,
      clippedParts,
    }
  })()`)
}

function fmtRect(r: RectBox | null): string {
  if (!r) return "none"
  return `${r.width}x${r.height}@(${r.left},${r.top})`
}

function printObservation(
  engine: string,
  vp: ViewportSpec,
  c: DelayCase,
  phase: Phase,
  role: ViewerRole,
  dom: DomReport,
  shotPath?: string,
) {
  const parts = [
    `[${engine}] ${vp.width}x${vp.height} ${vp.mobile ? "touch" : "desktop"}`,
    `case=${c.slug} role=${role} phase=${phase}`,
    `doc=${dom.innerWidth}/${dom.docScrollWidth}px scroll=${dom.scrollContainerWidth}/${dom.scrollContainerScrollWidth}px`,
    `etaLine=${dom.hasEtaLine ? fmtRect(dom.etaRect) : "absent"}`,
    `main=${JSON.stringify(dom.mainText)}`,
    `step=${JSON.stringify(dom.stepText)}`,
    `clockReplay=${JSON.stringify(dom.clockReplay)}`,
    `longer=${JSON.stringify(dom.longerText)}`,
    `mark=${dom.hasMark ? (dom.markVisible ? JSON.stringify(dom.markText) : "hidden") : "absent"}@${fmtRect(dom.markRect)}`,
  ]
  if (dom.clippedParts.length > 0) parts.push(`clips=${dom.clippedParts.join(",")}`)
  if (shotPath) parts.push(`shot=${shotPath}`)
  console.log(parts.join(" | "))
}

async function openCase(
  page: PageHandle,
  baseUrl: string,
  vp: ViewportSpec,
  c: DelayCase,
  phase: Phase,
  role: ViewerRole,
  nonce: string,
): Promise<DomReport> {
  const url = `${baseUrl}/?case=${encodeURIComponent(c.slug)}&phase=${phase}&role=${role}&w=${vp.width}&n=${encodeURIComponent(nonce)}`
  await page.setViewport(vp.width, vp.height, "dark", false, vp.mobile)
  await page.clearErrors()
  await page.eval("window.__etaDelayReady = undefined; window.__etaDelayError = undefined").catch(() => {})
  await page.navigate(url)
  await page.waitFor("Boolean(window.__etaDelayReady || window.__etaDelayError)", `${c.slug} (${phase}, ${role}, ${vp.width}px)`)
  const err = await page.eval<string | undefined>("window.__etaDelayError")
  if (err) throw new Error(`Harness failed for ${c.slug} (${phase}, ${role}): ${err}`)
  await page.waitFor(
    `innerWidth === ${vp.width} && document.readyState === "complete"`,
    `layout width ${vp.width}px`,
    8_000,
  )
  await Bun.sleep(150)
  return measureDom(page)
}

async function saveShot(page: PageHandle, filename: string): Promise<string | undefined> {
  const buf = page.screenshot
    ? await page.screenshot()
    : page.picture
      ? await page.picture()
      : undefined
  if (!buf) return undefined
  mkdirSync(shotsRoot, { recursive: true })
  const full = join(shotsRoot, filename)
  await Bun.write(full, buf)
  if (buf.byteLength > 0) savedShots.add(filename)
  return full
}

function assertLayout(tag: string, vp: ViewportSpec, dom: DomReport) {
  assert.ok(
    dom.docScrollWidth <= vp.width + 1,
    `${tag}: horizontal document overflow (${dom.docScrollWidth}px > ${vp.width}px)`,
  )
  assert.ok(
    !dom.scrollContainerOverflow,
    `${tag}: .gq-scroll horizontal overflow (${dom.scrollContainerScrollWidth}px > ${dom.scrollContainerWidth}px)`,
  )
  if (dom.clockReplay !== null) {
    assert.match(dom.clockReplay, /^Was (?!about |at most ).+, now (?!about |at most ).+ \([+−]?\d+ min\)(?: because .+)?\.$/,
      `${tag}: expected a clock-time replay`)
    assert.equal(dom.hasRevision, false, `${tag}: duplicate clock and visible comparisons`)
  }
  assert.deepEqual(dom.clippedParts, [], `${tag}: clipped or out-of-viewport ETA element(s): ${dom.clippedParts.join(", ")}`)
}

function assertExactEtaDom(tag: string, expected: QuestEta, dom: DomReport) {
  assert.equal(dom.hasEtaLine, true, `${tag}: expected .eta-line to render`)
  assert.equal(dom.ariaLive, null, `${tag}: .eta-line must not set aria-live`)
  assert.equal(dom.hasRevision, false, `${tag}: first visible display must not compare visible estimates`)
  assert.equal(dom.dataRevised, null, `${tag}: first visible display must not set data-revised`)
  assert.equal(dom.revisionText, null, `${tag}: first visible display must not render revision text`)
  assert.equal(dom.dataKnown, expected.known ? "true" : "false", `${tag}: data-known mismatch`)
  assert.equal(dom.mainText, expected.text, `${tag}: .eta-line-main text mismatch`)
  assert.ok(!expected.text.includes("%"), `${tag}: eta().text must not contain %`)
  if (expected.stepText) {
    assert.equal(dom.stepText, expected.stepText, `${tag}: .eta-line-step text mismatch`)
    assert.ok(!expected.stepText.includes("%"), `${tag}: eta().stepText must not contain %`)
  } else {
    assert.equal(dom.stepText, null, `${tag}: unexpected .eta-line-step`)
  }
  if (expected.longer) {
    assert.equal(dom.dataLonger, "true", `${tag}: expected data-longer="true"`)
    assert.equal(dom.longerText, expected.longer, `${tag}: .eta-line-longer text mismatch`)
    assert.equal(dom.hasMark, true, `${tag}: expected .eta-line-mark beside longer reason`)
    assert.equal(dom.markVisible, true, `${tag}: .eta-line-mark must be visible`)
    assert.equal(dom.markText, "!", `${tag}: .eta-line-mark must carry the non-colour "!" cue`)
  } else {
    assert.equal(dom.dataLonger, null, `${tag}: unexpected data-longer attribute`)
    assert.equal(dom.longerText, null, `${tag}: unexpected .eta-line-longer text "${dom.longerText}"`)
    assert.equal(dom.hasMark, false, `${tag}: unexpected .eta-line-mark without a proven reason`)
  }
}

function assertNoDelayLeak(tag: string, dom: DomReport) {
  assert.equal(dom.dataLonger, null, `${tag}: must not set data-longer`)
  assert.equal(dom.longerText, null, `${tag}: must not render .eta-line-longer`)
  assert.equal(dom.hasMark, false, `${tag}: must not render .eta-line-mark`)
  assert.ok(!/Takes longer/i.test(dom.mainText ?? ""), `${tag}: main estimate must not include a delay reason`)
}

function checkPageErrors(tag: string, errors: string[]) {
  assert.deepEqual(errors, [], `${tag}: page errors: ${errors.join(" | ")}`)
}

function assertReplayBaseline(tag: string, expected: QuestEta | undefined, dom: DomReport) {
  assert.ok(expected !== undefined, `${tag}: missing expected estimate`)
  assert.equal(dom.hasEtaLine, true, `${tag}: expected .eta-line to render`)
  assert.equal(dom.ariaLive, null, `${tag}: .eta-line must not set aria-live`)
  assert.equal(dom.dataKnown, expected.known ? "true" : "false", `${tag}: data-known mismatch`)
  assert.equal(dom.mainText, expected.text, `${tag}: .eta-line-main text must remain exactly eta().text`)
  assert.ok(!expected.text.includes("%"), `${tag}: eta().text must not contain %`)
  if (expected.stepText) {
    assert.equal(dom.stepText, expected.stepText, `${tag}: .eta-line-step text mismatch`)
  } else {
    assert.equal(dom.stepText, null, `${tag}: unexpected .eta-line-step`)
  }
}

function assertNoRevision(tag: string, expected: QuestEta, dom: DomReport) {
  assert.equal(dom.hasRevision, false, `${tag}: must not compare visible estimates`)
  assert.equal(dom.dataRevised, null, `${tag}: must not set data-revised`)
  assert.equal(dom.revisionText, null, `${tag}: unexpected revision text "${dom.revisionText}"`)
  assert.equal(dom.revisionBound, null, `${tag}: unexpected revision bound`)
  assert.equal(dom.revisionDirection, null, `${tag}: unexpected revision direction`)
  assert.equal(dom.revisionReason, null, `${tag}: unexpected revision reason attribute`)
  assert.equal(dom.revisionMark, false, `${tag}: unexpected revision mark`)
  if (expected.longer) {
    assert.equal(dom.dataLonger, "true", `${tag}: expected data-longer="true"`)
    assert.equal(dom.longerText, expected.longer, `${tag}: .eta-line-longer text mismatch`)
    assert.equal(dom.hasMark, true, `${tag}: expected .eta-line-mark beside longer reason`)
    assert.equal(dom.markVisible, true, `${tag}: .eta-line-mark must be visible`)
    assert.equal(dom.markText, "!", `${tag}: .eta-line-mark must carry "!"`)
    assert.ok(!/Takes longer/i.test(dom.mainText ?? ""), `${tag}: main estimate must not carry a reason`)
  } else {
    assert.equal(dom.dataLonger, null, `${tag}: must not set data-longer`)
    assert.equal(dom.longerText, null, `${tag}: must not render .eta-line-longer`)
    assert.equal(dom.hasMark, false, `${tag}: must not render .eta-line-mark`)
    assert.equal(dom.revisionMark, false, `${tag}: must not render revision mark`)
  }
}

function assertReplayRevision(tag: string, sc: ReplayScenario, plan: ReplayPlan, dom: DomReport) {
  const expected = plan.expected
  assert.ok(expected, `${tag}: expected independent revision arithmetic`)
  assert.ok(plan.beforeOwner && plan.afterOwner, `${tag}: missing replay fixture estimates`)
  assert.equal(dom.hasRevision, true, `${tag}: missing .eta-line-revision comparison`)
  assert.equal(dom.dataRevised, "true", `${tag}: .eta-line must set data-revised="true"`)
  assert.equal(dom.revisionAriaLive, null, `${tag}: .eta-line-revision must not set aria-live`)
  assert.ok(dom.revisionText, `${tag}: missing revision text`)
  const parsed = parseRevisionText(dom.revisionText!)
  assert.ok(parsed, `${tag}: cannot parse revision wording "${dom.revisionText}"`)
  assert.equal(parsed.bound, expected.bound, `${tag}: revision bound mismatch`)
  assert.equal(dom.revisionBound, expected.bound, `${tag}: data-bound mismatch`)
  assert.equal(parsed.previousMin, expected.previousMin, `${tag}: previous displayed minutes mismatch`)
  assert.equal(parsed.currentMin, expected.currentMin, `${tag}: revised displayed minutes mismatch`)
  assert.equal(parsed.deltaMin, expected.deltaMin, `${tag}: signed delta mismatch`)
  assert.equal(parsed.direction, expected.direction, `${tag}: revision direction mismatch`)
  assert.equal(dom.revisionDirection, expected.direction, `${tag}: data-direction mismatch`)
  const beforeMain = parseMainText(plan.beforeOwner.text)
  const afterMain = parseMainText(plan.afterOwner.text)
  assert.ok(beforeMain && afterMain, `${tag}: cannot parse main estimate text`)
  const previousDisplayed = expected.bound === "middleMin" ? beforeMain.middleMin : beforeMain.upperMin
  const currentDisplayed = expected.bound === "middleMin" ? afterMain.middleMin : afterMain.upperMin
  assert.equal(previousDisplayed, expected.previousMin, `${tag}: old visible value mismatch`)
  assert.equal(currentDisplayed, expected.currentMin, `${tag}: revised visible value mismatch`)
  assert.equal(parsed.previousMin, previousDisplayed, `${tag}: revision old value does not match main display`)
  assert.equal(parsed.currentMin, currentDisplayed, `${tag}: revision new value does not match main display`)
  assert.equal(dom.mainText, plan.afterOwner.text, `${tag}: main estimate text must stay unchanged`)
  assert.equal(dom.dataLonger, null, `${tag}: revision must replace the separate longer line`)
  assert.equal(dom.longerText, null, `${tag}: revision must not duplicate .eta-line-longer`)
  assert.ok(!/Takes longer/i.test(dom.mainText ?? ""), `${tag}: revision reason must not enter main text`)

  const wantReason = sc.expect.reason
  if (wantReason !== null && wantReason !== undefined) {
    assert.equal(parsed.reason, wantReason, `${tag}: exact reason mismatch (${dom.revisionText})`)
    assert.equal(dom.revisionReason, "true", `${tag}: data-reason must be "true"`)
    assert.equal(dom.revisionMark, true, `${tag}: reasoned revision needs the non-colour mark`)
    assert.equal(dom.revisionMarkVisible, true, `${tag}: revision mark must be visible`)
    assert.equal(dom.hasMark, true, `${tag}: revision mark missing`)
    assert.equal(dom.markText, "!", `${tag}: revision mark must carry "!"`)
    assert.equal((dom.revisionText!.split(wantReason).length - 1), 1, `${tag}: reason must appear exactly once`)
  } else {
    assert.equal(parsed.reason, undefined, `${tag}: unexplained revision must not contain a reason`)
    assert.equal(dom.revisionReason, null, `${tag}: unexplained revision must not set data-reason`)
    assert.equal(dom.revisionMark, false, `${tag}: unexplained revision must not render a mark`)
    assert.equal(dom.revisionMarkVisible, false, `${tag}: unexplained revision mark must not be visible`)
    assert.equal(dom.hasMark, false, `${tag}: unexplained revision must not render .eta-line-mark`)
    assert.ok(!/\bbecause\b/i.test(dom.revisionText!), `${tag}: unexplained revision must not say because`)
  }
}

function printReplayObservation(
  engine: string,
  vp: ViewportSpec,
  sc: ReplayScenario,
  role: ViewerRole,
  step: string,
  dom: DomReport,
  opts: {
    now: number
    fromNow?: number
    fromMain?: string | null
    expected?: IndependentRevision
    hidden?: boolean
    shotPath?: string
    seen?: string
  },
) {
  const parsedRev = dom.hasRevision && dom.revisionText ? parseRevisionText(dom.revisionText) : undefined
  const parsedMain = dom.mainText ? parseMainText(dom.mainText) : undefined
  const display = parsedMain
    ? `middle=${parsedMain.middleMin ?? "-"} upper=${parsedMain.upperMin ?? "-"} ${parsedMain.start}/${parsedMain.target}`
    : "-"
  const expected = opts.expected
  const expText = expected
    ? `${expected.bound}:${expected.previousMin}->${expected.currentMin} delta=${expected.deltaMin > 0 ? "+" : ""}${expected.deltaMin} ${expected.direction}`
    : "none"
  const parts = [
    `[${engine}] replay ${vp.width}x${vp.height} ${vp.mobile ? "touch" : "desktop"}`,
    `case=${sc.slug} role=${role} step=${step}`,
    `now=${opts.now} (${new Date(opts.now).toISOString()})`,
  ]
  if (opts.fromNow !== undefined) parts.push(`fromNow=${opts.fromNow} (${new Date(opts.fromNow).toISOString()})`)
  if (opts.fromMain !== undefined) parts.push(`fromMain=${JSON.stringify(opts.fromMain)}`)
  parts.push(
    `main=${JSON.stringify(dom.mainText)}`,
    `display=${display}`,
    `revision=${dom.hasRevision ? JSON.stringify(dom.revisionText) : "absent"}`,
    `bound=${dom.revisionBound ?? "-"}`,
    `direction=${dom.revisionDirection ?? "-"}`,
    `values=${parsedRev ? `${parsedRev.previousMin}->${parsedRev.currentMin}` : "-"}`,
    `delta=${parsedRev ? `${parsedRev.deltaMin > 0 ? "+" : ""}${parsedRev.deltaMin}` : "-"}`,
    `reason=${parsedRev?.reason !== undefined ? JSON.stringify(parsedRev.reason) : "none"}`,
    `expected=${expText}`,
    `layout=doc=${dom.innerWidth}/${dom.docScrollWidth}px scroll=${dom.scrollContainerWidth}/${dom.scrollContainerScrollWidth}px eta=${dom.hasEtaLine ? fmtRect(dom.etaRect) : "absent"} revision=${dom.hasRevision ? fmtRect(dom.revisionRect) : "absent"} clips=${dom.clippedParts.join(",") || "none"}`,
    `hidden=${opts.hidden ?? dom.wrapperHidden}`,
  )
  if (opts.seen) parts.push(`seen=${opts.seen}`)
  if (opts.shotPath) parts.push(`shot=${opts.shotPath}`)
  emitEvidence(parts.join(" | "))
}

async function openReplayPage(
  page: PageHandle,
  baseUrl: string,
  vp: ViewportSpec,
  sc: ReplayScenario,
  role: ViewerRole,
  nonce: string,
) {
  const url = `${baseUrl}/?replay=${encodeURIComponent(sc.slug)}&role=${role}&w=${vp.width}&n=${encodeURIComponent(nonce)}`
  await page.setViewport(vp.width, vp.height, "dark", false, vp.mobile)
  await page.clearErrors()
  await page.eval("window.__etaDelayReady = undefined; window.__etaDelayError = undefined; window.__etaReplay = undefined").catch(() => {})
  await page.navigate(url)
  await page.waitFor("Boolean(window.__etaDelayReady || window.__etaDelayError)", `replay ${sc.slug} (${role}, ${vp.width}px)`)
  const err = await page.eval<string | undefined>("window.__etaDelayError")
  if (err) throw new Error(`Replay harness failed for ${sc.slug} (${role}): ${err}`)
  await page.waitFor(
    `innerWidth === ${vp.width} && document.readyState === "complete"`,
    `replay layout width ${vp.width}px`,
    8_000,
  )
  await Bun.sleep(150)
}

// /eta/seen acknowledges the first text independently of the revision observer.
// Let the browser deliver intersections for each visible display before advancing
// or taking a picture. WebKit's inspector eval does not await a returned Promise.
async function waitForVisibleReplay(page: PageHandle, tag: string, advance = false) {
  await page.eval(`(() => {
    window.__etaReplayPainted = false
    requestAnimationFrame(() => {
      if (${advance}) window.__etaReplay.setPhase("after")
      const main = document.querySelector(".eta-line-main")
      const observer = new IntersectionObserver(entries => {
        if (!entries.some(entry => entry.isIntersecting)) return
        observer.disconnect()
        requestAnimationFrame(() => {
          window.__etaReplayPainted = document.visibilityState === "visible" && main.isConnected
        })
      })
      observer.observe(main)
    })
  })()`)
  await page.waitFor("window.__etaReplayPainted", tag + " visible estimate")
}

async function settleReplay(page: PageHandle, wantRevision: boolean) {
  await Bun.sleep(120)
  if (!wantRevision) {
    await Bun.sleep(280)
    return
  }
  const end = Date.now() + 2_500
  while (Date.now() < end) {
    const has = await page.eval<boolean>("Boolean(document.querySelector('.eta-line-revision:not([data-delta])'))").catch(() => false)
    if (has) return
    await Bun.sleep(50)
  }
}

function seenSummary(seen: SeenRecord[]): string {
  if (seen.length === 0) return "0"
  return seen.map(rec => JSON.stringify({ method: rec.method, contentType: rec.contentType, quest: rec.quest, form: rec.form, text: rec.text, keys: rec.keys })).join("|")
}

function validateReplaySeen(tag: string, seen: SeenRecord[], expectedText: string, questId: string) {
  assert.equal(seen.length, 1, `${tag}: expected exactly 1 POST /eta/seen (got ${seen.length})`)
  const rec = seen[0]!
  assert.equal(rec.method, "POST", `${tag}: /eta/seen method must be POST`)
  assert.equal(rec.contentType, "application/json", `${tag}: /eta/seen content-type must be application/json`)
  assert.deepEqual(rec.keys.slice().sort(), ["form", "quest", "text"], `${tag}: /eta/seen must not include extra fields`)
  assert.equal(rec.quest, questId, `${tag}: /eta/seen quest mismatch`)
  assert.equal(rec.form, "full", `${tag}: /eta/seen form must be "full"`)
  assert.equal(rec.text, expectedText, `${tag}: /eta/seen must acknowledge the first visible owner estimate`)
}

async function runReplayScenario(
  engine: "chromium" | "webkit",
  page: PageHandle,
  baseUrl: string,
  vp: ViewportSpec,
  sc: ReplayScenario,
  plan: ReplayPlan,
  seenRequests: SeenRecord[],
  nextNonce: () => string,
) {
  const tag = `${engine} replay ${vp.width}x${vp.height} ${sc.slug}`
  const saveShots = Boolean(captureMode) || REQUIRED_REPLAY.has(sc.slug)
  seenRequests.length = 0

  await openReplayPage(page, baseUrl, vp, sc, "owner", nextNonce())
  await waitForVisibleReplay(page, tag + " before")
  {
    const end = Date.now() + 2_500
    while (seenRequests.length === 0 && Date.now() < end) await Bun.sleep(50)
  }
  const beforeDom = await measureDom(page)
  const beforeErrors = await page.takeErrors()
  const beforeShot = saveShots
    ? await saveShot(page, `${engine}-replay-${sc.slug}-before-${vp.width}.png`)
    : undefined
  printReplayObservation(engine, vp, sc, "owner", "before", beforeDom, {
    now: sc.before.now,
    shotPath: beforeShot,
    seen: seenSummary(seenRequests),
  })
  if (!captureMode) {
    checkPageErrors(`${tag} before`, beforeErrors)
    assertLayout(`${tag} before`, vp, beforeDom)
    assertReplayBaseline(`${tag} before`, plan.beforeOwner, beforeDom)
    assertNoRevision(`${tag} before`, plan.beforeOwner!, beforeDom)
    validateReplaySeen(`${tag} before /eta/seen`, seenRequests, plan.beforeOwner!.text, sc.before.quest.id)
  }

  if (sc.mode === "repeat") {
    await page.eval("window.__etaReplay.repeat(3)")
    await settleReplay(page, false)
    const repeatDom = await measureDom(page)
    const repeatErrors = await page.takeErrors()
    const shot = saveShots
      ? await saveShot(page, `${engine}-replay-${sc.slug}-repeat-${vp.width}.png`)
      : undefined
    printReplayObservation(engine, vp, sc, "owner", "repeat", repeatDom, {
      now: sc.after.now,
      fromNow: sc.before.now,
      fromMain: beforeDom.mainText,
      shotPath: shot,
      seen: seenSummary(seenRequests),
    })
    if (!captureMode) {
      checkPageErrors(`${tag} repeat`, repeatErrors)
      assertLayout(`${tag} repeat`, vp, repeatDom)
      assertReplayBaseline(`${tag} repeat`, plan.afterOwner, repeatDom)
      assertNoRevision(`${tag} repeat`, plan.afterOwner!, repeatDom)
      validateReplaySeen(`${tag} repeat /eta/seen`, seenRequests, plan.beforeOwner!.text, sc.before.quest.id)
    }
    return
  }

  if (sc.mode === "hidden") {
    await page.eval("window.__etaReplay.setHidden(true)")
    await Bun.sleep(120)
    await page.eval("window.__etaReplay.setPhase('after')")
    await Bun.sleep(350)
    const hiddenDom = await measureDom(page)
    const hiddenErrors = await page.takeErrors()
    const hiddenShot = captureMode
      ? await saveShot(page, `${engine}-replay-${sc.slug}-hidden-${vp.width}.png`)
      : undefined
    printReplayObservation(engine, vp, sc, "owner", "hidden-after", hiddenDom, {
      now: sc.after.now,
      fromNow: sc.before.now,
      fromMain: beforeDom.mainText,
      expected: plan.expected,
      hidden: true,
      shotPath: hiddenShot,
      seen: seenSummary(seenRequests),
    })
    if (!captureMode) {
      checkPageErrors(`${tag} hidden after`, hiddenErrors)
      assert.equal(hiddenDom.wrapperHidden, true, `${tag} hidden after: wrapper must stay hidden`)
      assertReplayBaseline(`${tag} hidden after`, plan.afterOwner, hiddenDom)
      assert.equal(hiddenDom.hasRevision, false, `${tag} hidden after: hidden display must not create a comparison`)
      assert.equal(hiddenDom.dataRevised, null, `${tag} hidden after: hidden display must not set data-revised`)
      validateReplaySeen(`${tag} hidden after /eta/seen`, seenRequests, plan.beforeOwner!.text, sc.before.quest.id)
    }
    await page.eval("window.__etaReplay.setHidden(false)")
    await waitForVisibleReplay(page, tag + " revealed")
    await settleReplay(page, captureMode !== "before" && Boolean(plan.expected))
    const afterDom = await measureDom(page)
    const afterErrors = await page.takeErrors()
    const afterShot = saveShots
      ? await saveShot(page, `${engine}-replay-${sc.slug}-after-${vp.width}.png`)
      : undefined
    printReplayObservation(engine, vp, sc, "owner", "after", afterDom, {
      now: sc.after.now,
      fromNow: sc.before.now,
      fromMain: beforeDom.mainText,
      expected: plan.expected,
      shotPath: afterShot,
      seen: seenSummary(seenRequests),
    })
    if (!captureMode) {
      checkPageErrors(`${tag} after`, afterErrors)
      assertLayout(`${tag} after`, vp, afterDom)
      assertReplayBaseline(`${tag} after`, plan.afterOwner, afterDom)
      if (plan.expected) assertReplayRevision(`${tag} after`, sc, plan, afterDom)
      else assertNoRevision(`${tag} after`, plan.afterOwner!, afterDom)
      await Bun.sleep(120)
      validateReplaySeen(`${tag} after /eta/seen`, seenRequests, plan.beforeOwner!.text, sc.before.quest.id)
    }
    return
  }

  await waitForVisibleReplay(page, tag + " after", true)
  await settleReplay(page, captureMode !== "before" && Boolean(plan.expected))
  const afterDom = await measureDom(page)
  const afterErrors = await page.takeErrors()
  const afterShot = saveShots
    ? await saveShot(page, `${engine}-replay-${sc.slug}-after-${vp.width}.png`)
    : undefined
  printReplayObservation(engine, vp, sc, "owner", "after", afterDom, {
    now: sc.after.now,
    fromNow: sc.before.now,
    fromMain: beforeDom.mainText,
    expected: plan.expected,
    shotPath: afterShot,
    seen: seenSummary(seenRequests),
  })
  if (!captureMode) {
    checkPageErrors(`${tag} after`, afterErrors)
    assertLayout(`${tag} after`, vp, afterDom)
    assertReplayBaseline(`${tag} after`, plan.afterOwner, afterDom)
    if (plan.expected) assertReplayRevision(`${tag} after`, sc, plan, afterDom)
    else assertNoRevision(`${tag} after`, plan.afterOwner!, afterDom)
    assert.equal(afterDom.wrapperHidden, false, `${tag} after: replay wrapper must be visible`)
    await Bun.sleep(120)
    validateReplaySeen(`${tag} after /eta/seen`, seenRequests, plan.beforeOwner!.text, sc.before.quest.id)

    // A repeated render of the same revised display must not invent another revision or delay reason.
    await page.eval("window.__etaReplay.repeat(2)")
    await Bun.sleep(120)
    const repeatDom = await measureDom(page)
    const repeatErrors = await page.takeErrors()
    checkPageErrors(`${tag} repeat render`, repeatErrors)
    assertLayout(`${tag} repeat render`, vp, repeatDom)
    assertReplayBaseline(`${tag} repeat render`, plan.afterOwner, repeatDom)
    if (plan.expected) {
      assertReplayRevision(`${tag} repeat render`, sc, plan, repeatDom)
      assert.equal(repeatDom.revisionText, afterDom.revisionText, `${tag}: repeated render changed revision text`)
      assert.equal(repeatDom.revisionBound, afterDom.revisionBound, `${tag}: repeated render changed bound`)
      assert.equal(repeatDom.revisionDirection, afterDom.revisionDirection, `${tag}: repeated render changed direction`)
      assert.equal(repeatDom.revisionReason, afterDom.revisionReason, `${tag}: repeated render changed reason`)
    } else {
      assertNoRevision(`${tag} repeat render`, plan.afterOwner!, repeatDom)
    }
    validateReplaySeen(`${tag} repeat render /eta/seen`, seenRequests, plan.beforeOwner!.text, sc.before.quest.id)
  }
}

async function runReplayUnauthorized(
  engine: "chromium" | "webkit",
  page: PageHandle,
  baseUrl: string,
  vp: ViewportSpec,
  sc: ReplayScenario,
  plan: ReplayPlan,
  seenRequests: SeenRecord[],
  nextNonce: () => string,
) {
  for (const role of ["guest", "archived", "member"] as const) {
    const tag = `${engine} replay ${vp.width}x${vp.height} ${sc.slug} ${role}`
    seenRequests.length = 0
    await openReplayPage(page, baseUrl, vp, sc, role, nextNonce())
    await Bun.sleep(250)
    const beforeDom = await measureDom(page)
    await page.eval("window.__etaReplay.setPhase('after')")
    await Bun.sleep(350)
    const afterDom = await measureDom(page)
    const errors = await page.takeErrors()
    const shot = captureMode
      ? await saveShot(page, `${engine}-replay-${sc.slug}-${role}-after-${vp.width}.png`)
      : undefined
    printReplayObservation(engine, vp, sc, role, "after", afterDom, {
      now: sc.after.now,
      fromNow: sc.before.now,
      fromMain: beforeDom.mainText,
      shotPath: shot,
      seen: seenSummary(seenRequests),
    })
    if (captureMode) continue
    checkPageErrors(tag, errors)
    assert.equal(seenRequests.length, 0, `${tag}: unauthorized viewer must not POST /eta/seen`)
    assertLayout(`${tag} before`, vp, beforeDom)
    assertLayout(`${tag} after`, vp, afterDom)
    for (const [phaseName, dom] of [["before", beforeDom], ["after", afterDom]] as const) {
      assert.equal(dom.hasRevision, false, `${tag} ${phaseName}: unauthorized viewer must not see a comparison`)
      assert.equal(dom.dataRevised, null, `${tag} ${phaseName}: unauthorized viewer must not set data-revised`)
      const expected = expectedReplayEta(sc, phaseName, role)
      if (role === "guest" || role === "archived") {
        assert.equal(expected, undefined, `${tag}: excluded viewer must have no eta presentation`)
        assert.equal(dom.hasEtaLine, false, `${tag} ${phaseName}: ${role} must not render .eta-line`)
        const ownerEta = phaseName === "before" ? plan.beforeOwner : plan.afterOwner
        assert.ok(ownerEta, `${tag} ${phaseName}: missing owner eta for leak check`)
        assert.ok(!dom.pageText.includes(ownerEta.text), `${tag} ${phaseName}: leaked full estimate text`)
        if (ownerEta.longer) assert.ok(!dom.pageText.includes(ownerEta.longer), `${tag} ${phaseName}: leaked delay reason`)
        const questProse = `${sc[phaseName].quest.title ?? ""} ${sc[phaseName].quest.wish ?? ""}`
        if (ownerEta.short && !questProse.includes(ownerEta.short)) {
          assert.ok(!dom.pageText.includes(ownerEta.short), `${tag} ${phaseName}: leaked short estimate text`)
        }
      } else {
        assert.ok(expected, `${tag} ${phaseName}: expected member estimate`)
        assert.equal(dom.hasEtaLine, true, `${tag} ${phaseName}: member should still see the forecast`)
        assertReplayBaseline(`${tag} ${phaseName} member`, expected, dom)
        assertNoRevision(`${tag} ${phaseName} member`, expected, dom)
      }
    }
  }
}

async function runEngine(
  engine: "chromium" | "webkit",
  page: PageHandle,
  baseUrl: string,
  cases: DelayCase[],
  picked: ReturnType<typeof pickRequiredCases>,
  seenRequests: SeenRecord[],
  replayScenarios: ReplayScenario[],
  replayPlans: Map<string, ReplayPlan>,
) {
  let seq = 0
  const nextNonce = () => `${engine}-${++seq}`

  // Collect the paired evidence before the much larger single-display matrix.
  // Count only files written by this run, even when the shots directory is reused.
  for (const slug of REQUIRED_REPLAY) {
    const plan = replayPlans.get(slug)
    assert.ok(plan, `${engine}: missing replay plan for ${slug}`)
    for (const vp of VIEWPORTS) {
      await runReplayScenario(engine, page, baseUrl, vp, plan.scenario, plan, seenRequests, nextNonce)
      for (const phase of ["before", "after"]) {
        const file = `${engine}-replay-${slug}-${phase}-${vp.width}.png`
        assert.ok(savedShots.has(file), `Missing owner replay screenshot: ${file}`)
      }
    }
  }
  if (pairsOnly) return

  const captureSet = new Set<DelayCase>(picked.transitions)
  for (const stale of picked.stale) captureSet.add(stale)

  // 1. Capture & verify required transitions (and any stale/ambiguous cases) across 360, 390, and 1440 px.
  for (const vp of VIEWPORTS) {
    for (const c of captureSet) {
      for (const phase of ["before", "after"] as const) {
        const tag = `${engine} ${vp.width}x${vp.height} ${c.slug} ${phase}`
        seenRequests.length = 0
        const dom = await openCase(page, baseUrl, vp, c, phase, "owner", nextNonce())
        const errors = await page.takeErrors()
        const shouldSaveShot = picked.transitions.includes(c) || phase === "after"
        const shotPath = shouldSaveShot
          ? await saveShot(page, `${engine}-${c.slug}-${phase}-${vp.width}.png`)
          : undefined
        printObservation(engine, vp, c, phase, "owner", dom, shotPath)

        if (!captureMode) {
          checkPageErrors(tag, errors)
          assertLayout(tag, vp, dom)
          const est = expectedEta(c, phase, "owner")
          assert.ok(est !== undefined, `${tag}: expected eta() result for owner`)
          assertExactEtaDom(tag, est, dom)

          if (c.slug === picked.angel.slug && phase === "after") {
            assert.equal(est.known, true, `${tag}: confirmed Angel retry must produce a known estimate`)
            assert.ok(est.longer, `${tag}: confirmed Angel retry must include a longer reason`)
            assert.match(
              est.longer,
              /^Takes longer\b.*\bAngel requested a fix\b/i,
              `${tag}: expected confirmed Angel wording, got "${est.longer}"`,
            )
            assert.doesNotMatch(
              est.longer,
              /the Angel found something|takes more time than usual/i,
              `${tag}: old vague wording must not appear ("${est.longer}")`,
            )
          } else if (c.slug === picked.unexplained.slug && phase === "after") {
            const beforeEst = expectedEta(c, "before", "owner")
            assert.ok(beforeEst !== undefined, `${tag}: expected beforeAt eta() result`)
            assert.equal(est.known, true, `${tag}: unexplained delay must still display revised estimate`)
            assert.equal(est.longer, undefined, `${tag}: unexplained delay must not invent a reason (got "${est.longer}")`)
            assertNoDelayLeak(tag, dom)
            assert.ok(
              est.high > beforeEst.high || est.middle > beforeEst.middle || est.text !== beforeEst.text,
              `${tag}: unexplained delay fixture must increase estimate from beforeAt (${beforeEst.text} -> ${est.text})`,
            )
          } else if (picked.stale.includes(c) && phase === "after") {
            assert.equal(est.known, true, `${tag}: stale/ambiguous case must still display revised estimate`)
            assert.equal(est.longer, undefined, `${tag}: stale/ambiguous case must suppress attribution (got "${est.longer}")`)
            assertNoDelayLeak(tag, dom)
          }
        }
      }
    }
  }

  // 2. Also verify any additional cases returned by delayCases() on 390px and 1440px.
  const extras = cases.filter(c => !captureSet.has(c))
  for (const c of extras) {
    for (const vp of [VIEWPORTS[1]!, VIEWPORTS[2]!]) {
      for (const phase of ["before", "after"] as const) {
        const tag = `${engine} ${vp.width}x${vp.height} ${c.slug} ${phase}`
        const dom = await openCase(page, baseUrl, vp, c, phase, "owner", nextNonce())
        const errors = await page.takeErrors()
        printObservation(engine, vp, c, phase, "owner", dom)
        if (!captureMode) {
          checkPageErrors(tag, errors)
          assertLayout(tag, vp, dom)
          const est = expectedEta(c, phase, "owner")
          assert.ok(est !== undefined, `${tag}: expected eta() result for owner`)
          assertExactEtaDom(tag, est, dom)
        }
      }
    }
  }

  // 3. Verify access exclusions and owner /eta/seen authorization on 390x844 phone touch.
  const phoneVp = VIEWPORTS[1]!
  const probeCase = picked.angel
  const ownerAfterEst = expectedEta(probeCase, "after", "owner")
  if (!captureMode) {
    assert.ok(ownerAfterEst !== undefined, `${engine}: owner estimate missing for access checks`)
  }

  for (const role of ["guest", "archived", "member"] as const) {
    const tag = `${engine} ${phoneVp.width}x${phoneVp.height} ${probeCase.slug} after role=${role}`
    seenRequests.length = 0
    const dom = await openCase(page, baseUrl, phoneVp, probeCase, "after", role, nextNonce())
    await Bun.sleep(250)
    const errors = await page.takeErrors()
    printObservation(engine, phoneVp, probeCase, "after", role, dom)

    if (!captureMode && ownerAfterEst) {
      checkPageErrors(tag, errors)
      assertLayout(tag, phoneVp, dom)
      assert.equal(seenRequests.length, 0, `${tag}: non-owner/excluded view must not POST /eta/seen (got ${seenRequests.length})`)
      if (role === "guest" || role === "archived") {
        assert.equal(dom.hasEtaLine, false, `${tag}: ${role} view must not render .eta-line`)
        assert.ok(!dom.pageText.includes(ownerAfterEst.text), `${tag}: ${role} leaked full estimate text`)
        if (ownerAfterEst.longer) {
          assert.ok(!dom.pageText.includes(ownerAfterEst.longer), `${tag}: ${role} leaked delay reason`)
        }
        const questProse = `${probeCase.quest.title ?? ""} ${probeCase.quest.wish ?? ""}`
        if (ownerAfterEst.short && !questProse.includes(ownerAfterEst.short)) {
          assert.ok(!dom.pageText.includes(ownerAfterEst.short), `${tag}: ${role} leaked short estimate text`)
        }
      }
    }
  }

  // Owner presentation acknowledges only the numeric text via /eta/seen (never the delay reason).
  {
    const tag = `${engine} ${phoneVp.width}x${phoneVp.height} ${probeCase.slug} after role=owner /eta/seen`
    seenRequests.length = 0
    const dom = await openCase(page, baseUrl, phoneVp, probeCase, "after", "owner", nextNonce())
    const errors = await page.takeErrors()
    if (ownerAfterEst?.presentation) {
      const end = Date.now() + 2_500
      while (seenRequests.length === 0 && Date.now() < end) await Bun.sleep(50)
    }
    console.log(`[${engine}] ${tag} | visibility=${dom.visibilityState} | seenRequests=${JSON.stringify(seenRequests)}`)
    if (!captureMode && ownerAfterEst) {
      checkPageErrors(tag, errors)
      if (ownerAfterEst.presentation && dom.visibilityState === "visible") {
        assert.equal(seenRequests.length, 1, `${tag}: expected exactly 1 POST /eta/seen for visible owner estimate`)
        const rec = seenRequests[0]!
        assert.equal(rec.method, "POST", `${tag}: /eta/seen method must be POST`)
        assert.equal(rec.contentType, "application/json", `${tag}: /eta/seen content-type must be application/json`)
        assert.deepEqual(rec.keys.slice().sort(), ["form", "quest", "text"], `${tag}: /eta/seen must not include extra fields`)
        assert.equal(rec.quest, ownerAfterEst.presentation.quest, `${tag}: /eta/seen quest mismatch`)
        assert.equal(rec.form, "full", `${tag}: /eta/seen form must be "full"`)
        assert.equal(rec.text, ownerAfterEst.text, `${tag}: /eta/seen text must equal exact eta().text`)
      }
    }
  }

  // 4. Replay consecutive visible owner displays on the same mounted quest page.
  for (const sc of replayScenarios) {
    if (REQUIRED_REPLAY.has(sc.slug)) continue
    const plan = replayPlans.get(sc.slug)
    assert.ok(plan, `${engine}: missing replay plan for ${sc.slug}`)
    const viewports = sc.mode === "hidden" || sc.expect.revision === "auto"
      ? [VIEWPORTS[1]!]
      : [VIEWPORTS[1]!, VIEWPORTS[2]!]
    for (const vp of viewports) {
      await runReplayScenario(engine, page, baseUrl, vp, sc, plan, seenRequests, nextNonce)
    }
  }
  const angelReplay = replayScenarios.find(sc => sc.slug === "angel")
  const angelReplayPlan = replayPlans.get("angel")
  assert.ok(angelReplay && angelReplayPlan, `${engine}: required angel replay scenario missing`)
  await runReplayUnauthorized(engine, page, baseUrl, VIEWPORTS[1]!, angelReplay, angelReplayPlan, seenRequests, nextNonce)
}

const chromeBin = findChromium()
const webkitBin = findWebKit().bin
if (!chromeBin) console.log("Chromium absent: Chromium checks skipped.")
if (!webkitBin) console.log("WebKit absent: WebKit checks skipped.")
if (!chromeBin && !webkitBin) {
  if (pairsOnly) throw new Error("A browser is required for paired owner replay evidence")
  console.log("No browser available: eta-delay page scenario skipped.")
  process.exit(0)
}

const cases = loadCases()
const picked = pickRequiredCases(cases)
const replayScenarios = loadReplayScenarios()
const replayPlans = planReplayCases(replayScenarios)
console.log(
  `eta-delay-page (${captureMode ? `capture=${captureMode}` : "assert"}): ` +
  `cases=${cases.length} angel=${picked.angel.slug} unexplained=${picked.unexplained.slug} ` +
  `stale=${picked.stale.map(c => c.slug).join(",") || "none"} replay=${replayScenarios.length} shots=${shotsRoot}`,
)

// Each fresh document needs one history and one copy of its seeded forecast.
const encodedCases = new Map(cases.map(c => [c.slug, encodeFixtureJson(c)] as const))
const encodedReplays = packReplayFixtures(replayScenarios)
const workDir = mkdtempSync(join(tmpdir(), "ichor-eta-delay-page-"))
const harnessPath = join(workDir, "harness.tsx")
// live.ts connects during module evaluation. Disable that connection before
// importing the page so a failed upgrade cannot close the seeded owner session.
writeFileSync(join(workDir, "fixture-connection.ts"), `
Object.defineProperty(window, "WebSocket", { configurable: true, value: undefined })
`)
writeFileSync(harnessPath, buildHarnessSource())

const seenRequests: SeenRecord[] = []
let liveRequests = 0
let server: Awaited<ReturnType<typeof serveModule>> | undefined

try {
  server = await serveModule({
    entry: harnessPath,
    title: "ETA Delay Page Scenario",
    // live.ts connects during import. A failed /live probe can close the fixture
    // session and erase the previous visible estimate between replay phases.
    bodyHtml: '<script src="/fixture-session.js"></script><div id="app"></div>',
    extraFiles: {
      "/fixture-session.js": { body: "window.WebSocket = undefined", type: "text/javascript" },
    },
    async fetch(req, url) {
      if (url.pathname === "/live") {
        liveRequests++
        return new Response(null, { status: 404 })
      }
      if (url.pathname === "/cases.json") {
        const payload = encodedCases.get(url.searchParams.get("case") ?? "")
        if (!payload) return new Response(null, { status: 404 })
        return new Response(payload, {
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        })
      }
      if (url.pathname === "/replay.json") {
        return new Response(encodedReplays, {
          headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
        })
      }
      if (url.pathname === "/eta/seen" && req.method === "POST") {
        let body: Record<string, unknown> = {}
        try { body = JSON.parse(await req.text()) as Record<string, unknown> } catch {}
        seenRequests.push({
          method: req.method,
          contentType: req.headers.get("content-type") ?? "",
          keys: Object.keys(body),
          quest: body.quest,
          form: body.form,
          text: body.text,
        })
        return new Response(null, { status: 204 })
      }
    },
  })

  const engines: Array<["chromium" | "webkit", string]> = []
  if (chromeBin) engines.push(["chromium", chromeBin])
  if (webkitBin) engines.push(["webkit", webkitBin])

  for (const [engine, bin] of engines) {
    const profileDir = mkdtempSync(join(tmpdir(), `ichor-eta-delay-${engine}-`))
    const browser = engine === "chromium"
      ? await ChromiumBrowser.launch(bin, profileDir)
      : await WebKitBrowser.launch(bin)
    try {
      const page = await browser.newPage({ ignoreHttpErrors: true })
      try {
        await runEngine(engine, page, server.url, cases, picked, seenRequests, replayScenarios, replayPlans)
        assert.equal(liveRequests, 0, `${engine}: isolated ETA fixtures must never connect to /live`)
        console.log(`ok   ${engine} (${captureMode ? `capture=${captureMode}` : "assert"})`)
      } finally {
        await page.close().catch(() => {})
      }
    } finally {
      await browser.close().catch(() => {})
      rmSync(profileDir, { recursive: true, force: true })
    }
  }

  console.log(
    captureMode
      ? `eta-delay-page capture=${captureMode} finished: shots saved under ${shotsRoot}`
      : pairsOnly ? `Owner replay pairs passed, screenshots saved under ${shotsRoot}`
      : "eta-delay-page checks passed: confirmed Angel retry, unexplained delay, stale suppression, access exclusions, /eta/seen and layout verified; repeated owner-display replay verified.",
  )
} finally {
  if (evidenceLines.length > 0) {
    try {
      mkdirSync(shotsRoot, { recursive: true })
      await Bun.write(join(shotsRoot, "replay-evidence.txt"), evidenceLines.join("\n") + "\n")
    } catch {}
  }
  server?.close()
  rmSync(workDir, { recursive: true, force: true })
}
