/** Keep the plan's failed commands first even when the rest share a native build. */
import type { prove } from "../proving.ts"
import { repoTarget } from "../repos.ts"
import { hide } from "../secret.ts"
import type { Project, Proof } from "../types.ts"
import { proveAcross } from "./proof-workers.ts"

type Request = Parameters<typeof prove>[1]

export function independentChecks(p: Project, x: Request, shared: Set<number>, all: Proof[], releaseWaiting: boolean) {
  // When the build also failed, both groups can retest their failures together.
  const own = x.wants.flatMap((_, i) => shared.has(i) ? [] : [i])
  const first = x.first?.some(i => shared.has(i)) ? [] : own.filter(i => x.first?.includes(i))
  const rest = own.filter(i => !first.includes(i))

  async function check(indexes: number[]) {
    if (!indexes.length) return { proofs: [] }
    const pick = (list?: Iterable<number>) => {
      const has = new Set(list)
      return indexes.flatMap((i, k) => has.has(i) ? [k] : [])
    }
    const place = (proofs: Proof[]) => {
      for (const [k, i] of indexes.entries()) if (proofs[k]) all[i] = proofs[k]
    }
    // A separate command shares the quest's lifetime, never the main build's receipt.
    const result = await proveAcross(p, { ...x, guard: x.guard && { current: x.guard.current, staleAlternate: x.guard.staleAlternate },
      wants: indexes.map(i => x.wants[i]!), ids: indexes.map(i => x.ids?.[i] ?? `P${i + 1}`),
      bases: indexes.map(i => x.bases?.[i]), first: pick(x.first), news: pick(x.news),
      freshChecks: new Set(pick(x.freshChecks)),
      onUpdate: proofs => { place(proofs); x.onUpdate?.(all.slice()) } }, releaseWaiting)
    if ("proofs" in result) place(result.proofs)
    return result
  }

  // Only a confirmed failure can stop the batch. A timeout or the same
  // fault on main still needs every other check. Never imply they passed.
  function failed() {
    if (!own.some(i => all[i]?.state === "bad")) return
    const { repo } = repoTarget(p, x.repo)
    const proofs = x.wants.map((what, i): Proof => all[i] ?? {
      id: x.ids?.[i] ?? `P${i + 1}`, ...(!repo.primary && { repo: repo.id }),
      what: what.run ? { ...what, run: hide(what.run) } : what, state: "waits",
    })
    x.onUpdate?.(proofs)
    return { proofs }
  }
  return { first, rest, check, failed }
}
