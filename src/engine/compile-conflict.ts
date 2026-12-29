/** A candidate may fix the first compiler error of its old main and expose a different one.
 * This evidence can only ask Git about a conflict. It cannot authorize a join or pass a check. */
import { sourceErrors } from "../compile-failure.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { isInconclusiveRun } from "../proof-evidence.ts"
import { readSections } from "../shared-check-log.ts"
import { ownRun, sharedChecks } from "../shared-checks.ts"
import type { Project, Proof } from "../types.ts"
import { proofLogs } from "./proof-progress.ts"

const SOURCE = /^(\/[\w./-]+\/ichor\/proofs\/wt-\d+-[a-zA-Z0-9]{6}\/)(src\/[\w./-]+\.cs)\(\d+,\d+\): error CS\d+: .+ \[([^\]]+\.csproj)\]$/
const safe = (path: string) => !path.split("/").some(part => !part || part === "." || part === "..")

/** Only a complete source diagnostic, including its project and the compiler's own count.
 * A worker can retain the same line as a 200-character preview and as a clipped tail too. */
function singleSource(body: string) {
  const lines = body.split("\n")
  const complete = new Set(lines.map(l => l.trim()).filter(l => SOURCE.test(l)))
  if (complete.size !== 1 || !lines.some(l => l.trim() === "Build FAILED.") || !lines.some(l => l.trim() === "1 Error(s)")) return
  const [line] = complete, [, root, path, project] = SOURCE.exec(line!)!
  if (!safe(root!.slice(1, -1)) || !safe(path!) || !project!.startsWith(root! + "src/") || !safe(project!.slice(root!.length))) return
  const normalized = lines.filter(raw => {
    const text = raw.slice(2)
    if (text === line || !text.includes(": error CS")) return true
    return !(text.length === 200 && line!.startsWith(text)) && !line!.endsWith(text)
  })
  if (!sourceErrors(normalized.join("\n"))) return
  return path
}

/** Rebuild the split receipts from the original commands. Every red sibling must carry the same failed
 * build and can only have skipped its other steps. A separate failing test always takes the normal path. */
