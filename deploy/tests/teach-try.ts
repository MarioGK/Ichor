/** "Try it": the question to the Leader, how its answer is read, what is refused, how a try ends, and what is tidied after it. */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Run, TeachRule } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-teach-try-"))
process.env.ICHOR_HOME = join(home, "ichor")
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => rmSync(home, { recursive: true, force: true }))

const opus = "claudeAgent/claude-opus-5-6:high", sonnet = "claudeAgent/claude-sonnet-5-6:medium"
const deep = "opencode/opencode-go/deepseek-v4.1-flash", astra = "codex/gpt-6.3-astra:high"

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

const { get, remove, save } = await import("../../src/store.ts")
const { clearLimits, limited, spent } = await import("../../src/models.ts")
const { ASSESSMENT_GUIDE, assessTask } = await import("../../src/task-assessment.ts")
const { routeTask } = await import("../../src/task-routing.ts")
const { finishTry, readTry, readTryOutcome, TIDY, tryAsk, tryTeach, tryTiming } = await import("../../src/teach-try.ts")

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }

save("server", { id: "alpha", ssh: null, on: true })

const rules: TeachRule[] = [
  { id: "media", name: "Claude Sonnet", model: sonnet, for: "Encoding of media: video and sound", examples: ["Make the intro video smaller"] },
  { id: "everyday", name: "DeepSeek", model: deep, for: "Everyday work, also a short video clip", examples: ["Fix the typo"] },
  { id: "ui", name: "GPT Astra", model: astra, for: "Pages and design", examples: ["Make the start page nicer"] },
]
const p = save("project", {
  id: "p", name: "Lantern", url: "https://github.com/example/lantern.git", branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: opus, leader: opus, party: opus, judge: opus, helper: opus },
  // Astra is not allowed here, so its rule cannot be used.
  allowed: { party: [sonnet, deep] },
  teach: rules,
} as Project)
const answer = (parts: unknown) => `Here it is.\n\`\`\`json\n${JSON.stringify({ parts })}\n\`\`\``

// 1. The question.
const q = tryAsk(p, "Make the intro video smaller")
for (const text of [
  "only a trial",
  "use no tool",
  "change nothing",
  ASSESSMENT_GUIDE,
  "Make the intro video smaller",
  "Allowed models:",
  "Encoding of media",
  sonnet,
  `{"parts":[{"what":"","model":"","rule":"","hard":1,"risk":"low","riskWhy":""}]}`,
])
  need(q.includes(text), `The question must hold "${text}":\n${q}`)

// 2. Good, older, broken and foreign answers.
const wish = "Make the intro video smaller"
const good = readTry(p, wish, answer([{ what: "Encode the video", model: sonnet, rule: "R1", hard: 2, risk: "low", riskWhy: "media only" }]))
need(good?.length === 1 && good[0]!.model === sonnet && good[0]!.rule?.id === "media" && !good[0]!.stands, `A good answer: ${JSON.stringify(good)}`)
const older = readTry(p, wish, answer([{ what: "Encode the video", model: sonnet, rule: "R1" }]))
need(older?.length === 1 && older[0]!.model === sonnet && older[0]!.rule?.id === "media" && !older[0]!.stands, `An older answer stays compatible: ${JSON.stringify(older)}`)
for (const broken of ["I cannot say.", "```json\n{\"parts\":\n```", answer("all of it"), answer([]), answer([null, { model: sonnet }])]) {
  need(readTry(p, wish, broken) === undefined, `Nothing can be read from ${broken}`)
  need(readTryOutcome(p, wish, broken).kind === "invalid", `Broken answer must be invalid: ${broken}`)
}
const foreignPart = { what: "Fix the typo", model: "evil/model", rule: "R99", hard: 1, risk: "low", riskWhy: "wording only" }
const foreign = readTry(p, "Fix the typo", answer([foreignPart]))
need(foreign?.length === 1 && foreign[0]!.model === deep && foreign[0]!.model !== "evil/model" && !foreign[0]!.stands, `A disallowed model falls back through shared routing, never evil/model: ${JSON.stringify(foreign)}`)
const oldForeignRaw = { what: "Qqq", model: "evil/model", rule: "R99" }
const oldForeignRoute = routeTask(p, { title: "Qqq", brief: "Zzz", ...assessTask(oldForeignRaw, { title: "Qqq", brief: "Zzz" }), modelSource: "automatic" })
const oldForeignOut = readTryOutcome(p, "Zzz", answer([oldForeignRaw]))
if ("wait" in oldForeignRoute) {
  need(oldForeignOut.kind === "wait" && oldForeignOut.wait.wait === oldForeignRoute.wait, `Older foreign wait matches routeTask: ${JSON.stringify(oldForeignOut)}`)
} else {
  need(oldForeignOut.kind === "done" && oldForeignOut.parts[0]!.model === oldForeignRoute.model && oldForeignOut.parts[0]!.model !== "evil/model", `Older foreign answer matches routeTask: ${JSON.stringify(oldForeignOut)}`)
}
const many = readTry(p, wish, answer(Array.from({ length: 9 }, () => ({ what: "x".repeat(200), model: deep, hard: 1, risk: "low", riskWhy: "small edit" }))))
need(many?.length === 6 && many[0]!.what.length === 90, "At most 6 parts of at most 90 characters")

