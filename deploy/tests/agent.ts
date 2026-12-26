/**
 * End-to-end trials of the Ichor agent (`src/agent.ts`) and its door (`src/agents.ts`):
 * real `src/main.ts` and `src/agent.ts` processes, real install script, TCP proxy cuts,
 * never-twice execution, revocation, 5 MB chunked I/O, self-update, rollback, wrong hash,
 * root/TLS/guest guards, and zero secret leaks.
 */
import { createHash } from "node:crypto"
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { checkNotRoot, checkOrigin } from "../../src/agent.ts"
import { fakeTs, type FakeTs } from "../fake-ts.ts"
import { started } from "../pace.ts"
import { freePort, spawnGroup, type Spawned } from "../side.ts"

const ROOT = join(import.meta.dir, "../..")
const AGENT_SRC = join(ROOT, "src/agent.ts")
const BASE_PATH = `${dirname(process.execPath)}:${process.env.PATH!}`
const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

async function until<T>(what: string, check: () => T | Promise<T>, maxMs = 30_000): Promise<NonNullable<T>> {
  const end = Date.now() + maxMs
  let lastErr: unknown
  while (Date.now() < end) {
    try {
      const v = await check()
      if (v) return v as NonNullable<T>
    } catch (e) { lastErr = e }
    await Bun.sleep(25)
  }
  throw new Error(lastErr ? `${what} (${lastErr instanceof Error ? lastErr.message : String(lastErr)})` : what)
}

/** Tracks spawned processes, raw PIDs, servers, and temp dirs for guaranteed cleanup. */
class Cleanup {
  groups: Spawned[] = []
  pids: number[] = []
  dirs: string[] = []
  closers: (() => void)[] = []

  dir(prefix: string): string {
    const d = mkdtempSync(`/tmp/${prefix}-`)
    this.dirs.push(d)
    return d
  }

  spawn(cmd: string[], env: Record<string, string>, cwd = ROOT): Spawned {
    const g = spawnGroup(cmd, { cwd, env })
    this.groups.push(g)
    return g
  }

  addPid(pid: number) {
    if (Number.isInteger(pid) && pid > 1) this.pids.push(pid)
  }

  addCloser(fn: () => void) {
    this.closers.push(fn)
  }

  async finish() {
    for (const fn of this.closers) try { fn() } catch {}
    for (const g of this.groups) g.kill("SIGTERM")
    for (const pid of this.pids) {
      try { process.kill(-pid, "SIGTERM") } catch {}
      try { process.kill(pid, "SIGTERM") } catch {}
    }
    await Promise.race([Promise.allSettled(this.groups.map(g => g.exited)), Bun.sleep(1_500)])
    for (const g of this.groups) g.kill("SIGKILL")
    for (const pid of this.pids) {
      try { process.kill(-pid, "SIGKILL") } catch {}
      try { process.kill(pid, "SIGKILL") } catch {}
    }
    await Promise.race([Promise.allSettled(this.groups.map(g => g.exited)), Bun.sleep(500)])
    for (const d of this.dirs) {
      try { rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }) } catch {}
    }
  }
}

