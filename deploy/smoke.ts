/** Starts Ichor with an empty home and looks whether the page, its script and the live connection work. */
import { mkdtempSync, readFileSync, rmSync } from "node:fs"

const home = mkdtempSync("/tmp/ichor-smoke-"), port = 20_000 + Math.floor(Math.random() * 20_000), url = `http://127.0.0.1:${port}`
const app = Bun.spawn(["bun", "src/main.ts"], { cwd: `${import.meta.dir}/..`, env: { ...process.env, ICHOR_HOME: home, ICHOR_PORT: `${port}`, ICHOR_HOST: "127.0.0.1", ICHOR_EMPTY: "1", ICHOR_DEV: "" }, stdout: "inherit", stderr: "inherit" })
const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
let code = 0
try {
  for (let i = 0; ; i++) { if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break; need(i < 100, "Ichor did not start."); await Bun.sleep(50) }
  const html = await (await fetch(url)).text(), script = html.match(/src="([^"]+\.js)"/)?.[1]
  need(script && (await fetch(new URL(script, url))).ok, "The page has no script.")
  need((await fetch(`${url}/live`)).status === 401, "The live connection is open to everybody.")
  need((await fetch(`${url}/open/wrong`)).status === 403, "A wrong key opens Ichor.")
  const key = readFileSync(`${home}/key`, "utf8")
  const opened = await fetch(`${url}/open/${key}`, { redirect: "manual" }), cookie = opened.headers.get("set-cookie")?.split(";")[0] ?? ""
  const hello = await new Promise<string>((done, fail) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: url } } as never)
    ws.onmessage = e => { done(String(e.data)); ws.close() }
    ws.onerror = () => fail(new Error("The live connection does not open."))
    setTimeout(() => fail(new Error("The live connection says nothing.")), 3000)
  })
  need(JSON.parse(hello).docs, "The live connection sends no documents.")
  console.log("Ichor starts, and the page is live.")
} catch (e) { console.error(e instanceof Error ? e.message : e); code = 1 }
app.kill()
await app.exited
rmSync(home, { recursive: true, force: true })
process.exit(code)
