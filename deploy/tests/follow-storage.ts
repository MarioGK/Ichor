/** The follower must not replace an Ichor that still answers while storage has not taken its writes, and must go on by itself once it has. */
import assert from "node:assert/strict"
import { $ } from "bun"
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { freePort, pool } from "../side.ts"

const source = join(import.meta.dir, "../..")
/**
 * A tiny Ichor with the real answer to the follower. `/set` says how storage is. What it still holds when it ends is written down as lost.
 * "asked" knows the question, "before" is a version from before it, and "broken" never answers.
 */
const tiny = (kind: "asked" | "before" | "broken") => kind === "broken" ? "setInterval(() => {}, 1000)\n" : `
import { appendFileSync } from "node:fs"
${kind === "asked" ? 'import { hearLeave } from "./leave.ts"' : ""}
const log = (what) => appendFileSync(process.env.TINY_LOG, JSON.stringify({ what, pid: process.pid, version: process.env.ICHOR_VERSION, ...writes }) + "\\n")
let writes = { pending: +(process.env.TINY_PENDING ?? 0), privately: 0, oldestMs: 0, failing: !!process.env.TINY_PENDING }
const none = { pending: 0, writing: 0, recovering: 0, waiting: 0, oldestMs: 0, causes: {} }
const diagnostics = () => ({
  public: { ...none, pending: writes.pending, oldestMs: writes.pending ? writes.oldestMs : 0, waiting: writes.failing ? writes.pending : 0, causes: writes.failing && writes.pending ? { http_502: writes.pending } : {} },
  private: { ...none, creating: 0, pending: writes.privately, oldestMs: writes.privately ? writes.oldestMs : 0 },
})
Bun.serve({ hostname: "127.0.0.1", port: Number(process.env.ICHOR_PORT), async fetch(r) {
  const path = new URL(r.url).pathname
  if (path === "/set") { writes = { ...writes, ...await r.json() }; return new Response("OK") }
  if (path === "/crash") { log("crash"); process.exit(1) }
  if (path === "/block") { const end = Date.now() + 1e9; setTimeout(() => { while (Date.now() < end); }, 20); return new Response("OK") }
  return Response.json({ version: process.env.ICHOR_VERSION, pid: process.pid, store: { kind: "terrascale", ok: !(writes.failing && writes.pending) } })
} })
let patient = false
async function stop(asked) {
  patient = asked
  // A healthy write is saved while Ichor shuts down. A failing one is not.
  if (!writes.failing) writes.pending = writes.privately = 0
  while (patient && writes.pending + writes.privately) await Bun.sleep(20)
  log(writes.pending + writes.privately ? "lost" : "saved"); process.exit(0)
}
process.on("SIGTERM", () => stop(false))
${kind === "asked" ? "hearLeave(diagnostics, () => stop(true))" : ""}
log("start")
`
type Writes = { pending?: number; privately?: number; oldestMs?: number; failing?: boolean }
type Line = { what: "start" | "saved" | "lost" | "crash"; pid: number; version: string }

