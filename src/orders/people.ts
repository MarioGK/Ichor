/** Orders of the page: people. */
import { strictObject } from "valibot"
import type { Orders } from "../orders.ts"
import * as access from "../access.ts"
import { id, email, workspace, parse, vId, vOne, vInt } from "../asked.ts"

const roleChange = strictObject({
  project: vId,
  user: vId,
  role: vOne(["owner", "member"]),
  peopleRev: vInt(0, Number.MAX_SAFE_INTEGER),
})

export const orders = {
  "people.add"(x) { access.invitePerson(workspace(x.project).id, email(x.email)) },
  "people.unadd"(x) { access.uninvitePerson(workspace(x.project).id, email(x.email)) },
  "people.remove"(x) { access.removePerson(workspace(x.project).id, id(x.user)) },
  "people.role"(x, me) {
    const { project, user, role, peopleRev } = parse(roleChange, x)
    access.setProjectRole(me, project, user, role, peopleRev)
  },
} satisfies Orders
