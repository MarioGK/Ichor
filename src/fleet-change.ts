/** Pure rental order validation and projection. No store, provider or credentials. */
import { defaults, notOffered, TYPES, type RentType } from "./rent-sizes.ts"
import type { Settings } from "./types.ts"

type Rent = Settings["rent"]
const no = (why: string): never => { throw new Error(why) }
const number = (v: unknown, least: number, most: number) => typeof v === "number" && Number.isFinite(v) && v >= least && v <= most ? v : no(`That has to be a number from ${least} to ${most}.`)
const whole = (least: number, most: number) => (v: unknown) => Math.round(number(v, least, most))
const usd = (most: number) => (v: unknown) => number(v, 0, most)

const FIELDS: { [K in Exclude<keyof Rent, "most">]-?: (v: unknown) => NonNullable<Rent[K]> } = {
  on: v => typeof v === "boolean" ? v : no("That is yes or no."),
  day_usd: usd(1_000), month_usd: usd(10_000), all_day_usd: usd(10_000), all_month_usd: usd(100_000),
  type: v => TYPES.includes(v as RentType) ? v as RentType : no("Agent 37 has no such kind of machine."),
  cpu: whole(1, 64), memory_gb: whole(1, 256), disk_gb: whole(1, 2_000), idle_min: whole(1, 10_080), delete_days: whole(0, 365), wait_s: whole(0, 3_600),
  adaptive: v => typeof v === "boolean" ? v : no("That is yes or no."),
  always: v => typeof v === "boolean" ? v : no("That is yes or no."),
  use: v => v === "both" || v === "tests" || v === "write" ? v : no("That is no use for a machine."),
}
const SIZE = ["type", "cpu", "memory_gb", "disk_gb"] as const
/** Only what is named is changed. Null takes a value away, so that the one for all, or the usual one, counts again. */
function read(x: Record<string, unknown>, names: readonly (keyof typeof FIELDS)[]) {
  const set: Partial<Rent> = {}, gone: (keyof Rent)[] = []
  for (const k of names) {
    if (x[k] === undefined) continue
    if (x[k] === null) gone.push(k)
    else Object.assign(set, { [k]: FIELDS[k](x[k]) })
  }
  return { set, gone, size: SIZE.some(k => x[k] !== undefined) }
}
const without = <T extends object>(o: T, gone: (keyof T)[]) => { const n = { ...o }; for (const k of gone) delete n[k]; return n }

export const rentFields = Object.freeze(Object.keys(FIELDS) as (keyof typeof FIELDS)[])
export function globalRental(current: Partial<Rent> | undefined, x: Record<string, unknown>): Rent {
  const { set, gone, size } = read(x, rentFields)
  const rent: Rent = { ...defaults, ...without({ ...defaults, ...current }, gone), ...set }
  const why = size && notOffered(rent)
  if (why) no(why)
  return rent
}

export function workspaceRental(all: Rent, current: Partial<Rent> | undefined, x: Record<string, unknown>) {
  const { set, gone, size } = read(x, rentFields.filter(k => !k.startsWith("all_")))
  const own = { ...without({ ...current }, gone), ...set }
  const why = size && notOffered({ ...all, ...own })
  if (why) no(why)
  return own
}

export function effectiveRental(all: Rent, own?: Partial<Rent>): Rent {
  return own ? { ...all, ...own, on: all.on && own.on !== false } : all
}
