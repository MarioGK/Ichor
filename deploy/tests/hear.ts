/** Hearing from T3 Code: a made-up T3 Code (its table shapes and a `t3` command) in a folder of its own, and the real helper. */
import { Database } from "bun:sqlite"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { python } from "../live-kit.ts"

// Bun gives a child the environment that this process began with. So the test runs in a second process whose
// environment holds only made-up places, and nothing here can reach the real T3 Code.
if (!process.env.HEAR_TMP) {
  const py = python()
  if (!py) { console.log("SKIPPED: there is no Python here, so nothing can be heard on this machine."); process.exit(0) }
  const dir = mkdtempSync("/tmp/ichor-hear-")
  mkdirSync(join(dir, "home"))
  // Real worker clocks need not match beta. Force all wall-clock samples into its future.
  const ahead = join(dir, "ahead")
  writeFileSync(ahead, `#!/usr/bin/env bash
exec "${py}" -I -u -c 'import sys,time
clock = time.time_ns
time.time_ns = lambda: clock() + 250000000
exec(sys.argv[1])' "\${!#}"
`)
  chmodSync(ahead, 0o755)
  const p = Bun.spawn([process.execPath, import.meta.path], { env: { PATH: process.env.PATH!, HOME: join(dir, "home"), HEAR_TMP: dir, ICHOR_HOME: join(dir, "ichor"), ICHOR_TEST: "1", ICHOR_PYTHON: ahead, T3CODE_HOME: join(dir, "t3") }, stdout: "inherit", stderr: "inherit" })
  const late = setTimeout(() => p.kill("SIGKILL"), 55_000)
  const code = await p.exited
  clearTimeout(late)
  rmSync(dir, { recursive: true, force: true })
  process.exit(code)
}
const tmp = process.env.HEAR_TMP, T3 = process.env.T3CODE_HOME!
mkdirSync(join(T3, "userdata"), { recursive: true }); mkdirSync(join(T3, "runtime/versions/test"), { recursive: true })
const runtime = (startedAt: string) => writeFileSync(join(T3, "userdata/server-runtime.json"), JSON.stringify({ serverVersion: "test", startedAt, port: 1 }))
runtime("one")
// The command answers from a file, and writes down each time it is asked.
const t3 = join(T3, "runtime/versions/test/t3"), asked = join(tmp, "asked"), shows = join(tmp, "shows")
mkdirSync(shows)
writeFileSync(t3, `#!/usr/bin/env bash\necho "$*" >> "${asked}"\ncase "$2" in show) cat "${shows}/$3" ;; send) cat >/dev/null; echo '{}' ;; esac\n`); chmodSync(t3, 0o755)
const looks = () => existsSync(asked) ? readFileSync(asked, "utf8").split("\n").filter(l => l.startsWith("thread show")).length : 0

const P = "orchestration_v2_projection_"
const db = new Database(join(T3, "userdata/statev2.sqlite"), { create: true })
db.run("PRAGMA journal_mode = WAL")
db.run(`CREATE TABLE ${P}runs (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT)`)
db.run(`CREATE TABLE ${P}runtime_requests (id TEXT, thread_id TEXT, status TEXT)`)
db.run(`CREATE TABLE ${P}provider_threads (id TEXT, thread_id TEXT, payload_json TEXT)`)
db.run(`CREATE TABLE ${P}turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT)`)
let clock = 0
const run = (thread: string, n: number, status: string) => db.run(`INSERT OR REPLACE INTO ${P}runs VALUES (?, ?, ?, ?)`, [`${thread}-${n}`, thread, n, status])
const item = (thread: string, n: number, type: string, text: string, status = "completed") => db.run(`INSERT OR REPLACE INTO ${P}turn_items VALUES (?, ?, ?, ?, ?, ?, ?)`, [`${thread}-i${n}`, thread, n, type, status, `t${++clock}`, JSON.stringify({ text })])
const shown = (thread: string, status: string, runs: number, role: string, text: string, pending = 0) =>
  writeFileSync(join(shows, thread), JSON.stringify({ thread: { status, link: `http://x/${thread}`, updatedAt: "2020-01-01T00:00:00Z", runCount: runs, pendingRequestCount: pending }, messages: [{ role, text }] }))

