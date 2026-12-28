import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { resolve } from "node:path"

const handbook = resolve(import.meta.dir, "../../docs/product")
const journal = ["src/decision-journal.ts", "deploy/tests/decision-journal.ts"]
const search = ["src/web/game/search.tsx", "deploy/tests/decision-journal-page.ts"]

function check(page: string, heading: string, topics: RegExp[], files: string[]) {
  const guide = readFileSync(resolve(handbook, page), "utf8")
  const section = guide.split(heading + "\n")[1]?.split(/\n##+ /)[0]
  assert.ok(section, `${page} needs ${heading}`)
  for (const topic of [/Search → Decisions/, ...topics]) {
    assert.match(section, topic, `${page} must cover ${topic} in ${heading}`)
  }
  for (const file of files) {
    const href = `../../${file}`
    assert.ok(section.includes(`](${href})`), `${page} must link ${file}`)
    assert.ok(readFileSync(resolve(handbook, href), "utf8").trim(), `Empty target: ${file}`)
  }
}

check("navigation.md", "## Find a past decision", [
  /words.*topic/, /current workspace.*All Gods/, /link.*open the affected work/,
  /recovery\.md#read-a-past-decision/, /access\.md#decision-visibility/,
], [...journal, ...search])

check("recovery.md", "### Read a past decision", [
  /verified answer.*who answered.*server accepted/, /correction.*own acceptance time/,
  /Automatic answers.*God/, /older answer.*unknown/, /reason.*unavailable.*record/,
  /read-only/, /draft.*original question.*#work-needs-a-person/,
], journal)

check("access.md", "### Decision visibility", [
  /current permissions.*workspace/, /Hidden questions and answers cannot produce matches/,
  /Masked answer text cannot match.*results or snippets/, /revocation/,
  /checks access again at the destination/,
], [...journal, ...search])
