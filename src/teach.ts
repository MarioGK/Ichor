/** "Teach": the owner's rules about which model does what, and how a text finds its rule. Pure, for the server and the page. */
import { bestOf, defaultValue } from "./model-sets.ts"
import { isThere, splitModel, type Pickable } from "./model-words.ts"
import type { Project, RuleMark, Settings, Stands, TeachRule } from "./types.ts"

/** The rules that the owner began with. They are changed freely, and then stored. */
export const START: readonly TeachRule[] = [
  { id: "benchmarks", name: "Gemini Neon", families: ["gemini-neon"], for: "Benchmarks and measuring",
    examples: ["Measure which of the two searches is faster", "Compare the speed of the page before and after"] },
  { id: "ui", name: "GPT Astra", families: ["gpt-astra"], for: "UI: pages, design and how things feel",
    examples: ["Make the start page nicer", "The buttons are too small on the phone"] },
  { id: "code", name: "Claude Opus", families: ["opus"], for: "Coding: the engine, data, safety and hard faults",
    examples: ["Quests start twice after a restart", "Write the new sign-in"] },
  { id: "media", name: "Claude Sonnet", families: ["sonnet"], for: "Encoding of media: video, sound and pictures",
    examples: ["Make the intro video smaller for phones", "Turn the recordings into MP3"] },
  { id: "everyday", name: "DeepSeek", families: ["deepseek-flash", "deepseek-pro"],
    for: "Everyday work, small and clear. As often as possible; the expensive models only when the work needs them",
    examples: ["Fix the typo on the help page", "Rename this setting"] },
]

/** The rules that count for a God: its own, else those for all, else the first ones. */
export const rulesFor = (p?: Pick<Project, "teach">, s?: Pick<Settings, "teach">): TeachRule[] => p?.teach ?? s?.teach ?? (START as TeachRule[])

export type RuleState = "ok" | "allow" | "server" | "gone" | "unread"

/** Which model a rule means here, and whether it can be used. `allowed` are the specs that this God may use. */
export function stateOf(rule: TeachRule, list: readonly Pickable[], allowed: readonly string[]): { model?: string; state: RuleState } {
  const sameKey = (key: string) => allowed.find(a => splitModel(a).key === key)
  let spec = rule.model
  if (!spec) {
    const families = rule.families ?? []
    // When no server can run any of them, the one that is listed is still named.
    const best = bestOf(families, list) ?? bestOf(families, list.map(m => ({ ...m, servers: [{ id: "", can: true }] })))
    if (best) spec = sameKey(best.key) ?? defaultValue(best)
  }
  if (!spec) return { state: list.length ? "gone" : "unread" }
  const { key, level } = splitModel(spec)
  const listed = list.find(m => m.key === key)
  if (listed && !isThere(listed)) return { model: spec, state: "server" }
  if (allowed.includes(spec)) return { model: spec, state: "ok" }
  const other = level ? undefined : sameKey(key)
  return other ? { model: other, state: "ok" } : { model: spec, state: "allow" }
}

// --- Which rules fit a text ---

// Words of three letters and more that say nothing about the work: English, Portuguese, German and Spanish, without accents.
const COMMON = new Set(`the and for with that this these those from are was were been being has have had not but all any
  its our your you they them their then than when what which who how why where here there one two can could should would will
  just only very also too more most much many some each other after before about over under again still into out off new now
  get got make makes made want wants need needs please let put use uses thing things work works like does did done

  que com para por uma uns umas dos das nos nas nao mais mas como quando onde qual quem este esta estes estas esse essa isso isto
  aquele aquela seu sua seus suas meu minha ele ela eles elas sao ser estar estou foi tem ter fazer faz faca faco pode podem deve
  muito muita pouco tambem sem sobre entre depois antes todo toda todos todas cada outro outra aos pelo pela coisa preciso quero

  der die das und ist nicht mit fur ein eine einen einem einer auf den dem des von sich auch als aus bei nach wie sind wird
  werden kann soll bitte mach mache machen noch nur sehr aber oder wenn dass

  los las del con una unos unas pero mas muy este esto ese eso hacer haz puede`.split(/\s+/))

// Scripts that write no spaces between words are compared in pairs of signs.
const UNSPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}]+/gu

/** The meaningful words of a text: small, without accents, cut to their first 5 letters. */
function wordsOf(text: string): Set<string> {
  const plain = text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").normalize("NFC")
  const out = new Set<string>()
  for (const run of plain.match(UNSPACED) ?? []) {
    const signs = [...run]
    for (let i = 0; i + 1 < signs.length; i++) out.add(signs[i]! + signs[i + 1]!)
  }
  for (const word of plain.replace(UNSPACED, " ").split(/[^\p{L}\p{M}\p{N}]+/u)) {
    const signs = [...word]
    if (signs.length >= 3 && !COMMON.has(word)) out.add(signs.slice(0, 5).join(""))
  }
  return out
}
const shared = (words: ReadonlySet<string>, text: string) => [...wordsOf(text)].filter(w => words.has(w)).length

