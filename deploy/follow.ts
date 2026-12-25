/**
 * Runs Ichor and puts every commit of main live: gets it, tries that it starts, switches to it, and goes back when it does not answer.
 * Nothing is built. The old version runs until the new one is checked, so the pause is only the restart.
 */
import { $ } from "bun"
import { existsSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs"

const repo = process.env.ICHOR_REPO ?? "https://github.com/MarioGK/Ichor", branch = process.env.ICHOR_BRANCH ?? "main"
const root = process.env.ICHOR_RELEASES ?? `${process.env.HOME}/.local/share/ichor-releases`, port = process.env.ICHOR_PORT ?? "4100"
const commitLike = /^[0-9a-f]{40,64}$/, me = import.meta.path
await $`mkdir -p ${root}`
const say = (text: string) => console.log(`${new Date().toISOString()} ${text}`)
const current = () => { try { return readlinkSync(`${root}/current`) } catch { return "" } }
function use(commit: string) { rmSync(`${root}/next`, { force: true }); symlinkSync(commit, `${root}/next`); renameSync(`${root}/next`, `${root}/current`) }
const same = (a: string, b: string) => { try { return readFileSync(a, "utf8") === readFileSync(b, "utf8") } catch { return false } }

/** Whether every file of a version is there as it was committed. When the power goes, files that were just written can be left empty. */
async function whole(commit: string) {
  const dir = `${root}/${commit}`
  if (!existsSync(`${dir}/src/main.ts`) || !statSync(`${dir}/src/main.ts`).size) return false
  const r = await $`git -C ${dir} status --porcelain --untracked-files=no`.nothrow().quiet()
  return r.exitCode === 0 && !r.stdout.toString().trim()
}
const versions = () => readdirSync(root).filter(d => commitLike.test(d)).sort((a, b) => statSync(`${root}/${b}`).ctimeMs - statSync(`${root}/${a}`).ctimeMs)
/** The newest version that is whole, but not `not`. */
async function another(not: string) { for (const v of versions()) if (v !== not && await whole(v)) return v }

let app: Bun.Subprocess | undefined, runs = "", ending = false, began = 0, short = 0
function start(commit: string) {
  runs = commit
  began = Date.now()
  app = Bun.spawn([process.execPath, "src/main.ts"], { cwd: `${root}/${commit}`, env: { ...process.env, ICHOR_VERSION: commit }, stdout: "inherit", stderr: "inherit" })
}
async function stop() {
  const old = app
  app = undefined
  if (!old) return
  old.kill("SIGTERM")
  if (!(await Promise.race([old.exited.then(() => true), Bun.sleep(8_000)]))) { old.kill("SIGKILL"); await old.exited }
}
async function live(commit: string) {
  await stop()
  start(commit)
  for (const end = Date.now() + 45_000; Date.now() < end && app?.exitCode === null; await Bun.sleep(100))
    if ((await fetch(`http://127.0.0.1:${port}/health`).then(r => (r.ok ? r.json() : undefined) as Promise<{ version: string } | undefined>, () => undefined))?.version === commit) return true
  return false
}
async function get(commit: string) {
  const dir = `${root}/${commit}`
  if (await whole(commit)) return
  rmSync(dir, { recursive: true, force: true })
  rmSync(`${dir}.part`, { recursive: true, force: true })
  await $`git init -q --object-format=${commit.length === 64 ? "sha256" : "sha1"} ${dir}.part && git -C ${dir}.part fetch -q --depth 1 ${repo} ${commit} && git -C ${dir}.part checkout -q FETCH_HEAD`
  // It starts beside the live version, with an empty home, and must not see the secrets. All other tests run elsewhere and hold up nobody.
  const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR: "/tmp" }
  await $`bun install --frozen-lockfile --silent && bun deploy/starts.ts`.cwd(`${dir}.part`).env(env)
  // Only what is on the disk counts: else a power cut a minute later leaves empty files, and the live version is one of them.
  await $`sync`.nothrow().quiet()
  renameSync(`${dir}.part`, dir)
}

for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, async () => { ending = true; await stop(); process.exit(0) })
{
  const last = current(), first = last && await whole(last) ? last : await another(last)
  if (first && first !== last) say(`${last.slice(0, 9) || "The last version"} is damaged. ${first.slice(0, 9)} runs until it is fetched again.`)
  if (first) { start(first); say(`${first.slice(0, 9)} runs`) }
}

const bad = new Map<string, number>()
for (;;) {
  if (app && app.exitCode !== null && !ending) {
    say(`Ichor ended with ${app.exitCode}. It starts again.`)
    short = Date.now() - began < 15_000 ? short + 1 : 0
    await Bun.sleep(1_000)
    // One that ends at once again and again helps nobody: the version before takes over.
    const other = short >= 5 || !(await whole(runs)) ? await another(runs) : undefined
    if (other) { bad.set(runs, Date.now()); if (!(await whole(runs))) bad.delete(runs); say(`${runs.slice(0, 9)} does not hold. ${other.slice(0, 9)} takes over.`); short = 0 }
    start(other ?? runs)
  }
  const commit = (await $`git ls-remote ${repo} ${`refs/heads/${branch}`}`.nothrow().quiet().text()).split("\t")[0] ?? ""
  // Something outside can be the reason, so a commit gets another try after ten minutes.
  if (commitLike.test(commit) && commit !== runs && Date.now() - (bad.get(commit) ?? 0) > 600_000) {
    const since = Date.now(), before = runs
    try {
      await get(commit)
      if (!(await live(commit))) { if (before) { await live(before) } else await stop(); throw new Error(before ? "It did not answer, so the version before is live again." : "It did not answer.") }
      use(commit)
      await $`sync`.nothrow().quiet()
      say(`${commit.slice(0, 9)} is live after ${((Date.now() - since) / 1000).toFixed(1)} s`)
      for (const old of versions().filter(d => d !== commit).slice(4)) rmSync(`${root}/${old}`, { recursive: true, force: true })
      // A new follower takes over. The one that calls it starts it from the live version.
      if (!same(me, `${root}/${commit}/deploy/follow.ts`) && process.env.ICHOR_RELEASES) { await stop(); process.exit(0) }
    } catch (e) { bad.set(commit, Date.now()); rmSync(`${root}/${commit}.part`, { recursive: true, force: true }); say(`${commit.slice(0, 9)} is not live: ${e instanceof Error ? e.message : e}`) }
  }
  await Bun.sleep(2_000)
}
