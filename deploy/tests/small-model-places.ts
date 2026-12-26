import { deepStrictEqual, equal, match } from "node:assert/strict"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ModelList } from "../../src/model-list.ts"
import type { Project, Quest } from "../../src/types.ts"
import { QuestModels } from "../../src/web/model-places.tsx"
import { mergeModels, type ModelsHook } from "../../src/web/models.tsx"

const key = "codex/gpt-6.3-astra"
const workspace = key + ":medium"
const override = key + ":high"
const list: ModelList = {
  at: 1,
  servers: [{ id: "gamma", at: 1, ok: true, more: 0 }],
  models: [{
    key, name: "Astra", maker: "OpenAI", levels: ["medium", "high"],
    servers: [{ id: "gamma", can: true }], star: false,
  }],
}
const catalog: ModelsHook = {
  list, ...mergeModels(list, undefined, list.at),
  loading: false, refreshing: false, error: "",
}
const project: Project = {
  id: "w-forge", name: "Forge", url: "https://github.com/acme/forge", branch: "main",
  rule: "any", servers: [], push: "ask",
  models: { god: workspace, leader: workspace, party: workspace, judge: workspace, helper: workspace },
}
const hidden = { leader: override, helper: override }
const small: Quest = {
  id: "q-small", n: 1, project: project.id, title: "Fix a label", goal: "Correct a typo",
  state: "working", round: 1, at: 1, small: true, own: { ...hidden, party: override },
}

function render(q: Quest, access: { owner?: boolean; locked?: boolean } = {}) {
  return renderToStaticMarkup(createElement(QuestModels, {
    q, project, catalog, defaultOpen: true, owner: true, ...access,
  }))
}

function checkRows(html: string, expected: string[], count: number) {
  const rows = html.split('class="mp-qm-row"').slice(1)
  deepStrictEqual(rows.map(row => {
    const tier = row.match(/data-tier="([^"]+)"/)?.[1]
    const name = row.match(/<b>([^<]+)<\/b>/)?.[1]
    return `${tier}=${name}`
  }), expected)
  const badges = Array.from(html.matchAll(/mp-qm-count">([^<]+)</g), m => m[1])
  deepStrictEqual(badges, count ? [`${count} own`] : [])
  equal(html.match(/mp-qm-reset/g)?.length ?? 0, count)
}

const roles = ["party=Builder", "judge=Angel"]
const html = render(small)
checkRows(html, roles, 1)
match(html, /aria-label="Builder model for this quest: Astra, high"/)
match(html, /aria-label="Angel model for this quest: Astra, medium"/)
checkRows(render({ ...small, own: hidden }), roles, 0)
checkRows(render({ ...small, own: { ...small.own, judge: override } }), roles, 2)

const ordinary = { ...small, small: undefined }
const planned: Quest = { ...ordinary, plan: { summary: "Ready", tests: [], risks: [], assumed: [] } }
const afterPlan = ["party=Party", "judge=Angel", "helper=Helpers"]
const beforePlan = ["leader=Leader", ...afterPlan]
checkRows(render(ordinary), beforePlan, 3)
checkRows(render({ ...planned, state: "planning" }), beforePlan, 3)
checkRows(render(planned), afterPlan, 2)

equal(render(small, { owner: false }), "")
equal(render(small, { locked: true }), "")
equal(render({ ...small, state: "delivered", ended: 2 }), "")
equal(render({ ...small, state: "stopped", ended: 2 }), "")
console.log("Small quests show only Builder and Angel, count visible choices and restore ordinary roles when enlarged. Access checks passed.")
