/** The words of "Take it back", for the page. Pure: no store, no page. No Git words, no file names. */
import type { Quest, UndoFound } from "./types.ts"

export type UndoPreviewRisk = {
  n?: number
  title: string
  reason: "builds" | "overlap" | "outside"
}

export type UndoPreview = {
  removes: readonly string[]
  stays: readonly { n: number; title: string }[]
  risks: readonly UndoPreviewRisk[]
  incomplete: boolean
}

export type UndoSection = {
  id: "lost" | "retained" | "risks" | "data"
  heading: string
  tone: "calm" | "you" | "bad"
  items: string[]
  note?: string
}

export type UndoView = {
  title: string
  lines: string[]
  /** What stands before the lines: what the owner should know before they answer. */
  warns: string[]
  /** Structured preview sections, present when `found.preview` is provided. */
  sections?: UndoSection[]
  yes?: string
  no?: string
  busy?: boolean
  repair?: string
  /** The button that asks for a quest to take this one out. */
  make?: string
}

/** Long names are cut, so that the question and both answers stay on a phone's screen. */
const NAME_MAX = 40
const NAMES_MAX = 5

const short = (s: string) => {
  const one = s.replace(/\s+/g, " ").trim()
  return one.length <= NAME_MAX ? one : `${one.slice(0, NAME_MAX - 1).trimEnd()}…`
}