// 3. A rule that cannot be used, a model at its limit, and a blocked wait.
const unusable = readTry(p, "Zzz", answer([{ what: "Qqq", model: "", rule: "R3", hard: 1, risk: "low", riskWhy: "small change" }]))
need(unusable?.length === 1 && unusable[0]!.model === deep && unusable[0]!.rule?.id === "ui" && unusable[0]!.stands?.why === "allow", `Unusable rule uses eligible DeepSeek and says so: ${JSON.stringify(unusable)}`)
const instead = readTry(p, "Zzz", answer([{ what: "Qqq", model: deep, rule: "R3", hard: 1, risk: "low", riskWhy: "small change" }]))
need(instead?.length === 1 && instead[0]!.model === deep && instead[0]!.rule?.id === "ui" && instead[0]!.stands?.why === "allow", `An unusable rule is named and said so: ${JSON.stringify(instead)}`)
spent(sonnet, "Resets in 10m")
const limitPart = { what: "Encode the video", model: sonnet, rule: "R1", hard: 2, risk: "low", riskWhy: "media only" }
const limitExpected = routeTask(p, { title: "Encode the video", brief: wish, ...assessTask(limitPart, { title: "Encode the video", brief: wish }), model: sonnet, rule: { id: "media", name: "Claude Sonnet", for: rules[0]!.for }, modelSource: "rule" })
const limitOut = readTryOutcome(p, wish, answer([limitPart]))
if ("wait" in limitExpected) {
  need(limitOut.kind === "wait" && limitOut.why.includes("Encode the video") && limitOut.why.includes(limitExpected.wait), `Limited rule wait matches routeTask: ${JSON.stringify(limitOut)}`)
} else {
  need(limitOut.kind === "done" && limitOut.parts[0]!.model === limitExpected.model && limitOut.parts[0]!.model === deep && limitOut.parts[0]!.stands?.why === "limit", `At a limit the next eligible model takes over and says so: ${JSON.stringify(limitOut)}`)
}
clearLimits()
spent(deep, "Resets in 10m")
const blockedPart = { what: "Fix the typo", model: "", rule: "", hard: 1, risk: "low", riskWhy: "wording only" }
const blockedOut = readTryOutcome(p, "Fix the typo", answer([blockedPart]))
need(blockedOut.kind === "wait" && blockedOut.what === "Fix the typo" && blockedOut.why.includes("Fix the typo") && !/could be read/i.test(blockedOut.why), `Exhausted cheap capacity returns a specific wait, never Opus: ${JSON.stringify(blockedOut)}`)
need(readTry(p, "Fix the typo", answer([blockedPart])) === undefined, "A blocked wait never fabricates a model in readTry")
clearLimits()

// 4. What is refused, and what is saved.
remove("server", "alpha")
const refused = (x: Record<string, unknown>) => { try { tryTeach(x); return false } catch { return true } }
save("project", { ...p, id: "old", archived: 1 })
for (const x of [{ project: "p", wish: "  " }, { project: "p" }, { project: "p", wish: "x".repeat(1_001) }, { project: "none", wish }, { project: "old", wish }])
  need(refused(x), `Must be refused: ${JSON.stringify(x).slice(0, 80)}`)
save("settings", { id: "main", stars: ["a/b"] } as never)
const key = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"
tryTeach({ project: "p", wish: `Use ${key} for the video` })
const asking = get("settings", "main")!
need(asking.teachTry?.state === "asking" && asking.teachTry.project === "p" && asking.stars?.[0] === "a/b", `Saved as asking, the rest kept: ${JSON.stringify(asking)}`)
need(!asking.teachTry.wish.includes(key), "A key in the wish is hidden")
need(refused({ project: "p", wish }), "A second one is refused while one is asking")
// There is no server here.
for (let i = 0; i < 100 && get("settings", "main")!.teachTry!.state === "asking"; i++) await Bun.sleep(10)
need(get("settings", "main")!.teachTry!.state === "failed" && get("settings", "main")!.teachTry!.why, "Without a server the try fails and says why")
save("settings", { ...asking, teachTry: { ...asking.teachTry, at: Date.now() - 6 * 60_000 } })
need(!refused({ project: "p", wish }), "A try that was lost does not block the next one")
await Bun.sleep(50)

