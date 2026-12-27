/** Orders of the page: people. */
import { check, pipe, strictObject, unknown } from "valibot"
import type { Orders } from "../orders.ts"
import * as access from "../access.ts"
import { id, email, parse, vEmail, vId, vOne, vInt } from "../asked.ts"

const ownerInvite = strictObject({
  project: vId,
  // Sign-in folds ASCII capitals only. Reject addresses vEmail would map to a different identity.
  email: pipe(unknown(), check(s => typeof s === "string" && s.toLowerCase() === s.replace(/[A-Z]/g, c => c.toLowerCase()), "Check the email address."), vEmail),
  peopleRev: vInt(0, Number.MAX_SAFE_INTEGER),
})

const roleChange = strictObject({
  project: vId,
  user: vId,
  role: vOne(["owner", "member"]),
  peopleRev: vInt(0, Number.MAX_SAFE_INTEGER),
})

export const orders = {
  "people.add"(x, me) { access.invitePerson(me, id(x.project), email(x.email)) },
  "people.unadd"(x, me) { access.uninvitePerson(me, id(x.project), email(x.email)) },
  "people.remove"(x, me) { access.removePerson(me, id(x.project), id(x.user)) },
  "people.inviteOwner"(x, me) {
    const { project, email, peopleRev } = parse(ownerInvite, x)
    access.inviteOwner(me, project, email, peopleRev)
  },
  "people.role"(x, me) {
    const { project, user, role, peopleRev } = parse(roleChange, x)
    access.setProjectRole(me, project, user, role, peopleRev)
  },
} satisfies Orders