/** "quest 15 (title), quest 16 (title) and 2 more"; empty when there is nobody to name. */
function questNames(list: UndoFound["newer"], unnamed = 0): string {
  const names = list.slice(0, NAMES_MAX).map(x => {
    const title = short(x.title)
    if (x.n !== undefined) return `quest ${x.n} (${title})`
    return title === "A change made outside of a quest" ? title.toLowerCase() : title
  })
  const more = unnamed + Math.max(0, list.length - NAMES_MAX)
  if (!names.length) return more ? `${more} more` : ""
  if (more) return `${names.join(", ")} and ${more} more`
  return names.length === 1 ? names[0]! : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`
}

const newerNames = (found: UndoFound) => questNames(found.newer, found.more)

/** The line under a question that can be answered with yes: who went live with it stays. */
function staysLine(mates: NonNullable<UndoFound["with"]>): string {
  const names = questNames(mates)
  return `${names.charAt(0).toUpperCase()}${names.slice(1)} went live together with it and ${mates.length === 1 ? "stays" : "stay"}.`
}

type FoundWithPreview = UndoFound & { preview?: UndoPreview }

function previewOf(found: UndoFound): UndoPreview | undefined {
  const p = (found as FoundWithPreview).preview
  if (!p || typeof p !== "object") return undefined
  return {
    removes: Array.isArray(p.removes) ? p.removes.filter((x): x is string => typeof x === "string" && x.trim().length > 0) : [],
    stays: Array.isArray(p.stays) ? p.stays : [],
    risks: Array.isArray(p.risks) ? p.risks : [],
    incomplete: Boolean(p.incomplete),
  }
}

const questKey = (x: { n?: number; title: string }) => x.n !== undefined ? `n:${x.n}` : `t:${x.title}`

function formatQuest(x: { n?: number; title: string }): string {
  const title = short(x.title)
  return x.n !== undefined ? `Quest ${x.n} (${title})` : title
}

function riskLine(r: UndoPreviewRisk): string {
  if (r.reason === "builds") return `${formatQuest(r)} builds on this quest and may stop working.`
  if (r.reason === "overlap") return `${formatQuest(r)} changed the same places and may not keep working.`
  if (r.n !== undefined) return `${formatQuest(r)} was changed outside of this quest flow and may stop working.`
  return r.title === "A change made outside of a quest"
    ? "A change made outside of a quest may stop working."
    : `A change made outside of a quest (${short(r.title)}) may stop working.`
}

function buildSections(found: UndoFound, preview: UndoPreview): UndoSection[] {
  const lostItems = preview.removes.map(s => s.replace(/\s+/g, " ").trim())
  const lost: UndoSection = {
    id: "lost",
    heading: "Behavior lost",
    tone: lostItems.length > 0 && found.can === "yes" ? "you" : "calm",
    items: lostItems,
    ...(lostItems.length === 0
      ? {
          note: preview.incomplete || found.can === "unknown"
            ? "Ichor could not list every visible behavior this quest changed."
            : found.can === "clash"
              ? "Taking it back is blocked, so nothing is removed. If removed later, what this quest changed would go out."
              : "What this quest changed goes out. No separate visible behavior was recorded.",
        }
      : preview.incomplete
        ? { note: "Other behaviors may also disappear because the check was incomplete." }
        : {}),
  }

  const mateNums = new Set((found.with ?? []).map(x => x.n))
  const retainedItems: string[] = [
    ...(found.with ?? []).map(x =>
      found.can !== "yes"
        ? `${formatQuest(x)} went live together with this quest and cannot be separated.`
        : `${formatQuest(x)} went live together with this quest and stays.`,
    ),
    ...preview.stays
      .filter(x => !mateNums.has(x.n))
      .map(x => `${formatQuest(x)} stays.`),
  ]
  const retained: UndoSection = {
    id: "retained",
    heading: "Work retained",
    tone: found.can !== "yes" && found.with?.length ? "you" : "calm",
    items: retainedItems,
    ...(found.with !== undefined && found.with.length === 0
      ? { note: "It went live together with other quests that could not be named here. They stay." }
      : retainedItems.length === 0
        ? {
            note: preview.incomplete || found.can === "unknown"
              ? "Ichor could not confirm which later quests would remain."
              : "No later quests or shared releases were listed as staying. Everything else stays.",
          }
        : found.can !== "yes" && found.with?.length
          ? { note: "Nothing was changed because this quest cannot be separated from the work above." }
          : {}),
  }

  const seenRisks = new Set<string>()
  const riskItems: string[] = []
  for (const r of preview.risks) {
    seenRisks.add(questKey(r))
    riskItems.push(riskLine(r))
  }
  for (const x of found.newer) {
    if (seenRisks.has(questKey(x))) continue
    seenRisks.add(questKey(x))
    riskItems.push(
      found.can === "clash"
        ? `${formatQuest(x)} changed the same places and may not keep working.`
        : `${formatQuest(x)} is built on it and may stop working.`,
    )
  }
  if (found.more) {
    riskItems.push(`${found.more} more later ${found.more === 1 ? "change is" : "changes are"} not named here and may stop working.`)
  }
  const hasOverlap = found.can === "clash" || preview.risks.some(r => r.reason === "overlap")
  const risks: UndoSection = {
    id: "risks",
    heading: "Possible breakage",
    tone: hasOverlap ? "bad" : preview.incomplete || found.can === "unknown" || riskItems.length > 0 ? "you" : "calm",
    items: riskItems,
    ...(preview.incomplete
      ? { note: "Some changes could not be checked, so other breakage is not ruled out." }
      : found.can === "unknown"
        ? { note: "Ichor does not know exactly what this quest changed, so possible breakage is not ruled out." }
        : riskItems.length === 0
          ? { note: "No dependent or overlapping work was found in what was checked. That does not rule out other effects." }
          : preview.risks.some(r => r.reason === "overlap")
            ? { note: "Overlapping work may stop working even if taking this back goes through." }
            : {}),
  }

  const dataItems: string[] = []
  if (found.data === "yes") {
    dataItems.push("This quest changed stored data. Taking it back does not reverse stored data, and the version before may not fit it.")
  } else if (found.data === "unsure") {
    dataItems.push("Ichor is not sure whether it changed stored data. Stored data is not reversed.")
  } else {
    dataItems.push("No stored data change was detected. Any stored data change would not be reversed.")
  }
  if (found.payments === "yes") dataItems.push("It touches payments. Payments already made stay.")
  else if (found.payments === "unsure") dataItems.push("Ichor is not sure whether it touches payments. Payments already made stay.")
  const dataSection: UndoSection = {
    id: "data",
    heading: "Irreversible stored changes",
    tone: found.data === "yes" || found.payments === "yes" ? "bad" : found.data === "unsure" || found.payments === "unsure" ? "you" : "calm",
    items: dataItems,
  }

  return [lost, retained, risks, dataSection]
}

function dataPaymentWarnings(found: UndoFound): string[] {
  const out: string[] = []
  if (found.data === "yes") out.push("This quest changed stored data. The version before may not fit it.")
  else if (found.data === "unsure") out.push("Ichor is not sure whether it changed stored data.")
  if (found.payments === "yes") out.push("It touches payments. Payments already made stay.")
  else if (found.payments === "unsure") out.push("Ichor is not sure whether it touches payments.")
  return out
}

function previewWarnings(found: UndoFound, preview: UndoPreview): string[] {
  const out: string[] = []
  if (preview.incomplete) out.push("Ichor could not check everything. Other changes may be affected.")
  const newerKeys = new Set(found.newer.map(questKey))
  const extraRisks = preview.risks.filter(r => !newerKeys.has(questKey(r)))
  if (extraRisks.length > 0) {
    const names = questNames(extraRisks)
    if (names) out.push(`Other work may stop working: ${names}.`)
  }
  return out
}

/** A quest that went live together with others and does not come out alone: who they are, why, and the way on. */
function trainView(found: UndoFound, mates: NonNullable<UndoFound["with"]>, made: number | undefined, warns: string[]): UndoView {
  const newer = found.can === "clash" ? newerNames(found) : ""
  const preview = previewOf(found)
  const allWarns = preview ? [...warns, ...previewWarnings(found, preview), ...dataPaymentWarnings(found)] : warns
  return {
    title: "It cannot be taken back by itself",
    lines: [
      `It went live together with ${questNames(mates) || "other quests"}.`,
      found.can === "clash"
        ? "Other work changed the same places, so it does not come out alone. Nothing was changed."
        : "Ichor does not know exactly which changes are its own, so it does not come out alone. Nothing was changed.",
      ...(newer ? [`Newer work in the same files: ${newer}.`] : []),
      made === undefined
        ? "A new quest can take it out and keep the others and all newer work."
        : `Quest ${made} takes it out and keeps the others. This one stays live until then.`,
    ],
    warns: allWarns,
    ...(preview && { sections: buildSections(found, preview) }),
    no: "Close",
    ...(made === undefined && { make: "Make a quest for it" }),
  }
}

function warnings(found: UndoFound): string[] {
  const out: string[] = []
  const names = newerNames(found)
  if (names) out.push(`Newer work is built on it: ${names}. It may stop working.`)
  out.push(...dataPaymentWarnings(found))
  return out
}

/** What the card says for the state the quest is in; nothing when nobody asked to take it back. */
export function undoView(q: Pick<Quest, "n" | "undo">, opts: { live?: boolean }): UndoView | undefined {
  const u = q.undo
  if (!u) return undefined
  const ask = `Take quest ${q.n} back?`
  const why = u.why ? [u.why] : []
  switch (u.state) {
    case "looking":
      return { title: ask, lines: ["Ichor looks at what was built since then."], warns: why, no: "Keep it live", busy: true }
    case "asks": {
      const found = u.found
      if (!found) return { title: ask, lines: why.length ? why : ["Ichor could not look. Nothing was changed."], warns: [], yes: "Look again", no: "Close" }
      const preview = previewOf(found)
      if (found.can !== "yes") {
        if (found.with) return trainView(found, found.with, u.made, why)
        const names = found.can === "clash" ? newerNames(found) : ""
        const line = found.can === "clash"
          ? `Newer work changed the same places${names ? `: ${names}` : ""}. Nothing was changed.`
          : "Ichor does not know exactly what this quest changed. Nothing was changed."
        const blockedWarns = preview ? [...why, ...previewWarnings(found, preview), ...dataPaymentWarnings(found)] : why
        return {
          title: "It cannot be taken back by itself",
          lines: [line],
          warns: blockedWarns,
          ...(preview && { sections: buildSections(found, preview) }),
          no: "Close",
        }
      }
      const warns = [...why, ...warnings(found), ...(preview ? previewWarnings(found, preview) : [])]
      return {
        title: ask,
        lines: [
          "What it changed goes out. Everything else stays.",
          ...(found.with?.length ? [staysLine(found.with)] : []),
          "Data that was changed does not come back with it.",
        ],
        warns,
        ...(preview && { sections: buildSections(found, preview) }),
        yes: warns.length ? "Take it back anyway" : "Take it back",
        no: "Keep it live",
      }
    }
    case "taking":
      return { title: `Taking quest ${q.n} back`, lines: ["It is being taken back."], warns: [], busy: true }
    case "taken":
      return {
        title: "Taken back",
        lines: [
          "It is not live any more.",
          ...(opts.live ? [u.bad ? "The live page has a problem now, so look at it." : u.seen ? "The version before runs again." : "The version before comes back now."] : []),
          "Data that was changed stays as it is.",
        ],
        warns: why,
        repair: "Have it repaired",
      }
    case "bringing":
      return { title: "Taken back", lines: ["Its work is brought back for the repair."], warns: why, busy: true }
  }
}
