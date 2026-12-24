/** Puts every commit of main live: gets it, checks it, switches to it, and goes back when it does not answer. */
import { $ } from "bun"
import { existsSync, readdirSync, readlinkSync, renameSync, rmSync, statSync, symlinkSync } from "node:fs"

const repo = process.env.ICHOR_REPO ?? "https://github.com/MarioGK/Ichor", root = `${process.env.HOME}/.local/share/ichor-releases`, health = `${process.env.ICHOR_URL}/health`
await $`mkdir -p ${root}`
const now = () => { try { return readlinkSync(`${root}/current`) } catch { return "" } }
function use(commit: string) { rmSync(`${root}/next`, { force: true }); symlinkSync(commit, `${root}/next`); renameSync(`${root}/next`, `${root}/current`) }
async function live(commit: string) {
  await $`printf 'ICHOR_VERSION=%s\n' ${commit} > ${root}/version.env`
  await $`systemctl --user restart ichor`
  for (let i = 0; i < 100; i++) { if ((await fetch(health).then(r => r.json() as Promise<{ version: string }>, () => undefined))?.version === commit) return true; await Bun.sleep(100) }
  return false
}

let bad = ""
for (;;) {
  const commit = (await $`git ls-remote ${repo} refs/heads/main`.nothrow().quiet().text()).split("\t")[0] ?? ""
  if (/^[0-9a-f]{40,64}$/.test(commit) && commit !== now() && commit !== bad) {
    const began = Date.now(), dir = `${root}/${commit}`, before = now()
    try {
      if (!existsSync(dir)) {
        await $`git clone -q --depth 1 --branch main ${repo} ${dir}.part`
        const got = (await $`git -C ${dir}.part rev-parse HEAD`.text()).trim()
        if (got !== commit) { rmSync(`${dir}.part`, { recursive: true, force: true }); continue }
        await $`cd ${dir}.part && bun install --frozen-lockfile --silent && bun run check`
        renameSync(`${dir}.part`, dir)
      }
      use(commit)
      if (!(await live(commit))) { if (before) { use(before); await live(before) } throw new Error("It did not answer, so the version before is live again.") }
      console.log(`${commit.slice(0, 9)} is live after ${((Date.now() - began) / 1000).toFixed(1)} s`)
      for (const old of readdirSync(root).filter(d => /^[0-9a-f]{40,64}$/.test(d) && d !== commit).sort((a, b) => statSync(`${root}/${b}`).ctimeMs - statSync(`${root}/${a}`).ctimeMs).slice(4)) rmSync(`${root}/${old}`, { recursive: true, force: true })
      // The next round runs with the follower of the new version.
      process.exit(0)
    } catch (e) { bad = commit; rmSync(`${dir}.part`, { recursive: true, force: true }); console.error(`${commit.slice(0, 9)} is not live: ${e instanceof Error ? e.message : e}`) }
  }
  await Bun.sleep(2000)
}
