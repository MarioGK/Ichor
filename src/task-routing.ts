/**
 * Consistent model routing for tasks and the Angel.
 *
 * Precedence for tasks (`routeTask`):
 * 1. Explicit quest owner choice (`q.own.party`).
 * 2. Deliberate quest replacement (`q.instead.party`, must be allowed).
 * 3. Allowed owner-named task model (`t.model`, distinguished from automatic/rule selections).
 * 4. First applicable owner rule in card order, with a compatible Leader mark for otherwise unmatched wording.
 * 5. Automatic routing from `assessTask(t, t, Boolean(q?.small))`:
 *    - Clear low-risk everyday work (`hard` 1–2, `risk === "low"`, complete assessment):
 *      allowed working DeepSeek Flash then Pro with positive current catalog evidence on an approved server.
 *      Never silently falls back to a strong/high model or borrows from another tier when cheap capacity is missing.
 *    - Hard work (`hard` 4–5) or high-risk work (`risk === "high"`): eligible strong Party model.
 *    - Intermediate (`hard === 3`, `risk === "low"`) and incomplete/legacy assessments:
 *      explicit conservative policy — uses an eligible strong Party model by default (never auto-downgrades to DeepSeek).
 *
 * Angel selection (`routeAngel`) stays separate from Party, requires a strong eligible model, honors explicit owner
 * policy (`q.own.judge`, `q.instead.judge`, `fallback: "ask"`), and prefers an independent strong base model when
 * owner settings permit.
 */
import { canRun as catalogCanRun, modelList } from "./catalog.ts"
import type { ModelList } from "./model-list.ts"
import { familyOf, label, splitModel } from "./model-words.ts"
import { allow, allowedFor, atLimit, type Wait } from "./models.ts"
import { all } from "./store.ts"
import { rulesOf } from "./taught.ts"
import { assessTask } from "./task-assessment.ts"
import {
  approvedServers,
  isDeepSeekFamily,
  isEverydayRule,
  isStrongModel,
  positiveCatalogServers,
  rankByVersionAndServers,
  resolveMarkedRule,
  ruleApplies,
  runnableServers,
  tokensOf,
} from "./task-routing-match.ts"
import type { Project, Quest, RuleMark, Server, Stands, Task, TeachRule, Tier } from "./types.ts"

export { isStrongModel }

export type RoutingEnv = {
  rules: TeachRule[]
  list: ModelList
  servers: Server[]
  limited: (model: string) => boolean
  canRun: (server: Server, model: string) => boolean
}

export type TaskRoute = {
  model: string
  rule?: RuleMark
  stands?: Stands
  modelSource: "owner" | "rule" | "automatic"
  modelWhy: string
}

function defaultEnv(p: Project): RoutingEnv {
  return {
    rules: rulesOf(p),
    list: modelList(),
    servers: all("server"),
    limited: atLimit,
    canRun: (server, model) => catalogCanRun(server, model),
  }
}

const markOf = ({ id, name, for: what }: TeachRule): RuleMark => ({ id, name, for: what })

function isLimited(model: string, env: RoutingEnv): boolean {
  if (env.limited(model)) return true
  const { key } = splitModel(model)
  return !!key && key !== model && env.limited(key)
}

type RuleResolution =
  | { ok: true; model: string }
  | { ok: false; why: "allow" | "server" | "limit"; forName: string; hitModel?: string }

