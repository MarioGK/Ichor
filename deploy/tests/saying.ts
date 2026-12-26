/** What a God says while it writes: only its reply, never a key, only to those who may see the message, and nothing left behind. */
import { mkdtempSync, rmSync } from "node:fs"
process.env.ICHOR_HOME = mkdtempSync("/tmp/ichor-saying-"); process.env.ICHOR_TEST = "1"; delete process.env.TS_KEY; delete process.env.TS_KEY_FILE
const { reply, shown, hearGods, listenToGods } = await import("../../src/saying.ts")
const hear = await import("../../src/hear.ts")
const { get, save, savePeople } = await import("../../src/store.ts")
const page = await import("../../src/web/saying.ts")
let bad = 0
const ok = (what: string, yes: unknown, more: unknown = "") => { console.log(`${yes ? "ok  " : "FAIL"} ${what}${more === "" ? "" : `: ${more}`}`); if (!yes) bad++ }

// --- Only the words for people ---
const words = 'Two quests are on their way.\n\nIt says "done" when C:\\new is there: ü, 中, 🙂.'
const whole = (r: object) => `I look first.\n\n\`\`\`json\n${JSON.stringify(r)}\n\`\`\``
const A = whole({ notes: [{ id: "abc", why: 'a "reply": "no" }' }], reply: words, quests: [{ title: "SECRETPLAN" }], save: [{ file: "x", text: "SECRETSAVE" }], remember: ["SECRETFACT"] })
let grows = true, before = "", leaks = 0
for (let n = 0; n <= A.length; n++) {
  const t = reply(A.slice(0, n))?.text ?? ""
  if (!t.startsWith(before) || !words.startsWith(t)) grows = false
  before = t
  if (/[{}]|SECRET|json|look first|notes/.test(shown(A.slice(0, n)))) leaks++
}
ok("cut at every place, the reply only grows and is always its true beginning", grows && before === words)
ok("no JSON, order, save, memory or word before the block is ever shown", leaks === 0, `${A.length} cuts`)
ok("without a block nothing is shown", shown("The answer is simple") === "" && shown("") === "" && shown('```json\n{"asks":false') === "")
ok("a reply that is no text is not shown", shown(whole({ reply: { a: 1 } })) === "" && shown(whole({ reply: null })) === "")

// --- Keys, also half written ones ---
const keys = ["ghp_" + "aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5", "sk-ant-" + "api03-aB3dE5fG7hJ9kL1mN3pQ5rS7", "AKIA" + "ABCDEFGHIJ234567", "Tr0ub4dor&3xyz", "q7Rk2LmP9sTv4XwZ8aBc3DeF6gHj1KnQ"]
const K = whole({ reply: `Here: ${keys[0]} and ${keys[1]}, then ${keys[2]}. The password: ${keys[3]} and ${keys[4]} end. -----BEGIN PRIVATE KEY-----\nMIIEvQ${"x".repeat(40)}\n-----END PRIVATE KEY----- After.` })
let seen = 0
for (let n = 0; n <= K.length; n++) { const t = shown(K.slice(0, n)); if (keys.some(k => t.includes(k.slice(0, 6))) || t.includes("MIIEvQ")) seen++ }
ok("cut at every place, not even the beginning of a key is shown", seen === 0, `${K.length} cuts, ${seen} leaks`)
ok("the rest of the words is there", shown(K).startsWith("Here: (hidden) and (hidden)") && shown(K).endsWith("After."))

// --- Who gets it ---
const run = (thread: string, more = {}) => ({ server: "s", thread, link: "", model: "m/m", branch: "b", started: 1000, ...more })
const user = (id: string, role: "owner" | "guest") => save("user", { id, name: id, email: "", at: 1, role } as never)
user("o", "owner"); user("in", "guest"); user("out", "guest")
const base = { name: "P", url: "u", branch: "main", rule: "any", servers: [], push: "ask", models: {}, memory: [], at: 1 }
save("project", { ...base, id: "p", members: ["in"] } as never)
savePeople("p", ["in"], [])
listenToGods()
type Got = { key: string; end?: true; from?: number; text?: string }
const join = (id: string, owner = false) => { const got: Got[] = []; const off = hearGods({ id, owner, session: "" } as never, t => got.push(JSON.parse(t).saying)); return { got, off, text: () => { let t: string | undefined; for (const g of got) t = g.end ? undefined : (t ?? "").slice(0, g.from) + g.text; return t } } }
const line = { server: "s", last: 0, open: true, proven: true, wrong: 0, send() {}, end() {} }
const say = (thread: string, text: string, item = "i", runs = 2) => hear.take("s", line, JSON.stringify({ id: thread, say: item, runs, from: 0, text }))
const o = join("o", true), i = join("in"), x = join("out")

save("project", { ...get("project", "p")!, memberGod: run("tr") } as never)
const R = whole({ reply: words })
for (let n = 0; n <= R.length; n += 3) say("tr", R.slice(0, n))
say("tr", R)
ok("the owner and a member of the God get the same whole words", o.text() === words && i.text() === words)
ok("somebody who does not belong to it gets nothing", x.got.length === 0)
const bytes = i.got.reduce((n, g) => n + (g.text?.length ?? 0), 0)
ok("only what is new is sent", bytes < words.length * 1.3, `${bytes} signs for ${words.length}`)
const late = join("in")
ok("who opens the page in the middle gets it all at once", late.text() === words && late.got.length === 1)
savePeople("p", [], [])
ok("who is taken out loses the words at once", i.text() === undefined && i.got.at(-1)?.end === true && o.text() === words)
const count = i.got.length
say("tr", whole({ reply: `${words} More here. ` }))
ok("and gets no more", i.got.length === count)

