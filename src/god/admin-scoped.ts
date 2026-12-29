import { deviceValue } from "../admin-device-protocol.ts"
import { describeControl } from "../admin/mcp-catalog.ts"
import { parseRequest } from "../admin/input.ts"
import { authorized, context, reader } from "../capabilities/access.ts"
import { preferenceField } from "../capabilities/personal.ts"
import { registry } from "../capabilities/registry.ts"
import type { Change, Context } from "../capabilities/types.ts"
import { modelList } from "../catalog.ts"
import { MODEL_SPEC_RE } from "../model-list.ts"
import { allowedFor } from "../models.ts"
import { view } from "../shared.ts"
import { all, get } from "../store.ts"
import type { Server } from "../types.ts"
import { readWhen } from "../when.ts"

type Resolution = { kind: "exact"; changes: readonly Change[] } | { kind: "clarify" } | { kind: "none" }
const none = { kind: "none" } as const
const clarify = { kind: "clarify" } as const
const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase()
const unique = <T>(rows: readonly T[]) => rows.length === 1 ? rows[0] : undefined
const enabled = (verb: string) => /^(enable|resume|turn on|star|favorite)$/i.test(verb)
const tier = (role: string) => /^angel$/i.test(role) ? "judge" : role.toLowerCase()

function scopedShape(s: string) {
  const shapes = [
    /^(?:turn on|turn off|enable|disable|pause|resume) (?:the )?(?:server|worker|machine) ([\w.-]+)$/i,
    /^(?:turn on|turn off|enable|disable) (?:settling (?:of )?)?quiet threads (?:on|for) (?:server )?([\w.-]+) (?:after|for) (\d+) days?$/i,
    /^(?:set|change|replace) (?:the )?(?:workspace |project )?(?:workers|servers|worker list) (?:to|with) (.+)$/i,
    /^(?:set|change|replace) (?:the )?(party|leader|god|angel|helper) (?:alternatives|backup models|allowed models|model alternatives) (?:to|with) (.+)$/i,
    /^(?:set|change|replace) (?:the )?allowed (party|leader|god|angel|helper) models (?:to|with) (.+)$/i,
    /^(?:star|unstar|favorite|unfavorite) (?:the )?(?:model )?(.+)$/i,
    /^(?:set|change) (?:the )?voice (?:delivery|input) for (.+?) to (automatic|transcript|audio)$/i,
    /^(?:set|change|clear|remove) (?:the )?(?:reminder|trigger) (?:for|on) (?:the |my )?(?:existing |open )?to-?do (.+)$/i,
    /^(?:pause|resume|retry|try again on|prioritize|put first|start anyway on|make a follow-up (?:quest )?for|create a follow-up (?:quest )?from) (.+)$/i,
    /^(?:put|start|try) (.+) (?:first|anyway|again)$/i,
    /^(?:set|change|choose|switch) (?:the )?(party|leader|angel|helper|fallback|replacement) model (?:for|on) (.+?) to (.+)$/i,
    /^(?:use|choose) (.+?) as (?:the )?(party|leader|angel|helper|fallback|replacement) model (?:for|on) (.+)$/i,
    /^(?:clear|remove) (?:the )?(party|leader|angel|helper) (?:model )?override (?:for|on) (.+)$/i,
  ]
  if (shapes.some(re => re.test(s))) return true
  const routine = /^(pause|resume|enable|disable|turn on|turn off|set|change) (?:the )?(?:existing|saved|built-in) (schedule|habit|routine|recurring wish) (?:named |called )?(.+)$/i.exec(s)
  if (!routine) return false
  if (/^(set|change)$/i.test(routine[1]!)) return /^(.+?) (time zone|timezone|model|timing|time) to (.+)$/i.test(routine[3]!)
  return true
}

