/** Orders of the page: people. */
import { optional, strictObject } from "valibot"
import type { Orders } from "../orders.ts"
import * as access from "../access.ts"
import { parse, vEmail, vId, vOne, vInt } from "../asked.ts"

const role = vOne(["owner", "member"])
const revision = vInt(0, Number.MAX_SAFE_INTEGER)
const address = { project: vId, email: vEmail, peopleRev: optional(revision) }
const invitation = strictObject({ ...address, role: optional(role) })
const cancellation = strictObject(address)
const removal = strictObject({ project: vId, user: vId, peopleRev: optional(revision) })
const roleChange = strictObject({
  project: vId,
  user: vId,
  role,
  peopleRev: revision,
})

export const orders = {
  "people.add"(x, me) {
    const { project, email, role, peopleRev } = parse(invitation, x)
    access.invitePerson(me, project, email, role, peopleRev)
  },
  "people.unadd"(x, me) {
    const { project, email, peopleRev } = parse(cancellation, x)
    access.uninvitePerson(me, project, email, peopleRev)
  },
  "people.remove"(x, me) {
    const { project, user, peopleRev } = parse(removal, x)
    access.removePerson(me, project, user, peopleRev)
  },
  "people.role"(x, me) {
    const { project, user, role, peopleRev } = parse(roleChange, x)
    access.setProjectRole(me, project, user, role, peopleRev)
  },
} satisfies Orders
