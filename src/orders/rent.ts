/** Orders of the page: rent. */
import type { Orders } from "../orders.ts"
import { controlRental, endAll, go, stopAll } from "../elastic.ts"
import { dropRentKey, setRent, setRentKey, setRentOf } from "../rent-orders.ts"
import { id, no, parse, vMatch, vOne } from "../asked.ts"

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
  "rent.end": () => { void endAll().catch(e => console.error("Agent 37:", e instanceof Error ? e.message : "ending failed")) },
} satisfies Orders