// 5. The end of a try.
save("server", { id: "alpha", ssh: null, on: true })
tryTiming.lookMs = 5
type Look = { state: "busy" | "done" | "failed" | "unknown"; text: string; link: string; why?: string }
async function finish(look: Look, o: { started?: number; current?: string; wish?: string } = {}) {
  const did: string[] = []
  const w = o.wish ?? wish
  const run: Run = { server: "alpha", thread: "t", link: "", model: opus, branch: "ichor/try-a", started: o.started ?? Date.now() - 30_000 }
  save("settings", { ...get("settings", "main")!, teachTry: { id: o.current ?? "a", project: "p", wish: w, at: Date.now(), state: "asking" } })
  await finishTry("a", p, w, run, {
    look: async () => look,
    stop: async (_, told) => { did.push("stop"); told?.({ ok: true }) },
    settle: async () => { did.push("settle"); return { ok: true } },
    tidy: async () => { did.push("tidy") },
  })
  return { now: get("settings", "main")!.teachTry!, did }
}
const done = await finish({ state: "done", text: answer([{ what: "Encode the video", model: sonnet, rule: "R1", hard: 2, risk: "low", riskWhy: "media only" }]), link: "" })
need(done.now.state === "done" && done.now.by === opus && done.now.parts?.[0]!.model === sonnet, `Done: ${JSON.stringify(done.now)}`)
need(done.did.join() === "settle,tidy", `Settled and tidied: ${done.did}`)
const other = await finish({ state: "done", text: answer([{ what: "Encode", model: sonnet }]), link: "" }, { current: "b" })
need(other.now.state === "asking" && !other.now.parts, "An old try never writes over a newer one")
for (const [look, say] of [[{ state: "done", text: "No idea.", link: "" }, /read/], [{ state: "failed", text: "", link: "", why: "boom" }, /could not answer/]] as [Look, RegExp][]) {
  const x = await finish(look)
  need(x.now.state === "failed" && say.test(x.now.why!) && x.did.includes("settle"), `Failed: ${JSON.stringify(x.now)}`)
}
spent(deep, "Resets in 10m")
const blockedEnd = await finish({ state: "done", text: answer([blockedPart]), link: "" }, { wish: "Fix the typo" })
need(blockedEnd.now.state === "failed" && !blockedEnd.now.parts && blockedEnd.now.why?.includes("Fix the typo") && !/could be read/i.test(blockedEnd.now.why!) && blockedEnd.did.join() === "settle,tidy", `Blocked try surfaces specific task and wait reason: ${JSON.stringify(blockedEnd)}`)
clearLimits()
const slow = await finish({ state: "busy", text: "", link: "" }, { started: Date.now() - tryTiming.longestMs })
need(slow.now.state === "failed" && /too long/.test(slow.now.why!) && slow.did.includes("stop") && slow.did.includes("settle"), `Too long: ${JSON.stringify(slow)}`)
const full = await finish({ state: "failed", text: "", link: "", why: "Usage limit reached. Resets in 10m" })
need(full.now.state === "failed" && /limit/.test(full.now.why!) && limited.size === 1, `At its limit, and Ichor knows it: ${JSON.stringify(full.now)}`)
clearLimits()

// 6. The folder and the branch of a try are tidied, but not while something in it would be lost.
const sh = (script: string, env: Record<string, string> = {}) => {
  const r = Bun.spawnSync(["bash", "-c", script], { env: { ...process.env, HOME: home, T3CODE_HOME: `${home}/t3`, ...env }, stdout: "pipe", stderr: "pipe" })
  need(r.exitCode === 0, `${script.slice(0, 40)}: ${r.stderr}`)
  return r.stdout.toString()
}
mkdirSync(`${home}/t3/worktrees`, { recursive: true })
sh(`git init -q -b main "$HOME/origin" && git -C "$HOME/origin" -c user.name=t -c user.email=t@t commit -q --allow-empty -m one
git clone -q "$HOME/origin" "$HOME/ichor/projects/p"
for n in clean dirty; do git -C "$HOME/ichor/projects/p" worktree add -q -b "ichor/try-$n" "$HOME/t3/worktrees/$n" origin/main; done
echo work > "$HOME/t3/worktrees/dirty/new"`)
for (const n of ["clean", "dirty"]) sh(TIDY, { ID: "p", BRANCH: `ichor/try-${n}` })
const branches = sh(`git -C "$HOME/ichor/projects/p" branch --format='%(refname:short)'`)
need(!existsSync(`${home}/t3/worktrees/clean`) && !branches.includes("ichor/try-clean"), `The clean folder and its branch are gone: ${branches}`)
need(existsSync(`${home}/t3/worktrees/dirty/new`) && branches.includes("ichor/try-dirty"), "A folder with work in it stays")

console.log("teach-try: the question, the answers, the refusals, the end of a try and the tidying are right")
process.exit(0)
