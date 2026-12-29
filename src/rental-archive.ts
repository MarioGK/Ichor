/** Explicit owner decision for one sleeping disk. No background consumer and no automatic retry. */
import { closeSync, constants, fstatSync, openSync, readFileSync } from "node:fs"
import { join } from "node:path"
import * as a37 from "./agent37.ts"
import * as agents from "./agents.ts"
import { live, type Me } from "./auth.ts"
import { archiveLane } from "./elastic.ts"
import * as relay from "./relay.ts"
import { verifyArchiveOrigin } from "./rental-archive-git.ts"
import { approvalDigest, order, readProof, requireProof, sha256, stamp, validateApproval, type Disk } from "./rental-archive-proof.ts"
import { archivedDisk, archiveReceipt, recordArchive, recordRemoval } from "./rental-archive-receipt.ts"
import { archiveState, originalSleep } from "./rental-archive-state.ts"
import { confirmWrite, get, home, remove } from "./store.ts"

// An owner order can name the digest but can neither supply nor install evidence.
function approval(digest: string) {
  try {
    const fd = openSync(join(home, "rental-archive.json"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const st = fstatSync(fd)
      requireProof(st.isFile() && st.nlink === 1 && !(st.mode & 0o077) && st.size <= 512_000 &&
        (st.uid === 0 || st.uid === process.getuid?.()))
      const bytes = readFileSync(fd)
      requireProof(bytes.length === st.size && sha256(bytes) === digest)
      const proof = validateApproval(JSON.parse(bytes.toString("utf8")))
      requireProof(approvalDigest(proof) === digest && proof.review.checked <= Date.now() && Date.now() - proof.review.checked < 30 * 60_000)
      return proof
    } finally { closeSync(fd) }
  } catch { throw new Error("Check the protected archive file, its digest and its verification time.") }
}

const tickets = new Map<string, { target: string; until: number; confirmation: string }>()
const changed = "The reviewed archive, sleep or work changed. Check it again."
const unknown = "Removal is unconfirmed. Keep the disk record and check the archive receipt."
function owner(me: Me) {
  const current = me?.owner && !me.trying && live(me.session)
  requireProof(current && current.owner && !current.trying && current.id === me.id, "Only the signed-in owner can check an archive.")
}

// Check the installation, account, server and workspace without the generic rediscovery fallback.
function identity(d: Disk, row: a37.Instance, project: string, key: string | undefined) {
  const m = row?.metadata
  requireProof(row?.id === d.instance && (row.status === "sleeping" || row.status === "stopped") &&
    m?.ichor === (process.env.ICHOR_RENT_NAME || "ichor-rent") && m.server === d.id && m.project === project &&
    m.key === key, "Agent 37 did not confirm this exact sleeping worker.")
  return stamp([row.id, row.status, m])
}

export async function archiveRental(input: unknown, me: Me) {
  owner(me)
  const d = readProof(order, input)
  const receipt = (digest: string) => archiveReceipt(d, digest, me.id)
  if (d.action === "receipt") {
    const { row, result } = receipt(d.digest)
    return { status: result?.outcome ?? "unconfirmed", request: row, removal: result ?? null, registered: !!get("server", d.id) }
  }
  const { s, p, r } = originalSleep(d)
  return archiveLane(s, async (check, list) => {
    const current = () => { owner(me); check() }
    const before = stamp(archiveState(d, me.id))
    const inspect = async () => {
      const all = await list().catch(() => undefined)
      current()
      const found = all?.filter(x => x.id === d.instance || x.metadata?.server === d.id)
      requireProof(found?.length === 1, "Agent 37 did not list the exact machine once.")
      const listed = identity(d, found[0]!, p.id, r.key)
      const row = await a37.archiveRead(r.key, d.instance).catch(() => undefined)
      current()
      requireProof(row && identity(d, row, p.id, r.key) === listed &&
        before === stamp(archiveState(d, me.id)), changed)
      // Include the provider's version/timestamps when present. Never retain raw metadata.
      const detail = row as a37.Instance & { version?: unknown; created_at?: unknown; updated_at?: unknown; last_active_at?: unknown }
      return stamp([listed, row.name, row.resources, detail.version, detail.created_at, detail.updated_at, detail.last_active_at])
    }
    current()
    if (d.action === "inspect") return { status: "inspection", target: archiveState(d, me.id, await inspect()) }

    const proof = d.action === "reconcile" ? receipt(d.digest).row.proof : approval(d.digest)
    const expected = stamp(proof.target)
    const same = () => {
      current()
      requireProof(stamp(archiveState(d, me.id, proof.target.provider, proof)) === expected, changed)
    }
    same()
    let request: string
    if (d.action === "reconcile") {
      request = receipt(d.digest).row.seal
    } else {
      requireProof(!archivedDisk(s), "A retirement was already requested. Read the receipt.")
      const ticket = tickets.get(me.session)
      tickets.delete(me.session)
      if (d.action === "retire") requireProof(ticket && ticket.until > Date.now() && ticket.confirmation === d.confirmation,
        "Verify this archive first. A confirmation is valid once.")
      const remote = await verifyArchiveOrigin(p, proof)
      same()
      requireProof(await inspect() === proof.target.provider, changed)
      same()
      requireProof(stamp(approval(d.digest)) === stamp(proof), changed)
      const target = stamp([expected, d.digest, remote])
      if (d.action === "verify") {
        const confirmation = sha256(crypto.randomUUID()), until = Date.now() + 120_000
        for (const [key, value] of tickets) if (value.until <= Date.now()) tickets.delete(key)
        tickets.set(me.session, { target, until, confirmation })
        return { status: "verified", digest: d.digest, confirmation, until, queued: proof.queue.length, members: proof.target.members.length }
      }
      requireProof(ticket?.target === target && ticket.until > Date.now(), changed)
      request = await recordArchive(proof, d.digest, remote).catch(() => { throw new Error(unknown) })
      same()
      requireProof(await verifyArchiveOrigin(p, proof) === remote, changed)
      same()
      requireProof(await inspect() === proof.target.provider, changed)
      same()
      requireProof(ticket.until > Date.now() && stamp(approval(d.digest)) === stamp(proof) &&
        receipt(d.digest).row.seal === request && !receipt(d.digest).result, changed)
      // No await between the final evidence check and the single named request.
      const deleted = await a37.archiveRemove(r.key, d.instance).catch(() => false)
      same()
      requireProof(deleted, unknown)
    }

    // An interrupted call can only be reconciled by reads. Never reissue DELETE.
    const inventory = await list().catch(() => undefined)
    same()
    requireProof(inventory && !inventory.some(i => i.id === d.instance || i.metadata?.server === d.id), unknown)
    requireProof(await a37.archiveRead(r.key, d.instance).catch(() => undefined) === null, unknown)
    same()
    requireProof(receipt(d.digest).row.seal === request, changed)
    if (!receipt(d.digest).result) await recordRemoval(d, request, d.action === "retire" ? "deleted" : "absent")
      .catch(() => { throw new Error(unknown) })
    same()
    const { result } = receipt(d.digest)
    requireProof(result?.request === request, unknown)
    // Preserve all held task, checkout, thread and launch records across removal.
    remove("server", s.id)
    agents.revoke(s.id)
    relay.revoke(d.instance)
    await confirmWrite("server", s.id).catch(() => { throw new Error(unknown) })
    owner(me)
    requireProof(!get("server", s.id), unknown)
    return { status: result.outcome, digest: d.digest, receipt: result.seal }
  })
}
