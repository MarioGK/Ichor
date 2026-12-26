/** Parity between Teach ("Try it") and real engine routing using the same project, catalog and limits. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Run, Task, TeachRule } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-teach-routing-"))
process.env.ICHOR_HOME = join(home, "ichor")
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => rmSync(home, { recursive: true, force: true }))

const opus = "claudeAgent/claude-opus-5-6:high"
const sonnet = "claudeAgent/claude-sonnet-5-6:medium"
const deep = "opencode/opencode-go/deepseek-v4.1-flash"
const downDeep = "openrouter/deepseek/deepseek-chat"
const astra = "codex/gpt-6.3-astra:high"

mkdirSync(process.env.ICHOR_HOME, { recursive: true })
writeFileSync(join(process.env.ICHOR_HOME, "models.json"), JSON.stringify({
  v: 1,
  servers: [{
    id: "alpha",
    at: Date.now(),
    goodAt: Date.now(),
    ok: true,
    more: 0,
    providers: [
      {
        id: "claudeAgent",
        driver: "claudeAgent",
        canRun: true,
        more: 0,
        models: [
          { id: "claude-opus-5-6", key: "claudeAgent/claude-opus-5-6", name: "Claude Opus 5.6", maker: "Anthropic", optionId: "effort", levels: ["low", "medium", "high"], level: "high", favorite: true },
          { id: "claude-sonnet-5-6", key: "claudeAgent/claude-sonnet-5-6", name: "Claude Sonnet 5.6", maker: "Anthropic", optionId: "effort", levels: ["low", "medium", "high"], level: "medium", favorite: false },
        ],
      },
      {
        id: "opencode",
        driver: "opencode",
        canRun: true,
        more: 0,
        models: [
          { id: "opencode-go/deepseek-v4.1-flash", key: "opencode/opencode-go/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", maker: "DeepSeek", optionId: "variant", levels: [], favorite: false },
        ],
      },
      {
        id: "openrouter",
        driver: "openrouter",
        canRun: false,
        why: "Not signed in",
        more: 0,
        models: [
          { id: "deepseek/deepseek-chat", key: "openrouter/deepseek/deepseek-chat", name: "DeepSeek Chat", maker: "DeepSeek", optionId: "effort", levels: [], favorite: false },
        ],
      },
      {
        id: "codex",
        driver: "codex",
        canRun: true,
        more: 0,
        models: [
          { id: "gpt-6.3-astra", key: "codex/gpt-6.3-astra", name: "GPT-6.3 Astra", maker: "OpenAI", optionId: "reasoningEffort", levels: ["low", "medium", "high"], level: "high", favorite: false },
        ],
      },
    ],
  }],
}))

const { get, save } = await import("../../src/store.ts")
const { clearLimits, spent } = await import("../../src/models.ts")
const { dispatchTask, post, readTasks } = await import("../../src/quests.ts")
const { assessTask } = await import("../../src/task-assessment.ts")
const { routeTask } = await import("../../src/task-routing.ts")
const { finishTry, readTry, readTryOutcome, tryTiming } = await import("../../src/teach-try.ts")

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }

save("server", { id: "alpha", ssh: null, on: true })

const rules: TeachRule[] = [
  { id: "media", name: "Claude Sonnet", model: sonnet, for: "Encoding of media: video and sound", examples: ["Make the intro video smaller"] },
  { id: "everyday", name: "DeepSeek", model: deep, for: "Everyday work, lookups and wording", examples: ["Fix the typo"] },
  { id: "ui", name: "GPT Astra", model: astra, for: "Pages and design", examples: ["Make the start page nicer"] },
]

const baseProject = (id: string, allowedParty: string[], teach: TeachRule[]): Project => save("project", {
  id,
  name: "Lantern",
  url: "https://github.com/example/lantern.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: { god: opus, leader: opus, party: opus, judge: opus, helper: opus },
  allowed: { party: allowedParty },
  teach,
} as Project)

const p = baseProject("p", [sonnet, deep], rules)
const pNoCheap = baseProject("p-no-cheap", [sonnet], [rules[0]!])
const pDownCheap = baseProject("p-down-cheap", [sonnet, downDeep], [rules[0]!])

const answer = (parts: unknown) => `\`\`\`json\n${JSON.stringify({ parts })}\n\`\`\``

type RouteResult = ReturnType<typeof routeTask>
type TryOut = ReturnType<typeof readTryOutcome>

function checkParity(
  label: string,
  project: Project,
  wish: string,
  rawPart: Record<string, unknown>,
  task: Partial<Task>,
  extra?: (routed: RouteResult, out: TryOut) => void,
) {
  const routed = routeTask(project, task)
  const text = answer([rawPart])
  const out = readTryOutcome(project, wish, text)
  const parts = readTry(project, wish, text)

  if ("wait" in routed) {
    need(out.kind === "wait", `${label}: expected Teach wait to match routeTask wait (${routed.wait}), got ${JSON.stringify(out)}`)
    need(parts === undefined, `${label}: blocked wait must never return fabricated Teach parts`)
    need(out.what === task.title, `${label}: blocked wait must name the specific task "${task.title}", got "${out.what}"`)
    need(out.wait.wait === routed.wait, `${label}: wait reason mismatch:\n  routeTask: ${routed.wait}\n  Teach:     ${out.wait.wait}`)
    need(out.why.includes(task.title!) && out.why.includes(routed.wait), `${label}: explanation must name task and reason: ${out.why}`)
    need(!/could be read/i.test(out.why), `${label}: blocked wait must not look like an invalid-answer error: ${out.why}`)
  } else {
    need(out.kind === "done" && out.parts.length === 1, `${label}: expected Teach done to match routeTask (${routed.model}), got ${JSON.stringify(out)}`)
    need(parts?.length === 1 && parts[0]!.model === routed.model, `${label}: readTry model mismatch`)
    const got = out.parts[0]!
    need(got.model === routed.model, `${label}: model mismatch (routeTask=${routed.model}, Teach=${got.model})`)
    need((got.rule?.id ?? undefined) === (routed.rule?.id ?? undefined), `${label}: rule mismatch (routeTask=${routed.rule?.id}, Teach=${got.rule?.id})`)
    need((got.stands?.why ?? undefined) === (routed.stands?.why ?? undefined), `${label}: stands.why mismatch (routeTask=${routed.stands?.why}, Teach=${got.stands?.why})`)
    need((got.stands?.for ?? undefined) === (routed.stands?.for ?? undefined), `${label}: stands.for mismatch (routeTask=${routed.stands?.for}, Teach=${got.stands?.for})`)
  }
  extra?.(routed, out)
}

try {
  const mixed = save("project", { ...p, id: "mixed", models: { ...p.models, party: astra },
    allowed: { party: [deep] }, teach: [{ id: "storage", name: "Storage", model: astra, for: "database migration", examples: [] }] })
  const wish = "Correct spelling in help text and migrate database storage"
  const quest = post(mixed, { title: wish, goal: wish })
  const parts = [
    { what: "Correct spelling in help text", hard: 1, risk: "low", riskWhy: "Wording only." },
    { what: "Migrate database storage", hard: 5, risk: "high", riskWhy: "Existing rows must survive." },
  ]
  const [copy, storage] = readTasks(parts.map((part, i) => ({ ...part, n: i + 1, title: part.what, brief: part.what })), mixed)
  need(copy?.model === deep && storage?.model === astra, JSON.stringify([copy, storage]))
  const preview = () => readTryOutcome(mixed, wish, answer(parts))
  const ready = preview()
  need(ready.kind === "done" && ready.parts.length === 2, JSON.stringify(ready))
  for (const [i, task] of [copy, storage].entries()) {
    const routed = dispatchTask(mixed, task, quest)
    need("model" in routed && routed.model === task.model && ready.parts[i]?.model === routed.model
      && ready.parts[i]?.rule?.id === routed.rule?.id, JSON.stringify({ ready, routed }))
  }
  spent(deep, "429")
  const blocked = preview()
  const waiting = dispatchTask(mixed, copy, quest)
  const available = dispatchTask(mixed, storage, quest)
  need("wait" in waiting && waiting.cause === "limit" && blocked.kind === "wait" && blocked.blocked.length === 1
    && blocked.what === copy.title && blocked.wait.wait === waiting.wait, JSON.stringify({ blocked, waiting }))
  need("model" in available && available.model === astra, JSON.stringify(available))
  clearLimits()

  // 1. Everyday low-risk work -> DeepSeek first (never Opus).
  checkParity(
    "everyday-deepseek",
    p,
    "Fix typo in help text",
    { what: "Fix typo in help text", model: "", rule: "", hard: 1, risk: "low", riskWhy: "wording only" },
    { title: "Fix typo in help text", brief: "Fix typo in help text", hard: 1, risk: "low", riskWhy: "wording only", modelSource: "automatic" },
    r => need("model" in r && r.model === deep, `Everyday work must pick DeepSeek: ${JSON.stringify(r)}`),
  )

  // 2. Hard risky work -> strong model (never DeepSeek).
  checkParity(
    "hard-risky-strong",
    p,
    "Change sign-in token verification",
    { what: "Change sign-in token verification", model: "", rule: "", hard: 4, risk: "high", riskWhy: "sign-in security" },
    { title: "Change sign-in token verification", brief: "Change sign-in token verification", hard: 4, risk: "high", riskWhy: "sign-in security", modelSource: "automatic" },
    r => need("model" in r && r.model !== deep, `Risky sign-in work must pick a strong model: ${JSON.stringify(r)}`),
  )

  // 3. Matching Teach rule -> Sonnet with rule mark.
  checkParity(
    "matching-rule",
    p,
    "Make the intro video smaller",
    { what: "Encode the intro video", model: sonnet, rule: "R1", hard: 2, risk: "low", riskWhy: "media only" },
    { title: "Encode the intro video", brief: "Make the intro video smaller", hard: 2, risk: "low", riskWhy: "media only", model: sonnet, rule: { id: "media", name: "Claude Sonnet", for: rules[0]!.for }, modelSource: "rule" },
    r => need("model" in r && r.model === sonnet && r.rule?.id === "media", `Matching rule must pick Sonnet: ${JSON.stringify(r)}`),
  )

  // 4. Explicit owner override on easy work -> named model wins over DeepSeek.
  checkParity(
    "owner-override",
    p,
    "Use Claude Opus to fix the typo",
    { what: "Fix the typo", model: opus, rule: "", hard: 1, risk: "low", riskWhy: "wording only" },
    { title: "Fix the typo", brief: "Use Claude Opus to fix the typo", hard: 1, risk: "low", riskWhy: "wording only", model: opus, modelSource: "owner" },
    r => need("model" in r && r.model === opus, `Explicit owner override must pick Opus: ${JSON.stringify(r)}`),
  )

  // 5. Explicit owner override when the named model is at its limit -> specific wait, no silent swap.
  spent(opus, "Resets in 10m")
  checkParity(
    "owner-override-limited",
    p,
    "Use Claude Opus to fix the typo",
    { what: "Fix the typo", model: opus, rule: "", hard: 1, risk: "low", riskWhy: "wording only" },
    { title: "Fix the typo", brief: "Use Claude Opus to fix the typo", hard: 1, risk: "low", riskWhy: "wording only", model: opus, modelSource: "owner" },
    r => need("wait" in r, `Limited owner override must wait: ${JSON.stringify(r)}`),
  )
  clearLimits()

  // 6. Unusable Teach rule on ordinary work -> eligible DeepSeek with rule & stands.
  checkParity(
    "unusable-rule",
    p,
    "Adjust button spacing",
    { what: "Adjust button spacing", model: "", rule: "R3", hard: 1, risk: "low", riskWhy: "small style tweak" },
    { title: "Adjust button spacing", brief: "Adjust button spacing", hard: 1, risk: "low", riskWhy: "small style tweak", rule: { id: "ui", name: "GPT Astra", for: rules[2]!.for }, stands: { for: "GPT Astra", why: "allow" }, modelSource: "rule" },
    r => need("model" in r && r.model === deep && r.rule?.id === "ui" && r.stands?.why === "allow", `Unusable rule must fall back to DeepSeek with allow stands: ${JSON.stringify(r)}`),
  )

  // 7. Missing cheap model (not allowed on project) -> wait, never silently spend on Opus/Sonnet.
  checkParity(
    "missing-cheap-model",
    pNoCheap,
    "Fix typo in docs",
    { what: "Fix typo in docs", model: "", rule: "", hard: 1, risk: "low", riskWhy: "wording only" },
    { title: "Fix typo in docs", brief: "Fix typo in docs", hard: 1, risk: "low", riskWhy: "wording only", modelSource: "automatic" },
    r => need("wait" in r, `Missing cheap model must wait instead of picking Opus: ${JSON.stringify(r)}`),
  )

  // 8. Unavailable cheap model (provider disabled in catalog) -> wait, never silently spend on Opus/Sonnet.
  checkParity(
    "unavailable-cheap-model",
    pDownCheap,
    "Rename help label",
    { what: "Rename help label", model: "", rule: "", hard: 1, risk: "low", riskWhy: "small wording change" },
    { title: "Rename help label", brief: "Rename help label", hard: 1, risk: "low", riskWhy: "small wording change", modelSource: "automatic" },
    r => need("wait" in r, `Unavailable cheap model must wait instead of picking Opus: ${JSON.stringify(r)}`),
  )

  // 9. Limited cheap model -> wait in both routeTask and finishTry's failure/explanation channel.
  spent(deep, "Resets in 10m")
  const limitedRaw = { what: "Add simple unit test", model: "", rule: "", hard: 1, risk: "low", riskWhy: "simple test only" }
  const limitedTask: Partial<Task> = { title: "Add simple unit test", brief: "Add simple unit test", hard: 1, risk: "low", riskWhy: "simple test only", modelSource: "automatic" }
  let limitedWait = ""
  checkParity(
    "limited-cheap-model",
    p,
    "Add simple unit test",
    limitedRaw,
    limitedTask,
    r => {
      need("wait" in r, `Limited cheap model must wait instead of spending on Opus: ${JSON.stringify(r)}`)
      limitedWait = r.wait
    },
  )

  tryTiming.lookMs = 5
  const did: string[] = []
  save("settings", { id: "main", teachTry: { id: "try-wait", project: p.id, wish: "Add simple unit test", at: Date.now(), state: "asking" } } as never)
  const run: Run = { server: "alpha", thread: "t-wait", link: "", model: opus, branch: "ichor/try-wait", started: Date.now() - 30_000 }
  await finishTry("try-wait", p, "Add simple unit test", run, {
    look: async () => ({ state: "done", text: answer([limitedRaw]), link: "" }),
    stop: async () => { did.push("stop") },
    settle: async () => { did.push("settle"); return { ok: true } },
    tidy: async () => { did.push("tidy") },
  })
  const saved = get("settings", "main")!.teachTry!
  need(saved.state === "failed" && !saved.parts && saved.by === opus, `Blocked finishTry must fail cleanly without fabricating a model: ${JSON.stringify(saved)}`)
  need(saved.why?.includes("Add simple unit test") && saved.why.includes(limitedWait), `Blocked finishTry must include specific task and wait reason: ${saved.why}`)
  need(!/could be read/i.test(saved.why!), `Blocked finishTry must not report a generic invalid-answer error: ${saved.why}`)
  need(did.join() === "settle,tidy", `Blocked finishTry must still settle and tidy: ${did}`)
  clearLimits()

  // 10. Compatibility with older answers (no hard, risk, riskWhy).
  const oldRulePart = { what: "Encode the intro video", model: sonnet, rule: "R1" }
  const oldRuleAssess = assessTask(oldRulePart, { title: "Encode the intro video", brief: "Make the intro video smaller" })
  checkParity(
    "older-answer-rule",
    p,
    "Make the intro video smaller",
    oldRulePart,
    { title: "Encode the intro video", brief: "Make the intro video smaller", ...oldRuleAssess, model: sonnet, rule: { id: "media", name: "Claude Sonnet", for: rules[0]!.for }, modelSource: "rule" },
    r => need("model" in r && r.model === sonnet && r.rule?.id === "media", `Older ruled answer must still pick Sonnet: ${JSON.stringify(r)}`),
  )
  const oldBarePart = { what: "Fix typo in README" }
  const oldBareAssess = assessTask(oldBarePart, { title: "Fix typo in README", brief: "Fix typo in README" })
  checkParity(
    "older-answer-bare",
    p,
    "Fix typo in README",
    oldBarePart,
    { title: "Fix typo in README", brief: "Fix typo in README", ...oldBareAssess, modelSource: "automatic" },
  )

  console.log("teach-routing: Teach and real routing match across everyday, risky, rule, owner override, missing/unavailable/limited cheap models and older answers")
} finally {
  clearLimits()
}
process.exit(0)
