/** Loads file summaries for committed Git views (quest, task, commit). */

import { randomBytes } from "node:crypto"
import { gitRead } from "../git.ts"
import type { Project } from "../types.ts"
import { cache } from "./cache.ts"
import { parseCheckAttrZ, parseNumStatZ, parseRawZ, sniffImageHead, splitSections, stateOf } from "./parse.ts"
import { MERGE_TREE_PREAMBLE } from "./scripts.ts"
import { isGeneratedPath, isSecretPath, isTestPath, maybeYield, scrubPath } from "./scrub.ts"
import {
  EMPTY_TREE,
  LARGE_LINES,
  MAX_FILES,
  MAX_IMAGE_BYTES,
  ZERO_SHA_RE,
  type ChangeFile,
  type ChangeFileKind,
  type ChangesSummary,
  type FileEntry,
  type FullSummary,
  type GitMark,
} from "./types.ts"

// --- Summary loading: committed Git views ---

const GIT_SUMMARY_SCRIPT = MERGE_TREE_PREAMBLE + `
W=$(mktemp -d)
cleanup_all() { rm -rf "$W"; cleanup_tmp; }
trap cleanup_all EXIT

git diff --no-ext-diff --no-textconv --no-color -M --raw --no-abbrev -z "$EFF_BASE" "$HEAD" > "$W/raw"
git diff --no-ext-diff --no-textconv --no-color -M --numstat -z "$EFF_BASE" "$HEAD" > "$W/numstat"

# Extract first MAX_FILES records and collect unique blob SHAs & paths without sending huge diffs over SSH.
total=0
exec 3<"$W/raw" 5>"$W/raw_sub" 6>"$W/shas" 7>"$W/old_paths" 8>"$W/new_paths" 9>"$W/del_paths"
while IFS= read -r -d '' meta <&3; do
  [ -n "$meta" ] || continue
  status="\${meta##* }"
  rest="\${meta% *}"
  new_sha="\${rest##* }"; rest="\${rest% *}"
  old_sha="\${rest##* }"; rest="\${rest% *}"
  new_mode="\${rest##* }"; rest="\${rest% *}"
  old_mode="\${rest#:}"
  case "$status" in
    R*|C*)
      IFS= read -r -d '' p1 <&3 || break
      IFS= read -r -d '' p2 <&3 || break
      is_rc=1
      ;;
    *)
      IFS= read -r -d '' p1 <&3 || break
      p2="$p1"
      is_rc=0
      ;;
  esac
  total=$((total + 1))
  if [ "$total" -le "$MAX_FILES" ]; then
    if [ "$is_rc" = "1" ]; then
      printf '%s\\0%s\\0%s\\0' "$meta" "$p1" "$p2" >&5
    else
      printf '%s\\0%s\\0' "$meta" "$p1" >&5
    fi
    if [ "$old_mode" != "160000" ] && [ "$new_mode" != "160000" ]; then
      case "$old_sha" in 0000000000000000000000000000000000000000*) ;; *) printf '%s\\n' "$old_sha" >&6 ;; esac
      case "$new_sha" in 0000000000000000000000000000000000000000*) ;; *) printf '%s\\n' "$new_sha" >&6 ;; esac
      [ "$status" != "A" ] && printf '%s\\0' "$p1" >&7
      if [ "$status" != "D" ]; then printf '%s\\0' "$p2" >&8
      else printf '%s\\0' "$p1" >&9; fi
    fi
  fi
done
exec 3<&- 5>&- 6>&- 7>&- 8>&- 9>&-

# Count total added/removed across all files and keep first MAX_FILES numstat records.
tot_add=0; tot_rem=0; n_num=0
exec 4<"$W/numstat" 5>"$W/num_sub" 6>"$W/bin_paths"
while IFS= read -r -d '' rec <&4; do
  [ -n "$rec" ] || continue
  a="\${rec%%$'\t'*}"
  r_rest="\${rec#*$'\t'}"
  r="\${r_rest%%$'\t'*}"
  p="\${r_rest#*$'\t'}"
  if [ -z "$p" ]; then
    IFS= read -r -d '' op <&4 || break
    IFS= read -r -d '' np <&4 || break
    is_rc=1
  else
    op=""; np="$p"
    is_rc=0
  fi
  n_num=$((n_num + 1))
  if [ "$a" != "-" ] && [ "$r" != "-" ]; then
    tot_add=$((tot_add + a))
    tot_rem=$((tot_rem + r))
  else
    if [ "$n_num" -le "$MAX_FILES" ]; then
      printf '%s\\n' "$np" >&6
      [ -n "$op" ] && printf '%s\\n' "$op" >&6
    fi
  fi
  if [ "$n_num" -le "$MAX_FILES" ]; then
    if [ "$is_rc" = "1" ]; then
      printf '%s\\t%s\\t\\0%s\\0%s\\0' "$a" "$r" "$op" "$np" >&5
    else
      printf '%s\\t%s\\t%s\\0' "$a" "$r" "$np" >&5
    fi
  fi
done
exec 4<&- 5>&- 6>&-

printf '\\0%s:META\\0%s\\t%s\\t%s' "$SEP" "$total" "$tot_add" "$tot_rem"
printf '\\0%s:RAW\\0' "$SEP"; cat "$W/raw_sub"
printf '\\0%s:NUMSTAT\\0' "$SEP"; cat "$W/num_sub"

# Blob sizes
printf '\\0%s:SIZES\\0' "$SEP"
if [ -s "$W/shas" ]; then
  sort -u "$W/shas" > "$W/shas_u"
  git cat-file --batch-check='%(objectname) %(objectsize)' < "$W/shas_u" > "$W/sizes" 2>/dev/null || true
  cat "$W/sizes"
fi

# linguist-generated from HEAD's .gitattributes
printf '\\0%s:ATTRS\\0' "$SEP"
if [ -s "$W/new_paths" ]; then
  (
    export GIT_INDEX_FILE="$W/attrs-index"
    git read-tree "$HEAD" &&
      git check-attr --cached --stdin -z linguist-generated < "$W/new_paths"
  ) 2>/dev/null || true
fi

# Private key block detection across entire old and new files
printf '\\0%s:PRIV_OLD\\0' "$SEP"
if [ -s "$W/old_paths" ] && [ "$EFF_BASE" != "$EMPTY_TREE" ]; then
  xargs -0 -r git grep -a -l -z -E -e '-----BEGIN [A-Z ]{0,40}PRIVATE KEY' "$EFF_BASE" -- < "$W/old_paths" 2>/dev/null || true
fi
printf '\\0%s:PRIV_NEW\\0' "$SEP"
if [ -s "$W/new_paths" ]; then
  xargs -0 -r git grep -a -l -z -E -e '-----BEGIN [A-Z ]{0,40}PRIVATE KEY' "$HEAD" -- < "$W/new_paths" 2>/dev/null || true
fi

# @generated or DO NOT EDIT at the top (first 15 lines / 1024 bytes): pre-filter with git grep, then check top.
printf '\\0%s:GEN_TOP\\0' "$SEP"
check_gen_top() {
  local rev="$1" pfile="$2"
  [ -s "$pfile" ] || return 0
  local hit path
  while IFS= read -r -d '' hit; do
    path="\${hit#*:}"
    if git cat-file blob "$rev:$path" 2>/dev/null | head -n 15 | head -c 1024 | grep -qiE '@generated\\b|do not edit'; then
      printf '%s\\0' "$path"
    fi
  done < <(xargs -0 -r git grep -I -i -l -z -E -e '@generated|DO NOT EDIT' "$rev" -- < "$pfile" 2>/dev/null || true)
}
check_gen_top "$HEAD" "$W/new_paths"
[ "$EFF_BASE" != "$EMPTY_TREE" ] && check_gen_top "$EFF_BASE" "$W/del_paths"

# First 16 bytes (base64) of binary blobs (and rare non-binary GIF/RIFF headers) <= 5 MB for sniff().
printf '\\0%s:HEADS\\0' "$SEP"
: > "$W/head_shas"
if [ -s "$W/bin_paths" ]; then
  # Map binary paths to their blob SHAs from raw_sub
  exec 5<"$W/raw_sub"
  while IFS= read -r -d '' meta <&5; do
    [ -n "$meta" ] || continue
    status="\${meta##* }"
    rest="\${meta% *}"
    new_sha="\${rest##* }"; rest="\${rest% *}"
    old_sha="\${rest##* }"; rest="\${rest% *}"
    new_mode="\${rest##* }"; rest="\${rest% *}"
    old_mode="\${rest#:}"
    case "$status" in
      R*|C*) IFS= read -r -d '' p1 <&5 || break; IFS= read -r -d '' p2 <&5 || break ;;
      *) IFS= read -r -d '' p1 <&5 || break; p2="$p1" ;;
    esac
    [ "$old_mode" = "160000" ] || [ "$new_mode" = "160000" ] && continue
    if grep -Fxq -- "$p2" "$W/bin_paths" || grep -Fxq -- "$p1" "$W/bin_paths"; then
      case "$old_sha" in 0000000000000000000000000000000000000000*) ;; *) printf '%s\\n' "$old_sha" >> "$W/head_shas" ;; esac
      case "$new_sha" in 0000000000000000000000000000000000000000*) ;; *) printf '%s\\n' "$new_sha" >> "$W/head_shas" ;; esac
    fi
  done
  exec 5<&-
fi
# Also catch any crafted GIF/WebP without NUL bytes
if [ -s "$W/new_paths" ]; then
  while IFS= read -r -d '' hit; do
    path="\${hit#*:}"
    sha=$(git rev-parse -q --verify "$HEAD:$path" 2>/dev/null || true)
    [ -n "$sha" ] && printf '%s\\n' "$sha" >> "$W/head_shas"
  done < <(xargs -0 -r git grep -l -z -E -e '^(GIF8[79]a|RIFF)' "$HEAD" -- < "$W/new_paths" 2>/dev/null || true)
fi
if [ -s "$W/head_shas" ] && [ -s "$W/sizes" ]; then
  sort -u "$W/head_shas" | while IFS= read -r sha; do
    [ -n "$sha" ] || continue
    sz=$(awk -v s="$sha" '$1==s{print $2; exit}' "$W/sizes")
    if [ -n "$sz" ] && [ "$sz" -gt 0 ] && [ "$sz" -le "$MAX_IMG" ]; then
      b64=$(git cat-file blob "$sha" 2>/dev/null | head -c 16 | base64 | tr -d '\\r\\n')
      [ -n "$b64" ] && printf '%s %s\\n' "$sha" "$b64"
    fi
  done
fi
`

