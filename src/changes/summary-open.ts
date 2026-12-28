/** Loads file summaries for uncommitted running-builder worktree views (`open-<n>`). */

import { createHash, randomBytes } from "node:crypto"
import { repoTarget } from "../repos.ts"
import { run } from "../servers.ts"
import type { Project, Server } from "../types.ts"
import { cache, isValidRev, signMark, withOpenSlot } from "./cache.ts"
import { parseCheckAttrZ, parseNumStatZ, parseRawZ, sniffImageHead, splitSections, stateOf } from "./parse.ts"
import { WORKTREE_LOCATE } from "./scripts.ts"
import { isGeneratedPath, isSecretPath, isTestPath, maybeYield, scrubPath } from "./scrub.ts"
import {
  EMPTY_TREE,
  LARGE_LINES,
  MAX_FILES,
  MAX_IMAGE_BYTES,
  OPEN_TIMEOUT_MS,
  ZERO_SHA_RE,
  type ChangeFile,
  type ChangeFileKind,
  type ChangesSummary,
  type FileEntry,
  type FullSummary,
  type TaskDoc,
} from "./types.ts"

// --- Summary loading: uncommitted worktree view (`open-<n>`) ---

const OPEN_SUMMARY_SCRIPT = WORKTREE_LOCATE + `
W=$(mktemp -d)
trap 'rm -rf "$W"' EXIT

WT_HEAD=$(git -C "$real_w" rev-parse -q --verify HEAD 2>/dev/null || echo "$EMPTY_TREE")
git -C "$real_w" diff --no-ext-diff --no-textconv --no-color -M --raw --no-abbrev -z "$WT_HEAD" > "$W/raw"
git -C "$real_w" diff --no-ext-diff --no-textconv --no-color -M --numstat -z "$WT_HEAD" > "$W/numstat"
git -C "$real_w" ls-files --others --exclude-standard -z > "$W/untracked"

total=0
: > "$W/raw_sub"
: > "$W/old_shas"
: > "$W/old_paths"
: > "$W/new_paths"
: > "$W/del_paths"
: > "$W/untracked_sub"

exec 3<"$W/raw"
while IFS= read -r -d '' meta <&3; do
  [ -n "$meta" ] || continue
  status="\${meta##* }"
  rest="\${meta% *}"
  new_sha="\${rest##* }"; rest="\${rest% *}"
  old_sha="\${rest##* }"; rest="\${rest% *}"
  new_mode="\${rest##* }"; rest="\${rest% *}"
  old_mode="\${rest#:}"
  case "$status" in
    R*|C*) IFS= read -r -d '' p1 <&3 || break; IFS= read -r -d '' p2 <&3 || break; is_rc=1 ;;
    *) IFS= read -r -d '' p1 <&3 || break; p2="$p1"; is_rc=0 ;;
  esac
  total=$((total + 1))
  if [ "$total" -le "$MAX_FILES" ]; then
    if [ "$is_rc" = "1" ]; then printf '%s\\0%s\\0%s\\0' "$meta" "$p1" "$p2" >> "$W/raw_sub"
    else printf '%s\\0%s\\0' "$meta" "$p1" >> "$W/raw_sub"; fi
    if [ "$old_mode" != "160000" ] && [ "$new_mode" != "160000" ]; then
      case "$old_sha" in 0000000000000000000000000000000000000000*) ;; *) printf '%s\\n' "$old_sha" >> "$W/old_shas" ;; esac
      if [ "$status" != "A" ]; then printf '%s\\0' "$p1" >> "$W/old_paths"; fi
      if [ "$status" != "D" ]; then printf '%s\\0' "$p2" >> "$W/new_paths"
      else printf '%s\\0' "$p1" >> "$W/del_paths"; fi
    fi
  fi
done
exec 3<&-

tot_add=0; tot_rem=0; n_num=0
: > "$W/num_sub"
: > "$W/bin_paths"
exec 4<"$W/numstat"
while IFS= read -r -d '' rec <&4; do
  [ -n "$rec" ] || continue
  a="\${rec%%$'\t'*}"; r_rest="\${rec#*$'\t'}"; r="\${r_rest%%$'\t'*}"; p="\${r_rest#*$'\t'}"
  if [ -z "$p" ]; then
    IFS= read -r -d '' op <&4 || break; IFS= read -r -d '' np <&4 || break; is_rc=1
  else
    op=""; np="$p"; is_rc=0
  fi
  n_num=$((n_num + 1))
  if [ "$a" != "-" ] && [ "$r" != "-" ]; then
    tot_add=$((tot_add + a)); tot_rem=$((tot_rem + r))
  elif [ "$n_num" -le "$MAX_FILES" ]; then
    printf '%s\\n' "$np" >> "$W/bin_paths"
    [ -n "$op" ] && printf '%s\\n' "$op" >> "$W/bin_paths"
  fi
  if [ "$n_num" -le "$MAX_FILES" ]; then
    if [ "$is_rc" = "1" ]; then printf '%s\\t%s\\t\\0%s\\0%s\\0' "$a" "$r" "$op" "$np" >> "$W/num_sub"
    else printf '%s\\t%s\\t%s\\0' "$a" "$r" "$np" >> "$W/num_sub"; fi
  fi
done
exec 4<&-

# Untracked files (never follow symlinks out of worktree)
: > "$W/wt_meta"
exec 6<"$W/untracked"
while IFS= read -r -d '' up <&6; do
  [ -n "$up" ] || continue
  kind=$(safe_wt_file "$up") || continue
  total=$((total + 1))
  if [ "$total" -le "$MAX_FILES" ]; then
    printf '%s\\0' "$up" >> "$W/untracked_sub"
    printf '%s\\0' "$up" >> "$W/new_paths"
    if [ "$kind" = "symlink" ]; then
      tot_add=$((tot_add + 1))
      printf 'U\\t%s\\t0\\t1\\t0\\t0\\t1\\t0\\t\\0' "$up" >> "$W/wt_meta"
    else
      full="$real_w/$up"
      sz=$(stat -c '%s' -- "$full" 2>/dev/null || echo 0)
      raw_n=$(head -c 8192 -- "$full" 2>/dev/null | wc -c)
      no0_n=$(head -c 8192 -- "$full" 2>/dev/null | tr -d '\\0' | wc -c)
      is_bin=0
      [ "$raw_n" != "$no0_n" ] && is_bin=1
      has_priv=0
      grep -a -q -E -e '-----BEGIN [A-Z ]{0,40}PRIVATE KEY' -- "$full" 2>/dev/null && has_priv=1
      gen_t=0
      lines=0
      b64=""
      if [ "$is_bin" = "0" ]; then
        head -n 15 -- "$full" 2>/dev/null | head -c 1024 | grep -qiE '@generated\\b|do not edit' && gen_t=1
        if [ "$sz" -gt 0 ]; then
          lines=$(wc -l < "$full" 2>/dev/null || echo 0)
          lastc=$(tail -c 1 -- "$full" 2>/dev/null | od -An -tx1 | tr -d ' \\n')
          [ "$lastc" != "0a" ] && lines=$((lines + 1))
        fi
        tot_add=$((tot_add + lines))
      fi
      if [ "$sz" -gt 0 ] && [ "$sz" -le "$MAX_IMG" ]; then
        if [ "$is_bin" = "1" ] || head -c 16 -- "$full" 2>/dev/null | grep -qE '^(GIF8[79]a|RIFF)'; then
          b64=$(head -c 16 -- "$full" 2>/dev/null | base64 | tr -d '\\r\\n')
        fi
      fi
      printf 'U\\t%s\\t%s\\t%s\\t%s\\t%s\\t0\\t%s\\t%s\\0' "$up" "$sz" "$lines" "$is_bin" "$has_priv" "$gen_t" "$b64" >> "$W/wt_meta"
    fi
  fi
done
exec 6<&-

# Inspect tracked working-tree files safely (size, priv, gen_top, image head)
exec 7<"$W/raw_sub"
while IFS= read -r -d '' meta <&7; do
  [ -n "$meta" ] || continue
  status="\${meta##* }"
  rest="\${meta% *}"
  new_sha="\${rest##* }"; rest="\${rest% *}"
  old_sha="\${rest##* }"; rest="\${rest% *}"
  new_mode="\${rest##* }"; rest="\${rest% *}"
  old_mode="\${rest#:}"
  case "$status" in
    R*|C*) IFS= read -r -d '' p1 <&7 || break; IFS= read -r -d '' p2 <&7 || break ;;
    *) IFS= read -r -d '' p1 <&7 || break; p2="$p1" ;;
  esac
  [ "$old_mode" = "160000" ] || [ "$new_mode" = "160000" ] && continue
  [ "$status" = "D" ] && continue
  kind=$(safe_wt_file "$p2") || continue
  if [ "$kind" = "symlink" ]; then
    printf 'T\\t%s\\t0\\t0\\t0\\t1\\t\\0' "$p2" >> "$W/wt_meta"
  else
    full="$real_w/$p2"
    sz=$(stat -c '%s' -- "$full" 2>/dev/null || echo 0)
    has_priv=0
    grep -a -q -E -e '-----BEGIN [A-Z ]{0,40}PRIVATE KEY' -- "$full" 2>/dev/null && has_priv=1
    gen_t=0
    head -n 15 -- "$full" 2>/dev/null | head -c 1024 | grep -qiE '@generated\\b|do not edit' && gen_t=1
    b64=""
    if [ "$sz" -gt 0 ] && [ "$sz" -le "$MAX_IMG" ]; then
      if grep -Fxq -- "$p2" "$W/bin_paths" || head -c 16 -- "$full" 2>/dev/null | grep -qE '^(GIF8[79]a|RIFF)'; then
        b64=$(head -c 16 -- "$full" 2>/dev/null | base64 | tr -d '\\r\\n')
      fi
    fi
    printf 'T\\t%s\\t%s\\t%s\\t%s\\t0\\t%s\\0' "$p2" "$sz" "$has_priv" "$gen_t" "$b64" >> "$W/wt_meta"
  fi
done
exec 7<&-

printf '\\0%s:META\\0%s\\t%s\\t%s\\t%s' "$SEP" "$WT_HEAD" "$total" "$tot_add" "$tot_rem"
printf '\\0%s:RAW\\0' "$SEP"; cat "$W/raw_sub"
printf '\\0%s:NUMSTAT\\0' "$SEP"; cat "$W/num_sub"
printf '\\0%s:WT\\0' "$SEP"; cat "$W/wt_meta"

printf '\\0%s:SIZES\\0' "$SEP"
if [ -s "$W/old_shas" ]; then
  sort -u "$W/old_shas" > "$W/old_shas_u"
  git -C "$real_w" cat-file --batch-check='%(objectname) %(objectsize)' < "$W/old_shas_u" > "$W/sizes" 2>/dev/null || true
  cat "$W/sizes"
fi

printf '\\0%s:ATTRS\\0' "$SEP"
if [ -s "$W/new_paths" ]; then
  git -C "$real_w" check-attr --stdin -z linguist-generated < "$W/new_paths" 2>/dev/null || true
fi

printf '\\0%s:PRIV_OLD\\0' "$SEP"
if [ -s "$W/old_paths" ] && [ "$WT_HEAD" != "$EMPTY_TREE" ]; then
  xargs -0 -r git -C "$real_w" grep -a -l -z -E -e '-----BEGIN [A-Z ]{0,40}PRIVATE KEY' "$WT_HEAD" -- < "$W/old_paths" 2>/dev/null || true
fi

printf '\\0%s:OLD_HEADS\\0' "$SEP"
if [ -s "$W/bin_paths" ] && [ -s "$W/sizes" ]; then
  exec 8<"$W/raw_sub"
  while IFS= read -r -d '' meta <&8; do
    [ -n "$meta" ] || continue
    status="\${meta##* }"
    rest="\${meta% *}"
    new_sha="\${rest##* }"; rest="\${rest% *}"
    old_sha="\${rest##* }"; rest="\${rest% *}"
    new_mode="\${rest##* }"; rest="\${rest% *}"
    old_mode="\${rest#:}"
    case "$status" in
      R*|C*) IFS= read -r -d '' p1 <&8 || break; IFS= read -r -d '' p2 <&8 || break ;;
      *) IFS= read -r -d '' p1 <&8 || break; p2="$p1" ;;
    esac
    [ "$old_mode" = "160000" ] || [ "$new_mode" = "160000" ] && continue
    case "$old_sha" in 0000000000000000000000000000000000000000*) continue ;; esac
    if grep -Fxq -- "$p1" "$W/bin_paths" || grep -Fxq -- "$p2" "$W/bin_paths"; then
      sz=$(awk -v s="$old_sha" '$1==s{print $2; exit}' "$W/sizes")
      if [ -n "$sz" ] && [ "$sz" -gt 0 ] && [ "$sz" -le "$MAX_IMG" ]; then
        b64=$(git -C "$real_w" cat-file blob "$old_sha" 2>/dev/null | head -c 16 | base64 | tr -d '\\r\\n')
        [ -n "$b64" ] && printf '%s %s\\n' "$old_sha" "$b64"
      fi
    fi
  done
  exec 8<&-
fi
`

