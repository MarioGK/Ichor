/** A throwaway Ichor that hears a made-up T3 Code, with an owner and a member who share a God. Nothing of the real ones is touched. */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { userInfo } from "node:os"
import { join } from "node:path"
import { freePort } from "./side.ts"

const P = "orchestration_v2_projection_"
/** The Python of this machine, or undefined. Where it is a launcher that needs the real home, the program behind it is asked for. */
export function python(): string | undefined {
  if (!Bun.which("python3")) return
  const p = Bun.spawnSync(["python3", "-I", "-c", "import sys; print(sys.executable)"], { env: { PATH: process.env.PATH!, HOME: userInfo().homedir }, stdout: "pipe", stderr: "ignore" })
  return p.exitCode === 0 ? p.stdout.toString().trim() : undefined
}

/** With `anyAddress` a page may also come through a gateway on another port. */
export async function startLive(extra: Record<string, unknown[]> = {}, anyAddress = false, env: Record<string, string> = {}) {
  const py = python()
  if (!py) return
  const dir = mkdtempSync("/tmp/ichor-live-"), home = join(dir, "ichor"), t3 = join(dir, "t3"), port = await freePort(), url = `http://127.0.0.1:${port}`
  for (const d of [home, join(t3, "userdata"), join(dir, "home")]) mkdirSync(d, { recursive: true })
  writeFileSync(join(t3, "userdata/server-runtime.json"), JSON.stringify({ serverVersion: "test", startedAt: "one", port: 1 }))
  const t = new Database(join(t3, "userdata/statev2.sqlite"), { create: true })
  t.run("PRAGMA journal_mode = WAL"); t.run("PRAGMA synchronous = OFF")
  t.run(`CREATE TABLE ${P}runs (run_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, status TEXT)`)
  t.run(`CREATE TABLE ${P}runtime_requests (id TEXT, thread_id TEXT, status TEXT)`)
  t.run(`CREATE TABLE ${P}provider_threads (id TEXT, thread_id TEXT, payload_json TEXT)`)
  t.run(`CREATE TABLE ${P}turn_items (turn_item_id TEXT PRIMARY KEY, thread_id TEXT, ordinal INTEGER, type TEXT, status TEXT, updated_at TEXT, payload_json TEXT)`)
  t.run(`INSERT INTO ${P}runs VALUES ('g1', 'god', 1, 'running')`)
  t.run(`INSERT INTO ${P}turn_items VALUES ('u', 'god', 1, 'user_message', 'completed', '1', '{"text":"Hello"}')`)
  let n = 1
  /** The God writes: all of its answer so far. */
  const write = (text: string) => t.run(`INSERT OR REPLACE INTO ${P}turn_items VALUES ('a', 'god', 2, 'assistant_message', 'running', ?, ?)`, [`${++n}`, JSON.stringify({ text })])

  const now = Date.now(), run = { server: "here", thread: "god", link: "", model: "m/m", branch: "b", started: now }
  const models = Object.fromEntries(["god", "leader", "party", "judge", "helper"].map(k => [k, "m/m"]))
  const docs: Record<string, unknown[]> = {
    user: [{ id: "owner", name: "Olive", email: "o@example.invalid", role: "owner", at: 1 }, { id: "mem", name: "Mika", email: "m@example.invalid", role: "guest", at: 1 }],
    project: [{ id: "harbor", name: "Harbor", url: "https://example.invalid/harbor.git", branch: "main", rule: "any", servers: [], push: "ask", models, memory: [], at: 1, members: ["mem"], memberGod: run, reading: ["m1"] },
      { id: "lobby", name: "Lobby", url: "https://example.invalid/lobby.git", branch: "main", rule: "any", servers: [], push: "ask", models, memory: [], at: 1, members: ["mem"] }],
    message: [{ id: "m1", project: "harbor", from: "you", by: "mem", text: "How is the pier?", at: now - 1_000, note: "open" }],
    server: [{ id: "here", ssh: null, on: true }], ...extra,
  }
  const auth = new Database(join(home, "auth.db"), { create: true })
  auth.run("CREATE TABLE sessions (hash TEXT PRIMARY KEY, user TEXT, email TEXT, via TEXT, until INTEGER)")
  for (const u of docs.user as { id: string; email: string }[]) auth.run("INSERT INTO sessions VALUES (?, ?, ?, 'ts', ?)", [createHash("sha256").update(u.id).digest("hex"), u.id, u.email, now + 3_600_000])
  auth.close()
  const db = new Database(join(home, "ichor.db"), { create: true })
  db.run("CREATE TABLE docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
  db.transaction(() => { for (const [k, l] of Object.entries(docs)) for (const d of l as { id: string }[]) db.run("INSERT INTO docs VALUES (?, ?, ?)", [k, d.id, JSON.stringify(d)]) })()
  db.close()
  const app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: join(import.meta.dir, ".."), stdout: "ignore", stderr: "inherit",
    env: { PATH: process.env.PATH!, HOME: join(dir, "home"), ICHOR_HOME: home, T3CODE_HOME: t3, ICHOR_PYTHON: py, ICHOR_PORT: `${port}`, ICHOR_HOST: "127.0.0.1", ...(!anyAddress && { ICHOR_ORIGIN: url }), ICHOR_OWNER: "o@example.invalid", ICHOR_EMPTY: "1", ICHOR_HEAR: "1", ICHOR_TEST: "1", ...env },
  })
  const close = async () => { app.kill(); await app.exited; t.close(); rmSync(dir, { recursive: true, force: true }) }
  for (const end = Date.now() + 40_000; ; await Bun.sleep(50)) {
    if (await fetch(`${url}/health`).then(r => r.ok, () => false)) break
    if (Date.now() > end || app.exitCode !== null) { await close(); throw new Error("Ichor did not start.") }
  }
  /** A page without a browser: everything it is told, with the time. */
  const socket = (user: string, since?: string) => {
    const told: { at: number; size: number; m: any }[] = [], ws = new WebSocket(`ws://127.0.0.1:${port}/live${since === undefined ? "" : `?since=${since}`}`, { headers: { cookie: `ichor=${user}`, origin: url } } as never)
    ws.onmessage = e => { told.push({ at: performance.now(), size: String(e.data).length, m: JSON.parse(String(e.data)) }) }
    const until = async (what: string, f: (m: any) => unknown, ms = 15_000) => {
      for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(1)) { const x = told.find(x => f(x.m)); if (x) return x; const no = told.find(x => x.m.wrong); if (no) throw new Error(`Refused at ${what}: ${JSON.stringify(no.m)}`) }
      throw new Error(`Nothing came: ${what}`)
    }
    return { told, until, send: (order: string, x: object = {}) => ws.send(JSON.stringify({ order, ...x })), raw: (t: string) => ws.send(t), close: () => ws.close() }
  }
  return { url, port, home, write, socket, close }
}
export const inJson = (reply: string) => `\`\`\`json\n${JSON.stringify({ reply, asks: false, notes: [{ id: "m1", became: "answer" }], quests: [] })}\n\`\`\``
/** The same, still being written. */
export const partOf = (reply: string) => inJson(reply).slice(0, '```json\n{"reply":"'.length + JSON.stringify(reply).length - 2)
