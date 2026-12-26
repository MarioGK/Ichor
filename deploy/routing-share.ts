/**
 * Reproducible high-model share comparison between:
 * - Baseline (commit 719c16c532f774c7d4aace783731869be6043e0772b83d1b84392ad082f5ec2b):
 *   real `choose` + `fitModels` (src/teach.ts) + `pick` (src/models.ts) composition
 * - New routing: real `routeTask` (src/task-routing.ts)
 *
 * Uses one immutable fixture set covering every everyday category, hard/sensitive changes,
 * and owner overrides, fed identically (tasks, rules, catalog, permissions, limits) to both paths.
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Model, ModelList } from "../src/model-list.ts"
import { splitModel } from "../src/model-words.ts"
import type { RoutingEnv } from "../src/task-routing.ts"
import type { Project, Quest, Role, Server, Task, TeachRule } from "../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-routing-share-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const OPUS = "claudeAgent/claude-opus-5-6:medium"
const OPUS_HIGH = "claudeAgent/claude-opus-5-6:high"
const SONNET = "claudeAgent/claude-sonnet-5-6:medium"
const HAIKU = "claudeAgent/claude-haiku-5-5:low"
const NEON = "antigravity/gemini-4-neon:high"
const ASTRA = "codex/gpt-6.3-astra:medium"
const DS_FLASH = "opencode/deepseek-v4.2-flash"
const DS_PRO = "opencode/deepseek-v4.1-pro"

type SampleQuest = {
  readonly id: string
  readonly category: "everyday" | "hard-sensitive" | "owner-override"
  readonly name: string
  readonly task: Readonly<Partial<Task> & {
    title: string
    brief: string
    role: Role
    files?: readonly string[]
    hard: 1 | 2 | 3 | 4 | 5
    risk: "low" | "high"
    riskWhy: string
  }>
  readonly rawRule?: string
  readonly quest?: Readonly<Partial<Quest>>
  readonly limits?: readonly string[]
  readonly expectOld: string
  readonly expectNew: string
}

function freezeDeep<T>(value: T): T {
  if (value && typeof value === "object") {
    Object.freeze(value)
    for (const v of Object.values(value as Record<string, unknown>)) freezeDeep(v)
  }
  return value
}

const FIXTURES: readonly SampleQuest[] = freezeDeep<SampleQuest[]>([
  // Everyday categories (6)
  {
    id: "everyday-lookup",
    category: "everyday",
    name: "Lookup timeout constant",
    task: {
      title: "Find timeout constant",
      brief: "Locate where the request timeout constant is defined and report its value.",
      role: "scout",
      hard: 1,
      risk: "low",
      riskWhy: "Read-only lookup with no edits.",
    },
    expectOld: OPUS,
    expectNew: DS_FLASH,
  },
  {
    id: "everyday-wording",
    category: "everyday",
    name: "Clarify empty state wording",
    task: {
      title: "Clarify empty state wording",
      brief: "Shorten the empty list sentence so it fits on one mobile line.",
      role: "builder",
      files: ["src/web/game/empty.tsx"],
      hard: 1,
      risk: "low",
      riskWhy: "Copy-only wording edit.",
    },
    expectOld: OPUS,
    expectNew: DS_FLASH,
  },
  {
    id: "everyday-small",
    category: "everyday",
    name: "Clear small fast-lane change",
    task: {
      title: "Adjust tooltip delay constant",
      brief: "Change tooltip open delay from 350 ms to 250 ms.",
      role: "builder",
      files: ["src/web/game/tooltip.ts"],
      hard: 2,
      risk: "low",
      riskWhy: "Single isolated constant adjustment.",
    },
    quest: { small: true },
    expectOld: OPUS,
    expectNew: DS_FLASH,
  },
  {
    id: "everyday-test",
    category: "everyday",
    name: "Simple unit test",
    task: {
      title: "Add unit test for duration formatter",
      brief: "Cover zero, seconds, and hours cases for formatDuration.",
      role: "tester",
      files: ["deploy/tests/duration.ts"],
      hard: 2,
      risk: "low",
      riskWhy: "Pure unit test without runtime risk.",
    },
    expectOld: OPUS,
    expectNew: DS_FLASH,
  },
  {
    id: "everyday-flash-limit",
    category: "everyday",
    name: "Everyday copy fix with Flash limited",
    task: {
      title: "Fix typo in help copy",
      brief: "Replace 'recieve' with 'receive' in the onboarding hint.",
      role: "builder",
      files: ["src/web/game/hint.tsx"],
      hard: 1,
      risk: "low",
      riskWhy: "Single typo fix in static text.",
    },
    limits: [DS_FLASH],
    expectOld: OPUS,
    expectNew: DS_PRO,
  },
  {
    id: "everyday-coincidental-page",
    category: "everyday",
    name: "Coincidental word trap on help page",
    task: {
      title: "Fix typo on the help page",
      brief: "Correct one misspelled word in the help text.",
      role: "builder",
      files: ["src/web/game/help.tsx"],
      hard: 1,
      risk: "low",
      riskWhy: "Copy typo only.",
    },
    expectOld: OPUS,
    expectNew: DS_FLASH,
  },

  // Hard and sensitive changes (4)
  {
    id: "hard-engine",
    category: "hard-sensitive",
    name: "Hard engine concurrency fix",
    task: {
      title: "Repair concurrent quest scheduler lock",
      brief: "Prevent duplicate task dispatch when two ticks overlap after restart.",
      role: "builder",
      files: ["src/quests.ts"],
      hard: 5,
      risk: "high",
      riskWhy: "Core quest engine concurrency.",
    },
    expectOld: OPUS,
    expectNew: OPUS,
  },
  {
    id: "sensitive-storage",
    category: "hard-sensitive",
    name: "Sensitive storage schema change",
    task: {
      title: "Migrate SQLite document index",
      brief: "Add compound index and backfill persisted document revisions safely.",
      role: "builder",
      files: ["src/store.ts", "src/schema.ts"],
      hard: 4,
      risk: "high",
      riskWhy: "Persistent storage schema migration.",
    },
    expectOld: OPUS,
    expectNew: OPUS,
  },
  {
    id: "sensitive-security",
    category: "hard-sensitive",
    name: "Sensitive sign-in security change",
    task: {
      title: "Harden OAuth session cookie rotation",
      brief: "Invalidate old session tokens on role change and enforce strict cookie flags.",
      role: "builder",
      files: ["src/auth.ts"],
      hard: 4,
      risk: "high",
      riskWhy: "Authentication and session security.",
    },
    expectOld: OPUS,
    expectNew: OPUS,
  },
  {
    id: "sensitive-money",
    category: "hard-sensitive",
    name: "Sensitive billing cap enforcement",
    task: {
      title: "Fix rented machine spending cap check",
      brief: "Enforce daily and monthly USD budget ceilings before provisioning instances.",
      role: "builder",
      files: ["src/rent-money.ts"],
      hard: 4,
      risk: "high",
      riskWhy: "Money and billing limit enforcement.",
    },
    expectOld: OPUS,
    expectNew: OPUS,
  },

  // Owner overrides and explicit owner Teach rules (4)
  {
    id: "override-quest-own",
    category: "owner-override",
    name: "Explicit quest owner choice",
    task: {
      title: "Tweak empty state copy",
      brief: "Update one line of welcome copy.",
      role: "builder",
      hard: 1,
      risk: "low",
      riskWhy: "Copy-only edit.",
    },
    quest: { own: { party: NEON } },
    expectOld: NEON,
    expectNew: NEON,
  },
  {
    id: "override-task-model",
    category: "owner-override",
    name: "Allowed owner-named task model",
    task: {
      title: "Adjust card spacing token",
      brief: "Tighten padding on summary card.",
      role: "builder",
      model: ASTRA,
      hard: 1,
      risk: "low",
      riskWhy: "Small CSS spacing edit.",
    },
    expectOld: ASTRA,
    expectNew: ASTRA,
  },
  {
    id: "override-rule-benchmarks",
    category: "owner-override",
    name: "Owner rule: benchmarks (Neon)",
    task: {
      title: "Measure search query latency",
      brief: "Benchmark index lookup latency before and after.",
      role: "scout",
      hard: 2,
      risk: "low",
      riskWhy: "Read-only timing benchmark.",
    },
    rawRule: "R1",
    expectOld: NEON,
    expectNew: NEON,
  },
  {
    id: "override-rule-media",
    category: "owner-override",
    name: "Owner rule: media encoding (Sonnet)",
    task: {
      title: "Compress intro video for phones",
      brief: "Re-encode intro video stream with smaller mobile bitrate.",
      role: "builder",
      hard: 2,
      risk: "low",
      riskWhy: "Media encoding preset change.",
    },
    expectOld: OPUS,
    expectNew: SONNET,
  },
])

let code = 0
try {
  const { choose, fitModels, START } = await import("../src/teach.ts")
  const { allow, allowedFor, clearLimits, pick, spent } = await import("../src/models.ts")
  const { isStrongModel, routeTask } = await import("../src/task-routing.ts")

  const now = Date.now()
  const rules: TeachRule[] = [...START]
  const servers: Server[] = [
    { id: "alpha", ssh: null, on: true, load: { at: now, online: true, cores: 8, load1: 1, freeGb: 16, totalGb: 32, diskGb: 100 } },
    { id: "beta", ssh: null, on: true, load: { at: now, online: true, cores: 8, load1: 1, freeGb: 16, totalGb: 32, diskGb: 100 } },
  ]
  const mkModel = (spec: string): Model => {
    const { key, id } = splitModel(spec)
    return {
      key,
      name: id,
      maker: "x",
      levels: ["low", "medium", "high"],
      level: "medium",
      servers: [
        { id: "alpha", can: true, listed: true },
        { id: "beta", can: true, listed: true },
      ],
      star: false,
    }
  }
  const list: ModelList = {
    at: now,
    servers: [
      { id: "alpha", at: now, goodAt: now, ok: true, more: 0 },
      { id: "beta", at: now, goodAt: now, ok: true, more: 0 },
    ],
    models: [OPUS, SONNET, NEON, ASTRA, DS_FLASH, DS_PRO].map(mkModel),
  }
  const project: Project = {
    id: "p-compare",
    name: "Ichor",
    url: "",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: { god: OPUS, leader: OPUS_HIGH, party: OPUS, judge: OPUS_HIGH, helper: HAIKU },
    allowed: { party: [ASTRA, NEON, SONNET, DS_FLASH, DS_PRO], judge: [ASTRA, NEON] },
    teach: rules,
  }

  let oldHigh = 0, newHigh = 0, oldWaits = 0, newWaits = 0
  const allowedParty = allowedFor(project, "party")

  console.log("Routing share comparison (baseline 719c16c5 choose/fitModels/pick vs routeTask)")
  console.log("--------------------------------------------------------------------------------")

  for (const fx of FIXTURES) {
    const limKeys = new Set((fx.limits ?? []).map(m => splitModel(m).key))
    const text = `${fx.task.title} ${fx.task.brief}`

    // Baseline path: exact commit 719c16c5 choose + fitModels + pick composition.
    clearLimits()
    for (const m of fx.limits ?? []) spent(m)
    const namedOld = allow(project, "party", fx.task.model)
    const chosenOld = choose(rules, { model: namedOld, rule: fx.rawRule }, text, list.models, allowedParty)
    const fitOld = fitModels(rules, text, list.models, allowedParty)
    const resOld = pick(project, "party", { wanted: chosenOld.model, own: fx.quest?.own, instead: fx.quest?.instead, fit: fitOld })

    // New path: real routeTask with identical task, rules, catalog, permissions, and limits.
    const env: RoutingEnv = {
      rules,
      list,
      servers,
      limited: m => limKeys.has(splitModel(m).key),
      canRun: () => true,
    }
    const taskForNew = {
      ...fx.task,
      ...(fx.task.files ? { files: [...fx.task.files] } : {}),
      ...(fx.rawRule ? { rule: fx.rawRule as unknown as Task["rule"] } : {}),
    }
    const resNew = routeTask(project, taskForNew, fx.quest ? { ...fx.quest } : undefined, env)

    const oldModel = "model" in resOld ? resOld.model : `WAIT(${resOld.cause ?? "unknown"})`
    const newModel = "model" in resNew ? resNew.model : `WAIT(${resNew.cause ?? "unknown"})`
    const oldIsHigh = "model" in resOld && isStrongModel(resOld.model)
    const newIsHigh = "model" in resNew && isStrongModel(resNew.model)

    if ("wait" in resOld) oldWaits++
    else if (oldIsHigh) oldHigh++
    if ("wait" in resNew) newWaits++
    else if (newIsHigh) newHigh++

    const src = "model" in resNew ? resNew.modelSource : "wait"
    const why = "model" in resNew ? resNew.modelWhy : resNew.wait
    console.log(
      `[${fx.category.padEnd(14)}] ${fx.name}\n` +
      `  old: ${oldModel} (high=${oldIsHigh})\n` +
      `  new: ${newModel} (high=${newIsHigh}, source=${src}) — ${why}`,
    )

    need("model" in resOld && resOld.model === fx.expectOld, `${fx.id}: expected old=${fx.expectOld}, got ${oldModel}`)
    need("model" in resNew && resNew.model === fx.expectNew, `${fx.id}: expected new=${fx.expectNew}, got ${newModel}`)
  }

  clearLimits()
  const total = FIXTURES.length
  const pct = (n: number) => ((n / total) * 100).toFixed(1)

  console.log("--------------------------------------------------------------------------------")
  console.log(`Old (choose/fitModels/pick @ 719c16c5): ${oldHigh}/${total} high (${pct(oldHigh)}%), waits: ${oldWaits}/${total}`)
  console.log(`New (routeTask):                        ${newHigh}/${total} high (${pct(newHigh)}%), waits: ${newWaits}/${total}`)
  console.log(`Delta:                                  -${oldHigh - newHigh}/${total} high (-${pct(oldHigh - newHigh)} pp), 0 waits`)

  need(total === 14, `Expected 14 fixtures, got ${total}`)
  need(oldWaits === 0 && newWaits === 0, `No waits may masquerade as savings: oldWaits=${oldWaits}, newWaits=${newWaits}`)
  need(oldHigh === 14, `Expected oldHigh=14, got ${oldHigh}`)
  need(newHigh === 8, `Expected newHigh=8, got ${newHigh}`)
  need(newHigh < oldHigh, `Expected fewer high-model assignments: new=${newHigh}, old=${oldHigh}`)
} catch (e) {
  console.error(e)
  code = 1
} finally {
  rmSync(home, { recursive: true, force: true })
}
process.exit(code)
