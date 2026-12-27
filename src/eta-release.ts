import { deletedQuests } from "./deleted-quests.ts"
import { createPrivateOnce, privateTable } from "./private-store.ts"
import { bodyRef } from "./report-preview.ts"
import { ETA_ESTIMATOR_VERSION } from "./status/eta.ts"
import { get } from "./store.ts"
import type { Quest } from "./types.ts"

export type EtaBoundary = { version: string, at: number, ref: string }
export type EtaReceipt = { quest: string, at: number, kind: "live" | "repository" | "report", ref: string }

const boundaries = "eta_boundaries"
const receipts = "eta_receipts"
const commit = (s: string) => typeof s === "string" && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s)
const time = (at: number) => Number.isSafeInteger(at) && at > 0 && at <= 8_640_000_000_000_000

// Beta follower log: 2026-12-27T04:39:23.346Z 7bee2a2ec is live after 8.5 s
// Its first parent contains 08ab5703c and 68a0311f9. Previous live 7d5aef854
// (second parent) lacks the correction. Q54 still stamped its displays eta-1.
const corrected = {
  version: "eta-2", at: Date.parse("2026-12-27T04:39:23.346Z"),
  ref: "7bee2a2ec4743239e11cb2014cf3d91d9c54d7b2ade4218b92f573d041d7ad5c",
}

/** No matching activation means unknown. Reading the audit never establishes one. */
export function etaBoundaries(): EtaBoundary[] {
  return privateTable<EtaBoundary>(boundaries).entries().flatMap(([id, b]) =>
    id === b.version && /^eta-[1-9]\d*$/.test(id) && time(b.at) && commit(b.ref)
      ? [{ version: id, at: b.at, ref: b.ref }] : [])
    .sort((a, b) => a.at - b.at || a.version.localeCompare(b.version))
}

/** Only the follower's running server calls this. Verify the actual health
 * response for new estimator versions. Restarts cannot advance a boundary. */
export async function verifyEtaRelease(origin: string, ref: string, health: () => Promise<Response>,
  version: string = ETA_ESTIMATOR_VERSION) {
  if (!commit(ref)) return
  if (origin === "https://ichor.mariogk.com" && !privateTable(boundaries).has(corrected.version))
    await createPrivateOnce(boundaries, corrected.version, corrected)
  if (privateTable(boundaries).has(version)) return
  const response = await health()
  if (!response.ok || (await response.json() as { version?: string }).version !== ref) return
  await createPrivateOnce(boundaries, version, { version, at: Date.now(), ref })
}

// Each publication has one kind. A reopened quest can publish again, but a
// prior receipt can never certify a different time, report or release.
const key = (quest: string, at: number, ref: string) => JSON.stringify([quest, at, ref])
function finish(q: Quest) {
  if (q.state !== "delivered" || q.ended === undefined || !time(q.ended) || q.ended < q.at) return
  const ref = q.report ? bodyRef(q.report.text) : q.commit
  if (!ref || (q.report ? q.report.ref !== ref : !commit(ref))) return
  return { quest: q.id, at: q.ended, ref }
}

export function etaReceipts(quest: string): EtaReceipt[] {
  const q = get("quest", quest)
  if (!q || deletedQuests().has(quest)) return []
  const end = finish(q)
  if (!end) return []
  const r = privateTable<EtaReceipt>(receipts).get(key(quest, end.at, end.ref))
  if (!r || r.quest !== quest || r.at !== end.at || r.ref !== end.ref ||
    (q.report ? r.kind !== "report" : r.kind !== "live" && r.kind !== "repository")) return []
  return [{ ...end, kind: r.kind }]
}

export function forgetEtaReceipts(quest: string) {
  if (deletedQuests().has(quest)) privateTable<EtaReceipt>(receipts).delWhere(r => r.quest === quest)
}

/** Called only with the successful path's explicit verification, never inferred from a push. */
export async function recordEtaReceipt(done: Quest, kind: EtaReceipt["kind"]) {
  const end = finish(done)
  if (!end || !!done.report !== (kind === "report") || deletedQuests().has(done.id) || get("quest", done.id) !== done) return
  try {
    await createPrivateOnce(receipts, key(done.id, end.at, end.ref), { ...end, kind })
  } finally {
    forgetEtaReceipts(done.id)
  }
}
