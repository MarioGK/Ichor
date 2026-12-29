/**
 * Quick answers while one works: runs only the checks whose inputs are not exactly those of their last pass.
 *
 *   bun deploy/affected.ts               run what is needed
 *   bun deploy/affected.ts --list        only say what would run, and why
 *   bun deploy/affected.ts --why NAME    the inputs of the checks whose name holds NAME
 *   --base REF    also run checks affected by the diff against REF    --only TEXT    look at some checks only    --all    run all and remember
 *
 * It ends with 0 when all is known to pass, 1 when something fails, 75 when files changed under a running check. It is no release proof:
 * `bun run starts`, the full `bun x tsc --noEmit` and the whole `bun run check` stay as they are.
 */
import { join } from "node:path"
import { checkParts } from "./check.ts"
import { Ledger, type Choice } from "./affected-ledger.ts"
import { ownTmp } from "./own-tmp.ts"
import { limit, runParts, tracker, type RunPart } from "./side.ts"
import { refuseInWriter } from "./writer.ts"

export type Options = { base?: string; all?: boolean; list?: boolean; jobs?: number }
const seconds = (ms: number) => `${(ms / 1000).toFixed(1)}s`

function tally(choices: Choice[]) {
  const why = new Map<string, number>()
  for (const c of choices) { const w = c.why.replace(/^unresolved (read|import) in .*/, "unresolved $1").replace(/^(?:something changed, and )?every file counts.*/, "every file counts for them").replace(/^\S+ differs/, "an input differs"); why.set(w, (why.get(w) ?? 0) + 1) }
  return [...why].sort((a, b) => b[1] - a[1]).map(([w, n]) => `${n} ${w}`).join(", ")
}

/** Runs what is needed of `parts` and returns the exit code. */
export async function runAffected(root: string, parts: readonly RunPart[], opts: Options = {}): Promise<number> {
  const began = performance.now(), ledger = await Ledger.open(root, parts), choices = ledger.choose(parts, opts)
  const run = choices.filter(c => c.run), rest = choices.filter(c => !c.run)
  // What failed comes first, then what looks at the least: it is the closest to the change.
  const sizes = new Map(run.map(c => [c, c.reach.whole ? Infinity : c.reach.marks.reduce((n, m) => n + m, 0)])), size = (c: Choice) => sizes.get(c)!
  run.sort((a, b) => Number(b.why === "failed last time") - Number(a.why === "failed last time") || (size(a) === size(b) ? 0 : size(a) - size(b)))
  if (opts.list) for (const c of run) console.log(`RUN  ${c.part.name}: ${c.why}`)
  console.log(`${run.length} of ${parts.length} checks ${opts.list ? "would run" : "run"}${run.length ? ` (${tally(run)})` : ""}. ${rest.length} rest${rest.length ? ` (${tally(rest)})` : ""}. Chosen in ${seconds(performance.now() - began)}.`)
  if (opts.list || !run.length) return 0

  const track = tracker()
  const first = await runParts(run.map(c => c.part), opts.jobs ?? limit(2), track)
  let results = first
  const again = run.filter(c => results.some(r => r.name === c.part.name && !r.ok) && !c.part.name.startsWith("tsc"))
  if (again.length && again.length <= 6 && !track.stopping) {
    console.log(`\nOnce more, alone: ${again.map(c => c.part.name).join(", ")}`)
    const second = await runParts(again.map(c => c.part), 1, track)
    for (const r of second) if (r.ok) console.log(`${r.name} passed on retry and will run again next time.`)
    results = results.map(r => second.find(s => s.name === r.name) ?? r)
  }
  // A pass on retry is not stable. Remember only the first attempt, after all the checks finish.
  const moved = ledger.keepBatch(choices, first)
  const failed = results.filter(r => !r.ok), shaky = [...new Set(moved)].filter(n => !failed.some(f => f.name === n))
  console.log(`\n${results.length - failed.length}/${results.length} affected checks passed in ${seconds(performance.now() - began)}. ${rest.length} were not run. This is no release proof.`)
  if (failed.length) { console.error(`Failed: ${failed.map(r => r.name).join(", ")}`); return 1 }
  if (shaky.length) { console.error(`Files changed while these ran, so their pass does not count. Run it again: ${shaky.join(", ")}`); return 75 }
  return 0
}

if (import.meta.main) {
  const root = join(import.meta.dir, ".."), args = process.argv.slice(2), opts: Options = {}
  let only: string | undefined, why: string | undefined
  const usage = (what: string): never => { console.error(`${what}\nbun deploy/affected.ts [--list] [--why NAME] [--base REF] [--only TEXT] [--jobs N] [--all]`); process.exit(2) }
  if (args[0] === "--") args.shift()
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!, value = () => {
      const next = args[++i]
      return next && !next.startsWith("--") ? next : usage(`${a} needs a value.`)
    }
    if (a === "--list") opts.list = true
    else if (a === "--all") opts.all = true
    else if (a === "--base") opts.base = value()
    else if (a === "--only") only = value()
    else if (a === "--why") why = value()
    else if (a === "--jobs") {
      const n = Number(value())
      if (!Number.isInteger(n) || n < 1) usage("--jobs needs a positive integer.")
      opts.jobs = n
    }
    else usage(`Unknown: ${a}`)
  }
  if (process.env.ICHOR_PROOF) usage("A release proof runs everything: bun run check.")
  refuseInWriter(root)
  if (!opts.list && !why) await ownTmp()
  const all = checkParts(), parts = only ? all.filter(p => p.name.includes(only)) : all
  if (!parts.length) usage(`No check has ${only} in its name.`)
  if (only) console.log(`Looking only at ${parts.length} of ${all.length} checks with "${only}" in the name.`)
  if (why) {
    const matching = parts.filter(p => p.name.includes(why))
    const ledger = await Ledger.open(root, matching), found = ledger.choose(matching, opts)
    if (!found.length) usage(`No check has ${why} in its name.`)
    for (const c of found) console.log(`${c.part.name}: ${c.run ? "runs" : "rests"}, ${c.why}\n${c.reach.whole ? `  every file: ${c.reach.whole}` : ledger.graph.filesOf(c.reach).filter(f => ledger.graph.now.files.has(f)).map(f => `  ${f}`).join("\n")}`)
  } else process.exit(await runAffected(root, parts, opts))
}
