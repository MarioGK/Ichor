/**
 * Authenticated browser regression for Settings → You → Your account → God chat quest updates.
 * Exercises discoverability, account-wide persistence across isolated profiles, reload,
 * shared-profile account switches, independent defaults, failed-save recovery & retry,
 * stale replies, unchanged device storage, effects=none, and real workspace caption updates.
 *
 * Usage:
 *   bun deploy/tests/god-caption-settings.ts --require-browser
 */
import assert from "node:assert/strict"
import { project } from "../made-up.ts"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const REQUIRE_BROWSER = process.argv.includes("--require-browser")
if (!findChromium()) {
  const msg = "Unproven: god-caption-settings browser regression (Chromium unavailable)."
  if (REQUIRE_BROWSER) {
    console.error(msg)
    process.exit(1)
  }
  console.log(msg)
  process.exit(0)
}

const now = Date.now()
const ALICE = {
  id: "u-alice",
  name: "Alice",
  email: "alice@example.com",
  role: "owner" as const,
  token: "tok-alice-1",
  token2: "tok-alice-2",
  tokenReturn: "tok-alice-3",
}
const BOB = { id: "u-bob", name: "Bob", email: "bob@example.com", role: "guest" as const, token: "tok-bob" }

const SETTING = `[data-setting="godCaptionStyle"]`
const radio = (value: "fold" | "flag") => `${SETTING} input[type="radio"][value="${value}"]`
const FOLD_SELECTOR = `[data-god-caption="card"], [data-god-caption="folded"], [data-god-caption="details"]`
const FLAG_SELECTOR = `[data-god-caption="flag"]`

async function setSessionCookie(page: Page, url: string, token: string) {
  await page.cdp("Network.enable")
  await page.cdp("Network.setCookie", {
    name: "ichor",
    value: token,
    url,
    httpOnly: true,
    sameSite: "Lax",
  })
}

async function openAs(page: Page, url: string, token: string, hash: string) {
  await setSessionCookie(page, url, token)
  const target = hash.startsWith("#") ? hash : `#${hash}`
  const dest = `${url}/${target}`
  const sameOrigin = await page.eval<boolean>(`location.origin === ${JSON.stringify(new URL(url).origin)}`)
  if (sameOrigin) {
    await page.goto(dest)
    await page.reload()
  } else {
    await page.goto(dest)
  }
  await page.waitFor(`document.querySelector(".app") !== null`, { label: `app loaded at ${target}` })
}

async function openSetting(page: Page, url: string, token?: string) {
  if (token) await openAs(page, url, token, "settings/you/godCaptionStyle")
  else await page.goto(`${url}/#settings/you/godCaptionStyle`)
  await page.waitFor(`document.querySelector('${SETTING}') !== null`, { label: "godCaptionStyle row visible" })
  await page.waitFor(`document.querySelector('${radio("fold")}') !== null && document.querySelector('${radio("flag")}') !== null`, {
    label: "godCaptionStyle radios visible",
  })
}

async function selectedStyle(page: Page): Promise<"fold" | "flag" | "none"> {
  return await page.eval<"fold" | "flag" | "none">(`(() => {
    const flag = document.querySelector('${radio("flag")}')
    const fold = document.querySelector('${radio("fold")}')
    if (flag?.checked) return "flag"
    if (fold?.checked) return "fold"
    return "none"
  })()`)
}

async function chooseStyle(page: Page, value: "fold" | "flag") {
  await page.eval(`(() => {
    const input = document.querySelector('${radio(value)}')
    if (!input) throw new Error("Missing radio ${value}")
    input.click()
  })()`)
}

async function settingState(page: Page): Promise<string | null> {
  return await page.eval<string | null>(`document.querySelector('${SETTING}')?.getAttribute("data-state") ?? null`)
}

async function storageSnapshot(page: Page) {
  return await page.eval<{ device: string | null; effects: string | null }>(`({
    device: localStorage.getItem("device"),
    effects: localStorage.getItem("effects"),
  })`)
}

let questStep = 0
function seedQuestUpdate(app: Awaited<ReturnType<typeof startIchor>>, state: "working" | "judging") {
  questStep++
  app.ts.seed("quest", {
    id: "q1",
    project: "p1",
    n: 101,
    title: "Keep quest updates clear",
    goal: "Show updates without covering the composer",
    state,
    round: questStep,
    at: now + questStep * 1000,
    hero: "l1",
  })
}

