/** What the starter of the trials and each trial both need. Loading it does nothing. */
import { readdirSync, readFileSync } from "node:fs"
import { join } from "node:path"

export function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
export function trialsIn() { return readdirSync(join(import.meta.dir, "trials")).filter(f => f.endsWith(".ts")).sort() }
/** The files that have this scenario. None when it stands here, and all of them when nobody has it. */
export function trialsWith(name = "") {
  const has = (f: string) => readFileSync(join(import.meta.dir, f), "utf8").includes(`scenario(${JSON.stringify(name)}`)
  const all = trialsIn(), mine = name ? all.filter(f => has(`trials/${f}`)) : all
  return mine.length || has("trial.ts") ? mine : all
}

export const root = process.env.ICHOR_TRIAL_ROOT ?? ""
