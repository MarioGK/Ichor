/** Copy this file alone to the comparison checkout and run with --raw for the baseline. */
import { findChromium, launchPage, startIchor, type Page } from "./page-kit.ts"
import type { JourneyRow } from "./journey-comparison.ts"

const accounts = { member: "alex", owner: "sam", poor: "lee" }
type Profile = keyof typeof accounts
const steps = ["history", "draft", "people", "invite", "return", "reload"] as const
const pending = "waiting@example.invalid"
const shared = "The harbour opens at sunrise"
const hidden = "Private harbour instructions"
const prior = "Earlier unsent note"
const slow = { latency: 350, download: 1024 * 1024, upload: 256 * 1024 }
const field = 'document.querySelector(".say textarea")'
const quote = JSON.stringify

async function fixture(user: string, token: string) {
  return startIchor({
    env: { ICHOR_TEST: "1", ICHOR_OWNER: "owner@example.invalid" },
    beforeStart(_, ts) {
      const at = Date.now() - 60_000
      const members = Object.values(accounts)
      for (const id of ["owner", ...members]) {
        const email = id + "@example.invalid"
        ts.seed("user", { id, name: id, email, role: id === "owner" ? "owner" : "guest", at })
        if (id === user) ts.seedSession({ token, user, email })
      }
      ts.seed("project", {
        id: "bay", name: "Bay", url: "", branch: "main", rule: "any", servers: [], push: "ask",
        models: { god: "test", leader: "test", party: "test", judge: "test", helper: "test" },
        members, owners: [accounts.owner], expected: [pending],
      })
      ts.seed("message", { id: "first", project: "bay", from: "god", at, text: shared })
      ts.seed("message", { id: "private", project: "bay", from: "god", at: at + 1, ownerOnly: true, text: hidden })
    },
  })
}

async function measure(page: Page) {
  const ms = await page.eval<number>(`(async () => {
    const start = performance.now()
    const response = await fetch("/health", {cache:"no-store", signal:AbortSignal.timeout(5000)})
    if (!response.ok || !navigator.onLine) throw Error()
    await response.arrayBuffer()
    return Math.round(performance.now() - start)
  })()`)
  if (!Number.isFinite(ms)) throw Error()
  return ms
}

function stored(user: string) {
  return `JSON.parse(localStorage.getItem(${quote("ichor.reply:" + quote([user, "bay"]))}))?.text`
}

async function write(page: Page, user: string, text: string) {
  await page.eval(`${field}.focus(); ${field}.select()`)
  await page.cdp("Input.insertText", { text })
  return page.eval<boolean>(`${field}.value === ${quote(text)} && ${stored(user)} === ${quote(text)}`)
}

// Use a second socket with the same browser session. Repeating an existing pending
// Member invitation exercises the complete order without adding anyone.
async function probe(page: Page, user: string, owner: boolean) {
  return page.eval<"allowed" | "denied" | "failed" | null>(`new Promise(resolve => {
    const ws = new WebSocket("ws://" + location.host + "/live")
    const finish = result => { clearTimeout(timer); ws.close(); resolve(result) }
    const timer = setTimeout(() => finish(null), 8000)
    ws.onerror = () => finish(null)
    ws.onmessage = event => {
      const m = JSON.parse(event.data)
      if (m.docs) {
        const p = m.docs.project?.find(p => p.id === "bay")
        if (m.me?.id !== ${quote(user)} || m.me.role !== "member" || !p ||
            !!p.projectOwner !== ${owner} || (!p.projectOwner && p.expected) ||
            event.data.includes(${quote(hidden)}) || !m.docs.message?.some(m => m.id === "first"))
          return finish("failed")
        ws.send(JSON.stringify({order:"people.add", ack:"probe", project:"bay", role:"member", email:${quote(pending)}}))
      } else if (m.ack === "probe") {
        finish(m.wrong === undefined ? "allowed" : m.wrong === "Only the owner can do that." ? "denied" : null)
      }
    }
  })`)
}

