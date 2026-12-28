import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const dir = resolve(import.meta.dir, "../../docs/product")
const read = (path: string) => readFileSync(resolve(dir, path), "utf8")

function section(page: string, heading: string) {
  const body = read(page)
  const marker = "\n" + heading + "\n"
  const start = body.indexOf(marker)
  assert.ok(start >= 0, `${page} needs ${heading}`)
  const rest = body.slice(start + marker.length)
  const end = rest.search(heading.startsWith("### ") ? /^#{1,3} /m : /^## /m)
  return end < 0 ? rest : rest.slice(0, end)
}

function links(body: string, ...paths: string[]) {
  for (const path of paths) {
    assert.ok(body.includes(`](${path})`), `Missing link to ${path}`)
    const [file, anchor] = path.split("#")
    const target = read(file || "quests.md")
    assert.ok(target.trim(), `Empty target ${path}`)
    if (anchor) {
      const headings = target.split("\n").filter(line => /^#+ /.test(line))
      assert.ok(headings.some(line => line.replace(/^#+ /, "").toLowerCase().replaceAll(" ", "-") === anchor),
        `Missing heading for ${path}`)
    }
  }
}

const access = section("access.md", "## Private quest watches")
assert.match(access, /Watch.*someone else requested.*Unwatch/i)
assert.match(access, /only the global owner.*deadline/i)
assert.match(access, /shared history.*current access.*removal.*ends the watch/i)
links(access, "../../src/quest-watch.ts", "../../src/orders/quest-watch.ts", "../../deploy/tests/quest-watch.ts")

const quest = section("quests.md", "## Watch a quest")
assert.match(quest, /Watch.*someone else requested.*Unwatch/i)
assert.match(quest, /new .*milestones.*Angel.*delivery.*earlier history/i)
assert.match(quest, /global owner.*deadline.*local date and time.*edit.*clear/i)
assert.match(quest, /on time to late.*once.*same slip.*new slip.*prerequisite/i)
assert.match(quest, /previous estimate.*revised estimate.*retry.*cannot explain.*private first estimate/i)
assert.match(section("quests.md", "### First and current estimates"), /private evidence, separate from the changing forecast/)
links(quest, "access.md#private-quest-watches", "recovery.md#quest-watch-alerts", "#first-and-current-estimates",
  "../../src/quest-deadline.ts", "../../src/quest-watch-push.ts", "../../deploy/tests/quest-watch.ts",
  "../../src/status/eta.ts", "../../deploy/tests/quest-deadline.ts", "../../deploy/tests/quest-watch-handbook.ts")

const alerts = section("recovery.md", "### Quest watch alerts")
assert.match(alerts, /each device.*Web Push.*delivery alerts.*quiet hours/i)
assert.match(alerts, /retries.*one alert per milestone.*duplicate.*reconnects/i)
assert.match(alerts, /Unwatch.*queued.*losing.*access.*ends the watch.*checks access.*before sending/i)
links(alerts, "quests.md#watch-a-quest", "access.md#private-quest-watches", "../../src/quest-watch-push.ts",
  "../../src/push.ts", "../../deploy/tests/quest-watch-push.ts")
assert.match(read("recovery.md"), /Try again.*src\/engine\/again\.ts/)
assert.match(read("delivery.md"), /Take it back/)
assert.ok(read("reference.md").includes("| `quest.watch` | member | quest | `id`, `watching` |"))

console.log("Quest watches, deadlines, estimate changes, alert recovery and access links checked.")