function seedAuth(ichorHome: string, ts: FakeTs) {
  mkdirSync(ichorHome, { recursive: true, mode: 0o700 })
  const now = Date.now()
  ts.seedSession({ token: "owner-tok", user: "owner", email: "owner@example.invalid", via: "ts", until: now + 3_600_000 })
  ts.seedSession({ token: "guest-tok", user: "guest", email: "guest@example.invalid", via: "ts", until: now + 3_600_000 })
  ts.seed("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 })
  ts.seed("user", { id: "guest", name: "Guest", email: "guest@example.invalid", role: "guest", at: 1 })
  const models = { god: "claudeAgent/a:b", leader: "claudeAgent/a:b", party: "claudeAgent/a:b", judge: "claudeAgent/a:b", helper: "claudeAgent/a:b" }
  ts.seed("project", { id: "p1", name: "Hall", url: "https://example.invalid/hall.git", branch: "main", rule: "any", servers: [], push: "ask", models, members: ["guest"] })
}

function openLive(port: number, tok: string) {
  const origin = `http://127.0.0.1:${port}`
  const told: any[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie: `ichor=${tok}`, origin } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
  return {
    told,
    order: (order: string, x: object = {}) => ws.send(JSON.stringify({ order, ...x })),
    close: () => { try { ws.close() } catch {} },
    until<T>(what: string, find: (m: any, all: any[]) => T, maxMs = 30_000) {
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

function walkFiles(dir: string): string[] {
  if (!existsSync(dir)) return []
  const out: string[] = []
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    let st
    try { st = statSync(full) } catch { continue }
    if (st.isDirectory()) out.push(...walkFiles(full))
    else out.push(full)
  }
  return out
}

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

/** Small helper to wait for a process started via Bun.spawn. */
async function runProc(cmd: string[], env: Record<string, string>) {
  const p = Bun.spawn(cmd, { env, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, exitCode] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { exitCode, stdout, stderr }
}

// ============================================================================
// Suite A: Real src/main.ts + real install script + codes + keys + guests + secret audit
// ============================================================================
async function suiteA() {
  const c = new Cleanup()
  try {
    const ichorHome = c.dir("ichor-a-srv")
    const agentHome = c.dir("ichor-a-ag")
    const guardBin = c.dir("ichor-a-bin")
    const serviceTouched = join(agentHome, "systemd-was-called")
    // Trap systemctl and loginctl on PATH to prove the installer never calls them for temp HOME / NO_SERVICE.
    for (const cmd of ["systemctl", "loginctl"]) {
      const p = join(guardBin, cmd)
      writeFileSync(p, `#!/bin/sh\necho called > "${serviceTouched}"\nexit 1\n`, { mode: 0o755 })
    }

    const ts = fakeTs()
    c.addCloser(() => ts.close())
    seedAuth(ichorHome, ts)
    const port = freePort()
    const origin = `http://127.0.0.1:${port}`
    const app = c.spawn([process.execPath, "src/main.ts"], {
      PATH: process.env.PATH!,
      HOME: ichorHome,
      ICHOR_HOME: ichorHome,
      ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: origin,
      ICHOR_OWNER: "owner@example.invalid",
      ICHOR_EMPTY: "1",
      ICHOR_DEV: "1",
      ICHOR_TEST: "1",
      ICHOR_AGENT_RETRY_MS: "150",
      ...ts.env,
    })
    await started(`${origin}/health`, app.exited)

    const owner = openLive(port, "owner-tok")
    const guest = openLive(port, "guest-tok")
    c.addCloser(() => { owner.close(); guest.close() })
    await owner.until("Owner did not get hello", m => m.docs)
    await guest.until("Guest did not get hello", m => m.docs)

    // 1. Guest gets none of the agent orders.
    for (const [ord, payload] of [["agent.code", { server: "box-g" }], ["agent.revoke", { server: "box-g" }], ["agent.list", {}]] as const) {
      guest.told.length = 0
      guest.order(ord, payload)
      const w = await guest.until(`Guest was not refused ${ord}`, m => m.wrong)
      need(w === "Only the owner can do that.", `Unexpected guest refusal for ${ord}: ${w}`)
    }

    // 2. Non-loopback caller on non-HTTPS origin is refused on all /agent/* routes.
    for (const [method, path] of [["GET", "/agent/install"], ["GET", "/agent/program"], ["POST", "/agent/join"], ["GET", "/agent/me"]] as const) {
      const r = await fetch(`${origin}${path}`, { method, headers: { "x-forwarded-for": "203.0.113.5" } })
      need(r.status === 403, `${method} ${path} did not refuse non-loopback HTTP (${r.status})`)
    }

    // 3. Program endpoint serves exact src/agent.ts with sha256 header.
    const progRes = await fetch(`${origin}/agent/program`)
    const progBytes = new Uint8Array(await progRes.arrayBuffer())
    const expectedSha = sha(readFileSync(AGENT_SRC))
    need(progRes.ok && progRes.headers.get("x-ichor-sha256") === expectedSha && sha(progBytes) === expectedSha, "GET /agent/program hash mismatch")

    // 4. Owner generates code and joins through the REAL install script.
    owner.told.length = 0
    owner.order("agent.code", { server: "box-install" })
    const codeMsg = await owner.until("No agentCode answer", m => m.agentCode)
    need(codeMsg.server === "box-install" && codeMsg.until > Date.now(), "Bad agentCode shape")
    const codeMatch = codeMsg.line.match(/ICHOR_CODE=([A-Za-z0-9_-]+)/)
    need(codeMatch && codeMsg.line === `curl -fsS ${origin}/agent/install | ICHOR_CODE=${codeMatch[1]} bash`, `Unexpected install line: ${codeMsg.line}`)
    const joinCode = codeMatch[1]!
    if (Bun.which("fish")) {
      const f = await runProc(["fish", "-n", "-c", codeMsg.line], { PATH: BASE_PATH, HOME: agentHome })
      need(f.exitCode === 0, `Install line is not valid fish syntax: ${f.stderr}`)
    }

    // Run real install script via bash (using guardBin first on PATH to prove systemctl/loginctl are NOT called).
    const instEnv = {
      PATH: `${guardBin}:${BASE_PATH}`,
      HOME: agentHome,
      ICHOR_AGENT_NO_SERVICE: "1",
      ICHOR_AGENT_RETRY_MS: "150",
    }
    const inst = await runProc(["bash", "-c", codeMsg.line], instEnv)
    need(inst.exitCode === 0, `Install script failed (${inst.exitCode}): ${inst.stderr}`)
    need(!existsSync(serviceTouched), "Installer called systemctl/loginctl despite temp HOME / ICHOR_AGENT_NO_SERVICE=1")

    const agentDir = join(agentHome, ".ichor/agent")
    const keepPidFile = join(agentDir, "keep.pid")
    await until("keep.pid not created", () => existsSync(keepPidFile))
    const keepPid = Number(readFileSync(keepPidFile, "utf8").trim())
    c.addPid(keepPid)

    // Wait for server document to show connected, agent.only=true, ssh=<name>.invalid, version=expectedSha.
    const srvDoc = await owner.until("Agent did not connect after install", m =>
      m.kind === "server" && m.doc?.id === "box-install" && m.doc?.agent?.connected === true && m.doc)
    need(srvDoc.agent.only === true, `Expected agent.only=true, got ${JSON.stringify(srvDoc.agent)}`)
    need(srvDoc.ssh === "box-install.invalid", `Expected ssh=box-install.invalid, got ${srvDoc.ssh}`)
    need(srvDoc.agent.version === expectedSha, `Expected version=${expectedSha}, got ${srvDoc.agent.version}`)

    // Check agent.list has our join.
    owner.told.length = 0
    owner.order("agent.list")
    const listed = await owner.until("No agent.list answer", m => m.agents)
    need(listed.some((a: any) => a.server === "box-install" && a.via === "owner" && !a.revoked && a.at > 0 && a.from), `Bad agent.list: ${JSON.stringify(listed)}`)

    // Running the install script a second time with a working key is harmless and keeps the same key & keep process.
    const keyFile = join(agentDir, "key")
    const agentKey = readFileSync(keyFile, "utf8").trim()
    need(agentKey.length >= 32, "Agent key too short")
    const inst2 = await runProc(["bash", "-c", `curl -fsS ${origin}/agent/install | bash`], instEnv)
    need(inst2.exitCode === 0, `Second install run failed: ${inst2.stderr}`)
    need(readFileSync(keyFile, "utf8").trim() === agentKey, "Second install replaced working key")
    need(Number(readFileSync(keepPidFile, "utf8").trim()) === keepPid, "Second install started a second keep process")

    // 5. Used code refused.
    const usedRes = await fetch(`${origin}/agent/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: joinCode, host: "again" }),
    })
    need(usedRes.status === 401, `Used code was not refused (${usedRes.status})`)

    // 6. Expired code refused.
    owner.told.length = 0
    owner.order("agent.code", { server: "box-exp" })
    const expCodeMsg = await owner.until("No second agentCode", m => m.agentCode)
    const expCode = expCodeMsg.line.match(/ICHOR_CODE=([A-Za-z0-9_-]+)/)![1]!
    const expHash = sha(expCode)
    const expRow = await until("agent_codes row flushed", () => ts.privateRows<{ hash: string; server: string; via: string; made: number; until: number }>("agent_codes").find(r => r.hash === expHash))
    ts.seedPrivate("agent_codes", expHash, { ...expRow, until: Date.now() - 1_000 })
    await Bun.sleep(100)
    const expRes = await fetch(`${origin}/agent/join`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: expCode, host: "late" }),
    })
    need(expRes.status === 401, `Expired code was not refused (${expRes.status})`)

    // 7. Wrong key refused on /agent/me and /agent/live; right key accepted on /agent/me.
    need((await fetch(`${origin}/agent/me`, { headers: { authorization: "Bearer wrong-key-value" } })).status === 401, "Wrong key accepted by /agent/me")
    need((await fetch(`${origin}/agent/me`, { headers: { authorization: `Bearer ${agentKey}` } })).status === 200, "Right key rejected by /agent/me")
    const badWsClosed = await new Promise<boolean>(resolve => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/agent/live`, { headers: { authorization: "Bearer wrong-key-value" } } as never)
      ws.onopen = () => { ws.close(); resolve(false) }
      ws.onerror = () => resolve(true)
      ws.onclose = () => resolve(true)
    })
    need(badWsClosed, "Wrong key opened /agent/live WebSocket")

    // 8. Secret audit: key & code in NO log, NO /proc/*/cmdline, NO .db files leaking secrets, and NO file except ~/.ichor/agent/key; permissions 0700/0600.
    need((statSync(agentDir).mode & 0o777) === 0o700, `agent dir mode is ${(statSync(agentDir).mode & 0o777).toString(8)}, expected 700`)
    need((statSync(keyFile).mode & 0o777) === 0o600, `key file mode is ${(statSync(keyFile).mode & 0o777).toString(8)}, expected 600`)
    need(!walkFiles(ichorHome).some(f => /\.db(-wal|-shm)?$/.test(f)), "Unexpected legacy .db file created on disk")
    const privateDump = JSON.stringify([ts.privateRows("agent_codes"), ts.privateRows("agent_keys"), ts.privateRows("agent_joins")])
    need(!privateDump.includes(agentKey) && !privateDump.includes(joinCode) && !privateDump.includes(expCode), "Raw key or code leaked into private_kv store")

    const instOut = inst.stdout + inst.stderr + inst2.stdout + inst2.stderr
    need(!instOut.includes(agentKey) && !instOut.includes(joinCode), "Install output leaked key or code")

    if (existsSync("/proc")) {
      const pidsToCheck = [keepPid, ...findChildPids(keepPid)]
      for (const pid of pidsToCheck) {
        try {
          const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8")
          need(!cmdline.includes(agentKey) && !cmdline.includes(joinCode), `Key or code leaked in /proc/${pid}/cmdline`)
        } catch {}
      }
    }
    for (const f of [...walkFiles(agentHome), ...walkFiles(ichorHome)]) {
      const content = readFileSync(f, "utf8")
      need(!content.includes(joinCode), `Join code leaked into ${f}`)
      if (f !== keyFile) need(!content.includes(agentKey), `Agent key leaked into ${f}`)
    }

    // 9. Revoking cuts socket at once, agent exits 78 and removes key, joins log marks revoked.
    owner.told.length = 0
    owner.order("agent.revoke", { server: "box-install" })
    await owner.until("Server did not disconnect on revoke", m => m.kind === "server" && m.doc?.id === "box-install" && !m.doc?.agent?.connected)
    await until("keep process did not exit after revoke", () => {
      try { process.kill(keepPid, 0); return false } catch { return true }
    })
    need(!existsSync(keyFile), "Key file was not removed after revoke")
    need((await fetch(`${origin}/agent/me`, { headers: { authorization: `Bearer ${agentKey}` } })).status === 401, "Revoked key still works on /agent/me")
    owner.told.length = 0
    owner.order("agent.list")
    const listedAfter = await owner.until("No agent.list after revoke", m => m.agents)
    need(listedAfter.some((a: any) => a.server === "box-install" && typeof a.revoked === "number"), "Revoked timestamp missing from agent.list")

    // 10. server.gone also revokes the key; existing server keeps its ssh when joining.
    owner.order("server", { id: "box-existing", ssh: "user@existing.example", on: true })
    await owner.until("box-existing not created", m => m.kind === "server" && m.doc?.id === "box-existing")
    owner.told.length = 0
    owner.order("agent.code", { server: "box-existing" })
    const existCode = (await owner.until("No box-existing code", m => m.agentCode)).line.match(/ICHOR_CODE=([A-Za-z0-9_-]+)/)![1]!
    const existJoined = await (await fetch(`${origin}/agent/join`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: existCode, host: "h" }) })).json() as { key: string }
    const existSrv = await owner.until("box-existing did not get agent field", m => m.kind === "server" && m.doc?.id === "box-existing" && m.doc?.agent?.joined && m.doc)
    need(existSrv.ssh === "user@existing.example" && !existSrv.agent.only, `Existing server lost ssh or became only: ${JSON.stringify(existSrv)}`)
    need((await fetch(`${origin}/agent/me`, { headers: { authorization: `Bearer ${existJoined.key}` } })).status === 200, "box-existing key invalid before server.gone")
    owner.order("server.gone", { id: "box-existing" })
    await owner.until("box-existing not removed", m => m.kind === "server" && m.gone === "box-existing")
    need((await fetch(`${origin}/agent/me`, { headers: { authorization: `Bearer ${existJoined.key}` } })).status === 401, "server.gone did not revoke agent key")

    // Also verify Ichor's own stdout/stderr never logged the key or code.
    app.kill("SIGTERM")
    await app.exited
    const srvLogs = (await app.stdout) + (await app.stderr)
    need(!srvLogs.includes(agentKey) && !srvLogs.includes(joinCode) && !srvLogs.includes(existJoined.key), "Key or code leaked into Ichor server logs")
  } finally {
    await c.finish()
  }
}