async function replay(profile: Profile): Promise<JourneyRow[]> {
  const rows: JourneyRow[] = []
  const user = accounts[profile], owner = profile === "owner", poor = profile === "poor"
  const token = crypto.randomUUID(), draft = "Unsent note for " + user
  const record = (observed: string | null, detail: string) =>
    rows.push({ profile, step: steps[rows.length]!, observed, detail })
  let reason = "Chromium unavailable"
  let page: Page | undefined
  let app: Awaited<ReturnType<typeof fixture>> | undefined
  try {
    const chromeBin = findChromium()
    if (!chromeBin) throw Error()
    page = await launchPage({ chromeBin, viewport: "phone" })
    reason = "isolated workspace unavailable"
    app = await fixture(user, token)
    const chat = app.url + "/#w/bay/chat"
    const ready = `${field}?.checkVisibility() && document.querySelector(".gchat-msg")?.checkVisibility()`
    const history = `document.querySelector(".gchat")?.innerText.includes(${quote(shared)}) &&
      !document.body.innerText.includes(${quote(hidden)})`
    await page.cdp("Emulation.setFocusEmulationEnabled", { enabled: true })
    await page.cdp("Network.setCookie", { url: app.url, name: "ichor", value: token, httpOnly: true })
    await page.goto(app.url + "/health")
    reason = "online measurement unavailable"
    const baseline = await measure(page)
    let network = `online ${baseline}ms`
    let impaired = 0
    if (poor) {
      reason = "slow connection unverified"
      await page.setNetwork(slow)
      impaired = await measure(page)
      network += `, latency ${slow.latency}ms down ${slow.download} up ${slow.upload} B/s, measured ${impaired}ms`
      if (impaired < baseline + 200 || impaired < 300) {
        reason += ": " + network
        throw Error()
      }
    }
    reason = "shared chat unavailable, " + network
    await page.goto(chat, 30000)
    await page.waitFor(ready, { timeout: 20000 })
    let initial = await page.eval<boolean>(`${field}.value === "" && !${stored(user)}`)
    if (owner) {
      reason = "prior visit or return unavailable"
      const saved = await write(page, user, prior)
      await page.goto("about:blank")
      await page.goto(chat)
      await page.waitFor(ready)
      initial = initial && saved && await page.eval<boolean>(`${field}.value === ${quote(prior)} && ${stored(user)} === ${quote(prior)}`)
    }
    const visible = await page.eval<boolean>(history)
    record(initial && visible ? "visible" : "failed",
      `${network}, shared history and privacy ${visible ? "verified" : "failed"}, ${owner ? "prior visit draft restored" : "fresh Member"}=${initial}`)

    reason = "draft evidence unavailable"
    record(await write(page, user, draft) ? "saved" : "lost", "composer and personal storage compared")
    reason = "People roster unavailable"
    await page.eval('location.hash = "w/bay/setup/people"')
    const self = `document.querySelector('[data-person="${user}"]')`
    await page.waitFor(`${self}?.checkVisibility()`)
    const roster = await page.eval<boolean>(`${self}.innerText.includes("(you)") &&
      !${self}.hasAttribute("data-global-owner") && (${self}.dataset.role === "owner") === ${owner} &&
      !document.body.innerText.includes(${quote(hidden)})`)
    record(roster ? "visible" : "failed", "signed-in roster row and project role compared")

    reason = "invitation evidence unavailable"
    const ui = await page.eval<string>(`(() => {
      const form = document.querySelector(".people-invite-form")
      if (!form) return "denied"
      return form.querySelector('input[type=email]:enabled')?.checkVisibility() &&
        form.querySelector('button[type=submit]:enabled')?.checkVisibility() &&
        !form.querySelector("select") ? "allowed" : "failed"
    })()`)
    const server = await probe(page, user, owner)
    const project = app.ts.get("project", "bay")
    const unchanged = project && quote(project.members) === quote(Object.values(accounts)) &&
      quote(project.owners) === quote([accounts.owner]) && quote(project.expected) === quote([pending])
    const contradiction = ui === "failed" || !unchanged || (server !== null && ui !== server)
    record(contradiction ? "failed" : server,
      `Member invite UI=${ui} server=${server ?? "no definitive acknowledgement"}, roster unchanged=${!!unchanged}`)

    reason = "return to chat unavailable"
    await page.eval('location.hash = "w/bay/chat"')
    for (const step of ["return", "reload"]) {
      let condition = network
      if (step === "reload") {
        if (poor) {
          reason = "online recovery unverified"
          await page.setNetwork("online")
          const recovered = await measure(page)
          condition = `online recovery ${recovered}ms after ${impaired}ms`
          if (recovered + 200 > impaired) {
            reason += ": " + condition
            throw Error()
          }
        }
        reason = "reload unavailable, " + condition
        await page.reload()
      }
      await page.waitFor(ready)
      const restored = await page.eval<boolean>(`(${history}) && ${field}.value === ${quote(draft)} &&
        ${stored(user)} === ${quote(draft)}`)
      const unsent = app.ts.docs("message").every(m => m.text !== draft && m.text !== prior)
      record(restored && unsent ? "restored" : "lost", `${condition}, history and personal draft=${restored}, unsent=${unsent}`)
    }
  } catch {
    // Never print browser exceptions, raw socket replies, cookies or server logs.
    while (rows.length < steps.length) record(null, reason)
  } finally {
    try {
      if (poor) await page?.setNetwork("online")
    } finally {
      try { await page?.close() } finally { await app?.close() }
    }
  }
  return rows
}

export async function runJourney(): Promise<JourneyRow[]> {
  const rows: JourneyRow[] = []
  for (const profile of ["member", "owner", "poor"] as const) rows.push(...await replay(profile))
  return rows
}

if (import.meta.main) {
  try {
    const rows = await runJourney()
    if (process.argv.includes("--raw")) {
      console.log(JSON.stringify(rows))
      if (rows.some(r => !r.observed || ["failed", "lost"].includes(r.observed) ||
        (r.step === "invite" && r.observed !== (r.profile === "owner" ? "allowed" : "denied")))) process.exitCode = 1
    } else {
      const { compareJourney } = await import("./journey-comparison.ts")
      const result = compareJourney(rows)
      console.log(result.text.slice(0, 4000))
      for (const row of rows) console.log(row.profile, row.step, row.detail.slice(0, 240))
      if (result.regressions || result.unavailable) process.exitCode = 1
    }
  } catch {
    console.error("Journey unavailable: setup, cleanup or comparison failed")
    process.exitCode = 1
  }
}
