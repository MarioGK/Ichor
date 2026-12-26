import type { Server } from "./types.ts"

/** Beta runs Ichor. Only its dedicated T3 container accepts God conversations and Angel reviews. */
export const GOD_HOME = "beta-gods"
const betaAddress = /^(?:ssh:\/\/)?(?:[^@/]+@)?(?:beta(?:-gods)?(?:\.[a-z0-9-]+\.ts\.net)?|10\.10\.10\.106)(?::\d+)?$/i
export const forGods = (s: Server) => s.id === GOD_HOME && s.only === "gods" && !s.rented
  && (s.ssh === null || betaAddress.test(s.ssh))
export const worker = (s: Server) => !s.only && s.id !== GOD_HOME && s.id !== "beta" && !betaAddress.test(s.ssh ?? "")
