/** bun run ship "what changed": checks, commits, pushes to main, and waits until it is live. */
import { $ } from "bun"

const began = Date.now(), words = process.argv.slice(2).join(" ")
if (!words) { console.error('bun run ship "what changed"'); process.exit(2) }
await $`bun run starts`
await $`git add -A`
if ((await $`git diff --cached --quiet`.nothrow()).exitCode) await $`git commit -q -m ${words}`
await $`git fetch -q origin main`
await $`git rebase -q origin/main`
await $`git push -q origin HEAD:main`
const commit = (await $`git rev-parse HEAD`.text()).trim(), live = process.env.ICHOR_URL ?? "https://ichor.mariogk.com"
console.log(`Pushed after ${((Date.now() - began) / 1000).toFixed(1)} s`)
if (live) for (;;) {
  const v = await fetch(`${live}/health`).then(r => r.json() as Promise<{ version: string }>).catch(() => undefined)
  if (v?.version === commit) { console.log(`Live after ${((Date.now() - began) / 1000).toFixed(1)} s`); break }
  if (Date.now() - began > 90_000) { console.error("Not live after 90 s. Look at: ssh beta container logs ichor-app"); process.exit(1) }
  await Bun.sleep(300)
}
