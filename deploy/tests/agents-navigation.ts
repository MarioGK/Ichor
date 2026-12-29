/** Targeted regression checks for Agents overview Back/Escape navigation and live-update filtering. */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Quest, Server, Task } from "../../src/types.ts"
import {
  AgentsOverview,
  questsAffectOverview,
  serversAffectOverview,
  tasksAffectOverview,
} from "../../src/web/game/agents-overview.tsx"
import { useLiveStore } from "../../src/web/live.ts"
import { parseRoute } from "../../src/web/routes.ts"
import { escapeTarget } from "../../src/web/workspace-view.ts"

const now = Date.UTC(2026, 11, 28, 12, 0, 0)
const run = { thread: "t1", link: "", server: "delta", model: "gemini-helium", started: now - 5_000 }

// 1. Task change filtering
{
  const baseTask: Task = {
    id: "task-1", quest: "q1", n: 1, title: "Old title", brief: "Old brief",
    after: [], tries: 1, state: "running", role: "builder", run,
  }
  const t2: Task = { ...baseTask, id: "task-2", n: 2 }

  assert.equal(tasksAffectOverview([baseTask], [baseTask]), false)
  assert.equal(tasksAffectOverview([baseTask], [{ ...baseTask, title: "New title", brief: "New brief", tries: 2 }]), false,
    "Unrelated task title/brief/tries edits must not refetch overview")
  assert.equal(tasksAffectOverview([baseTask, t2], [t2, baseTask]), false,
    "Reordering identical tasks must not refetch overview")
  assert.equal(tasksAffectOverview([baseTask], [{ ...baseTask, state: "done" }]), true)
  assert.equal(tasksAffectOverview([baseTask], [{ ...baseTask, role: "scout" }]), true)
  assert.equal(tasksAffectOverview([baseTask], [{ ...baseTask, run: { ...run, ended: now } }]), true)
  assert.equal(tasksAffectOverview([baseTask], [{ ...baseTask, run: { ...run, model: "other" } }]), true)
  assert.equal(tasksAffectOverview([baseTask], [{ ...baseTask, check: { ...run, thread: "chk-1" } }]), true)
  assert.equal(tasksAffectOverview([baseTask], []), true)
}

// 2. Quest change filtering
{
  const baseQuest: Quest = {
    id: "q1", project: "harbor", n: 1, title: "Old", goal: "Old goal",
    state: "working", round: 1, at: now - 10_000,
    agents: [{ thread: "t1", role: "builder", n: 1, server: "delta", model: "gemini-helium", state: "running", started: now - 5_000 }],
    events: [{ what: "posted", at: now - 1_000 }],
  }
  const q2: Quest = { ...baseQuest, id: "q2", n: 2 }

  assert.equal(questsAffectOverview([baseQuest], [baseQuest]), false)
  assert.equal(questsAffectOverview([baseQuest], [{ ...baseQuest, title: "New", goal: "New goal" }]), false,
    "Unrelated quest title/goal edits must not refetch overview")
  assert.equal(questsAffectOverview([baseQuest, q2], [q2, baseQuest]), false,
    "Reordering identical quests must not refetch overview")
  assert.equal(questsAffectOverview([baseQuest], [{
    ...baseQuest, events: [...(baseQuest.events ?? []), { what: "step", at: now }],
  }]), false, "Non-failure/retry quest events must not refetch overview")
  assert.equal(questsAffectOverview([baseQuest], [{ ...baseQuest, state: "judging" }]), true)
  assert.equal(questsAffectOverview([baseQuest], [{ ...baseQuest, wait: { at: now, key: "room", n: 1 } }]), true)
  assert.equal(questsAffectOverview([baseQuest], [{
    ...baseQuest, agents: [{ ...baseQuest.agents![0]!, state: "done", ended: now }],
  }]), true)
  assert.equal(questsAffectOverview([baseQuest], [{
    ...baseQuest, events: [...(baseQuest.events ?? []), { what: "again", n: 1, cause: "limit", at: now }],
  }]), true)
  assert.equal(questsAffectOverview([baseQuest], [{ ...baseQuest, leader: { ...run, thread: "lead-1" } }]), true)
}

