import assert from "node:assert/strict"
import { existsSync, readFileSync } from "node:fs"
import { resolve } from "node:path"
import { checkProductDocs } from "../product-docs.ts"

checkProductDocs()

const root = resolve(import.meta.dir, "..", "..")
const read = (rel: string) => readFileSync(resolve(root, rel), "utf8")
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const navigation = read("docs/product/navigation.md")
function requireLinks(page: string, body: string, paths: string[]) {
  for (const path of paths) {
    need(body.includes(`](../../${path})`), `${page} must link ${path}`)
    need(read(path).trim(), `${path} must contain the implementation or proof linked from ${page}`)
  }
}

requireLinks("Getting around", navigation, [
  "src/web/game/world.tsx", "deploy/tests/gods-directory.ts",
  "src/web/effects/stage.ts", "deploy/tests/retained-effects.ts",
  "src/web/workspace-view.ts", "src/web/chat-seen.ts", "deploy/tests/workspace-home.ts",
  "src/web/game/board/priorities.tsx", "deploy/tests/workspace-priorities.ts",
  "src/web/game/board/progress.tsx", "src/web/game/board/reviews.ts", "deploy/tests/workspace-reviews.ts",
])
assert.match(navigation, /workspace opens in \*\*God chat\*\*/i)
assert.match(navigation, /bookmark.*accessible quest.*workspace.*chat/i)
assert.match(navigation, /private priorities.*read-only.*God/i)
assert.match(navigation, /estimated finish.*release|release policy.*estimated finish/i)
assert.match(navigation, /Angel review.*check totals.*missing evidence.*Proof.*failed (push|deployment).*delivery/i)

