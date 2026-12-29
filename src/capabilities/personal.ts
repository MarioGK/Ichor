import { savedDevice, savedEffects, savedPush, savedSpeed, SPEEDS, strengths, type Device, type PushPrefs, type PlaybackSpeed } from "../device-preferences.ts"
import { addressOf } from "../setting-metadata.ts"
import { get } from "../store.ts"
import { spelling } from "../voice-vocabulary.ts"
import { fold } from "../words.ts"
import { settingSource } from "./settings.generated.ts"
import type { Adapter, Context, Entry, Exclusion, Observation, Source } from "./types.ts"

type Preferences = Device & PushPrefs & {
  strength: typeof strengths[number]
  sound: boolean
  volume: number
  anyway: boolean
  speed: PlaybackSpeed
}
type Field = keyof Preferences
export type DeviceIntent = {
  [K in Field]: { kind: "device"; field: K; value: Preferences[K]; requires: "verified-origin-acknowledgement" }
}[Field]

type Reading = {
  deviceStorage?: string | null
  effects?: string | null
  speed?: string | null
  push?: Partial<PushPrefs>
  subscribed?: boolean
  reducedMotion?: boolean
  soundEligible?: boolean
}
type Evidence = {
  user: string
  session: string
  origin: string
  at: number
  saved: Partial<Preferences>
  subscribed?: boolean
  reducedMotion?: boolean
  soundEligible?: boolean
}
// Only the trusted transport may bind a verified reply to the originating turn.
// JSON, a device name, and even a copy of a different turn's snapshot cannot certify it.
const readings = new WeakMap<Context, Evidence>()
export function bindVerifiedPreferences(context: Context, reply: Reading) {
  if (context.audience !== "private" || !context.device || !reply ||
    Object.keys(reply).some(k => !["deviceStorage", "effects", "speed", "push", "subscribed", "reducedMotion", "soundEligible"].includes(k))) return
  const effects = savedEffects(reply.effects)
  const speed = savedSpeed(reply.speed)
  readings.set(context, {
    user: context.me.id, session: context.me.session, origin: context.device, at: context.now,
    saved: { ...savedDevice(reply.deviceStorage), ...effects, ...savedPush(reply.push), speed },
    subscribed: reply.subscribed, reducedMotion: reply.reducedMotion, soundEligible: reply.soundEligible,
  })
}
function verified(c: Context) {
  const r = readings.get(c)
  return r && r.origin === c.device && r.user === c.me.id && r.session === c.me.session &&
    c.audience === "private" && r.at === c.now ? r : undefined
}

const deviceFields = new Map<string, Field>()
export const preferenceField = (id: string) => deviceFields.get(id)
/** The registry groups both local scopes under device so neither can be applied server-side. */
export function preferenceScope(entry: Entry) {
  if (entry.scope === "personal") return "account"
  if (entry.scope !== "device") return entry.scope
  return entry.sources.some(s => s.kind === "setting" && s.tab === "notifications") ? "device" : "browser"
}

const yesNo = [true, false]
const values: Record<Field, readonly unknown[]> = {
  enter: ["send", "line"], read: ["usual", "large", "largest"], strength: strengths,
  sound: yesNo, volume: [], anyway: yesNo, speed: SPEEDS,
  needs: yesNo, live: yesNo, called: yesNo, quiet: yesNo, from: [], to: [],
}
function valid(field: Field, value: unknown) {
  if (field === "volume") return typeof value === "number" && Number.isInteger(value) && value >= 0 && value <= 100
  if (field === "from" || field === "to") return typeof value === "string" && savedPush({ [field]: value })[field] === value
  return values[field].includes(value)
}
const unknown = (why: string, link: string): Observation => ({
  freshness: "unknown", unknown: why + " Open " + link + " to check.", evidence: [],
})
function observed(current: unknown, evidence: string, effective = current): Observation {
  return { current, effective, evidence: [evidence], freshness: "fresh" }
}
function deviceValue(field: Field, r: Evidence, link: string, proposed?: unknown): Observation {
  const value = proposed ?? r.saved[field]
  if (!valid(field, value)) return unknown("No valid saved preference on this device.", link)
  const source = proposed === undefined ? "Verified originating device." : "Preview only. The originating device must confirm the save."
  if (field === "volume" && r.saved.sound === false) return observed(value, source + " Sounds are off.", 0)
  if (field === "strength" && value !== "none" && r.saved.anyway !== true) {
    if (r.reducedMotion === true && r.saved.anyway === false) return observed(value, source + " Reduced motion is active.", "none")
    if (r.reducedMotion !== false) return { ...unknown("Motion override or system preference is unknown.", link), current: value, evidence: [source] }
  }
  if ((field === "from" || field === "to") && r.saved.quiet !== true) {
    if (r.saved.quiet === false) return observed(value, source + " Quiet hours are off.", "inactive")
    return { ...unknown("Quiet hours status is unknown.", link), current: value, evidence: [source] }
  }
  if (field === "sound" && value === true) {
    if (r.saved.volume === 0) return observed(value, source + " Loudness is zero.", false)
    if (proposed !== undefined || typeof r.soundEligible !== "boolean")
      return { ...unknown("Playback needs a visible page and a user gesture.", link), current: value, evidence: [source] }
    return observed(value, source + " Playback eligibility on this page.", r.soundEligible)
  }
  return observed(value, source)
}

