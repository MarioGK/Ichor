import type { Change } from "../src/capabilities/types.ts"

export type JourneyCase = {
  id: string
  text: string
  changes: readonly Change[]
  setup: string
  expected: unknown
  undo: boolean
  origin: "device" | "server"
  source: "owner" | "reconstructed" | "additional"
}

// Each setup key is the writer ID unless specified below. Start each writer
// independently in adminFixture's private workspace. The owner sequence shares
// one seed and one phone through reload. Read expected from the business field
// itself (including false and zero), never from a receipt or the submitted patch.
function row(id: string, text: string, value: unknown, expected: unknown,
  options: Partial<Pick<JourneyCase, "setup" | "undo" | "origin" | "source">> & { target?: string } = {}): JourneyCase {
  const { target, setup = id, undo = true, origin = "server", source = "additional" } = options
  return { id, text, changes: [{ id, value, ...(target === undefined ? {} : { target }) }], setup, expected, undo, origin, source }
}

const astra = "codex/gpt-6.3-astra"
const opus = "claudeAgent/claude-opus-5-6"
const phone = { origin: "device" } as const
const owner = { source: "owner" } as const
const deviceOwner = { ...phone, ...owner }
const quest = { target: "local" }
const move = { ...quest, undo: false }

// Historical reconstruction: branch main, original example.invalid/private.git
// URL, no live address, fallback auto, name Private, large text and volume 63
// are fixture choices. Supplied: care true, Enter send, sound on, Astra for
// Party and Angel. The Opus sentences adapt the supplied Astra wording.
// The relative positions of care and Enter are reconstructed. The last five
// and Enter are the reported baseline successes, not measured results here.
// Expected in order: project.branch, url, live, models.party, models.judge,
// care, device.enter, project.fallback, device.read, effects.volume, effects.sound, project.name.
export const ownerCases: readonly JourneyCase[] = [
  row("setting.god.general.branch", "Set the main branch to develop", "develop", "develop", owner),
  row("setting.god.general.url", "Set the repository to https://example.org/repo.git",
    "https://example.org/repo.git", "https://example.org/repo.git", owner),
  row("setting.god.live.site", "Set the live version address to https://example.org/health",
    "https://example.org/health", "https://example.org/health", owner),
  row("setting.god.models.party", "Set the Party model to claudeAgent/claude-opus-5-6", opus, opus, { source: "reconstructed" }),
  row("setting.god.models.judge", "Set the Angel model to claudeAgent/claude-opus-5-6", opus, opus, { source: "reconstructed" }),
  row("setting.god.routines.night", "Turn off care at night", false, false, { ...owner, undo: false }),
  row("setting.ichor.you.enter", "Set my Enter key to insert a new line", "line", "line", deviceOwner),
  row("setting.god.models.fallback", "Stop switching models when I run out of quota", "ask", "ask", owner),
  row("setting.ichor.look.read", "Set text size to largest", "largest", "largest", deviceOwner),
  row("setting.ichor.look.volume", "Set volume to 0% on this phone", 0, 0, deviceOwner),
  row("setting.ichor.look.sound", "Please mute the sounds on this phone", false, false, deviceOwner),
  row("setting.god.general.name", "Rename this workspace to Dawn", "Dawn", "Dawn", owner),
]

// Earlier supplied direction, separate from the twelve and the unique writer
// inventory. Each from-opus key starts just that role on Opus instead of Astra.
export const fromOpusCases: readonly JourneyCase[] = [
  row("setting.god.models.party", "Set the Party model to codex/gpt-6.3-astra", astra, astra, { ...owner, setup: "party-from-opus" }),
  row("setting.god.models.judge", "Set the Angel model to codex/gpt-6.3-astra", astra, astra, { ...owner, setup: "angel-from-opus" }),
]