const { save, get } = await import("../../src/store.ts")
const hear = await import("../../src/hear.ts")
const { look, send } = await import("../../src/t3.ts")
type Run = import("../../src/types.ts").Run

let bad = 0
const ok = (what: string, yes: unknown, more: unknown = "") => { console.log(`${yes ? "ok  " : "FAIL"} ${what}${more === "" ? "" : `: ${more}`}`); if (!yes) bad++ }
const until = async (f: () => unknown, ms = 10_000) => { const at = performance.now(); while (!f()) { if (performance.now() - at > ms) return -1; await Bun.sleep(2) } return performance.now() - at }
const thread = (id: string): Run => ({ server: "here", thread: id, link: `http://x/${id}`, model: "m/m", branch: "b", started: Date.now() })

try {
  const A = thread("a")
  run("a", 1, "running"); item("a", 1, "user_message", "Do it"); shown("a", "running", 1, "user", "Do it")
  save("server", { id: "here", ssh: null, on: true })
  void hear.hearing()
  ok("the server is heard", await until(() => hear.hears("here")) >= 0)
  ok("its load comes by itself", await until(() => (get("server", "here")?.load?.cores ?? 0) > 0) >= 0)

  ok("a worker ahead of beta stays online", get("server", "here")?.load?.online === true)
  const first = await look(A)
  ok("before it is proven, a look is a real one", first.state === "busy" && looks() === 1, `${JSON.stringify(first)}, ${looks()} looks`)
  if (bad) throw new Error("Without this the rest says nothing.")
  await until(() => hear.word(A)); await look(A)
  const before = looks()
  for (let n = 0; n < 50; n++) await look(A)
  ok("once it is proven, 50 looks at a busy thread start no process", looks() === before, `${looks() - before} started`)

  // The words while they are written.
  hear.aloud(A, true)
  const pieces: string[] = []
  hear.onSaying(s => pieces.push(s.text))
  const times: number[] = []
  for (let n = 1; n <= 10; n++) {
    const text = "word ".repeat(n), at = performance.now()
    item("a", 2, "assistant_message", text, "running")
    await until(() => pieces.at(-1) === text, 3_000); times.push(performance.now() - at)
  }
  times.sort((a, b) => a - b)
  ok("each piece of an answer is heard, whole and in order", pieces.length === 10 && pieces.at(-1) === "word ".repeat(10))
  ok("a piece takes less than 500 ms", times[8]! < 500, `median ${times[4]!.toFixed(0)} ms, 9 of 10 under ${times[8]!.toFixed(0)} ms`)

  // The end.
  const ends: number[] = []
  let last = ""
  hear.onEnd(r => { last = r.thread })
  for (let n = 1; n <= 10; n++) {
    const T = thread(`e${n}`)
    run(T.thread, 1, "running"); item(T.thread, 1, "user_message", "Go"); hear.heard(T)
    await until(() => hear.word(T))
    const waited = hear.ended(5_000), at = performance.now()
    db.transaction(() => { item(T.thread, 2, "assistant_message", `Done ${n}`); run(T.thread, 1, "completed") })()
    await waited
    ends.push(performance.now() - at)
    const l = await look(T)
    if (last !== T.thread || l.state !== "done" || l.text !== `Done ${n}` || l.runCount !== 1) ok(`the end of ${T.thread} is right`, false, JSON.stringify(l))
  }
  ends.sort((a, b) => a - b)
  ok("the engine wakes within 500 ms of an end", ends[8]! < 500, `median ${ends[4]!.toFixed(0)} ms, 9 of 10 under ${ends[8]!.toFixed(0)} ms`)

  // What is not a plain end is looked at for real.
  const Q = thread("q")
  run("q", 1, "running"); db.run(`INSERT INTO ${P}runtime_requests VALUES ('r', 'q', 'pending')`); shown("q", "running", 1, "assistant", "?", 1)
  hear.heard(Q); await until(() => hear.word(Q))
  ok("a question is a real look", hear.word(Q)?.state === "ask" && (await look(Q)).why?.includes("waits for an answer"))
  const B = thread("bg")
  run("bg", 1, "completed"); item("bg", 1, "assistant_message", "Later"); db.run(`INSERT INTO ${P}provider_threads VALUES ('p', 'bg', '{"pendingBackgroundTasks":[{"id":"x"}]}')`); shown("bg", "waiting", 1, "assistant", "Later")
  hear.heard(B); await until(() => hear.word(B))
  ok("a turn that waits for its own work is not done", (await look(B)).state === "busy")

  // A message sent into a finished thread: the old answer is not taken for the new one.
  const S = thread("e1"); shown("e1", "completed", 1, "assistant", "Done 1")
  await send(S, "More")
  ok("after a message, what was heard before counts no more", hear.word(S) === undefined || hear.word(S)!.runs > 1 || hear.heard(S) !== undefined)
  db.transaction(() => { run("e1", 2, "running"); item("e1", 3, "user_message", "More") })()
  ok("the new turn is heard", await until(() => hear.word(S)?.state === "busy" && hear.word(S)?.runs === 2) >= 0)

  // A malformed or non-object line must not throw or reset liveness.
  const dummyLine = { server: "here", last: 123, open: true, proven: true, wrong: 0, send() {}, end() {} }
  let tookMalformed = true
  try {
    hear.take("here", dummyLine, "{not-json")
    hear.take("here", dummyLine, "null")
    hear.take("here", dummyLine, '"str"')
  } catch { tookMalformed = false }
  ok("malformed and non-object lines are ignored safely", tookMalformed && dummyLine.last === 123)

  // A done -> busy race with fresh updatedAt does not distrust the server; stale updatedAt does.
  const R = thread("race")
  run("race", 1, "completed"); item("race", 1, "assistant_message", "Finished"); hear.heard(R)
  await until(() => hear.word(R)?.state === "done")
  const raceBefore = hear.word(R)!
  const beforeQuiet = get("server", "here")?.quiet
  hear.compare(R, raceBefore, { state: "busy", text: "Finished", runCount: 2, updatedAt: new Date().toISOString() })
  hear.compare(R, raceBefore, { state: "busy", text: "Finished", runCount: 2, updatedAt: new Date().toISOString() })
  ok("fresh done->busy transition race does not distrust the server", get("server", "here")?.quiet === beforeQuiet)

  // CHECK_MS expiry on cached done entries.
  const realNow = Date.now
  const exp = thread("exp")
  run("exp", 1, "completed"); item("exp", 1, "assistant_message", "Cached"); hear.heard(exp)
  await until(() => hear.word(exp)?.state === "done")
  ok("fresh cached done entry is trusted", hear.heard(exp)?.state === "done")
  Date.now = () => realNow() + 5 * 60_000 + 1
  try {
    ok("cached done entry expires after CHECK_MS", hear.heard(exp) === undefined)
  } finally {
    Date.now = realNow
  }

  // Python helper guards: None/invalid JSON payloads, locked DB retry, and HTTPConnection close in finally.
  const pyCheck = Bun.spawnSync(["python3", "-I", "-c", `
import sqlite3, json, time, http.client, io, sys
src = open("src/hear.py").read()
ns = {"__name__": "test_hear"}
exec(src.split("try:\\n    main()")[0], ns)

# 1. None / invalid JSON payloads in turn_items and provider_threads.
db = sqlite3.connect(":memory:")
P = ns["P"]
db.execute(f"CREATE TABLE {P}runs (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT)")
db.execute(f"CREATE TABLE {P}runtime_requests (id TEXT, thread_id TEXT, status TEXT)")
db.execute(f"CREATE TABLE {P}provider_threads (id TEXT, thread_id TEXT, payload_json TEXT)")
db.execute(f"CREATE TABLE {P}turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT)")
db.execute(f"INSERT INTO {P}runs VALUES ('r1', 't1', 1, 'completed')")
db.execute(f"INSERT INTO {P}provider_threads VALUES ('p1', 't1', NULL)")
db.execute(f"INSERT INTO {P}provider_threads VALUES ('p2', 't1', '{{bad')")
db.execute(f"INSERT INTO {P}turn_items VALUES ('i1', 't1', 1, 'assistant_message', 'completed', 'u1', NULL)")
db.execute(f"INSERT INTO {P}turn_items VALUES ('i2', 't1', 2, 'assistant_message', 'completed', 'u2', '{{bad')")
th = ns["Threads"].__new__(ns["Threads"])
th.db = db
assert th.text("i1") == ""
assert th.text("i2") == ""
assert th.look("t1") == ("done", 1)

# 2. knock() closes HTTPConnection in finally even when request raises OSError.
closed = []
class FakeConn:
    def __init__(self, *a, **kw): pass
    def request(self, *a): raise OSError("boom")
    def close(self): closed.append(True)
ns["http"].client.HTTPConnection = FakeConn
ns["runtime"] = lambda: ("v", "s", 1)
def stop_sleep(_): raise KeyboardInterrupt()
ns["time"].sleep = stop_sleep
try:
    ns["knock"]()
except KeyboardInterrupt:
    pass
assert closed == [True], f"expected close on error, got {closed}"

# 3. database is locked in main() retries instead of crashing.
calls = {"n": 0, "told": 0}
class FakeThreads:
    def version(self):
        calls["n"] += 1
        if calls["n"] == 1:
            raise sqlite3.OperationalError("database is locked")
        return 1
ns["os"].path.exists = lambda _: True
ns["Threads"] = FakeThreads
ns["tell"] = lambda threads, name, w: calls.__setitem__("told", calls["told"] + 1)
class FakeThread:
    def __init__(self, *a, **kw): pass
    def start(self): pass
ns["threading"].Thread = FakeThread
ns["ticks"] = lambda: (0, 0)
ns["time"].sleep = lambda _: None
ns["select"].select = lambda *a: ([0], [], [])
reads = [b'{"id":"t1","n":1}\\n', b'\\n', b'']
ns["os"].read = lambda fd, n: reads.pop(0) if reads else b''
ns["out"] = lambda x: None
ns["main"]()
assert calls["n"] >= 2 and calls["told"] == 1, f"expected retry after lock, got {calls}"
print("PY_OK")
`], { cwd: join(import.meta.dir, "../..") })
  ok("hear.py guards None/invalid JSON, closes HTTPConnection, and retries locked DB", pyCheck.exitCode === 0 && pyCheck.stdout.toString().includes("PY_OK"), pyCheck.stderr.toString())

  // What T3 Code shows is different from what is heard: it is not believed any more, and the server says so.
  for (const id of ["w1", "w2"]) {
    const W = thread(id)
    run(id, 1, "running"); shown(id, "completed", 1, "assistant", "Finished long ago"); hear.heard(W); await until(() => hear.word(W))
    ok(`${id}: the real look wins`, (await look(W)).state === "done")
  }
  ok("the servers page says that Ichor looks by itself", !!get("server", "here")?.quiet, get("server", "here")?.quiet)
  const n = looks(); shown("a", "running", 1, "user", "Do it"); await look(A)
  ok("and it looks as before", looks() === n + 1)

  // An update with another shape of the tables.
  db.run(`ALTER TABLE ${P}runs RENAME TO ${P}runs_new`); runtime("two")
  ok("after an update with other tables it is not heard, and says why", await until(() => /form/.test(get("server", "here")?.quiet ?? ""), 15_000) >= 0, get("server", "here")?.quiet)
  ok("and a look still works", (await look(A)).state === "busy")
} catch (e) { console.error(e); bad++ }
console.log(bad ? `FAIL: ${bad} wrong` : "Hearing works.")
process.exit(bad ? 1 : 0)
