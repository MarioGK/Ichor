import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-quest-routing-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { workerModels: m, workerRules } = await import("../../src/worker-rules.ts")
  const { API_FLASH } = await import("../../src/model-sets.ts")
  const cheap = "opencode/opencode-go/deepseek-v4.1-flash"
  const astra = "codex/gpt-6.3-astra:medium"
  const stalePro = "opencode/deepseek/deepseek-v4-pro"
  const strong = "claudeAgent/claude-opus-5-6:medium"
  const now = Date.now()
  const row = (key: string, maker: string) => {
    const [provider, ...parts] = key.split("/")
    const id = parts.join("/").split(":")[0]!
    return { id: provider, driver: provider, canRun: true, more: 0, models: [
      { id, key: provider + "/" + id, name: id, maker, levels: ["medium"], favorite: false },
    ] }
  }
  const provider = (maker: string, ...keys: string[]) => ({
    ...row(keys[0]!, maker), models: keys.flatMap(key => row(key, maker).models),
  })
  writeFileSync(join(home, "models.json"), JSON.stringify({ v: 1, servers: [
    { id: "stale", at: now - 3_600_000, ok: true, more: 0, providers: [provider("DeepSeek", stalePro, m.flash)] },
    { id: "disabled", at: now, ok: true, more: 0, providers: [{ ...row(m.flash, "DeepSeek"), canRun: false }] },
    { id: "direct", at: now, ok: true, more: 0, providers: [row(cheap, "DeepSeek")] },
    { id: "listed", at: now, ok: true, more: 0, providers: [provider("DeepSeek", cheap, m.flash, API_FLASH), provider("Google", m.helium, m.neon), row(strong, "Anthropic"), row(astra, "OpenAI")] },
  ] }))
  const store = await import("../../src/store.ts")
  // Exercise the shared model policy before loading the newer dispatch helpers.
  const { spent, clearLimits, pick, limitHit } = await import("../../src/models.ts")
  assert(!limitHit({ state: "done", text: "The API returned 429.", link: "" }), "Mentioning 429 in a completed answer must keep the selected model")
  assert(!limitHit({ state: "failed", why: "Connection lost", text: "The API returned 429.", link: "" }))
  assert(!limitHit({ state: "failed", why: "Server overloaded", text: "", link: "" }))
  const { dispatchTask, readTasks } = await import("../../src/quests.ts")
  const { supportsTask } = await import("../../src/task-dispatch.ts")
  const { readTryOutcome } = await import("../../src/teach-try.ts")
  for (const id of ["listed", "unknown", "stale", "disabled", "direct"]) {
    const s = store.save("server", { id, on: true, ssh: null })
    store.show("server", { ...s, load: { online: true, at: now, cores: 8, freeGb: 12, totalGb: 16, diskGb: 100, load1: 0 } })
    assert.equal(supportsTask(s, m.flash), id === "listed")
    assert.equal(supportsTask(s, API_FLASH), id === "listed")
    assert.equal(supportsTask(s, cheap), id === "listed" || id === "direct")
  }
  const p: Project = {
    id: "p", name: "Routing", branch: "main", url: "", rule: "any", servers: [], push: "ask", teach: [], fallback: "auto",
    models: { god: strong, party: strong, helper: strong, leader: strong, judge: strong }, allowed: { party: [cheap] },
  }
  const q: Quest = { id: "q", n: 1, project: p.id, title: "Copy", goal: "Fix spelling", state: "working", round: 1, at: now }
  const card = { id: "everyday", model: cheap, name: "DeepSeek", for: "Small work", examples: [] }
  const selected = { ...p, teach: [card] }
  const small = { ...q, small: true }
  for (const title of ["Fix a typo", "Review saved data", "Change the engine", "Editar o texto"]) {
    const [task] = readTasks([{ n: 1, title, brief: title, model: cheap, rule: "R1" }], selected)
    assert(task)
    for (const [project, quest, expected] of [
      [{ ...p, teach: undefined }, small, strong],
      [p, small, strong],
      [selected, q, strong],
      [selected, small, cheap],
      [{ ...p, models: { ...p.models, party: cheap } }, small, cheap],
    ] as const) {
      const actual = dispatchTask(project, task, quest)
      const preview = readTryOutcome(project, title, JSON.stringify({ small: quest.small, parts: [{ what: title, model: cheap, rule: "R1" }] }))
      assert("model" in actual && actual.model === expected, JSON.stringify(actual))
      assert(preview.kind === "done" && preview.parts[0]?.model === actual.model, JSON.stringify(preview))
    }
  }
  const task = { title: "One", brief: "Two" }
  for (const path of [
    "src/auth.ts", "src/access.ts", "src/keys.ts", "src/billing.ts", "src/engine/part.ts",
    "src/agent.ts", "src/orders/agent.ts", "src/moved.ts", "src/todos.ts",
    "src/orders/home.ts", "src/orders/memory.ts", "src/orders/leader.ts",
    "src/web/settings/tabs/live.tsx", "src/web/settings/tabs/memory.tsx", "src/web/settings/rent-parts.tsx",
    "src/web/game/servers.tsx", "src/web/outbox.ts", "src/web/composer.tsx", "src/web/live.ts",
    "src/web/kept-text.ts", "src/web/share-pending.ts", "src/web/sw.js",
    "src/web/cite.tsx", "src/web/game/notes.tsx", "src/web/voice/keep.ts", "src/web/game/question.tsx",
    "src/web/game/chat.tsx", "src/web/game/golive.tsx", "src/web/game/quest.tsx", "src/web/game/board.tsx",
    "src/schedule-recovery.ts", "src/thread-pending.ts", "src/parts.ts",
  ]) {
    const byQuest = dispatchTask(selected, task, { ...small, files: [path] })
    const byTask = dispatchTask(selected, { ...task, files: [path] }, small)
    for (const result of [byQuest, byTask]) assert("model" in result && result.model === strong, path)
    const explicit = dispatchTask(selected, { ...task, files: [path] }, { ...small, own: { party: cheap } })
    assert("model" in explicit && explicit.model === cheap, path)
  }
  const stale = { ...selected, teach: [{ ...card, model: stalePro }], allowed: { party: [cheap, stalePro] } }
  assert("wait" in dispatchTask(stale, task, small))
  const chosenParty = dispatchTask({ ...p, models: { ...p.models, party: cheap } }, task, q)
  assert("model" in chosenParty && chosenParty.model === cheap, JSON.stringify(chosenParty))
  assert.deepEqual(pick({ ...p, models: { ...p.models, leader: cheap, helper: cheap, god: cheap } }, "leader"), { model: cheap })
  assert.deepEqual(pick({ ...p, models: { ...p.models, helper: cheap } }, "helper"), { model: cheap })
  assert("wait" in pick({ ...p, models: { ...p.models, party: "openrouter/deepseek/deepseek-v4.1-flash" } }, "party"))
  const override = dispatchTask(selected, task, { ...small, own: { party: astra } })
  assert("model" in override && override.model === astra)
  const roles = { ...p, allowed: { party: [cheap, astra], leader: [cheap, astra], helper: [cheap, astra], judge: [cheap, astra] } }
  for (const tier of ["party", "leader", "helper", "judge"] as const)
    assert.deepEqual(pick(roles, tier), { model: strong })
  const repair = dispatchTask(roles, { ...task, role: "repair", limitAlternative: astra }, q)
  assert("model" in repair && repair.model === strong)
  spent(strong, "429")
  for (const tier of ["party", "leader", "helper", "judge"] as const)
    assert.deepEqual(pick(roles, tier), { model: tier === "judge" ? cheap : astra })
  const fallback = dispatchTask(roles, task, small)
  assert("model" in fallback && fallback.model === astra && fallback.stands?.why === "limit" && fallback.modelWhy?.includes(strong))
  assert("wait" in dispatchTask(p, task, small))
  clearLimits()
  const back = dispatchTask(roles, task, small)
  assert("model" in back && back.model === strong && !back.stands)
  const configured = { ...p, teach: workerRules, models: { ...p.models, party: astra, judge: m.flash },
    allowed: { party: [m.flash, m.helium, m.neon] } }
  const planned = (rule: unknown, files = ["src/format.ts"]) =>
    readTasks([{ ...task, n: 1, files, model: "untrusted/model", rule }], configured)[0]!
  const routed = (project: Project, part: Parameters<typeof dispatchTask>[1], quest = q) => {
    const result = dispatchTask(project, part, quest)
    assert("model" in result, JSON.stringify(result))
    return result
  }
  for (const [i, expected] of [m.flash, m.helium, m.neon, astra].entries()) {
    const part = planned("R" + (i + 1))
    const actual = routed(configured, part, { ...q, files: ["src/auth.ts", ...part.files] })
    assert.equal(actual.model, expected)
    assert.equal(actual.rule?.id, workerRules[i]!.id)
    assert.equal(actual.modelSource, "rule")
    assert.equal(routed({ ...configured, teach: [...workerRules].reverse() }, part).model, expected)
    const preview = readTryOutcome(configured, "", JSON.stringify({ parts: [{ what: "Edit", rule: i + 1, files: part.files }] }))
    assert(preview.kind === "done" && preview.parts[0]?.model === expected)
  }
  for (const part of [planned("R1", []), planned("R1", ["src/auth.ts"]), planned("R5"), planned("R50"), planned(m.flash)])
    assert.equal(routed(configured, part).model, astra)
  assert.equal(routed({ ...configured, teach: [] }, planned("R2")).model, astra)
  assert.equal(routed({ ...configured, allowed: {} }, planned("R2")).model, astra)
  assert.equal(routed(configured, planned("R1"), { ...q, own: { party: m.neon } }).model, m.neon)
  assert.equal(routed(configured, planned("R2"), small).model, m.flash)
  assert.equal(routed(configured, { ...planned("R1"), role: "scout" }).model, m.flash)
  const edit = { ...planned(undefined), title: "Format short durations", brief: "Update the minutes label" }
  const scout = { ...edit, role: "scout" as const, files: [], title: "Trace the duration formatter", brief: "List its callers" }
  const test = { ...edit, role: "tester" as const, title: "Add regression coverage", files: ["deploy/tests/format.ts"] }
  const ichor = { ...configured, name: "Ichor" }
  assert.equal(routed(configured, edit).model, m.flash, "Auto can assign routine work in any workspace")
  for (const name of ["Ichor", "Bryta"]) {
    const project = { ...configured, name, teach: [] }
    for (const part of [edit, scout, test]) {
      for (const why of ["Inspect the screenshot to confirm.", 'unsupported tool output part type "input_image"; tool messages carry text only']) {
        assert.equal(routed(project, { ...part, why }).model, astra)
        assert.equal(routed(project, { ...part, why }, small).model, astra)
      }
      const route = routed(project, part)
      assert.equal(route.model, m.flash)
      assert.equal(route.modelSource, "automatic")
    }
    assert.equal(routed(project, planned("R2")).model, astra)
    assert.equal(routed({ ...project, teach: workerRules, allowed: { party: [m.flash] } }, planned("R2")).model, astra)
    assert.equal(routed({ ...project, allowed: { party: [cheap] } }, edit).model, astra)
    assert.equal(routed({ ...project, allowed: { party: [m.flash + ":medium"] } }, edit).model, m.flash + ":medium")
    assert.equal(routed(project, edit, { ...q, own: { party: astra } }).model, astra)
    assert.equal(routed(project, edit, { ...q, own: { party: m.flash } }).model, m.flash)
    for (const server of ["unknown", "stale", "disabled", "direct"]) {
      const restricted = { ...project, rule: "only" as const, servers: [server] }
      assert.equal(routed(restricted, edit).model, astra)
      assert("wait" in dispatchTask(restricted, edit, { ...q, own: { party: m.flash } }))
    }
  }
  for (const rule of ["R2", "R3", "R4"])
    assert.equal(routed(ichor, { ...edit, rule: planned(rule).rule }).model, workerRules[Number(rule[1]) - 1]!.model)
  for (const path of ["../src/a.ts", "/src/a.ts", "src//a.ts", "src/./a.ts", "src/../a.ts", "src\\a.ts", "src/**/*.ts", "src/", "src", "src/auth.ts", "src/engine/part.ts", "assets/a.png", ".env", "package.json"]) {
    for (const part of [edit, planned("R1"), test, scout])
      assert.equal(routed(ichor, { ...part, files: [path] }).model, astra, path)
  }
  for (const files of [[], Array.from({ length: 9 }, (_, i) => i + ".ts")])
    assert.equal(routed(ichor, { ...edit, files }).model, astra)
  for (const brief of ["Compare screenshots", "Inspect image output", "Listen to audio", "Read binary output", "Review a PDF", "Resolve merge conflicts", "Fix a race condition", "Redesign the entire repository"]) {
    assert.equal(routed(ichor, { ...edit, brief }).model, astra, brief)
    assert.equal(routed(ichor, { ...planned("R1"), done_means: brief }).model, astra, brief)
  }
  assert.equal(routed(ichor, { ...edit, brief: "Run git diff --check and read bun test output", prove: [{ picture: "Phone screenshot" }] }).model, m.flash)
  assert.equal(routed(ichor, { ...edit, done_means: "Angel will inspect screenshots." }).model, m.flash)
  assert.equal(routed(ichor, { ...edit, done_means: "Inspect screenshots." }, small).model, astra)
  assert.equal(routed(ichor, edit, { ...q, media: ["photo"] }).model, astra)
  assert.equal(routed(ichor, { ...edit, title: "Do it", brief: "As discussed" }).model, astra)
  assert.equal(routed(ichor, { ...scout, brief: "Review the whole codebase" }).model, astra)
  assert.equal(routed(ichor, { ...edit, role: "repair" }).model, astra)
  assert.equal(routed(ichor, { ...edit, retryMerge: { files: edit.files, questBranch: "q" } }).model, astra)
  assert.equal(routed({ ...ichor, allowed: { party: [m.flash, cheap] } }, edit, { ...q, own: { party: cheap } }).model, cheap)
  assert.equal(routed(ichor, edit, { ...q, files: ["src/auth.ts", ...edit.files] }).model, m.flash)
  assert.equal(routed({ ...ichor, models: { ...ichor.models, party: m.flash }, allowed: { party: [astra] } }, { ...edit, files: ["src/auth.ts"] }).model, astra)
  const bryta = (party: string): Project => ({
    ...configured, name: "Bryta", models: { ...configured.models, party },
    allowed: { party: [astra, strong, m.flash, cheap, API_FLASH, m.helium] },
  })
  const queued = { ...edit, rule: planned("R2").rule, model: m.helium, modelSource: "rule" as const }
  for (const route of [cheap, m.flash, API_FLASH]) {
    for (const party of [route, route + ":medium"]) {
      const project = bryta(party)
      const before = structuredClone(project)
      for (const part of [edit, test, scout, queued, { ...edit, rule: planned("R3").rule }]) {
        const actual = routed(part === queued ? { ...project, teach: [] } : project, part)
        assert.equal(actual.model, party)
        assert.equal(actual.modelSource, "automatic")
        assert.equal(actual.rule, undefined)
        assert.equal(actual.stands, undefined)
        assert.doesNotMatch(actual.modelWhy ?? "", /limit|capacity/i)
      }
      assert.deepEqual(project, before)
      const missing = { ...project, rule: "only" as const, servers: ["unknown"] }
      assert("wait" in dispatchTask(missing, edit, q))
    }
  }
  const saved = bryta(cheap + ":medium")
  const only = { ...saved, allowed: { party: [saved.models.party] } }
  assert.equal(routed({ ...saved, allowed: { party: [strong] }, teach: [] }, edit).model, saved.models.party)
  assert.equal(routed(saved, queued).model, m.helium)
  assert.equal(routed(saved, queued).modelSource, "rule")
  assert.equal(routed(saved, { ...edit, rule: planned("R1").rule }).model, m.flash)
  const explicit = routed(saved, queued, { ...q, own: { party: API_FLASH } })
  assert.equal(explicit.model, API_FLASH)
  assert.equal(explicit.modelSource, "owner")
  assert.equal(routed(saved, edit, small).model, m.flash)
  assert.equal(routed({ ...saved, teach: [] }, planned("R2")).model, astra)
  assert.equal(routed(saved, planned("R3")).model, astra)
  assert("wait" in dispatchTask({ ...bryta(API_FLASH), rule: "only", servers: ["direct"] }, edit, q))
  for (const part of [
    { ...edit, files: ["src/auth.ts"] }, { ...edit, brief: "Inspect a screenshot" },
    { ...edit, why: "Inspect the screenshot to confirm." },
    { ...edit, role: "repair" as const }, { ...edit, retryMerge: { files: edit.files, questBranch: "q" } },
  ]) {
    const actual = routed(saved, part)
    assert.equal(actual.model, astra)
    assert.equal(actual.stands, undefined)
    assert("wait" in dispatchTask(only, part, q))
  }
  assert.equal(routed(saved, edit, { ...q, media: ["photo"] }).model, astra)
  assert.equal(routed(saved, { ...edit, role: "repair" }, small).model, astra)

  const { overloaded } = await import("../../src/model-capacity.ts")
  for (const event of ["quota", "capacity"]) {
    if (event === "quota") spent(cheap, "429")
    else overloaded(cheap)
    const switched = routed(saved, edit)
    assert.equal(switched.model, m.helium, "small work goes to the other small model before a large one")
    assert.equal(routed({ ...saved, allowed: { party: [astra, strong] } }, edit).model, astra)
    assert.equal(switched.stands?.why, "limit")
    assert.equal(switched.modelWhy, saved.models.party + (event === "quota" ? " reached its limit." : " is at capacity.") + " Using " + m.helium + ".")
    assert.equal(routed(bryta(API_FLASH), edit).model, API_FLASH)
    const ask = { ...saved, fallback: "ask" as const }
    assert("wait" in dispatchTask(ask, edit, q))
    assert("wait" in dispatchTask({ ...saved, fallback: undefined }, edit, q))
    assert.equal(routed(ask, edit, { ...q, instead: { party: strong } }).model, strong)
    const restricted = dispatchTask(only, edit, { ...q, instead: { party: strong } })
    assert("wait" in restricted && restricted.cause === (event === "quota" ? "limit" : "room"))
    clearLimits()
    assert.equal(routed(saved, edit).model, saved.models.party)
  }
  console.log("Bryta keeps each saved Flash route and effort across queued work, card changes and limit recovery.")
  assert.deepEqual(pick(configured, "party", { wanted: m.flash }), { model: m.flash })
  spent(m.flash, "429")
  assert.equal(routed(ichor, edit).model, m.helium, "Auto uses the available lightweight worker when Flash is limited")
  assert.equal(routed({ ...ichor, allowed: { party: [m.flash] } }, edit).model, astra)
  assert("wait" in dispatchTask({ ...ichor, fallback: "ask" }, edit, q))
  assert.equal(routed(configured, planned("R1")).stands?.why, "limit")
  assert("wait" in pick(configured, "judge"))
  clearLimits()
  console.log("Four planned routes match Teach, including permission, path, override and Flash limit checks.")
  console.log("Role choices, everyday opt-in, Teach, server availability and provider limits agree.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