function resolveRule(
  p: Project,
  rule: TeachRule,
  approved: readonly Server[],
  env: RoutingEnv,
  now: number,
): RuleResolution {
  const allowedParty = allowedFor(p, "party")
  const forName = rule.name.trim() || rule.model || rule.id

  if (rule.model) {
    const allowedSpec = allow(p, "party", rule.model)
    if (!allowedSpec) return { ok: false, why: "allow", forName }
    if (!runnableServers(allowedSpec, approved, env, now).length) return { ok: false, why: "server", forName, hitModel: allowedSpec }
    if (isLimited(allowedSpec, env)) return { ok: false, why: "limit", forName, hitModel: allowedSpec }
    return { ok: true, model: allowedSpec }
  }

  const families = rule.families ?? []
  if (!families.length) return { ok: false, why: "server", forName }

  const matchingAllowed: string[] = []
  for (const fam of families) {
    const inFam = allowedParty.filter(m => familyOf(m) === fam)
    const countOf = (m: string) => (isDeepSeekFamily(fam)
      ? positiveCatalogServers(m, approved, env, now).length
      : runnableServers(m, approved, env, now).length)
    matchingAllowed.push(...rankByVersionAndServers(inFam, countOf))
  }

  if (!matchingAllowed.length) {
    const anyOnApproved = env.list.models.some(m => {
      const fam = familyOf(m.key)
      if (!fam || !families.includes(fam)) return false
      return approved.some(s => {
        const row = m.servers.find(ms => ms.id === s.id)
        return !!row && row.can && row.listed !== false && env.canRun(s, m.key)
      })
    })
    return { ok: false, why: anyOnApproved ? "allow" : "server", forName }
  }

  const runnable = matchingAllowed.filter(spec => {
    const servers = isDeepSeekFamily(familyOf(spec))
      ? positiveCatalogServers(spec, approved, env, now)
      : runnableServers(spec, approved, env, now)
    return servers.length > 0
  })

  if (!runnable.length) return { ok: false, why: "server", forName, hitModel: matchingAllowed[0] }
  const free = runnable.find(m => !isLimited(m, env))
  return free ? { ok: true, model: free } : { ok: false, why: "limit", forName, hitModel: runnable[0] }
}

function noServerWait(model: string, approved: readonly Server[], env: RoutingEnv): Wait {
  if (!approved.length) {
    return { owner: true, cause: "owner", wait: "No approved server is online and enabled for this workspace." }
  }
  const name = label(splitModel(model).key, env.list.models) || model
  return { owner: true, cause: "owner", wait: `No server that this workspace may use has ${name}. Choose another one in the settings.` }
}

function limitWait(tier: Tier, hitModel: string, candidates: readonly string[], askText?: string): Wait {
  const hitKey = splitModel(hitModel).key
  const seen = new Set<string>([hitKey])
  const models: { model: string; until?: number }[] = []
  for (const m of candidates) {
    const k = splitModel(m).key
    if (!k || seen.has(k)) continue
    seen.add(k)
    models.push({ model: m })
  }
  if (!models.length) {
    const tierWord = tier === "judge" ? "Angel" : tier
    return {
      owner: true,
      cause: "limit",
      wait: askText ?? `The model ${hitModel} has reached its limit. Allow another eligible model for the ${tierWord} in workspace settings, or wait until it resets.`,
    }
  }
  return {
    owner: true,
    cause: "owner",
    wait: askText ?? `The model ${hitModel} has reached its limit. Choose another model, switch to Automatic, or wait until it resets.`,
    wants: { tier, model: hitModel, models },
  }
}

function orderedDeepSeek(p: Project, approved: readonly Server[], env: RoutingEnv, now: number) {
  const allowedParty = allowedFor(p, "party")
  const flash = rankByVersionAndServers(
    allowedParty.filter(m => familyOf(m) === "deepseek-flash"),
    m => positiveCatalogServers(m, approved, env, now).length,
  )
  const pro = rankByVersionAndServers(
    allowedParty.filter(m => familyOf(m) === "deepseek-pro"),
    m => positiveCatalogServers(m, approved, env, now).length,
  )
  const allowed = [...flash, ...pro]
  const working = allowed.filter(m => positiveCatalogServers(m, approved, env, now).length > 0)
  const free = working.filter(m => !isLimited(m, env))
  return { allowed, working, free }
}

type AssessmentSummary = {
  hard?: number
  risk?: "low" | "high"
  riskWhy: string
  complete: boolean
  everyday: boolean
  hardOrRisky: boolean
  intermediate: boolean
}

