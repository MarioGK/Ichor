/**
 * Catalogue for every quest sigil piece: meaning, when to use, when not to, near words,
 * awkward pair rules, compact Leader prompt (< 3,000 chars), and runtime validation.
 */
import {
  ACT_IDS,
  GROUND_IDS,
  STATE_IDS,
  SUBJECT_IDS,
  type ActId,
  type GroundId,
  type QuestState,
  type SubjectId,
} from "./quest.ts"

export interface PieceEntry<T extends string> {
  name: T
  meaning: string
  useWhen: string
  avoidWhen: string
  near: readonly string[]
}

export const SUBJECT_CATALOGUE: Record<SubjectId, PieceEntry<SubjectId>> = {
  map: {
    name: "map",
    meaning: "A folded atlas representing navigation, layout, routes, or the whole board view.",
    useWhen: "The quest changes the Blood Atlas, page layout, navigation, or how work is laid out.",
    avoidWhen: "The quest is about one small control or a single text label (use slate or scroll).",
    near: ["atlas", "board", "layout", "route", "navigation", "overview", "ui", "view"],
  },
  voice: {
    name: "voice",
    meaning: "A forged sound-horn representing speech, dictation, audio, or sound effects.",
    useWhen: "The quest touches speech-to-text, microphones, voice input, audio playback, or sound effects.",
    avoidWhen: "The quest is about silent text alerts or push notifications (use bell).",
    near: ["speech", "stt", "audio", "sound", "mic", "dictation", "talk", "tone"],
  },
  key: {
    name: "key",
    meaning: "A warded steel key representing access, login, secrets, permissions, or a clean reset.",
    useWhen: "The quest changes sign-in, tokens, API keys, permissions, unlocking, or resetting access/state.",
    avoidWhen: "The quest is about storing files or repositories (use vault).",
    near: ["auth", "login", "secret", "token", "access", "unlock", "password", "reset"],
  },
  lens: {
    name: "lens",
    meaning: "A faceted oculus representing search, inspection, review, reports, or debugging.",
    useWhen: "The quest adds search, history inspection, code/quest review, diagnostics, or proof checks.",
    avoidWhen: "The quest is about images, avatars, or visual media (use eye).",
    near: ["search", "find", "review", "inspect", "audit", "report", "history", "debug"],
  },
  scroll: {
    name: "scroll",
    meaning: "An unfurled scroll representing text, prompts, lists, labels, rules, or plans.",
    useWhen: "The quest changes prompts, wording, renaming, to-do lists, markdown, docs, or copy.",
    avoidWhen: "The quest is about storing folders or raw data archives (use vault).",
    near: ["text", "prompt", "words", "rename", "todo", "list", "plan", "copy", "doc", "label"],
  },
  gate: {
    name: "gate",
    meaning: "Twin pillars and a pointed arch representing portals, proxies, inboxes, routing, or external boundaries.",
    useWhen: "The quest routes traffic, builds an inbox/entry point, proxies requests, or cuts external links.",
    avoidWhen: "The quest is about linking two internal items in sequence (use chain).",
    near: ["inbox", "proxy", "portal", "redirect", "link", "gateway", "entry", "boundary", "share"],
  },
  bell: {
    name: "bell",
    meaning: "A forged war-bell representing notifications, alerts, reminders, and owner wake-ups.",
    useWhen: "The quest delivers push alerts, chimes, urgency badges, or filters noisy notifications.",
    avoidWhen: "The quest is about voice input or general sound design (use voice).",
    near: ["notify", "notification", "alert", "ping", "alarm", "remind", "push", "urgent"],
  },
  mirror: {
    name: "mirror",
    meaning: "A faceted diamond glass representing truth, live state sync, previews, and reflection.",
    useWhen: "The quest guarantees the UI matches reality, syncs tabs/state, shows live diffs, or reflects work.",
    avoidWhen: "The quest is about looking up past history (use lens) or visual avatars (use eye).",
    near: ["sync", "truth", "state", "reflect", "diff", "preview", "fresh", "live-view", "copy"],
  },
  crown: {
    name: "crown",
    meaning: "A three-spire iron crown representing the God, Leaders, model choice, or workspace identity.",
    useWhen: "The quest shapes a God, model selection, Leader behavior, or workspace emblem/authority.",
    avoidWhen: "The quest is about the low-level build engine or servers (use anvil).",
    near: ["god", "leader", "model", "workspace", "brand", "logo", "sovereign", "ai"],
  },
  anvil: {
    name: "anvil",
    meaning: "A blacksmith anvil representing the core engine, servers, builds, deploys, and self-healing ops.",
    useWhen: "The quest improves the runtime engine, servers, deploy pipeline, self-checks, or worker execution.",
    avoidWhen: "The quest is purely about user-facing copy or layout (use scroll or map).",
    near: ["engine", "server", "deploy", "build", "runtime", "ops", "infra", "worker", "live"],
  },
  slate: {
    name: "slate",
    meaning: "A handheld monolith slab representing the phone, mobile screens, touch ergonomics, or buttons.",
    useWhen: "The quest targets mobile usability, phone testing, touch targets, viewport fit, or on-screen controls.",
    avoidWhen: "The quest is about the whole Blood Atlas map geometry (use map).",
    near: ["phone", "mobile", "screen", "touch", "viewport", "button", "ios", "safari"],
  },
  eye: {
    name: "eye",
    meaning: "A razor-faceted eye representing pictures, videos, avatars, sigils, drawing, and visual craft.",
    useWhen: "The quest handles images, video, canvas drawing, avatars, icons, or visual polish.",
    avoidWhen: "The quest is about text search or audit reports (use lens).",
    near: ["image", "picture", "video", "avatar", "sigil", "draw", "icon", "media", "visual"],
  },
  chain: {
    name: "chain",
    meaning: "Two interlocking steel links representing dependencies, queues, ordering, merging, or rounds.",
    useWhen: "The quest governs quest ordering, waiting dependencies, git merges, retry loops, or pipelines.",
    avoidWhen: "The quest is about an external boundary or inbox (use gate).",
    near: ["order", "queue", "dependency", "merge", "round", "loop", "pipeline", "sequence", "git"],
  },
  vault: {
    name: "vault",
    meaning: "A chamfered iron coffer representing folders, repositories, storage, backups, and saved artifacts.",
    useWhen: "The quest manages git folders, disk storage, workspace cleanup, persistence, or saved data.",
    avoidWhen: "The quest is about credentials or login keys (use key).",
    near: ["folder", "repo", "repository", "storage", "data", "save", "backup", "disk", "git-dir"],
  },
  hourglass: {
    name: "hourglass",
    meaning: "A twin-cone hourglass representing time, schedules, ETAs, trials, timeouts, and latency.",
    useWhen: "The quest speeds up trials, tracks ETAs, fixes stalls/timeouts, or automates timed routines.",
    avoidWhen: "The quest is about quest ordering regardless of duration (use chain).",
    near: ["time", "eta", "speed", "schedule", "routine", "timeout", "trial", "fast", "wait"],
  },
  blade: {
    name: "blade",
    meaning: "A vertical trial sword representing the Judge, tests, checks, proof of work, and quality gates.",
    useWhen: "The quest strengthens tests, helper checks, Judge rules, proof of work, or strict verification.",
    avoidWhen: "The quest is about runtime infrastructure without verification focus (use anvil).",
    near: ["judge", "test", "check", "proof", "verify", "trial", "guard", "quality", "lint"],
  },
}

