import { CATALOG_FRESH_MS, type ModelList, type ServerCatalog } from "./model-list.ts"
import { splitModel } from "./model-words.ts"
import type { Server } from "./types.ts"

export type EligibilityEnv = {
  list: ModelList
  canRun: (server: Server, model: string) => boolean
}

export function freshServerCatalog(read: ServerCatalog | undefined, now: number): boolean {
  if (!read || !read.ok) return false
  const goodAt = typeof read.goodAt === "number" && Number.isFinite(read.goodAt)
    ? read.goodAt
    : (typeof read.at === "number" && Number.isFinite(read.at) ? read.at : undefined)
  return goodAt !== undefined && goodAt > 0 && now - goodAt < CATALOG_FRESH_MS
}

/**
 * Positive current catalog evidence on an approved server, required for every DeepSeek selection.
 * `canRun` alone permits unknown providers and unlisted models, so it is insufficient on its own.
 */
export function positiveCatalogServers(spec: string, servers: readonly Server[], env: EligibilityEnv, now: number): Server[] {
  const { key } = splitModel(spec)
  if (!key) return []
  const entry = env.list.models.find(m => m.key === key)
  if (!entry) return []
  return servers.filter(s => {
    if (!env.canRun(s, spec)) return false
    if (!freshServerCatalog(env.list.servers.find(sc => sc.id === s.id), now)) return false
    const row = entry.servers.find(ms => ms.id === s.id)
    if (!row?.listed || !row.can) return false
    return !(typeof row.until === "number" && row.until > now)
  })
}