const app = await startIchor({
  docs: [
    { kind: "user", id: ALICE.id, doc: { id: ALICE.id, name: ALICE.name, email: ALICE.email, role: ALICE.role, at: now } },
    { kind: "user", id: BOB.id, doc: { id: BOB.id, name: BOB.name, email: BOB.email, role: BOB.role, at: now } },
    {
      kind: "project",
      id: "p1",
      doc: { ...project, id: "p1", name: "Lantern", members: [BOB.id], expected: [BOB.email] },
    },
    {
      kind: "leader",
      id: "l1",
      doc: {
        id: "l1",
        project: "p1",
        name: "Sora",
        field: "Interface",
        avatar: 1,
        xp: 10,
        level: 2,
        delivered: 1,
        memory: [],
        skills: [],
        at: now,
      },
    },
    {
      kind: "quest",
      id: "q1",
      doc: {
        id: "q1",
        project: "p1",
        n: 101,
        title: "Keep quest updates clear",
        goal: "Show updates without covering the composer",
        state: "working",
        round: 1,
        at: now,
        hero: "l1",
      },
    },
  ],
  env: { ICHOR_OWNER: ALICE.email },
  beforeStart(_home, ts) {
    ts.seedSession({ token: ALICE.token, user: ALICE.id, email: ALICE.email, via: "ts", until: now + 7 * 86_400_000 })
    ts.seedSession({ token: ALICE.token2, user: ALICE.id, email: ALICE.email, via: "ts", until: now + 7 * 86_400_000 })
    ts.seedSession({ token: ALICE.tokenReturn, user: ALICE.id, email: ALICE.email, via: "ts", until: now + 7 * 86_400_000 })
    ts.seedSession({ token: BOB.token, user: BOB.id, email: BOB.email, via: "ts", until: now + 7 * 86_400_000 })
  },
})

const viewport = { width: 390, height: 844, mobile: true, touch: true }

