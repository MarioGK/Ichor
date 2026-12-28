import { gatewayScript, queryable } from "./catalog.ts"
import { all } from "./store.ts"
import { cli } from "./t3.ts"

export type GatewayReport = {
  at: number
  workers: { server: string; project: boolean; models: boolean }[]
}

let checking: Promise<GatewayReport> | undefined

// Reuse a running check across open owner sessions. Never start a worker to check it.
export function checkGateway(): Promise<GatewayReport> {
  if (checking) return checking
  const targets = all("server").filter(s => queryable(s, true))
  checking = Promise.all(targets.map(async s => {
    const reply = await cli(s, gatewayScript, {}, "", 40_000)
    const bits = reply.ok ? /^@gateway (fulfilled|rejected) (fulfilled|rejected)$/m.exec(reply.out) : null
    return { server: s.id, project: bits?.[1] === "fulfilled", models: bits?.[2] === "fulfilled" }
  })).then(workers => ({ at: Date.now(), workers })).finally(() => { checking = undefined })
  return checking
}