// --- Nothing stays behind ---
save("project", { ...get("project", "p")!, memberGod: run("tr", { ended: 5 }) } as never)
ok("when the turn is over, for whatever reason, the words go", o.got.at(-1)?.end === true)
save("project", { ...get("project", "p")!, memberGod: undefined, god: run("tg", { started: 2000, seenCount: 3 }) } as never)
let n = o.got.length
say("tg", whole({ reply: "The answer of before." }), "old", 3)
ok("the answer of the turn before is not shown again", o.got.length === n)
say("tg", whole({ reply: "First try." }), "a", 4)
save("project", { ...get("project", "p")!, god: run("tg", { started: 3000, seenCount: 4 }) } as never)
ok("a turn that starts again begins empty", o.got.at(-1)?.end === true && o.got.at(-2)?.text === "First try.")
save("message", { id: "w", project: "p", from: "you", text: "", at: 1, note: "open", wake: { quest: "q", n: 1 } } as never)
save("project", { ...get("project", "p")!, reading: ["w"], god: run("tw", { started: 4000 }) } as never)
n = o.got.length
say("tw", whole({ reply: "A repair." }), "z", 1)
ok("a turn that Ichor asked for itself says nothing", o.got.length === n)

// --- The page ---
page.takePiece({ key: "k", project: "p", at: 1, from: 0, text: "Hello the" })
page.takePiece({ key: "k", project: "p", at: 1, from: 6, text: "there, friend." })
ok("the real message takes the place of the words", page.replaces({ id: "m1", project: "p", text: "Hello there, friend. And more." }) === "k" && page.wasSaid("m1"))
ok("another God's message does not", page.replaces({ id: "m2", project: "q", text: "Hello there, friend." }) === undefined && !page.wasSaid("m2"))
page.endSaying(["k"])

const { messageExpanded: expanded, setMessageExpanded: choose } = page
ok("a new row has no manual choice", expanded("o", "p", "one") === undefined)
choose("o", "p", "one", false)
choose("o", "p", "two", true)
choose(undefined, "p", "one", true)
ok("choices are independent for each reader, workspace and message",
  expanded("o", "p", "one") === false && expanded("o", "p", "two") === true &&
  expanded(undefined, "p", "one") === true && expanded("in", "p", "one") === undefined &&
  expanded("o", "q", "one") === undefined)

const prefix = "The first forty characters are the same for these two replies. "
const first = { key: "first", project: "p", at: 10, text: prefix + "First" }
const second = { key: "second", project: "p", at: 11, text: prefix + "Second" }
page.takePiece(first)
page.takePiece(second)
choose("o", "p", first.key, false)
choose("in", "p", first.key, true)
page.takePiece({ ...first, from: first.text.length, text: " reply" })
ok("an unrelated reply sharing forty characters claims neither stream",
  page.replaces({ id: "other", project: "p", text: prefix + "Other" }) === undefined)
ok("the second reply does not inherit the first choice",
  page.replaces({ id: "s2", project: "p", text: second.text }) === second.key &&
  expanded("o", "p", "s2") === undefined)
const final = { id: "s1", project: "p", text: first.text + " reply", turn: 10 }
ok("saving transfers both readers' choices even after more pieces",
  page.replaces(final) === first.key && page.wasSaid("s1") &&
  expanded("o", "p", "s1") === false && expanded("in", "p", "s1") === true)
page.endSaying([first.key, second.key])
choose("o", "p", "s1", true)
page.takePiece(first)
page.replaces(final)
ok("replay cannot reopen a temporary row or overwrite a later choice",
  !page.sayingKeys().length && expanded("o", "p", "s1") === true)

const third = { ...first, key: "third", at: 12 }
page.takePiece(third)
choose("o", "p", third.key, false)
page.forgetSaying()
page.takePiece(third)
page.takePiece(third)
ok("reconnect and repeated delivery restore a single collapsed row",
  page.sayingKeys().join() === third.key && expanded("o", "p", third.key) === false)
page.replaces(final)
ok("a repeated saved message cannot claim a new stream with identical words",
  page.replaces({ ...final, id: "s3", turn: 12 }) === third.key && expanded("o", "p", "s3") === false)
page.forgetSaying()

page.takePiece({ ...first, key: "fourth", at: 13 })
choose("o", "p", "fourth", false)
page.endSaying(["fourth"])
ok("the saved reply can arrive after the end, including a member snapshot without turn",
  page.replaces({ id: "reply-note-13", project: "p", text: first.text }) === "fourth" &&
  expanded("o", "p", "reply-note-13") === false)
page.replaces({ ...final, id: "s5", turn: 14 })
page.takePiece({ ...first, key: "fifth", at: 14 })
ok("a snapshot followed by its stale stream shows no extra row", !page.sayingKeys().length)

page.takePiece({ ...first, key: "a", at: 15 })
page.takePiece({ ...first, key: "b", at: 16 })
choose("o", "p", "a", false)
ok("ambiguous identical streams wait for turn identity",
  page.replaces({ id: "unknown", project: "p", text: first.text }) === undefined &&
  page.replaces({ ...final, id: "b-saved", turn: 16 }) === "b" &&
  expanded("o", "p", "b-saved") === undefined)
page.forgetSaying()
rmSync(process.env.ICHOR_HOME, { recursive: true, force: true })
console.log(bad ? `FAIL: ${bad} wrong` : "Saying works.")
process.exit(bad ? 1 : 0)
