/** Ichor looks at its own page after going live: today's page is well in its eyes, and the session for it can only look and ends after it. */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeTs } from "../fake-ts.ts"
import { checkBrowserCleanup, optionalBrowserMissing, waitForSession } from "./_release-browser.ts"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const home = mkdtempSync(join(tmpdir(), "ichor-try-own-")), port = freePort(), url = `http://127.0.0.1:${port}`, now = Date.now()
process.env.ICHOR_HOME = home; process.env.HOME = home
delete process.env.ICHOR_ORIGIN
const ts = fakeTs({
  // Exercise the real confirmation read after the test process has flushed
  // its delete. Hold only the fake store's 404, never the app's /live answer.
  async intercept(path, respond) {
    const response = await respond()
    if (response.status === 404 && path.includes("/private_kv/documents/sessions__")) await Bun.sleep(250)
    return response
  },
})
Object.assign(process.env, ts.env)
const put = (kind: string, doc: { id: string }) => ts.seed(kind, doc)
const m = "claudeAgent/a:low"
put("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 } as never)
put("project", { id: "harbor", name: "Harbor", url: "https://example.invalid/h.git", branch: "main", rule: "any", servers: [], push: "ask", models: { god: m, leader: m, party: m, judge: m, helper: m } } as never)
put("project", { id: "quarry", name: "Quarry", url: "https://example.invalid/q.git", branch: "main", rule: "any", servers: [], push: "ask", models: { god: m, leader: m, party: m, judge: m, helper: m } } as never)
put("quest", { id: "q1", n: 1, project: "harbor", title: "Paint the pier", goal: "Blue", state: "working", round: 1, at: now } as never)
const app = Bun.spawn([process.execPath, "src/main.ts"], { cwd: `${import.meta.dir}/../..`, stdout: "ignore", stderr: "inherit", env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_PORT: `${port}`, ICHOR_HOST: "127.0.0.1", ICHOR_OWNER: "owner@example.invalid", ICHOR_EMPTY: "1", ...ts.env } })
let code = 0, completed = false
try {
  let ready = false
  for (const end = Date.now() + 40_000; app.exitCode === null && Date.now() < end; await Bun.sleep(50)) {
    ready = await fetch(`${url}/health`).then(r => r.ok, () => false)
    if (ready) break
  }
  need(ready && app.exitCode === null, "Ichor does not start.")
  const { openStore } = await import("../../src/store.ts")
  await openStore()
  const { endTry, openTry } = await import("../../src/auth.ts"), { runBrowserLocally } = await import("../../src/tryout.ts"), { clear, judge } = await import("../../src/live-try.ts")
  const { settledPrivate } = await import("../../src/private-store.ts")
  const { byAgent } = await import("../../src/servers.ts")
  const previousRunner = byAgent.run
  const { cookie } = openTry(), as = (path: string, init: RequestInit = {}) => fetch(url + path, { ...init, headers: { cookie, origin: url } })
  const liveStatus = async () => (await as("/live")).status
  let ws: WebSocket | undefined
  try {
    byAgent.run = async (_, __, env) => { env.TMPDIR = home; return undefined }
    await settledPrivate(2_000)

    // An authenticated request without an upgrade gets 400. Revocation must return 401.
    need(await waitForSession(liveStatus, 400), "The app did not receive the read-only session.")

    // It can look, and nothing else.
    need((await as("/quota/refresh", { method: "POST" })).status === 403 && (await as("/media?project=harbor&name=x.txt", { method: "POST", body: "x" })).status === 403, "The session can send something.")
    const told: any[] = []
    ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: url } } as never)
    ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
    const hears = async (what: string, f: (x: any) => unknown) => { for (const end = Date.now() + 8_000; Date.now() < end; await Bun.sleep(10)) if (told.some(f)) return; throw new Error(what) }
    await hears("The session sees nothing.", x => x.docs?.project?.length === 2)
    ws.send(JSON.stringify({ order: "project", id: "harbor", name: "Changed" }))
    await hears("The session can change something.", x => x.wrong === "This session can only look.")
    ws.close()

    const good = await runBrowserLocally({ url, cookie, space: "harbor", totalMs: 60_000, retryMs: 30_000 })
    if (!optionalBrowserMissing(good)) {
      need(good.ok && good.tried.how === "browser", `The browser did not look: ${JSON.stringify(good)}`)
      need(["page", "signin", "chat", "board"].every(w => good.tried.checks.some(c => c.what === w && c.ok)), `Today's page looks broken to it: ${JSON.stringify(good.tried.checks)}`)
      need(clear(good.tried) && !judge(good.tried).hard.length && !judge(good.tried).soft.length, "A page that is well must cause nothing.")
      endTry(cookie)
      await settledPrivate(2_000)
      need(await waitForSession(liveStatus, 401), "The session goes on after its end.")
      // The 401 is final. Keep the full render window, but never reload a revoked session.
      const out = await runBrowserLocally({ url, cookie, totalMs: 60_000, retryMs: 30_000, retries: 0 })
      need(out.ok && out.tried.how === "browser" && out.tried.checks.some(c => c.what === "signin" && !c.ok && /asked to sign in/i.test(c.saw)) && judge(out.tried, good.tried).hard.length, `A page that lets nobody in must be a hard fault: ${JSON.stringify(out)}`)
      need(!judge(out.tried, out.tried).hard.length, "What was so before is no fault of the new version.")
      need(await liveStatus() === 401, "The session goes on after its end.")
      completed = true
    }
  } finally {
    if (previousRunner) byAgent.run = previousRunner
    else delete byAgent.run
    ws?.close()
    endTry(cookie)
    await settledPrivate(2_000)
    checkBrowserCleanup(home)
  }
} catch (e) { console.error(e); code = 1 }
app.kill(9); await app.exited; await ts.close(); rmSync(home, { recursive: true, force: true })
if (!code && completed) console.log("Chromium try-own passed: HTTP and WebSocket read-only, signed in, revoked 401, signed-out hard fault, cleanup.")
process.exit(code)