async function world(kind: "asked" | "before", more: Record<string, string> = {}, fromRelease = false) {
  const t = mkdtempSync(join(tmpdir(), "ichor-follow-storage-")), repo = join(t, "repo"), root = join(t, "releases"), port = freePort(), file = join(t, "log")
  const path = `${dirname(process.execPath)}:${process.env.PATH}`, git = async (...a: string[]) => (await $`git ${a}`.cwd(repo).quiet().text()).trim()
  let n = 0, said = ""
  const commit = async () => { await git("add", "-A"); await git("commit", "-qm", `v${++n}`); return git("rev-parse", "HEAD") }
  const release = (k: "asked" | "before" | "broken" = kind) => { writeFileSync(join(repo, "src/main.ts"), `// ${n}\n${tiny(k)}`); return commit() }
  for (const d of ["src/web", "deploy/tests"]) mkdirSync(join(repo, d), { recursive: true })
  await $`git init -q -b main ${repo}`.quiet()
  for (const [k, v] of [["user.name", "x"], ["user.email", "x@localhost"], ["uploadpack.allowAnySHA1InWant", "true"]] as const) await git("config", k, v)
  writeFileSync(join(repo, "package.json"), '{"name":"tiny"}'); writeFileSync(join(repo, "src/web/index.html"), "<p>")
  writeFileSync(join(repo, ".gitignore"), "node_modules\n"); writeFileSync(join(repo, "deploy/starts.ts"), "process.exit(0)\n")
  for (const f of ["deploy/follow.ts", "src/leave.ts"]) writeFileSync(join(repo, f), readFileSync(join(source, f)))
  await $`${process.execPath} install`.cwd(repo).env({ PATH: path, HOME: t }).quiet()
  writeFileSync(file, "")
  const first = await release()
  const launch = join(root, "a".repeat(64), "deploy/follow.ts")
  if (fromRelease) {
    mkdirSync(dirname(launch), { recursive: true })
    writeFileSync(launch, readFileSync(join(source, "deploy/follow.ts")))
  }
  const p = Bun.spawn([process.execPath, fromRelease ? launch : join(source, "deploy/follow.ts")], { stdin: "ignore", stdout: "pipe", stderr: "inherit",
    env: { PATH: path, HOME: t, ICHOR_REPO: `file://${repo}`, ICHOR_RELEASES: root, ICHOR_PORT: `${port}`, ICHOR_FOLLOW_SOON_MS: "300", TINY_LOG: file, ...more } })
  void (async () => { for await (const c of p.stdout as unknown as AsyncIterable<Uint8Array>) said += new TextDecoder().decode(c) })()
  const url = `http://127.0.0.1:${port}`
  const look = () => fetch(url + "/health", { signal: AbortSignal.timeout(500) }).then(r => r.json() as Promise<{ version: string; pid: number }>, () => undefined)
  const current = () => { try { return readlinkSync(join(root, "current")) } catch { return "" } }
  const until = async (ok: () => unknown, what: string, ms = 25_000) => { for (const end = Date.now() + ms; !await ok(); await Bun.sleep(50)) if (Date.now() > end) throw new Error(`${what}\n${said}\n${readFileSync(file, "utf8")}`) }
  const answers = (c: string, what: string) => until(async () => (await look())?.version === c && current() === c, what)
  await answers(first, "The first version is not live.")
  return {
    first, repo, root, url, file, launch, p, look, current, until, answers, release, commit,
    said: () => said,
    lines: () => readFileSync(file, "utf8").split("\n").filter(Boolean).map(l => JSON.parse(l) as Line),
    pid: async () => (await look())!.pid,
    set: async (w: Writes) => { await fetch(url + "/set", { method: "POST", body: JSON.stringify(w) }) },
    get: (what: string) => fetch(url + what).catch(() => undefined),
    /** It was fetched and checked, so only the writes hold it up. Then two more tries pass. */
    held: async (c: string) => { await until(() => existsSync(join(root, c)), "The new version was not fetched."); await Bun.sleep(2_500) },
    async close() { p.kill("SIGTERM"); await p.exited; rmSync(t, { recursive: true, force: true }) },
  }
}
type World = Awaited<ReturnType<typeof world>>
const lost = (w: World) => w.lines().filter(l => l.what === "lost")

