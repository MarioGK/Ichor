/** Shared between the controller and the independent archive verifier. No store or credentials here. */
import { createHash } from "node:crypto"
import * as v from "valibot"

export const sha256 = (bytes: string | Uint8Array) => createHash("sha256").update(bytes).digest("hex")
// Storage may reorder fields. Include array order and distinguish absence from a value.
export const stamp = (value: unknown) => sha256(JSON.stringify(value, (_, item) =>
  item && typeof item === "object" && !Array.isArray(item)
    ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item))

export function requireProof(ok: unknown, message = "The archive evidence is incomplete or inconsistent."): asserts ok {
  if (!ok) throw new Error(message)
}
const number = v.pipe(v.number(), v.safeInteger(), v.minValue(1))
const matches = (re: RegExp) => v.pipe(v.string(), v.regex(re))
const id = matches(/^[\w.-]{1,80}$/)
export const hash = matches(/^(?!0+$)[a-f0-9]{64}$/)
const oid = matches(/^(?!0+$)(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
const branch = matches(/^ichor\/q[1-9]\d{0,8}-[1-9]\d{0,8}-[a-z0-9]{1,40}$/)
const name = matches(/^[A-Za-z0-9][A-Za-z0-9._\/-]{0,160}$/)
const many = <T extends v.GenericSchema>(item: T) => v.pipe(v.array(item), v.minLength(1), v.maxLength(2048))
export const disk = {
  // The owner decision covers only this creation and the post-export sleep.
  id: v.literal("a37-f57684"), instance: matches(/^[\w-][\w.:-]{0,199}$/),
  made: v.literal(1798283584884), asleep: v.literal(1798528731368),
}
export const snapshot = v.strictObject({
  ...disk, project: id, repository: hash, owner: hash, provider: hash, version: number, sleep: hash,
  members: many(v.strictObject({
    quest: id, task: id, q: number, t: number, branch, thread: hash, commit: oid, record: hash,
    launch: v.optional(v.strictObject({ branch, record: hash })),
  })),
})
export type Snapshot = v.InferOutput<typeof snapshot>
export type Disk = Pick<Snapshot, "id" | "instance" | "made" | "asleep">
export const checkout = v.strictObject({ branch: name, tip: oid })
export const queued = v.strictObject({ branch, thread: hash, run: hash, ordinal: number })
export const exportReceipt = v.strictObject({
  bytes: number, plain: hash, threads: number, runs: number, queued: number, messages: number, items: number,
})
export const review = v.strictObject({
  decision: v.literal("retire-this-disk-and-keep-queued-turns-archived"),
  checked: number, snapshot: hash, inventory: hash, encrypted: hash, plain: hash, bundle: v.nullable(hash),
  ownerDecision: hash, uninterruptedSleep: hash, writerCheck: hash, coverageCheck: hash,
  active: v.literal(0), dispatchable: v.literal(0), background: v.literal(0), requests: v.literal(0), unpreserved: v.literal(0),
  launches: v.array(v.strictObject({ record: hash, inactiveEvidence: hash })),
})
const approval = v.strictObject({
  format: v.literal(1), target: snapshot,
  history: exportReceipt, encrypted: hash, bundle: v.nullable(hash),
  // The independent review includes the original sleep, unchanged inventory,
  // no outstanding writers, other projects and the explicit owner decision.
  review, inventory: hash, source: hash, checkouts: many(v.strictObject({
    ...checkout.entries, saved: v.picklist(["bundle", "origin"]),
  })),
  queue: many(queued), originTargets: v.pipe(v.array(oid), v.maxLength(2048)),
})
export type Approval = v.InferOutput<typeof approval>
export function inventoryDigest(input: Omit<Approval, "format" | "target" | "review" | "inventory">) {
  const { history, encrypted, bundle, checkouts, queue, originTargets, source } = input
  return stamp([history, encrypted, bundle, checkouts, queue, originTargets, source])
}
// Parse into schema order before checking the exact bytes even after a store round trip.
export const approvalDigest = (proof: Approval) => sha256(JSON.stringify(validateApproval(proof)) + "\n")
export const order = v.variant("action", [
  v.strictObject({ ...disk, action: v.literal("inspect") }),
  v.strictObject({ ...disk, action: v.literal("verify"), digest: hash }),
  v.strictObject({ ...disk, action: v.literal("retire"), digest: hash, confirmation: hash }),
  v.strictObject({ ...disk, action: v.literal("receipt"), digest: hash }),
  v.strictObject({ ...disk, action: v.literal("reconcile"), digest: hash }),
])
export type ArchiveOrder = v.InferOutput<typeof order>
export function readProof<T extends v.GenericSchema>(schema: T, input: unknown): v.InferOutput<T> {
  const result = v.safeParse(schema, input, { abortEarly: true })
  requireProof(result.success, "Supply the exact worker and valid archive evidence.")
  return result.output
}

export function validateApproval(input: unknown) {
  const proof = readProof(approval, input)
  const { target, history, queue, checkouts, review } = proof
  requireProof(review.snapshot === stamp(target) && review.inventory === proof.inventory &&
    review.inventory === inventoryDigest(proof) && review.encrypted === proof.encrypted &&
    review.plain === history.plain && review.bundle === proof.bundle &&
    stamp(review.launches.map(x => x.record).sort()) === stamp(target.members.flatMap(m => m.launch ? [m.launch.record] : []).sort()),
    "The independent review covers different work.")
  const unique = (items: string[]) => new Set(items).size === items.length
  const map = new Map(checkouts.map(x => [x.branch, x]))
  requireProof(target.made < target.asleep && target.asleep <= review.checked && history.runs >= history.threads &&
    checkouts.length === 80 && history.runs === 105 && queue.length === 9 && target.members.length === 3 &&
    review.launches.length === 1 && history.queued === queue.length && history.queued <= history.threads && history.runs >= history.queued &&
    history.threads + 1 === checkouts.length && unique(proof.originTargets) &&
    (proof.bundle ? !proof.originTargets.length && checkouts.every(c => c.saved === "bundle")
      : checkouts.every(c => c.saved === "origin" && proof.originTargets.includes(c.tip))) &&
    map.size === checkouts.length && unique(queue.map(x => x.branch)) && unique(queue.map(x => x.thread)) &&
    unique(queue.map(x => x.run)) && queue.every(x => x.ordinal === 2 && map.has(x.branch)) &&
    unique(target.members.map(x => x.task)) && unique(target.members.map(x => x.branch)) && unique(target.members.map(x => x.thread)))
  for (const m of target.members) {
    requireProof(m.branch.startsWith(`ichor/q${m.q}-${m.t}-`) && queue.some(x => x.branch === m.branch && x.thread === m.thread))
    if (m.launch) requireProof(m.launch.branch.startsWith(`ichor/q${m.q}-${m.t}-`) && !map.has(m.launch.branch) &&
      !map.has(m.launch.branch + "-parked"), "A second launch needs independent review.")
  }
  return proof
}