export const ACT_CATALOGUE: Record<ActId, PieceEntry<ActId>> = {
  forge: {
    name: "forge",
    meaning: "Make new: a crimson star erupts from the subject's crown to mark something built from scratch.",
    useWhen: "The quest creates a new feature, surface, folder, tool, or capability that did not exist.",
    avoidWhen: "The quest mainly fixes a defect (use mend) or swaps an existing thing (use shift).",
    near: ["create", "build", "add", "new", "make", "introduce", "craft"],
  },
  mend: {
    name: "mend",
    meaning: "Repair: a diagonal fracture clamped by twin crimson staples marks fixing, healing, or hardening broken work.",
    useWhen: "The quest fixes bugs, broken media, truncation, flaky behavior, or regressions.",
    avoidWhen: "The quest removes unwanted elements cleanly (use sever) or adds something brand new (use forge).",
    near: ["fix", "repair", "heal", "patch", "stabilize", "recover", "polish"],
  },
  surge: {
    name: "surge",
    meaning: "Speed up: twin crimson wake-blades thrust the subject right to mark acceleration and lighter latency.",
    useWhen: "The quest makes builds, checks, trials, merges, or pages measurably faster or leaner.",
    avoidWhen: "The quest only changes visual clarity without speed gain (use mend or shift).",
    near: ["speed", "faster", "accelerate", "optimize", "quicker", "lean", "boost"],
  },
  ward: {
    name: "ward",
    meaning: "Protect: forged crimson bastion jaws cradle the subject to mark safety, guarantees, and self-checks.",
    useWhen: "The quest enforces invariants, adds guard tests, prevents data loss, or watches over live deploys.",
    avoidWhen: "The quest is purely inspecting past data without enforcing a rule (use seek).",
    near: ["protect", "guard", "safe", "guarantee", "verify", "watch", "prevent", "test"],
  },
  bind: {
    name: "bind",
    meaning: "Connect: horizontal crimson clasps clamp the subject's flanks into a live conduit bridge.",
    useWhen: "The quest connects services, redirects flows into one place, syncs state, or wires dependencies.",
    avoidWhen: "The quest cuts external dependencies away (use sever).",
    near: ["connect", "link", "wire", "sync", "route", "integrate", "redirect", "proxy"],
  },
  sever: {
    name: "sever",
    meaning: "Cut away: a diagonal crimson blade slices through a dark furrow to mark removal, pruning, or silence.",
    useWhen: "The quest removes external links, strips noise/clutter, prunes old files, or stops unwanted pings.",
    avoidWhen: "The quest replaces something with a new version of the same role (use shift).",
    near: ["remove", "cut", "delete", "strip", "prune", "drop", "silence", "clean"],
  },
  seek: {
    name: "seek",
    meaning: "Find: four crimson reticle corners lock onto the subject with a pierced heart diamond.",
    useWhen: "The quest adds search, visibility, status display, history review, or structured reports.",
    avoidWhen: "The quest modifies or blocks the thing instead of surfacing it (use ward or mend).",
    near: ["find", "search", "show", "inspect", "review", "report", "list", "discover", "display"],
  },
  shift: {
    name: "shift",
    meaning: "Move or replace: twin opposing crimson transfer blades orbit the subject to mark swapping, renaming, or resetting.",
    useWhen: "The quest replaces one system with another, renames concepts, resets state, or promotes a new start page.",
    avoidWhen: "The quest adds alongside without replacing (use forge) or deletes with nothing replacing it (use sever).",
    near: ["replace", "move", "rename", "swap", "reset", "migrate", "promote", "switch"],
  },
}

