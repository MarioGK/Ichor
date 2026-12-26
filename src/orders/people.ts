/** Orders of the page: people. */
import type { Orders } from "../orders.ts"
import * as access from "../access.ts"
import { id, email, workspace } from "../asked.ts"

export const orders = {
  "people.add"(x) { access.invitePerson(workspace(x.project).id, email(x.email)) },
  "people.unadd"(x) { access.uninvitePerson(workspace(x.project).id, email(x.email)) },
  "people.remove"(x) { access.removePerson(workspace(x.project).id, id(x.user)) },
} satisfies Orders
