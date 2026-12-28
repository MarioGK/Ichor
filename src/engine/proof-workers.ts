import { agentProof } from "../agent-proof.ts"
import { perServer, prove } from "../proving.ts"
import { hot, questsWait, shopOpen, shopServers, takeOwnShop, type Shop } from "../shop.ts"
import type { Project, Proof } from "../types.ts"

type Request = Parameters<typeof prove>[1]

// A regression and its original version stay together. Spare owned workshops
// are optional. Never wait for one, wake a rental or preempt another job.
export async function proveAcross(p: Project, x: Request, releaseWaiting: boolean) {
  const primary = x.on
  const work = x.wants.map(w => w.run?.trim() ? w.before ? 2 : 1 : 0)
  const weight = work.reduce<number>((sum, n) => sum + n, 0)
  if (!primary || x.light || releaseWaiting || x.first?.length || weight <= perServer(primary.id)
      || questsWait() || x.wants.some(w => agentProof(p, w.run))) return prove(p, x)

  const shops: Shop[] = []
  try {
    let slots = perServer(primary.id)
    for (const s of shopServers(p)) {
      if (slots >= weight || shops.length >= 3) break
      if (s.id === primary.id || s.rented || hot(s) || !shopOpen(s) || (s.load?.freeGb ?? 0) < 4) continue
      const shop = takeOwnShop(p, "Shared proof", undefined, s.id)
      if (shop) { shops.push(shop); slots += perServer(s.id) }
    }
    if (!shops.length) return prove(p, x)
    const lanes = [primary, ...shops.map(s => s.server)].map(on => ({
      on, indexes: [] as number[], weight: 0, slots: perServer(on.id),
    }))
    for (const i of work.keys()) {
      const lane = lanes.reduce((a, b) => a.weight / a.slots <= b.weight / b.slots ? a : b)
      lane.indexes.push(i)
      lane.weight += work[i]!
    }
    const combined: Proof[] = []
    const outcomes = await Promise.allSettled(lanes.map(async ({ on, indexes }) => {
      const merge = (proofs: Proof[]) => {
        for (const [j, i] of indexes.entries()) combined[i] = proofs[j]!
      }
      const result = await prove(p, {
        ...x, on, wants: indexes.map(i => x.wants[i]!),
        ids: indexes.map(i => x.ids?.[i] || `P${i + 1}`),
        bases: x.bases && indexes.map(i => x.bases![i]),
        news: indexes.flatMap((i, j) => x.news?.includes(i) ? [j] : []),
        freshChecks: new Set(indexes.flatMap((i, j) => x.freshChecks?.has(i) ? [j] : [])),
        onUpdate: proofs => { merge(proofs); x.onUpdate?.(combined.slice()) },
      })
      if ("wait" in result) return result
      merge(result.proofs)
    }))
    for (const result of outcomes) if (result.status === "rejected") throw result.reason
    for (const result of outcomes) if (result.status === "fulfilled" && result.value) return result.value
    return { proofs: combined }
  } finally {
    for (const shop of shops) shop.leave()
  }
}
