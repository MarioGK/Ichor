/** Extracts complete C#/MSBuild/Razor compiler diagnostics from proof output and guards clean checkouts. */
import { classifyBeforeOutputFailure } from "./proof-evidence.ts"

const SOURCE = /^([^():]+\.(cs|cshtml|razor))\([1-9][0-9]*,[1-9][0-9]*(,[1-9][0-9]*,[1-9][0-9]*)?\): error (CS|RZ|CA|IDE)[0-9]+: .+/
const INFRA = /warning (MSB|NU)|error (MSB|NU|NETSDK|CS(0006|0016|0041|0042|1504|1566|2001|2012|2021|7069))|fatal|killed|unhandled exception|timed out|out of memory|no space left|cannot allocate|command not found|permission denied|exited with code/i
const COUNT = /^(?:(\d+) Error\(s\)|Build failed with (\d+) error\(s\)(?: in .+)?)$/

export function sourceDiagnostics(text: string) {
  if (classifyBeforeOutputFailure(text) || INFRA.test(text)) return
  const seen = new Set<string>()
  let counted: number | undefined
  for (const raw of text.split("\n")) {
    const line = raw.trim(), count = COUNT.exec(line)
    if (count) {
      if (counted !== undefined) return
      counted = Number(count[1] ?? count[2])
    } else if (SOURCE.test(line)) {
      if (counted !== undefined) return
      seen.add(line)
    } else if (/\berror\s*[:A-Z]|:\s*error\b/i.test(line)) return
  }
  if (!counted) return
  if (seen.size > counted) for (const preview of seen) {
    if (preview.length === 200 && [...seen].some(line => line.length > 200 && line.startsWith(preview))) seen.delete(preview)
  }
  if (counted === seen.size) return [...seen]
}

export function sourceErrors(text: string) {
  return sourceDiagnostics(text) !== undefined
}

// Only the fresh transport reply can carry this observation. Never add it to
// the command, its key, or a worker cache.
export const cleanBuild = `clean_checkout() {
  local changed
  local -a scope=(--)
  [ "\${warm_slot:-0}" = "1" ] && scope=(-- . ':(exclude)artifacts/obj' ':(exclude)artifacts/bin' ':(exclude)obj' ':(exclude)bin' ':(exclude)**/obj' ':(exclude)**/bin')
  [ "$(git -C "$wt" rev-parse HEAD)" = "$CHECKOUT" ] &&
    [ "$(git -C "$wt" rev-parse 'HEAD^{tree}')" = "$EXPECTED_TREE" ] &&
    changed=$(git -C "$wt" status --porcelain --untracked-files=normal "$@" "\${scope[@]}") && [ -z "$changed" ]
}
source_diagnostics() {
  local file="$hd/build.log" errors line src path count=0 total
  [ -f "$file" ] && [ ! -L "$file" ] && [ -s "$file" ] || return 1
  [ "$(wc -c <"$file")" -le 4194304 ] || return 1
  if grep -aiEq '${INFRA.source}' "$file"; then return 1; else [ "$?" = 1 ] || return 1; fi
  total=$(sed -nE 's/^[[:space:]]*(Build failed with )?([0-9]+) [Ee]rror\\(s\\).*/\\2/p' "$file") || return 1
  [[ "$total" =~ ^[1-9][0-9]?$ ]] || return 1
  errors=$(grep -aim65 -E '(^|[[:space:]:])error([[:space:]]|:)' "$file") || return 1
  [ "$(LC_ALL=C sort -u <<<"$errors" | wc -l)" = "$total" ] || return 1
  while IFS= read -r line; do
    (( ++count <= 64 )) && [[ "$line" =~ $source_pattern ]] || return 1
    src=\${BASH_REMATCH[1]}
    path=\${src#"$wt/"}
    [ -f "$wt/$path" ] && [ ! -L "$wt/$path" ] &&
      git -C "$wt" --literal-pathspecs ls-files --error-unmatch -- "$path" >/dev/null 2>&1 || return 1
  done <<<"$errors"
  LC_ALL=C sort -u <<<"$errors" > "$hf" || return 1
  awk -v total="$total" '
    NR == FNR { error[++n] = "  " $0; next }
    /^== / { build = /^== build exit 1, / }
    build && /^[[:space:]]+(Build failed with )?[0-9]+ [Ee]rror\\(s\\)/ {
      if (++summaries != 1 || n != total) exit 1
      for (i = 1; i <= n; i++) if (!(error[i] in seen)) print error[i]
    }
    build { seen[$0] = 1 }
    { print }
    END { if (summaries != 1) exit 1 }
  ' "$hf" "$out" > "$tf" || return 1
  local length
  length=$(wc -c <"$tf") || return 1
  [ "$length" -le 8000 ] || return 1
  mv "$tf" "$out" || return 1
  sz=$length
}
source_pattern='${SOURCE.source}'
observed=
if clean_checkout --ignored; then observed=1; fi`
