/** The Bryta checks of the conditional transfer in the POS, which each compiled the host and the POS again.
 * Only these exact commands are known. One other character, and the command keeps its own checkout. Decides only. */
import type { Step } from "./release-checks.ts"

const limited = ".agents/skills/bryta-build/scripts/limited.sh"
const host = `${limited} dotnet build src/Bryta.Host -c Release`
const pos = `${limited} dotnet build src/Bryta.Pos -c Release`
const proof = ".agents/skills/bryta-journey/scripts/pos-conditional-proof.sh"
const startup = ".agents/skills/bryta-debugging/scripts/host-startup.sh 300 --release --no-build"
const REPORTED = "warning [A-Z]{2,}[0-9]+|error [A-Z]{2,}[0-9]+"

export const POS_PROFILES = ["enabled", "disabled", "prerequisite"] as const
export type PosProfile = typeof POS_PROFILES[number]

const known = new Map<string, Step[]>([
  [`bash -c '${limited} dotnet build Bryta.slnx -c Release > /tmp/bryta-release-proof-$$.log 2>&1; st=$?; tail -n 60 /tmp/bryta-release-proof-$$.log; if [ $st -ne 0 ]; then exit $st; fi; if grep -Eq "${REPORTED}" /tmp/bryta-release-proof-$$.log; then echo "build reported warnings or errors"; exit 1; fi; echo "release build: 0 warnings, 0 errors"'`,
    [{ build: true }, { clean: true }]],
  [`${host} && ${startup} && echo "host-startup: healthy, no BUI/fail/crit"`, [{ startup: true, seconds: 300 }]],
  ...POS_PROFILES.map(profile => [`${host} && ${pos} && ${proof} ${profile}`, [{ pos: profile }]] as [string, Step[]]),
])

/** The steps of one of these commands. The solution holds both projects, so its one build serves them all. */
export const posSteps = (run: string): Step[] | undefined => known.get(run)?.map(step => ({ ...step }))

/** By itself such a check needs less than the solution, so it shares only when there is somebody to share with. */
export const onlyShared = (steps: readonly Step[]) => steps.some(s => s.pos || s.clean || s.seconds)

/** Not inside `limited.sh`: the script takes its own share for the POS and starts its own host. */
export const posCommand = (profile: PosProfile) => `${proof} ${profile}`
export const startupCommand = `${limited} ${startup}`

/** Shell: reads the whole log of the one build. A log that is missing or cannot be read is no proof of zero warnings.
 * The last line names these exact warnings, in letters, so another warning on main is never taken for the same fault. */
export const zeroWarnings = `zero_warnings() {
  local code=0 lines
  if [ ! -s "$HOME/build.log" ]; then echo 'FAIL The build left no log.'; return 1; fi
  grep -aEq '${REPORTED}' "$HOME/build.log" || code=$?
  if [ "$code" = 1 ]; then echo 'release build: 0 warnings, 0 errors'; return 0; fi
  if [ "$code" != 0 ]; then echo 'FAIL The log of the build could not be read.'; return 1; fi
  lines=$(grep -aE '${REPORTED}' "$HOME/build.log" | sed -E "s#$PWD/##g; s/\\([0-9,]+\\)//" | sort -u)
  printf '%s\\n' "$lines"
  echo "FAIL build reported warnings or errors: $(sha256sum <<<"$lines" | cut -c1-16 | tr 0-9 g-p)"
  return 1
}`
