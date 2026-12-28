/** Exercise the production worker reader against an isolated T3 projection and real Python. */
import { Database } from "bun:sqlite"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-full-thread-"))
process.env.ICHOR_HOME = home
const { readFullThread, readFullThreadTree } = await import("../../src/agents/full-thread.ts")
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
    CREATE TABLE ${P}threads(thread_id TEXT, project_id TEXT, deleted_at TEXT, title TEXT, payload_json TEXT);
    CREATE TABLE ${P}runs(thread_id TEXT, status TEXT);
    CREATE TABLE ${P}subagents(subagent_id TEXT, thread_id TEXT, child_thread_id TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
    CREATE TABLE ${P}turn_items(thread_id TEXT, ordinal INTEGER, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT);
    INSERT INTO ${P}threads(thread_id,project_id,deleted_at) VALUES ('thread','a',NULL), ('other','b',NULL), ('gone','a','yesterday');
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
  assert.equal(tools?.entries[1]?.title, "Running echo hello · exit 0")
  assert.equal(tools?.entries[1]?.text, "echo hello\n\nhello")
  assert.equal(tools?.entries[2]?.title, "inspect (hidden)")
  assert.match(tools!.entries[2]!.text, /example\nsecond line/)
  assert.match(tools!.entries[6]!.text, /no longer available/)
  assert.doesNotMatch(JSON.stringify(tools), /private|ghp_/)
  for (const id of ["other", "gone", "' OR 1=1 --"]) assert.equal(await readFullThread(server, "work", id, true), undefined)
  assert.equal(await readFullThread(server, "../work", "thread", true), undefined)
  assert.deepEqual(readFileSync(file), original)
  console.log("Messages and six kinds of calls are ordered, redacted and scoped to the linked project. Projection unchanged.")

  assert.equal(tools?.running, false)
  assert.equal(tools?.entries[1]?.kind, "command_execution")
  assert.equal(tools?.entries[1]?.status, "completed")
  const child = "delegate:task%3A123"
  function link(parent: string, thread: string, project = "a", actualParent = parent, rel = "subagent") {
    db.run(`INSERT INTO ${P}threads VALUES (?, ?, NULL, ?, ?)`, [thread, project, "Agent " + secret,
      JSON.stringify({ lineage: { parentThreadId: actualParent, relationshipToParent: rel } })])
    db.run(`INSERT INTO ${P}subagents VALUES (?, ?, ?, 'running', ?, '{}')`, [thread, parent, thread, now])
  }
  link("thread", child)
  link(child, "nested")
  link("thread", "different-project", "b")
  link("thread", "disagrees", "a", "other")
  link("thread", "fork", "a", "thread", "fork")
  link("other", "unrelated")
  link("thread", "deleted")
  db.run(`UPDATE ${P}threads SET deleted_at='gone' WHERE thread_id='deleted'`)
  db.run(`INSERT INTO ${P}subagents VALUES ('another', 'thread', ?, 'completed', '2000', '{}')`, [child])
  db.run(`INSERT INTO ${P}runs VALUES ('thread', 'running')`)
  db.run(`UPDATE ${P}turn_items SET payload_json=? WHERE ordinal=9`, [JSON.stringify({ childThreadId: child })])
  add(1, "assistant_message", { text: "Partial" }, child)
  db.run(`UPDATE ${P}turn_items SET status='streaming' WHERE thread_id=?`, [child])
  add(2, "todo_list", { steps: [{ status: "running", text: "Testing" }] }, "nested")
  add(3, "dynamic_tool", { toolName: "mcp__t3_code__thread_read", input: "read " + secret + " ".repeat(500) }, "nested")
  for (const [i, cmd] of ["cat file.ts", "git status -sb", "rg -n needle src", "bun deploy/tests/full-thread.ts"].entries()) {
    add(i + 2, "command_execution", { input: `/bin/bash -lc '${cmd}'`, exitCode: 1 }, child)
  }
  const commands = await readFullThread(server, "work", "thread", true, undefined, child)
  assert.deepEqual(commands?.entries.slice(1).map(e => e.title), [
    "Reading file.ts · exit 1", "Checking repository status · exit 1",
    "Searching files for needle · exit 1", "Running tests · exit 1",
  ])
  assert.equal(commands?.entries.at(-1)?.text, "/bin/bash -lc 'bun deploy/tests/full-thread.ts'")
  console.log("Shell wrapper summaries preserve command detail and exit status.")
  const tree = await readFullThreadTree(server, "work", "thread", true)
  assert.equal(tree?.running, true)
  assert.deepEqual(tree?.descendants.map(d => [d.parent, d.thread, d.running, d.title]), [
    ["thread", child, true, "Agent (hidden)"], [child, "nested", true, "Agent (hidden)"],
  ])
  assert.deepEqual(tree?.activity?.map(x => x.entry.i), [9, 10, 11, 3, 4, 5, 2, 3])
  assert.equal(tree?.activity?.at(-1)?.entry.title, "Thread read")
  assert.equal(tree?.activity?.at(-1)?.entry.text.length, 321)
  assert.doesNotMatch(JSON.stringify(tree), /ghp_|private|different-project|disagrees|fork|unrelated|deleted/)
  assert.equal((await readFullThreadTree(server, "work", "thread", false))?.activity, undefined)
  assert.equal((await read(true))?.entries[6]?.child, child)
  const readChild = (id: string) => readFullThread(server, "work", "thread", false, undefined, id)
  assert.equal((await readChild("nested"))?.entries[0]?.text, "[running] Testing")
  for (const id of ["thread", "different-project", "disagrees", "fork", "unrelated", "deleted", "bogus", "../other"]) {
    assert.equal(await readChild(id), null)
  }
  const initial = await readChild(child)
  assert.equal(initial?.running, true)
  assert.equal(initial?.entries[0]?.status, "streaming")
  db.run(`UPDATE ${P}turn_items SET status='completed',payload_json='{"text":"Final"}' WHERE thread_id=?`, [child])
  db.run(`UPDATE ${P}subagents SET status='completed' WHERE child_thread_id=?`, [child])
  const final = await readChild(child)
  assert.equal(final?.running, false)
  assert.equal(final?.entries[0]?.i, initial?.entries[0]?.i)
  assert.equal(final?.entries[0]?.text, "Final")
  db.run(`DELETE FROM ${P}subagents WHERE child_thread_id=?`, [child])
  assert.equal(await readChild("nested"), null)
  assert.equal((await read(true))?.entries[6]?.child, undefined)
  console.log("Verified nested delegation, live updates, activity previews and revoked links. Forks and unrelated threads denied.")

  link("thread", "native")
  db.run(`UPDATE ${P}subagents SET status='completed',payload_json=? WHERE child_thread_id='native'`, [
    JSON.stringify({ prompt: "Check " + secret, result: "Passed", nativeTaskRef: "private" }),
  ])
  const fallback = await readChild("native")
  assert.deepEqual(fallback?.entries.map(x => x.text), ["Check (hidden)", "Passed"])
  assert.equal(fallback?.running, false)
  assert.doesNotMatch(JSON.stringify(fallback), /private|ghp_/)
  assert.equal((await readFullThreadTree(server, "work", "thread", true))?.activity?.at(-1)?.entry.text, "Passed")
  console.log("Empty child history falls back to its verified, redacted delegation prompt and result.")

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
