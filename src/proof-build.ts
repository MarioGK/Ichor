import type { Load } from "./types.ts"

export type Build = "independent" | "typescript" | "dotnet" | "bryta-startup" | "phone"

/** Only the planner can identify a generated old-side script. Its current
 * side just verifies HEAD. Every arbitrary command keeps ordinary detection. */
export type ComparisonBuild = "dotnet" | "bryta-startup"

export function busyProof(server: string, report: string) {
  const reason = /^@busy-reason (candidate|startup|job|preempted)$/m.exec(report)?.[1]
  const wait = reason === "candidate" ? `Server ${server} is already compiling this revision.`
    : reason === "startup" ? `Waiting for the Bryta host startup check on ${server} to finish.`
    : reason === "preempted" ? `The check on ${server} was interrupted. Waiting to retry.`
    : `Server ${server} is finishing another job.`
  return { wait, cause: "room" as const, ...(reason && { reason }) }
}

/** Scheduling hints only. Keep the original program, result and proof key intact. */
export function plannedBuild(command: string): Build | undefined {
  // Older hosts and explicitly pinned ports share a local listener.
  if (/\bbryta-debugging\/scripts\/host-startup\.sh\b/.test(command)) return "bryta-startup"
  if (/(?:^|[\s/;&|("'=])dotnet\s+(?:build|run|test|publish|msbuild|pack|watch)\b/i.test(command)) return "dotnet"
  if (/(?:^|[\s/;&|("'=])(?:tsc|tsgo)(?:\.js)?(?:\s|$|[;&|)"'])/.test(command)) return "typescript"
  if (/(?:^|[\s/;&|("'])bun\s+(?:(?:run\s+)?phone|(?:\.\/)?deploy\/phone\.ts)(?:\s|$|[;&|)"'])/.test(command)) return "phone"
}

/** Base parallelism on three quarters of the idle cores on a shared worker.
 * A single .NET build still gets up to a tenth of the host when busy. A
 * single-core quota can exceed the entire proof timeout on large projects. */
export function buildBudget(load: Load, rented: boolean, independent = false) {
  const spare = Math.max(1, Math.floor((load.cores - load.load1) * (rented ? 1 : 0.75)))
  // Bryta's build wrapper normally sees up to eight CPUs per checkout.
  const minimum = Math.min(Math.floor(load.cores / 10), Math.floor(load.cores - load.load1))
  // Independent TypeScript checks need fewer cores but still share the
  // worker's CPU budget. Mixed batches keep the larger reservation.
  return { concurrent: Math.max(1, Math.floor(spare / (independent ? 2 : 8))), cpus: Math.min(8, Math.max(minimum, spare)) }
}

/** A proof process can survive an Ichor restart and still own the fixed port.
 * Let its checkout finish. A busy port is no evidence of a failed check. */
export const startupLock = `if [[ "\${ICHOR_DOTNET_CANDIDATE:-}" =~ ^[0-9a-f]{64}$ ]]; then
  # A fresh controller can see a quiet CPU reading before the first build
  # spins up. Give that checkout five seconds, then return an ordinary wait.
  exec 5>"$root/done/dotnet-$ICHOR_DOTNET_CANDIDATE.lock"
  flock -w 5 5 || { echo "@busy-reason candidate" >&2; echo @busy; exit 0; }
fi
unset ICHOR_BRYTA_STARTUP_LOCK
if [ "\${ICHOR_BRYTA_STARTUP:-}" = step ]; then
  export ICHOR_BRYTA_STARTUP_LOCK="$shop/bryta-startup.lock"
elif [ "\${ICHOR_BRYTA_STARTUP:-}" = 1 ]; then
  exec 6>"$shop/bryta-startup.lock"
  # A previous checkout can be finishing its cleanup after a restart.
  # Avoid losing a full release turn over this short handoff.
  flock -w 5 6 || { echo "@busy-reason startup" >&2; echo @busy; exit 0; }
fi`

/** A separate process group can include the compiler, MSBuild and its
 * children. Constrain the group as well as the runtime's own parallelism.
 * An operator's lower limit survives, including on workers without systemd. */
export const buildScope = `scope=(systemd-run --user --scope -q --expand-environment=no -p CPUWeight=100)
if [[ "\${ICHOR_BUILD_CPUS:-}" =~ ^[1-8]$ ]]; then
  count="$ICHOR_BUILD_CPUS"
  for cap in "\${DOTNET_PROCESSOR_COUNT:-}" "\${BRYTA_CPUS:-}"; do
    if [[ "$cap" =~ ^[1-8]$ && "$cap" -lt "$count" ]]; then count="$cap"; fi
  done
  export DOTNET_PROCESSOR_COUNT="$count" BRYTA_CPUS="$count" MSBUILDDISABLENODEREUSE=1
  scope+=(-p "CPUQuota=\${count}00%")
fi
if ! "\${scope[@]}" true >/dev/null 2>&1; then scope=(); fi`
