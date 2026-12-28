/** Only main's same-origin, authenticated page upgrade opens a channel. No order,
 * CLI, agent socket or model call can dispatch a human confirmation. */
import { projectRole } from "../access.ts"
import { tooMany, type Me } from "../auth.ts"
import { automationPaused, get, listen } from "../store.ts"
import type { AdminResult } from "../admin-protocol.ts"
import { looksSecret } from "../secret.ts"
import { dispatchPolicy } from "../policies/manage.ts"
import type { PolicyCommand } from "../policy-protocol.ts"
import { adminDevice } from "./origin.ts"
import { bindAdminPage, endAdminTurn, resolveAdmin, type AdminBinding } from "./binding.ts"
import { adminReceipt, cancelAdmin, confirmAdmin, previewAdmin, undoAdmin } from "./execute.ts"
import { listAdmin } from "./journal.ts"
import { handleDeviceReply } from "./device.ts"
import { copyAdminInput, parseRequest, validId } from "./input.ts"

type Page = { send(text: string): unknown; close?(code: number): void }
type Scope = { project: string; role: string; binding: AdminBinding }
const origins = new Map<string, (binding: AdminBinding, result: AdminResult) => boolean>()

/** For the God bridge. Only this fixed acknowledgement may enter a shared turn. */
export function deliverAdmin(binding: AdminBinding, result: AdminResult) {
  try {
    const { device } = resolveAdmin(binding)
    if (device && origins.get(device)?.(binding, result)) return "Check your private settings."
  } catch {}
  return "Open your private history to check the result."
}

