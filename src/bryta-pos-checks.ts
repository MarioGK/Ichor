/** The Bryta checks of the conditional transfer in the POS, which each compiled the host and the POS again.
 * Only these exact commands are known. One other character, and the command keeps its own checkout. Decides only. */
import type { Step } from "./release-checks.ts"
import type { Prove } from "./types.ts"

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

/** Only these two exact requests, on this side. A normalized Journey command alone does not establish a pair. */
export function posPairs(wants: readonly Prove[]) {
  const exact = new Set(wants.filter(w => !w.before && !w.exit && !w.files?.length).map(w => w.run))
  return POS_PROFILES.flatMap(profile => {
    const journey = `${limited} dotnet run --project tests/Bryta.Journey -c Release --no-build -- --pos-conditional ${profile}`
    const direct = posCommand(profile)
    return exact.has(journey) && exact.has(`${host} && ${pos} && ${direct}`) ? [{ profile, journey, direct }] : []
  })
}

/** The handler in Bryta 88af70a86 calls the very same executable via bash, waits and returns its exit code.
 * Pin only that handler. A retry cannot inherit a previous attempt's directory, log or receipt. Verify the
 * evidence when Journey ends and again when the direct check is due, after any intervening suites.
 *
 * A failure is only passed on when the script itself ended twice with exit 1 for the same stated reason. Then the direct
 * check fails too, without two more hosts. Any other failure keeps the direct check. A failure never becomes a success. */
export const posCoverage = `declare -A pos_stamp=() pos_receipt=() pos_fault=() pos_broken=()
pos_pinned() {
  local handler=tests/Bryta.Journey/Program.cs script=${proof}
  [[ "$(git rev-parse HEAD)" = "$CHECKOUT" ]] && git diff --quiet HEAD -- "$script" "$handler" || return 1
  [[ -f "$script" && -x "$script" && ! -L "$script" && -f "$handler" && ! -L "$handler" ]] || return 1
  [[ "$(head -n1 "$script")" = '#!/usr/bin/env bash' ]] || return 1
  [[ "$(sed -n '/^if (args is \\["--pos-conditional"/,/^}/p' "$handler" | sha256sum)" = '234af5f9851d0781b70e9c8b1b9936b1cd62ad826d4b49360a2fca9e7269ec31  -' ]] || return 1
}
pos_digest() {
  local p=$1 stamp=\${pos_stamp[$1]} out="$(pwd -P)/artifacts/proof/q106/$CHECKOUT/$1" file
  pos_pinned && [[ "$(realpath "$out")" = "$out" ]] || return 1
  local files=("$out/combined-sha.txt")
  if [ "$p" = disabled ]; then files+=("$out/report-dedicated.json" "$out/report-common.json"); else files+=("$out/report.json"); fi
  for file in "\${files[@]}"; do [[ -f "$file" && -s "$file" && ! -L "$file" && "$file" -nt "$stamp" ]] || return 1; done
  cmp -s "$out/combined-sha.txt" - <<<"$CHECKOUT" || return 1
  [[ "$(grep -ac '^pos conditional proof ok:' "$stamp.log")" = 1 ]] || return 1
  grep -aFxq "pos conditional proof ok: profile=$p sha=$CHECKOUT evidence=$out" "$stamp.log" || return 1
  sha256sum "$stamp.log" "\${files[@]}"
}
pos_said() {
  [ "$1" = 1 ] && pos_pinned && ! grep -aq '^pos conditional proof ok:' "$2" || return 1
  # Preserve HTTP status, amounts and step numbers. Only elapsed time varies between identical attempts.
  grep -aE '^(pos-conditional-proof: |report check failed |mint pairing code failed|POS journey [A-Za-z0-9_:-]+ FAILED: )' "$2" | sed -E 's/ after [0-9]+ ms$/ after # ms/'
}
pos_journey() {
  local p=$1 out="$(pwd -P)/artifacts/proof/q106/$CHECKOUT/$1" stamp digest fresh=1 code=0 said
  shift
  pos_receipt[$p]= pos_broken[$p]=
  if [[ -e "$out" || -L "$out" ]]; then fresh=; fi
  if ! stamp=$(mktemp "$HOME/pos-$p.XXXXXXXX"); then "$@"; return $?; fi
  pos_stamp[$p]=$stamp
  "$@" 2>&1 | tee "$stamp.log" || code=$?
  if [ "$code" != 0 ]; then
    said=$(pos_said "$code" "$stamp.log" 2>/dev/null) || said=
    if [ -n "$said" ] && [ "$said" = "\${pos_fault[$p]:-}" ]; then pos_broken[$p]=$said; fi
    pos_fault[$p]=$said
    return "$code"
  fi
  if [ -n "$fresh" ] && digest=$(pos_digest "$p" 2>/dev/null); then pos_receipt[$p]=$digest; fi
  return 0
}
reuse_pos() {
  local digest
  [[ -n "\${pos_receipt[$1]:-}" ]] && digest=$(pos_digest "$1" 2>/dev/null) && [[ "$digest" = "\${pos_receipt[$1]}" ]] || return 1
  printf 'Journey ran the direct POS check.\\n'
  cat "\${pos_stamp[$1]}.log"
}
same_pos_failure() {
  [[ -n "\${pos_broken[$1]:-}" && "$(pos_said 1 "\${pos_stamp[$1]}.log" 2>/dev/null)" = "\${pos_broken[$1]}" ]] || return 1
  printf 'Journey ran the direct POS check twice, and it ended the same way both times.\\n'
  cat "\${pos_stamp[$1]}.log"
}`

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
