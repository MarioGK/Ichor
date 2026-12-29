/** Orders of the page: rent. */
import * as v from "valibot"
import type { Orders } from "../orders.ts"
import { controlRental, endAll, go, retireRental, stopAll } from "../elastic.ts"
import { dropRentKey, setRent, setRentKey, setRentOf } from "../rent-orders.ts"
import { id, no, parse, SERVER, vInt, vMatch, vOne } from "../asked.ts"

const WHICH = "Name exactly one machine by its id, instance and made. Nothing was ended."
/** All three or nothing. Unknown fields are refused, so a misspelled one never changes the request. */
const vRetire = v.strictObject({
  id: vMatch(SERVER, WHICH),
  instance: vMatch(/^[\w.:-]{1,200}$/, WHICH),
  made: vInt(1, Number.MAX_SAFE_INTEGER, WHICH),
}, WHICH)

export const orders = {
  rent: setRent,
  "rent.of": setRentOf,
  "rent.key": async (x, me) => {
    if (!me) no("Sign in again.")
    const a = await setRentKey(x, me)
    if (!a.rentKey.ok) no(a.rentKey.why ?? "Nothing was saved.")
    return a
  },
  "rent.key.gone": x => dropRentKey(x),
  "rent.sleep": x => controlRental(id(x.id), "sleep"),
  // Existing operators can still address a machine directly. A recovery confirmation can never fall back to that path.
  "rent.wake": x => controlRental(id(x.id), "wake", "mode" in x || "revision" in x ? {
    mode: parse(vOne(["backup", "parked"] as const, "Choose a valid recovery action."), x.mode),
    revision: parse(vMatch(/^[a-f0-9]{64}$/, "Check the recovery offer again."), x.revision),
  } : undefined),
  "rent.stop": async () => { await stopAll() },
  "rent.go": () => { go() },
  // Saving the work of each takes a while, so nobody is kept waiting for the answer.
  // It is for all of them, so it takes no field: a request that names something meant one machine.
  "rent.end": x => {
    if (Object.keys(x).length) no("This order ends every machine and takes no fields. Nothing was ended.")
    void endAll().catch(e => console.error("Agent 37:", e instanceof Error ? e.message : "ending failed"))
  },
  // Its own name, not a field of rent.end: an Ichor without it refuses the order instead of ending every machine.
  "rent.retire": async (x, me) => {
    if (!me?.owner || me.trying) no("Only the operator can end a machine.")
    await retireRental(parse(vRetire, x, WHICH))
  },
} satisfies Orders
