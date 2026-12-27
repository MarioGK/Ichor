import assert from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Model, ModelList, ModelServer } from "../../src/model-list.ts"
import { BALANCED, changes, FLASH_ANGEL, sets } from "../../src/model-sets.ts"
import type { Project, Settings } from "../../src/types.ts"
import { ModelSettings } from "../../src/web/model-settings.tsx"
import { formatUntil, mergeModels } from "../../src/web/models.tsx"

const now = Date.now()
const hour = 3_600_000
const until = now + hour
const expired = now - hour
const key = "codex/gpt-6.3-astra"
const beta = { id: "beta-gods", can: true }
const free = { id: "delta", can: true }
const limited = { id: "gamma", can: true, until }
const reset = { id: "epsilon", can: true, until: expired }
const p: Project = {
  id: "forge", name: "Forge", url: "https://example.invalid/forge.git",
  branch: "main", rule: "any", servers: [], push: "ask",
  models: { ...BALANCED, god: `${key}:low` },
}

function model(key: string, name: string, servers: ModelServer[] = [beta, free]): Model {
  return { key, name, servers, maker: "", levels: ["low", "medium", "high"], star: false }
}

function preview(servers: ModelServer[], limits: Settings["limits"] = []) {
  const list: ModelList = {
    at: now - 2 * hour, servers: [],
    models: [
      model(key, "GPT-6.3 Astra", servers),
      model("claudeAgent/claude-opus-5-6", "Claude Opus 5.6"),
      model(FLASH_ANGEL, "DeepSeek V4.1 Flash"),
    ],
  }
  // Merge before the resets, then render the same catalog after time has passed.
  const merged = mergeModels(list, {
    id: "main", limits,
    rent: { on: false, day_usd: 0, month_usd: 0, cpu: 2, memory_gb: 4, disk_gb: 40, idle_min: 30, delete_days: 7 },
  }, list.at)
  const saving = sets(merged.models).find(s => s.id === "saving")!
  const diff = changes(p.models, saving)
  assert.equal(diff.find(d => d.tier === "god")?.to, `${key}:low`)
  assert.equal(diff.find(d => d.tier === "god")?.same, true)
  assert.equal(diff.find(d => d.tier === "leader")?.to, `${key}:medium`)
  const catalog = { ...merged, list, loading: false, refreshing: false, error: "" }
  const html = renderToStaticMarkup(createElement(ModelSettings, { p, catalog, initialPreview: "saving" }))
  const content = html.match(/<ul class="ms-diff">([\s\S]*?)<\/ul>/)?.[1] ?? ""
  return [...content.matchAll(/<li>([\s\S]*?)<\/li>/g)].map(m => m[1]!.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim())
}

const full = preview([beta, free], [{ model: `${key}:high`, until }])
const notice = formatUntil(until, now).replace(/\s+/g, " ")
assert.ok(full[0]?.includes(notice), "Saving must show the active reset beside God")
assert.ok(full[1]?.includes(notice), "Saving must show the active reset beside Leader")
assert.equal(full[0], `God GPT-6.3 Astra, low ${notice} Then Claude Opus 5.6, low`)
assert.match(full[1]!, /^Leader .*→ GPT-6\.3 Astra, medium/)
assert.match(full[1]!, /Then Claude Opus 5\.6, medium$/)
assert.match(full[4]!, /^Helpers .* — stays the same$/)
assert.deepEqual(full.map(row => row.split(" ")[0]), ["God", "Leader", "Party", "Angel", "Helpers"])
assert.equal(full.filter(row => row.includes("At its limit")).length, 2)

for (const servers of [
  [reset, limited, beta, free],
  [limited, reset, beta, free],
  [reset, limited, { ...beta, until: expired }], // All limited when merged, only gamma when rendered.
]) {
  const rows = preview(servers)
  assert.equal(rows.length, 5)
  for (const row of rows.slice(0, 2)) {
    assert.ok(row.includes(notice.replace("At its limit", "At its limit on gamma")), row)
    assert.doesNotMatch(row, /epsilon|delta|beta-gods|At its limit until/)
  }
}
for (const rows of [
  preview([beta, free]),
  preview([beta, free], [{ model: "antigravity/gpt-6.3-astra:high", until }]),
  preview([beta, free], [{ model: `${key}:high`, until: expired }]),
  preview([beta, reset, free]),
]) {
  assert.equal(rows.length, 5)
  assert.doesNotMatch(rows.join(" "), /At its limit/)
}
console.log("Saving shows full and partial resets for God and Leader and omits free and expired limits")
