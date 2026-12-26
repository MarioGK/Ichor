/** `bun deploy/ichor.ts lane`: the recorded steps of a quest from the wish to live, asked of a local isolated Ichor. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const tmp = mkdtempSync("/tmp/ichor-lane-cli-")
const port = freePort()
const url = `http://127.0.0.1:${port}`
const cwd = join(import.meta.dir, "../..")
const env = {
  PATH: process.env.PATH!,
  HOME: tmp,
  ICHOR_HOME: tmp,
  ICHOR_PORT: `${port}`,
  ICHOR_HOST: "127.0.0.1",
  ICHOR_ORIGIN: url,
  ICHOR_OWNER: "owner@example.com",
  ICHOR_EMPTY: "1",
}
let app: ReturnType<typeof Bun.spawn> | undefined

try {
  // Q1: wished at T, posted two minutes later, live eight minutes after the wish. Q2: its message is gone. Q3: still open.
  const seed = Bun.spawnSync([process.execPath, "-e", `
    import { openStore, save } from "./src/store.ts"
    await openStore()
    const T = Date.parse("2026-06-01T12:00:00Z"), M = 60_000
    save("project", {
      id: "demo", name: "Demo", url: "https://example.invalid/demo.git", branch: "main",
      rule: "any", servers: [], push: "alone",
      models: { god: "a/b:low", leader: "a/b:low", party: "a/b:low", judge: "a/b:low", helper: "a/b:low" },
    })
    save("message", { id: "m1", project: "demo", from: "you", text: "Make the word bigger", at: T, note: "done", became: { kind: "quest", quest: "q1" } })
    const events = [
      { at: T + 2 * M, what: "posted" },
      { at: T + 3 * M, what: "begun", n: 1, server: "gamma", model: "a/b:low" },
      { at: T + 5 * M, what: "done", n: 1, server: "gamma" },
      { at: T + 5 * M, what: "judge", n: 1, server: "delta", model: "a/b:low" },
      { at: T + 7 * M, what: "passed", n: 1, server: "delta", model: "a/b:low" },
      { at: T + 7 * M, what: "pushing" },
      { at: T + 8 * M, what: "delivered" },
    ]
    const quest = { project: "demo", goal: "g", state: "delivered", round: 1, at: T + 2 * M, ended: T + 8 * M, events }
    save("quest", { ...quest, id: "q1", n: 1, title: "Bigger word", notes: ["m1"], shots: [{ id: "s1", by: "builder", what: "The bigger word" }] })
    save("quest", { ...quest, id: "q2", n: 2, title: "Message gone", notes: ["gone"], events: [...events.slice(0, 2), { at: T + 4 * M, what: "step", step: "join" }, ...events.slice(2)] })
    save("quest", { id: "q3", n: 3, project: "demo", title: "Still open", goal: "g", state: "asking", round: 1, at: T, events: [{ at: T, what: "posted" }] })
  `], { cwd, env, stdout: "pipe", stderr: "pipe" })
  need(seed.exitCode === 0, `Seeding local store failed: ${seed.stderr.toString()}`)

  app = Bun.spawn([process.execPath, "src/main.ts"], { cwd, env, stdout: "ignore", stderr: "ignore" })
  for (let i = 0; ; i++) {
    if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break
    need(i < 600 && app.exitCode === null, "Local Ichor did not start for the lane CLI check.")
    await Bun.sleep(25)
  }
  const cliEnv = { PATH: process.env.PATH!, HOME: tmp, ICHOR_URL: url, ICHOR_KEY: readFileSync(`${tmp}/key`, "utf8").trim() }
  const run = (...args: string[]) => {
    const r = Bun.spawnSync([process.execPath, "deploy/ichor.ts", ...args], { cwd, env: cliEnv, stdout: "pipe", stderr: "pipe" })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }

  const named = run("lane", "Demo", "Q1")
  need(named.code === 0, `ichor lane Demo Q1 failed: ${named.err}`)
  need(/Q1 8 min( 0 s)? from wish to live: Bigger word/.test(named.out), `Q1 must take 8 minutes from the wish:\n${named.out}`)
  need(named.out.includes("With the God"), `Q1 must name the time with the God:\n${named.out}`)
  need(named.out.includes(`${url}/#w/demo/quest/q1`), `Q1 must have the address of its page:\n${named.out}`)

  const gone = run("lane", "Demo", "2")
  need(gone.code === 0, `A missing message must only be left out: ${gone.err}`)
  need(gone.out.includes("Message gone") && gone.out.includes("the time of the wish is not recorded"), `Q2 has no recorded wish:\n${gone.out}`)

  const open = run("lane", "Demo", "Q3")
  need(open.code === 1 && open.err.includes("Q3 is not live yet."), `An open quest must end with 1: ${open.code} ${open.err}`)
  const unknown = run("lane", "Demo", "Q9")
  need(unknown.code === 1 && unknown.err.includes("There is no Q9 in Demo."), `An unknown number must end with 1: ${unknown.code} ${unknown.err}`)
  const word = run("lane", "Demo", "word")
  need(word.code === 2 && word.err.includes("ichor lane"), `A word that is no number must end with 2: ${word.code} ${word.err}`)

  for (const args of [["lane"], ["lane", "Demo"]]) {
    const none = run(...args)
    need(none.code === 0 && none.out.includes("No small change is live yet."), `ichor ${args.join(" ")} must list small changes only:\n${none.out}${none.err}`)
  }

  const json = run("lane", "Demo", "Q1", "--json")
  need(json.code === 0, `ichor lane --json failed: ${json.err}`)
  const rows = JSON.parse(json.out) as { n: number; total?: number; steps: { name: string; minutes: number }[] }[]
  need(rows.length === 1 && rows[0]!.n === 1 && Math.abs(rows[0]!.total! - 8) < 0.001, `--json must have the same total: ${json.out}`)
  need(rows[0]!.steps[0]!.name === "With the God" && Math.abs(rows[0]!.steps[0]!.minutes - 2) < 0.001, `The first step is With the God: ${json.out}`)

  const evidence = run("lane", "Demo", "Q1", "--evidence")
  need(evidence.code === 0, `Lane evidence failed: ${evidence.err}`)
  const [record] = JSON.parse(evidence.out)
  need(record.messages[0].text === "Make the word bigger" && record.messages[0].became.quest === record.id, "Include the original message and its quest link")
  need(record.events.find((e: { what: string }) => e.what === "judge").model === "a/b:low", "Report the actual Angel effort")
  need(record.shots[0].url === `${url}/media/s1`, "Link the recorded picture")
  need(record.peers.find((q: { n: number }) => q.n === 2).events[2].step === "join", "Keep the overlapping quest's join event")
  need(!("messages" in rows[0]!), "Ordinary JSON must omit chat text")

  const help = run("help")
  need(help.code === 0 && help.out.includes("ichor lane"), "CLI help must list lane")
} finally {
  app?.kill()
  await app?.exited
  rmSync(tmp, { recursive: true, force: true })
}

console.log("All lane CLI checks passed.")
