import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { answerQuestion, askTiming, unheard, type KeptQuestion } from "../../src/ask.ts"
import { add } from "../../src/quests.ts"
import { deleteFakeThread, readFakeThread, scenario, t3Home, versionDir, type ScenarioContext } from "../trial-kit.ts"
import { need, root } from "../trial-root.ts"
import { byRole, json, type Turn } from "../trial-t3.ts"

const answer = "Use azul celeste, please."
const extra = ["Keep the dotted border.", "Use a linen background."]

async function builder(c: ScenarioContext, quiet = false) {
  const turns: Turn[] = []
  c.agent(byRole({
    leader: json({
      summary: "Write colour.txt.", hard: 1, ask: false, tests: ["colour.txt exists"],
      tasks: [{ n: 1, title: "Choose colour", brief: "Write colour.txt", role: "builder", done_means: "colour.txt exists", files: ["colour.txt"], after: [] }],
    }),
    builder: t => {
      turns.push(t)
      if (turns.length > 1) return { status: "running" }
      return quiet ? "I am checking." : json({ ask: [{ question: "Which colour?", choices: [] }], about: "other" })
    },
  }))
  const { id } = c.post(c.project(), { title: "Choose colour", goal: "Write colour.txt" })
  const task = () => c.tasks(id)[0]!
  const quest = () => c.store.get("quest", id)!
  await c.waitUntil("first builder", () => turns.length && task()?.state === "running")
  const original = task().run!
  need(original.thread === turns[0]!.thread && task().tries === 1, "Missing first builder")
  const replacement = async () => {
    await c.waitUntil("replacement builder", () => task().state === "running" && task().run?.thread !== original.thread)
    need(turns.length === 2 && turns[1]!.thread === task().run!.thread && turns[1]!.turn === 1 && task().tries === 1,
      "Expected one fresh builder without an extra try")
    return turns[1]!
  }
  return { id, turns, original, replacement, task, quest }
}

async function open(c: ScenarioContext) {
  const b = await builder(c)
  const q = await c.waitFor(b.id, q => q.questions?.[0]?.state === "open")
  const question = q.questions![0]! as KeptQuestion
  need(question.thread === b.original.thread && question.atRunCount === 1, "Expected an answer probe on the original builder")
  const stored = () => {
    const list = b.quest().questions!
    need(list.length === 1 && list[0]?.id === question.id, "Question was duplicated or replaced")
    return list[0]!
  }
  const reply = () => {
    for (const word of extra) add(b.quest(), word)
    need(answerQuestion(b.id, question.id, answer, "owner").ok, "Owner could not answer")
  }
  return { ...b, question, stored, reply }
}

function delivered(turn: Turn) {
  for (const text of [answer, ...extra]) need(turn.message.split(text).length === 2, `Expected exactly once: ${text}\n${turn.message}`)
}

// Delete only as the CLI takes the send, after all lookups have succeeded.
function vanishAtSend(thread: string) {
  const bin = join(versionDir, "t3")
  const original = readFileSync(bin, "utf8")
  const file = join(t3Home, "threads", thread + ".json")
  writeFileSync(bin, original.replace("\n", `
if [ "$2" = send ] && [ "$3" = "${thread}" ]; then
  mv "${file}" "${file}.at-send"
fi
`))
  return () => need(existsSync(file + ".at-send"), "The lookup masked the send failure")
}

await scenario("silent god questions: missing builder while open", async c => {
  const b = await open(c)
  askTiming.watchMs = 0
  deleteFakeThread(b.original.thread)
  await b.replacement()
  need(b.stored().state === "closed" && b.stored().why === "The agent is gone.", "Missing agent did not close its question")
})

await scenario("silent god questions: removed server while open", async c => {
  const b = await open(c)
  askTiming.watchMs = 0
  c.store.remove("server", b.original.server)
  await b.replacement()
  need(b.task().run!.server !== b.original.server && !!readFakeThread(b.original.thread), "Expected a different server")
  need(b.stored().state === "closed" && b.stored().why === `The server ${b.original.server} is gone.`, "Missing server was mistaken for a missing agent")
})

