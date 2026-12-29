/**
 * Runs Ichor and puts every commit of main live: gets it, tries that it starts, switches to it, and goes back when it does not answer.
 * Nothing is built. The old version runs until the new one is checked, so the pause is only the restart.
 * What storage has not taken yet exists only in the old version, so a deployment waits until that is saved (`src/leave.ts`).
 */
import { $ } from "bun"
import { existsSync, mkdirSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs"
import { resolve } from "node:path"
import type { LeaveAnswer, LeaveQuestion } from "../src/leave.ts"

const repo = process.env.ICHOR_REPO ?? "https://github.com/MarioGK/Ichor", branch = process.env.ICHOR_BRANCH ?? "main"
const root = resolve(process.env.ICHOR_RELEASES ?? `${process.env.HOME}/.local/share/ichor-releases`), port = process.env.ICHOR_PORT ?? "4100"
const mirror = `${root}/repo.git`, depsRoot = `${root}/deps`, cacheDir = `${root}/cache`
const againMs = 600_000, soonMs = Number(process.env.ICHOR_FOLLOW_SOON_MS ?? 60_000)
/** Minimum run time before the next version restarts Ichor (0 = deploy immediately). */
const gapMs = Number(process.env.ICHOR_FOLLOW_GAP_MS ?? 0)
const commitLike = /^[0-9a-f]{40,64}$/
// The directory that launched this follower ages out of the retained releases.
// Compare with what actually started, even after cleanup has removed that file.
const runningSource = readFileSync(import.meta.path, "utf8")
await $`mkdir -p ${root}`
const say = (text: string) => console.log(`${new Date().toISOString()} ${text}`)
const current = () => { try { return readlinkSync(`${root}/current`) } catch { return "" } }
function use(commit: string) { rmSync(`${root}/next`, { force: true }); symlinkSync(commit, `${root}/next`); renameSync(`${root}/next`, `${root}/current`) }
const sameFollower = (path: string) => { try { return readFileSync(path, "utf8") === runningSource } catch { return false } }
const lockHash = (dir: string) => { try { return new Bun.CryptoHasher("sha256").update(readFileSync(`${dir}/bun.lock`)).digest("hex") } catch { return "" } }
function pruneDeps(keep: Set<string>) {
  if (!existsSync(depsRoot)) return
  const entries = readdirSync(depsRoot)
  for (const name of entries) {
    if (name.startsWith(".tmp-")) rmSync(`${depsRoot}/${name}`, { recursive: true, force: true })
  }
  const hashes = entries.filter(d => /^[0-9a-f]{64}$/.test(d) && !keep.has(d)).sort((a, b) => statSync(`${depsRoot}/${b}`).mtimeMs - statSync(`${depsRoot}/${a}`).mtimeMs)
  const room = Math.max(0, 4 - keep.size)
  for (const old of hashes.slice(room)) rmSync(`${depsRoot}/${old}`, { recursive: true, force: true })
}

/** What runs reads these from no version: tests, texts and tools for people. All else needs a restart. */
const QUIET = /^(?:docs\/|[^/]+\.md$|deploy\/(?!follow\.ts$|boot\.sh$|Containerfile$|rent\/))/
/** True when the version that runs and this one differ only in what does not run. */
async function quiet(from: string, to: string) {
  const files = async (c: string) => {
    const out = existsSync(`${root}/${c}/.git`)
      ? await $`git -C ${root}/${c} ls-tree -r HEAD`.quiet().text()
      : await $`git -C ${mirror} ls-tree -r ${c}`.quiet().text()
    return new Map(out.split("\n").filter(Boolean).map(l => [l.slice(l.indexOf("\t") + 1), l.slice(0, l.indexOf("\t"))] as const))
  }
  try {
    const [a, b] = [await files(from), await files(to)]
    return a.size > 0 && b.size > 0 && [...new Set([...a.keys(), ...b.keys()])].every(f => a.get(f) === b.get(f) || QUIET.test(f))
  } catch { return false }
}
/** The folder that the running Ichor was started from. It stays while it runs, also when a quiet version came after it. */
let from = ""
let app: Bun.Subprocess | undefined, runs = "", ending = false, startedAt = 0, quick = 0
/** A power cut right after a version was written leaves its files empty, and an empty program ends at once and without an error. */
const whole = (commit: string) => ["src/main.ts", "src/web/index.html", "deploy/follow.ts", "package.json"].every(f => { try { return statSync(`${root}/${commit}/${f}`).size > 0 } catch { return false } })
/** The newest other version that is whole. */
const lastGood = (not: string) => readdirSync(root).filter(d => commitLike.test(d) && d !== not && whole(d)).sort((a, b) => statSync(`${root}/${b}`).ctimeMs - statSync(`${root}/${a}`).ctimeMs)[0]
// Probe only our own child. An intentional container stop takes the follower down too.
const healthMs = Math.max(400, Number(process.env.ICHOR_FOLLOW_HEALTH_MS) || 10_000)
let nextProbe = 0, failures = 0, answered = false
async function look() {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(Math.min(3000, healthMs)) })
    return response.ok ? await response.json() as { version: string; store?: { ok?: boolean } } : undefined
  } catch { return undefined }
}
const health = async () => (await look())?.version
/** Recheck a slow handoff. A timer alone cannot establish that writes have reached storage. */
const leaveMs = Math.max(100, Number(process.env.ICHOR_FOLLOW_LEAVE_MS) || 300_000), askMs = 3_000
let canAsk = false, hear: ((answer: LeaveAnswer) => void) | undefined, saidAt = 0
function start(commit: string) {
  runs = from = commit
  startedAt = Date.now()
  nextProbe = startedAt + healthMs
  failures = 0
  answered = canAsk = false
  const child: Bun.Subprocess = app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: `${root}/${commit}`, env: { ...process.env, ICHOR_VERSION: commit, ICHOR_CACHE: cacheDir, ICHOR_FOLLOWED: "1" }, stdout: "inherit", stderr: "inherit",
    ipc(m: LeaveAnswer | { canLeave: true }) {
      if (child !== app || !m || typeof m !== "object") return
      if ("canLeave" in m) canAsk = true
      else hear?.(m)
    },
  })
}
async function stop() {
  const old = app
  app = undefined
  if (!old) return
  old.kill("SIGTERM")
  if (!(await Promise.race([old.exited.then(() => true), Bun.sleep(12_000)]))) { old.kill("SIGKILL"); await old.exited }
}
function ask(old: Bun.Subprocess) {
  const until = Date.now() + askMs
  return new Promise<LeaveAnswer | undefined>(done => {
    // Retain one listener, even if a conflict holds this process for hours.
    const receive = (answer: LeaveAnswer) => { if (answer.until === until && Date.now() < until) finish(answer) }
    const finish = (answer?: LeaveAnswer) => {
      clearTimeout(timer)
      if (hear === receive) hear = undefined
      done(answer)
    }
    const timer = setTimeout(() => finish(), askMs + 200)
    hear = receive
    try { old.send({ leave: until } satisfies LeaveQuestion) } catch { finish() }
  })
}
/**
 * True when the version that runs has gone, or may be stopped, without losing a write. Only an automatic change asks. One that has
 * ended or never answered holds nothing up, and one that has fallen silent is left to the health checks.
 */
