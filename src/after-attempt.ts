import { createHash } from "node:crypto"
import { sameGitObjectFormat } from "./git-object-format.ts"
import type { Project, Prove, Server } from "./types.ts"

export type AfterAttempt = { id: string; server: string; started: number; limitSec: number; retry: boolean }

const digest = (value: string) => createHash("sha256").update(value).digest("hex")

export function afterOwner(server: Server, p: Project, commit: string, id: string) {
  return "after-" + digest(JSON.stringify([server.id, p.id, commit, id]))
}

export function afterKey(server: Server, p: Project, commit: string, what: Prove, a: AfterAttempt) {
  if (!a.id || server.id !== a.server || !sameGitObjectFormat(commit) || !what.run?.trim() || what.before ||
      !Number.isSafeInteger(a.started) || !Number.isInteger(a.limitSec) || a.limitSec < 1 || a.limitSec > 1800 ||
      typeof a.retry !== "boolean") return
  return digest(JSON.stringify([afterOwner(server, p, commit, a.id), server.rented?.instance, p.url,
    what.run, what.exit ?? 0, a.started, a.limitSec, a.retry]))
}

// Take the lock before detaching. The child inherits it even if the transport disappears.
// A command that started but left no result must never be replayed under the same identity.
export function afterWorker(script: string) {
  return `set -e
umask 077
dir="$HOME/ichor/proofs/after"
mkdir -p "$dir"
find "$dir" -maxdepth 1 -type f -mmin +1440 -delete 2>/dev/null || true
export receipt="$dir/$KEY"
exec 9>>"$receipt.lock"
flock -w "$((LIMIT + 300))" 9 || exit 1
if [ -f "$receipt" ]; then cat "$receipt"; exit 0; fi
[ ! -e "$receipt.started" ] && [ ! -e "$dir/$PROOF_OF.cancel" ] || exit 1
ICHOR_ALONE=1 setsid timeout -k 5 "$((LIMIT + 270))" bash -c '${script.replaceAll("'", "'\\''")}' </dev/null >/dev/null 2>&1 &
pid=$!
exec 9>&-
wait "$pid" || true
cat "$receipt"`
}

export const publishAfter = `if [ -n "\${AFTER_CHECK:-}" ]; then
  set -o pipefail
  { printf '@attempt %s\\n' "$KEY"; answer; } > "$receipt.new"
  sum=$(sha256sum < "$receipt.new")
  printf '@sha256 %s\\n' "\${sum%% *}" >> "$receipt.new"
  mv "$receipt.new" "$receipt"
  exit 0
fi`

export const readAfter = `set -e
dir="$HOME/ichor/proofs/after"
f="$dir/$KEY"
if [ -f "$f" ]; then cat "$f"; exit 0; fi
if [ -f "$f.lock" ]; then
  exec 9<"$f.lock"
  flock -n -E 42 9 || { [ "$?" = 42 ] || exit 1; echo @running; exit 0; }
  if [ -f "$f" ]; then cat "$f"; exit 0; fi
fi
for d in "$HOME" "$HOME/ichor" "$HOME/ichor/proofs" "$dir"; do
  [ ! -e "$d" ] || [ -x "$d" ] || exit 1
done
[ ! -e "$f.new" ] || exit 1
echo @absent`

export function afterTree(out: string, key: string, commit: string) {
  const seal = /@sha256 ([a-f0-9]{64})\n$/.exec(out)
  if (!seal || digest(out.slice(0, seal.index)) !== seal[1]) return
  const body = out.slice(0, seal.index)
  const header = `@attempt ${key}\n@prov 3\n@commit ${commit}\n@tree `
  if (!body.startsWith(header) || !body.endsWith("@proof-done\n")) return
  const payload = body.slice(header.length)
  const tree = payload.split("\n", 1)[0]
  if (!sameGitObjectFormat(commit, tree)) return
  const match = /^@code (\d{0,3})\n@late ([01])\n@ms (\d+)\n@size (\d+)\n(?:@all (\S*)|@omitted (\d+)\n@head (\S*)\n@tail (\S*))\n@proof-done\n$/.exec(payload.slice(payload.indexOf("\n") + 1))
  if (!match || (match[2] === "1") !== (match[1] === "") || Number(match[1]) > 255 ||
      !Number.isSafeInteger(Number(match[3]))) return
  let size = Number(match[6] ?? 0)
  for (const text of [match[5], match[7], match[8]]) {
    if (text === undefined) continue
    const bytes = Buffer.from(text, "base64")
    if (bytes.toString("base64") !== text) return
    size += bytes.length
  }
  if (Number.isSafeInteger(size) && size === Number(match[4])) return tree
}
