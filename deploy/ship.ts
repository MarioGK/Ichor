/** bun run ship "what changed": checks, commits, pushes to main, and waits until it is live. */
import { $ } from "bun"
import { resolve } from "node:path"
import { checkedCommit } from "./ship-check.ts"

process.chdir(resolve(import.meta.dir, ".."))

const began = Date.now(), words = process.argv.slice(2).join(" ")
if (!words) { console.error('bun run ship "what changed"'); process.exit(2) }
await $`bun run starts`
await $`git add -A`
const diff = await $`git diff --cached --quiet`.nothrow()
if (diff.exitCode !== 0 && diff.exitCode !== 1) throw new Error("Could not inspect staged changes")
if (diff.exitCode === 1) await $`git commit -q -m ${words}`
await $`git fetch -q origin main`
await $`git rebase -q origin/main`
const commit = await checkedCommit()
await $`git push -q origin ${commit}:refs/heads/main`
const pushed = Date.now(), live = process.env.ICHOR_URL ?? "https://ichor.mariogk.com"
console.log(`Pushed after ${((Date.now() - began) / 1000).toFixed(1)} s`)
if (live) for (;;) {
  const v = await fetch(`${live}/health`).then(r => r.json() as Promise<{ version: string }>).catch(() => undefined)
  if (v?.version === commit) { console.log(`Live after ${((Date.now() - began) / 1000).toFixed(1)} s`); break }
  if (Date.now() - pushed > 90_000) { console.error("Not live after 90 s. Look at: ssh beta container logs ichor-app"); process.exit(1) }
  await Bun.sleep(300)
}