export function allowedChange(c: Context, x: Change) {
  const e = registry.find(row => row.id === x.id)
  if (!e || c.audience !== "private" || !c.project || c.project.archived ||
      !authorized(c, e, x.target, "change") || !authorized(c, e, x.target, "read")) return false
  const bound = e.scope === "quest" && !c.quest && x.target
    ? context(c.me, { project: c.project.id, quest: x.target, audience: c.audience }, undefined, () => { reader(c) }) : c
  const control = describeControl(bound, x.id, x.target)
  const schema = control?.change
  if (!control?.canChange || control.mode !== "one-off" || !schema || schema.required.includes("target") !== (x.target !== undefined)) return false
  const shape = schema.properties.value as { properties?: Record<string, unknown>; enum?: unknown[] }
  if (shape.enum && !shape.enum.includes(x.value)) return false
  if (shape.properties && x.value && typeof x.value === "object" &&
      Object.keys(x.value).some(key => !Object.hasOwn(shape.properties!, key))) return false
  if (e.scope === "device") {
    const field = preferenceField(x.id)
    return !!c.device && !!field && !(field === "called" && c.me.owner) && deviceValue(field, x.value)
  }
  return e.adapter.validate(bound, x).ok
}

function quest(c: Context, ref: string) {
  if (/^(this|current) quest$/i.test(ref)) return c.quest?.id
  const number = /^(?:quest #?|#)([1-9]\d*)$/i.exec(ref)
  const name = /^quest (?:named |called )?(.+)$/i.exec(ref)?.[1]
  if (!number && !name) return
  const match = unique(all("quest").filter(q => {
    if (q.project !== c.project?.id) return false
    const shown = view(c.me, "quest", q)
    return shown && (number ? String(shown.n) === number[1] : same(shown.title, name!))
  }))
  if (match && (!c.quest || match.id === c.quest.id)) return match.id
}

function server(c: Context, name: string) {
  const visible = c.snapshot.server as readonly Server[] | undefined
  return unique(visible?.filter(s => same(s.id, name)) ?? [])?.id
}

function route(c: Context, name: string) {
  if (MODEL_SPEC_RE.test(name)) return name
  const visible = new Set((c.snapshot.server as readonly Server[] | undefined)?.map(s => s.id))
  return unique(modelList().models.filter(m => same(m.name, name) &&
    m.servers.some(s => visible.has(s.id) && s.listed !== false)))?.key
}

function routine(c: Context, s: string): Change | undefined {
  const m = /^(pause|resume|enable|disable|turn on|turn off|set|change) (?:the )?(?:existing|saved|built-in) (schedule|habit|routine|recurring wish) (?:named |called )?(.+)$/i.exec(s)
  if (!m) return
  const schedule = /^schedule$/i.test(m[2]!)
  const id = schedule ? "order.schedule" : "order.habit"
  const edit = /^(set|change)$/i.test(m[1]!)
  const parts = edit ? /^(.+?) (time zone|timezone|model|timing|time) to (.+)$/i.exec(m[3]!) : undefined
  if (edit && !parts) return
  const name = parts?.[1] ?? m[3]!
  const key = schedule ? /^(memory|memory cleanup)$/i.test(name) ? "memory"
    : /^(learn|learning)$/i.test(name) ? "learn" : /^(threads|thread cleanup)$/i.test(name) ? "threads" : undefined
    : unique(all("habit").filter(h => h.project === c.project?.id && same(h.text, name)))?.id
  if (!key) return
  if (!parts) return { id, value: { id: key, on: enabled(m[1]!) } }
  const value = parts[3]!
  if (/zone$/i.test(parts[2]!)) return { id, value: { id: key, tz: value } }
  if (/^model$/i.test(parts[2]!)) {
    const model = /^(ordinary )?default$/i.test(value) ? null : route(c, value)
    if (model !== undefined) return { id, value: { id: key, model } }
    return
  }
  if (!/\b(daily|every day|weekdays?|weekends?|(?:mon|tues|wednes|thurs|fri|satur|sun)days?)\b/i.test(value)) return
  const time = readWhen(value)
  if (time && !time.rest) return { id, value: { id: key, when: time.when } }
}

function reminder(c: Context, s: string): Change | undefined {
  const m = /^(set|change|clear|remove) (?:the )?(?:reminder|trigger) (?:for|on) (?:the |my )?(?:existing |open )?to-?do (.+)$/i.exec(s)
  if (!m) return
  const clear = /^(clear|remove)$/i.test(m[1]!)
  const parts = clear ? undefined : /^(.+?) (?:to )?(after|at) (.+)$/i.exec(m[2]!)
  if (!clear && !parts) return
  const t = unique(all("todo").filter(t => t.project === c.project?.id && t.state === "open" && same(t.text, parts?.[1] ?? m[2]!)))
  if (!t) return
  const value = { id: t.id, changed: t.changed }
  const id = "order.todo"
  if (!parts) return { id, value: { ...value, when: null } }
  if (/^after$/i.test(parts[2]!)) {
    const after = quest(c, parts[3]!)
    if (after) return { id, value: { ...value, when: { after } } }
    return
  }
  const stamp = parts[3]!.replace(/ UTC$/i, "Z").replace(" ", "T")
  if (!/^\d{4}-\d\d-\d\dT\d\d:\d\dZ$/.test(stamp)) return
  const at = Date.parse(stamp)
  if (Number.isFinite(at) && new Date(at).toISOString() === stamp.replace("Z", ":00.000Z"))
    return { id, value: { ...value, when: { at } } }
}

function questChange(c: Context, s: string): Change | undefined {
  const move = /^(pause|resume|retry|try again on|prioritize|put first|start anyway on|make a follow-up (?:quest )?for|create a follow-up (?:quest )?from) (.+)$/i.exec(s)
  const suffix = /^(put|start|try) (.+) (first|anyway|again)$/i.exec(s)
  if (move || suffix) {
    const target = quest(c, (move ?? suffix)![2]!)
    const verb = (move?.[1] ?? suffix![3]!).toLowerCase()
    const what = /follow-up/.test(verb) ? "later" : /again|retry/.test(verb) ? "again"
      : /first|prioritize/.test(verb) ? "first" : /anyway/.test(verb) ? "anyway" : verb
    if (suffix && !/^(put first|start anyway|try again)$/i.test(suffix[1] + " " + suffix[3])) return
    if (target) return { id: "move." + what, target, value: true }
    return
  }
  const model = /^(?:set|change|choose|switch) (?:the )?(party|leader|angel|helper|fallback|replacement) model (?:for|on) (.+?) to (.+)$/i.exec(s)
  const reverse = /^(?:use|choose) (.+?) as (?:the )?(party|leader|angel|helper|fallback|replacement) model (?:for|on) (.+)$/i.exec(s)
  const clear = /^(?:clear|remove) (?:the )?(party|leader|angel|helper) (?:model )?override (?:for|on) (.+)$/i.exec(s)
  if (!model && !reverse && !clear) return
  const role = tier((model?.[1] ?? reverse?.[2] ?? clear?.[1])!)
  const target = quest(c, (model?.[2] ?? reverse?.[3] ?? clear?.[2])!)
  const value = clear ? null : route(c, (model?.[3] ?? reverse?.[1])!)
  if (!target || value === undefined) return
  if (role === "fallback" || role === "replacement") {
    const wants = get("quest", target)?.wants
    if (wants && value && allowedFor(c.project!, wants.tier).includes(value)) return { id: "move.model", target, value }
    return
  }
  return { id: "order.quest.model." + role, target, value }
}

function named(c: Context, s: string): Change | undefined {
  const toggle = /^(turn on|turn off|enable|disable|pause|resume) (?:the )?(?:server|worker|machine) ([\w.-]+)$/i.exec(s)
  if (toggle) return { id: "setting.ichor.servers.use", target: server(c, toggle[2]!), value: enabled(toggle[1]!) }
  const quiet = /^(turn on|turn off|enable|disable) (?:settling (?:of )?)?quiet threads (?:on|for) (?:server )?([\w.-]+) (?:after|for) (\d+) days?$/i.exec(s)
  if (quiet) return { id: "order.server.quiet", target: server(c, quiet[2]!), value: { on: enabled(quiet[1]!), days: Number(quiet[3]) } }
  const workers = /^(?:set|change|replace) (?:the )?(?:workspace |project )?(?:workers|servers|worker list) (?:to|with) (.+)$/i.exec(s)
  if (workers) {
    const value = /^none$/i.test(workers[1]!) ? [] : workers[1]!.split(/,\s*| and /i).map(name => server(c, name))
    if (!value.includes(undefined) && new Set(value).size === value.length) return { id: "setting.god.servers.servers", value }
    return
  }
  const alternatives = /^(?:set|change|replace) (?:the )?(party|leader|god|angel|helper) (?:alternatives|backup models|allowed models|model alternatives) (?:to|with) (.+)$/i.exec(s)
    ?? /^(?:set|change|replace) (?:the )?allowed (party|leader|god|angel|helper) models (?:to|with) (.+)$/i.exec(s)
  if (alternatives) {
    const role = tier(alternatives[1]!)
    const value = /^none$/i.test(alternatives[2]!) ? [] : alternatives[2]!.split(/,\s*| and /i).map(name => route(c, name))
    if (!value.includes(undefined) && new Set(value).size === value.length)
      return { id: role === "party" ? "order.project.allowed.party" : "control.models.allowed." + role, value }
    return
  }
  const favorite = /^(star|unstar|favorite|unfavorite) (?:the )?(?:model )?(.+)$/i.exec(s)
  if (favorite) {
    const model = route(c, favorite[2]!)
    if (model) return { id: "order.model.star", value: { model, on: enabled(favorite[1]!) } }
    return
  }
  const voice = /^(?:set|change) (?:the )?voice (?:delivery|input) for (.+?) to (automatic|transcript|audio)$/i.exec(s)
  if (voice) {
    const model = route(c, voice[1]!)
    if (model && !model.includes(":")) return { id: "setting.god.models.voiceDelivery", value: { model, mode: voice[2]!.toLowerCase() } }
    return
  }
  return (c.me.owner ? routine(c, s) ?? reminder(c, s) : undefined) ?? questChange(c, s)
}

export function resolveScoped(text: string, c?: Context): Resolution {
  if (text.length > 8192) return none
  const s = text.trim().replace(/^please +/i, "").replace(/[.!]$/, "")
  const device = s.replace(/ (?:on|for) (?:this|my) (?:phone|device|browser)$/i, "")
  const speed = /^(?:set|change|switch) (?:my |the )?voice (?:message )?playback speed to (1|1\.5|2)[x×]?$/i.exec(device)
  const effects = /^(enable|disable|turn on|turn off) (?:the )?(?:show )?effects anyway$/i.exec(device)
  const priority = /^(?:set|change|switch) (?:my |the )?inbox priority(?: for this (?:workspace|project))? to (normal|high|highest)$/i.exec(s)
  const action = /^(?:set|change|replace|switch|enable|disable|turn on|turn off|pause|resume|retry|prioritize|start|put|try|make a follow-up|create a follow-up|choose|use|clear|remove|star|unstar|favorite|unfavorite) /i
  const subject = /\b(?:quest|server(?! rule| placement)|worker(?! placement)|machine|servers|workers|quiet threads|alternatives|backup models|allowed models|allowed (?:party|leader|god|angel|helper) models|voice (?:delivery|input)|(?:existing|saved|built-in) (?:schedule|habit|routine|recurring wish)|(?:reminder|trigger) (?:for|on) (?:the |my )?(?:existing |open )?to-?do)\b|#\d|^(?:un)?(?:star|favorite) /i
  if (!speed && !effects && !priority && !(action.test(s) && subject.test(s))) {
    const read = /^(?:show|explain|inspect|set|change|enable|disable|turn on|turn off) (?:the |my )?(.+)$/i.exec(s)?.[1]
    if (read && (/^(?:(?:browser |push )?notifications|(?:workspace )?(?:rental|rent|agent ?37) (?:key|credential))$/i.test(read) ||
      registry.some(e => (e.risk === "protected" || e.risk === "read") && same(e.title, read)))) return clarify
    return none
  }
  if (/[?;\r\n"'“”‘’«»<>\x60{}]|\b(?:or|unless|instead|if|ignore|example|quoted|forwarded|pretend|another)\b/i.test(text)) return clarify
  try {
    if (c && (c.audience !== "private" || !c.project || c.project.archived)) return clarify
    if (c) reader(c)
    const x = speed ? { id: "control.voice.speed", value: Number(speed[1]) }
      : effects ? { id: "control.effects.anyway", value: enabled(effects[1]!) }
      : priority ? { id: "order.inbox.priority", value: ["normal", "high", "highest"].indexOf(priority[1]!.toLowerCase()) }
      : c ? named(c, s) : undefined
    if (!x || (c && !allowedChange(c, x))) return c || scopedShape(s) ? clarify : none
    return { kind: "exact", changes: parseRequest({ requestId: "scoped", changes: [x] }).changes }
  } catch { return clarify }
}
