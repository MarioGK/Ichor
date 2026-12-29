/** Recovery offers are transient owner projections. They never carry a pass, provider credential or checkout. */
import { createHash } from "node:crypto"
import { parkedWork } from "./parked-rental.ts"
import { PLAIN, template } from "./rent-image.ts"
import { keyNow } from "./rent-keys.ts"
import { rentOf, settings } from "./rent-money.ts"
import { hourly, MORE, TYPES } from "./rent-sizes.ts"
import { allowed } from "./server-role.ts"
import { get } from "./store.ts"
import type { Server } from "./types.ts"

type Machine = Server & { rented: NonNullable<Server["rented"]> }
export const oldImage = (s: Machine) => template(s.rented.key) !== PLAIN && s.rented.from !== template(s.rented.key)
export function differentSize(s: Machine, disk = false) {
  const wish = rentOf(s.rented.project), a = s.rented.size ?? wish, b = s.rented.more ? MORE : wish
  return (a.type ?? "default") !== (b.type ?? "default") || a.cpu !== b.cpu || a.memory_gb !== b.memory_gb || (disk && a.disk_gb !== b.disk_gb)
}
export const otherSize = (s: Machine) => oldImage(s) || differentSize(s)

/** Wallet, concurrent orders and capacity are checked freshly by controlRental before a start. */
export function rentalRecovery(s: Server): Server["rentalRecovery"] {
  const r = s.rented
  if (!r || s.on || r.state !== "asleep" || !r.instance || !r.project || r.project === "image" ||
      !r.size || !TYPES.includes(r.size.type ?? "default") ||
      ![r.size.cpu, r.size.memory_gb, r.size.disk_gb, r.made].every(n => Number.isFinite(n) && n > 0)) return
  const machine = s as Machine
  // A saved disk on the current image wakes by itself. One with a warning never does, so its owner decides.
  if ((!otherSize(machine) && !r.why) || settings().rent_state?.halted || !rentOf(r.project).on) return
  const p = get("project", r.project)
  if (!p || p.archived || !allowed(p, s)) return
  const account = keyNow(p.id)
  if (!account.key || account.id !== r.key) return
  const mode = r.why ? "backup" : "parked"
  if (mode === "parked" && (!oldImage(machine) || differentSize(machine, true) || !parkedWork(s, p))) return
  // A local server name can be reused. A confirmation belongs to this sleep, price and mode only.
  const revision = createHash("sha256").update(JSON.stringify([mode, s.id, p.id, r.instance, r.made, r.key, r.sleepCycle,
    r.idle_since, r.why, r.from, template(r.key), r.more, r.size.type, r.size.cpu, r.size.memory_gb, r.size.disk_gb,
    hourly(r.size)])).digest("hex")
  return { mode, revision }
}