type Definition = {
  field?: Field
  title?: string
  description?: string
  link?: string
  sources?: Source[]
  choices?: Entry["choices"]
  scope?: Entry["scope"]
  owner?: boolean
  protected?: boolean
  extra?: string
}
const control = (id: string): Source => ({ kind: "control", id })
function entry(key: string, options: Definition = {}): Entry {
  const [tab, item] = key.split(".")
  const meta = options.title ? undefined : settingSource("ichor", tab!, item!)
  const { field } = options
  const priority = key === "inbox.priority"
  const voice = key === "voice.words"
  const id = meta ? "setting.ichor." + key : priority ? "order.inbox.priority" : "control." + key
  if (field) deviceFields.set(id, field)
  const link = options.link ?? "#" + addressOf("ichor", undefined, tab, item)
  const owner = options.owner || meta?.who === "owner"
  const scope = options.scope ?? (field || tab === "notifications" ? "device" : tab === "you" ? "personal" : "global")
  const choices = priority ? ["Normal", "High", "Highest"].map((label, value) => ({ label, value }))
    : field ? values[field].map(value => ({ value, label: typeof value === "boolean" ? value ? "On" : "Off" : String(value) })) : []
  const local = scope === "device" && tab !== "notifications" ? "Only this browser profile." : undefined
  const consequences = [!voice && meta?.help, options.extra, local, field && "Requires verified acknowledgement from the originating device."].filter((s): s is string => !!s)
  const sources: Source[] = meta ? [{ kind: "setting", place: "ichor", tab: meta.tab, item: meta.item! }] : []
  sources.push(...(options.sources ?? (meta ? [] : [control(key)])))
  function allowed(c: Context) {
    return c.audience === "private" && (!owner || c.me.owner) && !(field === "called" && c.me.owner)
  }
  function inspect(c: Context, target?: string): Observation {
    if (!allowed(c) || target !== undefined) return unknown("Private inspection unavailable.", link)
    if (scope === "device") {
      const r = verified(c)
      if (!r && field === "speed") return unknown("No verified playback speed. Check the speed button on a voice message. Related sound settings are available.", link)
      if (!r) return unknown("No verified evidence from the originating device.", link)
      if (key === "notifications.on" && typeof r.subscribed === "boolean") return observed(r.subscribed, "Browser and server subscription check.")
      if (tab === "notifications" && r.subscribed !== true) return unknown("No confirmed subscription.", link)
      if (field) return deviceValue(field, r, link)
    }
    if (key === "you.account") return observed(c.me.owner ? "Owner" : "Signed in", "Authenticated session.")
    if (priority && c.project) {
      const user = c.snapshot.user as { id?: string; inboxPriority?: Record<string, unknown> } | undefined
      if (user?.id === c.me.id && user.inboxPriority) {
        const map = user.inboxPriority
        if (!Object.hasOwn(map, c.project.id)) return { effective: 0, freshness: "fresh", evidence: ["No saved rank for this project. Normal applies."] }
        const rank = map[c.project.id]
        if (rank === 1 || rank === 2) return observed(rank, "Your saved Inbox priority for this project.")
      }
    }
    if (key === "about.version" && typeof c.snapshot.version === "string" && /^[a-f0-9]{7,64}$/i.test(c.snapshot.version))
      return observed(c.snapshot.version.slice(0, 9), "Running version.")
    if (key === "about.data" && (c.snapshot.store === "terrascale" || c.snapshot.store === "memory"))
      return observed(c.snapshot.store, "Server storage status.")
    if (voice && c.snapshot.speech === true) {
      const count = c.snapshot.wordCount ?? 0
      if (typeof count === "number" && Number.isInteger(count) && count >= 0 && count <= 200)
        return observed(count, "Number of custom dictation words.")
    }
    return unknown("No verified reading.", link)
  }
  const adapter: Adapter = {
    intent: { kind: field ? "device" : priority || voice ? "personal" : options.protected ? "protected-ui" : "inspect" },
    inspect,
    validate(c, change) {
      if (!allowed(c) || !change || change.id !== id || !Object.hasOwn(change, "value") ||
        Object.keys(change).some(k => k !== "id" && k !== "value" && !(k === "target" && change.target === undefined)))
        return { ok: false, reason: "Use your private conversation and its current scope." }
      if (priority && c.project && choices.some(x => x.value === change.value)) return { ok: true }
      if (voice && c.me.owner && !c.me.trying && c.project && !c.project.archived &&
          c.snapshot.speech === true && spelling(change.value)) {
        const words = get("settings", "main")?.words ?? []
        const key = fold(change.value)
        if (words.length >= 200) return { ok: false, reason: "Voice has reached its limit of 200 words." }
        if (words.some(w => fold(w.word) === key || w.heard.some(h => fold(h) === key)))
          return { ok: false, reason: "That spelling is already in Voice. Review it there." }
        return { ok: true }
      }
      if (field && valid(field, change.value)) {
        const r = verified(c)
        if (r && (tab !== "notifications" || r.subscribed === true)) return { ok: true }
        return { ok: false, reason: "Check the originating device at " + link }
      }
      return { ok: false, reason: "Check the available choices at " + link }
    },
    simulate(c, change) {
      const before = inspect(c, change.target), result = adapter.validate(c, change)
      const after = !result.ok ? before : field ? deviceValue(field, verified(c)!, link, change.value)
        : voice ? observed(Number(before.current) + 1, "One new spelling for dictation.")
        : observed(change.value, "Preview of your private Inbox order.")
      return { id, before, after, consequences, conflicts: result.ok ? [] : [result.reason], eligible: result.ok }
    },
  }
  return {
    id, sources, title: options.title ?? meta!.name, description: options.description ?? meta!.what,
    aliases: meta ? [meta.tabName, ...(meta.words?.split(" ") ?? [])] : [key],
    consequences, choices: options.choices ?? choices, link, scope, audience: owner ? "owner" : scope === "global" ? "all" : "own",
    risk: options.protected ? "protected" : voice ? "consequential" : field || priority ? "low" : "read",
    reversibility: field || priority || voice ? "manual" : "none", policyEligible: false, adapter,
  }
}

