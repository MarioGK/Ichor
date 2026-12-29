/** Whatever the page, an agent or the CLI sends is checked here before anything is done with it. */
import * as v from "valibot"
import { normalizeEmail } from "./auth.ts"
import { MAX_CITES } from "./cite.ts"
import { MODEL_SPEC_RE, modelRouteAllowed, OPEN_CODE_CHOICE } from "./model-list.ts"
import * as shared from "./shared.ts"
import { inTrash } from "./project-trash.ts"
import { get } from "./store.ts"
import type { Tier } from "./types.ts"

// --- What an order may hold: every field is checked, and nothing unknown gets into a document ---

/** A temporary refusal of "say", so the page knows to try again. */
export class Retry extends Error {}
export const no = (why: string): never => { throw new Error(why) }
export const again = (why: string): never => { throw new Retry(why) }

/** Runs a Valibot schema and throws a plain `Error` with the first issue message on failure. */
export function parse<T>(schema: v.BaseSchema<unknown, T, v.BaseIssue<unknown>>, input: unknown, fallbackMessage = "That is not valid."): T {
  const res = v.safeParse(schema, input, { abortEarly: true })
  if (!res.success) return no(res.issues[0]?.message || fallbackMessage)
  return res.output
}

const BAD_TEXT = "That text is missing or too long."
const BAD_LINE = "That needs to be one line of text."
const BAD_LIST = "That is no list, or too long a one."
const ONE_LINE = /^[^\x00-\x1f\x7f]+$/

export const SERVER = /^[a-z0-9][a-z0-9-]{0,39}$/
// A name that begins with "-" would be an option of ssh.
export const SSH = /^(?:[A-Za-z0-9_][\w.@-]{0,200}|ssh:\/\/[A-Za-z0-9_][\w.-]{0,60}@[A-Za-z0-9][\w.-]{0,120}(?::\d{1,5})?)$/
export const TIERS = ["god", "leader", "party", "judge", "helper"] as const
export const WHAT = ["go", "push", "stop", "pause", "resume", "again", "anyway", "first", "change", "say", "model", "later", "make", "join", "back"] as const

const EMAIL = /^(?=.{3,254}$)[^\s@<>"',;:]+@[^\s@<>"',;:]+\.[^\s@<>"',;:]+$/
const REPLY_ID = /^[\w.-]{1,120}$/

export const vText = (max: number, why = BAD_TEXT) => v.pipe(v.string(why), v.maxLength(max, why))
export const vMatch = (form: RegExp, why: string) => v.pipe(v.string(why), v.regex(form, why))
export const vId = vMatch(/^[\w.-]{1,80}$/, "That is not there.")
export const vMsgId = vMatch(/^[0-9a-f]{24}$/, "That is no message id.")
export const vLine = (max: number, why = BAD_LINE) => v.pipe(vText(max), v.trim(), v.regex(ONE_LINE, why))
export const vOne = <const T extends string>(choices: readonly T[], why = "That is none of the choices.") =>
  v.picklist(choices as unknown as [T, ...T[]], why)
export const vList = <T>(max: number, each: v.BaseSchema<unknown, T, v.BaseIssue<unknown>>, why = BAD_LIST) =>
  v.pipe(v.array(v.unknown(), why), v.maxLength(max, why), v.transform(arr => arr.map(item => parse(each, item))))
export const vFlag = v.boolean("That is a yes or a no.")
export const vNum = (least: number, most: number, why = `That has to be a number from ${least} to ${most}.`) =>
  v.pipe(v.number(why), v.minValue(least, why), v.maxValue(most, why))
export const vInt = (least: number, most: number, why = `That has to be a whole number from ${least} to ${most}.`) =>
  v.pipe(v.number(why), v.integer(why), v.minValue(least, why), v.maxValue(most, why))
export const vModel = v.pipe(vMatch(MODEL_SPEC_RE, "A model is written as provider/model:effort."), v.check(modelRouteAllowed, OPEN_CODE_CHOICE))
export const vTiers = <T>(each: v.BaseSchema<unknown, T, v.BaseIssue<unknown>>) =>
  v.pipe(
    v.custom<Record<string, unknown>>(x => !!x && typeof x === "object" && !Array.isArray(x), "That is no list of tiers."),
    v.transform((obj): Partial<Record<Tier, T>> =>
      Object.fromEntries(Object.entries(obj).map(([k, x]) => [parse(vOne(TIERS), k), parse(each, x)])),
    ),
  )
export const vEmail = v.pipe(v.string("That is no email address."), v.transform(normalizeEmail), v.regex(EMAIL, "That is no email address."))

const vReplyId = vMatch(REPLY_ID, shared.BAD_REPLY)
export const vReplyTarget: v.BaseSchema<unknown, shared.ReplyInput, v.BaseIssue<unknown>> = v.pipe(
  v.object({ message: v.optional(vReplyId), quest: v.optional(vReplyId), version: v.optional(v.pipe(v.string(), v.maxLength(64))) }, shared.BAD_REPLY),
  v.check(r => (r.message !== undefined) !== (r.quest !== undefined), shared.BAD_REPLY),
  v.transform((r): shared.ReplyInput => r.message !== undefined ? { message: r.message, ...(r.version !== undefined && { version: r.version }) } : { quest: r.quest! }),
)

