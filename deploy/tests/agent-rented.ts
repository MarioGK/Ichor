/**
 * End-to-end trials of rented machines with the Ichor agent and skills wiring:
 * - Static checks on SETUP (Bun version pinned to deploy/Containerfile, 5 programs counted, valid bash -n),
 *   busy-machine ping calling a37.exec, and owner-only skills orders in src/rights.ts.
 * - Real src/main.ts + real src/agent.ts + real install script + real skills scripts in isolated temp dirs
 *   against a mock Agent 37 (that NEVER runs SETUP) and a local bare Git repo (no network, no systemd, no npx).
 * - Scenarios: skills+agent installed before on:true (before first thread), own-only/waiting never sent to rented,
 *   measuring and idle use zero exec, busy ping uses real a37.exec, sleep cuts connection and nothing wakes it,
 *   wake with fresh memory keeps the same key, wake with kept memory reconnects same process/key, delete revokes key,
 *   failed agent install falls back to exec with a plain note, stopAll cuts rented machines, and owner/guest WS checks
 *   for all 6 skills.* orders, skillsWaiting, skillsRev, home.save -> ownerSaved, and socket payload cap.
 */
import { createHash } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { dirname, join } from "node:path"
import { fakeTs } from "../fake-ts.ts"
import { freePort } from "../side.ts"

const ROOT = join(import.meta.dir, "../..")
const BASE_PATH = `${dirname(process.execPath)}:${process.env.PATH!}`
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

async function until<T>(what: string, check: () => T | Promise<T>, maxMs = 20_000, stepMs = 25): Promise<NonNullable<T>> {
  const end = Date.now() + maxMs
  let lastErr: unknown
  while (Date.now() < end) {
    try {
      const v = await check()
      if (v) return v as NonNullable<T>
    } catch (e) { lastErr = e }
    await Bun.sleep(stepMs)
  }
  throw new Error(lastErr ? `${what} (${lastErr instanceof Error ? lastErr.message : String(lastErr)})` : what)
}

// --- Isolated child re-exec so HOME/ICHOR_HOME/T3CODE_HOME are throwaway dirs before any src/* import ---

