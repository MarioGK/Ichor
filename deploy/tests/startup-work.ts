import assert from "node:assert/strict"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, isAbsolute } from "node:path"
import { ownTmp } from "../own-tmp.ts"
import { freePort } from "../side.ts"
import { childEnv, pushUnit, startupWork } from "../startup-work.ts"

const env = process.env
const oauth = "http://127.0.0.1:12345"
const pushUrl = "http://127.0.0.1:12346"

// This file also acts as the server. Only the suite's explicit allowlist reaches it.
function server() {
  const home = env.ICHOR_HOME!
  const mark = `${home}/launches`
  const launches = existsSync(mark) ? Number(readFileSync(mark, "utf8")) : 0
  writeFileSync(mark, String(launches + 1))
  writeFileSync(`${home}/env`, JSON.stringify(env))
  if (existsSync(`${home}/exit`)) {
    console.error("fixture startup failed")
    process.exit(37)
  }
  process.on("SIGTERM", () => {
    if (existsSync(mark)) console.error("stopped before cleanup")
    process.exit(0)
  })
  Bun.serve({
    hostname: "127.0.0.1", port: Number(env.ICHOR_PORT),
    fetch: () => new Response("", { status: existsSync(`${home}/timeout`) ? 503 : 200 }),
  })
}

function checkEnv(actual: NodeJS.ProcessEnv, home: string) {
  assert.equal(actual.HOME, env.HOME)
  assert.equal(actual.ICHOR_HOME, home)
  assert.equal(actual.TMPDIR, home)
  assert.equal(actual.T3CODE_HOME, `${home}/t3`)
  assert.equal(actual.TS_KEY, undefined)
  assert.equal(actual.UNRELATED, undefined)
}

async function suite(kind: "push" | "smoke", mode: string) {
  const original = env.HOME
  await ownTmp()
  const work = startupWork(kind)
  const { home, other } = work
  console.log(JSON.stringify({ home, other }))
  try {
    const fake = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() })
    work.fakes.add({
      async stop(force) {
        await fake.stop(force)
        if (existsSync(other)) console.error("fake closed before cleanup")
      },
    })
    assert.notEqual(home, other)
    for (const dir of [home, other]) {
      assert(isAbsolute(dir) && existsSync(dir))
      if (!env.ICHOR_OWN_TMP) assert.notEqual(dirname(dir), "/tmp")
    }
    if (kind === "push") {
      pushUnit(other)
      assert.equal(env.TS_KEY, undefined)
      assert.equal(env.ICHOR_HOME, other)
      assert.equal(env.TMPDIR, other)
    }
    assert.equal(env.HOME, original)
    for (const dir of [home, other]) {
      const probe = Bun.spawnSync([process.execPath, "-e", "console.log(JSON.stringify(process.env))"], { env: childEnv(dir) })
      assert.equal(probe.exitCode, 0, probe.stderr.toString())
      checkEnv(JSON.parse(probe.stdout.toString()), dir)
    }
    const port = freePort()
    const start = () => work.start(port, oauth, pushUrl, import.meta.path, mode === "timeout" ? 500 : undefined)
    if (mode === "exit" || mode === "timeout") writeFileSync(`${home}/${mode}`, "")
    await start()
    const actual = JSON.parse(readFileSync(`${home}/env`, "utf8"))
    checkEnv(actual, home)
    assert.equal(actual.ICHOR_EMPTY, "1")
    assert.equal(actual.ICHOR_TEST, kind === "smoke" ? "1" : undefined)
    assert.equal(actual.ICHOR_PUSH_URL, kind === "push" ? pushUrl : undefined)
    assert.equal(actual.TS_URL, oauth)
    assert.equal(actual.ICHOR_KEY, undefined)
    if (mode === "interrupt") {
      process.kill(process.pid, "SIGTERM")
      await Bun.sleep(10_000)
      throw new Error("Ignored SIGTERM")
    }
    await work.stop()
    await start()
    assert.equal(readFileSync(`${home}/launches`, "utf8"), "2")
    await work.finish(0)
  } catch (error) {
    console.error(error)
    await work.finish(1)
  }
}

function run(kind: "smoke" | "push", mounted: boolean, mode: string) {
  const child = Bun.spawnSync([process.execPath, import.meta.path, kind, mode], {
    env: {
      PATH: env.PATH!, HOME: env.HOME, TMPDIR: "/tmp",
      ...(mounted ? { ICHOR_OWN_TMP: "1" } : { ICHOR_PROOF: "1" }),
      UNRELATED: "discard", TS_KEY: "discard", ICHOR_KEY: "discard", ICHOR_TEST: "discard",
    },
    timeout: 120_000,
  })
  const stderr = child.stderr.toString()
  assert.equal(child.exitCode, mode === "ok" ? 0 : mode === "interrupt" ? 143 : 1, stderr)
  assert.match(stderr, /fake closed before cleanup/)
  const { home, other } = JSON.parse(child.stdout.toString())
  assert(!existsSync(home) && !existsSync(other), `Work left behind: ${home}, ${other}`)
  if (mode === "exit") {
    assert.match(stderr, /fixture startup failed/)
    assert.match(stderr, /exited before becoming ready \(code 37\)/)
  } else if (mode === "timeout") {
    assert.match(stderr, /did not become ready within 500 ms/)
  } else {
    assert.equal(stderr.match(/stopped before cleanup/g)?.length, mode === "ok" ? 2 : 1, stderr)
  }
}

if (env.TS_URL === oauth && env.ICHOR_PORT) server()
else if (process.argv[2] === "smoke" || process.argv[2] === "push") await suite(process.argv[2], process.argv[3]!)
else {
  // Simulate the environment after unshare or a skipped mount without requiring mount privileges.
  for (const mounted of [false, true]) {
    run("smoke", mounted, "ok")
    run("push", mounted, "ok")
  }
  run("smoke", false, "exit")
  run("push", false, "timeout")
  run("smoke", false, "interrupt")
}
