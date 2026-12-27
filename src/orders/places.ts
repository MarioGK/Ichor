/** Orders of the page: places. */
import type { Orders } from "../orders.ts"
import { mergePlaces } from "../city-places.ts"
import { all, save } from "../store.ts"
import { no, workspace } from "../asked.ts"

export const orders = {
  places(x) {
    const p = workspace(x.project)
    if (p.archived) no("This workspace is archived. Bring it back first.")
    const places = mergePlaces(p, all("leader"), x.places, all("quest"))
    if (places !== p.places && Object.keys(places).length) save("project", { ...p, places })
  },
} satisfies Orders