async function leaves(next: string) {
  const old = app
  if (!old || old.exitCode !== null || old.signalCode) return !ending
  let why = "it does not say whether its writes are saved"
  if (canAsk) {
    const answer = await ask(old)
    if (answer?.leaving === true) {
      // It stays our child until it has ended, so that a stop of the container still reaches it.
      let missed = 0, wake: (() => void) | undefined
      void old.exited.then(() => wake?.())
      while (!ending && app === old && old.exitCode === null && !old.signalCode) {
        const wait = missed ? healthMs : leaveMs
        const ended = await new Promise<boolean>(resolve => {
          const timer = setTimeout(() => resolve(false), wait)
          wake = () => { clearTimeout(timer); resolve(true) }
        })
        wake = undefined
        if (ended || ending || app !== old) break
        const check = await ask(old)
        if (!check) {
          if (++missed < 3) continue
          say(`${runs.slice(0, 9)} stopped answering during shutdown. Restarting Ichor.`)
          break
        }
        if (check.pending === 0) break
        missed = 0
        if (Date.now() - saidAt >= 60_000) {
          saidAt = Date.now()
          say(`${next} waits for ${runs.slice(0, 9)}: ${check.pending} unsaved writes, oldest ${Math.round(check.oldestMs / 1000)} s.`)
        }
      }
      return !ending
    }
    if (answer) why = `${answer.pending} unsaved ${answer.pending === 1 ? "write" : "writes"}, oldest ${Math.round(answer.oldestMs / 1000)} s`
  } else {
    // A version from before this question. Its health says whether a write has failed.
    const seen = await look()
    if (seen ? seen.store?.ok !== false : !answered) return !ending
    if (seen) why = "storage has not taken its writes"
  }
  if (!ending && Date.now() - saidAt >= 60_000) { saidAt = Date.now(); say(`${next} waits for ${runs.slice(0, 9)}: ${why}.`) }
  return false
}
async function live(commit: string) {
  await stop()
  start(commit)
  for (const end = Date.now() + 45_000; Date.now() < end && app?.exitCode === null; await Bun.sleep(25))
    if (await health() === commit) { answered = true; return true }
  return false
}
async function checkout(commit: string, part: string) {
  if (commit.length === 40) {
    try {
      const origin = existsSync(mirror) ? (await $`git -C ${mirror} remote get-url origin`.nothrow().quiet().text()).trim() : ""
      if (origin && origin !== repo) rmSync(mirror, { recursive: true, force: true })
      if (!existsSync(mirror)) await $`git clone --bare -q ${repo} ${mirror}`
      if ((await $`git -C ${mirror} cat-file -e ${commit}^{commit}`.nothrow().quiet()).exitCode !== 0) {
        if ((await $`git -C ${mirror} fetch -q origin ${commit}`.nothrow().quiet()).exitCode !== 0) {
          await $`git -C ${mirror} fetch -q origin ${branch}`
        }
      }
      mkdirSync(part, { recursive: true })
      await $`git -C ${mirror} archive ${commit} | tar -x -C ${part}`
      return
    } catch {
      rmSync(part, { recursive: true, force: true })
    }
  }
  await $`git init -q --object-format=${commit.length === 64 ? "sha256" : "sha1"} ${part} && git -C ${part} fetch -q --depth 1 ${repo} ${commit} && git -C ${part} checkout -q FETCH_HEAD`
}
async function installDeps(part: string, env: Record<string, string>) {
  const hash = lockHash(part)
  if (!hash) {
    await $`${process.execPath} install --frozen-lockfile --silent`.cwd(part).env(env)
    return
  }
  const depDir = `${depsRoot}/${hash}`, depModules = `${depDir}/node_modules`
  if (existsSync(depModules) && statSync(depModules).isDirectory()) {
    try { const now = new Date(); utimesSync(depDir, now, now) } catch {}
    rmSync(`${part}/node_modules`, { recursive: true, force: true })
    symlinkSync(depModules, `${part}/node_modules`)
    return
  }
  await $`${process.execPath} install --frozen-lockfile --silent`.cwd(part).env(env)
  if (existsSync(`${part}/node_modules`)) {
    mkdirSync(depDir, { recursive: true })
    const tmpModules = `${depsRoot}/.tmp-${hash}-${process.pid}-${Date.now()}`
    try {
      renameSync(`${part}/node_modules`, tmpModules)
      try {
        renameSync(tmpModules, depModules)
      } catch {
        rmSync(tmpModules, { recursive: true, force: true })
      }
      try { const now = new Date(); utimesSync(depDir, now, now) } catch {}
      symlinkSync(depModules, `${part}/node_modules`)
    } catch {
      rmSync(tmpModules, { recursive: true, force: true })
    }
  }
}
async function get(commit: string) {
  const dir = `${root}/${commit}`, part = `${dir}.part`
  if (existsSync(dir) && whole(commit)) return
  rmSync(dir, { recursive: true, force: true })
  rmSync(part, { recursive: true, force: true })
  await checkout(commit, part)
  // It starts beside the live version, with an empty home, and must not see the secrets. All other tests run elsewhere and hold up nobody.
  const env = { PATH: process.env.PATH!, HOME: process.env.HOME!, TMPDIR: "/tmp", ICHOR_CACHE: cacheDir, ICHOR_VERSION: commit }
  await installDeps(part, env)
  if (existsSync(`${part}/src/bundle.ts`)) {
    if ((await $`${process.execPath} src/bundle.ts`.cwd(part).env(env).nothrow()).exitCode !== 0) throw new NoStart("It does not bundle.")
  }
  if ((await $`${process.execPath} deploy/starts.ts`.cwd(part).env(env).nothrow()).exitCode !== 0) throw new NoStart("It does not start.")
  renameSync(part, dir)
}

