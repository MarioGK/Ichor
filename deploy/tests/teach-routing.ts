/** Parity between Teach ("Try it") and real task routing using the same project, catalog and limits. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest, Run, TeachRule } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-teach-routing-"))
process.env.ICHOR_HOME = join(home, "ichor")
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => rmSync(home, { recursive: true, force: true }))

const strong = "claudeAgent/claude-opus-5-6:medium"
const astra = "codex/gpt-6.3-astra:medium"
const cheap = "opencode/opencode-go/deepseek-v4.1-flash"
const flash = "opencode/cliproxy/opencode-go/deepseek-v4.1-flash"
const staleCheap = "opencode/cliproxyapi/opencode-go/deepseek-v4.1-flash"
const downCheap = "openrouter/deepseek/deepseek-chat"
const now = Date.now()

const providerRow = (spec: string, maker: string, canRun = true, why?: string) => {
  const [provider, ...rest] = spec.split("/")
  const id = rest.join("/").split(":")[0]!
  return {
    id: provider!,
    driver: provider!,
    canRun,
    ...(why && { why }),
    more: 0,
    models: [{ id, key: `${provider}/${id}`, name: id, maker, levels: ["medium"], favorite: false }],
  }
}

mkdirSync(process.env.ICHOR_HOME, { recursive: true })
writeFileSync(join(process.env.ICHOR_HOME, "models.json"), JSON.stringify({
  v: 1,
  servers: [
    {
      id: "listed",
      at: now,
      goodAt: now,
      ok: true,
      more: 0,
      providers: [
        providerRow(strong, "Anthropic"),
        providerRow(astra, "OpenAI"),
        providerRow(cheap, "DeepSeek"),
        providerRow(flash, "DeepSeek"),
        providerRow(downCheap, "DeepSeek", false, "Not signed in"),
      ],
    },
    {
      id: "stale",
      at: now - 3_600_000,
      goodAt: now - 3_600_000,
      ok: true,
      more: 0,
      providers: [providerRow(staleCheap, "DeepSeek")],
    },
  ],
}))

const { get, save, show } = await import("../../src/store.ts")
const { clearLimits, spent } = await import("../../src/models.ts")
const { routeTask } = await import("../../src/task-routing.ts")
const { finishTry, readTry, readTryOutcome, tryAsk, tryTiming } = await import("../../src/teach-try.ts")

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }

for (const id of ["listed", "stale"]) {
  const s = save("server", { id, on: true, ssh: null })
  show("server", { ...s, load: { online: true, at: now, cores: 8, freeGb: 12, totalGb: 16, diskGb: 100, load1: 0 } })
}

const card: TeachRule = { id: "everyday", name: "DeepSeek", model: cheap, for: "Small everyday work", examples: ["Fix a typo"] }
const base = (id: string, overrides: Partial<Project> = {}): Project => save("project", {
  id,
  name: "Lantern",
  url: "https://github.com/example/lantern.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: { god: strong, leader: strong, party: strong, judge: strong, helper: strong },
  allowed: { party: [cheap, astra] },
  teach: [],
  fallback: "ask",
  ...overrides,
} as Project)

const pSelected = base("p-selected", { teach: [card] })
const pAuto = base("p-auto", { teach: [card], fallback: "auto" })
const pStarter = base("p-starter", { teach: undefined })
const pNoOptIn = base("p-none", { teach: [] })
const pUnallowed = base("p-unallowed", { allowed: { party: [astra] }, teach: [card] })
const pStale = base("p-stale", { allowed: { party: [staleCheap, astra] }, teach: [{ ...card, model: staleCheap }] })
const pDown = base("p-down", { allowed: { party: [downCheap, astra] }, teach: [{ ...card, model: downCheap }] })

const answer = (body: unknown) => `\`\`\`json\n${JSON.stringify(body)}\n\`\`\``

type RouteResult = ReturnType<typeof routeTask>
type TryOut = ReturnType<typeof readTryOutcome>

function checkParity(
  label: string,
  project: Project,
  wish: string,
  payload: unknown,
  small: boolean,
  extra?: (routed: RouteResult, out: TryOut) => void,
) {
  const routed = routeTask(project, {}, { small })
  const text = answer(payload)
  const out = readTryOutcome(project, wish, text)
  const parts = readTry(project, wish, text)

  if ("wait" in routed) {
    need(out.kind === "wait", `${label}: expected Teach wait (${routed.wait}), got ${JSON.stringify(out)}`)
    need(parts === undefined, `${label}: blocked wait must never fabricate Teach parts`)
    need(out.wait.wait === routed.wait && out.wait.cause === routed.cause && out.wait.owner === routed.owner,
      `${label}: wait mismatch\n  routeTask: ${JSON.stringify(routed)}\n  Teach:     ${JSON.stringify(out.wait)}`)
    need(!/could be read/i.test(out.wait.wait), `${label}: wait must explain the block, not an invalid answer`)
  } else {
    need(out.kind === "done" && out.parts.length >= 1, `${label}: expected Teach done (${routed.model}), got ${JSON.stringify(out)}`)
    need(parts?.length === out.parts.length, `${label}: readTry length mismatch`)
    for (let i = 0; i < out.parts.length; i++) {
      const got = out.parts[i]!
      need(parts![i]!.model === routed.model, `${label}: readTry part ${i} model mismatch`)
      need(got.model === routed.model, `${label}: model mismatch (routeTask=${routed.model}, Teach=${got.model})`)
      need((got.rule?.id ?? undefined) === (routed.rule?.id ?? undefined), `${label}: rule mismatch (routeTask=${routed.rule?.id}, Teach=${got.rule?.id})`)
      need((got.stands?.why ?? undefined) === (routed.stands?.why ?? undefined), `${label}: stands.why mismatch`)
      need((got.stands?.for ?? undefined) === (routed.stands?.for ?? undefined), `${label}: stands.for mismatch`)
    }
  }
  extra?.(routed, out)
}

try {
  // 1. Opted-in small everyday quest -> DeepSeek on both engine routing and Teach.
  checkParity(
    "opted-in-small-deepseek",
    pSelected,
    "Fix a typo",
    { small: true, parts: [{ what: "Fix a typo" }] },
    true,
    r => need("model" in r && r.model === cheap && r.rule?.id === "everyday" && !r.stands, JSON.stringify(r)),
  )

  // 2. Non-small quest -> stays on the selected role model.
  checkParity(
    "non-small-stays-on-role",
    pSelected,
    "Refactor parser",
    { small: false, parts: [{ what: "Refactor parser" }] },
    false,
    r => need("model" in r && r.model === strong && !r.rule && !r.stands, JSON.stringify(r)),
  )

  // 3. Multi-part wish is never small even if the Leader sets small:true.
  checkParity(
    "multi-part-not-small",
    pSelected,
    "Two edits",
    { small: true, parts: [{ what: "Edit one" }, { what: "Edit two" }] },
    false,
    (r, out) => need("model" in r && r.model === strong && out.kind === "done" && out.parts.length === 2, JSON.stringify({ r, out })),
  )

  // 4. Starter family card and empty cards never silently opt into DeepSeek.
  checkParity(
    "starter-card-no-opt-in",
    pStarter,
    "Fix a typo",
    { small: true, parts: [{ what: "Fix a typo" }] },
    true,
    r => need("model" in r && r.model === strong && !r.rule, JSON.stringify(r)),
  )
  checkParity(
    "empty-rules-no-opt-in",
    pNoOptIn,
    "Fix a typo",
    { small: true, parts: [{ what: "Fix a typo" }] },
    true,
    r => need("model" in r && r.model === strong && !r.rule, JSON.stringify(r)),
  )

  // 5. Missing/unallowed everyday DeepSeek -> specific wait in both engine and Teach.
  checkParity(
    "unallowed-everyday-deepseek",
    pUnallowed,
    "Fix a typo",
    { small: true, parts: [{ what: "Fix a typo" }] },
    true,
    r => need("wait" in r && /allow/i.test(r.wait), JSON.stringify(r)),
  )

  // 6. Stale or disabled catalog listing for everyday DeepSeek -> specific wait in both.
  checkParity(
    "stale-catalog-deepseek",
    pStale,
    "Fix a typo",
    { small: true, parts: [{ what: "Fix a typo" }] },
    true,
    r => need("wait" in r && /listing/i.test(r.wait), JSON.stringify(r)),
  )
  checkParity(
    "disabled-provider-deepseek",
    pDown,
    "Fix a typo",
    { small: true, parts: [{ what: "Fix a typo" }] },
    true,
    r => need("wait" in r && /listing/i.test(r.wait), JSON.stringify(r)),
  )

  // 7. Limited everyday DeepSeek: ask mode waits and surfaces wait via finishTry; auto mode falls back with limit stands.
  spent(cheap, "Resets in 10m")
  let limitedWait = ""
  checkParity(
    "limited-deepseek-ask",
    pSelected,
    "Fix a typo",
    { small: true, parts: [{ what: "Fix a typo" }] },
    true,
    r => {
      need("wait" in r && r.wait.includes(cheap), JSON.stringify(r))
      limitedWait = r.wait
    },
  )
  checkParity(
    "limited-deepseek-auto",
    pAuto,
    "Fix a typo",
    { small: true, parts: [{ what: "Fix a typo" }] },
    true,
    r => need("model" in r && r.model === strong && r.rule?.id === "everyday" && r.stands?.why === "limit", JSON.stringify(r)),
  )

  tryTiming.lookMs = 5
  const did: string[] = []
  save("settings", { ...get("settings", "main"), id: "main", teachTry: { id: "try-wait", project: pSelected.id, wish: "Fix a typo", at: Date.now(), state: "asking" } } as never)
  const run: Run = { server: "listed", thread: "t-wait", link: "", model: strong, branch: "ichor/try-wait", started: Date.now() - 30_000 }
  await finishTry("try-wait", pSelected, "Fix a typo", run, {
    look: async () => ({ state: "done", text: answer({ small: true, parts: [{ what: "Fix a typo" }] }), link: "" }),
    stop: async () => { did.push("stop") },
    settle: async () => { did.push("settle"); return { ok: true } },
    tidy: async () => { did.push("tidy") },
  })
  const saved = get("settings", "main")!.teachTry!
  need(saved.state === "failed" && !saved.parts && saved.why === limitedWait, `Blocked finishTry must surface the route wait: ${JSON.stringify(saved)}`)
  need(did.join() === "settle,tidy", `Blocked finishTry must still settle and tidy: ${did}`)
  clearLimits()

  // 8. Selected role at its limit: auto falls back to non-DeepSeek (Astra), ask waits.
  spent(strong, "Resets in 10m")
  checkParity(
    "limited-role-auto-skips-deepseek",
    pAuto,
    "Refactor parser",
    { small: false, parts: [{ what: "Refactor parser" }] },
    false,
    r => need("model" in r && r.model === astra && r.stands?.why === "limit", JSON.stringify(r)),
  )
  checkParity(
    "limited-role-ask-waits",
    pSelected,
    "Refactor parser",
    { small: false, parts: [{ what: "Refactor parser" }] },
    false,
    r => need("wait" in r && r.wait.includes(strong), JSON.stringify(r)),
  )
  clearLimits()

  // 9. Older answers without small cannot override the selected role or turn on DeepSeek.
  checkParity(
    "older-answer-compatibility",
    pSelected,
    "Fix a typo",
    { parts: [{ what: "Fix a typo", model: cheap, rule: "R1" }] },
    false,
    r => need("model" in r && r.model === strong && !r.rule && !r.stands, JSON.stringify(r)),
  )

  const { leader, replan } = await import("../../src/prompts.ts")
  const { readTasks } = await import("../../src/quests.ts")
  const { workerRules } = await import("../../src/worker-rules.ts")
  const mixed = base("ichor", { name: "Ichor", allowed: { party: [flash, astra] }, teach: workerRules })
  const quest: Quest = { id: "q", project: mixed.id, n: 1, state: "planning", title: "History", goal: "Format durations", round: 1, at: now }
  const context = { brief: "Plan.", tavern: "", files: "" }
  for (const project of [mixed, base("bryta", { name: "Bryta", allowed: { party: [flash] }, teach: [{ ...card, model: flash }] })]) {
    const q = { ...quest, project: project.id }
    for (const prompt of [
      leader(project, q, context),
      replan(project, q, { ...context, questBranch: "ichor/q1", done: [], failed: [], left: [], startAt: 1 }),
      tryAsk(project, q.goal),
    ]) {
      for (const phrase of ["multi-task quests", "scoped read-only research", "focused edits", "writing tests",
        "text-only tool outputs", "screenshot inspection", "everyday DeepSeek", "Helium", "Neon", "Astra", "done_means"])
        need(prompt.includes(phrase), `Missing ${phrase} in ${project.name} prompt`)
    }
  }

  const edit = { what: "Format time", title: "Format seconds", brief: "Handle zero seconds", done_means: "Zero renders as 0s",
    role: "builder", files: ["src/format.ts"], rule: "R1" }
  const parts = [
    { ...edit, role: "scout", title: "Trace formatDuration", brief: "Find callers in src/format.ts", done_means: "List callers with line numbers" },
    { ...edit, title: "Test zero seconds", brief: "Add a regression test", files: ["tests/format.test.ts"] },
    { ...edit, rule: "R4" },
    { ...edit, title: "Inspect a screenshot" },
    { ...edit, brief: "Inspect a screenshot of the result" },
    { ...edit, done_means: "Compare screenshots visually" },
  ]
  const preview = readTryOutcome(mixed, quest.goal, answer({ parts }))
  need(preview.kind === "done" && preview.parts.length === parts.length, JSON.stringify(preview))
  for (const [i, part] of parts.entries()) {
    const [task] = readTasks([{ ...part, n: 1 }], mixed)
    need(task, JSON.stringify(part))
    const actual = routeTask(mixed, task)
    const got = preview.parts[i]!
    need("model" in actual && actual.model === got.model && actual.rule?.id === got.rule?.id, JSON.stringify({ part, actual, got }))
    if (i < 2) need(got.model === flash, JSON.stringify({ part, got }))
    else if (part.rule === "R4") need(got.model === astra && got.rule?.id === "difficult", JSON.stringify(got))
    else need(got.model !== flash, JSON.stringify({ part, got }))
  }
  console.log("teach-routing: Leader and preview cover scoped research, test edits, specialist cards and text-only tool output limits")
  console.log("teach-routing: Teach and real routing agree across opted-in small DeepSeek, selected roles, catalog checks, provider limits and older answers")
} finally {
  clearLimits()
}
process.exit(0)