export const entries: Entry[] = [
  entry("you.enter", { field: "enter" }),
  entry("you.godCaptionStyle", {
    protected: true, sources: [{ kind: "order", name: "god.captionStyle" }],
    choices: [{ value: "fold", label: "Fold into header" }, { value: "flag", label: "Side flag" }],
    extra: "Fold into header is the default. Change this in Your account.",
  }),
  entry("you.account"),
  entry("you.out", { protected: true, extra: "Use the signed-in account form to end all sessions." }),
  entry("you.data", { protected: true, extra: "Download the private archive directly in your browser." }),
  entry("notifications.on", { protected: true, extra: "Browser permission and a matching subscription are required." }),
  entry("notifications.needs", { field: "needs" }),
  entry("notifications.live", { field: "live", extra: "Members receive delivery alerts for their own wishes." }),
  entry("notifications.called", { field: "called", extra: "Shown to non-owners with notifications enabled." }),
  entry("notifications.quiet", { field: "quiet" }),
  entry("notifications.from", { field: "from", extra: "Use HH:MM. Applies only during enabled quiet hours." }),
  entry("notifications.to", { field: "to", extra: "Use HH:MM. Applies only during enabled quiet hours." }),
  entry("notifications.test", { protected: true, extra: "Send a real test only from the subscribed browser." }),
  entry("look.read", { field: "read" }),
  entry("look.strength", { field: "strength", extra: "Reduced motion may suppress animation in this browser." }),
  entry("look.sound", { field: "sound", extra: "A visible page, a gesture and positive loudness are needed for playback.",
    sources: [control("effects.sound")] }),
  entry("look.volume", { field: "volume", extra: "Choose a whole number from 0 to 100 in this browser." }),
  entry("look.all", { scope: "device", protected: true, extra: "Play the samples locally on the Effects page." }),
  entry("effects.anyway", { field: "anyway", title: "Show effects anyway", link: "#settings/look/motion",
    description: "Override reduced motion in this browser.", extra: "Turn off to follow your device again." }),
  entry("voice.speed", { field: "speed", title: "Voice message playback speed", link: "#settings/look",
    description: "Choose 1×, 1.5× or 2× on a voice message.", extra: "The player remembers the speed for this browser." }),
  entry("voice.words", { extra: "Add one spelling to your dictation across all Gods. Existing words stay unchanged. Edit or remove it in Voice.",
    sources: [{ kind: "order", name: "word" }, { kind: "order", name: "word.add" }, control("dictation.remember")] }),
  entry("about.version", { link: "#menu" }),
  entry("about.data", { link: "#menu" }),
  entry("about.keys", { link: "#servers", protected: true, extra: "Expand Usage & connections in Servers. Secret values stay on the server.", sources: [control("servers.serviceKeys")] }),
  entry("inbox.priority", { scope: "personal", owner: true, title: "Project priorities", link: "#inbox",
    description: "Rank this project in your private Inbox across devices.", extra: "Normal removes the saved rank. Scheduling is unchanged.",
    sources: [{ kind: "order", name: "inbox.priority" }, control("inbox.priority")] }),
]