export const vCiteChange: v.BaseSchema<unknown, NonNullable<shared.CiteInput["change"]>, v.BaseIssue<unknown>> = v.pipe(
  v.object({
    view: vMatch(/^[\w.-]{1,60}$/, shared.BAD_CITE),
    path: v.pipe(v.string(shared.BAD_CITE), v.minLength(1, shared.BAD_CITE), v.maxLength(400, shared.BAD_CITE)),
    line: vInt(1, 10_000_000, shared.BAD_CITE),
    to: v.optional(vInt(1, 10_000_000, shared.BAD_CITE)),
    side: v.picklist(["new", "old"] as const, shared.BAD_CITE),
  }, shared.BAD_CITE),
  v.check(c => c.to === undefined || c.to >= c.line, shared.BAD_CITE),
  v.transform((c): NonNullable<shared.CiteInput["change"]> => ({
    view: c.view, path: c.path, line: c.line, ...(c.to !== undefined && { to: c.to }), side: c.side,
  })),
)

const vCiteId = vMatch(REPLY_ID, shared.BAD_CITE)
const vCiteOf = v.pipe(v.unknown(), v.transform(x => { const r = v.safeParse(vInt(1, 1_000_000), x); return r.success ? r.output : undefined }))
const vCiteItem: v.BaseSchema<unknown, shared.CiteInput, v.BaseIssue<unknown>> = v.pipe(
  v.object({
    text: v.pipe(v.string(shared.BAD_CITE), v.maxLength(100_000, shared.BAD_CITE), v.check(s => s.trim().length > 0, shared.BAD_CITE)),
    note: v.optional(vText(5_000, "A citation comment is too long.")),
    message: v.optional(vCiteId),
    quest: v.optional(vCiteId),
    part: v.optional(vMatch(/^[a-z][a-z0-9:_-]{0,40}$/, shared.BAD_CITE)),
    task: v.optional(vCiteId),
    agent: v.optional(vMatch(/^[\w.:-]{1,120}$/, shared.BAD_CITE)),
    turn: v.optional(v.pipe(v.number(shared.BAD_CITE), v.integer(shared.BAD_CITE), v.minValue(0, shared.BAD_CITE))),
    change: v.optional(vCiteChange),
    of: v.optional(vCiteOf),
  }, shared.BAD_CITE),
  v.transform((r): shared.CiteInput => ({
    ...(r.message !== undefined && { message: r.message }),
    ...(r.quest !== undefined && { quest: r.quest }),
    ...(r.part !== undefined && { part: r.part }),
    ...(r.task !== undefined && { task: r.task }),
    ...(r.agent !== undefined && { agent: r.agent }),
    ...(r.turn !== undefined && { turn: r.turn }),
    ...(r.change !== undefined && { change: r.change }),
    text: r.text,
    ...(r.of !== undefined && { of: r.of }),
    ...(r.note !== undefined && { note: r.note }),
  })),
)
export const vCiteTargets: v.BaseSchema<unknown, shared.CiteInput[], v.BaseIssue<unknown>> = v.pipe(
  v.array(v.unknown(), shared.BAD_CITE),
  v.maxLength(MAX_CITES, "At most 10 passages can be cited in one message."),
  v.transform(items => items.map(item => parse(vCiteItem, item))),
)

const fnSchema = <T>(each: (x: unknown) => T) => v.pipe(v.unknown(), v.transform(each))

export const text = (x: unknown, max: number) => parse(vText(max), x)
export const match = (x: unknown, form: RegExp, why: string) => parse(vMatch(form, why), x)
export const id = (x: unknown) => parse(vId, x)
export const msgId = (x: unknown) => parse(vMsgId, x)
export const line = (x: unknown, max: number) => parse(vLine(max), x)
export const one = <const T extends string>(x: unknown, choices: readonly T[]) => parse(vOne(choices), x)
export const list = <T>(x: unknown, max: number, each: (item: unknown) => T) => parse(vList(max, fnSchema(each)), x)
export const flag = (x: unknown) => parse(vFlag, x)
export const num = (x: unknown, least: number, most: number) => parse(vNum(least, most), x)
export const opt = <T>(x: unknown, f: (x: unknown) => T) => x === undefined ? undefined : f(x)
export const model = (x: unknown) => parse(vModel, x)
export const tiers = <T>(x: unknown, each: (item: unknown) => T): Partial<Record<Tier, T>> => parse(vTiers(fnSchema(each)), x)
export const email = (x: unknown) => parse(vEmail, x)
// What belongs to a deleted project is not there until it is put back.
const there = <T>(doc: T | undefined, project: string | undefined) => inTrash(project) ? undefined : doc
export const workspace = (x: unknown) => there(get("project", id(x)), id(x)) ?? no("There is no such workspace.")
export const quest = (x: unknown) => { const q = get("quest", id(x)); return there(q, q?.project) ?? no("There is no such quest.") }
export const hero = (x: unknown) => { const l = get("leader", id(x)); return there(l, l?.project) ?? no("There is no such Leader.") }
export const replyTarget = (x: unknown): shared.ReplyInput => parse(vReplyTarget, x)
export const citeChange = (x: unknown): NonNullable<shared.CiteInput["change"]> => parse(vCiteChange, x)
export const citeTargets = (x: unknown): shared.CiteInput[] => parse(vCiteTargets, x)