export const GROUND_CATALOGUE: Record<GroundId, PieceEntry<GroundId>> = {
  tile: {
    name: "tile",
    meaning: "A compact chamfered square for small, surgical, single-task quests.",
    useWhen: "The quest is explicitly small (one focused task, few lines, tight scope).",
    avoidWhen: "The quest spans multiple subsystems or reshapes a core user flow.",
    near: ["small", "quick", "tiny", "single", "surgical", "tweak"],
  },
  hex: {
    name: "hex",
    meaning: "A pointy-top hexagon for system, engine, workflow, or multi-part infrastructure quests.",
    useWhen: "The quest changes orchestration, servers, storage, checks, dependencies, or multi-part mechanics.",
    avoidWhen: "The quest is a quick one-file rename (use tile) or a major flagship surface (use crest).",
    near: ["system", "engine", "infra", "workflow", "multi-part", "backend"],
  },
  shield: {
    name: "shield",
    meaning: "A forged heater shield for core user-facing features, safety guarantees, and UX improvements.",
    useWhen: "The quest protects the owner's workflow, improves clarity/trust, or delivers a core daily feature.",
    avoidWhen: "The quest is purely internal plumbing (use hex) or a tiny surgical change (use tile).",
    near: ["feature", "ux", "core", "trust", "safety", "owner"],
  },
  crest: {
    name: "crest",
    meaning: "A stepped sovereign citadel medallion for flagship, milestone, or identity-defining quests.",
    useWhen: "The quest transforms Ichor's visual identity, main page, or core paradigm.",
    avoidWhen: "The quest is routine maintenance or a narrow single-part fix.",
    near: ["flagship", "milestone", "epic", "major", "identity", "overhaul"],
  },
}

