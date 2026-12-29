/** A page opened during a reset must see the same state and recovery as a page already open. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { findChromium, launchPage } from "../page-kit.ts"
import { freePort } from "../side.ts"
import { storeFaults } from "../store-faults.ts"

if (process.argv[2] === "--serve-banner") {
  assert.match(process.env.TS_URL!, /^http:\/\/127\.0\.0\.1:\d+$/)
  await import("../../src/main.ts")
  const store = await import("../../src/store.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  await store.settled()
  process.on("message", message => {
    if (message === "private") privateTable("banner").set("test", { text: "sample" })
    else if (message === "brief" || message === "long") store.save("room", { id: message, name: "Sample", members: [], gods: [] })
  })
  process.send?.("ready")
} else {
  type Status = { kind: string; ok: boolean; checking?: true; why?: string }
  const home = mkdtempSync(join(tmpdir(), "ichor-store-banner-"))
  writeFileSync(join(home, "automation-paused"), "")
  const origin = "http://127.0.0.1:" + freePort()
  const driver = await storeFaults()
  const { ts, hooks } = driver
  const tokens = { owner: crypto.randomUUID(), guest: crypto.randomUUID() }
  for (const role of ["owner", "guest"] as const) {
    const email = role + "@example.invalid"
    ts.seed("user", { id: role, name: role, email, role, at: 1 })
    ts.seedSession({ user: role, email, token: tokens[role] })
  }
  ts.seed("project", { id: "sample", name: "Sample", url: "https://example.invalid/sample",
    branch: "main", rule: "any", members: ["guest"], servers: [], push: "alone", models: {} })
  const blocked = new Set<string>()
  hooks.before = ops => ops.some(op => blocked.has(op.id)) ? "unavailable" : undefined
  let ready = false
  const child = Bun.spawn([process.execPath, import.meta.path, "--serve-banner"], {
    env: { ...driver.env, PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_EMPTY: "1",
      ICHOR_HOST: "127.0.0.1", ICHOR_PORT: new URL(origin).port, ICHOR_ORIGIN: origin, ICHOR_DEV: "1",
      ICHOR_TEST: "1", ICHOR_OWNER: "owner@example.invalid" },
    ipc(message) { if (message === "ready") ready = true },
    stdout: "ignore", stderr: "pipe",
  })
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 120_000)
  const errors = new Response(child.stderr).text()
  const sockets: WebSocket[] = []
  const until = async (check: () => boolean | Promise<boolean>, label: string, ms = 10_000) => {
    const end = performance.now() + ms
    while (!await check()) {
      assert.equal(child.exitCode, null, "test server exited before " + label)
      assert.ok(performance.now() < end, label)
      await Bun.sleep(20)
    }
  }
  async function connect(who: keyof typeof tokens) {
    const frames: Status[] = []
    const ws = new WebSocket(origin.replace("http", "ws") + "/live",
      { headers: { cookie: "ichor=" + tokens[who], origin } } as never)
    sockets.push(ws)
    ws.onmessage = event => {
      const m = JSON.parse(String(event.data))
      if (m.store) frames.push(m.store)
    }
    await until(() => !!frames.length, who + " hello")
    return frames
  }
  const healthy = async () => {
    const response = await fetch(origin + "/health")
    const { store } = await response.json() as { store: Status }
    assert.deepEqual(Object.keys(store).sort(), ["kind", "ok"])
    return store.ok
  }
  let page: Awaited<ReturnType<typeof launchPage>> | undefined
  try {
    await until(() => ready, "server startup", 45_000)
    const current = await connect("owner")
    const guest = await connect("guest")
    assert.deepEqual(current, [{ kind: "terrascale", ok: true }])
    if (findChromium()) {
      page = await launchPage()
      await page.cdp("Network.setCookie", { name: "ichor", value: tokens.owner, url: origin })
      await page.setViewport({ width: 360, height: 800, mobile: true, touch: true })
      await page.goto(origin + "/#w/sample", 45_000)
      await page.waitFor('document.querySelector(".app") && document.fonts.status === "loaded"', { label: "signed in", timeout: 30_000 })
      await page.waitFor('!!document.querySelector(".gchat .write textarea")', { label: "composer", timeout: 30_000 })
      await page.eval(`document.querySelector(".gchat .write textarea").focus()
        window.warnings = 0
        new MutationObserver(records => {
          for (const record of records) for (const added of record.addedNodes) {
            if (added.matches?.(".gt-store")) window.warnings++
          }
        }).observe(document.getElementById("app"), { childList: true, subtree: true })`)
      await page.keys("Keep this draft")
    } else if (process.argv.includes("--require-browser")) throw new Error("Chrome is required")
    blocked.add("brief")
    child.send("brief")
    await until(async () => !await healthy(), "failed write")
    const newcomer = await connect("owner")
    assert.equal(newcomer[0]?.ok, false)
    blocked.clear()
    await until(healthy, "acknowledgment")
    console.log("After a brief failed write, /health is healthy again. New tab hello", JSON.stringify(newcomer[0]))
    try {
      await until(() => newcomer.at(-1)?.ok === true, "new tab never received recovery", 6_500)
    } finally { console.log("New tab frames", JSON.stringify(newcomer)) }
    assert.equal(newcomer[0]?.checking, true)
    assert.deepEqual(current.slice(1), newcomer)
    assert.equal(newcomer.length, 2)
    assert.ok(ts.get("room", "brief"))
    if (page) assert.equal(await page.eval('window.warnings'), 0)

    blocked.add("long")
    blocked.add("banner__k_test")
    child.send("long")
    child.send("private")
    await until(() => driver.attempts.some(batch => batch.some(op => op.id === "banner__k_test")), "private write")
    await until(() => current.at(-1)?.checking === true, "checking, no warning yet")
    const during = await connect("guest")
    assert.deepEqual(during[0], { kind: "terrascale", ok: false, checking: true })
    if (page) assert.equal(await page.eval('window.warnings'), 0)
    await until(() => current.at(-1)?.ok === false && !current.at(-1)?.checking, "continuous failure announced")
    const late = await connect("owner")
    assert.deepEqual(late[0], current.at(-1))
    assert.ok(late[0]?.why)
    assert.deepEqual(during.at(-1), { kind: "terrascale", ok: false })
    if (page) {
      for (const [width, height] of [[360, 800], [390, 844], [1440, 900]] as const) {
        await page.setViewport({ width, height, mobile: width < 600, touch: width < 600 })
        await page.waitFor('document.querySelector(".gt-store") && document.documentElement.clientWidth === ' + width)
        const bounds: { fits: boolean; text: string; height: number } = await page.eval(`(() => {
          const bars = document.querySelectorAll(".gt-store")
          const bar = bars[0], r = bar.getBoundingClientRect(), app = document.querySelector(".app").getBoundingClientRect()
          return { text: bar.innerText, height: r.height, fits: bars.length === 1 && r.height > 0 && r.left >= 0 &&
            r.right <= innerWidth && r.bottom <= app.top + 1 && app.bottom <= innerHeight + 1 &&
            document.documentElement.scrollWidth <= innerWidth && bar.scrollWidth <= bar.clientWidth }
        })()`)
        console.log("Chrome", width, JSON.stringify(bounds))
        if (process.env.SHOTS) await page.shot(join(process.env.SHOTS, "store-" + width + ".png"))
        assert.ok(bounds.fits)
        assert.match(bounds.text, /Waiting for TerraScale to confirm changes/)
        assert.match(bounds.text, /retrying/i)
        assert.match(bounds.text, /restart/i)
      }
    }
    blocked.delete("long")
    await until(() => !!ts.get("room", "long"), "public recovery", 15_000)
    assert.equal(await healthy(), false, "private failure remains")
    assert.equal(late.length, 1)
    blocked.clear()
    await until(healthy, "both stores confirmed", 20_000)
    await until(() => [late, current, newcomer, guest, during].every(x => x.at(-1)?.ok), "all tabs healthy")
    assert.equal(ts.privateRows("banner").length, 1)
    assert.equal(late.length, 2)
    assert.equal(current.length, 6)
    assert.deepEqual(current.slice(1), newcomer)
    assert.ok(guest.every(x => !("why" in x)))
    assert.deepEqual(guest.slice(3), during)
    assert.deepEqual(driver.errors, [])
    if (page) {
      await page.waitFor('!document.querySelector(".gt-store")', { label: "banner cleared without reloading" })
      assert.equal(await page.eval("window.warnings"), 1)
      assert.equal(await page.eval('document.querySelector(".gchat .write textarea").value'), "Keep this draft")
      console.log("One visible warning, no transient flash. Draft retained without reloading.")
      if (process.env.SHOTS) await page.shot(join(process.env.SHOTS, "store-recovered.png"))
    }
    console.log("Owner frames", JSON.stringify(current))
    console.log("Member frames", JSON.stringify(guest))
    console.log("Only the last acknowledgment cleared the warning. All five sockets recovered.")
  } finally {
    clearTimeout(watchdog)
    for (const ws of sockets) ws.close()
    if (page) await page.close()
    if (child.exitCode === null) child.kill("SIGKILL")
    await child.exited
    await errors
    await driver.close()
    rmSync(home, { recursive: true, force: true })
  }
}
