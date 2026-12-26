/** Exercise the CLI against isolated Ichor, recording delivery commands without running them. */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fakeTs } from "../fake-ts.ts"
import { freePort } from "../side.ts"
import type { Quest } from "../../src/types.ts"

const tmp = mkdtempSync("/tmp/ichor-quest-cli-")
const cwd = join(import.meta.dir, "../..")
const port = freePort()
const url = `http://127.0.0.1:${port}`
const ts = fakeTs()
const env = {
  ...ts.env, PATH: process.env.PATH!, HOME: tmp, ICHOR_HOME: tmp,
  ICHOR_PORT: String(port), ICHOR_HOST: "127.0.0.1", ICHOR_ORIGIN: url,
  ICHOR_OWNER: "owner@example.com", ICHOR_EMPTY: "1",
}
let app: ReturnType<typeof Bun.spawn> | undefined
const calls: { method: string; path: string; body?: unknown }[] = []
const quest = { n: 1, title: "North quest", goal: "g", state: "asking", at: Date.now(), round: 1, events: [] }
let watching = false
const recorder = Bun.serve({
  hostname: "127.0.0.1", port: 0,
  async fetch(req) {
    const u = new URL(req.url)
    if (u.pathname === "/api/state") return Response.json({ projects: [
      { id: "north+east", name: "North East" }, { id: "a", name: "Twin" }, { id: "b", name: "TWIN" },
    ] })
    const body = req.method === "POST" ? await req.json() : undefined
    calls.push({ method: req.method, path: u.pathname + u.search, body })
    if (watching) return Response.json({ ...quest, tasks: [], state: calls.length === 1 ? "working" : "delivered", commit: "abc1234" })
    return Response.json({ ...quest, questions: [{ id: "ask", n: 1, state: "open" }] })
  },
})

try {
  for (const [id, name] of [["north", "North Star"], ["south", "South"]] as const) {
    ts.seed("project", {
      id, name, url: `https://example.invalid/${id}.git`, branch: "main", rule: "any", servers: [], push: "alone",
      models: { god: "a/b:low", leader: "a/b:low", party: "a/b:low", judge: "a/b:low", helper: "a/b:low" },
    })
    ts.seed("quest", { ...quest, id: `quest-${id}`, project: id, title: name, why: `Waiting in ${name}` })
  }
  ts.seed("quest", { ...quest, id: "Q-old", project: "north", n: 7, title: "Unique" })
  app = Bun.spawn([process.execPath, "src/main.ts"], { cwd, env, stdout: "ignore", stderr: "ignore" })
  for (let i = 0; ; i++) {
    if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break
    assert(i < 600 && app.exitCode === null, "Local Ichor did not start")
    await Bun.sleep(25)
  }
  const key = readFileSync(`${tmp}/key`, "utf8").trim()
  const run = (base: string) => async (code: number, ...args: string[]) => {
    const child = Bun.spawn([process.execPath, "deploy/ichor.ts", ...args], {
      cwd, env: { PATH: env.PATH, HOME: tmp, ICHOR_URL: base, ICHOR_KEY: base === url ? key : "fixture" },
      stdout: "pipe", stderr: "pipe",
    })
    const [exit, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    assert.equal(exit, code, `ichor ${args.join(" ")} exited ${exit}: ${out}${err}`)
    return code === 0 || code === 3 ? out : err
  }
  const cli = run(url)
  const read = async (...args: string[]) => JSON.parse(await cli(0, "quest", ...args)) as Quest
  for (const command of ["quest", "pause", "watch", "answer"]) {
    const err = await cli(1, command, "Q1")
    assert.match(err, /409/)
    assert.match(err, /--project \S+ Q1/)
  }
  assert.equal((await read("--project", "nORTh sTAR", "Q1")).id, "quest-north")
  assert.equal((await read("--project", "south", "1")).id, "quest-south")
  await cli(1, "quest", "--project", "south", "quest-north")
  await cli(1, "pause", "--project", "north", "quest-south")
  assert.equal((await read("quest-north")).state, "asking")
  assert.equal((await read("quest-south")).state, "asking")
  assert.match(await cli(3, "watch", "--project", "south", "Q1", "--details"), /Why: Waiting in South/)
  await cli(0, "pause", "--project", "south", "Q1")
  assert.equal((await read("quest-north")).state, "asking")
  assert.equal((await read("quest-south")).state, "paused")
  assert.equal((await read("q7")).id, "Q-old")
  await cli(0, "pause", "7")
  assert.equal((await read("Q-old")).state, "paused")

  const record = run(recorder.url.origin)
  for (const args of [[], [""], ["North East"], ["North East", "--project", "a", "Q1"]]) {
    await record(2, "pause", "--project", ...args)
  }
  for (const name of ["unknown", "twin"]) await record(1, "pause", "--project", name, "Q1")
  assert.deepEqual(calls, [])
  const path = "/api/quest/1?project=north%2Beast"
  const get = { method: "GET", path, body: undefined }
  const selected = ["--project", "North East", "Q1"]
  await record(0, "quest", "--project", "north+east", "Q-old?#")
  assert.deepEqual(calls.splice(0), [{ ...get, path: "/api/quest/Q-old%3F%23?project=north%2Beast" }])
  watching = true
  assert.match(await record(0, "watch", ...selected, "--details"), /Commit abc1234/)
  assert.deepEqual(calls.splice(0), [get, get])
  watching = false
  const words = ["--project", "a", "--details", "keep this"]
  const text = words.join(" ")
  await record(0, "answer", ...selected, "#1", ...words)
  assert.deepEqual(calls.splice(0), [get, { method: "POST", path, body: { what: "answer", question: "ask", text } }])
  const action = async (command: string, args: string[], body: unknown) => {
    await record(0, command, ...selected, ...args)
    assert.deepEqual(calls.splice(0), [{ method: "POST", path, body }])
  }
  for (const what of ["go", "push", "stop", "pause", "resume", "again", "anyway", "first"]) {
    await action(what, [], { what, text: "" })
  }
  await action("change", words, { what: "change", text })
  await action("add", words, { what: "say", text })
  await action("model", ["a/b:low"], { what: "model", text: "a/b:low" })
  await action("join", ["Q2"], { what: "join", text: "2" })
  await action("landed", ["abc1234", ...words], { what: "landed", commit: "abc1234", text })
  console.log("Quest CLI checked both Q1s, legacy references, watch polls, answers and all scoped actions.")
} finally {
  recorder.stop(true)
  app?.kill()
  await app?.exited
  await ts.close()
  rmSync(tmp, { recursive: true, force: true })
}
