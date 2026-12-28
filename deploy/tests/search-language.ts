import assert from "node:assert/strict"
import { parseQuestSearch, readQuestFilters, type QuestFilters } from "../../src/search-language.ts"

const now = new Date(2025, 0, 8, 15, 30)
const range = { from: +new Date(2024, 11, 30), until: +new Date(2025, 0, 6) }
const all: QuestFilters = { owner: "mine", state: "delivered", range, screenshots: true }
function expectSearch(query: string, filters: QuestFilters, text = "") {
  assert.deepEqual(parseQuestSearch(query, now), { text, filters }, query)
  assert.deepEqual(readQuestFilters(filters), filters)
}

expectSearch("my delivered quests last week with screenshots", all)
expectSearch("  LAST  week\tMY QuEsT with screenshots   delivered ", all)
expectSearch("Café 42 my delivered quests last week with screenshots São #17", all, "Café 42 São #17")
expectSearch("my quests", { owner: "mine" })
expectSearch("others’ quests", { owner: "others" })
expectSearch("my notes about delivered quests", { state: "delivered" }, "my notes about")
expectSearch("quests delivered", { state: "delivered" })
expectSearch("working quest Q12", { state: "working" }, "Q12")
expectSearch("stopped quests", { state: "stopped" })
expectSearch("last week quests", { range })
expectSearch("quests with screenshots", { screenshots: true })
expectSearch("quests without screenshot", { screenshots: false })
assert.equal(+now, +new Date(2025, 0, 8, 15, 30))

for (const query of [
  "", "quest", "quests", "my", "delivered", "working", "screenshots", "last week",
  "my delivered messages last week with screenshots", "my notes about quests", "quests my team", "quest screenshot",
  "quest 42", "Q42", "#42", "42", "quest #42", "request delivered", "my questing",
  '"my delivered quests"', "'my quests'", "“working quests”", 'my quests "last week"',
  "pause my quests", "try again delivered quest", "/search my quests", ">my quests",
  "not delivered quests", "delivered or working quests", "my others quests", "quests stopped delivered",
  "quests with screenshots without screenshots", "quests last week last week",
]) assert.equal(parseQuestSearch(query, now), undefined, query)

// Local midnight to local midnight spans 167 or 169 hours at New York's clock changes.
for (const [date, start, end, hours] of [
  [new Date(2025, 2, 10), new Date(2025, 2, 3), new Date(2025, 2, 10), 167],
  [new Date(2025, 10, 9, 23, 59), new Date(2025, 9, 27), new Date(2025, 10, 3), 169],
] as const) {
  const actual = parseQuestSearch("quests last week", date)?.filters.range
  assert.ok(actual)
  assert.deepEqual(actual, { from: +start, until: +end })
  if (process.env.TZ === "America/New_York") assert.equal((actual.until - actual.from) / 3_600_000, hours)
}

for (const value of [
  null, undefined, false, 1, "mine", [], {}, new Date(), { owner: "user-42" },
  { ...all, userId: "someone" }, { ...all, project: "p" }, { ...all, unknown: true },
  { state: "done" }, { state: ["working"] }, { screenshots: 1 }, { screenshots: "false" },
  { owner: undefined }, { range: null }, { range: [] }, { range: { from: 0 } },
  { range: { ...range, id: "x" } }, { range: { from: 2, until: 1 } }, { range: { from: 1, until: 1 } },
]) assert.equal(readQuestFilters(value), undefined)
for (const invalid of [NaN, Infinity, -1, 0.5, Number.MAX_SAFE_INTEGER, "123", null, false]) {
  assert.equal(readQuestFilters({ range: { ...range, from: invalid } }), undefined)
  assert.equal(readQuestFilters({ range: { ...range, until: invalid } }), undefined)
}
console.log("Quest phrases, literal fallbacks, local calendar weeks and filter validation passed")
