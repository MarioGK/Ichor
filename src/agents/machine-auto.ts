/** Keep the small machine agent running wherever Ichor already has a shell. Rentals have their own wake path. */
import { origin, sha } from "../auth.ts"
import { run } from "../servers.ts"
import { all, get } from "../store.ts"
import type { Server } from "../types.ts"
import { code, connected } from "./machine.ts"
import { codesTable, keysTable, showAgent, waitForReady } from "./machine-state.ts"

const INSTALL = `set -eo pipefail
export PATH="$HOME/.bun/bin:$HOME/.ichor/bin:$HOME/.npm-global/bin:$PATH:$HOME/.local/share/mise/shims"
# A second server alias or Ichor instance must not take over an existing installation.
if [ -f "$HOME/.ichor/agent/config.json" ]; then
  bun -e 'const cfg = await Bun.file(process.env.HOME + "/.ichor/agent/config.json").json()
    if (cfg.origin !== process.env.ICHOR_ORIGIN || cfg.server !== process.env.ICHOR_SERVER) process.exit(42)'
fi
curl -fsS --max-redirs 0 "$ICHOR_ORIGIN/agent/install" | bash`

const eligible = (s: Server) => s.on && !s.rented && !s.agent?.only && !s.agent?.revoked
  && !s.ssh?.toLowerCase().endsWith(".invalid") && !connected(s.id)

async function install(s: Server) {
  // Existing installations get a chance to reconnect and always keep their key.
  if ((s.agent?.joined || keysTable.has(s.id)) && await waitForReady(s.id, 15_000)) return
  const current = get("server", s.id)
  if (!current || current.ssh !== s.ssh || !eligible(current)) return
  const fallback = s.ssh ? "Using SSH" : "Using the local shell"
  const note = (why: string) => {
    const latest = get("server", s.id)
    if (latest && latest.ssh === s.ssh && eligible(latest)) showAgent(s.id, { joined: latest.agent?.joined ?? 0, why })
  }
  // Never download an installer from the remote machine's own loopback address.
  if (!origin.startsWith("https://") && (s.ssh || !/^http:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/.test(origin))) {
    note(`${fallback}. Agent setup needs a secure Ichor address.`)
    return
  }
  const token = keysTable.has(s.id) ? "" : code(s.id, "automatic", 120_000).code
  try {
    const r = await run(current, INSTALL, { ICHOR_SERVER: s.id, ICHOR_ORIGIN: origin, ICHOR_CODE: token }, "", 90_000)
    if (r.ok && await waitForReady(s.id, 12_000)) return
    // Do not expose command output, which could include the one-time code.
    const why = /Bun is required|bun: command not found/.test(r.err) ? "Bun is missing."
      : /refuses to run as root/.test(r.err) ? "Use a non-root account."
      : r.ok ? "The agent did not connect." : "Agent setup failed."
    note(`${why} ${fallback}. Retrying automatically.`)
  } catch {
    note(`Agent setup failed. ${fallback}. Retrying automatically.`)
  } finally {
    if (token) codesTable.del(sha(token))
  }
}

const busy = new Set<string>()
const retry = new Map<string, { ssh: string | null; at: number; delay: number }>()

/** One attempt per machine at a time, with up to five minutes between failed attempts. */
export async function checkMachineAgents(now = Date.now()) {
  for (const id of retry.keys()) if (!get("server", id)) retry.delete(id)
  await Promise.all(all("server").map(async s => {
    if (!eligible(s)) { retry.delete(s.id); return }
    const prev = retry.get(s.id)
    if (busy.has(s.id) || (prev && prev.ssh === s.ssh && now < prev.at)) return
    busy.add(s.id)
    try {
      await install(s)
      if (connected(s.id)) retry.delete(s.id)
      else {
        const delay = Math.min((prev?.delay ?? 15_000) * 2, 300_000)
        retry.set(s.id, { ssh: s.ssh, at: Date.now() + delay, delay })
      }
    } finally {
      busy.delete(s.id)
    }
  }))
}

export async function maintainMachineAgents(stopping: () => boolean) {
  while (!stopping()) {
    void checkMachineAgents().catch(() => console.error("Could not check machine agents."))
    await Bun.sleep(5_000)
  }
}
