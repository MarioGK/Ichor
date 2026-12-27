/** Exercise the production worker reader against an isolated T3 projection and real Python. */
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-full-thread-"))
process.env.ICHOR_HOME = home
const { readFullThread } = await import("../../src/agents/full-thread.ts")
const { byAgent } = await import("../../src/servers.ts")
const server = { id: "test", on: true, ssh: null }
const checkout = join(home, "ichor/projects/work")
const t3 = join(home, "T3 #1")
mkdirSync(join(t3, "userdata"), { recursive: true })
const file = join(t3, "userdata/statev2.sqlite")
const db = new Database(file, { create: true })
const P = "orchestration_v2_projection_"
const now = new Date().toISOString()
const secret = "ghp_" + "abcdef1234".repeat(3)
const read = (tools = false, before?: number) => readFullThread(server, "work", "thread", tools, before)
try {
  db.exec(`
    CREATE TABLE projection_projects(project_id TEXT, workspace_root TEXT, deleted_at TEXT);
    CREATE TABLE ${P}threads(thread_id TEXT, project_id TEXT, deleted_at TEXT);
    CREATE TABLE ${P}turn_items(thread_id TEXT, ordinal INTEGER, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
    INSERT INTO ${P}threads VALUES ('thread','a',NULL), ('other','b',NULL), ('gone','a','yesterday');
  `)
  db.run("INSERT INTO projection_projects VALUES ('a', ?, NULL), ('b', ?, NULL)", [checkout, checkout + "-other"])
  function add(i: number, type: string, payload: unknown, thread = "thread") {
    db.run(`INSERT INTO ${P}turn_items VALUES (?, ?, ?, 'completed', ?, ?)`, [thread, i, type, now, JSON.stringify(payload)])
  }
  add(0, "user_message", { text: "First message", context: "private" })
  add(1, "reasoning", { text: "private" })
  add(2, "system_notice", { message: "private" })
  add(3, "assistant_message", { text: "private" }, "other")
  add(4, "command_execution", { input: "echo hello", output: "hello", exitCode: 0 })
  add(5, "dynamic_tool", { toolName: "inspect " + secret, input: { token: secret }, output: {
    content: [{ type: "text", text: "example\nsecond line" }, { type: "image", data: "private" }],
    structuredContent: { answer: 42 },
  }, raw: "private" })
  add(6, "file_change", { fileName: "readme", diffStr: "+added" })
  add(7, "web_search", { patterns: ["query"], results: [{ title: "found" }] })
  add(8, "file_search", { pattern: "test", results: ["match"] })
  add(9, "subagent", { prompt: "read", resultOmitted: true })
  add(10, "assistant_message", { text: "Last " + secret })
  add(11, "proposed_plan", { markdown: "A plan" })
  byAgent.run = async (_, script, env, input) => {
    const child = Bun.spawn(["bash", "-c", script], {
      env: { PATH: process.env.PATH!, HOME: home, T3CODE_HOME: t3, ...env },
      stdin: Buffer.from(input), stdout: "pipe", stderr: "pipe",
    })
    const [code, out, err] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()])
    return { ok: code === 0, out, err }
  }
  const original = readFileSync(file)
  const plain = await read()
  assert.deepEqual(plain?.entries.map(e => [e.i, e.role, e.text]), [
    [0, "user", "First message"], [10, "assistant", "Last (hidden)"], [11, "assistant", "A plan"],
  ])
  const tools = await read(true)
  assert.deepEqual(tools?.entries.map(e => e.i), [0, 4, 5, 6, 7, 8, 9, 10, 11])
  assert.equal(tools?.entries[1]?.at, Date.parse(now))
  assert.equal(tools?.entries[1]?.title, "Command · exit 0")
  assert.equal(tools?.entries[1]?.text, "echo hello\n\nhello")
  assert.equal(tools?.entries[2]?.title, "inspect (hidden)")
  assert.match(tools!.entries[2]!.text, /example\nsecond line/)
  assert.match(tools!.entries[6]!.text, /no longer available/)
  assert.doesNotMatch(JSON.stringify(tools), /private|ghp_/)
  for (const id of ["other", "gone", "' OR 1=1 --"]) assert.equal(await readFullThread(server, "work", id, true), undefined)
  assert.equal(await readFullThread(server, "../work", "thread", true), undefined)
  assert.deepEqual(readFileSync(file), original)
  console.log("Messages and six kinds of calls are ordered, redacted and scoped to the linked project. Projection unchanged.")

  for (let i = 12; i < 530; i++) add(i, "assistant_message", { text: "message " + i })
  const long = "a long line\n".repeat(30000)
  add(530, "assistant_message", { text: long })
  add(531, "assistant_message", { text: "Newest" })
  const newest = await read()
  assert.equal(newest?.before, 531)
  let page = await read(false, newest?.before)
  assert.equal(page?.entries.length, 1)
  assert.equal(page?.entries[0]?.text, long)
  const found = [531]
  while (page) {
    assert.ok(page.entries.length <= 60)
    found.unshift(...page.entries.map(e => e.i))
    if (page.before === undefined) break
    page = await read(false, page.before)
  }
  assert.deepEqual(found, [0, ...Array.from({ length: 522 }, (_, i) => i + 10)])
  console.log("All 523 messages read exactly once, including one 360,000-character reply.")
  add(532, "command_execution", { input: "echo", output: "x".repeat(7_500_000) })
  assert.match((await read(true))!.entries.at(-1)!.text, /too large to transfer/)
  console.log("Oversized tool output reports the transfer limit.")
  byAgent.run = async () => ({ ok: true, out: JSON.stringify({ entries: [{ i: 1, role: "tool", text: "unexpected" }] }), err: "" })
  assert.equal(await read(), undefined)
  byAgent.run = async () => ({ ok: true, out: '{"entries":[', err: "" })
  assert.equal(await read(), undefined)
} finally {
  delete byAgent.run
  db.close()
  rmSync(home, { recursive: true, force: true })
}
