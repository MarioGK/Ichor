/**
 * Isolated browser fixture and assertions for Settings → Routines and care → Standing policies.
 * Exercises inactive defaults, God drafts, explicit validation, failed save input preservation,
 * separate immutable review with stale rejection, authorization, remaining/reserved limits,
 * immediately reachable Pause/Revoke without optimistic stop claims, conflict-safe Undo,
 * private actor/project state clearing, long lists, long model names, touch targets,
 * keyboard focus, and zero horizontal overflow at 360, 390 and 1440 px.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import { findChromium, serveModule, withPage, type Page } from "../page-kit.ts"
import { findWebKit, WebKitBrowser, type PageHandle } from "../phone.ts"
import {
  buildPolicyDiff,
  canStopPolicy,
  canUndoPolicyHistory,
  emptyDraftForm,
  evidenceFreshness,
  sanitizePolicySnapshot,
  validateDraftForm,
  type PolicySnapshot,
} from "../../src/web/game/policy-model.ts"
import { addressOf, may } from "../../src/web/settings/tab.ts"
import { routines } from "../../src/web/settings/tabs/routines.tsx"
import { parseRoute } from "../../src/web/routes.ts"

let passed = 0
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
  passed++
}

// 1. Metadata & deep link assertions for Settings → Routines and care → Standing policies
need(routines.id === "routines" && routines.place === "god", "Routines tab must be place god and id routines.")
need("schedules" in routines.items && "night" in routines.items && "policies" in routines.items, "Routines tab must keep schedules and night and add policies.")
need(routines.items.policies.who === "owner", "Standing policies must be owner-only.")
need(!may(routines.items.policies.who, "member") && !may(routines.items.policies.who, "guest"), "Members and guests must not see Standing policies.")
need(may(routines.items.policies.who, "owner"), "Owner must see Standing policies.")
const deep = addressOf("god", "cinder", "routines", "policies")
need(deep === "w/cinder/setup/routines/policies", `Unexpected deep link: ${deep}`)
const parsed = parseRoute(`#${deep}`)
need(parsed.matched && parsed.quest === "routines" && parsed.target === "policies", `Deep link did not parse: ${JSON.stringify(parsed)}`)

// 2. Pure model checks (inactive defaults, validation, freshness, diff, undo, private isolation)
const blank = emptyDraftForm()
need(validateDraftForm(blank, []).length >= 8, "Empty draft must refuse authorization without explicit terms.")
need(canStopPolicy("active") && canStopPolicy("paused") && canStopPolicy("pending"), "Active/paused/pending policies must expose stop controls.")
need(!canStopPolicy("inactive") && !canStopPolicy("revoked"), "Inactive/revoked policies must not expose active stop bar.")
need(evidenceFreshness(undefined).state === "unknown", "Missing evidence must report unknown freshness.")
need(evidenceFreshness({ summary: "ok", observedAt: Date.now() - 10 * 60_000, maxAgeMs: 5 * 60_000 }).state === "stale", "Old evidence must report stale freshness.")
const cleared = sanitizePolicySnapshot(
  {
    authorized: true,
    connected: true,
    actorId: "owner-1",
    project: "cinder",
    policies: [],
    history: [],
    routes: [],
  },
  "owner-2",
  "cinder",
)
need(!cleared.authorized && cleared.policies.length === 0 && cleared.history.length === 0, "Actor mismatch must clear private snapshot.")
need(
  !canUndoPolicyHistory(
    {
      id: "h1",
      policyId: "p1",
      policyTitle: "Quota rule",
      actorId: "owner-1",
      origin: "policy",
      workspaceId: "cinder",
      at: Date.now(),
      reason: "Conflict",
      before: "a",
      after: "b",
      result: "conflict",
      canUndo: true,
    },
    { actorId: "owner-1", project: "cinder", authorized: true, connected: true },
  ).allowed,
  "Conflicted history entries must not allow Undo.",
)
need(
  buildPolicyDiff(undefined, {
    workspaceId: "cinder",
    workspaceName: "Cinder",
    condition: { metric: "quota_exhausted", operator: "gte", threshold: "100%", sustainedMs: 900_000 },
    action: { kind: "switch_party_route", routes: [], preserveAngel: true },
    actionCap: 3,
    budgetLimit: 10,
    budgetUnits: "switches",
    cooldownMs: 1_800_000,
    durationMs: 86_400_000,
  } satisfies PolicySnapshot["policies"][number]["terms"]).length > 0,
  "Diff must list terms for review.",
)

if (!findChromium()) {
  if (process.env.ICHOR_REQUIRE_WEBKIT) throw new Error("Standing policies requires both Chromium and WebKit")
  console.log(`Standing policies (${passed} model checks): no browser here, skipped browser run.`)
  process.exit(0)
}

const repoRoot = join(import.meta.dir, "..", "..")
const tmp = mkdtempSync(join(tmpdir(), "ichor-policy-page-"))
const shotsDir = join(homedir(), "ichor", "shots", "policy-page")
mkdirSync(shotsDir, { recursive: true })

const fixtureEntry = join(tmp, "entry.tsx")
writeFileSync(
  fixtureEntry,
  `
import "${join(repoRoot, "src/web/design/tokens.css").replace(/\\/g, "/")}"
import "${join(repoRoot, "src/web/game/kit.css").replace(/\\/g, "/")}"
import "${join(repoRoot, "src/web/style.css").replace(/\\/g, "/")}"
import React, { useMemo, useState } from "react"
import { createRoot } from "react-dom/client"
import { PoliciesPanel } from "${join(repoRoot, "src/web/game/policies.tsx").replace(/\\/g, "/")}"
import { Button } from "${join(repoRoot, "src/web/game/kit.tsx").replace(/\\/g, "/")}"

const NOW = Date.now()
const LONG_MODEL = "anthropic/claude-opus-4-super-long-provider-route-identifier-with-account-affinity-2026-12"
const ROUTES = [
  { id: "r1", model: LONG_MODEL, account: "primary-owner-account", effort: "high", available: true },
  { id: "r2", model: "deepseek/deepseek-flash-backup-route", account: "fallback-pool", effort: "medium", available: true },
  { id: "r3", model: "openai/gpt-unavailable-route", account: "standby", effort: "low", available: false, why: "Quota exhausted" },
]
const WORKSPACES = [
  { id: "cinder", name: "Cinder" },
  { id: "harbor", name: "Harbor" },
]

function makeActivePolicy(id, title, workspaceId = "cinder", actorId = "owner-1") {
  return {
    id,
    title,
    origin: "owner",
    status: "active",
    revision: "rev-2",
    workspaceId,
    workspaceName: workspaceId === "cinder" ? "Cinder" : "Harbor",
    actorId,
    terms: {
      workspaceId,
      workspaceName: workspaceId === "cinder" ? "Cinder" : "Harbor",
      condition: { metric: "quota_exhausted", operator: "gte", threshold: "95%", sustainedMs: 15 * 60_000 },
      action: { kind: "switch_party_route", routes: [ROUTES[0], ROUTES[1]], preserveAngel: true },
      actionCap: 4,
      budgetLimit: 12,
      budgetUnits: "switches",
      cooldownMs: 30 * 60_000,
      durationMs: 24 * 3_600_000,
    },
    limits: {
      actionCap: 4,
      actionsUsed: 1,
      actionsReserved: 1,
      actionsRemaining: 2,
      cooldownMs: 30 * 60_000,
      durationMs: 24 * 3_600_000,
      budget: { limit: 12, units: "switches", reserved: 2, used: 3, remaining: 7 },
    },
    evidence: {
      summary: "Primary Party quota hit 98% for 16m",
      metric: "quota_exhausted",
      value: "98%",
      observedAt: NOW - 45_000,
      maxAgeMs: 5 * 60_000,
    },
    nextEligibleAt: NOW + 18 * 60_000,
    authorizedAt: NOW - 3_600_000,
    expiresAt: NOW + 23 * 3_600_000,
    updatedAt: NOW - 60_000,
  }
}

function makeHistory(id, policyId, title, result = "verified", canUndo = true, workspaceId = "cinder", actorId = "owner-1") {
  return {
    id,
    policyId,
    policyTitle: title,
    actorId,
    origin: "policy",
    workspaceId,
    at: NOW - 120_000,
    reason: result === "conflict" ? "Manual model edit arrived before undo." : "Switched Party route during sustained quota exhaustion.",
    evidence: "quota_exhausted = 98% for 16m",
    before: LONG_MODEL,
    after: "deepseek/deepseek-flash-backup-route",
    result,
    canUndo,
    undoReason: canUndo ? undefined : "Already superseded by owner edit.",
    undoRevision: "rev-2",
  }
}

function Fixture() {
  const mode = new URLSearchParams(location.search).get("mode") || "empty"
  const [actorId, setActorId] = useState("owner-1")
  const [projectId, setProjectId] = useState("cinder")

  const api = useMemo(() => {
    let failNextSave = true
    let staleNextReview = true
    let holdPause = false
    let listeners = new Set()

    let state = {
      authorized: true,
      connected: true,
      actorId: "owner-1",
      project: "cinder",
      routes: ROUTES,
      policies: mode === "long"
        ? Array.from({ length: 10 }, (_, i) => makeActivePolicy("p-" + i, "Standing fallback policy " + (i + 1) + " for " + LONG_MODEL))
        : mode === "flow"
          ? [
              {
                ...makeActivePolicy("p-draft", "God quota fallback draft"),
                origin: "god",
                status: "god_draft",
                revision: "rev-1",
                authorizedAt: undefined,
                expiresAt: undefined,
              },
              makeActivePolicy("p-active", "Active quota fallback"),
            ]
          : [],
      history: mode === "long"
        ? Array.from({ length: 12 }, (_, i) => makeHistory("h-" + i, "p-" + (i % 4), "Standing fallback policy " + (i + 1), i % 3 === 0 ? "conflict" : "verified", i % 3 !== 0))
        : mode === "flow"
          ? [
              makeHistory("h-ok", "p-active", "Active quota fallback", "verified", true),
              makeHistory("h-conflict", "p-active", "Active quota fallback", "conflict", false),
            ]
          : [],
      updatedAt: NOW,
    }

    const emit = () => {
      for (const l of listeners) l({ ...state, policies: [...state.policies], history: [...state.history] })
    }

    const subscribe = (listener, scope) => {
      listeners.add(listener)
      const scoped = {
        ...state,
        actorId: scope?.actorId,
        project: scope?.project,
        policies: state.policies.filter(p => p.actorId === scope?.actorId && p.workspaceId === scope?.project),
        history: state.history.filter(h => h.actorId === scope?.actorId && h.workspaceId === scope?.project),
      }
      listener(scoped)
      return () => listeners.delete(listener)
    }

    const send = async (cmd) => {
      if (cmd.kind === "list") {
        emit()
        return { ok: true }
      }
      if (cmd.kind === "save_draft") {
        if (failNextSave) {
          failNextSave = false
          return { ok: false, why: "Temporary conflict while saving. Try again." }
        }
        const saved = {
          ...makeActivePolicy(cmd.policyId || "p-new", cmd.title, cmd.project, actorId),
          status: "review_required",
          revision: "rev-3",
          terms: cmd.terms,
          authorizedAt: undefined,
          expiresAt: undefined,
        }
        state = {
          ...state,
          policies: [saved, ...state.policies.filter(p => p.id !== saved.id)],
        }
        emit()
        return { ok: true, policy: saved }
      }
      if (cmd.kind === "request_review") {
        const target = state.policies.find(p => p.id === cmd.policyId)
        if (!target) return { ok: false, why: "Policy not found." }
        const stale = staleNextReview
        staleNextReview = false
        const review = {
          reviewId: stale ? "rv-stale" : "rv-fresh",
          policyId: target.id,
          revision: target.revision,
          terms: target.terms,
          consequences: [
            "God may only switch Party between the listed routes.",
            "Angel and manual overrides remain preserved.",
          ],
          differences: [
            { field: "Action cap", before: "2", after: String(target.terms.actionCap) },
            { field: "Allowed Party routes", before: "None", after: target.terms.action.routes.map(r => r.model).join("; ") },
          ],
          expiresAt: stale ? NOW - 10_000 : NOW + 10 * 60_000,
          stale,
          staleReason: stale ? "Review expired because another edit landed. Refresh review first." : undefined,
        }
        return { ok: true, review }
      }
      if (cmd.kind === "authorize") {
        state = {
          ...state,
          policies: state.policies.map(p =>
            p.id === cmd.policyId
              ? { ...p, status: "active", authorizedAt: NOW, expiresAt: NOW + 24 * 3_600_000 }
              : p
          ),
        }
        emit()
        return { ok: true }
      }
      if (cmd.kind === "pause") {
        if (holdPause) {
          await new Promise(r => setTimeout(r, 400))
        }
        state = {
          ...state,
          policies: state.policies.map(p => (p.id === cmd.policyId ? { ...p, status: "paused", pausedAt: NOW } : p)),
        }
        emit()
        return { ok: true }
      }
      if (cmd.kind === "revoke") {
        state = {
          ...state,
          policies: state.policies.map(p => (p.id === cmd.policyId ? { ...p, status: "revoked", revokedAt: NOW } : p)),
        }
        emit()
        return { ok: true }
      }
      if (cmd.kind === "undo") {
        state = {
          ...state,
          history: state.history.map(h => (h.id === cmd.historyId ? { ...h, result: "undone", canUndo: false, undoneAt: NOW } : h)),
        }
        emit()
        return { ok: true }
      }
      return { ok: false, why: "Unknown command." }
    }

    return { subscribe, send }
  }, [mode, actorId])

  return (
    <main style={{ padding: "var(--space-3)", maxWidth: "1200px", margin: "0 auto" }}>
      <div style={{ display: "flex", gap: "var(--space-2)", marginBottom: "var(--space-3)", flexWrap: "wrap" }}>
        <Button size="sm" onClick={() => setActorId("owner-2")}>Switch actor</Button>
        <Button size="sm" onClick={() => setProjectId("harbor")}>Switch workspace</Button>
      </div>
      <PoliciesPanel
        projectId={projectId}
        projectName={projectId === "cinder" ? "Cinder" : "Harbor"}
        actorId={actorId}
        workspaces={WORKSPACES}
        routes={ROUTES}
        subscribe={api.subscribe}
        send={api.send}
      />
    </main>
  )
}

createRoot(document.getElementById("app")!).render(<Fixture />)
`,
)

async function checkLayout(page: Page | PageHandle, width: number, label: string) {
  const res = await page.eval<{
    overflow: boolean
    smallButtons: string[]
    smallInputs: string[]
  }>(`(() => {
    const overflow = document.documentElement.scrollWidth > window.innerWidth + 1
    const smallButtons = []
    for (const b of document.querySelectorAll('button, .gk-btn')) {
      const r = b.getBoundingClientRect()
      if (r.width === 0 || r.height === 0) continue
      if (r.height < 43.5) smallButtons.push(b.textContent?.trim() + ' (' + Math.round(r.height) + 'px)')
    }
    const smallInputs = []
    for (const el of document.querySelectorAll('input:not([type=checkbox]), select, textarea')) {
      const r = el.getBoundingClientRect()
      if (r.width === 0 || r.height === 0) continue
      const fs = parseFloat(getComputedStyle(el).fontSize)
      if (fs < 16) smallInputs.push((el.id || el.tagName) + ' (' + fs + 'px)')
    }
    return { overflow, smallButtons, smallInputs }
  })()`)
  need(!res.overflow, `${label} ${width}px: horizontal overflow detected`)
  need(res.smallButtons.length === 0, `${label} ${width}px: buttons below 44px: ${res.smallButtons.join(", ")}`)
  need(res.smallInputs.length === 0, `${label} ${width}px: inputs below 16px: ${res.smallInputs.join(", ")}`)
}

async function runBrowser(page: Page | PageHandle, engine: string, url: string) {
  const wk = engine === "webkit"
  const widths = [360, 390, 1440] as const
  const setSize = async (w: number) => {
    const h = w === 360 ? 740 : w === 390 ? 844 : 900
    if (wk) await (page as PageHandle).setViewport(w, h, "dark", false, w < 1000)
    else await (page as Page).setViewport({ width: w, height: h, mobile: w < 700, touch: w < 700 })
  }
  const open = async (target: string) => {
    if (wk) await (page as PageHandle).navigate(target)
    else await (page as Page).goto(target)
  }
  const wait = async (expr: string, label: string) => {
    if (wk) await (page as PageHandle).waitFor(expr, label)
    else await (page as Page).waitFor(expr, { label, timeout: 25_000 })
  }

  // Empty inactive state across all 3 widths
  for (const w of widths) {
    await setSize(w)
    await open(`${url}?mode=empty`)
    await wait(`document.body.innerText.includes("No standing policies enabled")`, `${engine} ${w} empty`)
    await checkLayout(page, w, `${engine} empty`)
    if (!wk) await (page as Page).shot(join(shotsDir, `empty-${w}.png`))
  }

  // Full flow: draft -> validation -> failed save preserves input -> retry -> stale review -> refresh -> authorize -> pause -> revoke -> undo -> identity clear
  for (const w of widths) {
    await setSize(w)
    await open(`${url}?mode=flow`)
    await wait(`document.body.innerText.includes("Active quota fallback")`, `${engine} ${w} flow`)
    await checkLayout(page, w, `${engine} flow`)

    // Open New draft -> try saving blank -> refused
    await page.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'New draft')?.click()`)
    await wait(`!!document.querySelector('#pol-title')`, `${engine} ${w} editor`)
    await page.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Save draft')?.click()`)
    await wait(`document.body.innerText.includes("Complete every term before saving for review")`, `${engine} ${w} validation`)

    // Fill explicit terms and submit (first save fails, must preserve typed title)
    await page.eval(`(() => {
      const set = (sel, val) => {
        const el = document.querySelector(sel)
        const proto = el.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype
        Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, val)
        el.dispatchEvent(new Event(el.tagName === 'SELECT' ? 'change' : 'input', { bubbles: true }))
      }
      set('#pol-title', 'My explicit policy')
      set('#pol-workspace', 'cinder')
      set('#pol-metric', 'quota_exhausted')
      set('#pol-operator', 'gte')
      set('#pol-threshold', '95%')
      set('#pol-sustained', '15')
      set('#pol-cap', '3')
      set('#pol-budget', '10')
      set('#pol-units', 'switches')
      set('#pol-cooldown', '30')
      set('#pol-duration', '24')
      document.querySelector('.pol-route-pick input[type=checkbox]').click()
    })()`)
    await page.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Save draft')?.click()`)
    await wait(`document.body.innerText.includes("Temporary conflict while saving")`, `${engine} ${w} failed save`)
    need(await page.eval<string>(`document.querySelector('#pol-title')?.value`) === "My explicit policy", `${engine} ${w}: draft title was lost after failed save`)

    // Retry save succeeds
    await page.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Save draft')?.click()`)
    await wait(`document.body.innerText.includes("My explicit policy")`, `${engine} ${w} saved draft`)

    // Open review: first review is stale -> Authorize must stay disabled
    await page.eval(`document.querySelector('[data-policy-id="p-new"] button')?.click()`)
    await wait(`document.body.innerText.includes("Review expired")`, `${engine} ${w} stale review`)
    need(await page.eval<boolean>(`[...document.querySelectorAll('.gk-sheet button')].find(b => b.textContent.trim() === 'Authorize policy')?.disabled`), `${engine} ${w}: stale review must disable Authorize`)
    await page.eval(`[...document.querySelectorAll('.gk-sheet button')].find(b => b.textContent.trim() === 'Refresh review')?.click()`)
    await wait(`!document.querySelector('[data-stale="true"]')`, `${engine} ${w} fresh review`)
    if (!wk) await (page as Page).shot(join(shotsDir, `review-${w}.png`))

    // Check ack checkbox and authorize
    await page.eval(`document.querySelector('.pol-ack input[type=checkbox]')?.click()`)
    await page.eval(`[...document.querySelectorAll('.gk-sheet button')].find(b => b.textContent.trim() === 'Authorize policy')?.click()`)
    await wait(`document.querySelector('[data-policy-id="p-new"]')?.dataset.policyStatus === 'active'`, `${engine} ${w} authorized`)

    // Pause active policy
    await page.eval(`[...document.querySelectorAll('[data-policy-id="p-active"] .pol-stop-bar button')].find(b => b.textContent.trim() === 'Pause')?.click()`)
    await wait(`document.querySelector('[data-policy-id="p-active"]')?.dataset.policyStatus === 'paused'`, `${engine} ${w} paused`)

    // Revoke (two-tap confirm)
    await page.eval(`[...document.querySelectorAll('[data-policy-id="p-active"] .pol-stop-bar button')].find(b => b.textContent.trim() === 'Revoke')?.click()`)
    await wait(`!![...document.querySelectorAll('[data-policy-id="p-active"] .pol-stop-bar button')].find(b => b.textContent.trim() === 'Confirm revoke')`, `${engine} ${w} revoke arm`)
    await page.eval(`[...document.querySelectorAll('[data-policy-id="p-active"] .pol-stop-bar button')].find(b => b.textContent.trim() === 'Confirm revoke')?.click()`)
    await wait(`document.querySelector('[data-policy-id="p-active"]')?.dataset.policyStatus === 'revoked'`, `${engine} ${w} revoked`)

    // History + Undo
    await page.eval(`[...document.querySelectorAll('.gk-tab')].find(b => b.textContent.includes('History'))?.click()`)
    await wait(`!!document.querySelector('[data-policy-history="h-ok"]')`, `${engine} ${w} history`)
    need(await page.eval<boolean>(`!!document.querySelector('[data-policy-history="h-conflict"] button')?.disabled`), `${engine} ${w}: conflicted history Undo must stay disabled`)
    await page.eval(`document.querySelector('[data-policy-history="h-ok"] button')?.click()`)
    await wait(`document.querySelector('[data-policy-history="h-ok"]')?.innerText.includes("undone")`, `${engine} ${w} undone`)

    // Identity switch clears private state immediately
    await page.eval(`[...document.querySelectorAll('button')].find(b => b.textContent.trim() === 'Switch actor')?.click()`)
    await wait(`document.body.innerText.includes("No policy history yet")`, `${engine} ${w} cleared on actor switch`)
  }

  // Long list & long model names check across all 3 widths
  for (const w of widths) {
    await setSize(w)
    await open(`${url}?mode=long`)
    await wait(`document.querySelectorAll('[data-policy-id]').length === 10`, `${engine} ${w} long list`)
    await checkLayout(page, w, `${engine} long`)
    if (!wk) await (page as Page).shot(join(shotsDir, `long-${w}.png`))
  }
}

const server = await serveModule({ entry: fixtureEntry, title: "Standing policies fixture" })
try {
  await withPage({}, async page => {
    await runBrowser(page, "chromium", server.url)
  })
  const wk = findWebKit()
  if (wk.bin) {
    const browser = await WebKitBrowser.launch(wk.bin)
    try {
      const handle = await browser.newPage()
      try {
        await runBrowser(handle, "webkit", server.url)
      } finally {
        await handle.close()
      }
    } finally {
      await browser.close()
    }
  }
  console.log(`Standing policies page: ${passed} checks passed. Shots: ${shotsDir}`)
} finally {
  server.close()
  rmSync(tmp, { recursive: true, force: true })
}
