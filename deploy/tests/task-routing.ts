/**
 * Focused policy tests for src/task-routing.ts with injected RoutingEnv:
 * precedence, overlapping rules, Leader rule marks, coincidental words, multi-version DeepSeek,
 * positive catalog evidence, multiple servers, limits, ask/auto fallback, safe waits,
 * intermediate/incomplete assessments, and Angel strength & independence.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CATALOG_FRESH_MS, type Model, type ModelList, type ServerCatalog } from "../../src/model-list.ts"
import { splitModel } from "../../src/model-words.ts"
import type { RoutingEnv } from "../../src/task-routing.ts"
import type { Project, Server, Task, TeachRule } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-task-routing-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

type TaskInput = Partial<Task> & {
  title: string
  brief: string
  hard?: 1 | 2 | 3 | 4 | 5
  risk?: "low" | "high"
  riskWhy?: string
  modelSource?: "owner" | "rule" | "automatic"
}

const OPUS = "claudeAgent/claude-opus-5-6:high"
const OPUS_MED = "claudeAgent/claude-opus-5-6:medium"
const FABLE = "claudeAgent/claude-fable-1:high"
const SONNET = "claudeAgent/claude-sonnet-5-6:medium"
const HAIKU = "claudeAgent/claude-haiku-5-5:low"
const NEON = "antigravity/gemini-4-neon:high"
const HELIUM = "antigravity/gemini-4-helium:low"
const HYDROGEN = "antigravity/gemini-4-hydrogen:low"
const ASTRA = "codex/gpt-6.3-astra:medium"
const SOL = "codex/gpt-6-sol:high"
const TERRA = "codex/gpt-6-terra:medium"
const LUNA = "codex/gpt-6-luna:low"
const GLM = "opencode/zai-coding-plan/glm-5.4:high"
const GLM_FLASH = "opencode/glm-5-flash"
const DS_FLASH_41 = "opencode/deepseek-v4.1-flash"
const DS_FLASH_42 = "opencode/deepseek-v4.2-flash"
const DS_PRO_41 = "opencode/deepseek-v4.1-pro"
const DS_UNLISTED = "opencode/deepseek-v9-flash"
const LEGACY = "legacyProv/old-typed-model:high"

let code = 0
try {
  const { START } = await import("../../src/teach.ts")
  const { isStrongModel, routeAngel, routeTask } = await import("../../src/task-routing.ts")

  const now = Date.now()
  const srv = (id: string, extra: Partial<Server> = {}): Server => ({
    id,
    ssh: null,
    on: true,
    load: { at: now, online: true, cores: 8, load1: 1, freeGb: 16, totalGb: 32, diskGb: 100 },
    ...extra,
  })
  const catServer = (id: string, extra: Partial<ServerCatalog> = {}): ServerCatalog => ({
    id,
    at: now,
    goodAt: now,
    ok: true,
    more: 0,
    ...extra,
  })
  const modelRow = (spec: string, serverRows: Model["servers"]): Model => {
    const { key, id } = splitModel(spec)
    return { key, name: id, maker: "x", levels: ["low", "medium", "high"], level: "medium", servers: serverRows, star: false }
  }

  const alpha = srv("alpha")
  const beta = srv("beta")
  const godsOnly = srv("gods", { only: "gods" })
  const disabled = srv("off", { on: false })
  const offline = srv("down", { load: { at: now, online: false, cores: 4, load1: 0, freeGb: 8, totalGb: 16 } })
  const asleep = srv("rent-sleep", { rented: { instance: "i1", state: "asleep", made: now - 10_000, project: "p1" } })
  const otherRent = srv("rent-other", { rented: { instance: "i2", state: "awake", made: now - 10_000, project: "p2" } })

  const baseList = (): ModelList => ({
    at: now,
    servers: [catServer("alpha"), catServer("beta")],
    models: [
      modelRow(OPUS, [{ id: "alpha", can: true, listed: true }, { id: "beta", can: true, listed: true }]),
      modelRow(SONNET, [{ id: "alpha", can: true, listed: true }, { id: "beta", can: true, listed: true }]),
      modelRow(NEON, [{ id: "alpha", can: true, listed: true }]),
      modelRow(ASTRA, [{ id: "beta", can: true, listed: true }]),
      modelRow(DS_FLASH_42, [{ id: "alpha", can: true, listed: true }]),
      modelRow(DS_FLASH_41, [{ id: "alpha", can: true, listed: true }, { id: "beta", can: true, listed: true }]),
      modelRow(DS_PRO_41, [{ id: "beta", can: true, listed: true }]),
    ],
  })

  const makeEnv = (overrides: Partial<RoutingEnv> = {}): RoutingEnv => ({
    rules: [...START],
    list: baseList(),
    servers: [alpha, beta, godsOnly, disabled, offline, asleep, otherRent],
    limited: () => false,
    canRun: () => true,
    ...overrides,
  })

  const makeProject = (overrides: Partial<Project> = {}): Project => ({
    id: "p1",
    name: "Lantern",
    url: "",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: { god: OPUS_MED, leader: OPUS, party: OPUS_MED, judge: OPUS, helper: HAIKU },
    allowed: {
      party: [ASTRA, NEON, SONNET, DS_FLASH_41, DS_FLASH_42, DS_PRO_41],
      judge: [ASTRA, NEON, DS_FLASH_42],
    },
    ...overrides,
  })

  const everydayTask = (overrides: Partial<TaskInput> = {}): TaskInput => ({
    title: "Add unit test for duration helper",
    brief: "Cover edge cases for formatDuration in one test file.",
    role: "tester",
    hard: 2,
    risk: "low",
    riskWhy: "Pure unit test with no engine or storage changes.",
    ...overrides,
  })

  const hardTask = (overrides: Partial<TaskInput> = {}): TaskInput => ({
    title: "Fix store lock race",
    brief: "Prevent concurrent writes from corrupting SQLite store state.",
    role: "builder",
    files: ["src/store.ts"],
    hard: 5,
    risk: "high",
    riskWhy: "Touches persistent storage concurrency.",
    ...overrides,
  })

  // 1. Conservative isStrongModel classification.
  for (const strong of [FABLE, OPUS, OPUS_MED, SONNET, NEON, ASTRA, SOL]) {
    need(isStrongModel(strong), `Expected strong model: ${strong}`)
  }
  for (const notStrong of [DS_FLASH_41, DS_FLASH_42, DS_PRO_41, HAIKU, HELIUM, HYDROGEN, TERRA, LUNA, GLM, GLM_FLASH, LEGACY, "custom/unknown", ""]) {
    need(!isStrongModel(notStrong), `Expected non-strong model: ${notStrong}`)
  }

  // 2. Clear low-risk everyday work routes to DeepSeek Flash (newest working version) then Pro.
  {
    const p = makeProject()
    const env = makeEnv()
    const r1 = routeTask(p, everydayTask(), undefined, env)
    need("model" in r1 && r1.model === DS_FLASH_42 && r1.modelSource === "automatic" && r1.modelWhy.length > 0,
      `Expected newest working DeepSeek Flash, got: ${JSON.stringify(r1)}`)

    // Fast lane (q.small) without raw hard/risk still routes low-risk work to DeepSeek Flash.
    const rSmall = routeTask(p, { title: "Adjust tooltip delay", brief: "Change tooltip open delay from 350ms to 250ms." }, { small: true }, env)
    need("model" in rSmall && rSmall.model === DS_FLASH_42 && rSmall.modelSource === "automatic",
      `Expected fast-lane everyday task on DeepSeek Flash, got: ${JSON.stringify(rSmall)}`)

    // Fast lane sensitive operations and new routing engine paths must NEVER bypass to DeepSeek via wording cues.
    for (const riskyFast of [
      { title: "Copy the production database to staging", brief: "Copy the production database to staging" },
      { title: "Double the subscription price and update the label", brief: "Double the subscription price and update the label" },
      { title: "Change the fallback in src/task-routing.ts", brief: "Change the fallback in src/task-routing.ts" },
      { title: "Update matching in src/task-routing-match.ts", brief: "Adjust rule matcher in src/task-routing-match.ts" },
      { title: "Adjust dispatch in src/task-dispatch.ts", brief: "Update chosenFields in src/task-dispatch.ts" },
    ]) {
      const rRiskyFast = routeTask(p, riskyFast, { small: true }, env)
      need("model" in rRiskyFast && rRiskyFast.model === OPUS_MED && isStrongModel(rRiskyFast.model),
        `Fast-lane sensitive task "${riskyFast.title}" must use strong model, got: ${JSON.stringify(rRiskyFast)}`)
    }

    // Genuine wording-only edits mentioning sensitive terms still stay low-risk everyday on DeepSeek Flash.
    for (const safeWord of [
      { title: "Fix typo in sign-in help text", brief: "Fix spelling of 'password' in docs/help.md", files: ["docs/help.md"] },
      { title: "Rename payment button label", brief: "Change button label text from 'Pay' to 'Pay now' in src/web/labels.ts", files: ["src/web/labels.ts"] },
      { title: "Update billing FAQ wording", brief: "Clarify invoice wording in README.md", files: ["README.md"] },
    ]) {
      const rSafeWord = routeTask(p, safeWord, { small: true }, env)
      need("model" in rSafeWord && rSafeWord.model === DS_FLASH_42,
        `Genuine wording-only fast-lane task "${safeWord.title}" should still use DeepSeek Flash, got: ${JSON.stringify(rSafeWord)}`)
    }

    // When newest Flash is at limit, examine all eligible versions and pick older working Flash before Pro.
    const rOlderFlash = routeTask(p, everydayTask(), undefined, makeEnv({ limited: m => splitModel(m).key === splitModel(DS_FLASH_42).key }))
    need("model" in rOlderFlash && rOlderFlash.model === DS_FLASH_41,
      `Expected older working Flash ${DS_FLASH_41}, got: ${JSON.stringify(rOlderFlash)}`)

    // When all Flash versions are limited, fall through to working DeepSeek Pro.
    const rPro = routeTask(p, everydayTask(), undefined, makeEnv({
      limited: m => [splitModel(DS_FLASH_42).key, splitModel(DS_FLASH_41).key].includes(splitModel(m).key),
    }))
    need("model" in rPro && rPro.model === DS_PRO_41 && rPro.modelSource === "automatic",
      `Expected DeepSeek Pro when Flash versions are limited, got: ${JSON.stringify(rPro)}`)
  }

  // 3. Precedence: q.own > q.instead > allowed owner-named t.model > rules > automatic.
  {
    const p = makeProject()
    const env = makeEnv()
    const tWithModel = everydayTask({ model: ASTRA, title: "Measure search latency", brief: "Benchmark search latency" })

    // q.own overrides q.instead, t.model, rules, and automatic (even if model is outside allowed.party).
    const rOwn = routeTask(p, tWithModel, { own: { party: FABLE }, instead: { party: SONNET } }, makeEnv({
      list: { ...baseList(), models: [...baseList().models, modelRow(FABLE, [{ id: "alpha", can: true, listed: true }])] },
    }))
    need("model" in rOwn && rOwn.model === FABLE && rOwn.modelSource === "owner",
      `q.own must win over everything, got: ${JSON.stringify(rOwn)}`)

    // q.instead (when allowed) overrides t.model, rules, and automatic.
    const rInstead = routeTask(p, tWithModel, { instead: { party: SONNET } }, env)
    need("model" in rInstead && rInstead.model === SONNET && rInstead.modelSource === "owner",
      `Allowed q.instead must beat t.model and rules, got: ${JSON.stringify(rInstead)}`)

    // Disallowed q.instead is ignored; allowed owner-named t.model wins next.
    const rNamed = routeTask(p, tWithModel, { instead: { party: FABLE } }, env)
    need("model" in rNamed && rNamed.model === ASTRA && rNamed.modelSource === "owner",
      `Allowed t.model must win over rules when q.instead is disallowed, got: ${JSON.stringify(rNamed)}`)

    // Disallowed t.model never adds permission; falls through to matching rule / automatic.
    const rDisallowed = routeTask(p, everydayTask({ model: FABLE }), undefined, env)
    need("model" in rDisallowed && rDisallowed.model === DS_FLASH_42 && rDisallowed.modelSource === "automatic",
      `Disallowed t.model must be ignored, got: ${JSON.stringify(rDisallowed)}`)

    // Persisted automatic selection is NOT mistaken for an owner override when Flash hits its limit.
    const rReEval = routeTask(p, everydayTask({ model: DS_FLASH_42, modelSource: "automatic" }), undefined, makeEnv({
      limited: m => splitModel(m).key === splitModel(DS_FLASH_42).key,
    }))
    need("model" in rReEval && rReEval.model === DS_FLASH_41 && rReEval.modelSource === "automatic",
      `Automatic t.model must re-evaluate instead of acting as owner override, got: ${JSON.stringify(rReEval)}`)
  }

  // 4. Overlapping rules (card order), Leader rule marks (stable id), unusable rules, and coincidental words.
  {
    const p = makeProject()
    const overlapRules: TeachRule[] = [
      { id: "first-latency", model: NEON, name: "Neon First", for: "Latency profiling", examples: [] },
      { id: "second-latency", model: ASTRA, name: "Astra Second", for: "Latency profiling and dashboard layout", examples: ["Latency profiling dashboard layout"] },
    ]
    const rOverlap = routeTask(
      p,
      everydayTask({ title: "Latency profiling dashboard layout", brief: "Profile latency and layout" }),
      undefined,
      makeEnv({ rules: overlapRules }),
    )
    need("model" in rOverlap && rOverlap.model === NEON && rOverlap.rule?.id === "first-latency" && rOverlap.modelSource === "rule",
      `First applicable rule in card order must win, got: ${JSON.stringify(rOverlap)}`)

    // Valid Leader rule mark respected by stable id even after card order changes.
    const reordered = [overlapRules[1]!, overlapRules[0]!]
    const rMark = routeTask(
      p,
      everydayTask({ title: "General tweak", brief: "Small adjustment", rule: { id: "first-latency", name: "Neon First", for: "Latency profiling" } }),
      undefined,
      makeEnv({ rules: reordered }),
    )
    need("model" in rMark && rMark.model === NEON && rMark.rule?.id === "first-latency" && rMark.modelSource === "rule",
      `Valid Leader rule mark must resolve by stable id, got: ${JSON.stringify(rMark)}`)

    // Unusable Leader rule mark preserves rule + stands explanation while falling back cleanly.
    const noAstra = makeProject({ allowed: { party: [NEON, SONNET, DS_FLASH_41, DS_PRO_41], judge: [OPUS, NEON] } })
    const rUnusable = routeTask(
      noAstra,
      everydayTask({ title: "Make settings card tidier", brief: "Tidy spacing", rule: { id: "ui", name: "GPT Astra", for: START[1]!.for } }),
      undefined,
      makeEnv(),
    )
    need("model" in rUnusable && rUnusable.model === DS_FLASH_41 && rUnusable.rule?.id === "ui" && rUnusable.stands?.why === "allow" && rUnusable.stands.for === "GPT Astra",
      `Unusable rule must preserve rule & stands while routing everyday work to DeepSeek, got: ${JSON.stringify(rUnusable)}`)

    // Coincidental words ("page", "write", "small", "phone") must NOT invent ui/benchmarks/code/media rules.
    for (const trap of [
      { title: "Fix typo on the help page", brief: "Correct spelling in help text." },
      { title: "Write a simple unit test", brief: "Verify date helper output." },
      { title: "Small label tweak on phone view", brief: "Adjust text truncation." },
    ]) {
      const rTrap = routeTask(p, everydayTask(trap), undefined, makeEnv())
      need("model" in rTrap && rTrap.model === DS_FLASH_42, `Coincidental words must not trigger high-model rule for "${trap.title}": ${JSON.stringify(rTrap)}`)
    }
  }

  // 5. Multiple servers, server rules, server-specific limits, and positive catalog evidence (canRun alone insufficient).
  {
    // Project allows ONLY beta: DS_FLASH_42 is only on alpha, so must pick DS_FLASH_41 on beta.
    const onlyBeta = makeProject({ rule: "only", servers: ["beta"] })
    const rBeta = routeTask(onlyBeta, everydayTask(), undefined, makeEnv())
    need("model" in rBeta && rBeta.model === DS_FLASH_41, `Only-beta project must pick beta model ${DS_FLASH_41}, got: ${JSON.stringify(rBeta)}`)

    // Server-specific `until` limit on beta for DS_FLASH_41 -> must fall through to DS_PRO_41 on beta.
    const betaLimitedList = baseList()
    betaLimitedList.models = betaLimitedList.models.map(m => m.key === splitModel(DS_FLASH_41).key
      ? { ...m, servers: [{ id: "alpha", can: true, listed: true }, { id: "beta", can: true, listed: true, until: now + 60_000 }] }
      : m)
    const rSrvUntil = routeTask(onlyBeta, everydayTask(), undefined, makeEnv({ list: betaLimitedList }))
    need("model" in rSrvUntil && rSrvUntil.model === DS_PRO_41, `Server-specific until must skip limited server and pick Pro, got: ${JSON.stringify(rSrvUntil)}`)

    // Unlisted DeepSeek model where canRun returns true MUST NOT be auto-selected.
    const unlistedProj = makeProject({ allowed: { party: [DS_UNLISTED] } })
    const rUnlisted = routeTask(unlistedProj, everydayTask(), undefined, makeEnv({ canRun: () => true }))
    need("wait" in rUnlisted && rUnlisted.cause === "owner",
      `Unlisted DeepSeek must not be auto-selected even when canRun=true, got: ${JSON.stringify(rUnlisted)}`)

    // Stale catalog or failed refresh invalidates positive catalog evidence for automatic DeepSeek.
    const staleList: ModelList = {
      ...baseList(),
      servers: [
        catServer("alpha", { goodAt: now - CATALOG_FRESH_MS - 10_000 }),
        catServer("beta", { ok: false, why: "Server did not answer" }),
      ],
    }
    const rStale = routeTask(makeProject(), everydayTask(), undefined, makeEnv({ list: staleList }))
    need("wait" in rStale && rStale.cause === "owner",
      `Stale/failed catalog must block automatic DeepSeek instead of spending high model, got: ${JSON.stringify(rStale)}`)

    // Gods-only, disabled, offline, sleeping rented, and other-project rented servers are never eligible.
    const badServersEnv = makeEnv({
      servers: [godsOnly, disabled, offline, asleep, otherRent],
      list: {
        at: now,
        servers: [catServer("gods"), catServer("off"), catServer("down"), catServer("rent-sleep"), catServer("rent-other")],
        models: [modelRow(DS_FLASH_42, [{ id: "gods", can: true, listed: true }, { id: "rent-sleep", can: true, listed: true }])],
      },
    })
    const rNoSrv = routeTask(makeProject(), everydayTask(), undefined, badServersEnv)
    need("wait" in rNoSrv && rNoSrv.cause === "owner", `Non-approved servers must not run tasks, got: ${JSON.stringify(rNoSrv)}`)
  }

  // 6. Safe waits: ordinary work NEVER borrows a high model when cheap capacity runs out (even under fallback: "auto").
  {
    const allDsLimited = (m: string) => [DS_FLASH_41, DS_FLASH_42, DS_PRO_41].some(ds => splitModel(ds).key === splitModel(m).key)
    for (const fallback of [undefined, "ask", "auto"] as const) {
      const p = makeProject({ fallback })
      const rWait = routeTask(p, everydayTask(), undefined, makeEnv({ limited: allDsLimited }))
      need("wait" in rWait && rWait.cause === "limit",
        `Everyday task must wait with cause=limit when DeepSeek hits limit (fallback=${String(fallback)}), got: ${JSON.stringify(rWait)}`)
      if (fallback === "ask") {
        need(!!rWait.wants && rWait.wants.tier === "party", `ask mode should offer explicit owner wants, got: ${JSON.stringify(rWait)}`)
      }
    }

    // Workspace with strong party default and NO DeepSeek allowed waits instead of silently spending Opus.
    const noDsAllowed = makeProject({ allowed: { party: [ASTRA, NEON] } })
    const rNoDs = routeTask(noDsAllowed, everydayTask(), undefined, makeEnv())
    need("wait" in rNoDs && rNoDs.cause === "owner",
      `Everyday task must not silently spend strong default when no DeepSeek is allowed, got: ${JSON.stringify(rNoDs)}`)
  }

  // 7. Hard 4-5, high-risk, intermediate (hard 3), incomplete assessments, and ask/auto fallback on strong models.
  {
    const pAsk = makeProject({ fallback: "ask" })
    const pAuto = makeProject({ fallback: "auto" })
    const env = makeEnv()

    // Hard 5 / high-risk routes to strong Party model (Opus), never DeepSeek.
    const rHard = routeTask(pAsk, hardTask(), undefined, env)
    need("model" in rHard && rHard.model === OPUS_MED && isStrongModel(rHard.model),
      `Hard/high-risk task must use strong model, got: ${JSON.stringify(rHard)}`)

    // Low hard (1) but high risk still requires strong model.
    const rHighRisk = routeTask(pAsk, everydayTask({ hard: 1, risk: "high", riskWhy: "Modifies OAuth sign-in check." }), undefined, env)
    need("model" in rHighRisk && isStrongModel(rHighRisk.model),
      `High-risk task must use strong model even with hard=1, got: ${JSON.stringify(rHighRisk)}`)

    // Intermediate (hard 3, low risk) uses documented conservative strong policy.
    const rMid = routeTask(pAsk, everydayTask({ hard: 3, risk: "low", riskWhy: "Multi-file refactor." }), undefined, env)
    need("model" in rMid && isStrongModel(rMid.model) && rMid.modelWhy.toLowerCase().includes("intermediate"),
      `Intermediate task must follow explicit strong policy, got: ${JSON.stringify(rMid)}`)

    // Incomplete assessment (older plan without hard/risk on non-small quest) stays conservative on strong model.
    const rOld = routeTask(pAsk, { title: "Older plan task", brief: "Update helper formatting." }, undefined, env)
    need("model" in rOld && isStrongModel(rOld.model),
      `Incomplete assessment must stay conservative on strong model, got: ${JSON.stringify(rOld)}`)

    // Limit on primary strong model: ask waits with strong-only wants; auto switches to next strong model (never DeepSeek).
    const opusLimited = makeEnv({ limited: m => splitModel(m).key === splitModel(OPUS).key })
    const rHardAsk = routeTask(pAsk, hardTask(), undefined, opusLimited)
    need("wait" in rHardAsk && !!rHardAsk.wants && rHardAsk.wants.models.every(x => isStrongModel(x.model)),
      `Hard task ask-wait must only offer strong candidates, got: ${JSON.stringify(rHardAsk)}`)
    const rHardAuto = routeTask(pAuto, hardTask(), undefined, opusLimited)
    need("model" in rHardAuto && rHardAuto.model === ASTRA && isStrongModel(rHardAuto.model),
      `Hard task auto-fallback must pick next strong model ${ASTRA}, got: ${JSON.stringify(rHardAuto)}`)

    // Hard task when ONLY cheap models are allowed waits instead of running on DeepSeek.
    const cheapOnly = makeProject({ models: { god: OPUS_MED, leader: OPUS, party: DS_FLASH_42, judge: OPUS, helper: HAIKU }, allowed: { party: [DS_PRO_41] } })
    const rCheapHard = routeTask(cheapOnly, hardTask(), undefined, env)
    need("wait" in rCheapHard && rCheapHard.cause === "owner",
      `Hard task must not run on cheap-only party models, got: ${JSON.stringify(rCheapHard)}`)
  }

  // 8. Angel selection: separate, strong, independent when permitted, honors explicit policy.
  {
    const env = makeEnv()

    // Everyday quest built by DeepSeek gets strong primary Angel (Opus).
    const a1 = routeAngel(makeProject(), {}, [DS_FLASH_42], env)
    need("model" in a1 && a1.model === OPUS && isStrongModel(a1.model), `Expected strong Angel ${OPUS}, got: ${JSON.stringify(a1)}`)

    // Built by Opus, fallback undefined/auto -> prefers independent strong base model (Astra), skipping DeepSeek in allowed.judge.
    const aIndep = routeAngel(makeProject({ allowed: { judge: [DS_FLASH_42, ASTRA, NEON] } }), {}, [OPUS_MED], env)
    need("model" in aIndep && aIndep.model === ASTRA && isStrongModel(aIndep.model),
      `Expected independent strong Angel ${ASTRA}, got: ${JSON.stringify(aIndep)}`)

    // Built by Opus, fallback: "ask" -> honors owner's explicit Angel policy (keeps Opus while free).
    const aAskPolicy = routeAngel(makeProject({ fallback: "ask", allowed: { judge: [ASTRA] } }), {}, [OPUS_MED], env)
    need("model" in aAskPolicy && aAskPolicy.model === OPUS,
      `fallback=ask must honor owner's chosen Angel ${OPUS}, got: ${JSON.stringify(aAskPolicy)}`)

    // Explicit q.own.judge stays even when it built the quest and fallback is auto.
    const aOwn = routeAngel(makeProject({ fallback: "auto", allowed: { judge: [ASTRA] } }), { own: { judge: OPUS } }, [OPUS_MED], env)
    need("model" in aOwn && aOwn.model === OPUS, `q.own.judge must be honored, got: ${JSON.stringify(aOwn)}`)

    // Deliberate q.instead.judge is honored.
    const aInstead = routeAngel(makeProject(), { instead: { judge: NEON } }, [OPUS_MED], env)
    need("model" in aInstead && aInstead.model === NEON, `q.instead.judge must be honored, got: ${JSON.stringify(aInstead)}`)

    // Cheap-only Angel settings wait rather than running Angel on DeepSeek.
    const cheapAngel = makeProject({ models: { god: OPUS_MED, leader: OPUS, party: OPUS_MED, judge: DS_FLASH_42, helper: HAIKU }, allowed: { judge: [DS_PRO_41] } })
    const aCheap = routeAngel(cheapAngel, {}, [DS_FLASH_42], env)
    need("wait" in aCheap && aCheap.cause === "owner", `Angel must never use cheap models, got: ${JSON.stringify(aCheap)}`)

    // Strong primary Angel at limit with only cheap fallback waits with cause=limit (never falls back to DeepSeek or Party).
    const noStrongAlt = makeProject({ fallback: "auto", allowed: { party: [ASTRA, NEON], judge: [DS_FLASH_42] } })
    const aLimit = routeAngel(noStrongAlt, {}, [DS_FLASH_42], makeEnv({ limited: m => splitModel(m).key === splitModel(OPUS).key }))
    need("wait" in aLimit && aLimit.cause === "limit", `Angel must wait on limit instead of cheap or party fallback, got: ${JSON.stringify(aLimit)}`)

    // Multi-server Angel check: only-beta skips Neon (alpha-only) and picks Astra (beta).
    const betaAngel = makeProject({ rule: "only", servers: ["beta"], models: { god: OPUS_MED, leader: OPUS, party: OPUS_MED, judge: NEON, helper: HAIKU }, allowed: { judge: [ASTRA] } })
    const aBeta = routeAngel(betaAngel, {}, [DS_FLASH_41], env)
    need("model" in aBeta && aBeta.model === ASTRA, `Only-beta Angel must skip alpha-only Neon and pick beta Astra, got: ${JSON.stringify(aBeta)}`)
  }

  console.log("ok task-routing: precedence, overlapping rules, catalog evidence, multi-server eligibility, safe waits, limits, and Angel independence verified")
} catch (e) {
  console.error(e)
  code = 1
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(code)
