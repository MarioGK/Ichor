import { forgetEtaReceipts } from "./eta-release.ts"
import { deletedQuests } from "./deleted-quests.ts"
import { createPrivateOnce, privateTable } from "./private-store.ts"
import type { EtaPresentation } from "./status/eta.ts"
import { get } from "./store.ts"

export type FirstEta = EtaPresentation & { at: number; source: "page" | "cli" | "api" }

const namespace = "first_eta"
const observations = () => privateTable<FirstEta>(namespace)
const positive = (n: number) => Number.isSafeInteger(n) && n > 0

// Copy only presentation fields, including when reading an older estimator's record.
function observation(value: FirstEta | undefined, id: string): FirstEta | undefined {
  if (!value || value.quest !== id) return
  const { middleMin, upperMin, start, target, version, at, source } = value
  if (!positive(at) || !Number.isFinite(new Date(at).getTime())
    || (source !== "page" && source !== "cli" && source !== "api")
    || (start !== "shown" && start !== "go" && start !== "decision")
    || (target !== "live" && target !== "done")
    || typeof version !== "string" || !version.trim()
    || (middleMin === undefined && upperMin === undefined)
    || (middleMin !== undefined && !positive(middleMin))
    || (upperMin !== undefined && !positive(upperMin))
    || (middleMin !== undefined && upperMin !== undefined && upperMin < middleMin)) return
  return {
    quest: id, at, source, start, target, version,
    ...(middleMin !== undefined && { middleMin }),
    ...(upperMin !== undefined && { upperMin }),
  }
}

function exists(id: string) {
  return typeof id === "string" && /^[\w.-]{1,120}$/.test(id)
    && !deletedQuests().has(id) && get("quest", id)?.id === id
}

/** Trusted audit only. Never infer historical evidence from the current quest. */
export function firstEta(quest: string): FirstEta | undefined {
  if (exists(quest)) return observation(observations().get(quest), quest)
}

export function forgetDeletedEta(quest: string) {
  if (deletedQuests().has(quest)) {
    observations().del(quest)
    forgetEtaReceipts(quest)
  }
}

export async function recordFirstEta(value: FirstEta): Promise<FirstEta | undefined> {
  const id = value?.quest
  if (!exists(id)) return
  const candidate = observation(value, id)
  if (!candidate) return
  const existing = firstEta(id)
  if (existing) return existing

  try {
    const winner = await createPrivateOnce(namespace, id, candidate)
    if (exists(id)) return observation(winner, id)
  } finally {
    // Permanent deletion may have found no row while the create was in flight.
    forgetDeletedEta(id)
  }
}
