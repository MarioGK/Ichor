// One process per suite. privateWork owns the directories until exit, including across server restarts.
import { privateWork } from "./own-tmp.ts"
import { started } from "./pace.ts"

function privateState(home: string) {
  return {
    ICHOR_HOME: home, TMPDIR: home, T3CODE_HOME: `${home}/t3`,
    XDG_CONFIG_HOME: `${home}/config`, XDG_CACHE_HOME: `${home}/cache`,
    GIT_CONFIG_GLOBAL: "/dev/null", GIT_TERMINAL_PROMPT: "0",
  }
}

export function childEnv(home: string) {
  return { PATH: process.env.PATH!, HOME: process.env.HOME, ...privateState(home) }
}

export function pushUnit(home: string) {
  Object.assign(process.env, privateState(home))
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  delete process.env.TS_OAUTH
  delete process.env.TS_OAUTH_FILE
  delete process.env.ICHOR_PUSH_URL
}

export function startupWork(kind: "smoke" | "push") {
  const home = privateWork(kind === "smoke" ? "ichor-smoke-" : "ichor-push-sub-")
  const other = privateWork(kind === "smoke" ? "ichor-tick-" : "ichor-push-unit-")
  const fakes = new Set<Pick<ReturnType<typeof Bun.serve>, "stop">>()
  let app: ReturnType<typeof Bun.spawn> | undefined
  let closing: Promise<void> | undefined

  async function stop() {
    const child = app
    if (!child) return
    if (child.exitCode === null && !child.signalCode) child.kill("SIGTERM")
    const force = setTimeout(() => child.kill("SIGKILL"), 5_000)
    try { await child.exited } finally { clearTimeout(force) }
    app = undefined
  }

  async function close() {
    await stop()
    await Promise.all([...fakes].map(server => server.stop(true)))
  }

  function finish(code: number) {
    closing ??= close().then(() => process.exit(code))
    return closing
  }
  process.on("SIGINT", () => void finish(130))
  process.on("SIGTERM", () => void finish(143))
  process.on("SIGHUP", () => void finish(129))

  async function start(port: number, oauth: string, push?: string, entry = "src/main.ts", maxMs = 120_000, extraEnv: Record<string, string> = {}) {
    if (closing || app) throw new Error("Previous server has not stopped.")
    const url = `http://127.0.0.1:${port}`
    app = Bun.spawn([process.execPath, entry], {
      cwd: `${import.meta.dir}/..`, stdout: kind === "smoke" ? "inherit" : "ignore", stderr: "inherit",
      env: {
        ...childEnv(home), ICHOR_PORT: String(port), ICHOR_HOST: "127.0.0.1",
        ICHOR_ORIGIN: url, ICHOR_OWNER: "owner@example.com", ICHOR_EMPTY: "1",
        ...(kind === "smoke" ? { ICHOR_TEST: "1" } : { ICHOR_PUSH_URL: push }),
        TS_URL: oauth, TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
        ...extraEnv,
      },
    })
    await started(`${url}/health`, app.exited, { maxMs })
  }

  return { home, other, fakes, start, stop, finish, get exited() { return app?.exited } }
}