const guide = read("docs/product/conversation.md")
function guideSection(heading: string) {
  const at = guide.indexOf(heading)
  need(at >= 0, `conversation.md must keep the "${heading}" section`)
  const rest = guide.slice(at + heading.length)
  const next = rest.search(/\n##\s/)
  return next >= 0 ? rest.slice(0, next) : rest
}

guideSection("## One wish, one place to follow it")
const section = guideSection("## Continuity")

// Implementation and proof links for proactive follow-ups.
const links = [
  "../../src/todos.ts",
  "../../src/god/prompt.ts",
  "../../deploy/tests/todo-management.ts",
  "../../deploy/tests/todo-progress.ts",
  "../../deploy/tests/todo-conversation.ts",
  "../../deploy/tests/todo-wake-answer.ts",
  "../../deploy/tests/todo-conflicts.ts",
  "../../deploy/tests/todo-quest-privacy.ts",
]
for (const href of links) {
  need(section.includes(`](${href})`), `Continuity must link ${href}`)
  need(existsSync(resolve(root, "docs/product", href)), `Continuity link target is missing: ${href}`)
}

// The linked implementation keeps the documented owner-only list, limits and wake rules.
const todos = read("src/todos.ts")
for (const marker of [
  "export const MAX_OPEN = 20",
  "export const MAX_TEXT = 200",
  "export const KEEP_ENDED_MS = 7 * 86_400_000",
  "export function buildTodoState",
  "export function todosDue",
  "export function settleClosedTodoWake",
  "export function applyGodTodos",
  "export function pendingWish",
  "recordTodoMissed",
]) need(todos.includes(marker), `src/todos.ts is missing the documented implementation: ${marker}`)

const prompt = read("src/god/prompt.ts")
for (const marker of [
  "const scope = todoScope(p, notes)",
  'const showTodos = scope === "private"',
  "showTodos ? buildTodoState(p, tz) : undefined",
  "todoNews:",
]) need(prompt.includes(marker), `src/god/prompt.ts is missing the owner-only to-do prompt path: ${marker}`)

for (const rel of ["deploy/tests/todo-progress.ts", "deploy/tests/todo-conversation.ts"]) {
  need(read(rel).trim().length > 0, `${rel} must contain the proof for proactive follow-ups`)
}

// Owner-facing limits and behavior stay documented in Continuity.
for (const [topic, re] of [
  ["owner-only list and privacy", /owner-only[\s\S]*members and guests never see/i],
  ["20 open limit", /\b20 open\b/i],
  ["200 character limit", /\b200 characters\b/i],
  ["week of ended history", /\bweek of ended history\b/i],
  ["wish replay during clarification", /replay[^.]*same message[^.]*single entry/i],
  ["interrupted wish handoff", /restart[^.]*posting the quest[^.]*temporary entry[^.]*next to-do scan removes it/i],
  ["implicit commitments", /implicit commitment/i],
  ["changing instructions", /changing instructions/i],
  ["deferral", /deferral/i],
  ["duplicate handling", /duplicate handling/i],
  ["quest delivery versus follow-up after delivery", /`with`[\s\S]*`after`/i],
  ["evidence before completing", /\bevidence\b/i],
  ["explicit dates", /explicit date/i],
  ["owner corrections", /owner corrections/i],
  ["God-only management", /read-only[\s\S]*every private owner turn/i],
  ["recovery when the list is full", /list is full/i],
  ["list maintenance versus idle work", /separate from starting work on an idle thread/i],
] as const) {
  need(re.test(section), `Continuity must keep explaining ${topic}`)
}

const models = read("docs/product/models.md")
requireLinks("Party order", models, [
  "src/web/model-settings.tsx", "src/main.ts", "src/task-routing.ts", "src/flash-work.ts", "src/models.ts",
  "deploy/tests/quest-task-routing.ts", "deploy/tests/model-capacity.ts", "deploy/tests/models-page.ts",
])
for (const term of [
  "Settings → Models → Party", "**Auto**", "**Configured order**",
  "GET /api/party-order?project=", "POST /api/party-order?project=",
  '{"partyOrder":"auto"}', '{"partyOrder":"configured"}',
]) need(models.includes(term), "Models and quota must explain " + term)

const media = read("docs/product/media.md")
const both = `${models}\n${media}`

for (const [page, text] of [["media.md", media], ["models.md", models], ["README.md", read("README.md")]] as const) {
  const prose = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1").replaceAll("**", "")
  assert.match(prose, /Attach[^\n]*?up to 500 MB \(524288000 bytes, inclusive\)/,
    page + " must give the inclusive per-file Attach limit")
  assert.match(text, /combined limit (?:of|is) 500 MB \(524288000 bytes, inclusive\)/, page + " must give the aggregate byte limit")
  assert.match(text, /16 unfinished uploads per person/, page + " must explain the open upload count")
  assert.match(text, /24 hours of inactivity/, page + " must explain upload expiry")
  assert.match(prose, /[Dd]irect audio[^.\n]*?50 MB per file/, page + " must preserve the separate direct audio ceiling")
}

for (const [page, text] of [["media.md", media], ["README.md", read("README.md")]] as const) {
  assert.match(text, /Photos over 50 MB [^.\n]*may retain location metadata/i,
    page + " must warn about location data above the photo preparation limit")
}

const voiceLinks = [
  "../../src/voice-delivery.ts",
  "../../src/types.ts",
  "../../src/orders/project.ts",
  "../../src/web/voice-delivery-settings.tsx",
  "../../src/engine/threads.ts",
  "../../src/files.ts",
  "../../src/sound.ts",
  "../../src/hearing.ts",
  "../../src/t3.ts",
  "../../src/web/voice-message.tsx",
  "../../src/web/attach.ts",
  "../../deploy/tests/voice-delivery-settings.ts",
  "../../deploy/tests/voice-delivery-controls.ts",
  "../../deploy/tests/voice-delivery-routing.ts",
  "../../deploy/tests/voice-message.ts",
  "../../deploy/tests/large-audio-hearing.ts",
  "../../deploy/tests/model-hearing.ts",
  "../../deploy/tests/sound.ts",
  "../../deploy/tests/voice-send-parity.ts",
]
for (const link of voiceLinks)
  assert.ok(both.includes(`](${link})`), `Voice delivery guide is missing ${link}`)

for (const [page, text, phrases] of [
  ["models.md", models, [
    "Settings → Models",
    "Voice delivery",
    "Automatic",
    "Transcript only",
    "Audio without transcription",
    "three choices",
    "Reset to Automatic",
    "Opus 5.6",
    "workspace access",
    "receiving model",
    "actual provider route",
    "fresh hearing evidence",
    "30 days",
    "typed text",
    "Dictation",
    "speech-to-text proxy",
    "original recording",
    "playback",
    "never silently transcribes",
    "incomplete message",
    "10 files",
    "50 MB",
    "8 sound attachments",
    "20 MB",
    "30 MB",
    "10 MB",
    "Hears sound",
    "Details",
    "Owner-only",
    "Try again",
    "uncertain-delivery reconciliation",
    "recovery",
  ]],
  ["media.md", media, [
    "Voice delivery",
    "Automatic",
    "Transcript only",
    "Audio without transcription",
    "three choices",
    "workspace access",
    "receives the message",
    "fresh hearing evidence",
    "30 days",
    "typed text",
    "Dictation",
    "speech-to-text proxy",
    "original recording",
    "playback",
    "recording bytes",
    "never silently transcribes",
    "incomplete message",
    "10 files",
    "50 MB",
    "8 sound attachments",
    "20 MB",
    "30 MB",
    "10 MB",
    "Hears sound",
    "Details",
    "Try again",
    "Sound delivery is unknown",
    "speech proxy and try again",
  ]],
] as const) {
  for (const phrase of phrases)
    assert.ok(text.includes(phrase), `${page} is missing "${phrase}"`)
}

const afterSend = guideSection("## What happens after Send")

requireLinks("What happens after Send", afterSend, [
  "src/web/game/chat/message-progress.ts", "src/web/game/chat/message-progress.tsx",
  "src/web/game/chat/requests.tsx", "deploy/tests/chat-home-progress.ts",
])

for (const [topic, re] of [
  ["the signed-in person's chat list", /signed-in person[\s\S]*own pending messages/i],
  ["real sending, waiting, processing, clarification and failure states", /\*\*Sending\*\*[\s\S]*\*\*Waiting\*\*[\s\S]*\*\*Processing\*\*[\s\S]*\*\*Needs answer\*\*[\s\S]*\*\*Failed\*\*/],
  ["no invented percentages", /never invents percentages/i],
  ["clarification through chat requests", /chat requests[\s\S]*\*\*Answer\*\*[\s\S]*(?:does not add a second answer form|existing question controls)/i],
  ["completion preserves the reply and next draft", /completion.*leaves the pending list.*reply.*next draft/i],
  ["offline recovery across reloads", /slow or offline[\s\S]*across reloads[\s\S]*when the connection returns/i],
  ["eligible Try again versus rejected Edit and Delete", /\*\*Try again\*\*[\s\S]*\*\*Edit\*\*[\s\S]*\*\*Delete\*\*/],
  ["direct answers", /direct answer[\s\S]*answered/i],
  ["existing quest matches and updates", /created, matched or updated/i],
  ["multiple quest links", /multiple quests from one message/i],
  ["terminal outcomes", /answered, converted and dropped messages no longer count as pending/i],
  ["privacy of the list", /only the signed-in person’s own messages|No other member’s outgoing messages/i],
] as const) {
  need(re.test(afterSend), `What happens after Send must explain ${topic}`)
}

const access = read("docs/product/access.md")
const recovery = read("docs/product/recovery.md")
const delivery = read("docs/product/delivery.md")
const reference = read("docs/product/reference.md")
const planning = read("docs/product/planning.md")
requireLinks("Planning", planning, ["src/web/game/brainstorm.tsx", "deploy/tests/gods-directory.ts", "deploy/tests/planning-page.ts"])
requireLinks("Access", access, ["src/web/routes.ts", "deploy/tests/workspace-home.ts", "deploy/tests/workspace-priorities.ts", "src/member.ts", "deploy/tests/retired-city-storage.ts"])
requireLinks("Recovery", recovery, ["src/web/game/chat/requests.tsx", "deploy/tests/chat-home-progress.ts", "deploy/tests/answer-stability.ts"])
requireLinks("Delivery", delivery, [
  "src/web/game/board/reviews.ts", "deploy/tests/workspace-reviews.ts", "deploy/tests/delivery-recovery.ts",
  "deploy/tests/map-retirement.ts", "deploy/tests/chat-home-coverage.ts", "deploy/tests/chat-home-page.ts",
])
const guard = delivery.split(/^##+ /m).find(part => part.startsWith("Settings coverage before release\n"))
need(guard, "Delivery must explain Settings coverage before release")
requireLinks("Settings coverage", guard, [
  "src/merged-checks.ts", "src/engine/land.ts", "deploy/admin-inventory.ts",
  "deploy/tests/admin-coverage.ts", "deploy/tests/admin-coverage-plan.ts",
  "deploy/tests/admin-writers.ts", "deploy/tests/capability-audit.ts",
])
assert.match(guard, /Only Ichor’s primary repository.*`bun deploy\/tests\/admin-coverage\.ts`.*before Angel review.*every joined release candidate.*unrelated changes/)
assert.match(guard, /missing or unexpected source, schema, hint or writer fails/i)
assert.match(guard, /registry, authorized catalog, God hints and writer contracts in both directions/)
assert.match(guard, /Startup, independent TypeScript checks and Angel review remain required/)
assert.match(guard, /`bun run check`.*deferred until after delivery/)
assert.match(planning, /Gods directory.*global owner.*Grand God[\s\S]*Plan first.*God chat/)
assert.match(access, /Only the global owner.*private priorities/)
assert.match(recovery, /God chat.*pending clarification.*same answer form/)
assert.match(delivery, /failed push or deployment.*release history/i)
assert.match(access, /Only the permanent global owner can grant or revoke/)
assert.match(access, /cannot remove themselves, another Owner or the global owner/)
assert.match(access, /Bryta.*Rafael.*sensitive approvals.*Q32/)
assert.match(access, /Demotion.*Member access.*Removal.*reconnect or server restart/)
assert.match(access, /deploy\/tests\/project-owner-controls\.ts/)
assert.match(recovery, /pending and new questions.*sensitive approvals/)
assert.match(recovery, /first valid answer wins.*stale reply/)
assert.match(delivery, /Only the global owner sets the policy.*project Owner.*Update repository/)

// Keep journey evidence separate from unrelated mentions of roles and missing proof.
const accountJourney = access.split(/^##+ /m).find(part => part.includes("](../../deploy/angel-journey.ts)"))
need(accountJourney, "Access must explain the isolated Angel journey")
requireLinks("Access journey", accountJourney, ["src/access.ts", "src/member.ts", "deploy/angel-journey.ts", "deploy/tests/angel-journey.ts"])
assert.match(accountJourney, /\]\(delivery\.md(?:#[^)]+)?\)/)
assert.match(accountJourney, /second Member with the same permissions.*controlled poor connection/i)
assert.match(accountJourney, /shared chat history.*first message/i)
assert.match(accountJourney, /drafts stay private/i)
assert.match(accountJourney, /neither Member can invite/i)
assert.match(accountJourney, /project Owner can invite Members.*cancel pending Member invitations/i)
assert.match(accountJourney, /only the global owner can invite Owners.*change roles/i)
assert.match(accountJourney, /grants no access.*neither sign-in nor live membership/i)

requireLinks("Delivery journey", delivery, [
  "deploy/angel-journey.ts", "deploy/tests/angel-journey.ts", "deploy/journey-comparison.ts", "src/angel-review.ts",
])
const reviewJourney = delivery.split(/^## /m).find(part => part.includes("](../../deploy/journey-comparison.ts)"))
need(reviewJourney, "Delivery must explain the journey comparison")
for (const journey of [accountJourney, reviewJourney]) {
  assert.match(journey, /isolated|synthetic|disposable/i)
  assert.match(journey, /new Member/i)
  assert.match(journey, /returning (?:project )?Owner/i)
  assert.match(journey, /poor|shaky|slow|degraded|throttled/i)
  assert.match(journey, /unavailable|missing evidence|unverified|not proven/i)
  assert.match(journey, /\bexpected\b/i)
  assert.match(journey, /regression/i)
}
assert.match(reviewJourney, /step/i)
assert.match(delivery, /Flash Angel.*independent|independent.*Flash Angel/i)

for (const row of [
  "| `workspace-home` | `#w/:workspace` | Owner, member |",
  "| `workspace-chat` | `#w/:workspace/chat` | Owner, member |",
  "| `workspace-board` | `#w/:workspace/board` | Owner, member |",
  "| `workspace-todo` | `#w/:workspace/todo` | Owner |",
  "| `inbox` | `#inbox` | Owner, project Owner |",
  "| `inbox-entry` | `#inbox/:entry` | Owner, project Owner |",
  "| `push` | projectOwner |",
  "| `join` | owner |",
  "| `first` | projectOwner |",
  "| `back` | owner |",
  "| `people.role` | owner |  |  |",
  "| `people.add` | projectOwner | project | `project`, `email`, `role`, `peopleRev` |",
  "| `people.unadd` | projectOwner | project | `project`, `email`, `peopleRev` |",
  "| `people.remove` | projectOwner | project | `project`, `user`, `peopleRev` |",
  "| `answer` | projectOwner | quest | `quest`, `question`, `text` |",
]) assert.ok(reference.includes(row), `Missing permission row: ${row}`)

// Direct Ichor shipping and authorized manual pushes require fresh full proof of the exact checked commit.
const agents = read("AGENTS.md")
const readme = read("README.md")
const operations = read("docs/product/operations.md")
for (const href of [
  "../../deploy/ship.ts",
  "../../deploy/ship-check.ts",
  "../../deploy/tests/ship.ts",
  "../../deploy/follow.ts",
]) {
  need(operations.includes(`](${href})`), `Operations must link ${href}`)
  need(existsSync(resolve(root, "docs/product", href)), `Operations link target is missing: ${href}`)
}
for (const rel of ["deploy/ship.ts", "deploy/ship-check.ts", "deploy/tests/ship.ts"]) {
  need(read(rel).trim().length > 0, `${rel} must contain the direct shipping implementation or regression`)
}
for (const [source, text] of [
  ["AGENTS.md", agents],
  ["README.md", readme],
  ["docs/product/operations.md", operations],
] as const) {
  for (const [topic, re] of [
    ["authorized direct shipping and manual pushes", /authorized manual push/i],
    ["the exact final clean commit", /exact final clean commit/i],
    ["an independent full TypeScript check across src and deploy including deploy/tests", /bun x tsc --noEmit[\s\S]*?src[\s\S]*?deploy[\s\S]*?deploy\/tests/i],
    ["recording the full clean commit SHA", /full clean (?:commit )?SHA/i],
    ["retaining the exit code and diagnostics", /exit code[\s\S]{0,100}diagnostics/i],
    ["rejecting stale or inconclusive results", /stale[\s\S]{0,120}inconclusive/i],
    ["pushing only the explicit checked SHA without force", /push(?:es)? only (?:that|the) explicit checked SHA[\s\S]{0,80}without force/i],
    ["fresh verification after any change or rejected push", /(?:fresh[\s\S]{0,160}(?:any change|anything changed|commit change|rejected push|push was rejected)|(?:any change|anything changed|commit change|rejected push|push was rejected)[\s\S]{0,200}(?:fresh|repeat|rerun))/i],
    ["waiting and retrying infrastructure failures without pushing", /infrastructure[\s\S]{0,180}wait(?:s)? and retr(?:y|ies) without pushing/i],
  ] as const) {
    need(re.test(text), `${source} must require ${topic} for direct Ichor releases`)
  }
}
need(operations.includes("For an authorized manual push"), "Operations must give the manual push steps")
need(operations.includes("`git push origin <full-sha>:main`"), "Operations must name the explicit manual SHA push")
need(operations.includes("bun deploy/ichor.ts live") && operations.includes("git revert"), "Operations must preserve live confirmation and rollback")
need(operations.includes("Quest tasks push only their assigned branch"), "Operations must preserve quest branch limits")
need(agents.includes("when Ichor itself is down, or when the owner asks for it in this thread") && /require owner approval before deleting owner data/i.test(agents), "AGENTS.md must preserve direct-work exceptions and owner approvals")
need(/Unrelated projects keep the startup-only rule/i.test(readme), "README.md must distinguish direct Ichor releases from the startup-only rule for unrelated projects")
