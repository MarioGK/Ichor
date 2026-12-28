import { automationPaused, documentRevision, get, manualOnly, state } from "../store.ts"

export const freshnessMs = 60_000
type Reading = {
  model: string; revision: number; at: number; exhausted: boolean
  since: number; until?: number
}
const readings = new Map<string, Reading>()

/** Only the current worker's dated provider reports count. A cached reset,
 * a provider-wide percentage or another poll of the same turn adds no time. */
export function recordPartyQuota(project: string, model: string, exhausted: boolean, at: number, until?: number) {
  const p = get("project", project), now = Date.now()
  if (manualOnly || automationPaused || !state.ok || !p || p.archived || model !== p.models.party || !Number.isSafeInteger(at) ||
    at > now || now - at > freshnessMs || until !== undefined && (!Number.isSafeInteger(until) || until <= now)) return
  const revision = documentRevision("project", project)
  const prior = readings.get(project)
  if (prior && prior.revision === revision && (at < prior.at || at === prior.at && prior.exhausted === exhausted)) return
  const continuous = prior && prior.revision === revision && prior.model === model && prior.exhausted === exhausted &&
    at - prior.at <= freshnessMs && (prior.until === undefined || prior.until >= at)
  readings.set(project, { model, revision, at, exhausted, until, since: continuous ? prior.since : at })
}

export function partyQuota(project: string, authorizedAt = 0) {
  const reading = readings.get(project), p = get("project", project), now = Date.now()
  if (reading && state.ok && p && !p.archived && p.models.party === reading.model &&
    reading.revision === documentRevision("project", project) && reading.at <= now &&
    now - reading.at <= freshnessMs && (reading.until === undefined || reading.until > now)) {
    if (reading.at < authorizedAt) return
    if (reading.since >= authorizedAt) return reading
    // A pre-authorization run of reports cannot supply the first sample.
    const first = { ...reading, since: reading.at }
    readings.set(project, first)
    return first
  }
  readings.delete(project)
}