if (!process.env.ICHOR_AGENT_RENTED_CHILD) {
  const root = mkdtempSync("/tmp/ichor-agent-rented-")
  const ownHome = join(root, "own-home")
  const ichorHome = join(root, "ichor")
  const t3Home = join(root, "t3")
  mkdirSync(ownHome, { recursive: true, mode: 0o700 })
  mkdirSync(ichorHome, { recursive: true, mode: 0o700 })
  mkdirSync(t3Home, { recursive: true, mode: 0o700 })
  writeFileSync(join(ownHome, ".gitconfig"), "[user]\n\tname = Test\n\temail = test@localhost\n")

  try {
    const child = Bun.spawnSync([process.execPath, import.meta.path], {
      cwd: ROOT,
      env: {
        PATH: BASE_PATH,
        HOME: ownHome,
        ICHOR_HOME: ichorHome,
        T3CODE_HOME: t3Home,
        ICHOR_TEST: "1",
        ICHOR_AGENT_RENTED_CHILD: "1",
        ICHOR_AGENT_RENTED_ROOT: root,
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    process.exit(child.exitCode ?? 1)
  } finally {
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

const root = process.env.ICHOR_AGENT_RENTED_ROOT!
const ownHome = join(root, "own-home")
const ichorHome = join(root, "ichor")
const bareRepo = join(root, "home.git")
const machinesDir = join(root, "machines")
mkdirSync(machinesDir, { recursive: true, mode: 0o700 })

// --- Process tracking (stop ONLY processes we started, NEVER pkill) ---

const trackedPids = new Set<number>()

function findChildPids(ppid: number): number[] {
  const out: number[] = []
  if (!existsSync("/proc")) return out
  for (const name of readdirSync("/proc")) {
    if (!/^\d+$/.test(name)) continue
    try {
      const stat = readFileSync(`/proc/${name}/stat`, "utf8")
      const afterComm = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
      if (Number(afterComm[1]) === ppid) out.push(Number(name))
    } catch {}
  }
  return out
}

function readKeepPid(machineHome: string): number | undefined {
  const f = join(machineHome, ".ichor/agent/keep.pid")
  if (!existsSync(f)) return undefined
  const pid = Number(readFileSync(f, "utf8").trim())
  return Number.isInteger(pid) && pid > 1 ? pid : undefined
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true } catch { return false }
}

function signalGroup(pid: number, sig: NodeJS.Signals) {
  try { process.kill(-pid, sig) } catch {}
  for (const child of findChildPids(pid)) {
    try { process.kill(child, sig) } catch {}
  }
  try { process.kill(pid, sig) } catch {}
}

function killTracked() {
  for (const pid of trackedPids) {
    signalGroup(pid, "SIGCONT")
    signalGroup(pid, "SIGKILL")
  }
  trackedPids.clear()
}

// --- Bare Git helper for the God's own folder ---

function gitCmd(args: string[], cwd?: string): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: BASE_PATH,
      HOME: ownHome,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@localhost",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@localhost",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`)
  return r.stdout.toString()
}

function makeSkillMd(name: string, desc: string, body = "Do the work.\n"): string {
  return `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`
}

gitCmd(["init", "-q", "--bare", "-b", "main", bareRepo])
{
  const seed = mkdtempSync(join(root, "git-seed-"))
  try {
    gitCmd(["clone", "-q", bareRepo, seed])
    mkdirSync(join(seed, "god"), { recursive: true })
    writeFileSync(join(seed, "god/INSTRUCTIONS.md"), "Be brief.\n")
    // Otherwise the first skillsLoop tick seeds another waiting skill after refresh().
    const { CUT_PATH, CUT_SKILL } = await import("../../src/cut.ts")
    mkdirSync(dirname(join(seed, CUT_PATH)), { recursive: true })
    writeFileSync(join(seed, CUT_PATH), CUT_SKILL)
    mkdirSync(join(seed, "skills/rented-ok"), { recursive: true })
    writeFileSync(join(seed, "skills/rented-ok/SKILL.md"), makeSkillMd("rented-ok", "Allowed on rented machines.", "Rented body.\n"))
    mkdirSync(join(seed, "skills/revoke-me"), { recursive: true })
    writeFileSync(join(seed, "skills/revoke-me/SKILL.md"), makeSkillMd("revoke-me", "Withdraw during wake."))
    mkdirSync(join(seed, "skills/own-only"), { recursive: true })
    writeFileSync(join(seed, "skills/own-only/SKILL.md"), makeSkillMd("own-only", "Own servers only.", "Own body.\n"))
    mkdirSync(join(seed, "skills/waiting-skill"), { recursive: true })
    writeFileSync(join(seed, "skills/waiting-skill/SKILL.md"), makeSkillMd("waiting-skill", "Waiting for owner.", "Waiting body.\n"))
    mkdirSync(join(seed, "skills/huge-skill"), { recursive: true })
    writeFileSync(join(seed, "skills/huge-skill/SKILL.md"), makeSkillMd("huge-skill", "Large skill to test socket limit.", "Top instructions.\n"))
    for (let i = 1; i <= 4; i++) {
      writeFileSync(join(seed, `skills/huge-skill/part-${i}.txt`), `part-${i}-`.repeat(10_500) + "\n")
    }
    gitCmd(["add", "-A"], seed)
    gitCmd(["commit", "-q", "-m", "Initial skills"], seed)
    gitCmd(["push", "-q", "origin", "HEAD:refs/heads/main"], seed)
  } finally {
    rmSync(seed, { recursive: true, force: true })
  }
}

// --- Mock Agent 37 + Mock GitHub ---

type MockInstance = {
  id: string
  status: "running" | "sleeping"
  type: string
  name: string
  metadata: Record<string, string>
  resources: { cpu: number; memory: number; disk: number }
  home: string
  sleepMode: "fresh" | "kept"
  failInstall: boolean
}

type ExecEntry = { inst: string; kind: "setup" | "probe" | "measure" | "install-agent" | "skills" | "ping" | "park" | "other"; at: number; script: string }
type ApiEntry = { what: "create" | "start" | "sleep" | "delete"; inst: string; at: number }

const instances = new Map<string, MockInstance>()
const execLog: ExecEntry[] = []
const answerModel = Promise.withResolvers<void>()
const apiLog: ApiEntry[] = []
let seq = 0
let nextFailInstall = false

function decodeExecScript(cmd: string): string {
  const m = /printf %s '([A-Za-z0-9+/=]+)' \| base64 -d > \$d\/s/.exec(cmd)
  if (!m) return cmd
  return Buffer.from(m[1]!, "base64").toString("utf8")
}

const restrictions = JSON.stringify({ providerInstances: { opencode: { driver: "opencode", enabled: false } } })
function prepMachineHome(instId: string): string {
  const h = join(machinesDir, instId)
  mkdirSync(join(h, ".npm-global/bin"), { recursive: true, mode: 0o700 })
  mkdirSync(join(h, ".t3/userdata"), { recursive: true })
  writeFileSync(join(h, ".t3/userdata/settings.json"), restrictions)
  const bunLink = join(h, ".npm-global/bin/bun")
  if (!existsSync(bunLink)) symlinkSync(process.execPath, bunLink)
  writeFileSync(join(h, ".profile"), `export PATH="$HOME/.npm-global/bin:${dirname(process.execPath)}:$PATH"\n`, { mode: 0o600 })
  return h
}

const away = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(r) {
    const u = new URL(r.url)
    // Mock GitHub reachability check for rent-reach.ts
    if (u.pathname.endsWith("/info/refs")) return new Response("ok", { status: 200 })

    // Mock Agent 37 exec API
    const em = /^\/x\/instances\/([^/]+)\/exec$/.exec(u.pathname)
    if (em && r.method === "POST") {
      const instId = decodeURIComponent(em[1]!)
      const inst = instances.get(instId)
      if (!inst) return Response.json({ error: "not_found" }, { status: 404 })
      const body = await r.json() as { command: string }
      const decoded = decodeExecScript(body.command)

      // DANGER GUARD: NEVER execute SETUP (contains `pkill -f 't3 serve'` and port 3773).
      if (/pkill|t3 serve|npm install|t3 thread list/.test(decoded)) {
        execLog.push({ inst: instId, kind: "setup", at: Date.now(), script: decoded })
        return Response.json({ exit_code: 0, stdout: "", stderr: "" })
      }

      // Let the real agent and skills finish while the first model probe is still outstanding.
      if (decoded.includes("@answers $k") && decoded.includes("@silent $k")) {
        execLog.push({ inst: instId, kind: "probe", at: Date.now(), script: decoded })
        await answerModel.promise
        return Response.json({ exit_code: 0, stdout: "@answers claudeAgent/a\n", stderr: "" })
      }

      // Measure script (only reaches /exec if agent is disconnected; never touch port 3773).
      if (decoded.includes("@load ") && decoded.includes("@t3 ")) {
        execLog.push({ inst: instId, kind: "measure", at: Date.now(), script: decoded })
        return Response.json({ exit_code: 0, stdout: "@load 0.1 4 0 100 1 200\n@mem 16000000 32000000\n@disk 40000000\n@t3 200\n", stderr: "" })
      }

      // Busy-machine ping (`true`)
      const stripped = decoded.split("\n").filter(l => l.trim() && !l.startsWith("export ")).join("\n").trim()
      if (stripped === "true") {
        execLog.push({ inst: instId, kind: "ping", at: Date.now(), script: decoded })
        return Response.json({ exit_code: 0, stdout: "", stderr: "" })
      }

      // Park script
      if (decoded.includes("refs/ichor/parked/") && decoded.includes("echo @done")) {
        execLog.push({ inst: instId, kind: "park", at: Date.now(), script: decoded })
        return Response.json({ exit_code: 0, stdout: "@done\n", stderr: "" })
      }

      // Agent install script: run for real in isolated machineHome with ICHOR_AGENT_NO_SERVICE=1 (unless simulated fail)
      if (decoded.includes("/agent/install") && decoded.includes("@agent-ok")) {
        execLog.push({ inst: instId, kind: "install-agent", at: Date.now(), script: decoded })
        if (inst.failInstall) {
          return Response.json({ exit_code: 22, stdout: "", stderr: "curl: (22) simulated install failure" })
        }
        const p = Bun.spawn(["bash", "-c", body.command], {
          env: {
            PATH: BASE_PATH,
            HOME: inst.home,
            ICHOR_AGENT_NO_SERVICE: "1",
            ICHOR_AGENT_RETRY_MS: "120",
            ICHOR_AGENT_RETRY_MAX_MS: "500",
          },
          stdout: "pipe",
          stderr: "pipe",
        })
        const [stdout, stderr, exit_code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
        const kpid = readKeepPid(inst.home)
        if (kpid) trackedPids.add(kpid)
        return Response.json({ exit_code, stdout, stderr })
      }

      // Skills scripts (SCAN_SCRIPT / BRING_SCRIPT): run for real in isolated machineHome
      if (decoded.includes(".ichor/skills.json") || decoded.includes("hash_dir()")) {
        execLog.push({ inst: instId, kind: "skills", at: Date.now(), script: decoded })
        const p = Bun.spawn(["bash", "-c", body.command], {
          env: { PATH: BASE_PATH, HOME: inst.home },
          stdout: "pipe",
          stderr: "pipe",
        })
        const [stdout, stderr, exit_code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
        return Response.json({ exit_code, stdout, stderr })
      }

      // Other safe test commands (e.g. fallback `echo ...` in Scenario 9)
      execLog.push({ inst: instId, kind: "other", at: Date.now(), script: decoded })
      if (/^echo /.test(stripped)) {
        const p = Bun.spawn(["bash", "-c", body.command], {
          env: { PATH: BASE_PATH, HOME: inst.home },
          stdout: "pipe",
          stderr: "pipe",
        })
        const [stdout, stderr, exit_code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
        return Response.json({ exit_code, stdout, stderr })
      }
      return Response.json({ exit_code: 0, stdout: "", stderr: "" })
    }

    // Mock Agent 37 management API
    if (u.pathname === "/v1/billing") return Response.json({ balance_usd: 50, past_due: false, memory_limit_gb: 100 })
    if (u.pathname === "/v1/usage") return Response.json({ instances: [] })
    if (u.pathname === "/v1/instances" && r.method === "GET") {
      return Response.json({ data: [...instances.values()].map(({ home: _h, sleepMode: _s, failInstall: _f, ...rest }) => rest) })
    }
    if (u.pathname === "/v1/instances" && r.method === "POST") {
      const b = await r.json() as { type: string; name: string; metadata: Record<string, string>; resources: { cpu: number; memory: number; disk: number } }
      const id = `inst-${++seq}`
      const inst: MockInstance = {
        id,
        status: "running",
        type: b.type,
        name: b.name,
        metadata: b.metadata,
        resources: b.resources,
        home: prepMachineHome(id),
        sleepMode: "fresh",
        failInstall: nextFailInstall,
      }
      nextFailInstall = false
      instances.set(id, inst)
      apiLog.push({ what: "create", inst: id, at: Date.now() })
      return Response.json({ id: inst.id, status: inst.status, type: inst.type, name: inst.name, metadata: inst.metadata, resources: inst.resources })
    }

    const im = /^\/v1\/instances\/([^/]+)(?:\/(start|sleep))?$/.exec(u.pathname)
    if (im) {
      const id = decodeURIComponent(im[1]!)
      const action = im[2]
      const inst = instances.get(id)
      if (!inst) return Response.json({ error: "not_found" }, { status: 404 })
      const kpid = readKeepPid(inst.home)
      if (r.method === "DELETE") {
        apiLog.push({ what: "delete", inst: id, at: Date.now() })
        if (kpid) { signalGroup(kpid, "SIGCONT"); signalGroup(kpid, "SIGKILL"); trackedPids.delete(kpid) }
        instances.delete(id)
        return Response.json({ ok: true })
      }
      if (action === "sleep" && r.method === "POST") {
        apiLog.push({ what: "sleep", inst: id, at: Date.now() })
        inst.status = "sleeping"
        if (kpid) {
          if (inst.sleepMode === "fresh") {
            // Fresh memory: kill agent process group while preserving disk (~/.ichor/agent/key).
            signalGroup(kpid, "SIGKILL")
            trackedPids.delete(kpid)
          } else {
            // Kept memory: suspend agent process group in memory until start.
            signalGroup(kpid, "SIGSTOP")
          }
        }
        return Response.json({ id: inst.id, status: inst.status })
      }
      if (action === "start" && r.method === "POST") {
        apiLog.push({ what: "start", inst: id, at: Date.now() })
        inst.status = "running"
        if (kpid && inst.sleepMode === "kept") {
          signalGroup(kpid, "SIGCONT")
        }
        return Response.json({ id: inst.id, status: inst.status })
      }
    }

    return new Response("not found", { status: 404 })
  },
})

// --- Seed Ichor store & auth before importing src/main.ts ---

const ichorPort = freePort()
const ichorOrigin = `http://127.0.0.1:${ichorPort}`
const mockOrigin = `http://127.0.0.1:${away.port}`

const ts = fakeTs()
{
  const now = Date.now()
  ts.seedSession({ token: "owner-tok", user: "owner", email: "owner@example.invalid", via: "ts", until: now + 3_600_000 })
  ts.seedSession({ token: "guest-tok", user: "guest", email: "guest@example.invalid", via: "ts", until: now + 3_600_000 })
  ts.seed("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 })
  ts.seed("user", { id: "guest", name: "Guest", email: "guest@example.invalid", role: "guest", at: 1 })
  const models = { god: "claudeAgent/a:b", leader: "claudeAgent/a:b", party: "claudeAgent/a:b", judge: "claudeAgent/a:b", helper: "claudeAgent/a:b" }
  ts.seed("project", { id: "p2", name: "Private", url: "https://github.com/owner/p2", branch: "main", rule: "any", servers: [], push: "ask", models, members: [] })
  ts.seed("project", { id: "p1", name: "Hall", url: "https://github.com/owner/p1", branch: "main", rule: "any", servers: [], push: "ask", models, members: ["guest"] })
}

for (const k of Object.keys(process.env)) {
  if (/^(ICHOR_|TS_|MODEL_|GITHUB_|AGENT37|SPEECH)/.test(k) && !k.startsWith("ICHOR_AGENT_RENTED_") && k !== "ICHOR_TEST") {
    delete process.env[k]
  }
}
Object.assign(process.env, {
  ICHOR_HOME: ichorHome,
  ICHOR_PORT: String(ichorPort),
  ICHOR_HOST: "127.0.0.1",
  ICHOR_ORIGIN: ichorOrigin,
  ICHOR_OWNER: "owner@example.invalid",
  ICHOR_EMPTY: "1",
  ICHOR_DEV: "1",
  AGENT37_URL: `${mockOrigin}/v1`,
  AGENT37_EXEC_URL: `${mockOrigin}/x`,
  AGENT37_KEY: "test-a37-key-rented",
  MODEL_URL: mockOrigin,
  MODEL_KEY: "test-model-key",
  GITHUB_TOKEN: "test-gh-token",
  ICHOR_GITHUB_URL: mockOrigin,
  ...ts.env,
})

const store = await import("../../src/store.ts")
const servers = await import("../../src/servers.ts")
const { canRun } = await import("../../src/catalog.ts")
const agents = await import("../../src/agents.ts")
const homeFolder = await import("../../src/home.ts")
const skills = await import("../../src/skills.ts")
const elastic = await import("../../src/elastic.ts")
const { ORDERS } = await import("../../src/rights.ts")
await import("../../src/main.ts")

function openLive(tok: string) {
  const told: any[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${ichorPort}/live`, { headers: { cookie: `ichor=${tok}`, origin: ichorOrigin } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
  return {
    told,
    order: (order: string, x: object = {}) => ws.send(JSON.stringify({ order, ...x })),
    close: () => { try { ws.close() } catch {} },
    until<T>(what: string, find: (m: any, all: any[]) => T, maxMs = 15_000) {
      return until(what, () => {
        for (const m of told) {
          const v = find(m, told)
          if (v) return v
        }
        return undefined
      }, maxMs)
    },
  }
}

const elasticAc = new AbortController()
const skillsAc = new AbortController()
let keepOwnFresh: ReturnType<typeof setInterval> | undefined
let wantWork = false
let code = 0

try {
  // ============================================================================
  // 0. Static checks: SETUP text + bash -n, Containerfile Bun version, ping, rights
  // ============================================================================
  const containerfile = readFileSync(join(ROOT, "deploy/Containerfile"), "utf8")
  const bunMatch = containerfile.match(/oven\/bun:([0-9]+\.[0-9]+\.[0-9]+)/)
  need(bunMatch, `Could not find Bun version in deploy/Containerfile: ${containerfile}`)
  const bunVersion = bunMatch[1]!
  need(elastic.SETUP.includes(`bun@${bunVersion}`), `SETUP must install bun@${bunVersion} from npm`)
  need(elastic.SETUP.includes(`command -v t3 claude codex opencode bun | wc -l)" = 5`), "SETUP must count bun among the 5 checked programs")
  const bashCheck = Bun.spawnSync(["bash", "-n"], { stdin: Buffer.from(elastic.SETUP, "utf8"), stdout: "pipe", stderr: "pipe" })
  need(bashCheck.exitCode === 0, `bash -n failed on SETUP: ${bashCheck.stderr.toString()}`)

  const elasticSrc = readFileSync(join(ROOT, "src/elastic.ts"), "utf8")
  need(/a37\.exec\(s\.rented\.instance,\s*"true"\)/.test(elasticSrc), "Busy-machine ping in src/elastic.ts must still call a37.exec")

  for (const ord of ["skills.list", "skills.look", "skills.text", "skills.accept", "skills.where", "skills.take"] as const) {
    need(ORDERS[ord].who === "owner", `${ord} must be owner-only in src/rights.ts`)
  }

  // Seed own server (full memory so p1 wants a rented machine, online so homeGit uses it).
  servers.byItself.hears = id => id === "own"
  const seedOwn = () => store.save("server", {
    id: "own", ssh: null, on: true,
    load: { at: Date.now(), online: true, cores: 1, load1: 4, freeGb: 1, totalGb: 8, diskGb: 50 },
  })
  seedOwn()
  const p1 = store.get("project", "p1")!

  const p2 = store.get("project", "p2")!
  let demand = p1
  const setRent = (patch: Partial<typeof elastic.defaults> = {}) => {
    const cur = store.get("settings", "main")
    store.save("settings", {
      ...cur,
      id: "main",
      home: bareRepo,
      rent: { ...elastic.defaults, on: true, most: 2, day_usd: 10, month_usd: 50, idle_min: 10, delete_days: 3, ...patch },
    })
  }
  setRent()
  homeFolder.onAddressChange()
  await homeFolder.refresh()

  // Two skills may travel until the owner withdraws one during wake. Leave waiting-skill for the owner's decision over WebSocket.
  need(skills.accept("cut-a-wish", skills.text("cut-a-wish")!.hash, "own").ok, "Accept cut-a-wish failed")
  need(skills.accept("rented-ok", skills.text("rented-ok")!.hash, "rented").ok, "Accept rented-ok failed")
  need(skills.accept("revoke-me", skills.text("revoke-me")!.hash, "rented").ok, "Accept revoke-me failed")
  need(skills.accept("own-only", skills.text("own-only")!.hash, "own").ok, "Accept own-only failed")
  need(skills.accept("huge-skill", skills.text("huge-skill")!.hash, "own").ok, "Accept huge-skill failed")
  need(skills.waiting() === 1, `Expected 1 waiting skill (waiting-skill), got ${skills.waiting()}`)

  // Track every server document transition to prove skills arrive strictly BEFORE on:true (before first thread).
  const ready: { id: string; text: string; hasRevocable: boolean; restricted: boolean; settings: string }[] = []
  const transitions: { id: string; state: string; on: boolean; connected: boolean; hasRentedSkill: boolean; placeFull: boolean }[] = []
  const offListen = store.listen(c => {
    if (c.kind !== "server" || !("doc" in c) || !c.doc.rented) return
    const inst = c.doc.rented.instance ? instances.get(c.doc.rented.instance) : undefined
    const hasRentedSkill = inst ? existsSync(join(inst.home, ".agents/skills/rented-ok/SKILL.md")) : false
    if (inst && c.doc.on && transitions.findLast(t => t.id === c.doc.id)?.state === "making") {
      const folder = join(inst.home, ".agents/skills")
      ready.push({
        id: c.doc.id,
        text: hasRentedSkill ? readFileSync(join(folder, "rented-ok/SKILL.md"), "utf8") : "",
        hasRevocable: existsSync(join(folder, "revoke-me")),
        restricted: ["own-only", "cut-a-wish", "waiting-skill", "huge-skill"].some(name => existsSync(join(folder, name))),
        settings: readFileSync(join(inst.home, ".t3/userdata/settings.json"), "utf8"),
      })
    }
    const placed = servers.place(demand, undefined, "claudeAgent/x", undefined, true)
    transitions.push({
      id: c.doc.id,
      state: c.doc.rented.state,
      on: c.doc.on,
      connected: !!c.doc.agent?.connected,
      hasRentedSkill,
      placeFull: "full" in placed,
    })
  })

  keepOwnFresh = setInterval(() => {
    seedOwn()
    if (wantWork) servers.place(demand, undefined, "claudeAgent/x")
  }, 25)

  let revokeDuringWake = false
  const catalogReads: string[] = [], throughAgent = servers.byAgent.run
  servers.byAgent.run = async (s, script, env, input, ms) => {
    if (s.rented && script.includes("@ichor-cap-begin")) {
      catalogReads.push(s.id)
      return { ok: true, out: '@ichor-cap-begin\n{"result":{"providers":[]}}\n@ichor-cap-end\n', err: "" }
    }
    const result = await throughAgent?.(s, script, env, input, ms)
    if (revokeDuringWake && s.rented?.state === "making" && result?.ok && /^INSTALL rented-ok /m.test(input)) {
      // The worker has applied an older decision, but setup has not finished yet.
      revokeDuringWake = false
      need(skills.where("revoke-me", "own").ok, "Could not withdraw managed skill")
    }
    return result
  }
  const elasticLoop = elastic.runElastic({
    tickMs: 25,
    patienceMs: 40,
    retryMs: 120,
    lookMs: 80,
    settleMs: 100,
    pingMs: 150,
    agentWaitMs: 10_000,
    signal: elasticAc.signal,
  })
  skills.skillsTiming.tickMs = 100
  skills.skillsTiming.quickMs = 300
  skills.skillsTiming.fullMs = 1_500
  // Simulate a cold start with persisted decisions. Delay the periodic reader until setup finishes.
  store.save("settings", { ...store.get("settings", "main")!, home: "" })
  setRent()
  need(homeFolder.status().state !== "off" && homeFolder.status().syncedAt === undefined, "Expected cold library")

  // ============================================================================
  // 1 & 2. New machine gets agent + accepted `rented` skills BEFORE on:true (before first thread);
  //        own-only & waiting skills never arrive; join code via env, key never in exec.
  // ============================================================================
  wantWork = true
  const srv1 = await until("First rented machine did not become awake and on", () => {
    const s = store.all("server").find(x => x.rented?.project === "p1" && x.rented.state === "awake" && x.on)
    return s
  })
  wantWork = false
  servers.forgetWaiting("p1")

  const srv1Id = srv1.id
  need(ready[0]?.id === srv1Id && ready[0].text.includes("Rented body.") && ready[0].hasRevocable,
    "First work admitted without the configured library snapshot")
  need(!servers.takes(p2, srv1), "Private project could use the first project's disk")
  const sLoop = skills.skillsLoop(skillsAc.signal)
  need(catalogReads.includes(srv1Id), "A newly created sandbox waits for the periodic catalog refresh.")
  const inst1Id = srv1.rented!.instance
  const inst1 = instances.get(inst1Id)!
  const keyFile1 = join(inst1.home, ".ichor/agent/key")

  need(agents.connected(srv1Id), "New rented machine did not connect its agent")
  need(existsSync(join(inst1.home, ".agents/skills/rented-ok/SKILL.md")), "Accepted rented skill did not arrive")
  need(readlinkSync(join(inst1.home, ".claude/skills/rented-ok")) === "../../.agents/skills/rented-ok", "Missing .claude symlink on rented machine")
  need(readlinkSync(join(inst1.home, ".gemini/config/skills/rented-ok")) === "../../../.agents/skills/rented-ok", "Missing .gemini/config symlink on rented machine")
  need(!existsSync(join(inst1.home, ".agents/skills/own-only")), "own-only skill must NEVER arrive on rented machine")
  need(!existsSync(join(inst1.home, ".agents/skills/cut-a-wish")), "cut-a-wish arrived on rented machine")
  need(!existsSync(join(inst1.home, ".agents/skills/waiting-skill")), "Unaccepted skill must NEVER arrive on rented machine")
  need(!existsSync(join(inst1.home, ".agents/skills/huge-skill")), "own-only huge-skill must NEVER arrive on rented machine")

  // Proof of ordering: first transition with on:true ALREADY has rented-ok skill on disk,
  // and every earlier transition before the skill existed had on:false AND place() refused (first thread cannot start).
  const srv1Transitions = transitions.filter(t => t.id === srv1Id)
  const firstOnIdx = srv1Transitions.findIndex(t => t.on)
  need(firstOnIdx > 0, `Expected making transitions before on:true, got ${JSON.stringify(srv1Transitions)}`)
  need(srv1Transitions[firstOnIdx]!.hasRentedSkill, `Machine switched on before skills arrived: ${JSON.stringify(srv1Transitions)}`)
  need(srv1Transitions[firstOnIdx]!.connected, `Machine switched on before agent connected: ${JSON.stringify(srv1Transitions)}`)
  for (let i = 0; i < firstOnIdx; i++) {
    need(!srv1Transitions[i]!.on && srv1Transitions[i]!.placeFull, `Thread could be placed before skills were ready at step ${i}: ${JSON.stringify(srv1Transitions[i])}`)
  }

  // Verify install exec carried ICHOR_CODE in env and NEVER the agent key; skills arrived over agent (0 skills exec).
  const key1 = readFileSync(keyFile1, "utf8").trim()
  need(key1.length >= 32, "Agent key missing or too short on rented machine")
  const inst1Execs = execLog.filter(e => e.inst === inst1Id)
  const inst1AgentExec = inst1Execs.find(e => e.kind === "install-agent")
  need(inst1AgentExec && inst1AgentExec.script.includes("ICHOR_CODE="), "Agent install did not pass ICHOR_CODE in env")
  need(inst1Execs.every(e => !e.script.includes(key1)), "Agent key must NEVER appear in any a37.exec payload")
  need(!inst1Execs.some(e => e.kind === "skills"), `Skills should have used connected agent, not exec: ${JSON.stringify(inst1Execs.map(e => e.kind))}`)

  // The machine is ready, but a conversation restricted to it still needs its model's answer.
  const model = p1.models.god
  await until("Missing model probe", () => execLog.some(e => e.inst === inst1Id && e.kind === "probe"))
  const pending = servers.place(p1, undefined, model, s => s.id === srv1Id && canRun(s, model), true)
  need("full" in pending && pending.cause === "room" && !pending.none && pending.full.includes("still checks"),
    `Pending model probe was not reported as a wait: ${JSON.stringify(pending)}`)
  answerModel.resolve()
  await until("The machine did not register the model answer", () => canRun(srv1Id, model))

  // ============================================================================
  // 3. With agent connected, measuring uses NO exec and an idle machine gets NO exec
  // ============================================================================
  // Wait for fitOut's one-time browser and font checks (and any busy ping while fitting) to finish first.
  await until("fitOut did not finish on rented machine", () => store.get("server", srv1Id)?.rented?.shop === true)
  const execBeforeIdle = execLog.filter(e => e.inst === inst1Id).length
  void servers.watchServers()
  await until("watchServers did not measure rented machine over agent", () => {
    const l = store.get("server", srv1Id)?.load
    return l && l.cores > 0 && l.totalGb > 0 && l.at > 0
  })
  // Also run an explicit skills.bring while idle + connected, and let elastic tick for ~500 ms.
  await skills.bring(store.get("server", srv1Id)!)
  await Bun.sleep(500)
  const execAfterIdle = execLog.filter(e => e.inst === inst1Id).length
  need(
    execAfterIdle === execBeforeIdle,
    `Idle machine with connected agent got ${execAfterIdle - execBeforeIdle} unexpected exec call(s): ${JSON.stringify(execLog.filter(e => e.inst === inst1Id).slice(execBeforeIdle).map(e => e.kind))}`,
  )

  // ============================================================================
  // 4. A busy machine STILL gets its ping by real a37.exec
  // ============================================================================
  const busyQuest = store.save("quest", { id: "q-busy", n: 1, project: "p1", title: "Busy", goal: "g", state: "working", round: 1, at: Date.now() })
  const busyTask = store.save("task", {
    id: "t-busy", quest: busyQuest.id, n: 1, title: "Work", brief: "b", after: [], tries: 1, state: "running",
    run: { server: srv1Id, thread: "th-busy", link: "", model: "claudeAgent/a:b", started: Date.now() },
  })
  await until("Busy machine did not receive pings via real a37.exec", () =>
    execLog.filter(e => e.inst === inst1Id && e.kind === "ping").length >= 2)
  store.save("task", { ...busyTask, state: "done", run: { ...busyTask.run!, ended: Date.now() } })

  // ============================================================================
  // 5. Sleep cuts the connection and nothing wakes it
  // ============================================================================
  inst1.sleepMode = "fresh"
  setRent({ idle_min: 0.001, delete_days: 3 })
  await until("Idle machine did not sleep", () => store.get("server", srv1Id)?.rented?.state === "asleep")
  await until("Agent 37 did not receive sleep call", () => apiLog.some(a => a.what === "sleep" && a.inst === inst1Id))
  need(!agents.connected(srv1Id), "Sleep did not cut agent connection")

  const execWhileAsleepStart = execLog.filter(e => e.inst === inst1Id).length
  const startsWhileAsleepStart = apiLog.filter(a => a.what === "start" && a.inst === inst1Id).length
  const updated = makeSkillMd("rented-ok", "Allowed on rented machines.", "Revision two.\n")
  const saved = await homeFolder.save([{ op: "write", path: "skills/rented-ok/SKILL.md", text: updated }], "Update while asleep", "owner")
  need(saved.ok && saved.pushed, "Could not save revision two")
  await homeFolder.refresh()
  need(skills.accept("rented-ok", skills.text("rented-ok")!.hash, "rented").ok, "Could not accept revision two")
  await skills.look()
  await Bun.sleep(500)
  need(store.get("server", srv1Id)?.rented?.state === "asleep", "Sleeping machine changed state unexpectedly")
  need(!agents.connected(srv1Id), "Sleeping machine reconnected unexpectedly")
  need(execLog.filter(e => e.inst === inst1Id).length === execWhileAsleepStart, "Sleeping machine received an exec call")
  need(apiLog.filter(a => a.what === "start" && a.inst === inst1Id).length === startsWhileAsleepStart, "Something woke the sleeping machine")

  // ============================================================================
  // 6. Wake with fresh memory (process gone): agent runs again with the SAME key
  // ============================================================================
  need(readFileSync(join(inst1.home, ".agents/skills/rented-ok/SKILL.md"), "utf8").includes("Rented body."), "Sleeping disk changed")
  revokeDuringWake = true
  const checksBeforeWake = catalogReads.length
  const oldPidFresh = readKeepPid(inst1.home)
  if (oldPidFresh) await until("Expected agent process to be gone after fresh-memory sleep", () => !pidAlive(oldPidFresh), 5_000)
  const joinsBeforeFreshWake = agents.list().filter(j => j.server === srv1Id).length
  setRent({ idle_min: 10, delete_days: 3 })
  wantWork = true
  await until("Machine did not wake from fresh-memory sleep with agent connected", () => {
    const s = store.get("server", srv1Id)
    return s?.rented?.state === "awake" && s.on && agents.connected(srv1Id)
  })
  wantWork = false
  servers.forgetWaiting("p1")

  await until("Machine did not become a workshop", () => store.get("server", srv1Id)?.rented?.shop === true)
  need(apiLog.filter(a => a.what === "start" && a.inst === inst1Id).length === 1, "Expected start call on fresh-memory wake")
  need(!revokeDuringWake && ready[1]?.id === srv1Id && ready[1].text === updated && !ready[1].hasRevocable,
    "Wake admitted work with stale or withdrawn skills")
  need(catalogReads.length > checksBeforeWake, "No fresh T3 listing on wake.")
  need(readFileSync(keyFile1, "utf8").trim() === key1, "Fresh-memory wake replaced the agent key instead of keeping the same key")
  need(agents.list().filter(j => j.server === srv1Id).length === joinsBeforeFreshWake, "Fresh-memory wake created a duplicate join instead of reusing working key")
  const execBeforeFreshCmd = execLog.filter(e => e.inst === inst1Id).length
  const freshCmd = await servers.run(store.get("server", srv1Id)!, "echo fresh-wake-ok")
  need(freshCmd.ok && freshCmd.out.trim() === "fresh-wake-ok", `Command after fresh wake failed: ${JSON.stringify(freshCmd)}`)
  need(!execLog.filter(e => e.inst === inst1Id).slice(execBeforeFreshCmd).some(e => e.script.includes("echo fresh-wake-ok")), "Command after fresh wake used exec instead of agent")

  // ============================================================================
  // 7. Wake with kept memory: same agent process reconnects with same key
  // ============================================================================
  inst1.sleepMode = "kept"
  const pidBeforeKeptSleep = readKeepPid(inst1.home)
  need(pidBeforeKeptSleep && pidAlive(pidBeforeKeptSleep), "Missing live keep.pid before kept-memory sleep")
  setRent({ idle_min: 0.001, delete_days: 3 })
  await until("Machine did not enter kept-memory sleep", () =>
    store.get("server", srv1Id)?.rented?.state === "asleep" && apiLog.filter(a => a.what === "sleep" && a.inst === inst1Id).length >= 2)
  need(!agents.connected(srv1Id), "Kept-memory sleep did not drop agent connection")

  setRent({ idle_min: 10, delete_days: 3 })
  wantWork = true
  await until("Machine did not wake from kept-memory sleep and reconnect", () => {
    const s = store.get("server", srv1Id)
    return s?.rented?.state === "awake" && s.on && agents.connected(srv1Id)
  })
  wantWork = false
  servers.forgetWaiting("p1")

  await until("Machine did not become a workshop", () => store.get("server", srv1Id)?.rented?.shop === true)
  need(readKeepPid(inst1.home) === pidBeforeKeptSleep, "Kept-memory wake did not keep the same agent process")
  need(readFileSync(keyFile1, "utf8").trim() === key1, "Kept-memory wake changed agent key")
  const execBeforeKeptCmd = execLog.filter(e => e.inst === inst1Id).length
  const keptCmd = await servers.run(store.get("server", srv1Id)!, "echo kept-wake-ok")
  need(keptCmd.ok && keptCmd.out.trim() === "kept-wake-ok", `Command after kept wake failed: ${JSON.stringify(keptCmd)}`)
  need(!execLog.filter(e => e.inst === inst1Id).slice(execBeforeKeptCmd).some(e => e.script.includes("echo kept-wake-ok")), "Command after kept wake used exec instead of agent")

  // ============================================================================
  // 8. Deleting takes the key back (revoked)
  // ============================================================================
  inst1.sleepMode = "fresh"
  setRent({ idle_min: 0.001, delete_days: 0 })
  await until("Machine was not deleted", () => !store.get("server", srv1Id) && apiLog.some(a => a.what === "delete" && a.inst === inst1Id))
  need(!agents.connected(srv1Id), "Deleted machine still shows connected")
  const meAfterDelete = await fetch(`${ichorOrigin}/agent/me`, { headers: { authorization: `Bearer ${key1}` } })
  need(meAfterDelete.status === 401, `Deleted machine's agent key still works (HTTP ${meAfterDelete.status})`)
  need(agents.list().some(j => j.server === srv1Id && typeof j.revoked === "number"), "Deleted machine join log missing revoked timestamp")

  // ============================================================================
  // 9. When the agent cannot be installed, work goes on through exec with a plain note
  // ============================================================================
  demand = p2
  nextFailInstall = true
  setRent({ idle_min: 10, delete_days: 3 })
  wantWork = true
  const srv2 = await until("Fallback machine did not become awake and on", () =>
    store.all("server").find(x => x.rented?.project === "p2" && x.rented.state === "awake" && x.on))
  wantWork = false
  servers.forgetWaiting("p2")

  const inst2Id = srv2.rented!.instance
  const inst2 = instances.get(inst2Id)!
  need(!servers.takes(p1, srv2) && inst2.metadata.project === "p2", "Fallback crossed project boundaries")
  need(ready.length === 4 && ready[3]?.id === srv2.id && ready.slice(1).every(r => r.text === updated && !r.hasRevocable),
    "Reconnect or fallback admitted work with stale skills")
  need(ready.every(r => !r.restricted && r.settings === restrictions), "Restricted skills or provider settings changed")
  need(transitions.every(t => t.state !== "making" || (!t.on && t.placeFull)), "Work admitted during setup")
  need(apiLog.filter(a => a.what === "create").length === 2 && apiLog.filter(a => a.what === "start").length === 2,
    "Skill synchronization requested extra capacity")
  need(JSON.stringify(store.get("project", "p1")?.members) === '["guest"]' && !store.get("project", "p2")?.members?.length,
    "Project membership changed")
  need(execLog.some(e => e.inst === inst2Id && e.kind === "skills"), "No skill delivery over exec")
  need(!agents.connected(srv2.id), "Fallback machine unexpectedly connected an agent")
  need(typeof srv2.agent?.why === "string" && /exec|agent/i.test(srv2.agent.why), `Expected plain fallback note in Server.agent.why, got ${JSON.stringify(srv2.agent)}`)
  need(existsSync(join(inst2.home, ".agents/skills/rented-ok/SKILL.md")), "Rented skills did not arrive via exec fallback")
  need(!existsSync(join(inst2.home, ".agents/skills/own-only")), "own-only skill arrived on fallback rented machine")
  need(!existsSync(join(inst2.home, ".agents/skills/cut-a-wish")), "cut-a-wish arrived on fallback rented machine")

  const execBeforeFallback = execLog.filter(e => e.inst === inst2Id).length
  const fbCmd = await servers.run(srv2, "echo fallback-exec-ok")
  need(fbCmd.ok && fbCmd.out.trim() === "fallback-exec-ok", `Fallback exec command failed: ${JSON.stringify(fbCmd)}`)
  need(execLog.filter(e => e.inst === inst2Id).length > execBeforeFallback, "Fallback command did not go through a37.exec")

  // With every accepted fixture skill now own-only, an empty worker is fully synchronized.
  await until("Fallback worker was never measured", () => store.get("server", srv2.id)?.load?.online)
  need(skills.where("rented-ok", "own").ok, "Could not withdraw the last eligible fixture skill")
  await skills.bring(store.get("server", srv2.id)!)
  const accepted = skills.view().skills.filter(row => row.accepted)
  need(accepted.length > 0 && accepted.every(row => row.to === "own" &&
    row.on.some(copy => copy.server === srv2.id && copy.state === "not-allowed" && !copy.ours) &&
    !existsSync(join(inst2.home, ".agents/skills", row.name))),
    "Own-only skills must be excluded from rental delivery and missing-skill reports")

  // Stop and sleep all puts rented machines to sleep and cuts connections.
  await elastic.stopAll()
  need(store.get("server", srv2.id)?.rented?.state === "asleep", "stopAll did not put rented machine to sleep")
  need(!agents.connected(srv2.id), "stopAll left rented agent connected")

  // ============================================================================
  // 10. Guest gets NONE of the skills orders and NO skillsRev or skillsWaiting;
  //     owner gets hello.skillsWaiting, all 6 skills.* orders, skillsRev, home.save -> ownerSaved, and capped skills.text.
  // ============================================================================
  // Put a server-only skill on `own` to test skills.look + skills.take through WebSocket.
  mkdirSync(join(ownHome, ".agents/skills/only-on-own"), { recursive: true })
  writeFileSync(join(ownHome, ".agents/skills/only-on-own/SKILL.md"), makeSkillMd("only-on-own", "Only on own.", "Server-only body.\n"))

  const owner = openLive("owner-tok")
  const guest = openLive("guest-tok")
  try {
    const ownerHello = await owner.until("Owner did not get hello", m => m.docs && m)
    const guestHello = await guest.until("Guest did not get hello", m => m.docs && m)
    need(ownerHello.skillsWaiting === 1, `Expected owner hello.skillsWaiting=1, got ${JSON.stringify(ownerHello.skillsWaiting)}`)
    need(!("skillsWaiting" in guestHello), `Guest hello must NOT include skillsWaiting: ${JSON.stringify(guestHello.skillsWaiting)}`)

    // Guest is refused all 6 skills.* orders.
    const guestOrders: [string, object][] = [
      ["skills.list", {}],
      ["skills.look", {}],
      ["skills.text", { name: "waiting-skill" }],
      ["skills.accept", { name: "waiting-skill", hash: "0".repeat(64) }],
      ["skills.where", { name: "waiting-skill", to: "rented" }],
      ["skills.take", { name: "only-on-own", server: "own", hash: "0".repeat(64) }],
    ]
    for (const [ord, payload] of guestOrders) {
      guest.told.length = 0
      guest.order(ord, payload)
      const w = await guest.until(`Guest was not refused ${ord}`, m => m.wrong)
      need(w === "Only the owner can do that.", `Unexpected guest refusal for ${ord}: ${w}`)
    }
    guest.told.length = 0

    // Owner skills.list
    owner.told.length = 0
    owner.order("skills.list", {})
    const listed = await owner.until("Owner got no skills.list answer", m => m.skills)
    need(listed.state === "ok" && listed.skills.some((s: any) => s.name === "waiting-skill" && s.waiting), `Unexpected skills.list: ${JSON.stringify(listed)}`)

    // Owner skills.text on normal skill, missing skill, and huge skill (must stay below 256 KB socket limit with exact hash).
    owner.told.length = 0
    owner.order("skills.text", { name: "waiting-skill" })
    const waitText = await owner.until("Owner got no skills.text answer", m => "skillText" in m && m.name === "waiting-skill" && m)
    need(waitText.skillText?.hash && waitText.skillText.files.length === 1, `Bad waiting-skill text: ${JSON.stringify(waitText)}`)

    owner.told.length = 0
    owner.order("skills.text", { name: "no-such-skill" })
    const missingText = await owner.until("Owner got no null skills.text answer", m => "skillText" in m && m.name === "no-such-skill" && m)
    need(missingText.skillText === null, `Expected null skillText for missing skill: ${JSON.stringify(missingText)}`)

    owner.told.length = 0
    owner.order("skills.text", { name: "huge-skill" })
    const hugeMsg = await owner.until("Owner got no huge-skill text", m => "skillText" in m && m.name === "huge-skill" && m)
    const hugeBytes = Buffer.byteLength(JSON.stringify(hugeMsg), "utf8")
    need(hugeBytes < 256 * 1024, `skills.text answer exceeded 256 KB socket limit (${hugeBytes} bytes)`)
    need(hugeMsg.skillText?.hash === skills.text("huge-skill")!.hash, "Truncated skills.text lost exact skill hash")

    // Owner skills.accept -> returns {skills} AND broadcasts {skillsRev, skillsWaiting: 0} to owner ONLY.
    owner.told.length = 0
    owner.order("skills.accept", { name: "waiting-skill", hash: waitText.skillText.hash, to: "own" })
    const accView = await owner.until("Owner got no skills.accept answer", m => m.skills)
    need(accView.skills.find((s: any) => s.name === "waiting-skill")?.accepted === true, "skills.accept did not mark waiting-skill accepted")
    const revMsg = await owner.until("Owner did not get skillsRev broadcast with skillsWaiting=0", m => typeof m.skillsRev === "number" && m.skillsWaiting === 0 && m)
    need(revMsg.skillsRev > 0 && revMsg.skillsWaiting === 0, `Unexpected skillsRev broadcast: ${JSON.stringify(revMsg)}`)

    // Owner skills.where -> switches to rented.
    owner.told.length = 0
    owner.order("skills.where", { name: "waiting-skill", to: "rented" })
    const whereView = await owner.until("Owner got no skills.where answer", m => m.skills)
    need(whereView.skills.find((s: any) => s.name === "waiting-skill")?.to === "rented", "skills.where did not switch to rented")

    // Owner skills.look + skills.take -> takes server-only skill into library.
    owner.told.length = 0
    owner.order("skills.look", {})
    const looked = await owner.until("Owner got no skills.look answer", m => m.skills)
    const ownOnlyHash = looked.skills.find((s: any) => s.name === "only-on-own")?.on.find((o: any) => o.server === "own")?.hash
    need(ownOnlyHash, `skills.look did not find only-on-own hash on own: ${JSON.stringify(looked.skills.find((s: any) => s.name === "only-on-own"))}`)

    owner.told.length = 0
    owner.order("skills.take", { name: "only-on-own", server: "own", hash: ownOnlyHash })
    const taken = await owner.until("Owner got no skills.take answer", m => m.skillTaken && m)
    need(taken.skillTaken.ok === true && taken.skillTaken.name === "only-on-own", `skills.take failed: ${JSON.stringify(taken.skillTaken)}`)
    need(taken.skills.skills.find((s: any) => s.name === "only-on-own")?.library === true, "Taken skill missing from library in returned view")

    // Owner home.save touching skills/ calls ownerSaved and auto-accepts without waiting.
    owner.told.length = 0
    const ownerSkillText = makeSkillMd("owner-edit", "Saved by owner in page.", "Direct owner edit.\n")
    owner.order("home.save", {
      ask: 77,
      ops: [{ op: "write", path: "skills/owner-edit/SKILL.md", text: ownerSkillText }],
      why: "Owner adds owner-edit skill",
    })
    const savedReply = await owner.until("Owner got no home.save answer", m => m.ask === 77 && m.homeSaved)
    need(savedReply.ok && savedReply.pushed, `home.save failed: ${JSON.stringify(savedReply)}`)
    owner.told.length = 0
    owner.order("skills.list", {})
    const afterSave = await owner.until("No skills.list after home.save", m => m.skills)
    const ownerEditRow = afterSave.skills.find((s: any) => s.name === "owner-edit")
    need(ownerEditRow?.accepted === true && !ownerEditRow.waiting, `home.save did not auto-accept via ownerSaved: ${JSON.stringify(ownerEditRow)}`)

    // Barrier on guest socket, then confirm guest NEVER received skillsRev or skillsWaiting.
    guest.order("skills.list", {})
    await guest.until("Guest barrier failed", m => m.wrong)
    need(
      !guest.told.some(m => "skillsRev" in m || "skillsWaiting" in m),
      `Guest received skillsRev/skillsWaiting broadcast: ${JSON.stringify(guest.told.filter(m => "skillsRev" in m || "skillsWaiting" in m))}`,
    )
  } finally {
    owner.close()
    guest.close()
  }

  offListen()
  elasticAc.abort()
  skillsAc.abort()
  await Promise.race([Promise.allSettled([elasticLoop, sLoop]), Bun.sleep(1_000)])
  console.log(`Rented machines, agent, and skills wiring passed (${execLog.length} mock execs, ${apiLog.length} API calls).`)
} catch (e) {
  console.error(e)
  code = 1
} finally {
  if (keepOwnFresh) clearInterval(keepOwnFresh)
  elasticAc.abort()
  skillsAc.abort()
  agents.stop()
  away.stop(true)
  killTracked()
  ts.close()
  process.exit(code)
}