function readAssessment(t: Partial<Task> & { title: string; brief: string }, q?: Partial<Quest>): AssessmentSummary {
  const raw = t as { hard?: unknown; risk?: unknown; riskWhy?: unknown }
  const small = Boolean(q?.small)
  const assessed = assessTask(t, t, small)
  const hard = typeof assessed?.hard === "number" && Number.isInteger(assessed.hard) && assessed.hard >= 1 && assessed.hard <= 5
    ? assessed.hard
    : undefined
  const risk: "low" | "high" | undefined = assessed?.risk === "low" || assessed?.risk === "high" ? assessed.risk : undefined
  const riskWhy = typeof assessed?.riskWhy === "string" ? assessed.riskWhy.trim() : ""

  const rawHardValid = typeof raw.hard === "number" && Number.isInteger(raw.hard) && raw.hard >= 1 && raw.hard <= 5
  const rawRiskValid = raw.risk === "low" || raw.risk === "high"
  // Non-small tasks without explicit raw hard/risk come from older/incomplete plans and stay conservative.
  const complete = hard !== undefined && risk !== undefined && (small || (rawHardValid && rawRiskValid && riskWhy.length > 0))
  const hardOrRisky = risk === "high" || (hard !== undefined && hard >= 4)
  const everyday = complete && !hardOrRisky && risk === "low" && hard !== undefined && hard <= 2
  const intermediate = complete && !hardOrRisky && risk === "low" && hard === 3
  return { hard, risk, riskWhy, complete, everyday, hardOrRisky, intermediate }
}

function routeStrongPool(
  p: Project,
  approved: readonly Server[],
  env: RoutingEnv,
  now: number,
  reason: string,
  allowUnknownLegacy: boolean,
  unusable?: { rule: RuleMark; stands: Stands },
): TaskRoute | Wait {
  const strongAllowed = allowedFor(p, "party").filter(isStrongModel)
  const extra = unusable ? { rule: unusable.rule, stands: unusable.stands } : {}
  const notePrefix = unusable ? `${unusable.stands.for} is unavailable (${unusable.stands.why}); ` : ""

  if (!strongAllowed.length) {
    const primary = p.models.party?.trim()
    if (allowUnknownLegacy && primary && familyOf(primary) === undefined) {
      if (!runnableServers(primary, approved, env, now).length) return noServerWait(primary, approved, env)
      if (!isLimited(primary, env)) return { model: primary, ...extra, modelSource: "automatic", modelWhy: `${notePrefix}${reason}` }
      return limitWait("party", primary, [])
    }
    return {
      owner: true,
      cause: "owner",
      wait: `${notePrefix}${reason} Allow a strong model for Party in workspace settings or choose one for this quest.`,
    }
  }

  const runnable = strongAllowed.filter(m => runnableServers(m, approved, env, now).length > 0)
  if (!runnable.length) return noServerWait(strongAllowed[0]!, approved, env)

  const primary = runnable[0]!
  if (!isLimited(primary, env)) {
    return { model: primary, ...extra, modelSource: "automatic", modelWhy: `${notePrefix}${reason}` }
  }

  if (p.fallback === "auto") {
    const freeAlt = runnable.find(m => !isLimited(m, env))
    if (freeAlt) {
      return {
        model: freeAlt,
        ...extra,
        modelSource: "automatic",
        modelWhy: `${notePrefix}${label(primary, env.list.models)} is at its limit; using eligible strong model for ${reason.toLowerCase()}`,
      }
    }
    return {
      owner: true,
      cause: "limit",
      wait: "Every allowed strong Party model has reached its limit. Allow another strong model or wait until it resets.",
    }
  }
  return limitWait("party", primary, runnable)
}