await scenario("silent god questions: builder disappears during answer send", async c => {
  const b = await open(c)
  const verifySend = vanishAtSend(b.original.thread)
  askTiming.retryMs = 600_000
  b.reply()
  delivered(await b.replacement())
  verifySend()
  const q = b.stored()
  need(q.state === "answered" && q.answer === answer && q.sent && !unheard(b.quest(), b.task().run).length, "Answer or words still pending")
})

await scenario("silent god questions: temporary refusal keeps the answer for the same builder", async c => {
  const b = await open(c)
  const refusal = join(t3Home, "threads", b.original.thread + ".json.refuse-send")
  writeFileSync(refusal, "0")
  askTiming.retryMs = 50
  b.reply()
  await c.waitUntil("two refused sends", () => Number(readFileSync(refusal, "utf8")) >= 2)
  const pending = b.stored()
  need(pending.state === "answered" && pending.answer === answer && !pending.sent && b.task().run?.thread === b.original.thread &&
    unheard(b.quest(), b.task().run).length === extra.length, "Temporary refusal lost the pending answer or words")
  rmSync(refusal)
  await c.waitUntil("answer accepted", () => b.stored().sent)
  need(b.turns.length === 2 && b.turns[1]!.thread === b.original.thread && b.turns[1]!.turn === 2 &&
    b.task().tries === 1 && b.task().run?.thread === b.original.thread, "Expected one delivery to the original builder")
  delivered(b.turns[1]!)
  need(!unheard(b.quest(), b.task().run).length && b.stored().answer === answer, "Words still pending or answer lost")
})

await scenario("silent god questions: restart with stored answer and missing builder", async c => {
  const b = await open(c)
  // Crash after persisting the answer, before waking the writer.
  c.store.save("quest", { ...b.quest(), words: extra, questions: [{ ...b.question, state: "answered", answer, by: "owner", ended: Date.now() }] })
  deleteFakeThread(b.original.thread)
  const script = join(root, "restart-answer.ts")
  writeFileSync(script, `import * as store from ${JSON.stringify(join(import.meta.dir, "../../src/store.ts"))}
import * as quests from ${JSON.stringify(join(import.meta.dir, "../../src/quests.ts"))}
const id = ${JSON.stringify(b.id)}
const original = ${JSON.stringify(b.original.thread)}
const question = () => store.get("quest", id)?.questions?.[0]
if (question()?.sent || question()?.answer !== ${JSON.stringify(answer)}) throw Error("Missing stored answer")
for (const s of store.all("server")) store.show("server", { ...s, load: { at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 } })
for (const end = Date.now() + 60_000; Date.now() < end;) {
  quests.tick()
  const task = store.all("task").find(t => t.quest === id)
  if (task?.state === "running" && task.run && task.run.thread !== original) {
    const q = question()
    if (task.tries !== 1 || q?.state !== "answered" || !q.sent || q.answer !== ${JSON.stringify(answer)} || q.thread !== original) throw Error(JSON.stringify({ task, q }))
    console.log("Replacement " + task.run.thread)
    process.exit(0)
  }
  await Bun.sleep(40)
}
throw Error("No replacement after restart")
`)
  const child = Bun.spawn([process.execPath, script], { env: { ...process.env }, stdout: "pipe", stderr: "pipe" })
  const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
  need(code === 0 && b.turns.length === 2 && out.includes("Replacement " + b.turns[1]!.thread), err || out)
  delivered(b.turns[1]!)
})

await scenario("silent god questions: quiet builder disappears when asked to finish", async c => {
  const b = await builder(c, true)
  const verifySend = vanishAtSend(b.original.thread)
  await b.replacement()
  verifySend()
})
