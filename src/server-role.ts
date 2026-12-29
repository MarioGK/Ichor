import type { Project, Server } from "./types.ts"

/** Beta runs Ichor. Its dedicated T3 container accepts God conversations and Angel reviews. */
export const GOD_HOME = "beta-gods"
const betaAddress = /^(?:ssh:\/\/)?(?:[^@/]+@)?(?:beta(?:-gods)?(?:\.[a-z0-9-]+\.ts\.net)?|10\.10\.10\.106)(?::\d+)?$/i
export const forGods = (s: Server) => s.id === GOD_HOME && s.only === "gods" && !s.rented
  && (s.ssh === null || betaAddress.test(s.ssh))
/** The same role check is available to worker pickers even when SSH destinations are hidden. */
export const workerName = (id: string) => id !== GOD_HOME && id !== "beta"
export const workerRole = (s: Server) => !s.only && workerName(s.id)
export function worker(s: Server) {
  if (!workerRole(s)) return false
  // Also reserve beta's local DNS spelling and absolute host names. Only the
  // dedicated record above can actually receive conversations or reviews.
  const ssh = (s.ssh ?? "").replace(/\.(?:local\.?)?(?=(:\d+)?$)/i, "")
  return !betaAddress.test(ssh)
}

/** An explicit socket close can precede the next load sample. SSH-capable hosts still have a fallback. */
export const disconnectedOnlyAgent = (s: Server) => s.agent?.only === true && s.agent.connected === false

export const LEAST_DISK_GB = 8
export const allowed = (p: Pick<Project, "id" | "rule" | "servers">, s: Server) => worker(s) && (!s.rented || s.rented.project === p.id) && (p.rule === "any" || p.servers.includes(s.id) === (p.rule === "only"))
/** Non-rented servers that may host Angel reviews: beta-gods or an owned worker. */
export const isAngelServer = (s: Server) => forGods(s) || (!s.rented && worker(s))
/** Servers that may host Angel reviews for this workspace: eligible owned workers and beta-gods. */
export const angelHost = (p: Pick<Project, "id" | "rule" | "servers">, s: Server) => forGods(s) || (!s.rented && allowed(p, s))