function routeEverydayPool(
  p: Project,
  approved: readonly Server[],
  env: RoutingEnv,
  now: number,
  assessment: AssessmentSummary,
  unusable?: { rule: RuleMark; stands: Stands },
): TaskRoute | Wait {
  const ds = orderedDeepSeek(p, approved, env, now)
  const extra = unusable ? { rule: unusable.rule, stands: unusable.stands } : {}
  const notePrefix = unusable ? `${unusable.stands.for} is unavailable (${unusable.stands.why}); ` : ""

  if (ds.free.length) {
    const chosen = ds.free[0]!
    const famLabel = familyOf(chosen) === "deepseek-flash" ? "DeepSeek Flash" : "DeepSeek Pro"
    const why = ds.working.length > ds.free.length && familyOf(chosen) === "deepseek-pro"
      ? `${notePrefix}DeepSeek Flash is at its limit; using working ${famLabel} for clear low-risk work (hard ${assessment.hard}).`
      : `${notePrefix}Clear low-risk work (hard ${assessment.hard}): using working ${famLabel}.`
    return { model: chosen, ...extra, modelSource: "automatic", modelWhy: why }
  }

  // Cheap capacity ran out due to limits: never silently spend a high model or borrow from another tier.
  if (ds.working.length) {
    const hit = ds.working[0]!
    const runnableOthers = p.fallback === "auto"
      ? []
      : allowedFor(p, "party").filter(m => !isDeepSeekFamily(familyOf(m)) && runnableServers(m, approved, env, now).length > 0)
    const msg = "Allowed working DeepSeek models have reached their limit. Waiting for DeepSeek capacity instead of spending a high model on everyday work."
    if (p.fallback === "ask" && runnableOthers.length) {
      return {
        owner: true,
        cause: "limit",
        wait: `${msg} Choose another model for this quest if you want to override.`,
        wants: { tier: "party", model: hit, models: runnableOthers.map(model => ({ model })) },
      }
    }
    return { owner: true, cause: "limit", wait: msg }
  }

  if (ds.allowed.length) {
    const msg = !approved.length
      ? "No approved server is online and enabled for this workspace."
      : `${notePrefix}Allowed DeepSeek models have no current confirmed availability on approved servers. Waiting instead of spending a high model on everyday work.`
    return { owner: true, cause: "owner", wait: msg }
  }

  const party = p.models.party?.trim()
  if (party && !isStrongModel(party)) {
    if (!runnableServers(party, approved, env, now).length) return noServerWait(party, approved, env)
    if (!isLimited(party, env)) {
      return { model: party, ...extra, modelSource: "automatic", modelWhy: `${notePrefix}No DeepSeek model is allowed; using non-strong workspace Party model.` }
    }
    const otherNonStrong = allowedFor(p, "party").filter(m => !isStrongModel(m) && runnableServers(m, approved, env, now).length > 0)
    if (p.fallback === "auto") {
      const alt = otherNonStrong.find(m => !isLimited(m, env))
      if (alt) return { model: alt, ...extra, modelSource: "automatic", modelWhy: `${notePrefix}${party} is at its limit; using another non-strong Party model.` }
      return { owner: true, cause: "limit", wait: `Non-strong Party model ${party} has reached its limit. Waiting instead of spending a high model on everyday work.` }
    }
    return limitWait("party", party, otherNonStrong)
  }

  const catalogHasWorkingDeepSeek = env.list.models.some(m =>
    isDeepSeekFamily(familyOf(m.key)) && positiveCatalogServers(m.key, approved, env, now).length > 0)
  return {
    owner: true,
    cause: "owner",
    wait: catalogHasWorkingDeepSeek
      ? `${notePrefix}No DeepSeek model is allowed for Party yet, although a working DeepSeek model is available. Allow it in Teach/Settings or choose a model for this quest; Ichor will not silently spend a high model on everyday work.`
      : `${notePrefix}No allowed working DeepSeek model is available for everyday work. Allow a working DeepSeek model or choose a model for this quest; Ichor will not silently spend a high model.`,
  }
}

function routeExplicitModel(
  p: Project,
  model: string,
  whyText: string,
  approved: readonly Server[],
  env: RoutingEnv,
  now: number,
  assessment: AssessmentSummary,
): TaskRoute | Wait {
  if (!runnableServers(model, approved, env, now).length) return noServerWait(model, approved, env)
  if (!isLimited(model, env)) return { model, modelSource: "owner", modelWhy: whyText }
  const runnableParty = allowedFor(p, "party").filter(m => runnableServers(m, approved, env, now).length > 0)
  if (p.fallback === "auto") {
    const eligible = assessment.everyday
      ? orderedDeepSeek(p, approved, env, now).free
      : (assessment.hardOrRisky ? runnableParty.filter(isStrongModel) : runnableParty).filter(m => !isLimited(m, env))
    const alt = eligible[0]
    if (alt) {
      return {
        model: alt,
        modelSource: "owner",
        modelWhy: `${label(model, env.list.models)} is at its limit; automatically switched to ${label(alt, env.list.models)}.`,
      }
    }
    return {
      owner: true,
      cause: "limit",
      wait: `The chosen model ${model} has reached its limit and no eligible fallback is free. Wait until it resets or choose another model.`,
    }
  }
  return limitWait("party", model, assessment.hardOrRisky ? runnableParty.filter(isStrongModel) : runnableParty)
}

