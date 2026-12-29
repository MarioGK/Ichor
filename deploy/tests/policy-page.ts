/** Real Settings bundle, account cookies, live socket and private ledger in a throwaway Ichor. */
import assert from "node:assert/strict"
import { mkdirSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import type { PolicyCommand, PolicyReply, PolicyTerms } from "../../src/policy-protocol.ts"
import { ChromiumBrowser, WebKitBrowser, findChromium, findWebKit, type PageHandle } from "../phone.ts"
import { made, start } from "../settings-kit.ts"

const project = "harbor"
const replacement = "codex/gpt-5.4:medium"
const hash = "#w/harbor/setup/routines/policies"
const shots = join(homedir(), "ichor", "shots", "policy-page")
const terms: PolicyTerms = {
  project, maxActions: 3, budget: { changes: 2, usdCents: 0 }, cooldownMs: 1_800_000, durationMs: 86_400_000,
  actions: [{ id: "setting.god.models.party", value: replacement }],
  conditions: [{ kind: "partyQuotaExhausted", sustainedMs: 900_000 }, { kind: "replacementAvailable" }],
}
const askTerms: PolicyTerms & { recoveryMs?: number } = {
  project, maxActions: 2, budget: { changes: 1, usdCents: 0 }, cooldownMs: 1_800_000, durationMs: 86_400_000,
  recoveryMs: 1_800_000,
  actions: [{ id: "setting.god.models.fallback", value: "ask" }],
  conditions: [{ kind: "partyQuotaExhausted", sustainedMs: 900_000 }],
}
mkdirSync(shots, { recursive: true })
const owner = made.user!.find(u => u.id === "owner")!
owner.id = "olive"
const workspace = made.project?.find(p => p.id === project)
assert(workspace, "Missing Harbor workspace in Settings fixture")
assert("models" in workspace && workspace.models && typeof workspace.models === "object" &&
  "party" in workspace.models && typeof workspace.models.party === "string")
const primaryParty = workspace.models.party
// The current primary and an unsupported account alias must never appear as replacements.
Object.assign(workspace, { allowed: { party: [primaryParty, "codex/opencode-go/alias", replacement] } })

// A second same-origin socket independently reads what the app actually saved.
async function inspect(page: PageHandle, actor: string) {
  const requestId = crypto.randomUUID()
  const command: PolicyCommand = { action: "inspect", project, requestId }
  const frame = JSON.stringify({ admin: { kind: "policy", project, requestId, command } })
  await page.eval(`(() => {
    window.policyInspection = null
    const socket = new WebSocket("ws://" + location.host + "/live")
    socket.onopen = () => socket.send(${JSON.stringify(frame)})
    socket.onmessage = e => {
      const { admin } = JSON.parse(e.data)
      if (admin?.requestId !== "${requestId}") return
      window.policyInspection = admin
      socket.close()
    }
  })()`)
  await page.waitFor("window.policyInspection", actor + " private inspection")
  const result = await page.eval<{ actorId: string; project: string; kind: string; reply: PolicyReply }>("window.policyInspection")
  assert.equal(result.actorId, actor)
  assert.equal(result.project, project)
  assert.equal(result.kind, "policy")
  return result.reply
}

async function setField(page: PageHandle, field: string, value: string) {
  await page.eval(`(() => {
    const el = document.querySelector('#pol-${field}')
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), "value").set.call(el, ${JSON.stringify(value)})
    el.dispatchEvent(new Event(el.tagName === "SELECT" ? "change" : "input", { bubbles: true }))
  })()`)
}

async function exercise(page: PageHandle, url: string, width: number) {
  const label = page.engine + "-" + width
  const wait = (expr: string, step: string) => page.waitFor(expr, label + " " + step, 40_000)
  const button = (name: string) => `[...document.querySelectorAll('.pol-root button, .gk-sheet button')].find(b => b.textContent.trim() === ${JSON.stringify(name)})`
  async function click(name: string) {
    await wait(button(name) + "?.disabled === false", "enabled " + name)
    await page.eval(button(name) + ".scrollIntoView({block:'center'})")
    await page.eval(button(name) + ".click()")
  }
  const status = (value: string) => wait(`document.querySelector('[data-policy-status="${value}"]')`, value)
  async function shot(step: string, selector: string) {
    await page.eval(`document.querySelector('${selector}')?.scrollIntoView({block:"start",behavior:"instant"})`)
    const bytes = await (page.screenshot?.() ?? page.picture?.())
    assert(bytes)
    writeFileSync(join(shots, label + "-" + step + ".png"), bytes)
  }
  async function layout() {
    assert(await page.eval<boolean>(`document.documentElement.scrollWidth <= innerWidth + 1 &&
      [...document.querySelectorAll('.pol-root, .pol-card, .pol-review-body, .pol-form')].every(el =>
        el.scrollWidth <= el.clientWidth + 1) &&
      [...document.querySelectorAll('.pol-stop-bar button, .pol-actions button, .pol-choice')].every(b => b.getBoundingClientRect().height >= 44) &&
      [...document.querySelectorAll('.pol-field input, .pol-field select')].every(el => parseFloat(getComputedStyle(el).fontSize) >= 16)`), label)
  }
  await page.setViewport(width, width === 360 ? 640 : 844, "dark", false, width < 1000)
  await page.setCookie("ichor", "olive", url)
  await page.navigate(url + "/" + hash)
  await wait("document.querySelector('[data-policy-panel]')", "signed-in Settings")
  try {
    await wait("document.querySelector('.pol-bar-status')?.textContent.includes('Connected')", "private connection")
  } catch (error) {
    await shot("disconnected", ".pol-root")
    throw error
  }
  assert.deepEqual(await inspect(page, "olive"), { ok: true, views: [] })

  // 1. Draft validation, eligible replacement filtering and preserved draft across reload.
  await click("New draft")
  await click("Save draft")
  await wait("document.querySelector('.pol-missing')", "required terms")
  assert.deepEqual(await page.eval<string[]>(`[...document.querySelectorAll('.pol-route-pick-name')].map(el => el.textContent)`), [replacement])
  for (const [field, value] of Object.entries({ workspace: project, sustained: "15", cap: "3", budget: "2", cooldown: "30", duration: "24" })) {
    await setField(page, field, value)
  }
  await page.eval("document.querySelector('.pol-route-pick input').click()")
  await layout()
  await shot("draft", ".pol-form")

  // Reload mid-draft and verify unsaved input is preserved without auto-saving.
  await page.navigate(url + "/?draft-reload=1" + hash)
  await wait("window.__phoneURL?.includes('?draft-reload=1') && document.querySelector('#pol-budget')?.value === '2'", "preserved draft after reload")
  assert(await page.eval<boolean>("document.body.innerText.includes('Unsaved draft restored')"))
  assert(await page.eval<boolean>("document.querySelector('.pol-route-pick input').checked"))
  assert.deepEqual(await inspect(page, "olive"), { ok: true, views: [] })

  await click("Save draft")
  await status("draft")
  const draft = await inspect(page, "olive")
  assert(draft.ok && draft.views.length === 1)
  const saved = draft.views[0]!
  assert.equal(saved.status, "draft")
  assert.equal(saved.authorizedAt, null)
  assert.deepEqual(saved.terms, terms)
  // Legitimate absent values are rendered honestly.
  assert(await page.eval<boolean>("document.querySelector('.pol-card').textContent.includes('Recovery window: Not set')"))
  assert(await page.eval<boolean>("document.querySelector('.pol-card').textContent.includes('No evidence recorded yet.')"))

  // 2. Edit, review, reload mid-review, authorize and reload active state.
  await click("Edit policy")
  await wait("document.querySelector('#pol-budget')?.value === '2'", "saved budget")
  assert(await page.eval<boolean>("document.querySelector('.pol-route-pick input').checked"))
  await click("Save draft")
  await status("draft")
  const edited = await inspect(page, "olive")
  assert(edited.ok && edited.views[0]?.revision === saved.revision + 1)
  assert.deepEqual(edited.views[0].terms, terms)
  await click("Review terms")
  await wait("document.querySelector('.pol-ack input')", "first review")
  const firstReview = await page.eval<string>("document.querySelector('[data-policy-review]').dataset.policyReview")
  const reviewed = await inspect(page, "olive")
  assert(reviewed.ok && reviewed.views[0]?.status === "reviewed")
  assert.equal(reviewed.views[0].review?.id, firstReview)
  assert.deepEqual(reviewed.views[0].review?.terms, terms)
  assert.equal(reviewed.views[0].authorizedAt, null)

  // Reload from a targeted review link (?policy=...) without auto-authorizing.
  await page.navigate(url + "/?review=1" + hash + "?policy=" + saved.id)
  await wait("window.__phoneURL?.includes('?review=1')", "fresh review session")
  await status("reviewed")
  assert(await page.eval<boolean>(`document.querySelector('[data-policy-id="${saved.id}"]')?.dataset.policyHighlight === 'true'`))
  assert(!await page.eval<boolean>("!!document.querySelector('.pol-ack')"))
  await click("Review terms")
  await wait("document.querySelector('.pol-ack input')", "review returned")
  assert.notEqual(await page.eval("document.querySelector('[data-policy-review]').dataset.policyReview"), firstReview)
  assert(await page.eval<boolean>(button("Authorize policy") + ".disabled"))
  assert(await page.eval<boolean>(`document.querySelector('.pol-review-body').textContent.includes("${replacement}")`))
  assert(await page.eval<boolean>(`document.querySelector('.pol-review-body').textContent.includes("Account route: codex")`))
  await layout()
  await shot("review", ".pol-review-body")
  await page.eval("document.querySelector('.pol-ack input').click()")
  await wait("document.querySelector('.pol-ack input')?.checked", "review acknowledged")
  await click("Authorize policy")
  await status("active")
  const active = await inspect(page, "olive")
  assert(active.ok && active.views[0]?.status === "active")
  assert.deepEqual(active.views[0].review?.terms, terms)
  assert.deepEqual(active.views[0].remaining, { actions: 3, changes: 2, usdCents: 0 })
  await page.navigate(url + "/?reload=1" + hash)
  await wait("window.__phoneURL?.includes('?reload=1') && document.readyState !== 'loading'", "new document")
  await status("active")
  assert.equal(await page.eval("document.querySelector('.pol-card').dataset.policyId"), saved.id)
  await layout()
  await shot("active", ".pol-card")

  // 3. Second policy choice: Ask me fallback with optional recovery window and conflict warning.
  await click("New draft")
  await page.eval("document.querySelector('[data-policy-choice=\"ask\"] input').click()")
  await wait("document.querySelector('[data-policy-ask-target]')", "ask me target shown")
  for (const [field, value] of Object.entries({ workspace: project, sustained: "15", recovery: "30", cap: "2", budget: "1", cooldown: "30", duration: "24" })) {
    await setField(page, field, value)
  }
  await layout()
  await shot("draft-ask", ".pol-form")
  await click("Save draft")
  await wait("document.querySelector('[data-policy-kind=\"ask\"]')", "ask me policy saved")
  const withAsk = await inspect(page, "olive")
  assert(withAsk.ok && withAsk.views.length === 2)
  const askView = withAsk.views.find(v => v.id !== saved.id)!
  assert.deepEqual(askView.terms, askTerms)
  assert(await page.eval<boolean>("document.body.innerText.includes('Conflicts with')"), "conflict warning visible")
  await page.eval(`document.querySelector('[data-policy-id="${askView.id}"] button')?.scrollIntoView({block:'center'})`)
  await layout()
  await shot("conflict", `[data-policy-id="${askView.id}"]`)

  // The workspace can have only one active policy, even after both reviews.
  const authorizeAsk = async (capture: boolean) => {
    await page.eval(`[...document.querySelectorAll('[data-policy-id="${askView.id}"] button')].find(b => b.textContent.trim() === 'Review terms').click()`)
    await wait("document.querySelector('.pol-ack input')", "ask me review")
    assert(await page.eval<boolean>("document.querySelector('.pol-review-body').textContent.includes('setting.god.models.fallback = \"ask\"')"))
    assert(await page.eval<boolean>("document.querySelector('.pol-review-body').textContent.includes('Recovery window: 30 min')"))
    await layout()
    if (capture) await shot("review-ask", ".pol-review-body")
    await page.eval("document.querySelector('.pol-ack input').click()")
    await wait("document.querySelector('.pol-ack input')?.checked", "ask me review acknowledged")
    await click("Authorize policy")
  }
  await authorizeAsk(true)
  await wait("document.querySelector('.pol-root > [role=alert]')", "overlapping authorization refused")
  const blocked = await inspect(page, "olive")
  assert(blocked.ok && blocked.views.find(v => v.id === saved.id)?.status === "active")
  assert.equal(blocked.views.find(v => v.id === askView.id)?.status, "reviewed")
  await click("Refresh")
  await status("active")

  // 4. Pause Party, review Ask me again, then revoke Party and inspect History.
  await page.eval(`[...document.querySelectorAll('[data-policy-id="${saved.id}"] button')].find(b => b.textContent.trim() === 'Pause').click()`)
  await wait(`document.querySelector('[data-policy-id="${saved.id}"][data-policy-status="paused"]')`, "paused")
  const paused = await inspect(page, "olive")
  assert(paused.ok && paused.views.find(v => v.id === saved.id)?.status === "paused")
  assert.equal(paused.views.find(v => v.id === saved.id)?.review, null)
  assert.equal(paused.views.find(v => v.id === saved.id)?.authorizedAt, null)
  assert(!await page.eval<boolean>(`Boolean(${button("Resume")})`))
  await shot("paused", `[data-policy-id="${saved.id}"]`)

  await authorizeAsk(false)
  await wait(`document.querySelector('[data-policy-id="${askView.id}"][data-policy-status="active"]')`, "ask me active")
  await shot("active-ask", `[data-policy-id="${askView.id}"]`)

  await page.eval(`[...document.querySelectorAll('[data-policy-id="${saved.id}"] button')].find(b => b.textContent.trim() === 'Revoke').click()`)
  await wait(`[...document.querySelectorAll('[data-policy-id="${saved.id}"] button')].find(b => b.textContent.trim() === 'Confirm revoke')?.disabled === false`, "confirm revoke ready")
  await page.eval(`[...document.querySelectorAll('[data-policy-id="${saved.id}"] button')].find(b => b.textContent.trim() === 'Confirm revoke').click()`)
  await wait(`document.querySelector('[data-policy-id="${saved.id}"][data-policy-status="revoked"]')`, "revoked")
  await click("Refresh")
  await wait("document.querySelector('.pol-root [role=tablist]')", "policy tabs")
  await page.eval(`[...document.querySelectorAll('.pol-root [role=tab]')].find(t => t.textContent.includes('History')).click()`)
  await wait("document.querySelector('[data-policy-history=revoke]')", "history")
  assert(await page.eval<boolean>("document.body.innerText.includes('Undo is conflict-safe')"))
  await layout()
  await shot("history", ".pol-history-list")
  const final = await inspect(page, "olive")
  assert(final.ok)
  const finalParty = final.views.find(v => v.id === saved.id)!
  assert.equal(finalParty.status, "revoked")
  assert.equal(finalParty.authorizedAt, null)
  assert.deepEqual(finalParty.history.map(h => h.action), ["draft", "edit", "review", "review", "authorize", "pause", "revoke"])

  // 5. Member denial.
  await page.clearCookies()
  await page.setCookie("ichor", "mem", url)
  await page.navigate(url + "/?member=1" + hash)
  // The whole Routines tab is owner-only. A member must reach their workspace
  // Settings list with the same notice as an unknown setting, without owner links.
  await wait(`window.__phoneURL?.includes('?member=1') &&
    document.querySelector('.st-side .st-group[data-open] a[href$="/harbor/setup/general"]') &&
    document.querySelector('.st-page .st-none[role=status] h2')?.textContent === "That setting is not here"`, "member Settings fallback")
  assert(!await page.eval<boolean>(`!!document.querySelector('[data-policy-panel], [data-tab=routines], [data-setting=policies], [data-setting=schedules], a[href*="/harbor/setup/routines"], a[href="#schedules"], a[href="/schedules"]') ||
    document.body.innerText.includes("${saved.id.slice(0, 8)}") || document.body.innerText.includes("${askView.id.slice(0, 8)}")`))
  await shot("member", ".st-none")
  const denied = await inspect(page, "mem")
  assert(!denied.ok)
  assert.deepEqual(denied.views, [])
  console.log(label, "party + ask me drafts, reload, review, authorize, conflict warning, pause, revoke, history and member denial verified")
}

async function exerciseUnavailableAndLongNames(page: PageHandle, url: string, width: number) {
  const label = page.engine + "-" + width
  const wait = (expr: string, step: string) => page.waitFor(expr, label + " " + step, 40_000)
  await page.setViewport(width, width === 360 ? 640 : 844, "dark", false, width < 1000)
  await page.setCookie("ichor", "olive", url)
  await page.navigate(url + "/" + hash)
  await wait("document.querySelector('.pol-bar-status')?.textContent.includes('Connected')", "connected unavailable")
  await wait(`[...document.querySelectorAll('.pol-root button')].find(b => b.textContent.trim() === 'New draft')?.disabled === false`, "new draft enabled")
  await page.eval(`[...document.querySelectorAll('.pol-root button')].find(b => b.textContent.trim() === 'New draft').click()`)
  await wait("document.querySelector('[data-policy-unavailable=\"routes\"]')", "honest unavailability message")
  assert(await page.eval<boolean>("document.documentElement.scrollWidth <= innerWidth + 1"), label + " no horizontal overflow with long names")
  const bytes = await (page.screenshot?.() ?? page.picture?.())
  assert(bytes)
  writeFileSync(join(shots, label + "-unavailable-long.png"), bytes)
  console.log(label, "unavailable replacements and long workspace name verified without overflow")
}

async function run(browser: ChromiumBrowser | WebKitBrowser) {
  try {
    for (const width of [360, 390, 1440]) {
      Object.assign(workspace!, { name: "Harbor", allowed: { party: [primaryParty, "codex/opencode-go/alias", replacement] } })
      const server = await start()
      try {
        const page = await browser.newPage()
        try { await exercise(page, server.url, width) } finally { await page.close() }
      } finally { await server.close() }
    }
    // Second pass: no permitted Party alternatives and very long workspace name.
    Object.assign(workspace!, {
      name: "Harbor VeryLongWorkspaceNameWithoutSpacesForOverflowVerification2026",
      allowed: { party: [primaryParty] },
    })
    const unavailableServer = await start()
    try {
      for (const width of [360, 390, 1440]) {
        const page = await browser.newPage()
        try { await exerciseUnavailableAndLongNames(page, unavailableServer.url, width) } finally { await page.close() }
      }
    } finally { await unavailableServer.close() }
  } finally { await browser.close() }
}

const chrome = findChromium()
const webkit = findWebKit()
if (chrome) await run(await ChromiumBrowser.launch(chrome, tmpdir()))
else console.warn("Chromium unavailable. Policy page unverified in Chromium.")
if (webkit.bin) await run(await WebKitBrowser.launch(webkit.bin))
else console.warn("WebKit unavailable. Policy page unverified in WebKit.")
if (process.argv.includes("--require-browser")) assert(chrome, "Chromium required for policy page proof")
if (process.argv.includes("--require-webkit")) assert(webkit.bin, webkit.why)
