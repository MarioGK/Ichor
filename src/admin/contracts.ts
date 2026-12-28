import type { Change, Context } from "../capabilities/types.ts"

export type Observed = { value: unknown; revision: string; evidence: readonly string[] }
export type Guard = { operation: string; recheck(): Context; beforeSave?(next: import("../types.ts").Project): void }

/** read returns detached, safe state. apply must compare the target revision again
 * across its own waits, call recheck immediately before effects and await durability. */
export type Writer = {
  ids: readonly string[]
  read(c: Context, x: Change): Promise<Observed>
  apply(c: Context, x: Change, guard: Guard): Promise<void>
  verify(before: Observed, after: Observed, x: Change): boolean
  inverse?(before: Observed, x: Change): Change
}