export const STATE_CATALOGUE: Record<QuestState, PieceEntry<QuestState>> = {
  planned: {
    name: "planned",
    meaning: "Unlit forged pewter with a dashed steel rim: queued and not yet started.",
    useWhen: "The quest is planned or waiting to start.",
    avoidWhen: "Agents are actively building or judging it.",
    near: ["queued", "draft", "waiting", "unlit"],
  },
  building: {
    name: "building",
    meaning: "Live silver and arterial red with opposing corner forge-ticks: actively being built.",
    useWhen: "A Leader or workers are building the quest right now.",
    avoidWhen: "The quest is with the Judge or already live.",
    near: ["active", "running", "working", "in-progress"],
  },
  judge: {
    name: "judge",
    meaning: "Crimson outer rim gripped by opposing crimson-and-silver duel fangs: under Judge review.",
    useWhen: "The Judge is reviewing or fighting the quest.",
    avoidWhen: "Work has not reached the Judge yet or has already shipped.",
    near: ["review", "trial", "duel", "verifying"],
  },
  live: {
    name: "live",
    meaning: "Bright silver on a deep crimson-lit plate with solid arterial seal: shipped and live.",
    useWhen: "The quest passed and is live on main.",
    avoidWhen: "The quest is still unmerged or failed.",
    near: ["shipped", "done", "deployed", "lit"],
  },
}

export interface AvoidedPair {
  subject: SubjectId
  act: ActId
  kind: "semantic-double" | "geometry-tight"
  reason: string
  prefer: string
}

/**
 * Honest record of pairs that double in meaning or sit tight geometrically,
 * plus how the grammar or Leader prompt guides around them.
 */
export const AVOIDED_PAIRS: readonly AvoidedPair[] = [
  {
    subject: "lens",
    act: "seek",
    kind: "semantic-double",
    reason: "Both lens (inspect/search) and seek (find/inspect) say 'search'; visually clean (pip sits in ring), but usually redundant.",
    prefer: "Use the thing being searched as Subject + seek (e.g. scroll+seek, vault+seek), or lens+forge/surge when building/speeding up search itself.",
  },
  {
    subject: "chain",
    act: "bind",
    kind: "semantic-double",
    reason: "Both chain and bind mean 'link together'; visually legible, though conceptually doubled.",
    prefer: "Use the two things being connected (e.g. gate+bind, voice+bind), or chain+ward/surge for dependency rules or faster merges.",
  },
  {
    subject: "blade",
    act: "sever",
    kind: "semantic-double",
    reason: "A sword slashed by a diagonal red blade doubles the cutting metaphor and narrows the vertical shaft visually.",
    prefer: "Use the thing being removed + sever (e.g. gate+sever, bell+sever), or blade+ward/surge for stronger/faster checks.",
  },
  {
    subject: "hourglass",
    act: "surge",
    kind: "semantic-double",
    reason: "Speeding up time itself is abstract when a concrete subject is being sped up.",
    prefer: "Prefer the concrete target + surge (e.g. blade+surge for faster checks, chain+surge for faster merges); keep hourglass+surge only for timers/ETAs/trials themselves.",
  },
  {
    subject: "eye",
    act: "seek",
    kind: "geometry-tight",
    reason: "The seek heart-pip replaces the eye's vertical iris slit; legible at 64px, tighter at 20px monochrome.",
    prefer: "Use eye+forge/mend/shift for media/avatar work, and lens+forge or target+seek for inspection.",
  },
]

const SUBJECT_SET = new Set<string>(SUBJECT_IDS)
const ACT_SET = new Set<string>(ACT_IDS)
const GROUND_SET = new Set<string>(GROUND_IDS)
const STATE_SET = new Set<string>(STATE_IDS)

