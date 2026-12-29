/** Scoped Bryta solution selection (full, backend, POS, mobile). Decides and formats shell only; no store or I/O. */

export const BRYTA_SOLUTIONS = {
  full: "Bryta.slnx",
  backend: "Bryta.Backend.slnx",
  pos: "Bryta.Pos.slnx",
  mobile: "Bryta.Mobile.slnx",
} as const

export type BrytaSolution = keyof typeof BRYTA_SOLUTIONS

const SOLUTION_BY_FILE = new Map<string, BrytaSolution>([
  ["Bryta.slnx", "full"],
  ["Bryta.Backend.slnx", "backend"],
  ["Bryta.Pos.slnx", "pos"],
  ["Bryta.Mobile.slnx", "mobile"],
])

/** Recognizes exact limited Release build invocations for Bryta solutions and top-level host/POS projects. */
export function parseBrytaBuild(part: string, limited: string): { solution: BrytaSolution; locked?: boolean } | undefined {
  const prefix = `${limited} dotnet build `
  if (!part.startsWith(prefix)) return
  const rest = part.slice(prefix.length)
  const locked = rest.endsWith(" -c Release -p:RestoreLockedMode=true")
  const plain = rest.endsWith(" -c Release")
  if (!locked && !plain) return
  const target = rest.slice(0, rest.length - (locked ? " -c Release -p:RestoreLockedMode=true".length : " -c Release".length))
  const direct = SOLUTION_BY_FILE.get(target)
  if (direct) return { solution: direct, ...(locked && { locked: true }) }
  if (target === "src/Bryta.Pos" || target === "src/Bryta.PosAgent") return { solution: "pos", ...(locked && { locked: true }) }
  if (target === "src/Bryta.Host" || target === "src/Bryta.Modules" || target === "src/Bryta.Platform") {
    return { solution: "backend", ...(locked && { locked: true }) }
  }
}

export type SolutionNeed = {
  build?: true
  solution?: BrytaSolution
  startup?: true
  journey?: string
  pos?: string
  clean?: true
  baseline?: unknown
}

/** Chooses the narrowest solution that covers every compiling step in a shared pre-Angel run. */
export function selectSharedSolution(steps: readonly SolutionNeed[]): BrytaSolution {
  let needBackend = false, needPos = false, needMobile = false, needFull = false
  for (const s of steps) {
    if (s.clean) needFull = true
    if (s.pos) { needPos = true; needBackend = true }
    if (s.startup || s.journey || s.baseline) needBackend = true
    if (s.solution === "full") needFull = true
    else if (s.solution === "backend") needBackend = true
    else if (s.solution === "pos") needPos = true
    else if (s.solution === "mobile") needMobile = true
    else if (s.build) needFull = true
  }
  const areas = Number(needBackend) + Number(needPos) + Number(needMobile)
  if (needFull || areas > 1 || areas === 0) return "full"
  if (needPos) return "pos"
  if (needMobile) return "mobile"
  return "backend"
}

/** Shell command that builds the scoped solution when present in the checkout, else falls back to Bryta.slnx. */
export function scopedBuildCommand(limited: string, solution: BrytaSolution, locked: boolean): string {
  const extra = locked ? " -p:RestoreLockedMode=true" : ""
  const file = BRYTA_SOLUTIONS[solution]
  if (solution === "full") return `${limited} dotnet build ${file} -c Release${extra}`
  return `bryta_build ${file} ${limited} dotnet build __SLNX__ -c Release${extra}`
}

/** Shell helper resolving a scoped .slnx when present in the checkout, otherwise Bryta.slnx. */
export const scopedBuildShell = `bryta_build() {
  local want=$1 target=$1
  shift
  [ -f "$want" ] || target=Bryta.slnx
  local args=() a
  for a in "$@"; do
    if [ "$a" = "__SLNX__" ]; then args+=("$target"); else args+=("$a"); fi
  done
  "\${args[@]}"
}`

/** Emits Bash inside nativeRelease that selects release_slnx and run_host_startup from the actual diff + requested steps. */
export function releaseSolutionShell(opts: { needsFull: boolean; needsBackend: boolean; needsPos: boolean; needsMobile: boolean }) {
  return `  release_slnx=Bryta.slnx
  run_host_startup=1
  if ${opts.needsFull ? "true" : "changed 'src/Bryta.Core/**' 'Directory.Build.props' 'Directory.Packages.props' 'global.json' 'Bryta.slnx' '*packages.lock.json' ':(icase)*nuget.config'"}; then
    release_slnx=Bryta.slnx
  elif ${opts.needsBackend || opts.needsMobile ? "false" : "! changed . ':(exclude)src/Bryta.Pos/**' ':(exclude)src/Bryta.PosAgent/**' ':(exclude)deploy/pos/**' ':(exclude)Bryta.Pos.slnx' ':(exclude)docs/**' ':(exclude).agents/skills/**' ':(exclude)README.md'"} && [ -f Bryta.Pos.slnx ]; then
    release_slnx=Bryta.Pos.slnx
    run_host_startup=0
  elif ${opts.needsBackend || opts.needsPos ? "false" : "! changed . ':(exclude)bita/**' ':(exclude)Bryta.Mobile.slnx' ':(exclude)docs/**' ':(exclude).agents/skills/**' ':(exclude)README.md'"} && [ -f Bryta.Mobile.slnx ]; then
    release_slnx=Bryta.Mobile.slnx
    run_host_startup=0
  elif ${opts.needsPos || opts.needsMobile ? "false" : "! changed 'src/Bryta.Pos/**' 'src/Bryta.PosAgent/**' 'deploy/pos/**' 'Bryta.Pos.slnx' 'bita/**' 'Bryta.Mobile.slnx'"} && [ -f Bryta.Backend.slnx ]; then
    release_slnx=Bryta.Backend.slnx
  fi`
}