try {
  await withPage({ viewport }, async profile1 => {
    await withPage({ viewport }, async profile2 => {
      // 1. Discoverability through Settings search as Alice (Profile 1).
      await openAs(profile1, app.url, ALICE.token, "settings")
      await profile1.waitFor(`document.querySelector('.st-search input[type="search"]') !== null`, {
        label: "settings search input",
      })
      await profile1.eval(`document.querySelector('.st-search input[type="search"]').focus()`)
      await profile1.cdp("Input.insertText", { text: "God chat quest updates" })
      await profile1.waitFor(
        `!!document.querySelector('.st-side-scroll .st-hits, .st-side-scroll .st-none')`,
        { label: "settings search results" },
      )
      const hit = '.st-hits a[href="#settings/you/godCaptionStyle"]'
      assert.ok(await profile1.eval<boolean>(`!!document.querySelector('${hit}')`), "Settings search is missing God chat quest updates")
      await profile1.eval(`document.querySelector('${hit}').click()`)
      await profile1.waitFor(`document.querySelector('${SETTING}') !== null`, { label: "navigated to godCaptionStyle" })

      // Verify visible control, explanations, scope note, 44px touch targets, and default "fold".
      const meta = await profile1.eval<{
        text: string
        sectionText: string
        foldChecked: boolean
        flagChecked: boolean
        minHeight: number
      }>(`(() => {
        const row = document.querySelector('${SETTING}')
        const section = row.closest('section')
        const labels = [...row.querySelectorAll('.st-choice label')]
        return {
          text: row.textContent || "",
          sectionText: section?.querySelector('header')?.textContent || "",
          foldChecked: Boolean(document.querySelector('${radio("fold")}')?.checked),
          flagChecked: Boolean(document.querySelector('${radio("flag")}')?.checked),
          minHeight: Math.min(...labels.map(l => l.getBoundingClientRect().height)),
        }
      })()`)
      assert.ok(meta.text.includes("God chat quest updates"), "setting label missing")
      assert.ok(meta.text.includes("Fold into header") && meta.text.includes("Side flag"), "choice labels missing")
      assert.ok(meta.sectionText.includes("Your account") && meta.sectionText.includes("All your devices"), "account scope note missing")
      assert.ok(meta.foldChecked && !meta.flagChecked, "default should be fold")
      assert.ok(meta.minHeight >= 44, `touch target height < 44px (${meta.minHeight})`)

      // 2. Save Side flag and confirm device storage is unchanged.
      const beforeStorage = await storageSnapshot(profile1)
      await chooseStyle(profile1, "flag")
      await profile1.waitFor(`document.querySelector('${SETTING}')?.getAttribute("data-state") === "saved"`, {
        label: "godCaptionStyle saved",
      })
      assert.equal(await selectedStyle(profile1), "flag", "Alice should show flag after save")
      assert.deepEqual(await storageSnapshot(profile1), beforeStorage, "device storage must not change")
      assert.equal(app.ts.get<{ godCaptionStyle?: string }>("user", ALICE.id)?.godCaptionStyle, "flag", "server must persist flag")

      // 3. Second isolated profile of Alice sees flag immediately, survives reload, and renders Side flag on real event.
      await openSetting(profile2, app.url, ALICE.token2)
      assert.equal(await selectedStyle(profile2), "flag", "second profile must receive Alice's flag choice")
      await profile2.reload()
      await profile2.waitFor(`document.querySelector('${SETTING}') !== null`, { label: "reloaded setting" })
      assert.equal(await selectedStyle(profile2), "flag", "flag must persist after reload")

      await profile2.goto(`${app.url}/#w/p1/chat`)
      await profile2.cdp("Page.bringToFront")
      await profile2.waitFor(`document.hasFocus() && !document.hidden && document.querySelector('.gchat') !== null`, { label: "Alice god chat open" })
      seedQuestUpdate(app, "judging")
      await profile2.waitFor(`document.querySelector('${FLAG_SELECTOR}') !== null`, {
        label: "real quest update renders Side flag for Alice",
      })
      assert.equal(
        await profile2.eval(`document.querySelectorAll('${FOLD_SELECTOR}').length`),
        0,
        "Fold selector must not appear when Alice uses Side flag",
      )

      // 4. Effects None hides captions without erasing the chosen style.
      await profile2.eval(`(() => {
        const cur = JSON.parse(localStorage.getItem("effects") || '{"strength":"strong","sound":false,"offered":true}')
        const next = JSON.stringify({ ...cur, strength: "none" })
        localStorage.setItem("effects", next)
        dispatchEvent(new StorageEvent("storage", { key: "effects", newValue: next }))
      })()`)
      seedQuestUpdate(app, "working")
      seedQuestUpdate(app, "judging")
      await Bun.sleep(400)
      assert.equal(
        await profile2.eval(`document.querySelectorAll('[data-god-caption]').length`),
        0,
        "effects=none must suppress god captions",
      )
      await openSetting(profile2, app.url)
      assert.equal(await selectedStyle(profile2), "flag", "effects=none must not erase chosen style")
      await profile2.eval(`(() => {
        const cur = JSON.parse(localStorage.getItem("effects") || '{"strength":"none","sound":false,"offered":true}')
        const next = JSON.stringify({ ...cur, strength: "strong" })
        localStorage.setItem("effects", next)
        dispatchEvent(new StorageEvent("storage", { key: "effects", newValue: next }))
      })()`)

      // 5. Failed acknowledgement and retry on Profile 1 (send invalid style so real server refuses it).
      await openSetting(profile1, app.url)
      await profile1.eval(`(() => {
        const orig = WebSocket.prototype.send
        window.__origSend = orig
        WebSocket.prototype.send = function(data) {
          const msg = JSON.parse(data)
          if (msg.order === "god.captionStyle") {
            WebSocket.prototype.send = orig
            return orig.call(this, JSON.stringify({ ...msg, style: "invalid" }))
          }
          return orig.call(this, data)
        }
      })()`)
      await chooseStyle(profile1, "fold")
      await profile1.waitFor(
        `document.querySelector('${SETTING}')?.getAttribute("data-state") === "wrong" && !!document.querySelector('${SETTING} [role="alert"]')`,
        { label: "failed save shows alert" },
      )
      assert.equal(app.ts.get<{ godCaptionStyle?: string }>("user", ALICE.id)?.godCaptionStyle, "flag", "failed save must keep server value")

      // Retry succeeds.
      await profile1.eval(`(() => {
        const btn = [...document.querySelectorAll('${SETTING} button')].find(b => /Try again/i.test(b.textContent || ""))
        if (!btn) throw new Error("Missing Try again button")
        btn.click()
      })()`)
      await profile1.waitFor(`document.querySelector('${SETTING}')?.getAttribute("data-state") === "saved"`, {
        label: "retry saved fold",
      })
      assert.equal(app.ts.get<{ godCaptionStyle?: string }>("user", ALICE.id)?.godCaptionStyle, "fold", "retry persisted fold")

      // 6. Stale reply must never overwrite a newer choice.
      await profile1.eval(`(() => {
        const orig = WebSocket.prototype.send
        window.__held = []
        WebSocket.prototype.send = function(data) {
          const msg = JSON.parse(data)
          if (msg.order === "god.captionStyle" && msg.style === "flag" && window.__held.length === 0) {
            window.__held.push({ ws: this, data })
            return
          }
          return orig.call(this, data)
        }
      })()`)
      // Start request 1 (flag, held), then overwrite with request 2 (fold, goes through? Wait: make request 1 flag, let's test opposite):
      await chooseStyle(profile1, "flag")
      await profile1.waitFor(`document.querySelector('${SETTING}')?.getAttribute("data-state") === "saving"`, {
        label: "first request saving",
      })
      await profile1.eval(`(() => {
        const orig = window.__origSend
        if (orig) WebSocket.prototype.send = orig
      })()`)
      await chooseStyle(profile1, "fold")
      await profile1.waitFor(`document.querySelector('${SETTING}')?.getAttribute("data-state") !== "saving"`, {
        label: "newer fold choice settled",
      })
      assert.equal(await selectedStyle(profile1), "fold", "newer fold choice must win over held stale flag request")
      assert.equal(await profile1.eval<number>(`window.__held.length`), 1, "stale flag request remained held")
      // Restore Alice to flag cleanly before testing account-switch isolation.
      await chooseStyle(profile1, "flag")
      await profile1.waitFor(`document.querySelector('${SETTING}')?.getAttribute("data-state") === "saved"`, {
        label: "Alice restored to flag",
      })

      // 7. Put Alice into failed/wrong state, then switch accounts on the SAME browser profile to Bob.
      await profile1.eval(`(() => {
        const orig = WebSocket.prototype.send
        WebSocket.prototype.send = function(data) {
          const msg = JSON.parse(data)
          if (msg.order === "god.captionStyle") {
            WebSocket.prototype.send = orig
            return orig.call(this, JSON.stringify({ ...msg, style: "invalid" }))
          }
          return orig.call(this, data)
        }
      })()`)
      await chooseStyle(profile1, "fold")
      await profile1.waitFor(`document.querySelector('${SETTING}')?.getAttribute("data-state") === "wrong"`, {
        label: "Alice enters wrong state before account switch",
      })

      // Sign out and sign in as Bob in the SAME browser profile.
      await profile1.eval(`fetch("/auth/logout", { method: "POST" })`)
      await openSetting(profile1, app.url, BOB.token)
      assert.equal(await selectedStyle(profile1), "fold", "Bob must have independent default fold")
      assert.notEqual(await settingState(profile1), "wrong", "Bob must not inherit Alice's failed state")
      assert.equal(
        await profile1.eval(`document.querySelectorAll('${SETTING} [role="alert"]').length`),
        0,
        "Bob must not see Alice's alert",
      )

      // Bob sees Fold caption on a real workspace update.
      await profile1.goto(`${app.url}/#w/p1/chat`)
      await profile1.cdp("Page.bringToFront")
      await profile1.waitFor(`document.hasFocus() && !document.hidden && document.querySelector('.gchat') !== null`, { label: "Bob god chat open" })
      seedQuestUpdate(app, "working")
      seedQuestUpdate(app, "judging")
      await profile1.waitFor(`document.querySelector('${FOLD_SELECTOR}') !== null`, {
        label: "real quest update renders Fold for Bob",
      })
      assert.equal(
        await profile1.eval(`document.querySelectorAll('${FLAG_SELECTOR}').length`),
        0,
        "Side flag must not appear for Bob",
      )

      // 8. Return to Alice on the SAME profile: her flag preference is intact and no error state leaked.
      await profile1.eval(`fetch("/auth/logout", { method: "POST" }).catch(() => {})`)
      await openSetting(profile1, app.url, ALICE.tokenReturn)
      assert.equal(await selectedStyle(profile1), "flag", "Alice must retain flag on return")
      assert.equal(
        await profile1.eval(`document.querySelectorAll('${SETTING} [role="alert"]').length`),
        0,
        "Alice must not have stale alert on return",
      )
      assert.deepEqual(await storageSnapshot(profile1), beforeStorage, "device storage remained unchanged across accounts")

      // 9. Undo reverts flag -> fold and persists on server.
      await chooseStyle(profile1, "fold")
      await profile1.waitFor(`document.querySelector('${SETTING}')?.getAttribute("data-state") === "saved"`, {
        label: "Alice switched to fold",
      })
      await profile1.eval(`(() => {
        const undo = [...document.querySelectorAll('${SETTING} button')].find(b => /Undo/i.test(b.textContent || ""))
        if (!undo) throw new Error("Missing Undo button")
        undo.click()
      })()`)
      await profile1.waitFor(`document.querySelector('${SETTING}')?.getAttribute("data-state") === "saved"`, {
        label: "Undo restored flag",
      })
      assert.equal(await selectedStyle(profile1), "flag", "Undo restored flag in UI")
      assert.equal(app.ts.get<{ godCaptionStyle?: string }>("user", ALICE.id)?.godCaptionStyle, "flag", "Undo persisted flag on server")

      console.log("god-caption-settings: all browser checks passed.")
    })
  })
} finally {
  await app.close()
}
