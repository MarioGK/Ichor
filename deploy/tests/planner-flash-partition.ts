/**
 * Focused checks and deterministic fixture measurements for concurrent DeepSeek Flash
 * partitioning across God, Leader, replan, Teach Try, ichor-parallel-plan and workerRules.
 *
 * Proves prompt contracts and scheduling/routing properties on representative plan fixtures
 * using Ichor's real readTasks, readyTasks, fitsParallelPlan, flashWork and dispatchTask.
 * Does NOT call live LLMs (live model adherence is separate).
 */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest, Task } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-planner-flash-partition-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  // Seed models.json before importing catalog-dependent modules (prompts, store, quests).
  const { workerModels: m, workerRules, routineGuidance, workerGuidance } = await import("../../src/worker-rules.ts")
  const { API_FLASH } = await import("../../src/model-sets.ts")
  const now = Date.now()
  const row = (key: string, maker: string) => {
    const [provider, ...parts] = key.split("/")
    const id = parts.join("/").split(":")[0]!
    return {
      id: provider,
      driver: provider,
      canRun: true,
      more: 0,
      models: [{ id, key: provider + "/" + id, name: id, maker, levels: ["medium"], favorite: false }],
    }
  }
  const provider = (maker: string, ...keys: string[]) => ({
    ...row(keys[0]!, maker),
    models: keys.flatMap(key => row(key, maker).models),
  })
  writeFileSync(join(home, "models.json"), JSON.stringify({
    v: 1,
    servers: [{
      id: "listed",
      at: now,
      ok: true,
      more: 0,
      providers: [
        provider("DeepSeek", m.flash, API_FLASH),
        provider("Google", m.helium, m.neon),
        row(m.opus, "Anthropic"),
        row(m.astra, "OpenAI"),
      ],
    }],
  }))

  const { CUT_LIMIT, CUT_SKILL, OUTCOME_RULE, CUT_FORM, splitInstructions } = await import("../../src/cut.ts")
  const { GOD, GOD_LIMIT, GOD_RULES, ABILITIES_LIMIT, ABILITIES_ORDER, abilitiesText, leader, replan } = await import("../../src/prompts.ts")
  const { parallelPlan } = await import("../../src/quest-skills.ts")
  const { tryAsk } = await import("../../src/teach-try.ts")
  const { flashWork } = await import("../../src/flash-work.ts")
  const { fitsParallelPlan } = await import("../../src/engine/plan-parallel.ts")
  const { readyTasks } = await import("../../src/engine/ready-tasks.ts")
  const { cleanPath, touches } = await import("../../src/leaders.ts")
  const store = await import("../../src/store.ts")
  const { dispatchTask, readTasks } = await import("../../src/quests.ts")
  const server = store.save("server", { id: "listed", on: true, ssh: null })
  store.show("server", {
    ...server,
    load: { online: true, at: now, cores: 8, freeGb: 12, totalGb: 16, diskGb: 100, load1: 0 },
  })

  const project: Project = {
    id: "p-ichor",
    name: "Ichor",
    url: "https://github.com/MarioGK/Ichor",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    fallback: "auto",
    models: { god: m.opus, leader: m.opus, party: m.astra, helper: m.opus, judge: m.flash },
    allowed: { party: [m.flash, m.helium, m.neon, m.astra] },
    teach: workerRules,
  }
  const quest: Quest = {
    id: "q-hist",
    n: 42,
    project: project.id,
    title: "Format elapsed times and document proof",
    goal: "Update duration formatting, add regression tests, update text-only docs, and trace callers.",
    by: "owner",
    state: "planning",
    round: 1,
    at: now,
  }
  const ctx = { brief: "Plan cleanly.", tavern: "", files: "" }
  const planPrompt = leader(project, quest, { ...ctx, canCut: true })
  const replanPrompt = replan(project, quest, { ...ctx, questBranch: "ichor/q42", done: [], failed: [], left: [], startAt: 1 })
  const tryPrompt = tryAsk(project, quest.goal)

  // --- 1. Prompt & example contracts (red on base, green on work) ---
  const skillFile = readFileSync(new URL("../../.claude/skills/ichor-parallel-plan/SKILL.md", import.meta.url), "utf8")
  const skillBody = skillFile.split(/^---\s*$/m)[2]?.trim() ?? ""
  assert.ok(skillBody.length > 0, "ichor-parallel-plan body must be present")
  assert.equal(planPrompt.split(skillBody).length, 2, "leader() must include ichor-parallel-plan exactly once")
  assert.equal(replanPrompt.split(skillBody).length, 2, "replan() must include ichor-parallel-plan exactly once")

  for (const [name, text] of [
    ["ichor-parallel-plan", parallelPlan],
    ["leader", planPrompt],
    ["replan", replanPrompt],
    ["routineGuidance", routineGuidance],
    ["workerGuidance", workerGuidance],
  ] as const) {
    assert.match(text, /small (?:code )?edits/i, `${name} must mention small edits`)
    assert.match(text, /test or fixture writers|test\/fixture writer/i, `${name} must mention test/fixture writers`)
    assert.match(text, /text-only evidence/i, `${name} must mention text-only evidence`)
    assert.match(text, /read-only (?:inspections|research)/i, `${name} must mention read-only inspections/research`)
    assert.match(text, /single integration and compile|single integration/i, `${name} must mention single integration`)
    assert.match(text, /artificial splits/i, `${name} must warn against artificial splits`)
    assert.match(text, /unnecessary (?:"after" )?chains|unnecessary dependencies/i, `${name} must warn against unnecessary chains`)
    assert.match(text, /same file|conflicting/i, `${name} must warn against same-file conflicts`)
  }

  // Concrete concurrent vs serial/combined examples inside ichor-parallel-plan.
  assert.match(skillBody, /Examples:/i, "ichor-parallel-plan must include concrete examples")
  assert.match(skillBody, /Concurrent \("after":\[\]\)/i, "ichor-parallel-plan must show a concurrent example")
  assert.match(skillBody, /Serial or combined:/i, "ichor-parallel-plan must show a serial/combined example")

  // Clarification in PLAN_RULES distinguishing test-file writing from running existing tests.
  for (const [name, text] of [["leader", planPrompt], ["replan", replanPrompt]] as const) {
    assert.match(text, /Writing a new test or fixture file in parallel is valid work/i,
      `${name} must clarify parallel test/fixture writing is valid`)
    assert.match(text, /one writer per file/i, `${name} must enforce one writer per file`)
  }

  // God-facing prompts (OUTCOME_RULE, CUT_FORM, GOD_RULES, splitInstructions, CUT_SKILL).
  for (const [name, text] of [
    ["OUTCOME_RULE", OUTCOME_RULE],
    ["CUT_FORM", CUT_FORM],
    ["GOD_RULES", GOD_RULES],
    ["splitInstructions", splitInstructions(5)],
  ] as const) {
    assert.match(text, /small edits/i, `${name} must mention small edits`)
    assert.match(text, /test writers/i, `${name} must mention test writers`)
    assert.match(text, /text-only evidence/i, `${name} must mention text-only evidence`)
    assert.match(text, /read-only inspections/i, `${name} must mention read-only inspections`)
    assert.match(text, /artificial splits/i, `${name} must warn against artificial splits`)
  }
  assert.match(CUT_SKILL, /parallel Flash-ready edits, tests, evidence and inspections/i,
    "CUT_SKILL must mention parallel Flash-ready edits, tests, evidence and inspections")

  // Teach Try prompt parity.
  assert.match(tryPrompt, /test or fixture writers/i, "tryAsk must mention test or fixture writers")
  assert.match(tryPrompt, /text-only evidence/i, "tryAsk must mention text-only evidence")
  assert.match(tryPrompt, /artificial splits/i, "tryAsk must warn against artificial splits")

  // workerRules preserves exact IDs, models, and 38-example total, covering all 4 Flash categories.
  assert.equal(workerRules.length, 5)
  assert.deepEqual(workerRules.map(r => r.id), ["implementation", "interface", "benchmarks", "difficult", "everyday"])
  assert.equal(workerRules.reduce((sum, r) => sum + r.examples.length, 0), 38, "Preserve 38 Teach examples count")
  const flashCard = workerRules[0]!
  assert.match(flashCard.for, /independent small edits/i)
  assert.match(flashCard.for, /test or fixture writers/i)
  assert.match(flashCard.for, /text-only evidence/i)
  assert.ok(flashCard.examples.some(e => /docs\/format\.md/i.test(e)), "Flash examples must include text-only evidence/doc example")

  // Prompt budget limits remain respected.
  assert.ok(GOD.length <= GOD_LIMIT, `GOD exceeds ${GOD_LIMIT}: ${GOD.length}`)
  assert.ok(CUT_SKILL.length <= CUT_LIMIT, `CUT_SKILL exceeds ${CUT_LIMIT}: ${CUT_SKILL.length}`)
  assert.ok(abilitiesText(ABILITIES_ORDER).length <= ABILITIES_LIMIT, "ABILITIES exceeds limit")

  // --- 2. Representative plan fixture measurements ---
  type RawTask = {
    n: number
    title: string
    brief: string
    done_means: string
    role: "builder" | "scout"
    files: string[]
    after: number[]
    rule?: string
  }

  function simulate(tasksRaw: RawTask[], slots: number) {
    const tasks = readTasks(tasksRaw, project).map(t => ({ ...t, state: "waiting" as Task["state"] }))
    let remaining = tasks.map(t => ({ ...t }))
    const waves: number[][] = []
    let fileConflicts = 0
    while (remaining.length) {
      const batch = readyTasks(remaining).slice(0, slots)
      assert.ok(batch.length > 0, "Fixture contains a dependency cycle")
      for (let i = 0; i < batch.length; i++) {
        for (let j = i + 1; j < batch.length; j++) {
          const a = (batch[i]!.files ?? []).map(cleanPath)
          const b = (batch[j]!.files ?? []).map(cleanPath)
          if (a.some(pa => b.some(pb => touches(pa, pb)))) fileConflicts++
        }
      }
      waves.push(batch.map(t => t.n))
      const done = new Set(batch.map(t => t.n))
      remaining = remaining
        .filter(t => !done.has(t.n))
        .map(t => ({ ...t, after: t.after.filter(dep => !done.has(dep)) }))
    }
    const routed = tasks.map(t => {
      const r = dispatchTask(project, t, quest)
      assert.ok("model" in r, `Expected routed model for task ${t.n}: ${JSON.stringify(r)}`)
      return {
        n: t.n,
        model: r.model,
        flashEligible: flashWork(t, quest),
        isFlash: r.model === m.flash,
        isSmallWorker: r.model === m.flash || r.model === m.helium,
      }
    })
    const wave1 = new Set(waves[0] ?? [])
    return {
      tasks: tasks.length,
      waves: waves.length,
      maxParallel: Math.max(...waves.map(w => w.length)),
      flashTasks: routed.filter(r => r.isFlash).length,
      flashWave1: routed.filter(r => r.isFlash && wave1.has(r.n)).length,
      smallWorkerTasks: routed.filter(r => r.isSmallWorker).length,
      specialistTasks: routed.filter(r => !r.isFlash).length,
      fileConflicts,
      fitsWide: fitsParallelPlan(tasks, slots),
      wavePlan: waves,
    }
  }

  const fixtures: { name: string; slots: number; serialized: RawTask[]; partitioned: RawTask[] }[] = [
    {
      name: "feature-test-evidence-scout",
      slots: 4,
      serialized: [
        { n: 1, role: "scout", title: "Trace formatDuration callers", brief: "List callers in src/views without editing", done_means: "Callers listed with file:line", files: [], after: [] },
        { n: 2, role: "builder", title: "Handle zero seconds", brief: "Update src/format.ts to return 0s", done_means: "Zero renders as 0s", files: ["src/format.ts"], after: [1] },
        { n: 3, role: "builder", title: "Add regression tests", brief: "Add boundary cases in tests/format.test.ts", done_means: "Boundary tests written", files: ["tests/format.test.ts"], after: [2] },
        { n: 4, role: "builder", title: "Document proof note", brief: "Document the proof command and expected exit in docs/format.md", done_means: "Docs updated", files: ["docs/format.md"], after: [3] },
      ],
      partitioned: [
        { n: 1, role: "scout", title: "Trace formatDuration callers", brief: "List callers in src/views without editing", done_means: "Callers listed with file:line", files: [], after: [], rule: "R1" },
        { n: 2, role: "builder", title: "Handle zero seconds", brief: "Update src/format.ts to return 0s per shared contract", done_means: "Zero renders as 0s", files: ["src/format.ts"], after: [], rule: "R1" },
        { n: 3, role: "builder", title: "Add regression tests", brief: "Add boundary cases in tests/format.test.ts per shared contract", done_means: "Boundary tests written", files: ["tests/format.test.ts"], after: [], rule: "R1" },
        { n: 4, role: "builder", title: "Document proof note", brief: "Document the proof command and expected exit in docs/format.md per shared contract", done_means: "Docs updated", files: ["docs/format.md"], after: [], rule: "R1" },
      ],
    },
    {
      name: "wide-8-disjoint-flash",
      slots: 8,
      serialized: [
        { n: 1, role: "builder", title: "Edit helpers A-D", brief: "Update src/a.ts, src/b.ts, src/c.ts and src/d.ts", done_means: "Helpers updated", files: ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts"], after: [] },
        { n: 2, role: "builder", title: "Add tests and docs", brief: "Add tests/a.test.ts, tests/b.test.ts, docs/a.md and docs/b.md", done_means: "Tests and docs written", files: ["tests/a.test.ts", "tests/b.test.ts", "docs/a.md", "docs/b.md"], after: [1] },
      ],
      partitioned: [
        { n: 1, role: "builder", title: "Edit helper a", brief: "Update src/a.ts per contract", done_means: "src/a.ts updated", files: ["src/a.ts"], after: [], rule: "R1" },
        { n: 2, role: "builder", title: "Edit helper b", brief: "Update src/b.ts per contract", done_means: "src/b.ts updated", files: ["src/b.ts"], after: [], rule: "R1" },
        { n: 3, role: "builder", title: "Edit helper c", brief: "Update src/c.ts per contract", done_means: "src/c.ts updated", files: ["src/c.ts"], after: [], rule: "R1" },
        { n: 4, role: "builder", title: "Edit helper d", brief: "Update src/d.ts per contract", done_means: "src/d.ts updated", files: ["src/d.ts"], after: [], rule: "R1" },
        { n: 5, role: "builder", title: "Write test a", brief: "Add tests/a.test.ts per contract", done_means: "Test a written", files: ["tests/a.test.ts"], after: [], rule: "R1" },
        { n: 6, role: "builder", title: "Write test b", brief: "Add tests/b.test.ts per contract", done_means: "Test b written", files: ["tests/b.test.ts"], after: [], rule: "R1" },
        { n: 7, role: "builder", title: "Update doc a", brief: "Document proof output in docs/a.md", done_means: "Doc a updated", files: ["docs/a.md"], after: [], rule: "R1" },
        { n: 8, role: "scout", title: "Trace legacy callers", brief: "List callers of old helper without editing", done_means: "Callers listed", files: [], after: [], rule: "R1" },
      ],
    },
    {
      name: "shared-contract-fanout",
      slots: 4,
      serialized: [
        { n: 1, role: "builder", title: "Define format contract", brief: "Add exported FormatResult type in src/types-format.ts", done_means: "Type exported", files: ["src/types-format.ts"], after: [] },
        { n: 2, role: "builder", title: "Implement formatter", brief: "Implement src/format.ts using FormatResult", done_means: "Formatter returns FormatResult", files: ["src/format.ts"], after: [1] },
        { n: 3, role: "builder", title: "Write formatter fixture", brief: "Add tests/format-fixture.ts using FormatResult", done_means: "Fixture compiles", files: ["tests/format-fixture.ts"], after: [2] },
        { n: 4, role: "builder", title: "Write formatter test", brief: "Add tests/format.test.ts using FormatResult", done_means: "Tests written", files: ["tests/format.test.ts"], after: [3] },
        { n: 5, role: "builder", title: "Update docs evidence", brief: "Document FormatResult contract in docs/format.md", done_means: "Docs updated", files: ["docs/format.md"], after: [4] },
      ],
      partitioned: [
        { n: 1, role: "builder", title: "Define format contract", brief: "Add exported FormatResult type in src/types-format.ts", done_means: "Type exported", files: ["src/types-format.ts"], after: [], rule: "R1" },
        { n: 2, role: "builder", title: "Implement formatter", brief: "Implement src/format.ts using FormatResult", done_means: "Formatter returns FormatResult", files: ["src/format.ts"], after: [1], rule: "R1" },
        { n: 3, role: "builder", title: "Write formatter fixture", brief: "Add tests/format-fixture.ts using FormatResult", done_means: "Fixture compiles", files: ["tests/format-fixture.ts"], after: [1], rule: "R1" },
        { n: 4, role: "builder", title: "Write formatter test", brief: "Add tests/format.test.ts using FormatResult", done_means: "Tests written", files: ["tests/format.test.ts"], after: [1], rule: "R1" },
        { n: 5, role: "builder", title: "Update docs evidence", brief: "Document FormatResult contract in docs/format.md", done_means: "Docs updated", files: ["docs/format.md"], after: [1], rule: "R1" },
      ],
    },
    {
      name: "mixed-flash-and-specialists",
      slots: 6,
      serialized: [
        { n: 1, role: "builder", title: "Edit auth guard", brief: "Tighten owner check in src/auth.ts", done_means: "Guard updated", files: ["src/auth.ts"], after: [] },
        { n: 2, role: "builder", title: "Refine UI layout", brief: "Fix mobile header spacing in src/web/header.tsx", done_means: "Header fits 360px", files: ["src/web/header.tsx"], after: [1], rule: "R2" },
        { n: 3, role: "builder", title: "Inspect screenshot", brief: "Inspect screenshot of mobile header", done_means: "Screenshot checked", files: ["docs/header-check.md"], after: [2] },
        { n: 4, role: "builder", title: "Format label helper", brief: "Update src/label.ts for short status", done_means: "Label formatted", files: ["src/label.ts"], after: [3] },
        { n: 5, role: "builder", title: "Add label test", brief: "Add tests/label.test.ts", done_means: "Label test written", files: ["tests/label.test.ts"], after: [4] },
        { n: 6, role: "scout", title: "List label callers", brief: "Trace callers of formatLabel without editing", done_means: "Callers listed", files: [], after: [5] },
      ],
      partitioned: [
        { n: 1, role: "builder", title: "Edit auth guard", brief: "Tighten owner check in src/auth.ts", done_means: "Guard updated", files: ["src/auth.ts"], after: [], rule: "R4" },
        { n: 2, role: "builder", title: "Refine UI layout", brief: "Fix mobile header spacing in src/web/header.tsx", done_means: "Header fits 360px", files: ["src/web/header.tsx"], after: [], rule: "R2" },
        { n: 3, role: "builder", title: "Inspect screenshot", brief: "Inspect screenshot of mobile header", done_means: "Screenshot checked", files: ["docs/header-check.md"], after: [] },
        { n: 4, role: "builder", title: "Format label helper", brief: "Update src/label.ts for short status", done_means: "Label formatted", files: ["src/label.ts"], after: [], rule: "R1" },
        { n: 5, role: "builder", title: "Add label test", brief: "Add tests/label.test.ts", done_means: "Label test written", files: ["tests/label.test.ts"], after: [], rule: "R1" },
        { n: 6, role: "scout", title: "List label callers", brief: "Trace callers of formatLabel without editing", done_means: "Callers listed", files: [], after: [], rule: "R1" },
      ],
    },
  ]

  const summary = fixtures.map(f => {
    const before = simulate(f.serialized, f.slots)
    const afterAuto = simulate(f.partitioned.map(({ rule, ...rest }) => (rule === "R1" ? rest : { ...rest, rule })), f.slots)
    const after = simulate(f.partitioned, f.slots)
    assert.equal(after.fileConflicts, 0, `${f.name} partitioned must have zero file conflicts`)
    assert.ok(after.waves < before.waves, `${f.name} must reduce waves (${before.waves} -> ${after.waves})`)
    assert.ok(after.flashWave1 >= before.flashWave1, `${f.name} must not reduce immediate Flash concurrency`)
    return {
      fixture: f.name,
      slots: f.slots,
      wavesBefore: before.waves,
      wavesAfter: after.waves,
      maxParallelBefore: before.maxParallel,
      maxParallelAfter: after.maxParallel,
      flashBeforeAuto: before.flashTasks,
      flashAfterAuto: afterAuto.flashTasks,
      flashAfterRuleR1: after.flashTasks,
      smallWorkersBeforeAuto: before.smallWorkerTasks,
      smallWorkersAfterAuto: afterAuto.smallWorkerTasks,
      flashWave1Before: before.flashWave1,
      flashWave1AfterRuleR1: after.flashWave1,
      specialistsAfter: after.specialistTasks,
      conflictsAfter: after.fileConflicts,
    }
  })

  // Specific assertions on mixed-flash-and-specialists: auth, Helium UI, and screenshot stay off Flash.
  const mixed = summary.find(s => s.fixture === "mixed-flash-and-specialists")!
  assert.equal(mixed.flashAfterRuleR1, 3, "Only routine label edit, test writer, and caller scout route to Flash")
  assert.equal(mixed.specialistsAfter, 3, "Auth, Helium UI, and screenshot inspection stay off Flash")
  assert.equal(mixed.flashWave1AfterRuleR1, 3, "All 3 routine Flash tasks start immediately in wave 1")

  // Wide 7-builder fixture (all with disjoint files) passes fitsParallelPlan in 2 waves on 4 slots, 1 wave on 8 slots.
  const sevenBuilders = fixtures[1]!.partitioned.slice(0, 7)
  assert.equal(fitsParallelPlan(readTasks(sevenBuilders, project), 4), true, "7 disjoint builders fit 2 waves on 4 slots")
  assert.equal(fitsParallelPlan(readTasks(sevenBuilders, project), 8), true, "7 disjoint builders fit 1 wave on 8 slots")

  // Guardrail 1: Same-file collision is serialized by readTasks (never runs concurrently).
  const colliding = readTasks([
    { n: 1, title: "First tweak", brief: "Edit src/format.ts", files: ["src/format.ts"], after: [] },
    { n: 2, title: "Second tweak", brief: "Also edit src/format.ts", files: ["src/format.ts"], after: [] },
  ], project)
  assert.deepEqual(colliding[1]!.after, [1], "readTasks must serialize two tasks editing the same file")

  // Guardrail 2: Real prerequisite is preserved across waves even with spare slots.
  const fanout = simulate(fixtures[2]!.partitioned, 8)
  assert.equal(fanout.waves, 2, "Shared contract fan-out must keep 2 waves")
  assert.deepEqual(fanout.wavePlan[0], [1], "Only contract task runs in wave 1")
  assert.equal(fanout.wavePlan[1]!.length, 4, "All 4 dependents fan out together in wave 2")

  // Guardrail 3: Single-file tiny edit stays combined (1 task, 1 wave).
  const tiny = simulate([
    { n: 1, role: "builder", title: "Tiny format tweaks", brief: "Adjust zero and singular labels in src/format.ts", done_means: "Both labels updated", files: ["src/format.ts"], after: [], rule: "R1" },
  ], 4)
  assert.equal(tiny.tasks, 1)
  assert.equal(tiny.waves, 1)
  assert.equal(tiny.flashTasks, 1)

  console.log(JSON.stringify({
    promptSizes: {
      GOD: GOD.length,
      GOD_LIMIT,
      GOD_RULES: GOD_RULES.length,
      OUTCOME_RULE: OUTCOME_RULE.length,
      CUT_FORM: CUT_FORM.length,
      CUT_SKILL: CUT_SKILL.length,
      CUT_LIMIT,
      parallelPlan: parallelPlan.length,
      routineGuidance: routineGuidance.length,
      workerGuidance: workerGuidance.length,
      leader: planPrompt.length,
      replan: replanPrompt.length,
      tryAsk: tryPrompt.length,
    },
    fixtures: summary,
  }, null, 2))
  console.log("planner-flash-partition: ok")
} finally {
  rmSync(home, { recursive: true, force: true })
}
