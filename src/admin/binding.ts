import { projectRole } from "../access.ts"
import { context } from "../capabilities/access.ts"
import type { Context } from "../capabilities/types.ts"
import { validSource } from "../god/targets.ts"
import { get } from "../store.ts"
import type { Run } from "../types.ts"
import { takeAdminTurn } from "./intake.ts"
import { adminDevice } from "./origin.ts"

declare const brand: unique symbol
export type AdminBinding = { readonly [brand]: true }
type HumanTurn = NonNullable<ReturnType<typeof takeAdminTurn>> & { source: "god"; run: Run }
// Policy provenance will need a separate issuer and live policy checks.
// No model-supplied source, role or grant is accepted here.
const turns = new WeakMap<AdminBinding, HumanTurn>()
function deny(): never { throw Error("Control unavailable.") }

/** The server transport takes the accepted Run object once and keeps the
 * resulting handle in its own closure. Neither is a tool argument. */
export function bindAdminTurn(run: Run): AdminBinding {
  const request = takeAdminTurn(run)
  if (!request) deny()
  const binding = Object.freeze({}) as AdminBinding
  turns.set(binding, { ...request, source: "god", run })
  resolveAdmin(binding)
  return binding
}

function active(binding: AdminBinding) {
  const t = turns.get(binding)
  if (!t) deny()
  const { me, project, quest, audience, run, notes, reading } = t
  const p = get("project", project), socket = t.socket.deref()
  if (!socket || adminDevice(socket, me) !== t.device || Date.now() >= t.expires ||
    !p || p.archived || (p.peopleRev ?? 0) !== t.revision || projectRole(me, project) !== t.role ||
    (p.members?.length ? "shared" : "private") !== audience ||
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
  const { me, project, quest, audience, socket } = active(binding)
  // Previously issued contexts must also lose access when the turn ends.
  return context(me, { project, quest, audience }, socket, () => active(binding))
}

export function endAdminTurn(binding: AdminBinding) {
  turns.delete(binding)
}
