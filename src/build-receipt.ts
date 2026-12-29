/** A resumed native build may have finished after the connection closed.
 * This script only reads the worker's atomic result, never starts a build. */
import type { Ran } from "./servers.ts"
import type { ProofFile, Server } from "./types.ts"

export type BuildAttempt = { server: string; instance?: string; started: number }
export type NativeDispatch = (run: { key: string; cmd: string; role: "before" | "now" }) => {
  source?: { on: Server; started: number; id?: string }
  active: () => boolean
  start: (on: Server) => string | undefined
} | undefined

export function sameWorker(on: Server, current?: Server) {
  return !!current?.on && current.id === on.id && current.ssh === on.ssh && current.only !== "gods"
    && current.rented?.instance === on.rented?.instance && (!current.rented || current.rented.state === "awake")
}

const LOCK_SECONDS = 18

/** A worker reports a held lock after one full read. Follow the exact original
 * attempt for at most five reads without starting another checkout or rewriting
 * the quest timeline. A lost follow-up is not evidence that the lock opened. */
export async function followBuildReceipt(key: string, follow: boolean, current: () => boolean, read: () => Promise<Ran | undefined>) {
  let held: Ran | undefined
  for (let i = 0; i < 5 && current(); i++) {
    const started = Date.now()
    const result = await read()
    if (!result?.ok || result.lost) return held ?? result
    if (!follow || result.out.trim() !== `@running ${key}`) return result
    held = result
    // An early or malformed reply must never cause a tight polling loop.
    if (Date.now() - started < (LOCK_SECONDS - 1) * 1000) break
  }
  return held
}

export const readBuildReceipt = `set -e
[[ "$READ_PROOF" =~ ^(literal-)?[0-9a-f]{64}$ ]] || exit 1
base="$HOME/ichor/proofs/done/$READ_PROOF"
[ -f "$base.lock" ] && [ ! -L "$base.lock" ] || exit 0
exec 8<"$base.lock"
flock -s -w ${LOCK_SECONDS} -E 42 8 || {
  [ "$?" = 42 ] || exit 1
  if [ -n "\${LOCK_LIFETIME:-}" ]; then
    [[ "$LOCK_LIFETIME" =~ ^[1-9][0-9]*$ ]] || exit 1
    start=$(stat -Lc %Y /dev/fd/8)
    age=$(($(date +%s) - start))
    (( age >= 0 && age < LOCK_LIFETIME )) || exit 0
  fi
  echo "@running $READ_PROOF"
  exit 0
}
[ "\${READ_RELEASE:-}" != "lock" ] || exit 0
case "$ROLE" in
  now)
    f="$base.e0"
    if [ "$SAME_ATTEMPT" = 1 ] && [ "$base.e1" -nt "$f" ]; then f="$base.e1"; fi
    # A run cut off at this same limit is finished too. Reading that needs no compiler.
    if [ "$SAME_ATTEMPT" = 1 ] && [[ "\${READ_LIMIT:-}" =~ ^[1-9][0-9]*$ ]] && [ "$base.$READ_LIMIT" -nt "$f" ]; then f="$base.$READ_LIMIT"; fi ;;
  before) f="$base" ;;
  *) exit 1 ;;
esac
# Match the 24 hour cache lifetime. Never use partial or superseded output.
[ -f "$f" ] && [ ! -L "$f" ] && [ ! -e "$f.new" ] || exit 0
if [ -n "\${READ_RELEASE:-}" ]; then
  [[ "$READ_RELEASE" =~ ^[a-f0-9-]{36}$ ]] || exit 1
  issued="$base.landing-$READ_RELEASE"
  [ ! -L "$issued" ] && [ "$issued" -ef "$f" ] || exit 0
fi
stamp=$(find "$f" -maxdepth 0 -mmin -1441 -size -320k -printf '%T@')
[ -n "$stamp" ] || exit 0
for other in "$base".e* "$base".[0-9]*; do
  [ ! "$other" -nt "$f" ] || exit 0
done
printf '@receipt %s %s\\n@cached 1\\n' "\${f##*/}" "$stamp"
cat "$f"`

type PreparedBuild = { key: string; role: "now" | "before"; checkout: string; tree: string; fileManifest: ProofFile[]; bounded?: boolean; limitSec?: number }

/** Check all fields before the ordinary parser can fill in missing checkout or file details.
 * A prior failure or cutoff must have started after the saved dispatch, even on the same revision. */
export function buildReceiptMatches(out: string, spec: PreparedBuild, started?: number) {
  const label = /^@receipt (\S+) (\d+\.\d+)\n/.exec(out)
  if (!label) return false
  const failed = spec.role === "now" && label[1] === spec.key + ".e1"
  const late = spec.role === "now" && !!spec.bounded && !!spec.limitSec && label[1] === `${spec.key}.${spec.limitSec}`
  if (!failed && !late && label[1] !== spec.key + (spec.role === "now" ? ".e0" : "")) return false
  const header = label[0] + `@cached 1\n@prov 3\n@commit ${spec.checkout}\n@tree ${spec.tree}\n`
    + spec.fileManifest.map(f => `@copied ${f.blob} ${f.path}\n`).join("")
    + (late ? "@code \n@late 1\n" : `@code ${spec.role === "before" || failed ? 1 : 0}\n@late 0\n`)
  if (!out.startsWith(header) || spec.fileManifest.some(f => !f.blob)) return false
  const m = /^@ms (\d+)\n@size (\d+)\n(?:@all (\S*)|@omitted (\d+)\n@head (\S*)\n@tail (\S*))\n@proof-done\n?$/.exec(out.slice(header.length))
  if (!m || !Number.isSafeInteger(Number(m[1]))) return false
  const ended = Math.floor(Number(label[2]) * 1000)
  if (!Number.isSafeInteger(ended) || ended > Date.now() || ((failed || late) && (!started || ended - Number(m[1]) < started))) return false
  let size = Number(m[4] ?? 0)
  for (const text of [m[3], m[5], m[6]]) {
    if (text === undefined) continue
    const bytes = Buffer.from(text, "base64")
    if (bytes.toString("base64") !== text) return false
    size += bytes.length
  }
  return Number.isSafeInteger(size) && size === Number(m[2])
}
