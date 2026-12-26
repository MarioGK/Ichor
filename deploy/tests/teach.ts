/** "Teach": the first rules, what state each one is in, which rule fits a text, saving, allowing, and that members see nothing of it. */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Pickable } from "../../src/model-words.ts"
import type { Project, Settings, Task, TeachRule } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-teach-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
const { choose, fitModels, fitting, rulesFor, START, stateOf, teachText } = await import("../../src/teach.ts")
const { allowModel, rulesOf, setTeach } = await import("../../src/taught.ts")
const { get, save } = await import("../../src/store.ts")
const { member, seen } = await import("../../src/member.ts")
const { ORDERS } = await import("../../src/rights.ts")

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
/** The order of the names inside a rule says nothing. The order in a list does. */
const sorted = (_: string, v: unknown) => v && typeof v === "object" && !Array.isArray(v) ? Object.fromEntries(Object.entries(v).sort()) : v
function same(got: unknown, want: unknown, what: string) { const a = JSON.stringify(got, sorted), b = JSON.stringify(want, sorted); need(a === b, `${what}:\n  expected: ${b}\n  got:      ${a}`) }
function refused(f: () => void, what: string) { try { f() } catch { return } throw new Error(`Not refused: ${what}`) }

const mk = (key: string, levels: string[] = [], can = true): Pickable => ({ key, name: key.split("/")[1]!, maker: "x", levels, servers: [{ id: "delta", can }] })
const NEON = "antigravity/gemini-4-neon", ASTRA = "codex/gpt-6-astra", OPUS = "claudeAgent/claude-opus-5-6", SONNET = "claudeAgent/claude-sonnet-5-6", SEEK = "opencode/deepseek-v4-flash"
const full = [mk(NEON), mk(ASTRA, ["medium", "high"]), mk(OPUS, ["medium", "high"]), mk(SONNET, ["medium"]), mk(SEEK)]
const allowed = [NEON, `${ASTRA}:medium`, `${OPUS}:high`, `${SONNET}:medium`, SEEK]
const [, ui, code, , everyday] = START as [TeachRule, TeachRule, TeachRule, TeachRule, TeachRule]

// 1. The five rules of the start, with a full, a partial and an empty list of models.
same(START.map(r => [r.id, r.name, r.families]), [["benchmarks", "Gemini Neon", ["gemini-neon"]], ["ui", "GPT Astra", ["gpt-astra"]], ["code", "Claude Opus", ["opus"]], ["media", "Claude Sonnet", ["sonnet"]], ["everyday", "DeepSeek", ["deepseek-flash", "deepseek-pro"]]], "The first rules")
need(START.every(r => r.for && r.examples.length === 2), "Every first rule says what it is for, with two examples")
same(START.map(r => stateOf(r, full, allowed)), allowed.map(model => ({ model, state: "ok" })), "All five can be used")
const partial = [mk(NEON), mk(OPUS, ["medium"], false)]
same(START.map(r => stateOf(r, partial, [])), [{ model: NEON, state: "allow" }, { state: "gone" }, { model: `${OPUS}:medium`, state: "server" }, { state: "gone" }, { state: "gone" }], "A partial list")
same(START.map(r => stateOf(r, [], []).state), ["unread", "unread", "unread", "unread", "unread"], "Nothing read yet")

// 2. A model that is typed, a level, and the second family.
const typed: TeachRule = { id: "t", model: "own/model", name: "Mine", for: "x", examples: [] }
same([stateOf(typed, full, []).state, stateOf(typed, full, ["own/model"]).state, stateOf(typed, [], ["own/model:low"])], ["allow", "ok", { model: "own/model:low", state: "ok" }], "A typed model counts by what is allowed")
same(stateOf({ ...typed, model: `${OPUS}:max` }, full, [`${OPUS}:high`]).state, "allow", "Another level is not allowed by this one")
same(stateOf(everyday, [mk("opencode/deepseek-v4-pro")], ["opencode/deepseek-v4-pro"]), { model: "opencode/deepseek-v4-pro", state: "ok" }, "The second family when the first is not there")

// 3. Which rules fit, also in other languages.
const ids = (text: string, rules: readonly TeachRule[] = START) => fitting(rules, text).map(r => r.id)
same(ids("Make the intro video smaller for phones")[0], "media", "A video wish")
same(ids("Measure how fast the search is")[0], "benchmarks", "A benchmark")
same(ids("zebra"), [], "Nothing fits, so no rule")
same(ids("Diminuir o vídeo da introdução")[0], "media", "Portuguese finds the same word, with its accent")
const pt: TeachRule[] = [
  { id: "telas", name: "Astra", for: "Telas e aparência", examples: ["Deixar a página inicial mais bonita"] },
  { id: "medir", name: "Neon", for: "Medições de desempenho", examples: ["Medir qual busca é mais rápida"] },
]
same([ids("A pagina inicial está feia", pt), ids("medicao da busca", pt), ids("para com uma que não", pt)], [["telas"], ["medir"], []], "Portuguese, without accents and without common words")
same(ids("优化视频编码", [{ id: "zh", name: "S", for: "视频编码", examples: [] }]), ["zh"], "A language without spaces")
same(fitModels(START, "Make the start page nicer on the phone", full, allowed)[0], `${ASTRA}:medium`, "The model of the best rule")
same(fitModels([ui, { ...ui, id: "ui2" }], "start page", full, allowed), [`${ASTRA}:medium`], "No model twice")
same(fitModels(START, "Make the start page nicer", full, []), [], "Only models that can be used")

