/** A deadline ends Ichor's wait. The remote worker may still own its checkout. */
import { QUEUED_TURN, UNVERIFIED_SLEEP } from "../status/shared.ts"
import type { Wait } from "../models.ts"
import { disconnectedOnlyAgent, worker } from "../server-role.ts"
import { run } from "../servers.ts"
import { get } from "../store.ts"
import type { Project, Run, Server } from "../types.ts"
import type { KeptTask } from "./kept.ts"
import { originOf } from "./legacy-start.ts"
import { savedCopy } from "./owned-handoff.ts"
import { terminal } from "../worker-terminal-probe.ts"
import { sleepingCopy } from "../worker-backup.ts"

export const previousWorkerWait: Wait = {
  wait: "Waiting for the previous worker to finish and its work to be saved.", cause: "room", owner: false,
}

/** Draining stops new assignments. An existing connection can still report and preserve work. */
export const readableWorker = (s: Server, p: Project) => worker(s) && !disconnectedOnlyAgent(s) && s.load?.online !== false &&
  (!s.rented || (s.rented.project === p.id && s.rented.state === "awake")) &&
  (s.rented?.drain ? !!s.load?.online && !!s.agent?.connected && !s.agent.revoked : s.on)

const available = (s: Server | undefined, p: Project): s is Server => !!s?.load?.online && readableWorker(s, p)

const probes = new WeakMap<Run, { origin: string; until: number; queued?: boolean; read: Promise<string | undefined> }>()

export function queuedWait(t: KeptTask): Wait | undefined {
  if (t.parked?.verifyTerminal && t.run?.ended && !t.workerStart) {
    const q = get("quest", t.quest), project = q && get("project", q.project)
    const rental = get("server", t.run.server)?.rented
    if (project && rental?.state === "asleep" && rental.project === project.id)
      return sleepingCopy(project, t) ? undefined : { ...previousWorkerWait, wait: UNVERIFIED_SLEEP }
  }
  const probe = t.run && probes.get(t.run)
  if (probe?.queued && probe.until > Date.now()) return { ...previousWorkerWait, wait: QUEUED_TURN }
}

/** The revision also names the pickup branch. A completed follow-up must not reuse an earlier snapshot. */
export async function terminalRevision(p: Project, t: KeptTask, fresh = false): Promise<string | undefined> {
  const r = t.run, parked = t.parked
  if (!r?.branch || !r.thread || parked?.thread !== r.thread || parked.branch !== r.branch || parked.from !== r.server) return undefined
  const copy = savedCopy(p, t)
  if (copy) return copy
  const s = get("server", r.server)
  if (!available(s, p)) return undefined
  const origin = originOf(s, p)
  const last = probes.get(r)
  if (!fresh && last?.origin === origin && last.until > Date.now()) return last.read
  let timer: ReturnType<typeof setTimeout>
  const read: Promise<string | undefined> = Promise.race([
    run(s, terminal, { ID: p.id, BRANCH: r.branch, THREAD: r.thread, REPORT_QUEUE: "1" }, "", 30_000)
      .then(result => {
        if (result.lost) return
        if (!result.ok) return result.out.trim() === "@queued" ? "@queued" : undefined
        return /^@terminal ([a-f0-9]{16})$/.exec(result.out.trim())?.[1]
      }).catch(() => undefined),
    new Promise<undefined>(resolve => { timer = setTimeout(() => resolve(undefined), 32_000) }),
  ]).finally(() => clearTimeout(timer)).then(revision => {
    const now = get("server", r.server)
    if (probes.get(r)?.read !== read || !revision || !available(now, p) || originOf(now, p) !== origin) return undefined
    if (revision === "@queued") {
      probes.get(r)!.queued = true
      return undefined
    }
    probes.delete(r)
    return revision
  })
  probes.set(r, { origin, until: Date.now() + 35_000, read })
  return read
}
