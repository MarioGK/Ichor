import type { Load } from "./types.ts"

export type Build = "independent" | "typescript" | "dotnet" | "phone"

export type ComparisonBuild = "dotnet"

export function busyProof(server: string, report: string) {
  const reason = /^@busy-reason (candidate|job|preempted)$/m.exec(report)?.[1]
  const wait = reason === "candidate" ? `Server ${server} is already compiling this revision.`
    : reason === "preempted" ? `The check on ${server} was interrupted. Waiting to retry.`
    : `Server ${server} is finishing another job.`
  return { wait, cause: "room" as const, ...(reason && { reason }) }
}

export function plannedBuild(command: string): Build | undefined {
  if (/(?:^|[\s/;&|("'=])dotnet\s+(?:build|run|test|publish|msbuild|pack|watch)\b/i.test(command)) return "dotnet"
  if (/(?:^|[\s/;&|("'=])(?:tsc|tsgo)(?:\.js)?(?:\s|$|[;&|)"'])/.test(command)) return "typescript"
  if (/(?:^|[\s/;&|("'])bun\s+(?:(?:run\s+)?phone|(?:\.\/)?deploy\/phone\.ts)(?:\s|$|[;&|)"'])/.test(command)) return "phone"
}

export function buildBudget(load: Load, rented: boolean, independent = false) {
  const spare = Math.max(1, Math.floor((load.cores - load.load1) * (rented ? 1 : 0.75)))
  const minimum = Math.min(Math.floor(load.cores / 10), Math.floor(load.cores - load.load1))
  return { concurrent: Math.max(1, Math.floor(spare / (independent ? 2 : 8))), cpus: Math.min(8, Math.max(minimum, spare)) }
}

export const startupLock = `if [[ "\${ICHOR_DOTNET_CANDIDATE:-}" =~ ^[0-9a-f]{64}$ ]]; then
  # A fresh controller can see a quiet CPU reading before the first build
  # spins up. Give that checkout five seconds, then return an ordinary wait.
  exec 5>"$root/done/dotnet-$ICHOR_DOTNET_CANDIDATE.lock"
  flock -w 5 5 || { echo "@busy-reason candidate" >&2; echo @busy; exit 0; }
fi`

export const buildScope = `scope=(systemd-run --user --scope -q --expand-environment=no -p CPUWeight=100)
if [[ "\${ICHOR_BUILD_CPUS:-}" =~ ^[1-8]$ ]]; then
  count="$ICHOR_BUILD_CPUS"
  if [[ "\${DOTNET_PROCESSOR_COUNT:-}" =~ ^[1-8]$ && "$DOTNET_PROCESSOR_COUNT" -lt "$count" ]]; then count="$DOTNET_PROCESSOR_COUNT"; fi
  export DOTNET_PROCESSOR_COUNT="$count" MSBUILDDISABLENODEREUSE=1
  scope+=(-p "CPUQuota=\${count}00%")
fi
if ! "\${scope[@]}" true >/dev/null 2>&1; then scope=(); fi`
