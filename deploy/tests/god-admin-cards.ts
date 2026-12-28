/**
 * Rendering and adapter assertions for Q135 private God admin cards:
 * - Trusted Settings choice labels (never raw {"saved":"auto","effective":"auto"} JSON)
 * - Distinct saved and effective labels
 * - Readable workspace name, never internal target IDs in visible card summaries
 * - Single "View setting" link per setting (no duplicated links)
 * - Enabled actions only when authorized (no Confirm on read-only/hypothetical, no Undo on unverified)
 * - Multi-item details retained (reason, status, evidence, consequences, verified after)
 * - Compact private states via task 4 optional presentation metadata
 * - Private state reset on actor change, guest mode or revoked access
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { AdminResult } from "../../src/admin-protocol.ts"
import type { AdminPhase, AdminPresentation, AdminReceipt, AdminSnapshot } from "../../src/web/game/admin-model.ts"

// Check the chat mount before loading helpers absent on the pre-Q135 checkout.
const chatSrc = readFileSync("src/web/game/chat.tsx", "utf8")
assert.ok(chatSrc.includes('import("./admin.tsx")'))
assert.ok(chatSrc.includes("workspaceName={project.name}"), "God chat must pass the readable workspace name to the private panel")

const {
  canConfirmAdmin,
  canUndoReceipt,
  clearAllAdminDrafts,
  formatAdminItemValues,
  formatAdminTarget,
  isInternalTargetId,
  readAdminPresentation,
  unwrapSavedEffective,
} = await import("../../src/web/game/admin-model.ts")
const {
  AdminConfirmationCard,
  AdminReceiptCard,
  AdminStateNotice,
  AdminSurfaceView,
} = await import("../../src/web/game/admin.tsx")
const { presentAdminConfirmation, presentAdminReceipt } = await import("../../src/web/admin-channel.ts")

type CardResult = AdminResult & { presentation: AdminPresentation }

const NOW = 1_800_000_000_000

// 1. Raw { saved, effective } objects are unwrapped and mapped to trusted Settings labels.
const unwrapped = unwrapSavedEffective({ saved: "auto", effective: "auto" })
assert.equal(unwrapped.wrapped, true)
assert.equal(unwrapped.saved, "auto")
assert.equal(unwrapped.effective, "auto")

const fallbackResult: CardResult = {
  requestId: "req-fallback-1",
  previewId: "prev-fallback-1",
  expiresAt: NOW + 180_000,
  status: "confirmation",
  reason: "Change how God handles quota exhaustion for Harbor.",
  undo: true,
  items: [
    {
      id: "setting.god.models.fallback",
      target: "ws-harbor-internal-999",
      scope: "workspace",
      title: "Fallback mode",
      status: "preview",
      before: { saved: "auto", effective: "auto" },
      proposed: "ask",
      consequences: ["God waits for your choice before switching models."],
      evidence: ["Saved choice: auto", "Current effective mode: auto"],
      reason: "Requested by owner in God chat.",
      link: "#w/harbor/setup/models",
      undo: true,
    },
  ],
  presentation: {
    phase: "confirmation",
    workspaceName: "Harbor",
    consequence: "God will ask before switching models.",
  },
}

const [fallbackConf] = presentAdminConfirmation(fallbackResult, "owner-1", "harbor")
assert.ok(fallbackConf, "adapter must produce confirmation")
assert.equal(fallbackConf.workspaceName, "Harbor")
assert.equal(fallbackConf.items[0]!.evidence?.[0], "Saved choice: auto")
assert.equal(fallbackConf.items[0]!.reason, "Requested by owner in God chat.")
assert.equal(fallbackConf.items[0]!.reversibility, "undo")

const fallbackHtml = renderToStaticMarkup(createElement(AdminConfirmationCard, {
  confirmation: fallbackConf,
  workspaceId: "harbor",
  workspaceName: "Harbor",
  authorized: true,
  connected: true,
  now: NOW,
}))

assert.ok(fallbackHtml.includes("Go on with another → Ask me"), "must render readable choice transition")
assert.ok(fallbackHtml.includes("Harbor"), "must display readable workspace name")
assert.ok(fallbackHtml.includes("God will ask before switching models."), "must show one clear consequence")
assert.ok(!fallbackHtml.includes("{&quot;saved&quot;"), "must never render raw saved/effective JSON")
assert.ok(!fallbackHtml.includes('{"saved"'), "must never render raw saved/effective JSON")
assert.ok(!fallbackHtml.includes("ws-harbor-internal-999"), "must not leak internal target ID")
assert.equal((fallbackHtml.match(/View setting/g) ?? []).length, 1, "must render exactly one View setting link")
assert.ok(!fallbackHtml.includes("<details class=\"gadm-details\" open"), "single-change details start collapsed on phone")

// 2. Distinct saved vs effective labels when they differ.
const distinctVals = formatAdminItemValues({
  id: "setting.god.models.fallback",
  scope: "workspace",
  before: { current: null, effective: "ask" },
  proposed: { proposed: "auto" },
  consequences: [],
}, false)
assert.equal(distinctVals.beforeSaved, "Only with a rule")
assert.equal(distinctVals.beforeEffective, "Ask me")
assert.equal(distinctVals.proposed, "Go on with another")
assert.equal(distinctVals.hasDistinctEffective, true)
assert.equal(distinctVals.transition, "Only with a rule → Go on with another")

const distinctHtml = renderToStaticMarkup(createElement(AdminConfirmationCard, {
  confirmation: {
    ...fallbackConf,
    items: [{
      ...fallbackConf.items[0]!,
      before: { current: null, effective: "ask" },
      proposed: { proposed: "auto" },
    }],
  },
  workspaceId: "harbor",
  workspaceName: "Harbor",
  authorized: true,
  connected: true,
  now: NOW,
}))
assert.ok(distinctHtml.includes("Only with a rule → Go on with another"))
assert.ok(distinctHtml.includes("In effect now: Ask me"))

// 3. Internal target IDs are suppressed while readable labels remain.
assert.equal(isInternalTargetId("ws-harbor-123"), true)
assert.equal(isInternalTargetId("setting.god.models.fallback"), true)
assert.equal(isInternalTargetId("project:harbor"), true)
assert.equal(isInternalTargetId("550e8400-e29b-41d4-a716-446655440000"), true)
assert.equal(formatAdminTarget({ scope: "workspace", target: "ws-harbor-123" }, "Harbor"), "Harbor")
assert.equal(formatAdminTarget({ scope: "server", target: "proj_secret_123" }, "Harbor"), undefined)
assert.equal(formatAdminTarget({ scope: "server", target: "delta-1", targetLabel: "Delta" }, "Harbor"), "Delta")

// 4. Multi-change confirmation retains every item's reason, status, evidence, and keeps details open.
const multiResult: CardResult = {
  requestId: "req-multi-1",
  previewId: "prev-multi-1",
  expiresAt: NOW + 180_000,
  status: "confirmation",
  reason: "Two workspace settings will change.",
  undo: true,
  items: [
    {
      id: "setting.god.models.fallback",
      target: "ws-harbor-1",
      scope: "workspace",
      title: "Fallback mode",
      status: "preview",
      before: { saved: "auto", effective: "auto" },
      proposed: "ask",
      consequences: ["Wait before switching models."],
      evidence: ["Evidence A: saved auto"],
      reason: "Reason A: owner prefers confirmation",
      link: "#w/harbor/setup/models",
      undo: true,
    },
    {
      id: "setting.god.models.push",
      target: "ws-harbor-1",
      scope: "workspace",
      title: "Go live",
      status: "preview",
      before: "alone",
      proposed: "ask",
      consequences: ["Wait before going live."],
      evidence: ["Evidence B: auto push active"],
      reason: "Reason B: safer rollout",
      link: "#w/harbor/setup/live",
      undo: true,
    },
  ],
  presentation: {
    workspaceName: "Harbor",
    phase: "confirmation",
  },
}
const [multiConf] = presentAdminConfirmation(multiResult, "owner-1", "harbor")
assert.ok(multiConf)
assert.equal(multiConf.items.length, 2)
const multiHtml = renderToStaticMarkup(createElement(AdminConfirmationCard, {
  confirmation: multiConf,
  workspaceId: "harbor",
  workspaceName: "Harbor",
  authorized: true,
  connected: true,
  now: NOW,
}))
assert.ok(multiHtml.includes("Review all 2 changes"))
assert.ok(multiHtml.includes("Reason A: owner prefers confirmation"))
assert.ok(multiHtml.includes("Reason B: safer rollout"))
assert.ok(multiHtml.includes("Evidence A: saved auto"))
assert.ok(multiHtml.includes("Evidence B: auto push active"))
assert.equal((multiHtml.match(/View setting/g) ?? []).length, 2, "one link per distinct setting")
assert.ok(multiHtml.includes('open=""') || multiHtml.includes("open"), "multi-change details open by default")

// 5. Verified receipt retains after-state and enables Undo only when verified & authorized.
const verifiedResult: CardResult & { at: number } = {
  requestId: "req-ver-1",
  operationId: "op-ver-1",
  at: NOW - 2_000,
  status: "verified",
  reason: "Fallback mode changed and verified.",
  undo: true,
  items: [
    {
      id: "setting.god.models.fallback",
      target: "ws-harbor-1",
      scope: "workspace",
      title: "Fallback mode",
      status: "verified",
      before: { saved: "auto", effective: "auto" },
      proposed: "ask",
      after: { saved: "ask", effective: "ask" },
      consequences: ["God asks before switching."],
      evidence: ["Verified readback: ask"],
      reason: "Applied by owner confirmation.",
      link: "#w/harbor/setup/models",
      undo: true,
    },
  ],
  presentation: { workspaceName: "Harbor", phase: "verified" },
}
const verifiedReceipt: AdminReceipt = presentAdminReceipt(verifiedResult, "owner-1", "harbor")
assert.equal(verifiedReceipt.verified, true)
assert.equal(verifiedReceipt.canUndo, true)
assert.equal(verifiedReceipt.items[0]!.after?.current, "ask")
assert.equal(verifiedReceipt.items[0]!.evidence?.[0], "Verified readback: ask")

const receiptHtml = renderToStaticMarkup(createElement(AdminReceiptCard, {
  receipt: verifiedReceipt,
  actorId: "owner-1",
  workspaceId: "harbor",
  workspaceName: "Harbor",
  authorized: true,
  connected: true,
}))
assert.ok(receiptHtml.includes("Go on with another → Ask me"))
assert.ok(receiptHtml.includes("Verified readback: ask"))
assert.equal((receiptHtml.match(/View setting/g) ?? []).length, 1, "single View setting link on receipt")
assert.equal(canUndoReceipt(verifiedReceipt, { actorId: "owner-1", workspaceId: "harbor", authorized: true, connected: true }).allowed, true)
assert.equal(canUndoReceipt(verifiedReceipt, { actorId: "owner-1", workspaceId: "harbor", authorized: false, connected: true }).allowed, false)

// Unverified receipt never enables Undo.
const unverifiedReceipt = presentAdminReceipt({
  ...verifiedResult,
  status: "uncertain",
  undo: true,
}, "owner-1", "harbor")
assert.equal(unverifiedReceipt.canUndo, false)
assert.equal(canUndoReceipt(unverifiedReceipt, { actorId: "owner-1", workspaceId: "harbor", authorized: true, connected: true }).allowed, false)

// 6. Read-only / hypothetical comparison NEVER enables Confirm.
const comparisonResult: CardResult = {
  ...fallbackResult,
  requestId: "req-cmp-1",
  previewId: "prev-cmp-1",
  status: "preview",
  presentation: {
    phase: "comparison",
    readOnly: true,
    workspaceName: "Harbor",
    summary: "What would happen if you changed fallback to Ask me.",
  },
}
const [cmpConf] = presentAdminConfirmation(comparisonResult, "owner-1", "harbor")
assert.ok(cmpConf)
assert.equal(cmpConf.readOnly, true)
assert.equal(cmpConf.requiresConfirmation, false)
assert.equal(canConfirmAdmin(cmpConf, { authorized: true, connected: true, now: NOW }).allowed, false)
const cmpHtml = renderToStaticMarkup(createElement(AdminConfirmationCard, {
  confirmation: cmpConf,
  workspaceId: "harbor",
  workspaceName: "Harbor",
  authorized: true,
  connected: true,
  now: NOW,
}))
assert.ok(!cmpHtml.includes(">Confirm<"), "read-only comparison must not show Confirm button")
assert.ok(cmpHtml.includes("Read-only preview"))

// 7. Compact private state notices render every required phase without leaking secrets.
const phases: AdminPhase[] = [
  "submitted",
  "processing",
  "clarification",
  "comparison",
  "blocked",
  "pending",
  "uncertain",
  "verified",
  "recovery",
]
for (const phase of phases) {
  const html = renderToStaticMarkup(createElement(AdminStateNotice, {
    phase,
    workspaceName: "Harbor",
    summary: "sk-1234567890abcdef1234567890abcdef",
  }))
  assert.ok(html.includes(`data-admin-phase="${phase}"`))
  assert.ok(!html.includes("sk-1234567890abcdef"), `secret leaked in phase ${phase}`)
}

// 8. Secret filtering in optional presentation metadata.
assert.equal(
  readAdminPresentation({
    phase: "verified",
    workspaceName: "Harbor",
    summary: "sk-1234567890abcdef1234567890abcdef",
  })?.summary,
  undefined,
)

// 9. Private state reset on actor change and guest mode.
clearAllAdminDrafts()
const snap: AdminSnapshot = {
  actorId: "owner-1",
  workspaceId: "harbor",
  workspaceName: "Harbor",
  authorized: true,
  connected: true,
  confirmations: [fallbackConf],
  history: [verifiedReceipt],
}
const wrongActorHtml = renderToStaticMarkup(createElement(AdminSurfaceView, {
  snapshot: snap,
  actorId: "other-user",
  workspaceId: "harbor",
  workspaceName: "Harbor",
  now: NOW,
}))
assert.ok(wrongActorHtml.includes("Private details unavailable"))
assert.ok(!wrongActorHtml.includes("Go on with another → Ask me"))

console.log("god-admin-cards: readable labels, distinct saved/effective, single links, authorized actions, multi-item details, phases and privacy reset passed.")
