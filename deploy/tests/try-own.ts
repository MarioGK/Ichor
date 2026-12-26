/** Ichor looks at its own page after going live: today's page is well in its eyes, and the session for it can only look and ends after it. */
import { mkdtempSync, rmSync } from "node:fs"
import { fakeTs } from "../fake-ts.ts"
import { findChromium } from "../logo-shots.ts"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const home = mkdtempSync("/tmp/ichor-try-own-"), port = freePort(), url = `http://127.0.0.1:${port}`, now = Date.now()
process.env.ICHOR_HOME = home; process.env.HOME = home
delete process.env.ICHOR_ORIGIN
const ts = fakeTs()
Object.assign(process.env, ts.env)
const put = (kind: string, doc: { id: string }) => ts.seed(kind, doc)
const m = "claudeAgent/a:low"
put("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 } as never)
put("project", { id: "harbor", name: "Harbor", url: "https://example.invalid/h.git", branch: "main", rule: "any", servers: [], push: "ask", models: { god: m, leader: m, party: m, judge: m, helper: m } } as never)
put("project", { id: "quarry", name: "Quarry", url: "https://example.invalid/q.git", branch: "main", rule: "any", servers: [], push: "ask", models: { god: m, leader: m, party: m, judge: m, helper: m } } as never)
put("quest", { id: "q1", n: 1, project: "harbor", title: "Paint the pier", goal: "Blue", state: "working", round: 1, at: now } as never)
const app = Bun.spawn([process.execPath, "src/main.ts"], { cwd: `${import.meta.dir}/../..`, stdout: "ignore", stderr: "inherit", env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_PORT: `${port}`, ICHOR_HOST: "127.0.0.1", ICHOR_OWNER: "owner@example.invalid", ICHOR_EMPTY: "1", ...ts.env } })
let code = 0
try {
  for (const end = Date.now() + 40_000; Date.now() < end; await Bun.sleep(50)) if (app.exitCode !== null || await fetch(`${url}/health`).then(r => r.ok, () => false)) break
  need(app.exitCode === null, "Ichor does not start.")
  const { openStore } = await import("../../src/store.ts")
  await openStore()
  const { endTry, openTry } = await import("../../src/auth.ts"), { runBrowserLocally } = await import("../../src/tryout.ts"), { clear, judge } = await import("../../src/live-try.ts")
  const { cookie } = openTry(), as = (path: string, init: RequestInit = {}) => fetch(url + path, { ...init, headers: { cookie, origin: url } })
  const { settledPrivate } = await import("../../src/private-store.ts")
  await settledPrivate(2_000)

  // It can look, and nothing else.
  need((await as("/quota/refresh", { method: "POST" })).status === 403 && (await as("/media?project=harbor&name=x.txt", { method: "POST", body: "x" })).status === 403, "The session can send something.")
  const told: any[] = [], ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: url } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
  const hears = async (what: string, f: (x: any) => unknown) => { for (const end = Date.now() + 8_000; Date.now() < end; await Bun.sleep(10)) if (told.some(f)) return; throw new Error(what) }
  await hears("The session sees nothing.", x => x.docs?.project?.length === 2)
  ws.send(JSON.stringify({ order: "project", id: "harbor", name: "Changed" }))
  await hears("The session can change something.", x => x.wrong === "This session can only look.")
  ws.close()

  if (findChromium()) {
    const good = await runBrowserLocally({ url, cookie, space: "harbor", totalMs: 60_000, retryMs: 30_000 })
    need(good.ok, `The browser did not look: ${JSON.stringify(good)}`)
    need(["page", "signin", "chat", "board"].every(w => good.tried.checks.some(c => c.what === w && c.ok)), `Today's page looks broken to it: ${JSON.stringify(good.tried.checks)}`)
    need(clear(good.tried) && !judge(good.tried).hard.length && !judge(good.tried).soft.length, "A page that is well must cause nothing.")
    endTry(cookie)
    await settledPrivate(2_000)
    need((await as("/live")).status === 401, "The session goes on after its end.")
    const out = await runBrowserLocally({ url, cookie, totalMs: 60_000, retryMs: 30_000 })
    need(out.ok && judge(out.tried, good.tried).hard.length, `A page that lets nobody in must be a hard fault: ${JSON.stringify(out)}`)
    need(!judge(out.tried, out.tried).hard.length, "What was so before is no fault of the new version.")
  } else console.log("No browser here, so only the session was tried.")
  console.log("Ichor sees its own page as well when it is, and its session can only look.")
} catch (e) { console.error(e); code = 1 }
app.kill(9); await app.exited; ts.close(); rmSync(home, { recursive: true, force: true })
process.exit(code)
