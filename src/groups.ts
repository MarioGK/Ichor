/**
 * Each quest has its own group of threads in T3 Code, over all servers: Leader, builders, checks and the Angel.
 * T3 Code's command line has no groups and Ichor takes no key for it, but every agent has T3 Code's own tool for its
 * own thread. So the first line of its message asks for that. A thread in another group is left there by T3 Code itself.
 */
import { createHash } from "node:crypto"
import { all } from "./store.ts"
import type { Project, Quest } from "./types.ts"
import { chooseFor } from "./web/game/sigil/catalogue.ts"
import type { SubjectId } from "./web/game/sigil/quest.ts"

/** The names of lucide.dev for the subjects of the quest pictures. */
const ICONS: Record<SubjectId, string> = {
  map: "map", voice: "mic", key: "key-round", lens: "search", scroll: "scroll-text", gate: "door-open", bell: "bell", mirror: "refresh-cw", crown: "crown", anvil: "anvil",
  slate: "smartphone", eye: "eye", chain: "link", vault: "folder", hourglass: "hourglass", blade: "sword", server: "server", mask: "venetian-mask", chronicle: "archive", banner: "image",
  wheel: "repeat", quill: "feather", tray: "inbox", canvas: "palette", thread: "messages-square", dial: "sliders-horizontal", crucible: "flask-round", tally: "list-checks", seal: "stamp", grid: "layout-grid",
  window: "app-window", book: "book-open", tag: "tag", chime: "list-music", prism: "contrast", film: "film", lock: "lock", wall: "brick-wall", beacon: "activity", anchor: "anchor",
  bolt: "zap", wing: "rocket", bridge: "webhook", dock: "container", scale: "scale", hand: "hand", coin: "coins", heart: "heart", panel: "panel-right", tab: "folder-open",
  card: "square", cursor: "mouse-pointer", sign: "signpost", ear: "ear", horn: "megaphone", drum: "drum", mute: "volume-x", wave: "audio-lines", frame: "crop", helm: "shield",
  cloak: "eye-off", pendulum: "timer", calendar: "calendar", relay: "arrow-left-right", arrow: "keyboard", turbine: "fan", comet: "radio", spark: "sparkles", jar: "cookie", shelf: "library",
  crate: "package", crystal: "braces", ledger: "notebook-text", bucket: "cylinder", flask: "flask-conical", tower: "cloud", pipe: "workflow", antenna: "radio-tower", compass: "compass", road: "route",
  port: "plug", funnel: "funnel", rail: "train-track", target: "target", plumb: "ruler", lantern: "lightbulb", oracle: "sparkle", ring: "users", flag: "flag", podium: "medal",
  badge: "badge-check", purse: "wallet", receipt: "receipt", gem: "gem", deed: "file-text", bar: "piggy-bank", dice: "dices", pawn: "gamepad-2", trophy: "trophy", owl: "graduation-cap",
  maze: "puzzle", kite: "wind", harp: "guitar", deck: "layers", roof: "house", bed: "bed", bowl: "utensils", leaf: "leaf", drop: "droplet", sun: "sun", pill: "pill",
}
/** What a title says plainly goes first. Words are matched from their beginning. */
const WORDS: [RegExp, string][] = [
  [/\b(urgent|dringend|urgente)/i, "siren"], [/\b(quota|limit|credit|money|cost|price|billing)/i, "coins"], [/\b(estimate|eta\b|how long|time left)/i, "hourglass"],
  [/\b(schedule|routine|calendar|every day|nightly)/i, "calendar-clock"], [/\b(cite|quote|quotation|reply|replies|passage)/i, "quote"], [/\b(icon|sigil|symbol|logo)/i, "shapes"],
  [/\b(picture|image|photo|draw|video)/i, "palette"], [/\b(fast|faster|speed|quick|slow|seconds)/i, "zap"], [/\b(cut|cuts|split|splits|too big|smaller)\b/i, "scissors"],
  [/\b(count|counts|number|numbers|statistic|score)/i, "hash"], [/\b(customer|client|user test|shop)/i, "store"], [/\b(tavern|chat|talk|message)/i, "messages-square"],
  [/\b(skill|learn|lesson|memory)/i, "graduation-cap"], [/\b(question|asks?|answer)/i, "circle-question-mark"], [/\b(to-?do|checklist|list of)/i, "list-checks"], [/\b(model|models|choose|choice)\b/i, "sliders-horizontal"],
  [/\b(stuck|stands still|stand still|stall|repair|broken|bug|fix|fault|error)/i, "wrench"], [/\b(server|servers|machine|fleet|beta|gamma|delta)\b/i, "server"], [/\b(phone|iphone|android|mobile|touch)/i, "smartphone"],
  [/\b(inside|everything|transparen|overview|glance)/i, "eye"], [/\b(member|people|person|guest|team|invite|room)/i, "users"], [/\b(key|login|sign[ -]?in|password|token|access)/i, "key-round"], [/\b(test|check|proof|prove|review|angel|judge)/i, "badge-check"],
  [/\b(search|find)/i, "search"], [/\b(file|files|folder|attach|upload|document)/i, "folder"], [/\b(notif|push|alert|remind)/i, "bell"], [/\b(sound|voice|music|audio|speak)/i, "audio-lines"], [/\b(map|atlas|page|board|menu|design|look)/i, "layout-grid"],
]
/** Ordered so that quests beside each other look different. */
const COLORS = ["red", "sky", "amber", "violet", "emerald", "pink", "blue", "orange", "teal", "purple", "lime", "rose", "cyan", "yellow", "indigo", "green", "fuchsia"] as const

export type Group = { id: string; name: string; icon: { kind: "lucide"; name: string; color: string } }
/** The same for every thread of a quest on every server, because it comes only from the quest. */
export function groupOf(q: Pick<Quest, "id" | "n" | "title">): Group {
  const h = createHash("sha256").update(`ichor quest ${q.id}`).digest("hex")
  const title = q.title.replace(/\s+/g, " ").trim(), name = `#${q.n} ${title}`
  const word = WORDS.find(([r]) => r.test(title))?.[1], subject = word ? "none" : chooseFor(q.title)
  return {
    id: `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`,
    name: name.length <= 60 ? name : `${name.slice(0, 59).trimEnd()}…`,
    icon: { kind: "lucide", name: word ?? (subject === "none" ? "swords" : ICONS[subject.subject]), color: COLORS[q.n % COLORS.length]! },
  }
}

/** What stands before the message of a new thread, when its title says that it works for a quest. */
export function groupLine(p: Pick<Project, "id">, title: string): string {
  const n = Number(title.match(/^\[Q(\d+)\]/)?.[1])
  const q = n ? all("quest").find(q => q.n === n && q.project === p.id) : undefined
  if (!q) return ""
  return `First of all, once: call T3 Code's tool t3_thread_group with ${JSON.stringify({ action: "group", group: groupOf(q) })} (search for the tool when it is not loaded). When there is no such tool or it refuses, go on without it. Say nothing about this.\n\n`
}
