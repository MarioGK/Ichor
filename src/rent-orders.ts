/** What the owner may change about rented machines: the rules for all, those of one workspace, and its key. */
import { Refused, tryKey } from "./agent37.ts"
import { dropKey, formed, keyNow, older, setKey, keep } from "./rent-keys.ts"
import { defaults, rentOf } from "./rent-money.ts"
import { notOffered, TYPES, type RentType } from "./rent-sizes.ts"
import { get, save } from "./store.ts"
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
function read(x: Record<string, unknown>, names: (keyof typeof FIELDS)[]) {
  const set: Partial<Rent> = {}, gone: (keyof Rent)[] = []
  for (const k of names) {
    if (x[k] === undefined) continue
    if (x[k] === null) gone.push(k)
    else Object.assign(set, { [k]: FIELDS[k](x[k]) })
  }
  return { set, gone, size: SIZE.some(k => x[k] !== undefined) }
}
const without = <T extends object>(o: T, gone: (keyof T)[]) => { const n = { ...o }; for (const k of gone) delete n[k]; return n }

/** The rules for all workspaces. */
export function setRent(x: Record<string, unknown>) {
  const { set, gone, size } = read(x, Object.keys(FIELDS) as (keyof typeof FIELDS)[])
  const rent: Rent = { ...defaults, ...without({ ...defaults, ...get("settings", "main")?.rent }, gone), ...set }
  const why = size && notOffered(rent)
  if (why) no(why)
  save("settings", { ...get("settings", "main"), id: "main", rent })
}

const named = (v: unknown) => (typeof v === "string" ? get("project", v) : undefined) ?? no("There is no such workspace.")

/** The rules of one workspace. */
export function setRentOf(x: Record<string, unknown>) {
  const p = named(x.project)
  const { set, gone, size } = read(x, (Object.keys(FIELDS) as (keyof typeof FIELDS)[]).filter(k => !k.startsWith("all_")))
  const own = { ...without({ ...get("settings", "main")?.rents?.[p.id]?.own }, gone), ...set }
  const why = size && notOffered({ ...rentOf(), ...own })
  if (why) no(why)
  if (!get("settings", "main")) save("settings", { id: "main", rent: defaults })
  keep(p.id, { own: Object.keys(own).length ? own : undefined })
}

type Answer = { rentKey: { project: string; ok: boolean; why?: string; old?: number } }
/** Tries the key once, and takes it only when Agent 37 knows it. Neither the answer nor an error ever holds it. */
export async function setRentKey(x: Record<string, unknown>): Promise<Answer> {
  const p = named(x.project), key = typeof x.key === "string" ? x.key.trim() : ""
  const refuse = (why: string): Answer => ({ rentKey: { project: p.id, ok: false, why } })
  if (!formed(key)) return refuse("That does not look like a key of Agent 37. Nothing was saved.")
  if (keyNow(p.id).own && keyNow(p.id).key === key) return { rentKey: { project: p.id, ok: true } }
  try { await tryKey(key) } catch (e) {
    return refuse(e instanceof Refused && (e.status === 401 || e.status === 403) ? "Agent 37 does not know this key. Nothing was saved." : "Agent 37 does not answer right now. Nothing was saved.")
  }
  if (!get("project", p.id)) return refuse("There is no such workspace.")
  setKey(p.id, key)
  return done(p.id)
}
/** Back to the shared key. Machines that still need the own one are ended first, then it is erased. */
export function dropRentKey(x: Record<string, unknown>): Answer {
  const p = named(x.project)
  dropKey(p.id)
  return done(p.id)
}
function done(project: string): Answer {
  const old = older(project)
  return { rentKey: { project, ok: true, ...(old && { old }) } }
}