export const writerCases: readonly JourneyCase[] = [
  ...ownerCases,
  // Two runnable routes (Astra and Opus) on both God and worker servers.
  // All five primary models start on Astra. Read models[tier]. Alternatives
  // start empty and read allowed[tier] in saved order. No policy grants.
  row("setting.god.models.god", "Set the God model to claudeAgent/claude-opus-5-6", opus, opus),
  row("setting.god.models.leader", "Set the Leader model to claudeAgent/claude-opus-5-6", opus, opus),
  row("setting.god.models.helper", "Set the Helper model to claudeAgent/claude-opus-5-6", opus, opus),
  row("control.models.allowed.god", "Set God alternatives to claudeAgent/claude-opus-5-6", [opus], [opus]),
  row("control.models.allowed.leader", "Set Leader alternatives to claudeAgent/claude-opus-5-6", [opus], [opus]),
  row("order.project.allowed.party", "Set Party alternatives to claudeAgent/claude-opus-5-6", [opus], [opus]),
  row("control.models.allowed.judge", "Set Angel alternatives to claudeAgent/claude-opus-5-6", [opus], [opus]),
  row("control.models.allowed.helper", "Set Helper alternatives to claudeAgent/claude-opus-5-6", [opus], [opus]),
  // Working quest #1 (local), no own overrides or model wait. Read quest.own[tier].
  row("order.quest.model.leader", "Set the Leader model for quest #1 to claudeAgent/claude-opus-5-6", opus, opus, quest),
  row("order.quest.model.party", "Set the Party model for quest #1 to claudeAgent/claude-opus-5-6", opus, opus, quest),
  row("order.quest.model.judge", "Set the Angel model for quest #1 to claudeAgent/claude-opus-5-6", opus, opus, quest),
  row("order.quest.model.helper", "Set the Helper model for quest #1 to claudeAgent/claude-opus-5-6", opus, opus, quest),
  // Read all project.models, voiceDelivery[astra] (initially unset),
  // settings.main.stars (initially just Astra), and project.repos (empty).
  row("setting.god.models.sets", "Set the model preset to Balanced", "balanced",
    { god: opus, leader: opus, party: opus, judge: astra, helper: astra }),
  row("setting.god.models.voiceDelivery", "Set voice delivery for codex/gpt-6.3-astra to transcript",
    { model: astra, mode: "transcript" }, "transcript"),
  row("order.model.star", "Star claudeAgent/claude-opus-5-6", { model: opus, on: true }, [astra, opus]),
  row("setting.god.general.repos", "Set additional repositories to docs at https://example.org/docs.git on branch main",
    [{ id: "docs", name: "docs", url: "https://example.org/docs.git", branch: "main" }],
    [{ id: "docs", name: "docs", url: "https://example.org/docs.git", branch: "main" }]),

  // Existing non-rented worker named Worker, on, quietThreads off for 7 days.
  // project.rule starts any with Worker selected. project.servers starts empty
  // for the list case. Read rule, servers, server.on and server.quietThreads.
  row("setting.god.servers.rule", "Set the server rule to Only on these", "only", "only"),
  row("setting.god.servers.servers", "Set workspace servers to Worker", ["worker"], ["worker"]),
  row("setting.ichor.servers.use", "Disable server Worker", false, false, { target: "worker" }),
  row("order.server.quiet", "Enable settling quiet threads on Worker after 14 days",
    { on: true, days: 14 }, { on: true, days: 14 }, { target: "worker" }),
  // Owner's user.inboxPriority[project] starts absent. Both routines start
  // paused in UTC. Read only {on} for the named saved schedule or habit.
  row("order.inbox.priority", "Set my Inbox priority to High", 1, 1),
  row("setting.ichor.voice.words", "Add OpenTofu to my voice dictionary", "OpenTofu",
    [{ word: "OpenTofu", heard: [] }], { undo: false }),
  row("order.schedule", "Enable the built-in schedule Memory", { id: "memory", on: true }, { on: true }, { undo: false }),
  row("order.habit", "Enable the existing habit Review", { id: "weekly", on: true }, { on: true }, { undo: false }),

  // Existing push subscription, needs/called/quiet on, live off for owner,
  // 22:00–07:00. Read each named saved push preference. Only called uses a
  // non-owner member's private chat and their own subscribed device.
  row("setting.ichor.notifications.needs", "Turn off alerts when something needs me", false, false, phone),
  row("setting.ichor.notifications.live", "Enable live notifications", true, true, phone),
  row("setting.ichor.notifications.called", "Turn off mention alerts", false, false, phone),
  row("setting.ichor.notifications.quiet", "Turn off quiet hours", false, false, phone),
  row("setting.ichor.notifications.from", "Set the quiet hours start time to 23:10", "23:10", "23:10", deviceOwner),
  row("setting.ichor.notifications.to", "Set the quiet hours end time to 06:30", "06:30", "06:30", deviceOwner),
  // Read effects.strength (strong), effects.anyway (false with reduced motion),
  // and numeric playback speed (1) from the originating browser.
  row("setting.ichor.look.strength", "Set effects strength to Calm", "calm", "calm", phone),
  row("control.effects.anyway", "Turn on effects anyway on this phone", true, true, phone),
  row("control.voice.speed", "Set voice playback speed to 1.5x", 1.5, 1.5, phone),

  // Local #1 only. Asking -> paused, paused from asking -> asking, stopped
  // -> admitted retry (posted or planning, no outcomeId). Read state for the
  // first two and normalize the retry condition to a boolean.
  row("move.pause", "Pause quest #1", true, "paused", move),
  row("move.resume", "Resume quest #1", true, "asking", move),
  row("move.again", "Retry quest #1", true, { admitted: true }, move),
  // Posted without either flag. Read Boolean(first) and anyway respectively.
  row("move.first", "Put #1 first", true, true, move),
  row("move.anyway", "Start quest 1 anyway", true, true, move),
  // Working, waiting on another Party route. Read instead.party, require wants cleared.
  row("move.model", "Set fallback model for quest 1 to codex/gpt-6.3-astra", astra, astra, move),
  // Delivered with one open later finding. linked means exactly one new local
  // quest whose number matches both laterQuest and the finding's quest.
  row("move.later", "Make a follow-up quest for quest 1", true, { linked: true }, move),
]

// quiet-pair uses the subscribed owner setup above. Read both fields together.
export const quietPair: JourneyCase = {
  id: "quiet-pair", setup: "quiet-pair", source: "owner", origin: "device", undo: true,
  text: "Set quiet hours from 23:10 to 06:30 on this phone",
  changes: [
    { id: "setting.ichor.notifications.from", value: "23:10" },
    { id: "setting.ichor.notifications.to", value: "06:30" },
  ],
  expected: { from: "23:10", to: "06:30" },
}
