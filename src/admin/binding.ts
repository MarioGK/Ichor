import { projectRole } from "../access.ts"
import type { Me } from "../auth.ts"
import { policyGrant } from "../policies/execute.ts"
import { context, policyContext } from "../capabilities/access.ts"
import type { Context } from "../capabilities/types.ts"
import { validSource } from "../god/targets.ts"
import { get } from "../store.ts"
import type { Run } from "../types.ts"
import { takeAdminTurn } from "./intake.ts"
import { adminDevice } from "./origin.ts"

declare const brand: unique symbol
export type AdminBinding = { readonly [brand]: true }
type GodTurn = NonNullable<ReturnType<typeof takeAdminTurn>> & { source: "god"; run: Run; turn: string }
type PageTurn = Pick<GodTurn, "me" | "project" | "role" | "revision" | "socket" | "device" | "expires" | "turn"> & {
  source: "human"; audience: "private"; quest?: undefined; running: () => boolean
}
// No model-supplied source, role or grant is accepted here.
const turns = new WeakMap<AdminBinding, GodTurn | PageTurn>()
function deny(): never { throw Error("Control unavailable.") }

/** The server transport takes the accepted Run object once and keeps the
 * resulting handle in its own closure. Neither is a tool argument. */
export function bindAdminTurn(run: Run): AdminBinding {
  const request = takeAdminTurn(run)
  if (!request) deny()
  const binding = Object.freeze({}) as AdminBinding
  turns.set(binding, { ...request, source: "god", run, turn: crypto.randomUUID() })
  resolveAdmin(binding)
  return binding
}

/** Private UI requests have no model-supplied turn. The origin must already be
 * registered by the authenticated page upgrade. This never upgrades a God turn. */
export function bindAdminPage(socket: object, me: Me, project: string, running: () => boolean): AdminBinding {
  const device = adminDevice(socket, me), role = projectRole(me, project)
  const p = get("project", project)
  if (!device || !role || !p || p.archived || !running()) deny()
  const binding = Object.freeze({}) as AdminBinding
  turns.set(binding, { source: "human", me: { ...me }, project, role, revision: p.peopleRev ?? 0,
    socket: new WeakRef(socket), device, audience: "private", running,
    turn: crypto.randomUUID(), expires: Date.now() + 15 * 60_000 })
  resolveAdmin(binding)
  return binding
}

export function adminOrigin(binding: AdminBinding) {
  const grant = policyGrant(binding)
  if (grant) return { source: "policy" as const, turn: grant.requestId, origin: grant.policy }
  active(binding)
  const { source, turn, device, expires } = turns.get(binding)!
  return { source, turn, expires, origin: device }
}

function active(binding: AdminBinding) {
  const t = turns.get(binding)
  if (!t) deny()
  const { me, project, quest, audience } = t
  const p = get("project", project), socket = t.socket.deref()
  if (!socket || adminDevice(socket, me) !== t.device || Date.now() >= t.expires ||
    !p || p.archived || (p.peopleRev ?? 0) !== t.revision || projectRole(me, project) !== t.role ||
    (t.source === "human" && !t.running())) {
    endAdminTurn(binding)
    deny()
  }
  if (t.source === "human") return { me, project, quest, audience, socket }
  const { run, notes, reading } = t
  if ((p.members?.length ? "shared" : "private") !== audience ||
    (me.owner ? p.god : p.memberGod) !== run || run.ended !== undefined || run.turn ||
    p.reading !== reading || reading.length !== notes.length ||
    notes.some((m, i) => reading[i] !== m.id || get("message", m.id) !== m ||
      m.by !== me.id || m.note !== "open" || m.re?.quest !== quest || !validSource(p, m))) {
    endAdminTurn(binding)
    deny()
  }
  return { me, project, quest, audience, socket }
}

export function resolveAdmin(binding: AdminBinding): Context {
  const grant = policyGrant(binding)
  if (grant) return policyContext(grant.policy)
  const { me, project, quest, audience, socket } = active(binding)
  // Previously issued contexts must also lose access when the turn ends.
  return context(me, { project, quest, audience }, socket, () => active(binding))
}

export function endAdminTurn(binding: AdminBinding) {
  turns.delete(binding)
}

/** Never use a tool argument or the operation id to identify an outbox row. */
export function adminSubmission(binding: AdminBinding) {
  const { socket, project } = active(binding)
  const t = turns.get(binding)!
  if (t.source === "god") return { socket, project, ids: [...t.reading] }
}