export async function loadGitSummary(
  p: Project,
  questId: string,
  view: string,
  title: string,
  mark: string,
  spec: GitMark,
  note?: string,
): Promise<FullSummary | { err: string }> {
  const cacheKey = `sum:${questId}:${view}:${mark}`
  const hit = cache.get<FullSummary>(cacheKey)
  if (hit) return hit

  const sep = randomBytes(8).toString("hex")
  const need = [spec.b, spec.m, spec.h].filter((s): s is string => !!s && s !== EMPTY_TREE)
  const r = await gitRead(
    p,
    GIT_SUMMARY_SCRIPT,
    {
      BASE: spec.b,
      MERGE_OTHER: spec.m ?? "",
      HEAD: spec.h,
      SEP: sep,
      MAX_FILES: String(MAX_FILES),
      MAX_IMG: String(MAX_IMAGE_BYTES),
      EMPTY_TREE,
    },
    { need, ...(spec.r ? { repo: spec.r } : {}) },
  )
  if (!r.ok || !r.ready) return { err: r.err || "Could not read changes from Git." }

  const secs = splitSections(r.out, sep)
  const [totalStr = "0", totAddStr = "0", totRemStr = "0"] = (secs.get("META") ?? "").split("\t")
  const total = Number(totalStr) || 0
  let totalAdded = Number(totAddStr) || 0
  let totalRemoved = Number(totRemStr) || 0

  const rawRecs = parseRawZ(secs.get("RAW") ?? "")
  const numStats = parseNumStatZ(secs.get("NUMSTAT") ?? "")

  const sizes = new Map<string, number>()
  for (const line of (secs.get("SIZES") ?? "").split("\n")) {
    const sp = line.indexOf(" ")
    if (sp > 0) sizes.set(line.slice(0, sp), Number(line.slice(sp + 1)) || 0)
  }

  const attrs = parseCheckAttrZ(secs.get("ATTRS") ?? "")
  const privOld = new Set<string>()
  for (const item of (secs.get("PRIV_OLD") ?? "").split("\0")) {
    const c = item.indexOf(":")
    if (c > 0) privOld.add(item.slice(c + 1))
  }
  const privNew = new Set<string>()
  for (const item of (secs.get("PRIV_NEW") ?? "").split("\0")) {
    const c = item.indexOf(":")
    if (c > 0) privNew.add(item.slice(c + 1))
  }
  const genTop = new Set((secs.get("GEN_TOP") ?? "").split("\0").filter(Boolean))

  const heads = new Map<string, string>()
  for (const line of (secs.get("HEADS") ?? "").split("\n")) {
    const sp = line.indexOf(" ")
    if (sp > 0) heads.set(line.slice(0, sp), line.slice(sp + 1))
  }

  const entries: FileEntry[] = []
  const files: ChangeFile[] = []
  const byShown = new Map<string, FileEntry>()

  for (let i = 0; i < rawRecs.length; i++) {
    if ((i & 127) === 0) await maybeYield()
    const rec = rawRecs[i]!
    const st = stateOf(rec)
    const ns = numStats.get(`${rec.rawOld ?? ""}\0${rec.rawPath}`) ?? { added: 0, removed: 0, binary: false }
    const oldSize = ZERO_SHA_RE.test(rec.oldSha) ? 0 : (sizes.get(rec.oldSha) ?? 0)
    const newSize = ZERO_SHA_RE.test(rec.newSha) ? 0 : (sizes.get(rec.newSha) ?? 0)

    const isSub = rec.oldMode === "160000" || rec.newMode === "160000"
    const hiddenByName = isSecretPath(rec.rawPath) || (rec.rawOld ? isSecretPath(rec.rawOld) : false)
    const hiddenByKey = privNew.has(rec.rawPath) || privOld.has(rec.rawOld ?? rec.rawPath)

    let kind: ChangeFileKind
    if (isSub) {
      kind = "submodule"
    } else if (hiddenByName || hiddenByKey) {
      kind = "hidden"
      // Remove hidden file line counts from totals so even line counts of secret files are not leaked.
      totalAdded = Math.max(0, totalAdded - ns.added)
      totalRemoved = Math.max(0, totalRemoved - ns.removed)
    } else {
      const newImg = !ZERO_SHA_RE.test(rec.newSha) && newSize <= MAX_IMAGE_BYTES ? sniffImageHead(heads.get(rec.newSha)) : undefined
      const oldImg = !ZERO_SHA_RE.test(rec.oldSha) && oldSize <= MAX_IMAGE_BYTES ? sniffImageHead(heads.get(rec.oldSha)) : undefined
      if (st === "deleted" ? !!oldImg : (!!newImg || (ns.binary && !!oldImg && st !== "added"))) {
        kind = "image"
      } else if (ns.binary) {
        kind = "binary"
      } else {
        kind = "text"
      }
    }

    const shownPath = scrubPath(rec.rawPath)
    const shownOld = rec.rawOld ? scrubPath(rec.rawOld) : undefined
    const added = kind === "text" ? ns.added : 0
    const removed = kind === "text" ? ns.removed : 0

    const attr = attrs.get(rec.rawPath)
    const generated =
      attr === "false" || attr === "unset"
        ? false
        : attr === "true" || attr === "set" || isGeneratedPath(rec.rawPath) || genTop.has(rec.rawPath)
    const large = kind === "text" && added + removed > LARGE_LINES
    const test = isTestPath(rec.rawPath)
    const size = kind === "hidden" || kind === "submodule" ? undefined : (st === "deleted" ? oldSize : newSize)

    const cf: ChangeFile = {
      path: shownPath,
      ...(shownOld ? { old: shownOld } : {}),
      state: st,
      added,
      removed,
      kind,
      ...(generated ? { generated: true } : {}),
      ...(large ? { large: true } : {}),
      ...(test ? { test: true } : {}),
      ...(size !== undefined ? { size } : {}),
    }

    const entry: FileEntry = {
      file: cf,
      rawPath: rec.rawPath,
      rawOld: rec.rawOld,
      oldMode: rec.oldMode,
      newMode: rec.newMode,
      oldSha: rec.oldSha,
      newSha: rec.newSha,
      oldSize,
      newSize,
    }
    entries.push(entry)
    files.push(cf)
    if (!byShown.has(shownPath)) byShown.set(shownPath, entry)
  }

  const summary: ChangesSummary = {
    view,
    title,
    mark,
    ...(note ? { note } : {}),
    files,
    total,
    added: totalAdded,
    removed: totalRemoved,
    ...(total > files.length ? { more: true } : {}),
  }

  const full: FullSummary = { summary, entries, byShown }
  cache.set(cacheKey, full, Buffer.byteLength(JSON.stringify(summary)) + entries.length * 160)
  return full
}