export async function loadOpenSummary(
  p: Project,
  questId: string,
  view: string,
  title: string,
  t: TaskDoc,
  server: Server,
  expectedMark?: string,
): Promise<FullSummary | { err: string }> {
  const target = repoTarget(p, t.repo)
  const sep = randomBytes(8).toString("hex")
  const r = await withOpenSlot(p.id, () =>
    run(
      server,
      OPEN_SUMMARY_SCRIPT,
      {
        ID: target.id,
        BRANCH: t.run!.branch!,
        SEP: sep,
        MAX_FILES: String(MAX_FILES),
        MAX_IMG: String(MAX_IMAGE_BYTES),
        EMPTY_TREE,
      },
      "",
      OPEN_TIMEOUT_MS,
    ),
  )
  if (!r.ok) return { err: r.err || "Could not read uncommitted changes." }
  if (/^@nowt$/m.test(r.out)) {
    const emptyMark = expectedMark ?? signMark(questId, view, { k: "e" })
    const summary: ChangesSummary = {
      view,
      title,
      mark: emptyMark,
      open: true,
      note: "The builder's working folder is not ready yet.",
      files: [],
      total: 0,
      added: 0,
      removed: 0,
    }
    return { summary, entries: [], byShown: new Map() }
  }

  const secs = splitSections(r.out, sep)
  const [wtHead = EMPTY_TREE, totalStr = "0", totAddStr = "0", totRemStr = "0"] = (secs.get("META") ?? "").split("\t")
  const total = Number(totalStr) || 0
  let totalAdded = Number(totAddStr) || 0
  let totalRemoved = Number(totRemStr) || 0

  const rawRecs = parseRawZ(secs.get("RAW") ?? "")
  const numStats = parseNumStatZ(secs.get("NUMSTAT") ?? "")
  const attrs = parseCheckAttrZ(secs.get("ATTRS") ?? "")

  const oldSizes = new Map<string, number>()
  for (const line of (secs.get("SIZES") ?? "").split("\n")) {
    const sp = line.indexOf(" ")
    if (sp > 0) oldSizes.set(line.slice(0, sp), Number(line.slice(sp + 1)) || 0)
  }
  const oldHeads = new Map<string, string>()
  for (const line of (secs.get("OLD_HEADS") ?? "").split("\n")) {
    const sp = line.indexOf(" ")
    if (sp > 0) oldHeads.set(line.slice(0, sp), line.slice(sp + 1))
  }
  const privOld = new Set<string>()
  for (const item of (secs.get("PRIV_OLD") ?? "").split("\0")) {
    const c = item.indexOf(":")
    if (c > 0) privOld.add(item.slice(c + 1))
  }

  type WtTracked = { size: number; priv: boolean; genTop: boolean; symlink: boolean; b64: string }
  type WtUntracked = { path: string; size: number; lines: number; binary: boolean; priv: boolean; symlink: boolean; genTop: boolean; b64: string }
  const wtTracked = new Map<string, WtTracked>()
  const wtUntracked: WtUntracked[] = []

  for (const rec of (secs.get("WT") ?? "").split("\0")) {
    if (!rec) continue
    const f = rec.split("\t")
    if (f[0] === "T") {
      wtTracked.set(f[1]!, {
        size: Number(f[2]) || 0,
        priv: f[3] === "1",
        genTop: f[4] === "1",
        symlink: f[5] === "1",
        b64: f[6] ?? "",
      })
    } else if (f[0] === "U") {
      wtUntracked.push({
        path: f[1]!,
        size: Number(f[2]) || 0,
        lines: Number(f[3]) || 0,
        binary: f[4] === "1",
        priv: f[5] === "1",
        symlink: f[6] === "1",
        genTop: f[7] === "1",
        b64: f[8] ?? "",
      })
    }
  }

  const entries: FileEntry[] = []
  const files: ChangeFile[] = []
  const byShown = new Map<string, FileEntry>()
  const stampHash = createHash("sha256").update(wtHead)

  for (let i = 0; i < rawRecs.length; i++) {
    if ((i & 127) === 0) await maybeYield()
    const rec = rawRecs[i]!
    const st = stateOf(rec)
    const ns = numStats.get(`${rec.rawOld ?? ""}\0${rec.rawPath}`) ?? { added: 0, removed: 0, binary: false }
    const wtInfo = wtTracked.get(rec.rawPath)
    const oldSize = ZERO_SHA_RE.test(rec.oldSha) ? 0 : (oldSizes.get(rec.oldSha) ?? 0)
    const newSize = st === "deleted" ? 0 : (wtInfo?.size ?? 0)

    const isSub = rec.oldMode === "160000" || rec.newMode === "160000"
    const hiddenByName = isSecretPath(rec.rawPath) || (rec.rawOld ? isSecretPath(rec.rawOld) : false)
    const hiddenByKey = !!wtInfo?.priv || privOld.has(rec.rawOld ?? rec.rawPath)

    let kind: ChangeFileKind
    if (isSub) {
      kind = "submodule"
    } else if (hiddenByName || hiddenByKey) {
      kind = "hidden"
      totalAdded = Math.max(0, totalAdded - ns.added)
      totalRemoved = Math.max(0, totalRemoved - ns.removed)
    } else {
      const newImg = st !== "deleted" && !wtInfo?.symlink && newSize <= MAX_IMAGE_BYTES ? sniffImageHead(wtInfo?.b64) : undefined
      const oldImg = !ZERO_SHA_RE.test(rec.oldSha) && oldSize <= MAX_IMAGE_BYTES ? sniffImageHead(oldHeads.get(rec.oldSha)) : undefined
      if (st === "deleted" ? !!oldImg : (!!newImg || (ns.binary && !!oldImg && st !== "added"))) kind = "image"
      else if (ns.binary) kind = "binary"
      else kind = "text"
    }

    const shownPath = scrubPath(rec.rawPath)
    const shownOld = rec.rawOld ? scrubPath(rec.rawOld) : undefined
    const added = kind === "text" ? ns.added : 0
    const removed = kind === "text" ? ns.removed : 0
    const attr = attrs.get(rec.rawPath)
    const generated =
      attr === "false" || attr === "unset"
        ? false
        : attr === "true" || attr === "set" || isGeneratedPath(rec.rawPath) || !!wtInfo?.genTop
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
      symlink: wtInfo?.symlink,
    }
    entries.push(entry)
    files.push(cf)
    if (!byShown.has(shownPath)) byShown.set(shownPath, entry)
    stampHash.update(`\0T:${rec.rawPath}:${st}:${newSize}:${added}:${removed}`)
  }

  for (let i = 0; i < wtUntracked.length; i++) {
    if ((i & 127) === 0) await maybeYield()
    const u = wtUntracked[i]!
    const hidden = isSecretPath(u.path) || u.priv
    let kind: ChangeFileKind
    if (hidden) {
      kind = "hidden"
      totalAdded = Math.max(0, totalAdded - u.lines)
    } else if (!u.symlink && u.size <= MAX_IMAGE_BYTES && sniffImageHead(u.b64)) {
      kind = "image"
    } else if (u.binary) {
      kind = "binary"
    } else {
      kind = "text"
    }
    const shownPath = scrubPath(u.path)
    const added = kind === "text" ? u.lines : 0
    const attr = attrs.get(u.path)
    const generated =
      attr === "false" || attr === "unset"
        ? false
        : attr === "true" || attr === "set" || isGeneratedPath(u.path) || u.genTop
    const large = kind === "text" && added > LARGE_LINES
    const test = isTestPath(u.path)
    const size = kind === "hidden" ? undefined : u.size

    const cf: ChangeFile = {
      path: shownPath,
      state: "added",
      added,
      removed: 0,
      kind,
      ...(generated ? { generated: true } : {}),
      ...(large ? { large: true } : {}),
      ...(test ? { test: true } : {}),
      ...(size !== undefined ? { size } : {}),
    }
    const entry: FileEntry = {
      file: cf,
      rawPath: u.path,
      oldMode: "000000",
      newMode: u.symlink ? "120000" : "100644",
      oldSha: "0".repeat(40),
      newSha: "0".repeat(40),
      oldSize: 0,
      newSize: u.size,
      untracked: true,
      symlink: u.symlink,
    }
    entries.push(entry)
    files.push(cf)
    if (!byShown.has(shownPath)) byShown.set(shownPath, entry)
    stampHash.update(`\0U:${u.path}:${u.size}:${added}`)
  }

  const mark = expectedMark ?? signMark(questId, view, {
    k: "o",
    s: server.id,
    br: t.run!.branch!,
    h: isValidRev(wtHead) ? wtHead : EMPTY_TREE,
    st: stampHash.digest("base64url").slice(0, 12),
    ...(target.repo.primary ? {} : { r: target.repo.id }),
  })

  const summary: ChangesSummary = {
    view,
    title,
    mark,
    open: true,
    files,
    total,
    added: totalAdded,
    removed: totalRemoved,
    ...(total > files.length ? { more: true } : {}),
  }
  const full: FullSummary = { summary, entries, byShown }
  // Remember briefly for immediate /file, /text, /image calls using this mark.
  cache.set(`sum:${questId}:${view}:${mark}`, full, Buffer.byteLength(JSON.stringify(summary)) + entries.length * 160)
  return full
}
