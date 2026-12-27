/** Orders about a workspace. */
import { strictObject } from "valibot"
import { splitModel } from "../model-words.ts"
import { VOICE_DELIVERY_MODES } from "../voice-delivery.ts"
import type { Orders } from "../orders.ts"
import { checkAngelModels } from "../angel-model.ts"
import { renamed } from "../address.ts"
import { godModelChanged } from "../god.ts"
import { goodAddress } from "../going.ts"
import { BALANCED, FLASH_ANGEL } from "../model-sets.ts"
import { archiveProject } from "../quests.ts"
import { hide } from "../secret.ts"
import { worker, workerName } from "../server-role.ts"
import { all, get, save, newId } from "../store.ts"
import type { Project } from "../types.ts"
import { no, text, match, line, one, list, flag, opt, SERVER, model, tiers, workspace, parse, vId, vModel, vOne } from "../asked.ts"

const voiceEdit = strictObject({
  id: vId,
  voiceDelivery: strictObject({ model: vModel, mode: vOne(VOICE_DELIVERY_MODES) }),
})

export function setProject(x: Record<string, unknown>) {
  const old = x.id === undefined ? undefined : workspace(x.id)
  const change: Partial<Project> = {}
  if (Object.hasOwn(x, "voiceDelivery")) {
    if (!old) return no("There is no such workspace.")
    const { voiceDelivery } = parse(voiceEdit, x)
    const { key } = splitModel(voiceDelivery.model)
    if (key.split("/").some(part => !/[a-z0-9]/i.test(part) || ["__proto__", "constructor", "prototype"].includes(part)))
      return no("That model route is invalid.")
    if (voiceDelivery.mode !== "automatic") change.voiceDelivery = { ...old.voiceDelivery, [key]: voiceDelivery.mode }
    else if (old.voiceDelivery) {
      change.voiceDelivery = { ...old.voiceDelivery }
      delete change.voiceDelivery[key]
    }
  }
  if (x.url !== undefined) change.url = match(x.url, /^(?=.{1,500}$)(https:\/\/|git@|ssh:\/\/)[^\s'"]+$/, "Give the address of a Git repository.")
  if (x.name !== undefined) change.name = line(x.name, 80)
  if (x.branch !== undefined) change.branch = match(x.branch, /^(?!-)(?!.*\.\.)[\w./-]{1,200}$/, "That is no branch name.")
  if (x.rule !== undefined) change.rule = one(x.rule, ["any", "only", "but"])
  if (x.servers !== undefined) change.servers = list(x.servers, 100, s => {
    const id = match(s, SERVER, "That is no server.")
    const server = get("server", id)
    if (server ? !worker(server) : !workerName(id)) no("Beta is reserved for Gods and Angels. Choose a worker instead.")
    return id
  })
  if (x.push !== undefined) change.push = one(x.push, ["alone", "ask"])
  if (x.live !== undefined) { const s = text(x.live, 2_000).trim(); change.live = s ? goodAddress(s) : undefined }
  // Only the named ones change, so that two people who each change another one keep both.
  if (x.allowed !== undefined) change.allowed = { ...old?.allowed, ...tiers(x.allowed, v => list(v, 20, model)) }
  if (x.routing !== undefined) change.routing = hide(text(x.routing, 2_000)).slice(0, 2_000)
  if (x.care !== undefined) change.care = flag(x.care)
  if (x.fallback !== undefined && x.fallback !== null) change.fallback = one(x.fallback, ["auto", "ask"])
  const archived = opt(x.archived, flag)
  const chosen = opt(x.models, v => tiers(v, model))
  const newReviewers = (change.allowed?.judge ?? []).filter(m => !old?.allowed?.judge?.includes(m))
  if (chosen?.judge && chosen.judge !== old?.models.judge) newReviewers.push(chosen.judge)
  checkAngelModels(newReviewers)
  if (old) {
    const next: Project = { ...old, ...change, ...(change.name !== undefined && renamed(old, change.name, all("project"))), models: { ...old.models, judge: old.models.judge?.trim() || FLASH_ANGEL, ...chosen }, archived: archived === undefined ? old.archived : archived ? (old.archived ?? Date.now()) : undefined }
    if (x.fallback === null) delete next.fallback
    if (archived === true) { archiveProject(next); return next }
    const saved = save("project", next)
    godModelChanged(saved, old.models.god, saved.models.god)
    return saved
  }
  const url = change.url ?? no("Give the address of a Git repository.")
  const name = change.name ?? (url.replace(/\/+$/, "").split(/[/:]/).at(-1)!.replace(/\.git$/, "").slice(0, 80) || "Workspace")
  return save("project", { branch: "main", rule: "any", servers: [], push: "ask", fallback: "auto", ...change, id: newId(), name, url, models: { ...BALANCED, ...chosen }, ...(archived ? { archived: Date.now() } : {}) })
}

export const orders = {
  project(x) { setProject(x) },
} satisfies Orders