/** Routes a task to an eligible model or returns an actionable Wait with cause. */
export function routeTask(
  p: Project,
  t: Partial<Task> & { title: string; brief: string },
  q?: Partial<Quest>,
  env?: RoutingEnv,
): TaskRoute | Wait {
  const e = env ?? defaultEnv(p)
  const now = Date.now()
  const approved = approvedServers(p, e.servers)
  const assessment = readAssessment(t, q)

  const own = q?.own?.party?.trim() || undefined
  const instead = allow(p, "party", q?.instead?.party)
  if (own && (!instead || !isLimited(own, e)))
    return routeExplicitModel(p, own, "Owner chose this model for this quest.", approved, e, now, assessment)
  if (instead) return routeExplicitModel(p, instead, "Using the deliberate replacement model chosen for this quest.", approved, e, now, assessment)

  const rawSource = (t as { modelSource?: unknown }).modelSource
  const isOwnerNamed = rawSource === "owner" || (rawSource !== "automatic" && rawSource !== "rule" && !t.rule)
  const named = isOwnerNamed ? allow(p, "party", t.model) : undefined
  if (named) return routeExplicitModel(p, named, "Owner-named model allowed for this task.", approved, e, now, assessment)

  const taskTokens = tokensOf(`${t.title} ${t.brief}`)
  const marked = resolveMarkedRule(e.rules, t.rule)
  const orderedRules = e.rules.filter(r => ruleApplies(r, taskTokens, assessment.hardOrRisky))
  // A Leader can recognize a topic without matching words, but cannot reorder
  // the owner's cards or carry an everyday choice into risky work.
  if (!orderedRules.length && marked && !assessment.hardOrRisky) orderedRules.push(marked)

  let firstUnusable: { rule: RuleMark; stands: Stands; hitModel?: string } | undefined
  for (const rule of orderedRules) {
    const res = resolveRule(p, rule, approved, e, now)
    if (res.ok) {
      return firstUnusable
        ? {
            model: res.model,
            rule: firstUnusable.rule,
            stands: firstUnusable.stands,
            modelSource: "rule",
            modelWhy: `${firstUnusable.stands.for} is unavailable (${firstUnusable.stands.why}); using next matching owner rule "${rule.name}".`,
          }
        : { model: res.model, rule: markOf(rule), modelSource: "rule", modelWhy: `Matched owner rule "${rule.name}" (${rule.id}).` }
    }
    if (!firstUnusable) {
      firstUnusable = { rule: markOf(rule), stands: { for: res.forName, why: res.why }, hitModel: res.hitModel }
    }
    if (res.why === "limit" && p.fallback === "ask" && res.hitModel && !isEverydayRule(rule)) {
      const allowedParty = allowedFor(p, "party").filter(m => runnableServers(m, approved, e, now).length > 0)
      return limitWait("party", res.hitModel, assessment.hardOrRisky ? allowedParty.filter(isStrongModel) : allowedParty)
    }
  }

  if (firstUnusable?.stands.why === "limit" && firstUnusable.hitModel && p.fallback !== "auto") {
    const firstRule = orderedRules[0]
    if (assessment.everyday && firstRule && isEverydayRule(firstRule)) {
      return routeEverydayPool(p, approved, e, now, assessment, { rule: firstUnusable.rule, stands: firstUnusable.stands })
    }
    const allowedParty = allowedFor(p, "party").filter(m => runnableServers(m, approved, e, now).length > 0)
    return limitWait("party", firstUnusable.hitModel, assessment.hardOrRisky ? allowedParty.filter(isStrongModel) : allowedParty)
  }

  const unusable = firstUnusable ? { rule: firstUnusable.rule, stands: firstUnusable.stands } : undefined
  if (assessment.everyday) return routeEverydayPool(p, approved, e, now, assessment, unusable)
  if (assessment.hardOrRisky) {
    const why = assessment.risk === "high"
      ? `High-risk work${assessment.riskWhy ? ` (${assessment.riskWhy})` : ""}: strong model required.`
      : `Hard work (hard ${assessment.hard}): strong model required.`
    return routeStrongPool(p, approved, e, now, why, false, unusable)
  }
  if (assessment.intermediate) {
    return routeStrongPool(p, approved, e, now, "Intermediate difficulty (hard 3, low risk): using strong model by default.", false, unusable)
  }
  return routeStrongPool(p, approved, e, now, "Incomplete task assessment: using strong model conservatively.", true, unusable)
}