// ============================================================================
// Suite B: Self-update that works, update that fails and rolls back, wrong hash refused
// ============================================================================
async function suiteB() {
  const c = new Cleanup()
  try {
    const ichorHome = c.dir("ichor-b-srv")
    const agentHome = c.dir("ichor-b-ag")
    const progDir = c.dir("ichor-b-prog")
    const ts = fakeTs()
    c.addCloser(() => ts.close())
    seedAuth(ichorHome, ts)

    const baseSrc = readFileSync(AGENT_SRC, "utf8")
    const v1Src = baseSrc
    const v2Src = `${baseSrc}\n// ichor-agent-update-v2\n`
    const v3BadSrc = `#!/usr/bin/env bun\n// hangs without connecting\nawait Bun.sleep(60_000)\n`
    const v1Sha = sha(v1Src)
    const v2Sha = sha(v2Src)
    const v3Sha = sha(v3BadSrc)

    const servedPath = join(progDir, "served.ts")
    writeFileSync(servedPath, v1Src, "utf8")

    const port = freePort()
    const origin = `http://127.0.0.1:${port}`
    const spawnIchor = () => c.spawn([process.execPath, "src/main.ts"], {
      PATH: process.env.PATH!,
      HOME: ichorHome,
      ICHOR_HOME: ichorHome,
      ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: origin,
      ICHOR_OWNER: "owner@example.invalid",
      ICHOR_EMPTY: "1",
      ICHOR_DEV: "1",
      ICHOR_TEST: "1",
      ICHOR_AGENT_PROGRAM: servedPath,
      ...ts.env,
    })

    let app = spawnIchor()
    await started(`${origin}/health`, app.exited)

    const owner = openLive(port, "owner-tok")
    c.addCloser(() => owner.close())
    await owner.until("Suite B owner hello", m => m.docs)

    owner.order("agent.code", { server: "box-upd" })
    const codeMsg = await owner.until("Suite B agentCode", m => m.agentCode)
    const inst = await runProc(["bash", "-c", codeMsg.line], {
      PATH: BASE_PATH,
      HOME: agentHome,
      ICHOR_AGENT_NO_SERVICE: "1",
      ICHOR_AGENT_RETRY_MS: "150",
      ICHOR_AGENT_RETRY_MAX_MS: "1000",
      ICHOR_AGENT_WELCOME_MS: "10000",
    })
    need(inst.exitCode === 0, `Suite B install failed: ${inst.stderr}`)
    const agentDir = join(agentHome, ".ichor/agent")
    await until("Suite B keep.pid", () => existsSync(join(agentDir, "keep.pid")))
    c.addPid(Number(readFileSync(join(agentDir, "keep.pid"), "utf8").trim()))

    await owner.until("Suite B v1 connected", m =>
      m.kind === "server" && m.doc?.id === "box-upd" && m.doc?.agent?.connected === true && m.doc?.agent?.version === v1Sha)

    // 1. Update that works: stop Ichor, swap served.ts to v2, and restart Ichor.
    owner.close()
    app.kill("SIGTERM")
    await app.exited
    writeFileSync(servedPath, v2Src, "utf8")

    app = spawnIchor()
    await started(`${origin}/health`, app.exited)
    const owner2 = openLive(port, "owner-tok")
    c.addCloser(() => owner2.close())
    await owner2.until("Suite B owner2 hello", m => m.docs)

    await owner2.until("Agent did not self-update to v2", () => {
      for (const m of owner2.told) {
        if (m.kind === "server" && m.doc?.id === "box-upd" && m.doc?.agent?.connected === true && m.doc?.agent?.version === v2Sha) return m.doc
        if (m.docs?.server?.some((s: any) => s.id === "box-upd" && s.agent?.connected === true && s.agent?.version === v2Sha)) return m
      }
      return undefined
    }, 30_000).catch(e => {
      const keepPid = existsSync(join(agentDir, "keep.pid")) ? Number(readFileSync(join(agentDir, "keep.pid"), "utf8").trim()) : 0
      const alive = keepPid ? (() => { try { process.kill(keepPid, 0); return true } catch { return false } })() : false
      const cur = existsSync(join(agentDir, "current")) ? readFileSync(join(agentDir, "current"), "utf8").trim() : "none"
      const log = existsSync(join(agentDir, "agent.log")) ? readFileSync(join(agentDir, "agent.log"), "utf8") : "none"
      const keyEx = existsSync(join(agentDir, "key"))
      throw new Error(`${e.message} | keepPid=${keepPid} alive=${alive} key=${keyEx} cur=${cur.slice(0,12)} v1=${v1Sha.slice(0,12)} v2=${v2Sha.slice(0,12)} log=${log}`)
    })
    need(readFileSync(join(agentDir, "current"), "utf8").trim() === v2Sha, "current file did not update to v2")
    need(existsSync(join(agentDir, "versions", `${v2Sha}.ts`)), "v2 version file missing")

    // 2. Update that fails (hangs past welcome timeout) and rolls back to v2, reporting Server.agent.why.
    owner2.close()
    app.kill("SIGTERM")
    await app.exited
    writeFileSync(servedPath, v3BadSrc, "utf8")

    app = spawnIchor()
    await started(`${origin}/health`, app.exited)
    const owner3 = openLive(port, "owner-tok")
    c.addCloser(() => owner3.close())
    await owner3.until("Suite B owner3 hello", m => m.docs)

    const rolledBack = await owner3.until("Agent did not roll back failed update with Server.agent.why", m => {
      const s = m.kind === "server" && m.doc?.id === "box-upd" ? m.doc : m.docs?.server?.find((x: any) => x.id === "box-upd")
      return s?.agent?.connected === true && s?.agent?.version === v2Sha && s?.agent?.why ? s : undefined
    }, 30_000)
    need(/rolled back/i.test(rolledBack.agent.why), `Unexpected rollback why: ${rolledBack.agent.why}`)
    need(readFileSync(join(agentDir, "current"), "utf8").trim() === v2Sha, "current was not restored to v2 after rollback")
    const badJson = JSON.parse(readFileSync(join(agentDir, "bad.json"), "utf8"))
    need(badJson.sha === v3Sha && badJson.until > Date.now(), `bad.json did not record failed hash: ${JSON.stringify(badJson)}`)

    // 3. Program with a wrong hash refused and NEVER written as a version.
    const badHome = c.dir("ichor-b-badhash")
    const fakeSha = "a".repeat(64)
    let sawUpdateFailedWhy = ""
    const tamperedSrv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(r, s) {
        const u = new URL(r.url)
        if (u.pathname === "/agent/join") return Response.json({ server: "box-tamper", key: "tamper-test-key-0123456789abcdef", version: v1Sha })
        if (u.pathname === "/agent/program") {
          // Deliberately return tampered bytes whose sha256 != fakeSha.
          return new Response(`${v1Src}\n// tampered\n`, { headers: { "x-ichor-sha256": fakeSha } })
        }
        if (u.pathname === "/agent/live") return s.upgrade(r) ? undefined : new Response("no", { status: 400 })
        return new Response("no", { status: 404 })
      },
      websocket: {
        message(ws, data) {
          const msg = JSON.parse(String(data))
          if (msg.t === "hello") ws.send(JSON.stringify({ t: "welcome", server: "box-tamper", version: fakeSha, want: [], forget: [] }))
          else if (msg.t === "update.failed") sawUpdateFailedWhy = String(msg.why ?? "")
        },
      },
    })
    c.addCloser(() => tamperedSrv.stop(true))
    const tamperOrigin = `http://127.0.0.1:${tamperedSrv.port}`
    const j = await runProc([process.execPath, AGENT_SRC, "join"], {
      PATH: BASE_PATH, HOME: badHome, ICHOR_ORIGIN: tamperOrigin, ICHOR_CODE: "dummy-code",
    })
    need(j.exitCode === 0, `Tamper join failed: ${j.stderr}`)
    c.spawn([process.execPath, AGENT_SRC, "keep"], {
      PATH: process.env.PATH!,
      HOME: badHome,
      ICHOR_AGENT_RETRY_MS: "150",
    })
    await until("Agent did not reject wrong-hash program", () => sawUpdateFailedWhy.length > 0, 30_000)
    need(/hash/i.test(sawUpdateFailedWhy), `Unexpected wrong-hash reason: ${sawUpdateFailedWhy}`)
    need(!existsSync(join(badHome, ".ichor/agent/versions", `${fakeSha}.ts`)), "Wrong-hash program was written to versions/")
  } finally {
    await c.finish()
  }
}