for (const s of ["SIGTERM", "SIGINT"] as const) process.on(s, async () => { ending = true; await stop(); process.exit(0) })
const saved = current(), first = saved && whole(saved) ? saved : lastGood(saved)
if (first) {
  if (first !== saved) { say(`${saved.slice(0, 9)} is not whole, so ${first.slice(0, 9)} runs`); use(first) }
  start(first); say(`${first.slice(0, 9)} runs`)
}

/**
 * GitHub tells Ichor when main has moved, and Ichor writes the commit into this file (`src/moved.ts`). Once that has worked, GitHub is asked
 * only once a minute, to be sure. When main moved and nobody told, it is asked every two seconds again, until something is told.
 */
const told = () => { try { return readFileSync(`${root}/moved`, "utf8").trim() } catch { return "" } }
const OFTEN_MS = 1_000, SELDOM_MS = Number(process.env.ICHOR_SELDOM_MS ?? 60_000)
let heard = told(), hears = false, looked = 0, newest = "", soon = 0
const bad = new Map<string, number>()
/** A new follower takes over. The one that calls it starts it from the live version. That stops Ichor too, so it also waits for the writes. */
let handover = false, nextHandover = 0
async function handOver() {
  nextHandover = Date.now() + OFTEN_MS
  handover = !!process.env.ICHOR_RELEASES && !sameFollower(`${root}/${current()}/deploy/follow.ts`)
  if (handover && await leaves("The new follower")) { await stop(); process.exit(0) }
}
/** A version that does not start is written down for the Ichor that runs on: after the second time it takes the change back. */
class NoStart extends Error {}
function failed(commit: string) {
  const file = `${root}/failed.json`
  let times = 0
  try { const f = JSON.parse(readFileSync(file, "utf8")) as { commit: string; times: number }; if (f.commit === commit) times = f.times } catch {}
  writeFileSync(file, JSON.stringify({ commit, times: times + 1, at: Date.now() }))
  return times + 1
}
for (;; await Bun.sleep(50)) {
  if (app && app.exitCode !== null && !ending) {
    quick = Date.now() - startedAt < 30_000 ? quick + 1 : 0
    const back = quick >= 3 ? lastGood(runs) : undefined
    if (back) { say(`${runs.slice(0, 9)} ended three times at once, so ${back.slice(0, 9)} runs again.`); bad.set(runs, Date.now()); rmSync(`${root}/${runs}`, { recursive: true, force: true }); use(back); quick = 0; start(back) }
    else { say(`Ichor ended with ${app.exitCode}. It starts again.`); await Bun.sleep(1_000); start(runs) }
  }
  if (app && !ending && Date.now() >= nextProbe) {
    nextProbe = Date.now() + healthMs
    if (await health()) {
      failures = 0
      answered = true
    } else if ((answered || Date.now() - startedAt > 45_000) && ++failures >= 3 && !ending) {
      say(`${runs.slice(0, 9)} missed three local health checks. Restarting Ichor.`)
      await stop()
      if (!ending) start(runs)
      continue
    }
  }
  if (handover && !ending && Date.now() >= nextHandover) await handOver()
  const word = told(), news = word !== heard
  // GitHub may need a moment until it also shows what it has told.
  if (news) { heard = word; hears = true; soon = Date.now() + 20_000 }
  // A version that did not start gets its second try as soon as before.
  const often = !hears || !newest || newest !== runs || (Date.now() < soon && newest !== heard)
  if (!news && Date.now() - looked < (often ? OFTEN_MS : SELDOM_MS)) continue
  looked = Date.now()
  const commit = (await $`git ls-remote ${repo} ${`refs/heads/${branch}`}`.nothrow().quiet().text()).split("\t")[0] ?? ""
  if (newest && commit && commit !== newest && commit !== heard && told() === heard) hears = false
  newest = commit
  // Something outside can be the reason, so a commit gets another try after ten minutes.
  if (commitLike.test(commit) && commit !== runs && Date.now() - (bad.get(commit) ?? 0) > againMs) {
    const began = Date.now(), before = runs
    try {
      await get(commit)
      const still = app?.exitCode === null && !!from && await quiet(from, commit)
      if (!still && app?.exitCode === null && Date.now() - startedAt < gapMs) continue
      if (still) {
        // Ichor says this version from now on, and goes on without a pause.
        writeFileSync(`${root}/same.new`, `${from} ${commit}`); renameSync(`${root}/same.new`, `${root}/same`)
        runs = commit
      } else if (!(await leaves(commit.slice(0, 9)))) continue
      else if (!(await live(commit))) { if (before) { await live(before) } else await stop(); throw new NoStart(before ? "It did not answer, so the version before is live again." : "It did not answer.") }
      use(commit)
      say(`${commit.slice(0, 9)} is live after ${((Date.now() - began) / 1000).toFixed(1)} s`)
      const kept = readdirSync(root).filter(d => commitLike.test(d))
      for (const old of kept.filter(d => d !== commit && d !== from).sort((a, b) => statSync(`${root}/${b}`).ctimeMs - statSync(`${root}/${a}`).ctimeMs).slice(4)) rmSync(`${root}/${old}`, { recursive: true, force: true })
      const keepDeps = new Set<string>()
      for (const c of [commit, from]) { const h = c ? lockHash(`${root}/${c}`) : ""; if (h) keepDeps.add(h) }
      pruneDeps(keepDeps)
      await handOver()
    } catch (e) {
      // The second try comes soon: only then is it sure that the version itself is the reason.
      bad.set(commit, e instanceof NoStart && failed(commit) < 2 ? Date.now() - againMs + soonMs : Date.now()); rmSync(`${root}/${commit}.part`, { recursive: true, force: true }); say(`${commit.slice(0, 9)} is not live: ${e instanceof Error ? e.message : e}`)
    }
    // While Ichor was away nobody could tell it anything.
    looked = 0
  }
}
