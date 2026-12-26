/**
 * Self-contained fixture test for `src/agent-workshop.ts`:
 * - `agentRuntime` Bash discovery & reachability (pretty JSON, explicit T3CODE_HOME despite temp HOME,
 *   original HOME/.t3 before isolation, isolation preservation, preferred running version over stale PATH,
 *   compatible fallback on PATH, rejection of stale/missing/non-executable/invalid-version/unreachable runtimes,
 *   stdin preservation, `set -euo pipefail` safety, no credential leakage)
 * - `agentWorkshop` selection across simulated hosts via `byAgent.run` (alternate host selection, reservation
 *   acquisition/release, project eligibility, resource limits, held workshop reuse & preservation, sanitized room wait)
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const root = process.env.ICHOR_AGENT_WORKSHOP_TEST_ROOT
if (!root) {
  const tmp = mkdtempSync("/tmp/ichor-agent-workshop-")
  const homeDir = join(tmp, "home")
  const ichorHome = join(tmp, "ichor")
  const t3Home = join(tmp, "t3")
  mkdirSync(homeDir, { recursive: true, mode: 0o700 })
  mkdirSync(ichorHome, { recursive: true, mode: 0o700 })
  mkdirSync(t3Home, { recursive: true, mode: 0o700 })
  const child = Bun.spawn([process.execPath, import.meta.path], {
    cwd: join(import.meta.dir, "../.."),
    stdout: "inherit",
    stderr: "inherit",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: homeDir,
      ICHOR_HOME: ichorHome,
      T3CODE_HOME: t3Home,
      ICHOR_TEST: "1",
      ICHOR_AGENT_WORKSHOP_TEST_ROOT: tmp,
    },
  })
  let code = 1
  try {
    code = await child.exited
  } finally {
    rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
  process.exit(code)
}

const { AGENT_RUNTIME_EXIT, AGENT_RUNTIME_PREFIX, agentRuntime, agentWorkshop } = await import("../../src/agent-workshop.ts")
const { byAgent } = await import("../../src/servers.ts")
const { shopJobs, takeOwnShop, takeShop } = await import("../../src/shop.ts")
const { WAIT_SHOP } = await import("../../src/status.ts")
const store = await import("../../src/store.ts")
import type { Ran } from "../../src/servers.ts"
import type { Project, Server } from "../../src/types.ts"

// Build a PATH that has standard host utilities (bash, python3, curl, timeout, bun) but excludes any real `t3`.
const toolsBin = join(root, "tools-bin")
mkdirSync(toolsBin, { recursive: true })
const rawPathDirs = (process.env.PATH ?? "").split(":").filter(Boolean)
const cleanPathDirs = rawPathDirs.filter(dir => !existsSync(join(dir, "t3")))
if (!cleanPathDirs.includes(dirname(process.execPath)) && existsSync(process.execPath)) {
  const bunLink = join(toolsBin, "bun")
  if (!existsSync(bunLink)) symlinkSync(process.execPath, bunLink)
}
const basePath = [toolsBin, ...cleanPathDirs].join(":")

const FAKE_SECRET = "sk-live-secret9999888877776666aaaa"
const FAKE_BEARER = "tok_secret1234567890abcdef98765432"

// Start a real local HTTP server to simulate a reachable T3 Code runtime, and record every request.
const httpRequests: { method: string; path: string }[] = []
const liveServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const u = new URL(req.url)
    httpRequests.push({ method: req.method, path: u.pathname })
    return new Response("ok", { status: 200 })
  },
})

// Allocate a port and immediately close it so we have a guaranteed unreachable localhost port.
const deadProbe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("dead") })
const closedPort = deadProbe.port
deadProbe.stop(true)

function writeFakeT3(path: string, opts: { version: string; versionExit?: number; mcpPort?: number; failMcp?: boolean; executable?: boolean }) {
  mkdirSync(dirname(path), { recursive: true })
  const mcpBlock = opts.failMcp
    ? `echo "mcp failed" >&2; exit 1`
    : `printf '{"url":"http://127.0.0.1:${opts.mcpPort ?? liveServer.port}/mcp","connect":false}\\n'`
  const script = `#!/usr/bin/env bash
case "$1" in
  --version|-v)
    [ -z ${JSON.stringify(opts.version)} ] || printf 't3 v%s\\n' ${JSON.stringify(opts.version)}
    exit ${opts.versionExit ?? 0}
    ;;
  mcp)
    if [ "$2" = "url" ]; then
      ${mcpBlock}
      exit 0
    fi
    ;;
esac
echo "unexpected invocation: $*" >&2
exit 1
`
  writeFileSync(path, script, { mode: opts.executable === false ? 0o644 : 0o755 })
  chmodSync(path, opts.executable === false ? 0o644 : 0o755)
}

function writeRuntimeJson(t3Home: string, data: unknown, pretty = false) {
  const userDir = join(t3Home, "userdata")
  mkdirSync(userDir, { recursive: true })
  const text = typeof data === "string" ? data : JSON.stringify(data, null, pretty ? 2 : 0)
  writeFileSync(join(userDir, "server-runtime.json"), text)
}

async function runBash(
  script: string,
  env: Record<string, string | undefined>,
  opts: { stdin?: string; cwd?: string } = {},
): Promise<{ code: number; out: string; err: string }> {
  const cleanEnv: Record<string, string> = {}
  for (const [k, v] of Object.entries(env)) {
    if (v !== undefined) cleanEnv[k] = v
  }
  const p = Bun.spawn(["bash", "-c", script], {
    cwd: opts.cwd ?? root,
    env: cleanEnv,
    stdin: opts.stdin !== undefined ? new TextEncoder().encode(opts.stdin) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err, code] = await Promise.all([
    new Response(p.stdout).text(),
    new Response(p.stderr).text(),
    p.exited,
  ])
  return { code, out, err }
}

const origByAgent = byAgent.run
let exitCode = 0

try {
  // --- Part 1: Direct `agentRuntime` Bash fragment tests ---

  const ver = "0.1.18-nightly.20261226"

  // Shared stale PATH bin containing an outdated `t3` binary.
  const staleBin = join(root, "stale-bin")
  writeFakeT3(join(staleBin, "t3"), { version: "0.1.0", mcpPort: liveServer.port })

  // An executable shim without a configured Python must still allow the JS parser.
  writeFileSync(join(staleBin, "python3"), "#!/usr/bin/env bash\nexit 1\n", { mode: 0o755 })

  // Shared compatible fallback PATH bin containing a matching `t3` binary.
  const compatBin = join(root, "compat-bin")
  writeFakeT3(join(compatBin, "t3"), { version: ver, mcpPort: liveServer.port })

  // 1. Pretty JSON + original HOME/.t3 before isolation + preferred binary beats stale PATH + stdin & strict mode preserved.
  {
    const hostHome = join(root, "case1-home")
    const t3Home = join(hostHome, ".t3")
    const expectedBin = join(t3Home, "runtime", "versions", ver, "t3")
    writeRuntimeJson(t3Home, {
      version: 1,
      pid: process.pid,
      host: "127.0.0.1",
      port: liveServer.port,
      origin: `http://127.0.0.1:${liveServer.port}`,
      serverVersion: ver,
      authSecret: FAKE_SECRET,
    }, true)
    writeFakeT3(expectedBin, { version: ver, mcpPort: liveServer.port })

    const beforeReqs = httpRequests.length
    const res = await runBash(
      `set -euo pipefail
${agentRuntime}
payload=$(cat)
printf 'HOME=%s\\nT3=%s\\nSTDIN=%s\\n' "$T3CODE_HOME" "$T3" "$payload"
`,
      { PATH: `${staleBin}:${basePath}`, HOME: hostHome },
      { stdin: "caller-stdin-intact" },
    )
    need(res.code === 0, `Case 1 (pretty JSON + preferred over stale PATH) failed: code=${res.code} err=${res.err}`)
    need(!res.err.trim(), `Case 1 should print nothing to stderr on success, got: ${res.err}`)
    need(!res.out.includes(FAKE_SECRET) && !res.err.includes(FAKE_SECRET), "Case 1 leaked secret from runtime JSON.")
    const lines = Object.fromEntries(res.out.trim().split("\n").map(l => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]))
    need(lines.HOME === realpathSync(t3Home), `Expected absolute T3CODE_HOME=${realpathSync(t3Home)}, got ${lines.HOME}`)
    need(lines.T3 === join(realpathSync(t3Home), "runtime", "versions", ver, "t3"), `Expected preferred binary, got ${lines.T3}`)
    need(lines.STDIN === "caller-stdin-intact", `agentRuntime consumed caller stdin: got ${JSON.stringify(lines.STDIN)}`)
    need(httpRequests.length > beforeReqs && httpRequests.slice(beforeReqs).some(r => r.method === "HEAD" && r.path === "/"), "Expected bounded HEAD / reachability request.")
    console.log("ok   pretty JSON, original HOME/.t3, preferred binary over stale PATH, stdin & strict mode")
  }

  // 2. Explicit T3CODE_HOME (even relative) works despite temporary isolated HOME.
  {
    const realT3 = join(root, "case2-real-t3")
    const tempHome = join(root, "case2-temp-home")
    mkdirSync(tempHome, { recursive: true })
    writeRuntimeJson(realT3, { serverVersion: ver, host: "0.0.0.0", port: liveServer.port }, true)
    writeFakeT3(join(realT3, "runtime", "versions", ver, "t3"), { version: ver, mcpPort: liveServer.port })

    const relT3 = relative(root, realT3)
    const res = await runBash(
      `${agentRuntime}
printf '%s|%s\\n' "$T3CODE_HOME" "$T3"
`,
      { PATH: basePath, HOME: tempHome, T3CODE_HOME: relT3 },
      { cwd: root },
    )
    need(res.code === 0, `Case 2 (explicit relative T3CODE_HOME with temp HOME) failed: code=${res.code} err=${res.err}`)
    const [gotHome, gotT3] = res.out.trim().split("|")
    need(gotHome === realpathSync(realT3) && gotHome.startsWith("/"), `Expected canonical absolute T3CODE_HOME, got ${gotHome}`)
    need(gotT3 === join(realpathSync(realT3), "runtime", "versions", ver, "t3") && gotT3.startsWith("/"), `Expected absolute T3, got ${gotT3}`)
    console.log("ok   explicit T3CODE_HOME resolves as absolute path despite isolated temp HOME")
  }

  // 3. Isolation preserved: unset T3CODE_HOME with empty temp HOME must fail, never escape to host ~/.t3.
  {
    const emptyHome = join(root, "case3-empty-home")
    mkdirSync(emptyHome, { recursive: true })
    const res = await runBash(`${agentRuntime}\necho SHOULD_NOT_RUN\n`, { PATH: basePath, HOME: emptyHome })
    need(res.code === AGENT_RUNTIME_EXIT, `Case 3 expected exit ${AGENT_RUNTIME_EXIT}, got ${res.code} (out=${res.out} err=${res.err})`)
    need(res.err.includes(AGENT_RUNTIME_PREFIX), `Case 3 expected distinct infra prefix in stderr, got: ${res.err}`)
    need(!res.out.includes("SHOULD_NOT_RUN"), "Case 3 continued executing after runtime failure.")
    console.log("ok   isolation preserved when T3CODE_HOME is unset and HOME is temporary")
  }

  // 4. Compatible fallback on PATH is accepted even when a stale `t3` appears earlier in PATH.
  {
    const t3Home = join(root, "case4-t3")
    writeRuntimeJson(t3Home, { serverVersion: ver, port: liveServer.port }, true)
    // No binary under runtime/versions/$ver/t3; staleBin comes before compatBin in PATH.
    const res = await runBash(
      `${agentRuntime}
printf '%s\\n' "$T3"
`,
      { PATH: `${staleBin}:${compatBin}:${basePath}`, HOME: join(root, "case4-home"), T3CODE_HOME: t3Home },
    )
    need(res.code === 0, `Case 4 (compatible fallback after stale PATH entry) failed: code=${res.code} err=${res.err}`)
    need(res.out.trim() === join(realpathSync(compatBin), "t3"), `Expected compatible fallback binary, got ${res.out.trim()}`)
    console.log("ok   compatible PATH fallback accepted after skipping stale PATH binary")
  }

  // 5. Stale/incompatible fallback only on PATH is rejected with distinct infrastructure failure.
  {
    const t3Home = join(root, "case5-t3")
    writeRuntimeJson(t3Home, { serverVersion: ver, port: liveServer.port }, true)
    const res = await runBash(`${agentRuntime}\necho NO\n`, { PATH: `${staleBin}:${basePath}`, HOME: root, T3CODE_HOME: t3Home })
    need(res.code === AGENT_RUNTIME_EXIT, `Case 5 (stale PATH only) expected exit ${AGENT_RUNTIME_EXIT}, got ${res.code}`)
    need(res.err.includes(AGENT_RUNTIME_PREFIX) && /compatible/i.test(res.err), `Case 5 expected incompatible error, got: ${res.err}`)
    console.log("ok   incompatible stale PATH fallback rejected")
  }

  // 6. Missing binary (neither preferred nor PATH) fails with distinct infrastructure failure (not 127).
  {
    const t3Home = join(root, "case6-t3")
    writeRuntimeJson(t3Home, { serverVersion: ver, port: liveServer.port }, true)
    const res = await runBash(`${agentRuntime}\necho NO\n`, { PATH: basePath, HOME: root, T3CODE_HOME: t3Home })
    need(res.code === AGENT_RUNTIME_EXIT, `Case 6 (missing binary) expected exit ${AGENT_RUNTIME_EXIT}, got ${res.code}`)
    need(res.err.includes(AGENT_RUNTIME_PREFIX) && /not found/i.test(res.err), `Case 6 expected missing binary infra error, got: ${res.err}`)
    console.log("ok   missing binary returns distinct infrastructure failure")
  }

  // 7. Non-executable preferred binary is rejected (when no compatible fallback exists).
  {
    const t3Home = join(root, "case7-t3")
    writeRuntimeJson(t3Home, { serverVersion: ver, port: liveServer.port }, true)
    writeFakeT3(join(t3Home, "runtime", "versions", ver, "t3"), { version: ver, mcpPort: liveServer.port, executable: false })
    const res = await runBash(`${agentRuntime}\necho NO\n`, { PATH: basePath, HOME: root, T3CODE_HOME: t3Home })
    need(res.code === AGENT_RUNTIME_EXIT, `Case 7 (non-executable binary) expected exit ${AGENT_RUNTIME_EXIT}, got ${res.code}`)
    need(res.err.includes(AGENT_RUNTIME_PREFIX), `Case 7 expected infra prefix, got: ${res.err}`)
    console.log("ok   non-executable runtime binary rejected")
  }

  // 7b. Incompatible, broken, or directory-shadowed executable in version dir must reject the host even when PATH has a compatible t3.
  {
    const t3Incompat = join(root, "case7b-incompat")
    writeRuntimeJson(t3Incompat, { serverVersion: ver, port: liveServer.port }, false)
    writeFakeT3(join(t3Incompat, "runtime", "versions", ver, "t3"), { version: "2.0.0", mcpPort: liveServer.port })
    const rIncompat = await runBash(`${agentRuntime}\necho NO\n`, { PATH: `${compatBin}:${basePath}`, HOME: root, T3CODE_HOME: t3Incompat })
    need(
      rIncompat.code === AGENT_RUNTIME_EXIT && rIncompat.err.includes(AGENT_RUNTIME_PREFIX) && /incompatible/i.test(rIncompat.err),
      `Case 7b (incompatible version-dir binary with compat PATH) expected exit ${AGENT_RUNTIME_EXIT}, got code=${rIncompat.code} err=${rIncompat.err}`,
    )

    for (const opts of [{ version: "" }, { version: ver, versionExit: 1 }]) {
      writeFakeT3(join(t3Incompat, "runtime", "versions", ver, "t3"), opts)
      const r = await runBash(`${agentRuntime}\necho NO\n`, { PATH: `${compatBin}:${basePath}`, HOME: root, T3CODE_HOME: t3Incompat })
      need(r.code === AGENT_RUNTIME_EXIT && r.err.includes(AGENT_RUNTIME_PREFIX), `Accepted invalid --version result: ${JSON.stringify(opts)}`)
    }

    const t3Broken = join(root, "case7b-broken")
    writeRuntimeJson(t3Broken, { serverVersion: ver, port: liveServer.port }, false)
    writeFakeT3(join(t3Broken, "runtime", "versions", ver, "t3"), { version: ver, mcpPort: liveServer.port, failMcp: true })
    const rBroken = await runBash(`${agentRuntime}\necho NO\n`, { PATH: `${compatBin}:${basePath}`, HOME: root, T3CODE_HOME: t3Broken })
    need(
      rBroken.code === AGENT_RUNTIME_EXIT && rBroken.err.includes(AGENT_RUNTIME_PREFIX),
      `Case 7b (broken version-dir binary with compat PATH) expected exit ${AGENT_RUNTIME_EXIT}, got code=${rBroken.code} err=${rBroken.err}`,
    )

    const t3DirShadow = join(root, "case7b-dir")
    writeRuntimeJson(t3DirShadow, { serverVersion: ver, port: liveServer.port }, false)
    mkdirSync(join(t3DirShadow, "runtime", "versions", ver, "t3"), { recursive: true, mode: 0o755 })
    const rDir = await runBash(`${agentRuntime}\necho NO\n`, { PATH: `${compatBin}:${basePath}`, HOME: root, T3CODE_HOME: t3DirShadow })
    need(
      rDir.code === AGENT_RUNTIME_EXIT && rDir.err.includes(AGENT_RUNTIME_PREFIX),
      `Case 7b (directory at version-dir binary path with compat PATH) expected exit ${AGENT_RUNTIME_EXIT}, got code=${rDir.code} err=${rDir.err}`,
    )
    console.log("ok   incompatible/broken/directory version-dir executable rejects host despite compatible PATH fallback")
  }

  // 8. Unreachable runtime (closed port) is rejected and leaks no secrets.
  {
    const t3Home = join(root, "case8-t3")
    writeRuntimeJson(t3Home, { serverVersion: ver, host: "127.0.0.1", port: closedPort, token: FAKE_SECRET }, true)
    writeFakeT3(join(t3Home, "runtime", "versions", ver, "t3"), { version: ver, mcpPort: closedPort })
    const res = await runBash(`${agentRuntime}\necho NO\n`, { PATH: basePath, HOME: root, T3CODE_HOME: t3Home })
    need(res.code === AGENT_RUNTIME_EXIT, `Case 8 (unreachable runtime) expected exit ${AGENT_RUNTIME_EXIT}, got ${res.code}`)
    need(res.err.includes(AGENT_RUNTIME_PREFIX) && /not reachable/i.test(res.err), `Case 8 expected unreachable error, got: ${res.err}`)
    need(!res.err.includes(FAKE_SECRET) && !res.out.includes(FAKE_SECRET), "Case 8 leaked secret on unreachable failure.")
    console.log("ok   unreachable runtime rejected without leaking secrets")
  }

  // 9. Path-traversal serverVersion and malformed JSON are rejected.
  {
    const t3BadVer = join(root, "case9-badver")
    writeRuntimeJson(t3BadVer, { serverVersion: "../escape", port: liveServer.port })
    const r1 = await runBash(`${agentRuntime}\necho NO\n`, { PATH: basePath, HOME: root, T3CODE_HOME: t3BadVer })
    need(r1.code === AGENT_RUNTIME_EXIT && r1.err.includes(AGENT_RUNTIME_PREFIX), `Bad version expected infra failure, got code=${r1.code} err=${r1.err}`)

    const t3BadJson = join(root, "case9-badjson")
    writeRuntimeJson(t3BadJson, "{ not valid json")
    const r2 = await runBash(`${agentRuntime}\necho NO\n`, { PATH: basePath, HOME: root, T3CODE_HOME: t3BadJson })
    need(r2.code === AGENT_RUNTIME_EXIT && r2.err.includes(AGENT_RUNTIME_PREFIX), `Malformed JSON expected infra failure, got code=${r2.code} err=${r2.err}`)
    console.log("ok   invalid serverVersion and malformed runtime JSON rejected")
  }

  // --- Part 2: `agentWorkshop()` selection, reservations, held reuse, and room waits ---

  // Prepare per-host fixture environments executed through simulated `byAgent.run` transport.
  type HostEnv = { home: string; path: string; t3Home?: string; customErr?: string }
  const hostEnvs = new Map<string, HostEnv>()

  // Host 1: `missing-bin` — own server with runtime metadata but no t3 binary anywhere.
  {
    const home = join(root, "host-missing-bin")
    writeRuntimeJson(join(home, ".t3"), { serverVersion: ver, port: liveServer.port }, true)
    hostEnvs.set("missing-bin", { home, path: basePath })
  }

  // Host 2: `stale-only` — own server with missing version binary and stale PATH binary.
  {
    const home = join(root, "host-stale-only")
    writeRuntimeJson(join(home, ".t3"), { serverVersion: ver, port: liveServer.port }, true)
    hostEnvs.set("stale-only", { home, path: `${staleBin}:${basePath}` })
  }

  // Host 2b: `bad-version-dir` — compact metadata + incompatible executable in version dir, even with compatible PATH fallback.
  {
    const home = join(root, "host-bad-version-dir")
    const t3Home = join(home, ".t3")
    writeRuntimeJson(t3Home, { serverVersion: ver, host: "127.0.0.1", port: liveServer.port }, false)
    writeFakeT3(join(t3Home, "runtime", "versions", ver, "t3"), { version: "2.0.0", mcpPort: liveServer.port })
    hostEnvs.set("bad-version-dir", { home, path: `${compatBin}:${basePath}` })
  }

  // Host 3: `unreachable` — own server with matching binary but closed port.
  {
    const home = join(root, "host-unreachable")
    const t3Home = join(home, ".t3")
    writeRuntimeJson(t3Home, { serverVersion: ver, host: "127.0.0.1", port: closedPort }, true)
    writeFakeT3(join(t3Home, "runtime", "versions", ver, "t3"), { version: ver, mcpPort: closedPort })
    hostEnvs.set("unreachable", { home, path: basePath })
  }

  // Host 4: `good-host` — own server with pretty JSON, matching binary, stale PATH ignored, reachable runtime.
  {
    const home = join(root, "host-good")
    const t3Home = join(home, ".t3")
    writeRuntimeJson(t3Home, { serverVersion: ver, host: "127.0.0.1", port: liveServer.port }, true)
    writeFakeT3(join(t3Home, "runtime", "versions", ver, "t3"), { version: ver, mcpPort: liveServer.port })
    hostEnvs.set("good-host", { home, path: `${staleBin}:${basePath}` })
  }

  // Host 5: `leaky-fail` — simulates a transport error containing a bearer credential to verify sanitization.
  hostEnvs.set("leaky-fail", { home: join(root, "host-leaky"), path: basePath, customErr: `ssh failed with Authorization: Bearer ${FAKE_BEARER}` })

  const probed: string[] = []
  const reservedDuringProbe: string[] = []
  byAgent.run = async (server, script, env, input): Promise<Ran> => {
    probed.push(server.id)
    if (shopJobs().some(j => j.server === server.id)) reservedDuringProbe.push(server.id)
    const cfg = hostEnvs.get(server.id)
    if (!cfg) return { ok: false, out: "", err: `Unknown simulated host ${server.id}` }
    if (cfg.customErr) return { ok: false, out: "", err: cfg.customErr }
    const r = await runBash(script, {
      ...env,
      PATH: cfg.path,
      HOME: cfg.home,
      ...(cfg.t3Home ? { T3CODE_HOME: cfg.t3Home } : {}),
    }, { stdin: input })
    return { ok: r.code === 0, out: r.out, err: r.err.trim().split("\n").slice(-4).join("\n") }
  }

  for (const s of store.all("server")) store.remove("server", s.id)
  const freshLoad = (more: Partial<NonNullable<Server["load"]>> = {}) => ({
    at: Date.now(),
    online: true,
    cores: 8,
    load1: 0,
    freeGb: 16,
    totalGb: 32,
    diskGb: 100,
    ...more,
  })
  const putServer = (id: string, more: Partial<Server> = {}) => {
    const doc: Server = { id, ssh: `${id}.test`, on: true, ...more }
    store.save("server", doc)
    store.show("server", { ...doc, load: more.load === undefined ? freshLoad() : more.load })
    return store.get("server", id)!
  }
  const makeProject = (id: string, more: Partial<Project> = {}): Project =>
    store.save("project", {
      id,
      name: id,
      url: "https://example.invalid/repo.git",
      branch: "main",
      rule: "any",
      servers: [],
      push: "ask",
      models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
      ...more,
    })

  // Seed pool with varying idle cores, eligibility, and resource limits.
  putServer("missing-bin", { load: freshLoad({ cores: 16, load1: 0 }) })
  putServer("bad-version-dir", { load: freshLoad({ cores: 14, load1: 0 }) })
  putServer("stale-only", { load: freshLoad({ cores: 12, load1: 0 }) })
  putServer("unreachable", { load: freshLoad({ cores: 10, load1: 0 }) })
  putServer("good-host", { load: freshLoad({ cores: 4, load1: 0 }) })
  putServer("rented-fast", {
    load: freshLoad({ cores: 32, load1: 0 }),
    rented: { instance: "i-rent", state: "awake", made: Date.now(), project: "p-any", shop: true },
  })
  putServer("gods-only", { only: "gods", load: freshLoad({ cores: 32, load1: 0 }) })
  putServer("low-mem", { load: freshLoad({ cores: 32, freeGb: 0.5, totalGb: 32 }) })
  putServer("low-disk", { load: freshLoad({ cores: 32, diskGb: 2 }) })
  putServer("off-host", { on: false, load: freshLoad({ cores: 32 }) })
  putServer("stale-load", { load: freshLoad({ cores: 32, at: Date.now() - 120_000 }) })

  const pAny = makeProject("p-any")

  // 10. Alternate host selection skips ineligible hosts, probes in order, releases failed reservations, keeps winning reservation.
  {
    probed.length = 0
    const res = await agentWorkshop(pAny, "agent proof")
    need(!("wait" in res), `Expected workshop, got wait: ${"wait" in res ? res.wait : ""}`)
    need(!reservedDuringProbe.length, `Reserved before runtime validation: ${reservedDuringProbe.join(", ")}`)
    need(res.server.id === "good-host", `Expected good-host, got ${res.server.id}`)
    need(
      JSON.stringify(probed) === JSON.stringify(["missing-bin", "bad-version-dir", "stale-only", "unreachable", "good-host"]),
      `Unexpected probe order: ${JSON.stringify(probed)}`,
    )
    need(
      JSON.stringify(shopJobs().map(j => j.server)) === JSON.stringify(["good-host"]),
      `Failed host reservations must be released; active jobs: ${JSON.stringify(shopJobs())}`,
    )
    need(
      takeOwnShop(pAny, "competing", new Set(["missing-bin", "bad-version-dir", "stale-only", "unreachable"])) === undefined,
      "good-host must remain reserved while held by agentWorkshop caller.",
    )
    res.leave()
    res.leave() // idempotent
    need(shopJobs().length === 0, `Expected no active jobs after leave(), got ${JSON.stringify(shopJobs())}`)
    console.log("ok   alternate host selection, eligibility/resource filters, and reservation release")
  }

  // 11. Project eligibility (`rule: "only"` and `rule: "but"`).
  {
    probed.length = 0
    const pOnly = makeProject("p-only", { rule: "only", servers: ["good-host"] })
    const res = await agentWorkshop(pOnly, "only good")
    need(!("wait" in res) && res.server.id === "good-host", "rule=only should pick good-host")
    need(JSON.stringify(probed) === JSON.stringify(["good-host"]), `rule=only probed disallowed host: ${JSON.stringify(probed)}`)
    res.leave()

    probed.length = 0
    const pBut = makeProject("p-but", { rule: "but", servers: ["good-host"] })
    const w = await agentWorkshop(pBut, "without good")
    need("wait" in w && w.cause === "room", `Expected room wait when good-host excluded, got ${JSON.stringify(w)}`)
    need(!probed.includes("good-host"), "rule=but must never probe excluded host.")
    need(shopJobs().length === 0, "Expected no leaked reservations after rule=but wait.")
    console.log("ok   project eligibility rules (only / but) respected")
  }

  // 12. Reuse suitable held own workshop without releasing caller's reservation.
  {
    probed.length = 0
    const pOnly = store.get("project", "p-only")!
    const outer = takeShop(pOnly, "outer proof", "own")
    need(outer && outer.server.id === "good-host", "Caller should reserve good-host")
    const inner = await agentWorkshop(pOnly, "inner agent proof", outer.server)
    need(!("wait" in inner) && inner.server.id === "good-host", `Expected reuse of held good-host, got ${JSON.stringify(inner)}`)
    need(JSON.stringify(probed) === JSON.stringify(["good-host"]), `Should probe held host first, got ${JSON.stringify(probed)}`)
    need(shopJobs().filter(j => j.server === "good-host").length === 1, "Reusing held workshop must not double-reserve it.")
    inner.leave()
    need(shopJobs().filter(j => j.server === "good-host").length === 1, "inner.leave() must NOT release caller's held reservation.")
    outer.leave()
    need(shopJobs().length === 0, "outer.leave() should release caller's reservation.")
    console.log("ok   suitable held workshop reused without releasing caller's reservation")
  }

  // 13. Unsuitable held workshop (broken own host OR rented host): preserves caller's reservation and falls back to alternate host.
  {
    // 13a: Caller holds `missing-bin` (broken own host) -> falls back to `good-host`, keeps `missing-bin` reserved.
    probed.length = 0
    const outerBroken = takeOwnShop(pAny, "outer broken")
    need(outerBroken && outerBroken.server.id === "missing-bin", "Expected outer reservation on missing-bin")
    const inner = await agentWorkshop(pAny, "inner fallback", outerBroken.server)
    need(!("wait" in inner) && inner.server.id === "good-host", `Expected fallback to good-host, got ${JSON.stringify(inner)}`)
    need(shopJobs().some(j => j.server === "missing-bin") && shopJobs().some(j => j.server === "good-host"), "Both outer and inner reservations should be active.")
    inner.leave()
    need(
      JSON.stringify(shopJobs().map(j => j.server)) === JSON.stringify(["missing-bin"]),
      "inner.leave() must release only good-host and preserve caller's reservation on missing-bin.",
    )
    outerBroken.leave()
    need(shopJobs().length === 0, "outerBroken.leave() should clear remaining reservation.")

    // 13b: Caller holds `rented-fast` -> rented host is NOT probed, its reservation stays intact, `good-host` is chosen.
    probed.length = 0
    const outerRented = takeShop(pAny, "outer rented", "rented")
    need(outerRented && outerRented.server.id === "rented-fast", "Expected outer reservation on rented-fast")
    const inner2 = await agentWorkshop(pAny, "inner own", outerRented.server)
    need(!("wait" in inner2) && inner2.server.id === "good-host", "Expected own good-host when held is rented")
    need(!probed.includes("rented-fast"), "Rented held host must never be probed.")
    inner2.leave()
    need(
      JSON.stringify(shopJobs().map(j => j.server)) === JSON.stringify(["rented-fast"]),
      "Rented held reservation must stay intact after inner2.leave().",
    )
    outerRented.leave()
    need(shopJobs().length === 0, "outerRented.leave() should clear remaining reservation.")
    console.log("ok   unsuitable held workshop preserved while selecting alternate own host")
  }

  // 14. No suitable host: sanitized room wait (no credentials leaked), busy alternate wait, and zero-eligible wait.
  {
    putServer("leaky-fail", { load: freshLoad({ cores: 8, load1: 0 }) })
    const pFailing = makeProject("p-failing", { rule: "only", servers: ["missing-bin", "unreachable", "leaky-fail"] })
    const w1 = await agentWorkshop(pFailing, "all fail")
    need("wait" in w1 && w1.cause === "room", `Expected room wait when all fail, got ${JSON.stringify(w1)}`)
    need(w1.wait.includes("missing-bin") && w1.wait.includes("unreachable") && w1.wait.includes("leaky-fail"), `Expected failing hosts in wait: ${w1.wait}`)
    need(!w1.wait.includes(FAKE_BEARER), `Wait message leaked bearer token: ${w1.wait}`)
    need(shopJobs().length === 0, "Expected zero active reservations when no host qualifies.")

    // Busy alternate own host while another own host fails probe.
    const pBusy = makeProject("p-busy", { rule: "only", servers: ["missing-bin", "good-host"] })
    const busyGood = takeOwnShop(pBusy, "busy job", new Set(["missing-bin"]))
    need(busyGood && busyGood.server.id === "good-host", "Expected busy reservation on good-host")
    const w2 = await agentWorkshop(pBusy, "wait for busy")
    need("wait" in w2 && w2.cause === "room", `Expected room wait while good-host is busy, got ${JSON.stringify(w2)}`)
    need(/turn/i.test(w2.wait) && w2.wait.includes("missing-bin"), `Expected turn wait naming failed host, got: ${w2.wait}`)
    need(
      JSON.stringify(shopJobs().map(j => j.server)) === JSON.stringify(["good-host"]),
      "Only busy good-host should remain reserved.",
    )
    busyGood.leave()

    // Single eligible own host busy (no probe ran) -> WAIT_SHOP.
    const pSingleBusy = makeProject("p-single-busy", { rule: "only", servers: ["good-host"] })
    const singleBusy = takeOwnShop(pSingleBusy, "occupied")
    need(singleBusy && singleBusy.server.id === "good-host", "Expected reservation on good-host")
    const w3 = await agentWorkshop(pSingleBusy, "wait single")
    need("wait" in w3 && w3.cause === "room" && w3.wait === WAIT_SHOP, `Expected WAIT_SHOP, got ${JSON.stringify(w3)}`)
    singleBusy.leave()

    // No own servers allowed by project (only rented server in rule).
    probed.length = 0
    const pRentedOnly = makeProject("p-rented-only", { rule: "only", servers: ["rented-fast"] })
    const w4 = await agentWorkshop(pRentedOnly, "rented only")
    need("wait" in w4 && w4.cause === "room", `Expected room wait for rented-only project, got ${JSON.stringify(w4)}`)
    need(probed.length === 0, "Should not probe any host when project allows no own server.")
    console.log("ok   no suitable host returns useful sanitized room waits with zero leaked reservations")
  }

  console.log("All agent-workshop fixture tests passed.")
} catch (e) {
  console.error(e)
  exitCode = 1
} finally {
  byAgent.run = origByAgent
  liveServer.stop(true)
}
process.exit(exitCode)