// 3. Server change filtering
{
  const baseServer: Server = {
    id: "delta", on: true, ssh: "u@delta.invalid", quiet: "ok",
    load: { at: now - 1_000, online: true, cores: 4, load1: 0.5, freeGb: 10, totalGb: 32 },
  }
  const s2: Server = { ...baseServer, id: "husk" }

  assert.equal(serversAffectOverview([baseServer], [baseServer]), false)
  assert.equal(serversAffectOverview([baseServer], [{ ...baseServer, quiet: "changed", ssh: "v@delta.invalid" }]), false,
    "Unrelated server metadata edits must not refetch overview")
  assert.equal(serversAffectOverview([baseServer, s2], [s2, baseServer]), false,
    "Reordering identical servers must not refetch overview")
  assert.equal(serversAffectOverview([baseServer], [{ ...baseServer, on: false }]), true)
  assert.equal(serversAffectOverview([baseServer], [{
    ...baseServer, load: { ...baseServer.load!, load1: 1.2 },
  }]), true)
  assert.equal(serversAffectOverview([baseServer], [{
    ...baseServer, load: { ...baseServer.load!, online: false },
  }]), true)
}

// 4. SSR Back button rendering for owner and non-owner views
{
  const prevState = useLiveStore.getState()
  try {
    useLiveStore.setState({ me: { id: "owner", name: "Mario", role: "owner", email: "owner@example.invalid", at: now } })
    const ownerHtml = renderToStaticMarkup(createElement(AgentsOverview, { backLabel: "Back to the quest board" }))
    assert.match(ownerHtml, /class="[^"]*ao-back[^"]*"/, "Owner view must render .ao-back")
    assert.match(ownerHtml, /aria-label="Back to the quest board"/, "Back button must carry the destination aria-label")
    assert.match(ownerHtml, />Back</, "Back button must display visible Back label")

    const defaultHtml = renderToStaticMarkup(createElement(AgentsOverview))
    assert.match(defaultHtml, /aria-label="Back to All Gods"/, "Standalone Back button must default to safe All Gods label")

    useLiveStore.setState({ me: { id: "member", name: "Sam", role: "member", email: "member@example.invalid", at: now } })
    const memberHtml = renderToStaticMarkup(createElement(AgentsOverview, { backLabel: "Back to Inbox" }))
    assert.match(memberHtml, /class="[^"]*ao-back[^"]*"/, "Non-owner empty view must also render .ao-back")
    assert.match(memberHtml, /aria-label="Back to Inbox"/)
  } finally {
    useLiveStore.setState({ me: prevState.me })
  }
}

// 5. Fallback Escape contract and app wiring
{
  assert.equal(escapeTarget(parseRoute("menu/agents"), false, "w/harbor/board"), "",
    "Pure escapeTarget keeps safe All Gods fallback when no origin is tracked")

  const appSrc = readFileSync("src/web/app.tsx", "utf8")
  assert.match(appSrc, /let agentsOrigin: \{ account\?: string; from: string \} \| undefined/)
  assert.match(appSrc, /function agentsBackFromOrigin\(/)
  assert.match(appSrc, /returningFromAgentsQuest/)
  assert.match(appSrc, /else if \(agentsRouteOpen\) go\(agentsBackTo\)/)
  assert.match(appSrc, /<AgentsOverview onBack=\{\(\) => go\(ctx\.agentsBackTo\)\} backLabel=\{ctx\.agentsBackLabel\} \/>/)

  const cssSrc = readFileSync("src/web/game/agents-overview.css", "utf8")
  assert.match(cssSrc, /\.ao-back\s*\{[^}]*min-height:\s*var\(--tap\)/)
}

console.log("PASS agents-navigation: overview change filters, Back button SSR, Escape fallback and app wiring")