export function isSubject(value: string): value is SubjectId {
  return SUBJECT_SET.has(value)
}

export function isAct(value: string): value is ActId {
  return ACT_SET.has(value)
}

export function isGround(value: string): value is GroundId {
  return GROUND_SET.has(value)
}

export function isState(value: string): value is QuestState {
  return STATE_SET.has(value)
}

function findNearest<T extends string>(
  input: string,
  catalogue: Record<T, PieceEntry<T>>,
): T | undefined {
  const q = input.trim().toLowerCase()
  if (!q) return undefined
  for (const key of Object.keys(catalogue) as T[]) {
    const entry = catalogue[key]
    if (entry.near.some(n => n === q || n.includes(q) || q.includes(n))) return key
  }
  return undefined
}

export type SigilValidation =
  | {
      ok: true
      subject: SubjectId
      act: ActId
      ground: GroundId
      warning?: AvoidedPair
    }
  | {
      ok: false
      errors: string[]
      suggestions: Partial<{ subject: SubjectId; act: ActId; ground: GroundId }>
    }

export function validateSigilChoice(choice: {
  subject: string
  act: string
  ground: string
}): SigilValidation {
  const errors: string[] = []
  const suggestions: Partial<{ subject: SubjectId; act: ActId; ground: GroundId }> = {}

  if (!isSubject(choice.subject)) {
    const near = findNearest(choice.subject, SUBJECT_CATALOGUE)
    if (near) suggestions.subject = near
    errors.push(`Unknown subject "${choice.subject}"${near ? ` (did you mean "${near}"?)` : ""}`)
  }
  if (!isAct(choice.act)) {
    const near = findNearest(choice.act, ACT_CATALOGUE)
    if (near) suggestions.act = near
    errors.push(`Unknown act "${choice.act}"${near ? ` (did you mean "${near}"?)` : ""}`)
  }
  if (!isGround(choice.ground)) {
    const near = findNearest(choice.ground, GROUND_CATALOGUE)
    if (near) suggestions.ground = near
    errors.push(`Unknown ground "${choice.ground}"${near ? ` (did you mean "${near}"?)` : ""}`)
  }

  if (errors.length) return { ok: false, errors, suggestions }

  const subject = choice.subject as SubjectId
  const act = choice.act as ActId
  const ground = choice.ground as GroundId
  const warning = AVOIDED_PAIRS.find(p => p.subject === subject && p.act === act)
  return warning ? { ok: true, subject, act, ground, warning } : { ok: true, subject, act, ground }
}

/**
 * Compact prompt form for a Leader (LLM) to pick a quest's sigil.
 * Strict budget: under 3,000 characters — designed so even the planned 120x16x6 set fits under 3,000 chars.
 */
export const LEADER_CATALOGUE = [
  "QUEST SIGIL = subject + act + ground. Pick exact names below. State is added by Ichor.",
  "",
  "SUBJECT (what the quest is about):",
  "map(atlas/layout/nav) voice(speech/stt/sound) key(auth/secret/reset) lens(search/review/report)",
  "scroll(text/prompt/list/rename) gate(inbox/proxy/links/share) bell(notify/alert) mirror(sync/truth/diff)",
  "crown(god/leader/model/logo) anvil(engine/server/deploy/ops) slate(phone/mobile/touch/button) eye(image/video/avatar/draw)",
  "chain(order/queue/merge/round) vault(folder/repo/storage) hourglass(time/eta/trial/routine) blade(judge/test/check/proof)",
  "",
  "ACT (what is done to it):",
  "forge(make new) mend(fix/repair/heal) surge(speed up) ward(protect/guarantee/verify)",
  "bind(connect/wire/redirect) sever(remove/cut/silence) seek(find/show/inspect) shift(replace/rename/reset/promote)",
  "",
  "GROUND (size or kind):",
  "tile(small single-task) hex(system/engine/multi-part) shield(core user feature/safety) crest(flagship/identity milestone)",
  "",
  "AVOID DOUBLING: lens+seek, chain+bind, blade+sever, hourglass+surge (pick the concrete target instead). Return JSON: {\"subject\":\"...\",\"act\":\"...\",\"ground\":\"...\"}.",
].join("\n")
