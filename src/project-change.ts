import { strictObject } from "valibot"
import { splitModel } from "./model-words.ts"
import { VOICE_DELIVERY_MODES } from "./voice-delivery.ts"
import { renamed } from "./address.ts"
import { goodAddress } from "./going.ts"
import { BALANCED, FLASH_ANGEL } from "./model-sets.ts"
import { hide } from "./secret.ts"
import { worker, workerName } from "./server-role.ts"
import type { Project, ProjectRepo, Server } from "./types.ts"
import { no, text, match, line, one, list, flag, opt, SERVER, model, tiers, parse, vId, vModel, vOne } from "./asked.ts"
import type { ModelList } from "./model-list.ts"
import { validateAngelModels } from "./angel-choice.ts"
import { MAX_EXTRA_REPOS, normalizeRepoUrl, REPO_ID_RE, repoNameFromUrl, repoSlug } from "./repos.ts"

const URL_RE = /^(?=.{1,500}$)(https:\/\/|git@|ssh:\/\/)[^\s'"]+$/
const BRANCH_RE = /^(?!-)(?!.*\.\.)[\w./-]{1,200}$/

export function parseExtraRepos(raw: unknown, primaryUrl: string, primaryName: string): ProjectRepo[] {
  const rows = list(raw, MAX_EXTRA_REPOS, item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) no("Give the address of a Git repository.")
    const r = item as Record<string, unknown>
    const url = match(r.url, URL_RE, "Give the address of a Git repository.")
    const branch = r.branch === undefined || r.branch === "" ? "main" : match(r.branch, BRANCH_RE, "That is no branch name.")
    const derivedName = repoNameFromUrl(url) || "repo"
    const name = r.name === undefined || r.name === "" ? derivedName : line(r.name, 80)
    const id = r.id === undefined || r.id === "" ? repoSlug(name) : match(String(r.id).trim().toLowerCase(), REPO_ID_RE, "That is no repository name.")
    const liveRaw = r.live === undefined ? "" : text(r.live, 2_000).trim()
    const live = liveRaw ? goodAddress(liveRaw) : undefined
    return { id, name, url, branch, ...(live ? { live } : {}) }
  })
  const seenUrls = new Set<string>([normalizeRepoUrl(primaryUrl)])
  const primaryId = repoSlug(repoNameFromUrl(primaryUrl) || primaryName || "main")
  const seenIds = new Set<string>([primaryId])
  const out: ProjectRepo[] = []
  for (const r of rows) {
    const key = normalizeRepoUrl(r.url)
    if (seenUrls.has(key)) no(`This workspace already includes ${r.name}.`)
    seenUrls.add(key)
    let id = r.id
    if (seenIds.has(id)) {
      let suffix = 2
      while (seenIds.has(`${id}-${suffix}`)) suffix++
      id = `${id}-${suffix}`
    }
    seenIds.add(id)
    out.push({ ...r, id })
  }
  return out
}

const voiceEdit = strictObject({
  id: vId,
  voiceDelivery: strictObject({ model: vModel, mode: vOne(VOICE_DELIVERY_MODES) }),
})

export type ProjectFacts = {
  now: number
  id: string
  projects: readonly Project[]
  servers: readonly Server[]
  catalog: () => ModelList
  preserveReviewer?: boolean
}

/** Validate and build a new document from supplied facts. No writes or dispatch. */
export function projectChange(old: Project | undefined, x: Record<string, unknown>, facts: ProjectFacts): Project {
  if (x.id !== old?.id) return no("There is no such workspace.")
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
  if (x.url !== undefined) change.url = match(x.url, URL_RE, "Give the address of a Git repository.")
  if (x.name !== undefined) change.name = line(x.name, 80)
  if (x.branch !== undefined) change.branch = match(x.branch, BRANCH_RE, "That is no branch name.")
  if (x.rule !== undefined) change.rule = one(x.rule, ["any", "only", "but"])
  if (x.servers !== undefined) change.servers = list(x.servers, 100, s => {
    const id = match(s, SERVER, "That is no server.")
    const server = facts.servers.find(s => s.id === id)
    if (server ? !worker(server) : !workerName(id)) no("Beta is reserved for Gods and Angels. Choose a worker instead.")
    return id
  })
  if (x.push !== undefined) change.push = one(x.push, ["alone", "ask"])
  if (x.live !== undefined) { const s = text(x.live, 2_000).trim(); change.live = s ? goodAddress(s) : undefined }
  // Only the named ones change, so that two people who each change another one keep both.
  if (x.allowed !== undefined) change.allowed = { ...old?.allowed, ...tiers(x.allowed, v => list(v, 20, model)) }
  if (Object.hasOwn(x, "partyOrder")) change.partyOrder = one(x.partyOrder, ["auto", "configured"])
  if (x.routing !== undefined) change.routing = hide(text(x.routing, 2_000)).slice(0, 2_000)
  if (x.care !== undefined) change.care = flag(x.care)
  if (x.fallback !== undefined && x.fallback !== null) change.fallback = one(x.fallback, ["auto", "ask"])
  if (x.repos !== undefined) {
    const primaryUrl = change.url ?? old?.url ?? no("Give the address of a Git repository.")
    const primaryName = change.name ?? old?.name ?? (repoNameFromUrl(primaryUrl) || "Workspace")
    const parsed = parseExtraRepos(x.repos, primaryUrl, primaryName)
    change.repos = parsed.length ? parsed : undefined
  }
  const archived = opt(x.archived, flag)
  const chosen = opt(x.models, v => tiers(v, model))
  const newReviewers = (change.allowed?.judge ?? []).filter(m => !old?.allowed?.judge?.includes(m))
  if (chosen?.judge && chosen.judge !== old?.models.judge) newReviewers.push(chosen.judge)
  if (newReviewers.length) validateAngelModels(newReviewers, facts.catalog())
  if (old) {
    const next: Project = { ...old, ...change, ...(change.name !== undefined && renamed(old, change.name, facts.projects, facts.now)), models: { ...old.models, judge: facts.preserveReviewer || change.partyOrder !== undefined ? old.models.judge : old.models.judge?.trim() || FLASH_ANGEL, ...chosen }, archived: archived === undefined ? old.archived : archived ? (old.archived ?? facts.now) : undefined }
    if (x.fallback === null) delete next.fallback
    if (x.repos !== undefined && !next.repos?.length) delete next.repos
    return next
  }
  const url = change.url ?? no("Give the address of a Git repository.")
  const name = change.name ?? (url.replace(/\/+$/, "").split(/[/:]/).at(-1)!.replace(/\.git$/, "").slice(0, 80) || "Workspace")
  const created: Project = { branch: "main", rule: "any", servers: [], push: "ask", fallback: "auto", ...change, id: facts.id, name, url, models: { ...BALANCED, ...chosen }, ...(archived ? { archived: facts.now } : {}) }
  if (!created.repos?.length) delete created.repos
  return created
}