// 4. The text for the God and the Leaders.
const wish = "Make the start page nicer"
const told = teachText(START, full, allowed, wish)
need(told.split("\n").length === 5 && told.startsWith(`R1 ${NEON} = Benchmarks and measuring`), `One line for each rule:\n${told}`)
need(told.split("\n")[1] === `R2 ${ASTRA}:medium = UI: pages, design and how things feel. E.g. "Make the start page nicer"`, `Only the fitting example:\n${told}`)
need(!told.includes("sign-in"), "An example that does not fit is left out")
need(teachText(START, full, [], wish).includes("R2 GPT Astra (not usable now) = UI:"), "A rule that cannot be used says so")
need(teachText([{ ...ui, examples: ["start page one", "start page two", "start page three"] }], full, allowed, wish).split("\"").length === 5, "At most 2 examples")
const many = Array.from({ length: 24 }, (_, i) => ({ id: `r${i}`, name: "N".repeat(60), for: "word ".repeat(60), examples: ["start page ".repeat(14)] }))
for (const max of [1400, 700, 100, 10]) need(teachText(many, full, allowed, wish, max).length <= max, `Longer than ${max}`)
need(teachText(START, full, allowed, wish, told.length - 1).length < told.length && !teachText(START, full, allowed, wish, 500).includes("E.g."), "Examples go first")
same([teachText([], full, allowed), teachText([{ id: "e", name: "", for: " ", examples: [""] }], full, allowed)], ["", ""], "Empty texts are skipped")

// 5. The model of a task: all four cases.
const mark = (r: TeachRule) => ({ id: r.id, name: r.name, for: r.for })
for (const rule of ["R2", "r2", 2]) same(choose(START, { model: `${OPUS}:high`, rule }, "x", full, allowed), { model: `${ASTRA}:medium`, rule: mark(ui) }, `The named rule wins, written as ${rule}`)
const noAstra = allowed.filter(a => !a.startsWith(ASTRA))
same(choose(START, { model: `${OPUS}:high`, rule: "R2" }, wish, full, noAstra), { model: `${OPUS}:high`, rule: mark(ui), stands: { for: "GPT Astra", why: "allow" } }, "Not allowed: the Leader's model stands in")
same(choose(START, { rule: "R2" }, "The intro video for phones", full, noAstra), { model: `${SONNET}:medium`, rule: mark(ui), stands: { for: "GPT Astra", why: "allow" } }, "Not allowed and none said: the next fitting one")
same(choose(START, { rule: "R2" }, "zebra", full.filter(m => m.key !== ASTRA), noAstra), { rule: mark(ui), stands: { for: "GPT Astra", why: "server" } }, "Nothing to take over")
same(choose(START, { model: SEEK }, "Fix the typo", full, allowed), { model: SEEK, rule: mark(everyday) }, "A model alone gets the rule of that model")
same(choose(START, { model: `${OPUS}:high`, rule: "R9" }, "Quests start twice", full, allowed), { model: `${OPUS}:high`, rule: mark(code) }, "A rule that is not there is not believed")
same(choose(START, { model: `${OPUS}:high` }, "zebra", full, allowed), { model: `${OPUS}:high` }, "No rule fits, so none is claimed")
same(choose(START, { model: "claudeAgent/claude-haiku-5-5" }, "x", full, allowed), { model: "claudeAgent/claude-haiku-5-5" }, "A model without a rule keeps it")
same(choose(START, {}, wish, full, allowed), {}, "Nothing said")

