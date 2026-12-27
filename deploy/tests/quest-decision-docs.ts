import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const handbook = resolve(import.meta.dir, "../../docs/product")

function check(page: string, heading: string, topics: RegExp[], sources: string[], fixtures: string[]) {
  const guide = readFileSync(resolve(handbook, page), "utf8")
  const section = guide.split(heading + "\n")[1]?.split(/\n##+ /)[0]
  assert.ok(section, `${page} needs ${heading}`)
  for (const topic of topics) assert.match(section, topic, `${page} must explain ${topic}`)
  for (const file of [...sources.map(name => `src/${name}.ts`), ...fixtures.map(name => `deploy/tests/quest-decision-${name}.ts`)]) {
    const href = `../../${file}`
    assert.ok(section.includes(`](${href})`), `${page} must link ${file}`)
    assert.ok(readFileSync(resolve(handbook, href), "utf8").trim(), `Empty link target: ${file}`)
  }
}

check("quests.md", "### Who made a decision", [
  /Details/, /display name/, /global owner.*project Owner.*Member/, /server time/, /verified evidence/,
  /Reject quest.*Stop/, /Requesting changes/, /verified conversation/, /autonomous/,
], ["quest-decision", "engine/orders", "god/apply-quests", "quest-timeline"], ["record", "chat", "timeline", "page"])

check("delivery.md", "## Release", [
  /manual release approval/, /Automatic publication.*no human release approval/, /repository update/, /verified deployment/,
], ["orders/quest", "engine/live"], ["orders", "recovery"])

check("recovery.md", "### Check a recovery decision", [
  /reconnect/, /restart/, /conflicting/, /stale confirmations/, /Automatic retries/, /checked commit/,
  /sensitive replies/, /Permanent deletion.*no separate decision record/,
], ["engine/again", "engine/no-verdict", "member", "engine/delete"], ["orders", "recovery", "visibility"])