export async function compileConflict(p: Project, commit: string, proofs: Proof[]) {
  const bad = proofs.filter(pr => pr.state === "bad")
  const first = bad[0]?.now, prior = bad.find(pr => pr.what.before)?.before
  if (!first || !prior || !sameGitObjectFormat(commit, first.tree, prior.commit, prior.tree) || prior.commit === commit) return
  const before = prior.commit, logOf = proofLogs(p.id)
  const plan = sharedChecks(p, bad.map(pr => pr.what), bad.map(() => before))
  if (plan?.length !== 2 || plan[0]!.checks.length !== bad.length) return
  const files = prior.files ?? []
  if (files.some(f => !/^tests\/Bryta\.Journey\/[\w./-]+\.cs$/.test(f.path) || !safe(f.path) || !sameGitObjectFormat(commit, f.blob))) return
  const copied = files.map(f => `${f.blob}\t${f.path}`).join("\n")
  let currentSource: string | undefined, oldSource: string | undefined
  for (const unit of plan) {
    const old = unit.role === "before", receipt = old ? prior : first
    const at = old ? before : commit
    const key = /^(literal-[0-9a-f]{64})#[0-9a-f]{16}$/.exec(receipt.key)?.[1]
    if (!key || !receipt.server || !Number.isSafeInteger(receipt.at)) return
    let shared: string | undefined
    for (const check of unit.checks) {
      const pr = bad[check.at]!, run = pr[unit.role]
      if (!run || pr.repo || pr.what.repo || !!pr.what.before !== !!pr.before || run.code !== 1 || isInconclusiveRun(run) ||
          run.commit !== at || run.requested !== at || run.comparisonMain !== before || run.tree !== receipt.tree ||
          run.server !== receipt.server || run.at !== receipt.at || run.from !== (old ? commit : undefined)) return
      if (old) {
        if (JSON.stringify(run.files ?? []) !== JSON.stringify(files) ||
            JSON.stringify([...(pr.what.files ?? [])].sort()) !== JSON.stringify(files.map(f => f.path).sort())) return
      } else if (run.files) return
      const log = await logOf(run)
      if (!log) return
      const codes = new Map(check.parts.map(name => [name, 1]))
      const split = ownRun(unit, check, codes, { ...run, key }, log)
      const header = `$ ${pr.what.run!.replace(/\r?\n/g, " ")}\nexit 1 · ${(run.ms / 1000).toFixed(1)}s · ${run.server} · ${at.slice(0, 8)}`
      if (split.lost || split.run.key !== run.key || split.run.ms !== run.ms || split.run.last !== run.last || split.run.error ||
          log !== `${header}\n\n${split.text}\n`) return
      const sections = readSections(split.text, codes)
      const part = sections.get(check.parts[0]!)
      if (!part || (old ? part.note !== undefined : check.parts[0] !== "build" || !part.note?.startsWith("failure "))) return
      for (const name of check.parts.slice(1)) {
        if (sections.get(name)?.text !== `== ${name} exit 1, 0s\n  Not run: the build failed.`) return
      }
      const body = part.text.slice(part.text.indexOf("\n") + 1)
      const identity = old ? body : part.text
      if (shared !== undefined) {
        if (shared !== identity) return
        continue
      }
      shared = identity
      const source = singleSource(body)
      if (!source) return
      if (old) oldSource = source
      else currentSource = source
    }
  }
  if (!oldSource || !currentSource || oldSource === currentSource) return
  return { bad, before, env: { CURRENT_SOURCE: currentSource, OLD_SOURCE: oldSource, TREE: first.tree, OLD_TREE: prior.tree, COPIED: copied } }
}

/** Only a real conflict in the old diagnostic's exact path can request a merge repair.
 * No commit creation or push, even when Git can join the two trees cleanly. */
export const conflictProbe = `[ "$(git rev-parse "$COMMIT^{tree}")" = "$TREE" ] || no tree
[ "$(git rev-parse "$BEFORE^{tree}")" = "$OLD_TREE" ] || no old-tree
blob() {
  local item
  item=$(git --literal-pathspecs ls-tree "$1" -- "$2") || return 1
  [[ "$item" =~ ^100(644|755)\\ blob\\ ([a-f0-9]+)$'\\t' ]] || return 1
  printf '%s' "\${BASH_REMATCH[2]}"
}
if [ -n "$COPIED" ]; then
  while IFS=$'\\t' read -r id file; do
    [ "$(blob "$COMMIT" "$file")" = "$id" ] || no copied
  done <<< "$COPIED"
fi
for f in "$CURRENT_SOURCE" "$OLD_SOURCE"; do
  old=$(blob "$BEFORE" "$f") && tipBlob=$(blob "$COMMIT" "$f") && latest=$(blob "$main" "$f") || no file
  [ "$old" != "$latest" ] || no unchanged
  if [ "$f" = "$CURRENT_SOURCE" ]; then
    [ "$old" = "$tipBlob" ] && git diff --quiet "$BEFORE" "$COMMIT" -- ":(literal)$f" || no own
  else
    [ "$old" != "$tipBlob" ] || no inherited
  fi
done
code=0
tree=$(git -c core.quotePath=false merge-tree --write-tree --name-only --no-messages "$main" "$COMMIT") || code=$?
[ "$code" = 1 ] || no clean
files=$(printf '%s\\n' "$tree" | tail -n +2)
grep -Fxq -- "$OLD_SOURCE" <<< "$files" || no unrelated
printf '%s\\n' "$files" | sed 's/^/@file /'
printf '@subj %s\\n@conflict %s\\n' "$(git log -1 --format=%s "$main")" "$main"`