function angelExplicit(
  p: Project,
  model: string,
  approved: readonly Server[],
  strongRunnable: readonly string[],
  env: RoutingEnv,
  now: number,
  order: (list: readonly string[]) => string[],
): { model: string } | Wait {
  if (!isStrongModel(model))
    return { owner: true, cause: "owner", wait: `The Angel needs a strong model. Choose a strong Angel for this quest instead of ${label(model, env.list.models)}.` }
  if (!runnableServers(model, approved, env, now).length) return noServerWait(model, approved, env)
  if (!isLimited(model, env)) return { model }
  if (p.fallback === "auto") {
    const alt = order(strongRunnable).find(m => !isLimited(m, env))
    if (alt) return { model: alt }
    return { owner: true, cause: "limit", wait: "Every allowed strong Angel model has reached its limit. Wait until it resets or allow another strong Angel model." }
  }
  return limitWait("judge", model, order(strongRunnable))
}

/**
 * Routes the Angel independently from Party: always strong (never a cheap party fallback),
 * honors explicit owner Angel policy, and prefers a different strong base model when permitted.
 */
export function routeAngel(p: Project, q: Partial<Quest>, built: string[], env?: RoutingEnv): { model: string } | Wait {
  const e = env ?? defaultEnv(p)
  const now = Date.now()
  const approved = approvedServers(p, e.servers)
  const builtKeys = new Set(built.map(m => splitModel(m).key).filter(Boolean))

  const judgeAllowed = allowedFor(p, "judge")
  const strongJudge = judgeAllowed.filter(isStrongModel)
  const strongRunnable = strongJudge.filter(m => runnableServers(m, approved, e, now).length > 0)
  const orderForIndependence = (candidates: readonly string[]) => [
    ...candidates.filter(m => !builtKeys.has(splitModel(m).key)),
    ...candidates.filter(m => builtKeys.has(splitModel(m).key)),
  ]

  const own = q?.own?.judge?.trim() || undefined
  if (own) return angelExplicit(p, own, approved, strongRunnable, e, now, orderForIndependence)

  const instead = allow(p, "judge", q?.instead?.judge)
  if (instead) return angelExplicit(p, instead, approved, strongRunnable, e, now, orderForIndependence)

  if (!judgeAllowed.length) {
    return { wait: "No model is chosen for the Angel. Choose one in the settings of the workspace.", owner: true, cause: "owner" }
  }
  if (!strongJudge.length) {
    return {
      owner: true,
      cause: "owner",
      wait: "The Angel needs a strong model and cannot use a cheap fallback. Choose a strong Angel model in workspace settings.",
    }
  }

  const planJudge = allow(p, "judge", q?.plan?.judge)
  const orderedStrong = planJudge && isStrongModel(planJudge)
    ? [planJudge, ...strongJudge.filter(m => m !== planJudge)]
    : strongJudge
  const runnable = orderedStrong.filter(m => runnableServers(m, approved, e, now).length > 0)
  if (!runnable.length) return noServerWait(orderedStrong[0]!, approved, e)

  const primary = runnable[0]!
  const independentFree = runnable.find(m => !isLimited(m, e) && !builtKeys.has(splitModel(m).key))
  const anyFree = runnable.find(m => !isLimited(m, e))

  if (builtKeys.has(splitModel(primary).key) && p.fallback !== "ask" && independentFree) {
    return { model: independentFree }
  }
  if (!isLimited(primary, e)) return { model: primary }
  if (p.fallback === "auto") {
    const alt = independentFree ?? anyFree
    if (alt) return { model: alt }
    return {
      owner: true,
      cause: "limit",
      wait: "Every allowed strong Angel model has reached its limit. Allow another strong Angel model or wait until it resets.",
    }
  }
  return limitWait("judge", primary, orderForIndependence(runnable))
}
