/**
 * Ten made-up wishes through the real Leader model, once without the owner's rules and once with them, as a table.
 * It costs quota, so no test and no check runs it without --dry.
 *
 * Usage:
 *   bun deploy/teach-wishes.ts          asks the model 21 times
 *   bun deploy/teach-wishes.ts --dry    prints the 21 questions and asks nobody
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, TeachPart, TeachRule } from "../src/types.ts"

// Nothing of this reaches the real data: an own folder, set before anything of src/ is loaded, and no key of the database.
const temp = mkdtempSync(join(tmpdir(), "ichor-teach-wishes-"))
process.env.ICHOR_HOME = join(temp, "ichor")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => rmSync(temp, { recursive: true, force: true }))
const empty = mkdtempSync(join(temp, "empty-"))

const { readTry, tryAsk } = await import("../src/teach-try.ts")
const { START } = await import("../src/teach.ts")

const OPUS = "claudeAgent/claude-opus-5-6:high"
const MODELS: Record<string, string> = {
  benchmarks: "antigravity/gemini-4-neon",
  ui: "codex/gpt-6.3-astra:high",
  code: OPUS,
  media: "claudeAgent/claude-sonnet-5-6:medium",
  everyday: "opencode/opencode-go/deepseek-v4.1-flash",
}
const rules: TeachRule[] = START.map(r => ({ ...r, model: MODELS[r.id] ?? r.model }))
const project = (teach: TeachRule[]): Project => ({
  id: "wishes", name: "Lantern", url: "https://github.com/example/lantern.git", branch: "main", rule: "any", servers: [], push: "ask",
  models: { god: OPUS, leader: OPUS, party: OPUS, judge: OPUS, helper: OPUS },
  allowed: { party: Object.values(MODELS) },
  teach,
})

const VIDEO = "Make the intro video much smaller, so that it starts at once on a phone"
const WISHES: [string, string][] = [
  ["benchmark", "Measure which of our two search functions is faster with ten thousand entries"],
  ["page", "Make the start page nicer and easier to use on the phone"],
  ["engine", "Sometimes a job is started twice after the server restarts. Find out why and repair it"],
  ["video", VIDEO],
  ["small work", "Fix the spelling mistakes on the help page"],
  ["sound", "Turn all voice recordings into small MP3 files that play everywhere"],
  ["hard fault", "The app loses saved data now and then, and nobody can make it happen again on purpose"],
  ["form design", "Design a new sign-up form that people can fill in with one thumb"],
  ["rename", "Rename the setting “Rooms” to “Chats” everywhere"],
  ["several kinds", "Add a page for recordings: a nice list, converting each upload to MP3, and a measurement of how long that takes"],
]

type Question = { of: string; wish: string; p: Project }
const before: Question[] = WISHES.map(([of, wish]) => ({ of: `${of}, before`, wish, p: project([]) }))
const after: Question[] = WISHES.map(([of, wish]) => ({ of: `${of}, after`, wish, p: project(rules) }))
const changed: Question = { of: "video, media rule set to Claude Opus", wish: VIDEO, p: project(rules.map(r => r.id === "media" ? { ...r, name: "Claude Opus", families: ["opus"], model: OPUS } : r)) }
const questions = [...before, ...after, changed]

if (process.argv.includes("--dry")) {
  questions.forEach((q, i) => console.log(`\n=== Question ${i + 1} of ${questions.length}: ${q.of} ===\n${tryAsk(q.p, q.wish)}`))
  console.log(`\n${questions.length} questions, nobody was asked.`)
  process.exit(0)
}

if (!Bun.which("claude")) {
  console.error("The command `claude` is missing here, so nobody was asked.")
  process.exit(1)
}

async function answer(q: Question): Promise<TeachPart[] | undefined> {
  const child = Bun.spawn(["claude", "-p", "--model", "claude-opus-5-6", "--effort", "high", "--tools", "", "--output-format", "json"], {
    cwd: empty, stdin: new TextEncoder().encode(tryAsk(q.p, q.wish)), stdout: "pipe", stderr: "pipe", env: process.env,
  })
  const late = setTimeout(() => child.kill("SIGKILL"), 3 * 60_000)
  const [out, err, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
  clearTimeout(late)
  let said: { result?: unknown; is_error?: boolean } = {}
  try { said = JSON.parse(out) } catch {}
  const parts = code === 0 && !said.is_error && typeof said.result === "string" ? readTry(q.p, q.wish, said.result) : undefined
  if (!parts) console.error(`No answer that can be read for "${q.of}" (exit ${code}): ${(err || out).trim().slice(-400)}`)
  return parts
}

const answers: (TeachPart[] | undefined)[] = []
let next = 0
await Promise.all(Array.from({ length: 5 }, async () => {
  for (let i = next++; i < questions.length; i = next++) answers[i] = await answer(questions[i]!)
}))

const cell = (text: string) => text.replace(/\|/g, "/")
console.log("| Wish | Part | Model before | Model after | Rule |\n| --- | --- | --- | --- | --- |")
WISHES.forEach(([of], i) => {
  const was = answers[i], now = answers[WISHES.length + i]
  if (!now) return console.log(`| ${of} | no answer | ${was?.map(x => x.model).join(", ") ?? "no answer"} | no answer | |`)
  // The Leader can split a wish otherwise the second time. Then the parts are not set side by side.
  now.forEach((part, n) => {
    const old = !was ? "no answer" : was.length === now.length ? was[n]!.model : n ? "" : `split otherwise: ${was.map(x => x.model).join(", ")}`
    console.log(`| ${n ? "" : of} | ${cell(part.what)} | ${old} | ${part.model} | ${cell(part.rule?.name ?? "")} |`)
  })
})

const show = (parts: TeachPart[] | undefined) => parts?.map(x => `${x.model}${x.rule ? ` (${x.rule.name})` : ""}`).join(", ") ?? "no answer"
console.log(`\nA changed rule, the video wish: media rule Claude Sonnet -> ${show(answers[WISHES.length + 3])}; media rule set to Claude Opus -> ${show(answers[questions.length - 1])}`)

const unread = questions.filter((_, i) => !answers[i]).length
if (unread) console.error(`${unread} of ${questions.length} answers could not be read.`)
process.exit(unread ? 1 : 0)