/** The rules that share words with the text, the best first. Ties stay in the order of the cards. */
export function fitting(rules: readonly TeachRule[], text: string): TeachRule[] {
  const words = wordsOf(text)
  return rules.map(rule => ({ rule, n: shared(words, [rule.name, rule.for, ...rule.examples].join("\n")) }))
    .filter(x => x.n > 0).sort((a, b) => b.n - a.n).map(x => x.rule)
}

/** The usable models of the rules that fit, the best first. */
export function fitModels(rules: readonly TeachRule[], text: string, list: readonly Pickable[], allowed: readonly string[]): string[] {
  const models = fitting(rules, text).map(r => stateOf(r, list, allowed)).flatMap(s => s.state === "ok" && s.model ? [s.model] : [])
  return [...new Set(models)]
}

// --- The rules in few words, for the God and the Leaders ---

const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()
const cut = (text: string, most: number) => text.length <= most ? text : `${text.slice(0, most - 1).trimEnd()}…`

/** One line for each rule, numbered by its place, never longer than `max`: first the examples go, then `for` gets shorter. */
export function teachText(rules: readonly TeachRule[], list: readonly Pickable[], allowed: readonly string[], wish = "", max = 1400): string {
  const words = wordsOf(wish)
  const all = rules.map((rule, i) => {
    const { model, state } = stateOf(rule, list, allowed)
    const who = state === "ok" ? model! : `${oneLine(rule.name) || model || "A model"} (not usable now)`
    const examples = rule.examples.map(oneLine).filter(e => e && shared(words, e) > 0).slice(0, 2)
    return { head: `R${i + 1} ${who} =`, what: oneLine(rule.for), examples }
  })
  const write = (most: number, each: number) => all.flatMap(x => {
    const what = cut(x.what, most), examples = x.examples.slice(0, each)
    if (!what && !examples.length) return []
    const eg = examples.length ? `E.g. ${examples.map(e => `"${e}"`).join(", ")}` : ""
    return [[x.head, what && eg && !/[.!?…。]$/.test(what) ? `${what}.` : what, eg].filter(Boolean).join(" ")]
  })
  for (const each of [2, 1, 0]) {
    const text = write(Infinity, each).join("\n")
    if (text.length <= max) return text
  }
  for (const most of [200, 140, 100, 70, 50, 35, 25, 15]) {
    const text = write(most, 0).join("\n")
    if (text.length <= max) return text
  }
  const lines = write(15, 0)
  while (lines.length && lines.join("\n").length > max) lines.pop()
  return lines.join("\n")
}

// --- The model of one task ---

export const markOf = ({ id, name, for: what }: TeachRule): RuleMark => ({ id, name, for: what })

/** The rule that a Leader named: "R2", "r2" or 2. */
function namedRule(rules: readonly TeachRule[], said: unknown): TeachRule | undefined {
  const n = typeof said === "number" ? said : typeof said === "string" ? Number(/^\s*r?(\d+)\s*$/i.exec(said)?.[1]) : NaN
  return Number.isInteger(n) ? rules[n - 1] : undefined
}

/** Keep a stable card ID, never an arbitrary model from a plan. */
export function plannedRule(rules: readonly TeachRule[], said: unknown): RuleMark | undefined {
  const rule = namedRule(rules, said)
  return rule?.model && rule.id !== "everyday" ? markOf(rule) : undefined
}

/** The model of a task, from what the Leader said and the owner's rules. `said.model` is already checked as allowed. */
export function choose(
  rules: readonly TeachRule[], said: { model?: string; rule?: unknown }, text: string, list: readonly Pickable[], allowed: readonly string[],
): { model?: string; rule?: RuleMark; stands?: Stands } {
  const named = namedRule(rules, said.rule)
  if (named) {
    const { model, state } = stateOf(named, list, allowed)
    if (state === "ok") return { model, rule: markOf(named) }
    const instead = said.model ?? fitModels(rules, text, list, allowed)[0]
    return { ...(instead && { model: instead }), rule: markOf(named), stands: { for: named.name, why: state === "allow" ? "allow" : "server" } }
  }
  if (!said.model) return {}
  const key = splitModel(said.model).key
  const of = (r: TeachRule) => { const { model } = stateOf(r, list, allowed); return !!model && splitModel(model).key === key }
  const rule = fitting(rules, text).find(of)
  return { model: said.model, ...(rule && { rule: markOf(rule) }) }
}
