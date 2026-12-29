/** Two conditional creates. An intent is never a deletion acknowledgement. Neither row is a dispatch receipt. */
import { createPrivateOnce, privateTable } from "./private-store.ts"
import { approvalDigest, requireProof, sha256, stamp, validateApproval, type Approval, type Disk } from "./rental-archive-proof.ts"
import type { Server } from "./types.ts"

const requests = "rental_archive_requests", removals = "rental_archive_removals"
type Intent = { proof: Approval; digest: string; remote: string; at: number; attempt: string; seal: string }
type Result = { request: string; at: number; outcome: "deleted" | "absent"; seal: string }
const key = (d: { id: string; instance: string; made: number }) => stamp([d.id, d.instance, d.made])
const intents = () => privateTable<Intent>(requests)
const results = () => privateTable<Result>(removals)
export const archivedDisk = (s: Server) => !!s.rented && intents().has(key({ id: s.id, ...s.rented }))

export function archiveReceipt(d: Disk, digest: string, actor: string) {
  const row = intents().get(key(d))
  requireProof(row && row.digest === digest, "There is no matching retirement request.")
  const { seal, ...rest } = row
  const target = validateApproval(row.proof).target
  requireProof(seal === stamp(rest) && approvalDigest(row.proof) === digest && key(target) === key(d) && target.asleep === d.asleep &&
    target.owner === sha256(actor), "Check the original owner's retirement receipt.")
  const result = results().get(key(d))
  if (result) {
    const { seal, ...fields } = result
    requireProof(result.request === row.seal && result.at >= row.at && seal === stamp(fields) &&
      (result.outcome === "deleted" || result.outcome === "absent"), "Invalid removal receipt.")
  }
  return { row, result }
}

export async function recordArchive(proof: Approval, digest: string, remote: string) {
  const data = { proof, digest, remote, at: Date.now(), attempt: crypto.randomUUID() }
  const id = key(proof.target)
  requireProof(!intents().has(id) && !results().has(id), "This retirement was already requested. Check its receipt.")
  const intent = { ...data, seal: stamp(data) }
  const winner = await createPrivateOnce(requests, id, intent)
  requireProof(stamp(winner) === stamp(intent) && stamp(intents().get(id) ?? null) === stamp(intent),
    "Storage did not confirm this retirement request.")
  return intent.seal
}

export async function recordRemoval(d: Disk, request: string, outcome: Result["outcome"]) {
  const data = { request, at: Date.now(), outcome }
  const row = { ...data, seal: stamp(data) }
  const winner = await createPrivateOnce(removals, key(d), row)
  requireProof(stamp(winner) === stamp(row) && stamp(results().get(key(d)) ?? null) === stamp(row),
    "Storage did not confirm the removal receipt.")
}
