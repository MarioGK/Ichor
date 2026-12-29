import type { Project, Server } from "./types.ts"

export const GOD_HOME = "beta-gods"
const betaAddress = /^(?:ssh:\/\/)?(?:[^@/]+@)?(?:beta(?:-gods)?(?:\.[a-z0-9-]+\.ts\.net)?|10\.10\.10\.106)(?::\d+)?$/i
export const forGods = (s: Server) => s.id === GOD_HOME && s.only === "gods" && !s.rented
  && (s.ssh === null || betaAddress.test(s.ssh))
export const workerName = (id: string) => id !== GOD_HOME && id !== "beta"
export const workerRole = (s: Server) => !s.only && workerName(s.id)
export function worker(s: Server) {
  if (!workerRole(s)) return false
  const ssh = (s.ssh ?? "").replace(/\.(?:local\.?)?(?=(:\d+)?$)/i, "")
  return !betaAddress.test(ssh)
}

export const disconnectedOnlyAgent = (s: Server) => s.agent?.only === true && s.agent.connected === false

export const LEAST_DISK_GB = 8
export const allowed = (p: Pick<Project, "id" | "rule" | "servers">, s: Server) => worker(s) && (!s.rented || s.rented.project === p.id) && (p.rule === "any" || p.servers.includes(s.id) === (p.rule === "only"))
export const isAngelServer = (s: Server) => forGods(s) || (!s.rented && worker(s))
export const angelHost = (p: Pick<Project, "id" | "rule" | "servers">, s: Server) => forGods(s) || (!s.rented && allowed(p, s))
