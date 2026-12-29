/** One explicit owner order over the existing authenticated socket. No URL credentials, cookie files, raw page data or retries. */
import { readFileSync } from "node:fs"
import * as v from "valibot"
import { approvalDigest, disk, hash, order, readProof, requireProof, snapshot, stamp, validateApproval } from "../src/rental-archive-proof.ts"

async function run() {
  const [action, path, digest] = process.argv.slice(2)
  requireProof(path && action && process.argv.length === (action === "inspect" ? 4 : 5) && ["inspect", "verify", "retire", "receipt", "reconcile"].includes(action))
  requireProof(action === "inspect" ? !digest : readProof(hash, digest))
  const target = readProof(v.strictObject(disk), JSON.parse(readFileSync(path, "utf8")))
  const url = new URL(process.env.ICHOR_URL!)
  const cookie = process.env.ICHOR_COOKIE
  requireProof(url.href === url.origin + "/" && (url.protocol === "https:" ||
    (url.protocol === "http:" && url.hostname === "127.0.0.1")) && cookie && /^(?:__Host-)?ichor=[A-Za-z0-9_-]+$/.test(cookie))
  const socket = new WebSocket(url.origin.replace(/^http/, "ws") + "/live", { headers: { origin: url.origin, cookie } } as never)
  const ack = crypto.randomUUID()
  try {
    await new Promise<void>((resolve, reject) => {
      const fail = () => reject(new Error("Order unconfirmed"))
      const timer = setTimeout(() => { socket.close(); fail() }, 120_000)
      const send = (args: unknown) => socket.send(JSON.stringify({ order: "rent.archive", ack, ...readProof(order, args) }))
      socket.onopen = () => {
        try { send({ ...target, action: action === "retire" ? "verify" : action, ...(digest && { digest }) }) }
        catch { fail() }
      }
      socket.onclose = () => { clearTimeout(timer); fail() }
      socket.onerror = fail
      let requested = false
      socket.onmessage = e => {
        if (typeof e.data !== "string" || !(e.data.startsWith('{"rentalArchive":') || e.data.startsWith('{"ack":'))) return
        try {
          const reply = JSON.parse(e.data)
          if (reply.ack === ack) { if (reply.wrong) fail(); return }
          const result = reply.rentalArchive
          requireProof(result)
          if (action === "inspect") {
            const bound = readProof(snapshot, result.target)
            requireProof(result.status === "inspection" && (Object.keys(target) as (keyof typeof target)[]).every(k => target[k] === bound[k]))
            console.log(JSON.stringify(bound))
          } else if (action === "receipt") {
            const { seal, ...fields } = result.request
            requireProof(seal === stamp(fields) && fields.digest === digest)
            const proof = validateApproval(fields.proof)
            requireProof(approvalDigest(proof) === digest && (Object.keys(target) as (keyof typeof target)[]).every(k => target[k] === proof.target[k]))
            if (result.removal) {
              const { seal: confirmation, ...removed } = result.removal
              requireProof(confirmation === stamp(removed) && removed.request === seal && removed.outcome === result.status)
            } else requireProof(result.status === "unconfirmed")
            console.log(JSON.stringify({ status: result.status, registered: result.registered, digest, request: seal,
              removal: result.removal?.seal ?? null, inventory: proof.inventory, queued: proof.queue.length, members: proof.target.members.length }))
          } else if (result.status === "verified") {
            requireProof(!requested && result.digest === digest && (action === "verify" || action === "retire"))
            if (action === "retire") {
              requested = true
              send({ ...target, action, digest, confirmation: result.confirmation })
              return
            }
            console.log(JSON.stringify({ status: "verified", digest, queued: result.queued, members: result.members }))
          } else {
            requireProof((requested || action === "reconcile") && result.digest === digest && ["deleted", "absent"].includes(result.status))
            console.log(JSON.stringify({ status: result.status, digest, receipt: readProof(hash, result.receipt) }))
          }
          clearTimeout(timer)
          resolve()
        } catch { fail() }
      }
    })
  } finally { socket.close() }
}
if (import.meta.main) await run().catch(() => {
  console.error("Archive order unconfirmed. Check the owner session, exact input and receipt. Never repeat a deletion.")
  process.exitCode = 1
})