export function openAdmin(page: Page, me: Me, running: () => boolean) {
  const origin = adminDevice(page, me)
  const scopes = new Map<string, Scope>()
  const previews = new Map<string, { scope: Scope; result: AdminResult; check?: () => void }>()
  let closed = false

  function account() {
    if (!closed && !automationPaused && running() && origin && adminDevice(page, me) === origin) return me
  }
  function role(project: string) {
    const actor = account()
    if (!actor || get("project", project)?.archived) return
    return projectRole(actor, project)
  }
  function current(scope: Scope) {
    if (scopes.get(scope.project) !== scope || role(scope.project) !== scope.role) return false
    try {
      const c = resolveAdmin(scope.binding)
      return c.me.id === me.id && c.me.session === me.session && c.project?.id === scope.project && c.device === origin
    } catch { return false }
  }
  function send(scope: Scope, event: object) {
    try {
      const text = JSON.stringify({ admin: { ...event, actorId: me.id, project: scope.project } })
      if (Buffer.byteLength(text) > 256 * 1024) return false
      if (looksSecret(text) || /"(?:session|bearer|credential|password|order|token|apiKey|secret)"\s*:|\bbearer\s+\S+/i.test(text)) return false
      if (!current(scope)) return false
      return page.send(text) !== 0
    } catch { return false }
  }
  function resultFor(scope: Scope, requestId: string, result: AdminResult, check?: () => void) {
    if (!send(scope, { kind: "result", requestId, result })) return false
    if (result.previewId && result.expiresAt) {
      prune()
      previews.set(result.previewId, { scope, result: structuredClone(result), check })
    }
    return true
  }
  function prune() {
    for (const [id, p] of previews) if ((p.result.expiresAt ?? 0) <= Date.now()) previews.delete(id)
  }
  function reset() {
    const old = [...scopes.values()]
    scopes.clear()
    previews.clear()
    for (const scope of old) endAdminTurn(scope.binding)
    if (account()) page.send('{"admin":{"kind":"clear"}}')
    else if (!closed) page.close?.(4001)
  }
  const off = listen(change => {
    if (!scopes.size || change.kind !== "project" && change.kind !== "user") return
    try {
      const id = "gone" in change ? change.gone : change.doc.id
      if (change.kind === "user") {
        if (id === me.id && !account()) reset()
      } else {
        const scope = scopes.get(id)
        if (scope && !current(scope)) reset()
      }
    } catch { close() }
  })
  function close() {
    if (closed) return
    closed = true
    off()
    if (origin) origins.delete(origin)
    reset()
  }

  function open(project: string) {
    const access = role(project)
    if (!access) return
    const old = scopes.get(project)
    if (old && current(old)) return old
    if (old) reset()
    const binding = bindAdminPage(page, me, project, () => !closed && !automationPaused && running())
    const scope = { project, role: access, binding }
    scopes.set(project, scope)
    return scope
  }
  if (origin) origins.set(origin, (binding, result) => {
    const c = resolveAdmin(binding)
    if (!c.project || c.device !== origin || c.me.session !== me.session || c.me.id !== me.id) return false
    const scope = open(c.project.id)
    return !!scope && resultFor(scope, result.requestId, result)
  })

  async function receive(input: unknown, bytes: number) {
    let scope: Scope | undefined
    let requestId: string | undefined
    try {
      if (!account() || tooMany("admin " + me.id, 120) || bytes > 65536 ||
          !input || typeof input !== "object" || Array.isArray(input)) return
      const x = input as Record<string, unknown>
      if (x.kind === "device") {
        if (Object.keys(x).length === 2 && Object.hasOwn(x, "reply")) handleDeviceReply(page, x.reply)
        return
      }
      if (typeof x.project !== "string" || !/^[\w.-]{1,80}$/.test(x.project)) return
      const exact = (...keys: string[]) => Object.keys(x).every(k => ["kind", "project", ...keys].includes(k))
      if (!validId(x.requestId)) return
      requestId = x.requestId
      if (x.kind === "confirm" || x.kind === "cancel") {
        if (!exact("previewId", "requestId") || !validId(x.previewId)) return
        const pending = previews.get(x.previewId)
        scope = pending?.scope
        if (!scope || scope.project !== x.project || !current(scope)) return
        previews.delete(x.previewId)
        if (x.kind === "cancel") {
          resultFor(scope, requestId, cancelAdmin(scope.binding, x.previewId))
          return
        }
        pending?.check?.()
        resultFor(scope, requestId, await confirmAdmin(scope.binding, x.previewId))
        return
      }
      scope = open(x.project)
      if (!scope || !current(scope)) return
      if (x.kind === "policy") {
        if (!exact("requestId", "command") || !Object.hasOwn(x, "command")) return
        const command = copyAdminInput(x.command) as PolicyCommand
        if (command?.project !== x.project || command.requestId !== requestId) return
        const pageScope = scope, id = requestId
        const reply = await dispatchPolicy(scope.binding, command, (result, check) => resultFor(pageScope, id, result, check))
        if (!send(scope, { kind: "policy", requestId, reply })) send(scope, { kind: "error", requestId })
      } else if (x.kind === "history" && exact("requestId")) {
        prune()
        // Bound a refresh by bytes as well as count. Never truncate a preview.
        let left = 250 * 1024
        function fits(row: AdminResult) {
          const bytes = Buffer.byteLength(JSON.stringify(row)) + 1
          if (bytes > left) return false
          left -= bytes
          return true
        }
        const pending = [...previews.values()].reverse().filter(p => p.scope === scope).map(p => p.result).filter(fits)
        const c = resolveAdmin(scope.binding)
        const history = listAdmin(c).slice(0, 30).map(row => ({ ...adminReceipt(c, row), at: row.at })).filter(fits)
        send(scope, { kind: "history", requestId, history, pending })
      } else if (x.kind === "preview" && exact("requestId", "changes")) {
        const { changes } = parseRequest({ requestId, changes: x.changes })
        resultFor(scope, requestId, await previewAdmin(scope.binding, changes))
      } else if (x.kind === "undo" && exact("requestId", "operationId") && validId(x.operationId)) {
        resultFor(scope, requestId, await undoAdmin(scope.binding, x.operationId))
      }
    } catch {
      if (scope && requestId) send(scope, { kind: "error", requestId })
    }
  }
  return { receive, close }
}