// 6. Saving for all Gods and for one.
const models = { god: `${OPUS}:medium`, leader: `${OPUS}:high`, party: `${OPUS}:medium`, judge: `${OPUS}:high`, helper: "claudeAgent/claude-haiku-5-5:low" }
const god = (id: string, more: Partial<Project> = {}): Project => ({ id, name: id, url: "", branch: "main", rule: "any", servers: [], push: "ask", models, ...more })
save("project", god("harbor", { routing: "Neon builds", members: ["mem"] }))
save("project", god("quarry"))
save("project", god("old", { archived: 1 }))
const own = () => get("project", "harbor")!, forAll = () => get("settings", "main") as Settings
same(rulesOf(own()), START, "Without a change the first rules count")
const rule: TeachRule = { id: "one", model: `${NEON}:high`, families: ["gemini-neon"], name: " Neon ", for: "", examples: ["", "half writ "] }
setTeach({ rules: [{ ...rule, odd: 1 }] })
same(forAll().teach, [rule], "Stored as sent, empty texts too, and nothing unknown")
need(forAll().rent, "The other settings stay")
same(rulesOf(own()), [rule], "All Gods get them")
setTeach({ project: "harbor", rules: [ui] })
same([rulesOf(own()), rulesOf(get("project", "quarry")!)], [[ui], [rule]], "One God differs")
need(own().routing === "Neon builds" && own().members?.[0] === "mem", "What stood there before is not lost")
setTeach({ project: "harbor", rules: [] })
same(rulesOf(own()), [], "A God can have no rules at all")
setTeach({ project: "harbor", rules: null })
same(rulesOf(own()), [rule], "Back to the rules of all Gods")
setTeach({ rules: [{ ...rule, for: "Use password: hunter2-hunter2" }] })
need(forAll().teach![0]!.for === "Use password: (hidden)", `A password is hidden: ${forAll().teach![0]!.for}`)
setTeach({ rules: null })
same([forAll().teach, rulesOf(own())], [undefined, START], "Back to the first rules")
same(rulesFor({ teach: [ui] }, { teach: [code] }), [ui], "Own rules come before those of all")

const bad: unknown[] = [undefined, "x", [null], [{ ...rule, id: "a b" }], [{ ...rule, id: "x".repeat(41) }], [rule, rule], [{ ...rule, model: "neon" }], [{ ...rule, families: ["llama"] }],
  [{ ...rule, families: "opus" }], [{ ...rule, name: "x".repeat(61) }], [{ ...rule, for: "x".repeat(301) }], [{ ...rule, name: undefined }],
  [{ ...rule, examples: Array(13).fill("x") }], [{ ...rule, examples: ["x".repeat(161)] }], Array.from({ length: 25 }, (_, i) => ({ ...rule, id: `r${i}` }))]
for (const rules of bad) refused(() => setTeach({ rules }), JSON.stringify(rules)?.slice(0, 80) ?? "no rules")
refused(() => setTeach({ project: "nope", rules: null }), "a God that is not there")
need(forAll().teach === undefined, "Something refused was stored")

// 7. Allowing a model, for one God and for all.
const party = (id: string) => get("project", id)!.allowed?.party ?? []
allowModel({ project: "harbor", model: NEON }); allowModel({ project: "harbor", model: NEON })
same([party("harbor"), party("quarry")], [[NEON], []], "One God, and only once")
allowModel({ model: ASTRA })
same([party("harbor"), party("quarry"), party("old")], [[NEON, ASTRA], [ASTRA], []], "Every God that is not archived")
allowModel({ model: models.party })
same(party("quarry"), [ASTRA], "The usual model of the Party is allowed already")
save("project", { ...get("project", "quarry")!, allowed: { party: Array.from({ length: 20 }, (_, i) => `a/m${i}`), judge: [OPUS] } })
try { allowModel({ model: SONNET }); throw new Error("A full list was not refused") } catch (e) { need((e as Error).message.includes("quarry"), `The error does not name the God: ${(e as Error).message}`) }
need(!party("harbor").includes(SONNET), "Nothing is saved when one God has no room")
refused(() => allowModel({ model: "sonnet" }), "no model")
refused(() => allowModel({ project: "nope", model: SONNET }), "a God that is not there")

// 8. A member sees none of it, and only the owner may change it.
setTeach({ project: "harbor", rules: [ui] }); setTeach({ rules: [code] })
save("quest", { id: "q", n: 1, project: "harbor", title: "t", goal: "g", state: "working", round: 1, at: 1 })
const task: Task = { id: "t", quest: "q", n: 1, title: "t", brief: "b", after: [], state: "running", tries: 0, model: SEEK, rule: mark(everyday), stands: { for: "GPT Astra", why: "limit" } }
save("task", task)
const s = seen({ id: "mem" })
const project = member(s, "project", own()) as Project, shown = member(s, "task", task) as Task
need(project && !("teach" in project), "A member is sent the rules of a God")
need(shown?.model === SEEK && !("rule" in shown) && !("stands" in shown), "A member is sent the rule of a task")
save("settings", { ...forAll(), teachTry: { id: "x", project: "harbor", wish: "w", at: 1, state: "done" } })
need(member(s, "settings", forAll()) === undefined, "A member is sent the settings, with the rules of all Gods and the last try")
for (const order of ["teach", "teach.allow", "teach.try"] as const) need(ORDERS[order].who === "owner", `${order} is not only for the owner`)

rmSync(home, { recursive: true, force: true })
console.log("All teach checks passed (five first rules, every state, fitting words, the choice of a task, saving for all and for one, allowing, nothing for members).")
process.exit(0)
