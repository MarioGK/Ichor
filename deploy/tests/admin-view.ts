/**
 * Isolated UI state, protocol safety, link resolution, draft preservation, access-loss
 * clearing, and interaction checks for the private administration surface.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type {
  AdminConfirmation,
  AdminReceipt,
  AdminSnapshot,
  AdminStatus,
} from "../../src/web/game/admin-model.ts"

// Check the chat entry point before loading modules absent on the pre-admin checkout.
const chatSrc = readFileSync("src/web/game/chat.tsx", "utf8")
assert.ok(chatSrc.includes('import("./admin.tsx")'), "admin.tsx must be lazily imported from game/chat.tsx")
assert.ok(!/^\s*import\s+.*from\s+["']\.\/admin\.tsx["']/m.test(chatSrc), "admin.tsx must not be eagerly imported")
assert.ok(chatSrc.includes('me.role !== "guest"'), "guest users must not load the private admin surface")

const {
  adminDraftKey,
  canUndoReceipt,
  clearAdminDraft,
  clearAllAdminDrafts,
  clearOtherActorAdminDrafts,
  explainAdminStatus,
  formatAdminValue,
  formatExpiry,
  getAdminDraft,
  isConfirmationExpired,
  resolveAdminSettingLink,
  sanitizeAdminSnapshot,
  setAdminDraft,
} = await import("../../src/web/game/admin-model.ts")
const {
  AdminConfirmationCard,
  AdminReceiptCard,
  AdminSurfaceView,
} = await import("../../src/web/game/admin.tsx")

const NOW = 1_800_000_000_000

const baseConfirmation: AdminConfirmation = {
  id: "conf-1",
  previewId: "prev-1",
  revision: "rev-7",
  actorId: "owner-1",
  workspaceId: "ws-alpha",
  scope: "workspace",
  risk: "consequential",
  title: "Switch fallback policy",
  summary: "Change fallback to Ask me for this workspace.",
  items: [
    {
      id: "setting.god.models.fallback",
      title: "Fallback mode",
      scope: "workspace",
      link: "#w/{project}/setup/models",
      before: { current: "auto", effective: "party-fallback", freshness: "fresh" },
      proposed: { proposed: "ask" },
      consequences: ["God will ask before switching models."],
      reversibility: "undo",
    },
  ],
  consequences: ["Applies only to future turns."],
  expiresAt: NOW + 120_000,
  createdAt: NOW - 10_000,
  requiresConfirmation: true,
  link: "#w/ws-alpha/setup/models",
}

const baseReceipt: AdminReceipt = {
  id: "rcpt-1",
  confirmationId: "conf-1",
  changeId: "chg-1",
  actorId: "owner-1",
  workspaceId: "ws-alpha",
  scope: "workspace",
  title: "Fallback mode updated",
  status: "verified",
  verified: true,
  at: NOW - 5_000,
  items: [
    {
      id: "setting.god.models.fallback",
      title: "Fallback mode",
      scope: "workspace",
      link: "#w/ws-alpha/setup/models",
      before: { current: "auto", freshness: "fresh" },
      proposed: { proposed: "ask" },
      after: { current: "ask", freshness: "fresh" },
      consequences: ["God will ask before switching models."],
      reversibility: "undo",
    },
  ],
  canUndo: true,
  undoRevision: "rev-8",
  link: "#w/ws-alpha/setup/models",
}

// 1. Exact confirmation rendering (before/effective, proposed, scope, consequences, expiry, actions).
const confHtml = renderToStaticMarkup(createElement(AdminConfirmationCard, {
  confirmation: baseConfirmation,
  workspaceId: "ws-alpha",
  authorized: true,
  connected: true,
  now: NOW,
  draftNote: "Keep my note",
  onDraftChange: () => {},
}))
assert.ok(confHtml.includes("Switch fallback policy"))
assert.ok(confHtml.includes("This workspace"))
assert.ok(confHtml.includes("auto"))
assert.ok(confHtml.includes("Effective: party-fallback"))
assert.ok(confHtml.includes("ask"))
assert.ok(confHtml.includes("God will ask before switching models."))
assert.ok(confHtml.includes("Applies only to future turns."))
assert.ok(confHtml.includes("Expires in 2m"))
assert.ok(confHtml.includes("Confirm"))
assert.ok(confHtml.includes("Cancel"))
assert.ok(confHtml.includes("Keep my note"))
assert.ok(confHtml.includes('href="#w/ws-alpha/setup/models"'))

// 2. Expired confirmation disables Confirm and explains stale state.
assert.equal(isConfirmationExpired(baseConfirmation, NOW), false)
assert.equal(isConfirmationExpired(baseConfirmation, NOW + 120_000), true)
assert.equal(formatExpiry(NOW - 1, NOW).expired, true)
assert.equal(formatExpiry(NOW - 1, NOW).text, "Expired")
const expiredHtml = renderToStaticMarkup(createElement(AdminConfirmationCard, {
  confirmation: { ...baseConfirmation, expiresAt: NOW - 1000 },
  workspaceId: "ws-alpha",
  authorized: true,
  connected: true,
  now: NOW,
  onRefresh: () => {},
}))
assert.ok(expiredHtml.includes("Expired"))
assert.ok(expiredHtml.includes("Preview stale"))
assert.ok(expiredHtml.includes("Refresh"))
assert.match(expiredHtml, /<button[^>]*disabled[^>]*>[\s\S]*?Confirm/)

// 3. Protected confirmation hides Confirm button.
const protectedHtml = renderToStaticMarkup(createElement(AdminConfirmationCard, {
  confirmation: { ...baseConfirmation, risk: "protected" },
  workspaceId: "ws-alpha",
  authorized: true,
  connected: true,
  now: NOW,
}))
assert.ok(protectedHtml.includes("Protected step"))
assert.ok(!protectedHtml.includes(">Confirm<"))

// 4. All receipt statuses render explicit explanation and safe next action.
const allStatuses: AdminStatus[] = [
  "pending_confirmation",
  "verified",
  "device_pending",
  "uncertain",
  "partial",
  "stale",
  "conflict",
  "protected",
  "manual",
  "cancelled",
  "failed",
  "undone",
  "revoked",
]
for (const status of allStatuses) {
  const guide = explainAdminStatus(status, {
    partialSummary: status === "partial" ? { applied: 2, failed: 1, pending: 0 } : undefined,
  })
  assert.ok(guide.label.length > 0, `label missing for ${status}`)
  assert.ok(guide.explanation.length > 0, `explanation missing for ${status}`)
  assert.ok(guide.nextAction.length > 0, `nextAction missing for ${status}`)
}

const partialHtml = renderToStaticMarkup(createElement(AdminReceiptCard, {
  receipt: {
    ...baseReceipt,
    status: "partial",
    canUndo: false,
    partialSummary: { applied: 1, failed: 1, pending: 1 },
  },
  actorId: "owner-1",
  workspaceId: "ws-alpha",
  authorized: true,
  connected: true,
}))
assert.ok(partialHtml.includes("Partially applied"))
assert.ok(partialHtml.includes("Applied: 1"))
assert.ok(partialHtml.includes("Failed: 1"))
assert.ok(partialHtml.includes("Pending: 1"))

const devicePendingHtml = renderToStaticMarkup(createElement(AdminReceiptCard, {
  receipt: { ...baseReceipt, status: "device_pending", canUndo: false, deviceId: "dev-1" },
  actorId: "owner-1",
  workspaceId: "ws-alpha",
  authorized: true,
  connected: true,
  onAckDevice: () => {},
}))
assert.ok(devicePendingHtml.includes("Device pending"))
assert.ok(devicePendingHtml.includes("Acknowledge on this device"))

// 5. Guarded Undo eligibility.
const undoCtx = { actorId: "owner-1", workspaceId: "ws-alpha", authorized: true, connected: true }
assert.equal(canUndoReceipt(baseReceipt, undoCtx).allowed, true)
assert.equal(canUndoReceipt(baseReceipt, { ...undoCtx, authorized: false }).allowed, false)
assert.equal(canUndoReceipt(baseReceipt, { ...undoCtx, connected: false }).allowed, false)
assert.equal(canUndoReceipt(baseReceipt, { ...undoCtx, actorId: "other-user" }).allowed, false)
assert.equal(canUndoReceipt(baseReceipt, { ...undoCtx, workspaceId: "ws-beta" }).allowed, false)
for (const status of ["manual", "protected", "device_pending", "conflict", "stale", "uncertain", "partial", "undone", "failed", "cancelled", "revoked"] as const) {
  assert.equal(
    canUndoReceipt({ ...baseReceipt, status }, undoCtx).allowed,
    false,
    `Undo must be disabled for status ${status}`,
  )
}
assert.equal(
  canUndoReceipt({
    ...baseReceipt,
    items: [{ ...baseReceipt.items[0]!, reversibility: "manual" }],
  }, undoCtx).allowed,
  false,
)

const conflictHtml = renderToStaticMarkup(createElement(AdminReceiptCard, {
  receipt: { ...baseReceipt, status: "conflict", canUndo: true },
  actorId: "owner-1",
  workspaceId: "ws-alpha",
  authorized: true,
  connected: true,
  onRefresh: () => {},
}))
assert.ok(conflictHtml.includes("Changed elsewhere"))
assert.ok(conflictHtml.includes("manual edit was preserved"))
assert.match(conflictHtml, /<button[^>]*disabled[^>]*>[\s\S]*?Undo/)

// 6. Authorized registry link resolution.
assert.equal(
  resolveAdminSettingLink("#settings/models", { authorized: true, workspaceId: "ws-alpha" }),
  "#settings/models",
)
assert.equal(
  resolveAdminSettingLink("#w/{project}/setup/models", { authorized: true, workspaceId: "ws-alpha" }),
  "#w/ws-alpha/setup/models",
)
assert.equal(
  resolveAdminSettingLink("#w/ws-alpha/quest/q1", { authorized: true, workspaceId: "ws-alpha" }),
  "#w/ws-alpha/quest/q1",
)
// Reject cross-workspace, guest, unauthorized, external, javascript, data, traversal, and secrets.
assert.equal(resolveAdminSettingLink("#w/ws-beta/setup/models", { authorized: true, workspaceId: "ws-alpha" }), undefined)
assert.equal(resolveAdminSettingLink("#settings/models", { authorized: false, workspaceId: "ws-alpha" }), undefined)
assert.equal(resolveAdminSettingLink("#settings/models", { authorized: true, guest: true, workspaceId: "ws-alpha" }), undefined)
assert.equal(resolveAdminSettingLink("javascript:alert(1)", { authorized: true, workspaceId: "ws-alpha" }), undefined)
assert.equal(resolveAdminSettingLink("data:text/html,hi", { authorized: true, workspaceId: "ws-alpha" }), undefined)
assert.equal(resolveAdminSettingLink("https://evil.example/steal", { authorized: true, workspaceId: "ws-alpha" }), undefined)
assert.equal(resolveAdminSettingLink("//evil.example/x", { authorized: true, workspaceId: "ws-alpha" }), undefined)
assert.equal(resolveAdminSettingLink("#settings/../secret", { authorized: true, workspaceId: "ws-alpha" }), undefined)
assert.equal(resolveAdminSettingLink("#settings/sk-1234567890abcdef1234567890abcdef", { authorized: true, workspaceId: "ws-alpha" }), undefined)

// 7. Secret redaction in displayed values.
assert.equal(formatAdminValue("sk-1234567890abcdef1234567890abcdef"), "Hidden for safety")
assert.equal(formatAdminValue({ token: "ghp_1234567890abcdef1234567890abcdef1234" }), "Hidden for safety")
assert.equal(formatAdminValue(true), "On")
assert.equal(formatAdminValue(false), "Off")

// 8. Private state isolation and clearing on account change or access loss.
const mixedSnapshot: AdminSnapshot = {
  actorId: "owner-1",
  workspaceId: "ws-alpha",
  authorized: true,
  connected: true,
  confirmations: [
    baseConfirmation,
    { ...baseConfirmation, id: "conf-other-actor", actorId: "owner-2" },
    { ...baseConfirmation, id: "conf-other-ws", workspaceId: "ws-beta" },
  ],
  history: [
    baseReceipt,
    { ...baseReceipt, id: "rcpt-other-actor", actorId: "owner-2" },
    { ...baseReceipt, id: "rcpt-other-ws", workspaceId: "ws-beta" },
  ],
}
const scoped = sanitizeAdminSnapshot(mixedSnapshot, "owner-1", "ws-alpha")
assert.deepEqual(scoped.confirmations.map(c => c.id), ["conf-1"])
assert.deepEqual(scoped.history.map(r => r.id), ["rcpt-1"])

const wrongActor = sanitizeAdminSnapshot(mixedSnapshot, "owner-2", "ws-alpha")
assert.equal(wrongActor.authorized, false)
assert.equal(wrongActor.confirmations.length, 0)
assert.equal(wrongActor.history.length, 0)

const revoked = sanitizeAdminSnapshot({ ...mixedSnapshot, authorized: false, accessLostReason: "Role changed" }, "owner-1", "ws-alpha")
assert.equal(revoked.authorized, false)
assert.equal(revoked.confirmations.length, 0)
assert.equal(revoked.history.length, 0)

const revokedHtml = renderToStaticMarkup(createElement(AdminSurfaceView, {
  snapshot: mixedSnapshot,
  actorId: "owner-2",
  workspaceId: "ws-alpha",
  now: NOW,
}))
assert.ok(revokedHtml.includes("Private details unavailable"))
assert.ok(!revokedHtml.includes("Switch fallback policy"))
assert.ok(!revokedHtml.includes("Fallback mode updated"))

const guestHtml = renderToStaticMarkup(createElement(AdminSurfaceView, {
  snapshot: mixedSnapshot,
  actorId: "owner-1",
  workspaceId: "ws-alpha",
  guest: true,
  now: NOW,
}))
assert.ok(guestHtml.includes("Private details unavailable"))
assert.ok(!guestHtml.includes("Switch fallback policy"))

// 9. Private draft isolation, persistence, and clearing.
clearAllAdminDrafts()
assert.notEqual(
  adminDraftKey("owner-1", "ws-alpha", "conf-1"),
  adminDraftKey("owner-2", "ws-alpha", "conf-1"),
)
setAdminDraft("owner-1", "ws-alpha", "conf-1", "My private note")
setAdminDraft("owner-2", "ws-alpha", "conf-1", "Other note")
assert.equal(getAdminDraft("owner-1", "ws-alpha", "conf-1"), "My private note")
assert.equal(getAdminDraft("owner-2", "ws-alpha", "conf-1"), "Other note")
clearOtherActorAdminDrafts("owner-1")
assert.equal(getAdminDraft("owner-1", "ws-alpha", "conf-1"), "My private note")
assert.equal(getAdminDraft("owner-2", "ws-alpha", "conf-1"), "")
clearAdminDraft("owner-1", "ws-alpha", "conf-1")
assert.equal(getAdminDraft("owner-1", "ws-alpha", "conf-1"), "")
setAdminDraft("owner-1", "ws-alpha", "conf-1", "Clear me")
clearAllAdminDrafts()
assert.equal(getAdminDraft("owner-1", "ws-alpha", "conf-1"), "")

// 10. Token/44px CSS in admin.css.
const cssSrc = readFileSync("src/web/game/admin.css", "utf8")
assert.ok(cssSrc.includes("min-height: var(--tap)"), "actions must meet 44px touch target token")
assert.ok(cssSrc.includes("font-size: var(--size-4)"), "inputs must be >= 16px via --size-4")
assert.ok(cssSrc.includes("safe-area-inset-bottom"), "safe-area spacing required")
assert.ok(!/#[0-9a-f]{3,8}\b/i.test(cssSrc), "admin.css must not use raw hex colours")

console.log("admin-view: confirmations, receipts, Undo guards, links, isolation, drafts, secret masking and lazy mount passed.")
