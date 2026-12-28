/** Exercise the real worker-side proof without contacting any fleet machine. */
import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, renameSync, rmSync, utimesSync, writeFileSync } from "node:fs"

const home = mkdtempSync("/tmp/ichor-scout-proof-")
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_TEST: "1", ICHOR_EMPTY: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { scoutProbe } = await import("../../src/engine/scout-probe.ts")
  const root = home + "/ichor/projects/demo", t3 = home + "/.t3"
  const journal = home + "/.ichor/agent/journal"
  for (const dir of [root, t3 + "/userdata", journal]) mkdirSync(dir, { recursive: true })
  const target = "ichor/q89-3-abcde", title = "[Q89][T3][SCOUT] Read"
  const url = "https://example.invalid/demo", relay = "https://relay.invalid/demo"
  const git = (...args: string[]) => execFileSync("git", ["-c","user.name=Test","-c","user.email=test@example.invalid", ...args], { cwd: root })
  git("init", "-q", "-b", "main")
  git("remote", "add", "origin", url)
  git("commit", "-qm", "initial", "--allow-empty")
  const now = Date.now(), iso = (age: number) => new Date(now - age * 1000).toISOString()
  const file = t3 + "/userdata/statev2.sqlite"
  const db = new Database(file)
  db.exec(`CREATE TABLE projection_projects(project_id,workspace_root,deleted_at,archived_at);
    CREATE TABLE orchestration_v2_projection_threads(project_id,title,payload_json);
    CREATE TABLE orchestration_v2_thread_launch_workflows(title,branch);
    CREATE TABLE orchestration_events(sequence INTEGER PRIMARY KEY,event_type,occurred_at,payload_json);`)
  db.run("INSERT INTO projection_projects VALUES ('p',?,NULL,NULL)", [root])
  const data = JSON.stringify({ projectId: "p", title: "other", branch: "other" })
  db.run("INSERT INTO orchestration_events VALUES (78,'thread.created',?,?),(79,'run.updated',?,'{}'),(80,'run.updated',?,'{}')",
    [iso(720),data,iso(500),iso(5)])
  const clean = db.serialize()
  db.close()
  const python = execFileSync("python3", ["-I","-S","-c","import sys;print(sys.executable)"], { encoding: "utf8" }).trim()
  function probe(why?: string) {
    const p = Bun.spawnSync(["bash","-c",scoutProbe.replace("python3 -I -S", '"$PYTHON" -I -S')], {
      cwd: root, env: { ...process.env, HOME: home, PYTHON: python, T3CODE_HOME: t3, ID: "demo", URL: url,
        RELAY: relay, TARGET: target, TITLE: title, SINCE: iso(660) },
    })
    const out = p.stdout.toString().trim()
    if (why) {
      assert.notEqual(p.exitCode, 0, why)
      assert.equal(out, "", why)
    } else {
      assert.equal(p.exitCode, 0, p.stderr.toString())
      assert.match(out, /^@unclaimed [a-f0-9]{64}$/)
    }
    return out
  }
  const ack = journal + "/one.acked", started = journal + "/other.started"
  probe("empty agent journal")
  writeFileSync(ack,"")
  probe("ack after launch window")
  const during = new Date(iso(600))
  utimesSync(ack, during, during)
  const identity = probe()
  assert.equal(probe(),identity)
  writeFileSync(started,"")
  utimesSync(started,during,during)
  probe("an unacknowledged command")
  renameSync(started,journal + "/other.acked")
  assert.equal(probe(),identity)
  renameSync(journal,journal + "-old")
  probe("missing agent journal")
  mkdirSync(journal)
  writeFileSync(ack,"")
  utimesSync(ack,during,during)
  assert.notEqual(probe(),identity,"replacement journal")
  console.log("Stable scout proof required a continuous T3 journal and acknowledged agent commands on the original worker.")
  for (const sql of [
    "DELETE FROM orchestration_events WHERE sequence=79",
    "DELETE FROM orchestration_events WHERE sequence=78",
    "DELETE FROM orchestration_events WHERE sequence=80",
    "UPDATE projection_projects SET archived_at='closed'",
    "INSERT INTO projection_projects SELECT * FROM projection_projects",
    "UPDATE orchestration_events SET payload_json='{}' WHERE sequence=78",
    `INSERT INTO orchestration_v2_thread_launch_workflows VALUES ('${title}',NULL)`,
    `INSERT INTO orchestration_v2_thread_launch_workflows VALUES (NULL,'${target}')`,
    `INSERT INTO orchestration_v2_projection_threads VALUES ('p','other','{"branch":"${target}"}')`,
    `INSERT INTO orchestration_v2_projection_threads VALUES ('p','${title}','{}')`,
    `UPDATE orchestration_events SET payload_json=json_set(payload_json,'$.branch','${target}') WHERE sequence=78`,
    `UPDATE orchestration_events SET event_type='thread.deleted', payload_json='{"title":"${title}"}' WHERE sequence=79`,
  ]) {
    const dirty = new Database(file)
    dirty.exec(sql)
    dirty.close()
    probe(sql)
    writeFileSync(file,clean)
  }
  git("config","url." + relay + ".insteadOf",url)
  probe()
  git("remote","set-url","--push","origin","https://elsewhere.invalid/demo")
  probe("different push destination")
  git("config","--unset-all","remote.origin.pushurl")
  writeFileSync(root + "/late","new")
  probe("late work")
  rmSync(root + "/late")
  git("branch",target + "-parked")
  probe("parked branch")
  git("branch","-D",target + "-parked")
  git("branch",target)
  probe("owned branch")
  git("branch","-D",target)
  mkdirSync(root + "/.git/logs/refs/heads/ichor",{recursive:true})
  const log = root + "/.git/logs/refs/heads/" + target
  writeFileSync(log,"history")
  probe("orphaned reflog")
  rmSync(log)
  const cli = Bun.spawn(["bash","-c","read -r x","fixture","--branch",target],{stdin:"pipe"})
  try { probe("CLI submission in flight") }
  finally { cli.stdin.end(); await cli.exited }
  probe()
  console.log("Gaps, missing history, live CLI, launch workflows, renamed or deleted threads, changed remotes, saved work and occupied branches blocked recovery.")
} finally { rmSync(home, { recursive: true, force: true }) }
process.exit(0)
