/** Whatever the page, an agent or the CLI sends is checked here before anything is done with it. */
import * as shared from "./shared.ts"
import { get } from "./store.ts"
import type { Tier } from "./types.ts"

// --- What an order may hold: every field is checked, and nothing unknown gets into a document ---

/** A temporary refusal of "say", so the page knows to try again. */
export class Retry extends Error {}
export const no = (why: string): never => { throw new Error(why) }
export const again = (why: string): never => { throw new Retry(why) }
export const text = (v: unknown, max: number) => typeof v === "string" && v.length <= max ? v : no("That text is missing or too long.")
export const match = (v: unknown, form: RegExp, why: string) => typeof v === "string" && form.test(v) ? v : no(why)
export const id = (v: unknown) => match(v, /^[\w.-]{1,80}$/, "That is not there.")
export const msgId = (v: unknown) => match(v, /^[0-9a-f]{24}$/, "That is no message id.")
export const line = (v: unknown, max: number) => { const s = text(v, max).trim(); return s && !/[\x00-\x1f\x7f]/.test(s) ? s : no("That needs to be one line of text.") }
export const one = <const T extends string>(v: unknown, list: readonly T[]) => list.includes(v as T) ? v as T : no("That is none of the choices.")
export const list = <T>(v: unknown, max: number, each: (x: unknown) => T) => Array.isArray(v) && v.length <= max ? v.map(each) : no("That is no list, or too long a one.")
export const flag = (v: unknown) => typeof v === "boolean" ? v : no("That is a yes or a no.")
export const num = (v: unknown, least: number, most: number) => typeof v === "number" && v >= least && v <= most ? v : no(`That has to be a number from ${least} to ${most}.`)
export const opt = <T>(v: unknown, f: (v: unknown) => T) => v === undefined ? undefined : f(v)

export const SERVER = /^[a-z0-9][a-z0-9-]{0,39}$/
// A name that begins with "-" would be an option of ssh.
export const SSH = /^(?:[A-Za-z0-9_][\w.@-]{0,200}|ssh:\/\/[A-Za-z0-9_][\w.-]{0,60}@[A-Za-z0-9][\w.-]{0,120}(?::\d{1,5})?)$/
export const model = (v: unknown) => match(v, /^(?=.{3,120}$)[\w.-]+\/[\w./[\]-]+(:[\w-]+)?$/, "A model is written as provider/model:effort.")
export const TIERS = ["god", "leader", "party", "judge", "helper"] as const
export function tiers<T>(v: unknown, each: (x: unknown) => T): Partial<Record<Tier, T>> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return no("That is no list of tiers.")
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [one(k, TIERS), each(x)]))
}
export const email = (v: unknown) => match(String(v ?? "").trim().toLowerCase(), /^(?=.{3,254}$)[^\s@<>"',;:]+@[^\s@<>"',;:]+\.[^\s@<>"',;:]+$/, "That is no email address.")
export const workspace = (v: unknown) => get("project", id(v)) ?? no("There is no such workspace.")
export const quest = (v: unknown) => get("quest", id(v)) ?? no("There is no such quest.")
export const hero = (v: unknown) => get("leader", id(v)) ?? no("There is no such Leader.")
export function replyTarget(v: unknown): shared.ReplyInput {
  if (!v || typeof v !== "object" || Array.isArray(v)) no(shared.BAD_REPLY)
  const r = v as Record<string, unknown>
  if ((r.message !== undefined) === (r.quest !== undefined)) no(shared.BAD_REPLY)
  if (r.message !== undefined) return { message: match(r.message, /^[\w.-]{1,120}$/, shared.BAD_REPLY) }
  return { quest: match(r.quest, /^[\w.-]{1,120}$/, shared.BAD_REPLY) }
}
export const WHAT = ["go", "push", "stop", "pause", "resume", "again", "anyway", "change", "say", "model", "later", "make", "join", "back"] as const