// ============================================================================
// Suite C: Real servers.run() + real src/agent.ts processes + TCP proxy
// (executed inside a clean child bun process that imports src/main.ts + src/servers.ts + src/agents.ts)
// ============================================================================
async function suiteC() {
  const c = new Cleanup()
  try {
    const workDir = c.dir("ichor-c-work")
    const ichorHome = join(workDir, "ichor")
    const port = freePort()
    const driver = join(workDir, "driver.ts")

    writeFileSync(driver, `
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { connect, createServer, type Socket as NetSocket } from "node:net"
import { join } from "node:path"

const ROOT = ${JSON.stringify(ROOT)}
const AGENT_SRC = ${JSON.stringify(AGENT_SRC)}
const WORK = ${JSON.stringify(workDir)}
const ICHOR_HOME = ${JSON.stringify(ichorHome)}
const PORT = ${port}
const ORIGIN = "http://127.0.0.1:" + PORT

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

async function until<T>(what: string, fn: () => T | Promise<T>, maxMs = 30_000): Promise<NonNullable<T>> {
  const end = Date.now() + maxMs
  while (Date.now() < end) {
    const v = await fn()
    if (v) return v as NonNullable<T>
    await Bun.sleep(20)
  }
  throw new Error(what)
}

function findChildPids(ppid: number): number[] {
  const out: number[] = []
  if (!existsSync("/proc")) return out
  for (const name of readdirSync("/proc")) {
    if (!/^\\d+$/.test(name)) continue
    try {
      const stat = readFileSync(\`/proc/\${name}/stat\`, "utf8")
      const afterComm = stat.slice(stat.lastIndexOf(")") + 2).split(" ")
      if (Number(afterComm[1]) === ppid) out.push(Number(name))
    } catch {}
  }
  return out
}

async function startProxy(targetPort: number) {
  const pairs = new Set<[NetSocket, NetSocket]>()
  let cutServerBytes = 0
  let seenServerBytes = 0
  const srv = createServer(client => {
    const upstream = connect({ host: "127.0.0.1", port: targetPort })
    const pair: [NetSocket, NetSocket] = [client, upstream]
    pairs.add(pair)
    const drop = () => { pairs.delete(pair); client.destroy(); upstream.destroy() }
    client.on("data", chunk => { if (!upstream.destroyed) upstream.write(chunk) })
    upstream.on("data", chunk => {
      if (cutServerBytes > 0) {
        seenServerBytes += chunk.length
        if (seenServerBytes >= cutServerBytes) {
          cutServerBytes = 0
          seenServerBytes = 0
          const part = chunk.subarray(0, Math.min(256, chunk.length))
          if (!client.destroyed && part.length) client.write(part)
          setTimeout(drop, 5)
          return
        }
      }
      if (!client.destroyed) client.write(chunk)
    })
    client.on("error", drop)
    upstream.on("error", drop)
    client.on("close", drop)
    upstream.on("close", drop)
  })
  await new Promise<void>(r => srv.listen(0, "127.0.0.1", r))
  return {
    port: (srv.address() as { port: number }).port,
    cut() { for (const [a, b] of [...pairs]) { pairs.delete([a, b]); a.destroy(); b.destroy() } },
    cutAfter(n: number) { seenServerBytes = 0; cutServerBytes = n },
    close() { for (const [a, b] of [...pairs]) { a.destroy(); b.destroy() }; pairs.clear(); try { srv.close() } catch {} },
  }
}

for (const k of Object.keys(process.env)) if (/^(ICHOR_|TS_|MODEL_|GITHUB_|AGENT37|SPEECH)/.test(k)) delete process.env[k]
Object.assign(process.env, {
  ICHOR_HOME,
  ICHOR_PORT: String(PORT),
  ICHOR_HOST: "127.0.0.1",
  ICHOR_ORIGIN: ORIGIN,
  ICHOR_EMPTY: "1",
  ICHOR_DEV: "1",
  ICHOR_TEST: "1",
})

const { get, save } = await import(join(ROOT, "src/store.ts"))
const agents = await import(join(ROOT, "src/agents.ts"))
const { run } = await import(join(ROOT, "src/servers.ts"))
await import(join(ROOT, "src/main.ts"))

const spawned: ReturnType<typeof Bun.spawn>[] = []
const proxies: { close(): void }[] = []

async function spawnAgent(serverName: string, viaOrigin: string, agentHome: string) {
  mkdirSync(agentHome, { recursive: true, mode: 0o700 })
  const c = agents.code(serverName, "owner")
  const j = Bun.spawn([process.execPath, AGENT_SRC, "join"], {
    env: { PATH: process.env.PATH!, HOME: agentHome, ICHOR_ORIGIN: viaOrigin, ICHOR_CODE: c.code },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [jErr, jCode] = await Promise.all([new Response(j.stderr).text(), j.exited])
  need(jCode === 0, \`join \${serverName} failed: \${jErr}\`)
  const proc = Bun.spawn([process.execPath, AGENT_SRC, "keep"], {
    env: { PATH: process.env.PATH!, HOME: agentHome, ICHOR_AGENT_RETRY_MS: "150", ICHOR_AGENT_RETRY_MAX_MS: "1000" },
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  })
  spawned.push(proc)
  await until(\`\${serverName} did not connect\`, () => agents.connected(serverName))
  return proc
}

try {
  // 1. No agent: today's way (local bash when ssh is null).
  const localSrv = save("server", { id: "local-box", ssh: null, on: true })
  const localRes = await run(localSrv, "echo hello-local")
  need(localRes.ok && localRes.out.trim() === "hello-local", \`No-agent fallback failed: \${JSON.stringify(localRes)}\`)

  // 2. agent.only without connection NEVER runs on this machine.
  const marker = join(WORK, "must-not-exist")
  const orphanSrv = save("server", { id: "orphan-box", ssh: "orphan-box.invalid", on: true, agent: { joined: Date.now(), only: true } })
  const orphanRes = await run(orphanSrv, 'touch "$M"; echo ran', { M: marker })
  need(!orphanRes.ok && orphanRes.err === "The Ichor agent there is not connected." && !existsSync(marker), \`agent.only ran locally or wrong error: \${JSON.stringify(orphanRes)}\`)

  // 3. Sleeping rented machine is NEVER woken / run even if an agent is connected.
  const proxySleep = await startProxy(PORT)
  proxies.push(proxySleep)
  save("server", { id: "rent-sleep", ssh: null, on: true, rented: { instance: "i-sleep", state: "awake", made: Date.now() } })
  await spawnAgent("rent-sleep", \`http://127.0.0.1:\${proxySleep.port}\`, join(WORK, "ag-sleep"))
  const sleepingSrv = save("server", { ...get("server", "rent-sleep")!, rented: { instance: "i-sleep", state: "asleep", made: Date.now() } })
  const sleepRes = await run(sleepingSrv, 'touch "$M"', { M: marker })
  need(!sleepRes.ok && sleepRes.err === "This rented machine sleeps." && !existsSync(marker), \`Sleeping rented server ran command: \${JSON.stringify(sleepRes)}\`)
  agents.drop("rent-sleep")

  // 4. Connected agent through TCP proxy: 5 MB input/output, concurrent runs, drain, timeout, lost conn, killed agent.
  const proxy = await startProxy(PORT)
  proxies.push(proxy)
  const agHome = join(WORK, "ag-work")
  const keepProc = await spawnAgent("box-work", \`http://127.0.0.1:\${proxy.port}\`, agHome)
  const boxWork = () => get("server", "box-work")!

  // 4a. 5 MB input and 5 MB output.
  const fiveMb = "0123456789abcdef".repeat(327_680) // exactly 5,242,880 bytes (5 MiB)
  const bigRes = await run(boxWork(), "cat", {}, fiveMb, 30_000)
  need(bigRes.ok && bigRes.out.length === fiveMb.length && bigRes.out === fiveMb, \`5 MB roundtrip failed: ok=\${bigRes.ok} len=\${bigRes.out.length} err=\${bigRes.err}\`)

  // 4b. Concurrent commands + drain (background child holding stdout pipe) + timeout.
  const [c1, c2, c3, drained, timedOut] = await Promise.all([
    run(boxWork(), 'echo "a=$V"', { V: "one" }),
    run(boxWork(), 'echo "b=$V"', { V: "two" }),
    run(boxWork(), 'echo "c=$V"', { V: "three" }),
    run(boxWork(), '(sleep 30 &) ; echo drained-ok', {}, "", 10_000),
    run(boxWork(), "sleep 10", {}, "", 1_000),
  ])
  need(c1.ok && c1.out.trim() === "a=one" && c2.ok && c2.out.trim() === "b=two" && c3.ok && c3.out.trim() === "c=three", "Concurrent runs failed")
  need(drained.ok && drained.out.includes("drained-ok"), \`Drain failed: \${JSON.stringify(drained)}\`)
  need(!timedOut.ok && timedOut.err === "It took too long.", \`Timeout error wrong: \${JSON.stringify(timedOut)}\`)

  // 4c. Lost connection in the middle of a command: appends 1 line, file has 1 line, answer still arrives.
  const log1 = join(WORK, "once-cut.log")
  const flag1Start = join(WORK, "flag1.start")
  const flag1Go = join(WORK, "flag1.go")
  const cutRunP = run(boxWork(), 'echo line >> "$F"; touch "$S"; while [ ! -f "$G" ]; do sleep 0.03; done; echo after-cut', { F: log1, S: flag1Start, G: flag1Go }, "", 20_000)
  await until("cut command did not start", () => existsSync(flag1Start))
  proxy.cut()
  await until("Ichor did not see disconnect", () => !agents.connected("box-work"))
  writeFileSync(flag1Go, "go")
  const cutRes = await cutRunP
  need(cutRes.ok && cutRes.out.trim() === "after-cut", \`Mid-command cut did not recover answer: \${JSON.stringify(cutRes)}\`)
  need(readFileSync(log1, "utf8").trim().split("\\n").length === 1, \`Mid-command cut ran more than once: \${readFileSync(log1, "utf8")}\`)

  // 4d. Agent killed in the middle of a command: lost=true, passing error text, exactly 1 line.
  const passing = /took too long|timed? ?out|ssh:|mux_client|kex_exchange|connection (refused|reset|closed)|broken pipe|econn|not running|could not (reach|resolve)|database is locked|temporar|early eof|unable to access|index\\.lock/i
  const log2 = join(WORK, "once-kill.log")
  const flag2Start = join(WORK, "flag2.start")
  const killRunP = run(boxWork(), 'echo line >> "$F"; touch "$S"; sleep 20', { F: log2, S: flag2Start }, "", 20_000)
  await until("kill command did not start", () => existsSync(flag2Start))
  const keepPid = Number(readFileSync(join(agHome, ".ichor/agent/keep.pid"), "utf8").trim())
  const kids = findChildPids(keepPid)
  need(kids.length >= 1, \`Could not find work child of keep pid \${keepPid}\`)
  for (const pid of kids) try { process.kill(pid, "SIGKILL") } catch {}
  const killRes = await killRunP
  need(!killRes.ok && killRes.lost === true && passing.test(killRes.err), \`Killed agent did not return lost+passing: \${JSON.stringify(killRes)}\`)
  need(readFileSync(log2, "utf8").trim().split("\\n").length === 1, \`Killed agent ran more than once: \${readFileSync(log2, "utf8")}\`)
  await until("box-work did not reconnect after kill", () => agents.connected("box-work"))

  // 5. Connection lost before all pieces arrived: NOT started on agent, then run ONCE by today's way.
  const proxyCut = await startProxy(PORT)
  proxies.push(proxyCut)
  const fbHome = join(WORK, "ag-fb")
  save("server", { id: "box-fb", ssh: null, on: true })
  await spawnAgent("box-fb", \`http://127.0.0.1:\${proxyCut.port}\`, fbHome)
  const log3 = join(WORK, "once-fb.log")
  const bigInput = "Z".repeat(450 * 1024) // > 9 chunks (window is 4), so cutting after 40 KB stops before all pieces arrive.
  proxyCut.cutAfter(40 * 1024)
  const fbRes = await run(get("server", "box-fb")!, 'echo fb >> "$F"; wc -c', { F: log3 }, bigInput, 20_000)
  need(fbRes.ok && Number(fbRes.out.trim()) === bigInput.length, \`Mid-pieces fallback failed: \${JSON.stringify(fbRes)}\`)
  need(readFileSync(log3, "utf8").trim().split("\\n").length === 1, \`Mid-pieces fallback ran more than once: \${readFileSync(log3, "utf8")}\`)
  const fbJournal = readdirSync(join(fbHome, ".ichor/agent/journal"))
  need(fbJournal.length === 0, \`Agent started incomplete command! Journal: \${JSON.stringify(fbJournal)}\`)

  // 6. Key taken back while a command runs: socket gone at once, agent exits 78, running command killed, run returns lost.
  const revHome = join(WORK, "ag-rev")
  const revKeep = await spawnAgent("box-rev", ORIGIN, revHome)
  const flagRev = join(WORK, "flag-rev.start")
  const revRunP = run(get("server", "box-rev")!, 'touch "$S"; sleep 30', { S: flagRev }, "", 20_000)
  await until("revoke command did not start", () => existsSync(flagRev))
  agents.revoke("box-rev")
  need(!agents.connected("box-rev"), "Socket still connected right after revoke")
  const revRes = await revRunP
  need(!revRes.ok && revRes.lost === true && passing.test(revRes.err), \`Revoke while running did not return lost: \${JSON.stringify(revRes)}\`)
  const revExit = await Promise.race([revKeep.exited, Bun.sleep(10_000).then(() => -1)])
  need(revExit === 78, \`Revoked agent keep exited with \${revExit}, expected 78\`)
  need(!existsSync(join(revHome, ".ichor/agent/key")), "Revoked agent kept its key file")

  console.log("Suite C passed.")
} finally {
  for (const p of proxies) p.close()
  for (const proc of spawned) {
    try { process.kill(-proc.pid, "SIGKILL") } catch {}
    try { proc.kill("SIGKILL") } catch {}
  }
  agents.stop()
}
process.exit(0)
`)

    const child = c.spawn([process.execPath, driver], {
      PATH: process.env.PATH!,
      HOME: workDir,
    })
    const [stdout, stderr, code] = await Promise.all([child.stdout, child.stderr, child.exited])
    need(code === 0, `Suite C failed (exit ${code}):\n${stdout}\n${stderr}`)
  } finally {
    await c.finish()
  }
}

