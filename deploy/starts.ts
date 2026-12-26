/**
 * The one check before a version goes live: it starts with an empty home, serves its page with every file of it, lets
 * nobody in without a key, and gives the owner a working live connection. Beside it, deploy/undeclared.ts looks for
 * lines of the server that throw each time they run. A few seconds, no network, no real secret. All other tests run
 * afterwards and hold up nobody.
 */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { freePort } from "./side.ts"

const began = Date.now(), home = mkdtempSync(join(tmpdir(), "ichor-starts-")), port = freePort(), url = `http://127.0.0.1:${port}`
const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const app = Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: `${import.meta.dir}/..`, stdout: "inherit", stderr: "inherit",
  env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: home, ICHOR_PORT: `${port}`, ICHOR_HOST: "127.0.0.1", ICHOR_ORIGIN: url, ICHOR_OWNER: "owner@example.invalid", ICHOR_EMPTY: "1", TS_URL: "http://127.0.0.1:9" },
})
const lines = Bun.spawn([process.execPath, "deploy/undeclared.ts"], { cwd: `${import.meta.dir}/..`, stdout: "inherit", stderr: "inherit", env: { PATH: process.env.PATH!, HOME: home } })
const get = (path: string, init: RequestInit = {}) => fetch(url + path, { redirect: "manual", signal: AbortSignal.timeout(10_000), ...init })

let code = 0
try {
  let ready = false
  for (const end = Date.now() + 90_000; Date.now() < end && app.exitCode === null && !ready; await Bun.sleep(50)) ready = await get("/health").then(r => r.ok, () => false)
  need(ready, app.exitCode === null ? "Ichor does not answer." : `Ichor ended with ${app.exitCode} while it started.`)

  const page = await get("/"), html = await page.text()
  need(page.ok && /<div id="app"/.test(html), "The page is missing.")
  // Every file of the page, and what these files load in turn.
  const seen = new Set<string>(), queue = [...html.matchAll(/(?:src|href)="(\/[^"]+\.(?:js|css|svg|png|webmanifest))"/g)].map(m => m[1]!)
  need(queue.some(f => f.endsWith(".js")) && queue.some(f => f.endsWith(".css")), "The page has no script or no style.")
  while (queue.length) {
    const next = [...new Set(queue.splice(0))].filter(f => !seen.has(f))
    for (const f of next) seen.add(f)
    await Promise.all(next.map(async f => {
      const r = await get(f), text = await r.text()
      need(r.ok && text.length > 0, `${f} is missing (${r.status}).`)
      if (f.endsWith(".js")) for (const m of text.matchAll(/["'](?:\.?\/)?([\w-]+\.js)["']/g)) if (/-[a-z0-9]{8}\.js$/.test(m[1]!)) queue.push(`/${m[1]}`)
    }))
  }
  need((await get("/sw.js")).ok, "The service worker is missing.")

  need((await get("/live")).status === 401, "Somebody without a key is not turned away.")
  need((await get("/open/wrong")).status === 403, "A wrong key opens Ichor.")
  const cookie = (await get(`/open/${readFileSync(join(home, "key"), "utf8").trim()}`)).headers.getSetCookie().find(c => c.startsWith("ichor="))?.split(";")[0]
  need(cookie, "The owner cannot get in.")
  await new Promise<void>((done, fail) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie: cookie!, origin: url } } as never)
    const late = setTimeout(() => fail(new Error("The live connection says nothing.")), 8_000)
    ws.onmessage = e => { if (JSON.parse(String(e.data)).hello) { clearTimeout(late); ws.close(); done() } }
    ws.onerror = () => { clearTimeout(late); fail(new Error("The live connection does not open.")) }
  })
  need(await lines.exited === 0, "Something is used above its declaration, which throws each time it runs.")
  console.log(`Ichor starts: ${seen.size} files of the page, sign-in and live connection work (${((Date.now() - began) / 1000).toFixed(1)} s).`)
} catch (e) { console.error(`Ichor does not start: ${e instanceof Error ? e.message : e}`); code = 1 } finally {
  lines.kill()
  app.kill("SIGTERM")
  if (!(await Promise.race([app.exited.then(() => true), Bun.sleep(3_000)]))) app.kill("SIGKILL")
  rmSync(home, { recursive: true, force: true })
}
process.exit(code)
