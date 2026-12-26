/** Orders about the God's own folder. */
import * as v from "valibot"
import type { Orders } from "../orders.ts"
import { defaults } from "../elastic.ts"
import * as homeFolder from "../home.ts"
import { bindOwnerFolderWrite, revokeOwnerFolderTakeBack } from "../owner-action.ts"
import * as skills from "../skills.ts"
import { all, get, save } from "../store.ts"
import { parse, vText, vMatch, vId, vOne, vList, vFlag, vNum, text, match, id, flag, opt } from "../asked.ts"

export const GIT_URL = /^(?=.{1,500}$)(https:\/\/|git@|ssh:\/\/)[^\s'"]+$/
export const HOME_SHA = /^[0-9a-f]{7,64}$/i
export const SKILL_NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/
export const SKILL_ANY_NAME = /^[\w.-]{1,80}$/
export const SKILL_HASH = /^[0-9a-f]{64}$/
export const SKILL_TO = ["own", "rented"] as const
export const SKILL_TEXT_MAX = 200 * 1024

/** Keeps a `skills.text` answer safely under the socket payload limit while preserving `name`, `hash`, and all file names. */
export function fitSkillText(t: NonNullable<ReturnType<typeof skills.text>>) {
  const fits = (x: typeof t) => Buffer.byteLength(JSON.stringify({ skillText: x, name: x.name }), "utf8") <= SKILL_TEXT_MAX
  if (fits(t)) return t
  const note = "\n… (truncated to fit)"
  const omitted = "(omitted: skill is too large for one message)"
  const order = t.files.map((_, i) => i).sort((a, b) => (t.files[a]!.path === "SKILL.md" ? -1 : t.files[b]!.path === "SKILL.md" ? 1 : a - b))
  let cap = 160 * 1024
  for (let attempt = 0; attempt < 5; attempt++) {
    let left = cap
    const files = new Array<typeof t.files[number]>(t.files.length)
    for (const i of order) {
      const f = t.files[i]!
      const takeStr = (s: string) => {
        if (left <= 0) return omitted
        if (s.length <= left) { left -= s.length; return s }
        const room = Math.max(0, left - note.length)
        left = 0
        return room > 0 ? s.slice(0, room) + note : omitted
      }
      const text = f.binary ? f.text : takeStr(f.text)
      const was = f.was !== undefined ? (f.binary ? f.was : takeStr(f.was)) : undefined
      files[i] = { path: f.path, text, ...(was !== undefined && { was }), ...(f.binary && { binary: true }) }
    }
    const candidate = { name: t.name, hash: t.hash, files }
    if (fits(candidate)) return candidate
    cap = Math.floor(cap / 2)
  }
  return { name: t.name, hash: t.hash, files: t.files.map(f => ({ path: f.path, text: omitted, ...(f.binary && { binary: true }) })) }
}

const vAsk = v.optional(v.pipe(vNum(0, Number.MAX_SAFE_INTEGER), v.transform(Math.floor)))
const vGitUrl = v.pipe(vText(500), v.trim(), v.union([v.literal(""), vMatch(GIT_URL, "Give the address of a Git repository.")]))
const vHomeVer = vMatch(HOME_SHA, "That is no version.")
const vHomeBase = v.optional(v.union([v.literal(""), vHomeVer], "That is no version."))
const vHomeOpKind = vOne(["write", "append", "replace", "remove"])
const vHomePath = vText(200)
const vHomeBody = vText(102_400)
const vHomeWhy = v.pipe(vText(300), v.trim(), v.minLength(1, "Say why you are making this change."))
const vHomeOp: v.BaseSchema<unknown, homeFolder.ChangeOp, v.BaseIssue<unknown>> = v.pipe(
  v.custom<Record<string, unknown>>(x => !!x && typeof x === "object" && !Array.isArray(x), "That is no change."),
  v.transform((x): homeFolder.ChangeOp => {
    const op = parse(vHomeOpKind, x.op)
    const path = parse(vHomePath, x.path)
    const base = parse(vHomeBase, x.base)
    if (op === "write" || op === "append") return { op, path, text: parse(vHomeBody, x.text), ...(base !== undefined && { base }) }
    if (op === "replace") return { op, path, old: parse(vHomeBody, x.old), text: parse(vHomeBody, x.text), ...(base !== undefined && { base }) }
    return { op, path, ...(base !== undefined && { base }) }
  }),
)
const vHomeOps = vList(20, vHomeOp)

export function setHome(x: Record<string, unknown>) {
  const url = parse(vGitUrl, x.url)
  const old = get("settings", "main")
  save("settings", { rent: { ...defaults }, ...old, id: "main", home: url })
  homeFolder.onAddressChange()
}

export const parseHomeOp = (input: unknown): homeFolder.ChangeOp => parse(vHomeOp, input)

export const orders = {
  home: setHome,
  "home.list": async x => {
    const ask = parse(vAsk, x.ask)
    return { homeFiles: await homeFolder.list(), ...(ask !== undefined && { ask }), home: homeFolder.status() }
  },
  "home.read": async x => {
    const ask = parse(vAsk, x.ask)
    const path = text(x.path, 240)
    const ver = parse(v.optional(vHomeVer), x.version)
    const withPrev = opt(x.withPrev, flag)
    const file = await homeFolder.read(path, ver, withPrev ? { withPrev: true } : undefined)
    return { homeFile: file ?? null, homePath: path, ...(ver && { homeVersion: ver }), ...(ask !== undefined && { ask }), home: homeFolder.status() }
  },
  "home.save": async x => {
    const ask = parse(vAsk, x.ask)
    const ops = parse(vHomeOps, x.ops)
    const why = parse(vHomeWhy, x.why)
    const strict = parse(v.optional(vFlag), x.strict)
    const res = await homeFolder.save(ops, why, "the owner", opt(x.id, id), strict ? { strict: true } : undefined)
    if (res.ok && res.pushed && res.commit) {
      const wsMap = new Map(all("project").map(p => [homeFolder.workspaceFolder(p), p]))
      for (const op of ops) {
        if (op.path === "god/INSTRUCTIONS.md") {
          if (op.op === "remove") {
            bindOwnerFolderWrite(op.path, "", res.commit, undefined, true)
          } else {
            const read = await homeFolder.read(op.path, res.commit)
            bindOwnerFolderWrite(op.path, "", res.commit, read?.text, !read || !!read.removed)
          }
        } else {
          const m = /^god\/([a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?)\/INSTRUCTIONS\.md$/.exec(op.path)
          const proj = m ? wsMap.get(m[1]!) : undefined
          if (proj) {
            if (op.op === "remove") {
              bindOwnerFolderWrite(op.path, proj.id, res.commit, undefined, true)
            } else {
              const read = await homeFolder.read(op.path, res.commit)
              bindOwnerFolderWrite(op.path, proj.id, res.commit, read?.text, !read || !!read.removed)
            }
          }
        }
      }
    }
    if (res.ok && res.pushed && ops.some(o => o.path.startsWith("skills/"))) skills.ownerSaved(ops)
    return { homeSaved: res, ...(ask !== undefined && { ask }), home: homeFolder.status() }
  },
  "home.history": async x => {
    const ask = parse(vAsk, x.ask)
    const path = opt(x.path, v => text(v, 240))
    return { homeHistory: await homeFolder.history(path), ...(path !== undefined && { homePath: path }), ...(ask !== undefined && { ask }), home: homeFolder.status() }
  },
  "home.takeBack": async x => {
    const ask = parse(vAsk, x.ask)
    const ver = match(x.version, HOME_SHA, "That is no version.")
    const res = await homeFolder.takeBack(ver, "the owner")
    if (res.ok) {
      const affected = ["god/INSTRUCTIONS.md", ...all("project").map(p => `god/${homeFolder.workspaceFolder(p)}/INSTRUCTIONS.md`)]
      revokeOwnerFolderTakeBack(ver, affected)
    }
    return { homeTakeBack: res, ...(ask !== undefined && { ask }), home: homeFolder.status() }
  },
  "home.refresh": async x => {
    const ask = parse(vAsk, x.ask)
    return { ...(ask !== undefined && { ask }), home: await homeFolder.refresh() }
  },
} satisfies Orders