// ============================================================================
// Suite D: Direct security checks (uid 0 refused, http to another host refused)
// ============================================================================
async function suiteD() {
  const c = new Cleanup()
  try {
    // 1. uid 0 refused: direct check in src/agent.ts
    let threwRoot = false
    try { checkNotRoot(0) } catch { threwRoot = true }
    need(threwRoot, "checkNotRoot(0) did not throw")
    checkNotRoot(1000)

    // 2. uid 0 refused in real /agent/install script (using a fake `id` returning 0 in temp PATH)
    const ichorHome = c.dir("ichor-d-srv")
    const fakeBin = c.dir("ichor-d-bin")
    const agentHome = c.dir("ichor-d-ag")
    writeFileSync(join(fakeBin, "id"), "#!/bin/sh\necho 0\n", { mode: 0o755 })
    const port = freePort()
    const origin = `http://127.0.0.1:${port}`
    const app = c.spawn([process.execPath, "src/main.ts"], {
      PATH: process.env.PATH!,
      HOME: ichorHome,
      ICHOR_HOME: ichorHome,
      ICHOR_PORT: String(port),
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: origin,
      ICHOR_EMPTY: "1",
      ICHOR_DEV: "1",
      ICHOR_TEST: "1",
    })
    await started(`${origin}/health`, app.exited)
    const script = await (await fetch(`${origin}/agent/install`)).text()
    const rootRun = Bun.spawnSync(["bash", "-s"], {
      stdin: new TextEncoder().encode(script),
      env: { PATH: `${fakeBin}:${BASE_PATH}`, HOME: agentHome, ICHOR_AGENT_NO_SERVICE: "1" },
      stdout: "pipe",
      stderr: "pipe",
    })
    need(rootRun.exitCode !== 0 && /root|uid 0/i.test(rootRun.stderr.toString()), `Install script did not refuse uid 0: ${rootRun.exitCode} ${rootRun.stderr.toString()}`)

    // 3. http to another host refused: direct check + real src/agent.ts process.
    for (const bad of ["http://example.com", "http://10.0.0.2:4100", "http://192.168.1.5", "ftp://example.com", "not-a-url"]) {
      let threw = false
      try { checkOrigin(bad) } catch { threw = true }
      need(threw, `checkOrigin(${bad}) did not throw`)
    }
    for (const good of ["https://ichor.example.com", "http://127.0.0.1:4100", "http://localhost:4100", "http://[::1]:4100"]) {
      need(checkOrigin(good).startsWith("http"), `checkOrigin(${good}) failed`)
    }
    const httpRun = Bun.spawnSync([process.execPath, AGENT_SRC, "join"], {
      env: { PATH: process.env.PATH!, HOME: agentHome, ICHOR_ORIGIN: "http://example.com", ICHOR_CODE: "dummy" },
      stdout: "pipe",
      stderr: "pipe",
    })
    need(httpRun.exitCode !== 0 && /non-TLS/i.test(httpRun.stderr.toString()), `agent.ts did not refuse http://example.com: ${httpRun.exitCode} ${httpRun.stderr.toString()}`)

    // 4. Importing servers.ts, allow.ts, or add.ts before agents.ts must not hit a circular-init ReferenceError.
    for (const first of ["src/servers.ts", "src/allow.ts", "src/add.ts"]) {
      const impHome = c.dir("ichor-d-imp")
      const check = first === "src/servers.ts"
        ? `if (typeof a.byAgent?.run !== "function") process.exit(3)`
        : `if (!a) process.exit(2)`
      const imp = await runProc(
        [process.execPath, "-e", `const a = await import(${JSON.stringify(join(ROOT, first))}); const b = await import(${JSON.stringify(join(ROOT, "src/agents.ts"))}); if (!b.connected) process.exit(2); ${check}; process.exit(0)`],
        { PATH: BASE_PATH, HOME: impHome, ICHOR_HOME: impHome, ICHOR_TEST: "1" },
      )
      need(imp.exitCode === 0, `Importing ${first} before agents.ts crashed (${imp.exitCode}): ${imp.stderr}`)
    }
  } finally {
    await c.finish()
  }
}

const t0 = Date.now()
await Promise.all([suiteA(), suiteB(), suiteC(), suiteD()])
console.log(`All Ichor agent trials passed in ${((Date.now() - t0) / 1000).toFixed(1)}s.`)
process.exit(0)