/** A proposal carries no address, endpoint, session, or ability to execute. */
export function deviceIntent(c: Context, change: Parameters<Adapter["validate"]>[1]): DeviceIntent | undefined {
  const field = deviceFields.get(change.id)
  const entry = entries.find(e => e.id === change.id)
  if (!field || !entry?.adapter.validate(c, change).ok) return
  // validate checks the value against this specific field.
  return { kind: "device", field, value: change.value, requires: "verified-origin-acknowledgement" } as DeviceIntent
}

export const exclusions: Exclusion[] = [
  { source: { kind: "order", name: "look" }, kind: "internal", reason: "Viewing a chat advances the signed-in reader’s timestamp. A command cannot establish that they read it." },
  { source: { kind: "order", name: "push.look" }, kind: "internal", reason: "Visibility heartbeats suppress duplicate alerts and require the browser’s private push endpoint." },
  { source: { kind: "order", name: "words" }, kind: "protected-ui", reason: "Bulk replacement can erase the owner’s entire vocabulary. Review individual changes in Voice." },
  { source: { kind: "order", name: "word.gone" }, kind: "protected-ui", reason: "Removing an owner’s spelling and all its corrections requires deliberate selection in Voice." },
  { source: control("dictation.refused"), kind: "protected-ui", reason: "Dismiss a correction beside the draft. Its private word pair stays in this browser." },
  { source: control("effects.offered"), kind: "internal", reason: "The browser records that the one-time sound invitation appeared, even if unanswered." },
  { source: control("effects.preview"), kind: "protected-ui", reason: "Preview audio requires a local gesture to unlock playback." },
  { source: control("notifications.permission"), kind: "protected-ui", reason: "Only the browser or operating system can grant or revoke notification permission." },
  { source: control("notifications.timezone"), kind: "internal", reason: "Quiet hours use the subscribing device’s time zone, detected automatically." },
  { source: { kind: "order", name: "inbox.snooze" }, kind: "protected-ui", reason: "Set or clear a private reminder on the open Inbox question you can answer." },
  { source: control("inbox.project"), kind: "protected-ui", reason: "The Inbox project filter is a browser-local navigation choice tied to the signed-in reader and currently accessible projects." },
  { source: control("teach.try.god"), kind: "protected-ui", reason: "Choose an accessible God in the model trial. This browser remembers that selection for the next trial." },
  { source: control("plan.scope"), kind: "protected-ui", reason: "Plan first remembers the selected projects per person and draft. Changing the draft scope needs the private planning screen." },
  { source: control("changes.layout"), kind: "protected-ui", reason: "Select split, unified or automatic layout in a file comparison. The available width controls split view." },
  { source: control("changes.wrap"), kind: "protected-ui", reason: "Line wrapping is local to the browser’s file comparison viewer." },
  { source: control("changes.hideGenerated"), kind: "protected-ui", reason: "Show or hide generated files in the local comparison without changing the reviewed patch." },
]