const cases: Record<string, () => Promise<void>> = {
  async "failed writes hold a release back, a newer release takes its place, and it goes live by itself"() {
    const w = await world("asked")
    try {
      const pid = await w.pid()
      await w.set({ pending: 3, failing: true, oldestMs: 9_000 })
      const second = await w.release(); await w.held(second)
      assert.equal((await w.look())?.pid, pid, "Ichor with unsaved writes was replaced")
      const third = await w.release(); await w.held(third)
      assert.equal((await w.look())?.pid, pid, "Ichor with unsaved writes was replaced by the newer release")
      assert.match(w.said(), /waits for \w{9}: 3 unsaved writes, oldest 9 s\./)
      assert.equal(w.said().match(/ waits for /g)?.length, 1, "It says so once a minute")
      assert(!existsSync(join(w.root, "failed.json")), "Waiting is no failure of the new version")
      await w.set({ pending: 0, failing: false, oldestMs: 0 })
      await w.answers(third, "It did not go on by itself.")
      assert(!w.lines().some(l => l.what === "start" && l.version === second), "The release that was overtaken must not start")
      assert.deepEqual(lost(w), [])
    } finally { await w.close() }
  },
  async "a slow private write that has not failed yet also holds it back"() {
    const w = await world("asked")
    try {
      const pid = await w.pid()
      await w.set({ privately: 1, oldestMs: 6_000 })
      const second = await w.release(); await w.held(second)
      assert.equal((await w.look())?.pid, pid)
      await w.set({ privately: 0 }); await w.answers(second, "It did not go on by itself.")
    } finally { await w.close() }
  },
  async "young writes that never stop do not hold it back"() {
    const w = await world("asked")
    try {
      await w.set({ pending: 2, privately: 1, oldestMs: 150 })
      await w.answers(await w.release(), "A trickle of healthy writes blocked the release.")
      assert.deepEqual(lost(w), [])
    } finally { await w.close() }
  },
  async "a version from before the question is held by its health"() {
    const w = await world("before")
    try {
      const pid = await w.pid()
      await w.set({ pending: 1, failing: true })
      const second = await w.release("asked"); await w.held(second)
      assert.equal((await w.look())?.pid, pid, "Ichor with failed writes was replaced")
      await w.set({ pending: 0, failing: false }); await w.answers(second, "It did not go on by itself.")
      assert.deepEqual(lost(w), [])
    } finally { await w.close() }
  },
  async "a quiet version passes, and a crash still starts Ichor again"() {
    const w = await world("asked")
    try {
      const pid = await w.pid()
      await w.set({ pending: 1, failing: true, oldestMs: 5_000 })
      writeFileSync(join(w.repo, "deploy/tests/x.ts"), "1\n")
      const quiet = await w.commit()
      await w.until(() => w.current() === quiet, "Unsaved writes blocked a version that restarts nothing.")
      assert.equal(await w.pid(), pid)
      await w.get("/crash")
      await w.until(async () => { const now = await w.look(); return now && now.pid !== pid }, "A crash was not repaired.")
    } finally { await w.close() }
  },
  async "stopping the container stays short"() {
    const w = await world("asked")
    try {
      await w.set({ pending: 1, failing: true, oldestMs: 5_000 })
      await w.held(await w.release())
      const began = Date.now(); w.p.kill("SIGTERM"); await w.p.exited
      assert(Date.now() - began < 13_000, "It took " + (Date.now() - began) + " ms")
      assert.equal(await w.look(), undefined, "Ichor was left behind")
    } finally { await w.close() }
  },
  async "storage that fails after Ichor agreed: unsaved writes survive the deadline, and a stop is still short"() {
    for (const how of ["saved", "stopped", "too long"] as const) { // Each case starts a fresh follower.
      const w = await world("asked", how === "too long" ? { ICHOR_FOLLOW_LEAVE_MS: "4000" } : {})
      try {
        // Young and healthy when asked. The fixture then cannot save it, as when storage goes away in that moment.
        writeFileSync(join(w.repo, "src/main.ts"), tiny("asked").replace("if (!writes.failing)", "if (false)"))
        const second = await w.commit(); await w.answers(second, "The second version is not live.")
        await w.set({ pending: 1, oldestMs: 100 })
        const third = await w.release(); await w.held(third)
        // It has agreed and keeps its port in this fixture, so that the test can bring storage back.
        assert.equal((await w.look())?.version, second); assert.deepEqual(lost(w), [])
        if (how === "too long") {
          await w.set({ failing: true, privately: 2, oldestMs: 5_000 })
          await Bun.sleep(3_000)
          assert.equal((await w.look())?.version, second, "A timer replaced a responsive child with unsaved data")
          assert.deepEqual(lost(w), [])
          assert.match(w.said(), /3 unsaved writes/, "The follower must see the latest public and private counts")
          await w.set({ pending: 0, privately: 0 })
          await w.answers(third, "A resumed save must complete the release automatically.")
          assert.deepEqual(lost(w), [])
        } else if (how === "stopped") {
          const began = Date.now(); w.p.kill("SIGTERM"); await w.p.exited
          assert(Date.now() - began < 13_000); assert.equal(await w.look(), undefined)
          assert(!w.lines().some(l => l.what === "start" && l.version === third), "A version was started during the stop")
        } else {
          await w.set({ pending: 0 }); await w.answers(third, "It did not go on by itself.")
          assert.deepEqual(lost(w), [])
        }
      } finally { await w.close() }
    }
  },
  async "a child that stops answering after acceptance cannot block its own repair"() {
    const w = await world("asked", { ICHOR_FOLLOW_LEAVE_MS: "600", ICHOR_FOLLOW_HEALTH_MS: "400" })
    try {
      // The old process answers HTTP but loses its IPC listener immediately after accepting.
      writeFileSync(join(w.repo, "src/main.ts"), tiny("asked").replace("() => stop(true)", '() => process.removeAllListeners("message")'))
      const second = await w.commit()
      await w.answers(second, "The faulty version did not start.")
      const third = await w.release()
      await w.answers(third, "A child that stops replying after acceptance blocked its repair.")
      assert.match(w.said(), /stopped answering during shutdown/)
      assert.deepEqual(lost(w), [])
    } finally { await w.close() }
  },
  async "pruning the original release leaves an unchanged follower and the new application running"() {
    const w = await world("asked", {}, true)
    try {
      // The running follower comes from an older release. Force it out of the
      // four retained folders, exactly as the fifth production update does.
      for (let i = 0; i < 3; i++) await w.answers(await w.release(), "The next application did not start.")
      const last = await w.release()
      await w.until(() => w.current() === last && !existsSync(w.launch), "The original follower was not pruned.")
      const app = w.lines().filter(l => l.what === "start").at(-1)!
      writeFileSync(join(w.repo, "deploy/tests/quiet.ts"), "export {}\n")
      const quiet = await w.commit()
      await w.until(() => w.p.exitCode !== null || w.current() === quiet, "No answer after pruning.")
      assert.equal(w.p.exitCode, null, "Pruning identical follower code forced a second restart")
      assert.equal(await w.pid(), app.pid)
      assert.equal(w.lines().filter(l => l.what === "start").length, 5)
      assert.deepEqual(lost(w), [])
    } finally { await w.close() }
  },
  async "a new follower takes over only when the writes of the new version are saved"() {
    // Every version starts with a write that storage refuses.
    const w = await world("asked", { TINY_PENDING: "1" })
    try {
      await w.set({ pending: 0, failing: false })
      appendFileSync(join(w.repo, "deploy/follow.ts"), "// newer\n")
      const second = await w.commit(); await w.answers(second, "The second version is not live.")
      await Bun.sleep(2_500)
      assert.equal(w.p.exitCode, null, "The follower stopped a new Ichor with unsaved writes"); assert.deepEqual(lost(w), [])
      await w.set({ pending: 0, failing: false })
      assert.equal(await Promise.race([w.p.exited, Bun.sleep(8_000)]), 0, "The old follower did not give way.")
      assert.deepEqual(lost(w), [])
    } finally { await w.close() }
  },
  async "one that never answers gives way, and one that falls silent is started again and then replaced"() {
    const w = await world("asked", { ICHOR_FOLLOW_HEALTH_MS: "400" })
    try {
      const pid = await w.pid()
      await w.get("/block")
      const second = await w.release()
      await w.answers(second, "A silent Ichor blocked the release for good.")
      const starts = w.lines().filter(l => l.what === "start")
      assert(starts.some(l => l.version === w.first && l.pid !== pid) && /missed three local health checks/.test(w.said()), "A silent Ichor is for the health checks")
    } finally { await w.close() }
    const b = await world("asked")
    try {
      // The follower starts on a version that never answers. Only a release can repair that.
      b.p.kill("SIGTERM"); await b.p.exited
      writeFileSync(join(b.root, b.first, "src/main.ts"), tiny("broken"))
      const next = await b.release()
      const p = Bun.spawn([process.execPath, join(source, "deploy/follow.ts")], { stdin: "ignore", stdout: "ignore", stderr: "inherit",
        env: { PATH: process.env.PATH!, HOME: b.root, ICHOR_REPO: `file://${b.repo}`, ICHOR_RELEASES: b.root, ICHOR_PORT: String(new URL(b.url).port), TINY_LOG: b.file } })
      try { await b.answers(next, "A version that never answers blocked its own repair.") } finally { p.kill("SIGTERM"); await p.exited }
    } finally { await b.close() }
  },
}

// Each case has its own repository, folder and port, so a few run side by side.
const only = process.argv[2]
let failed = 0
await pool(Object.entries(cases).filter(([name]) => !only || name.includes(only)), 4, async ([name, run]) => {
  const began = Date.now()
  try { await run(); console.log(`PASS ${name} (${((Date.now() - began) / 1000).toFixed(1)} s)`) }
  catch (e) { failed++; console.log(`FAIL ${name}: ${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`); if (process.env.VERBOSE) console.error(e) }
})
if (failed) { console.error(`${failed} of the follower's storage checks failed.`); process.exit(1) }
console.log("A release waits for unsaved writes, and for nothing else.")
