/**
 * Strictly read-only store & media snapshot loader for `deploy/proof-audit.ts`.
 * Never calls `openStore()`, `createCollection()`, `createBucket()`, `subscribe()`,
 * `transaction()`, `upsert()`, `delete()`, `mkdirSync()`, or writable SQLite opens.
 */
import { existsSync, readFileSync } from "node:fs"
import { createClient, type SdkError } from "@terrascale/sdk"
import { collections } from "../src/schema.ts"
import type { Project, Quest, Task } from "../src/types.ts"

const MEDIA_BUCKET = "ichor_media"

export type AuditSnapshot = {
  projects: Map<string, Project>
  quests: Map<string, Quest>
  tasks: Map<string, Task>
  readMediaBytes: (id: string) => Promise<Uint8Array | undefined>
}

function readSecret(name: string): string | undefined {
  const file = process.env[`${name}_FILE`]
  return (process.env[name] ?? (file && existsSync(file) ? readFileSync(file, "utf8") : undefined))?.trim() || undefined
}

function fromStorage<T>(id: string, data: Record<string, unknown>): T {
  const { rev: _rev, ...rest } = data
  for (const k in rest) if (rest[k] === null && k !== "ssh") delete rest[k]
  return { ...rest, id } as T
}

function formatSdkError(e: SdkError): string {
  return `${e.code}: ${e.message}`
}

function readLocalMediaBytes(home: string, id: string): Uint8Array | undefined {
  if (!/^\w+$/.test(id)) return undefined
  const path = `${home}/media/${id}`
  if (!existsSync(path)) return undefined
  return new Uint8Array(readFileSync(path))
}

async function loadFromTerraScale(home: string, apiKey: string): Promise<AuditSnapshot> {
  const ts = createClient({ url: process.env.TS_URL ?? "https://terrascale.tech", apiKey })
  const db = ts.db(process.env.TS_DATABASE ?? "main")

  const streamCollection = async <T>(name: string): Promise<Map<string, T>> => {
    const out = new Map<string, T>()
    for await (const r of db.collection(name).query().limit(500).includeTotal(false).streamItems()) {
      if (!r.ok) {
        if (r.error.status === 404) return out
        throw new Error(`TerraScale read failed for ${name}: ${formatSdkError(r.error)}`)
      }
      out.set(r.data.id, fromStorage<T>(r.data.id, r.data.data as Record<string, unknown>))
    }
    return out
  }

  const [projects, quests, tasks] = await Promise.all([
    streamCollection<Project>(collections.project.name),
    streamCollection<Quest>(collections.quest.name),
    streamCollection<Task>(collections.task.name),
  ])

  return {
    projects,
    quests,
    tasks,
    readMediaBytes: async (id: string) => {
      if (!/^\w+$/.test(id)) return undefined
      const r = await ts.files().bucket(MEDIA_BUCKET).get(id).catch(() => undefined)
      if (r?.ok) {
        const b = await r.data.bytes().catch(() => undefined)
        if (b?.ok) return b.data
      }
      return readLocalMediaBytes(home, id)
    },
  }
}

/**
 * Loads a genuinely read-only in-memory snapshot of projects, quests, tasks, and media reader
 * using read-only TerraScale queries (requires `TS_KEY` / `TS_KEY_FILE`).
 */
export async function loadReadOnlySnapshot(): Promise<AuditSnapshot> {
  const home = process.env.ICHOR_HOME ?? `${process.env.HOME}/.local/share/ichor`
  const apiKey = readSecret("TS_KEY")
  if (!apiKey) throw new Error("TS_KEY (or TS_KEY_FILE) is required for read-only TerraScale snapshot.")
  return await loadFromTerraScale(home, apiKey)
}
