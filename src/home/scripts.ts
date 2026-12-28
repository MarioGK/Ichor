/**
 * Shell scripts executed on own servers via homeGit() for syncing, inspecting, merging, reading, committing, and reverting.
 */
import { CUT_PATH } from "../cut.ts"
import { hide } from "../secret.ts"
import { MAX_FILE_BYTES, MAX_HISTORY, MAX_LIST_FILES, MAX_TOTAL_CACHE_BYTES } from "./types.ts"

export const SYNC_SCRIPT = `if [ "$EMPTY" = "1" ]; then
  echo "@had_inst 0"
  echo "@had_cut 0"
  exit 0
fi
if [ -n "$KNOWN_HEAD" ] && [ "$REMOTE_HEAD" = "$KNOWN_HEAD" ]; then
  echo "@same_head"
  exit 0
fi
if [ -n "$(git log -n 1 --format='%H' "origin/$BRANCH" -- god/INSTRUCTIONS.md 2>/dev/null || true)" ]; then
  echo "@had_inst 1"
else
  echo "@had_inst 0"
fi
if [ -n "$(git log -n 1 --format='%H' "origin/$BRANCH" -- ${CUT_PATH} 2>/dev/null || true)" ]; then
  echo "@had_cut 1"
  while IFS=$'\\t' read -r tb_sha tb_subj; do
    [ -n "$tb_sha" ] || continue
    case "$tb_subj" in
      "Take back "*)
        rest="\${tb_subj#Take back }"
        orig="\${rest%%:*}"
        why="\${rest#*: }"
        case "$orig" in
          ""|*[!0-9a-fA-F]*) continue ;;
        esac
        [ "\${#orig}" -ge 7 ] || continue
        if full_orig=$(git rev-parse -q --verify "$orig^{commit}" 2>/dev/null); then
          why_clean=$(printf '%s' "$why" | tr '\\t\\r\\n' '   ')
          after_b64=""
          if git cat-file -e "$full_orig:${CUT_PATH}" 2>/dev/null; then
            after_b64=$(git cat-file blob "$full_orig:${CUT_PATH}" | head -c 20480 | base64 | tr -d '\\r\\n')
          fi
          before_b64=""
          if git cat-file -e "$full_orig^:${CUT_PATH}" 2>/dev/null; then
            before_b64=$(git cat-file blob "$full_orig^:${CUT_PATH}" | head -c 20480 | base64 | tr -d '\\r\\n')
          fi
          printf '@cut_tb\\t%s\\t%s\\t%s\\t%s\\n' "$full_orig" "$why_clean" "$before_b64" "$after_b64"
        fi
        ;;
    esac
  done < <(git log -n 20 --format='%H%x09%s' "origin/$BRANCH" -- ${CUT_PATH} 2>/dev/null || true)
else
  echo "@had_cut 0"
fi
total=0
max_total=${MAX_TOTAL_CACHE_BYTES}
max_file=${MAX_FILE_BYTES}
count=0
while IFS= read -r -d '' line; do
  meta="\${line%%$'\\t'*}"
  path="\${line#*$'\\t'}"
  set -- $meta
  mode="$1"; type="$2"; sha="$3"; size="$4"
  case "$path" in
    *$'\\n'*|*$'\\r'*|*$'\\t'*)
      case "$path" in
        skills/*/*)
          rest="\${path#skills/}"
          sname="\${rest%%/*}"
          printf '@skill_bad\\t%s\\tbad_path\\tinvalid\\n' "$sname"
          ;;
      esac
      continue
      ;;
  esac
  case "$path" in
    skills/*/*)
      rest="\${path#skills/}"
      sname="\${rest%%/*}"
      rel="\${rest#*/}"
      if [ "$mode" = "120000" ]; then
        printf '@skill_bad\\t%s\\tlinked\\t%s\\n' "$sname" "$rel"
        continue
      fi
      if [ "$type" != "blob" ] || { [ "$mode" != "100644" ] && [ "$mode" != "100755" ]; }; then
        printf '@skill_bad\\t%s\\tunsupported\\t%s\\n' "$sname" "$rel"
        continue
      fi
      count=$((count + 1))
      if [ "$count" -gt ${MAX_LIST_FILES} ]; then
        printf '@skill_bad\\t%s\\ttoo_many\\t%s\\n' "$sname" "$rel"
        continue
      fi
      if [ "$size" -gt "$max_file" ]; then
        printf '@skill_bad\\t%s\\ttoo_big\\t%s\\n' "$sname" "$rel"
        continue
      fi
      if [ $((total + size)) -gt "$max_total" ]; then
        printf '@skill_bad\\t%s\\tcache_full\\t%s\\n' "$sname" "$rel"
        continue
      fi
      if ! b64=$(set -o pipefail; git cat-file blob "$sha" 2>/dev/null | base64 | tr -d '\\r\\n'); then
        printf '@skill_bad\\t%s\\tunreadable\\t%s\\n' "$sname" "$rel"
        continue
      fi
      total=$((total + size))
      printf '@blob\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$mode" "$sha" "$size" "$path" "$b64"
      ;;
    god/INSTRUCTIONS.md|god/*/INSTRUCTIONS.md|plans/*/*.md)
      [ "$type" = "blob" ] || continue
      [ "$mode" = "100644" ] || [ "$mode" = "100755" ] || continue
      count=$((count + 1))
      [ "$count" -le ${MAX_LIST_FILES} ] || continue
      if [ "$size" -gt "$max_file" ] || [ $((total + size)) -gt "$max_total" ]; then
        continue
      fi
      total=$((total + size))
      b64=$(git cat-file blob "$sha" | base64 | tr -d '\\r\\n')
      printf '@blob\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$mode" "$sha" "$size" "$path" "$b64"
      ;;
    *) continue ;;
  esac
done < <(git ls-tree -r -l -z "origin/$BRANCH")
git -c core.quotepath=false log -n 500 --format='@meta%x09%H%x09%at%x09%an%x09%s' --name-only "origin/$BRANCH" 2>/dev/null | awk '/^@meta\t/{print; next} NF{print "@mpath\t" $0}' || true
`

export function skillBadReason(kind: string, rel: string): string {
  const safeRel = hide(rel).slice(0, 120)
  if (kind === "linked") return `Contains a link (${safeRel}), which is not allowed.`
  if (kind === "too_big") return `Contains a file over 100 KB (${safeRel}).`
  if (kind === "cache_full") return `Skipped ${safeRel} because the folder cache limit was reached.`
  if (kind === "too_many") return `Skipped ${safeRel} because the folder file limit was reached.`
  if (kind === "unreadable") return `Could not read ${safeRel}.`
  if (kind === "unsupported") return `Contains an unsupported entry (${safeRel}), which is not allowed.`
  return `Contains an invalid file path (${safeRel}).`
}

export const INSPECT_SCRIPT = `if [ -n "$OFFLINE" ]; then exit 0; fi
if [ "$EMPTY" = "0" ]; then
  found=$(git log --format='%H%x09%(trailers:key=Ichor-Save,valueonly=true,separator=%x09)' "origin/$BRANCH" 2>/dev/null | awk -F'\\t' -v id="$SAVE_ID" '{for(i=2;i<=NF;i++) if($i==id){print $1; exit}}')
  if [ -n "$found" ]; then
    printf '@already %s\\n' "$found"
    exit 0
  fi
fi
while IFS='|' read -r path base_sha; do
  [ -n "$path" ] || continue
  if [ "$EMPTY" = "0" ]; then
    entry=$(git ls-tree "origin/$BRANCH" -- "$path" 2>/dev/null | head -n 1 || true)
    if [ -n "$entry" ]; then
      meta="\${entry%%$'\\t'*}"
      set -- $meta
      mode="$1"; type="$2"; sha="$3"
      if [ "$mode" = "120000" ]; then
        printf '@symlink\\t%s\\n' "$path"
        continue
      fi
      if [ "$type" = "blob" ] && { [ "$mode" = "100644" ] || [ "$mode" = "100755" ]; }; then
        b64=$(git cat-file blob "$sha" | base64 | tr -d '\\r\\n')
        printf '@theirs\\t%s\\t%s\\n' "$path" "$b64"
      else
        printf '@theirs_none\\t%s\\n' "$path"
      fi
    else
      printf '@theirs_none\\t%s\\n' "$path"
    fi
  else
    printf '@theirs_none\\t%s\\n' "$path"
  fi
  if [ -n "$base_sha" ]; then
    bentry=$(git ls-tree "$base_sha" -- "$path" 2>/dev/null | head -n 1 || true)
    if [ -n "$bentry" ]; then
      bmeta="\${bentry%%$'\\t'*}"
      set -- $bmeta
      bmode="$1"; btype="$2"; bsha="$3"
      if [ "$btype" = "blob" ] && { [ "$bmode" = "100644" ] || [ "$bmode" = "100755" ]; }; then
        bb64=$(git cat-file blob "$bsha" | base64 | tr -d '\\r\\n')
        printf '@base\\t%s\\t%s\\n' "$path" "$bb64"
      else
        printf '@base_none\\t%s\\n' "$path"
      fi
    else
      printf '@base_none\\t%s\\n' "$path"
    fi
  fi
done
`

export const MERGE_SCRIPT = `tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
IFS= read -r ours_b64
IFS= read -r base_b64
IFS= read -r theirs_b64
printf '%s' "$ours_b64" | base64 -d > "$tmp/ours"
printf '%s' "$base_b64" | base64 -d > "$tmp/base"
printf '%s' "$theirs_b64" | base64 -d > "$tmp/theirs"
merged=$(git merge-file -p --union "$tmp/ours" "$tmp/base" "$tmp/theirs" | base64 | tr -d '\\r\\n')
printf '@merged %s\\n' "$merged"
`

export const COMMIT_PUSH_SCRIPT = `if [ -n "$OFFLINE" ]; then exit 0; fi
if [ "$EMPTY" = "0" ]; then
  found=$(git log --format='%H%x09%(trailers:key=Ichor-Save,valueonly=true,separator=%x09)' "origin/$BRANCH" 2>/dev/null | awk -F'\\t' -v id="$SAVE_ID" '{for(i=2;i<=NF;i++) if($i==id){print $1; exit}}')
  if [ -n "$found" ]; then
    printf '@already %s\\n' "$found"
    exit 0
  fi
fi
cur_head="\${REMOTE_HEAD:-EMPTY}"
if [ "$cur_head" != "$EXPECT_HEAD" ]; then
  echo "@retry"
  exit 0
fi
if [ "$EMPTY" = "1" ]; then
  git checkout -q --orphan "$BRANCH"
  git rm -rfq --ignore-unmatch . 2>/dev/null || true
else
  git checkout -q -B "$BRANCH" "origin/$BRANCH"
fi
check_no_symlink() {
  local p="$1" acc=""
  local oldifs="$IFS"; IFS="/"
  for seg in $p; do
    acc="\${acc:+$acc/}$seg"
    if [ -L "$acc" ]; then
      printf '@symlink %s\\n' "$p"
      exit 0
    fi
  done
  IFS="$oldifs"
}
while IFS='|' read -r act path b64; do
  [ -n "$act" ] || continue
  check_no_symlink "$path"
  if [ "$act" = "W" ]; then
    mkdir -p "$(dirname "$path")"
    printf '%s' "$b64" | base64 -d > "$path"
    git add -- "$path"
  elif [ "$act" = "D" ]; then
    git rm -qf --ignore-unmatch -- "$path" >/dev/null 2>&1 || true
    rm -f -- "$path"
  fi
done
if git diff --cached --quiet; then
  printf '@noop %s\\n' "$REMOTE_HEAD"
  exit 0
fi
msg=$(printf '%s\\n\\nIchor-Save: %s\\n' "$WHY" "$SAVE_ID")
git commit -q -m "$msg"
new_sha=$(git rev-parse HEAD)
if push_out=$(git push -q origin "HEAD:refs/heads/$BRANCH" 2>&1); then
  printf '@pushed %s\\n' "$new_sha"
else
  perr=$(printf '%s' "$push_out" | tr '\\r\\n' '  ' | head -c 400)
  if git fetch -q origin 2>/dev/null; then
    after_head=$(git rev-parse -q --verify "refs/remotes/origin/$BRANCH" 2>/dev/null || echo "EMPTY")
    if [ "$after_head" != "$EXPECT_HEAD" ]; then
      echo "@retry"
      exit 0
    fi
  fi
  printf '@pusherr %s\\n' "\${perr:-Push failed.}"
fi
`

export const READ_VERSION_SCRIPT = `if [ "$EMPTY" = "1" ]; then exit 0; fi
if ! git rev-parse -q --verify "$VER^{commit}" >/dev/null 2>&1; then exit 0; fi
entry=$(git ls-tree "$VER" -- "$FPATH" 2>/dev/null | head -n 1 || true)
if [ -n "$entry" ]; then
  meta="\${entry%%$'\\t'*}"
  set -- $meta
  mode="$1"; type="$2"; sha="$3"
  [ "$type" = "blob" ] || exit 0
  [ "$mode" = "100644" ] || [ "$mode" = "100755" ] || exit 0
  size=$(git cat-file -s "$sha" 2>/dev/null || echo 999999999)
  [ "$size" -le ${MAX_FILE_BYTES} ] || { echo "@toobig"; exit 0; }
  b64=$(git cat-file blob "$sha" | base64 | tr -d '\\r\\n')
  printf '@file %s\\n' "$b64"
else
  [ "$WITH_PREV" = "1" ] || exit 0
  echo "@removed"
fi
if [ "$WITH_PREV" = "1" ]; then
  pentry=$(git ls-tree "$VER^" -- "$FPATH" 2>/dev/null | head -n 1 || true)
  if [ -n "$pentry" ]; then
    pmeta="\${pentry%%$'\\t'*}"
    set -- $pmeta
    pmode="$1"; ptype="$2"; psha="$3"
    if [ "$ptype" = "blob" ] && { [ "$pmode" = "100644" ] || [ "$pmode" = "100755" ]; }; then
      psize=$(git cat-file -s "$psha" 2>/dev/null || echo 999999999)
      if [ "$psize" -le ${MAX_FILE_BYTES} ]; then
        pb64=$(git cat-file blob "$psha" | base64 | tr -d '\\r\\n')
        printf '@prev %s\\n' "$pb64"
      fi
    fi
  else
    printf '@prev \\n'
  fi
fi
`

export const HISTORY_SCRIPT = `if [ "$EMPTY" = "1" ]; then exit 0; fi
if [ -n "$FPATH" ]; then
  git log -n ${MAX_HISTORY} --format='%H%x09%at%x09%an%x09%s%x09%(trailers:key=Ichor-Save,valueonly=true,separator=%x20)' "origin/$BRANCH" -- "$FPATH" 2>/dev/null | sed 's/^/@log\\t/'
else
  git log -n ${MAX_HISTORY} --format='%H%x09%at%x09%an%x09%s%x09%(trailers:key=Ichor-Save,valueonly=true,separator=%x20)' "origin/$BRANCH" 2>/dev/null | sed 's/^/@log\\t/'
fi
`

export const TAKEBACK_SCRIPT = `if [ -n "$OFFLINE" ]; then exit 0; fi
if [ "$EMPTY" = "1" ]; then
  echo "@empty_repo"
  exit 0
fi
full=$(git rev-parse -q --verify "$VER^{commit}" 2>/dev/null || true)
if [ -z "$full" ] || ! git merge-base --is-ancestor "$full" "origin/$BRANCH" 2>/dev/null; then
  echo "@notfound"
  exit 0
fi
git checkout -q -B "$BRANCH" "origin/$BRANCH"
if ! git revert --no-commit "$full" >/dev/null 2>&1; then
  git revert --abort 2>/dev/null || true
  git reset -q --hard "origin/$BRANCH" 2>/dev/null || true
  git clean -fdq 2>/dev/null || true
  echo "@conflict"
  exit 0
fi
if git diff --cached --quiet; then
  git reset -q --hard "origin/$BRANCH" 2>/dev/null || true
  echo "@noop"
  exit 0
fi
subj=$(git log -1 --format='%s' "$full" 2>/dev/null | head -c 120)
short_sha=$(git rev-parse --short "$full")
msg=$(printf 'Take back %s: %s\\n\\nIchor-Save: %s\\n' "$short_sha" "$subj" "$SAVE_ID")
git commit -q -m "$msg"
new_sha=$(git rev-parse HEAD)
if push_out=$(git push -q origin "HEAD:refs/heads/$BRANCH" 2>&1); then
  printf '@pushed %s\\n' "$new_sha"
else
  perr=$(printf '%s' "$push_out" | tr '\\r\\n' '  ' | head -c 400)
  if git fetch -q origin 2>/dev/null; then
    after_head=$(git rev-parse -q --verify "refs/remotes/origin/$BRANCH" 2>/dev/null || true)
    if [ "$after_head" != "$REMOTE_HEAD" ]; then
      echo "@retry"
      exit 0
    fi
  fi
  printf '@pusherr %s\\n' "\${perr:-Push failed.}"
fi
`

export const COMMIT_SKILL_SCRIPT = `if [ -n "$OFFLINE" ]; then exit 0; fi
if [ "$EMPTY" = "0" ]; then
  found=$(git log --format='%H%x09%(trailers:key=Ichor-Save,valueonly=true,separator=%x09)' "origin/$BRANCH" 2>/dev/null | awk -F'\\t' -v id="$SAVE_ID" '{for(i=2;i<=NF;i++) if($i==id){print $1; exit}}')
  if [ -n "$found" ]; then
    printf '@already %s\\n' "$found"
    exit 0
  fi
  if [ -n "$(git ls-tree "origin/$BRANCH" -- "skills/$SKILL_NAME" 2>/dev/null || true)" ]; then
    echo "@exists"
    exit 0
  fi
fi
if [ "$CHECK_ONLY" = "1" ]; then
  echo "@absent"
  exit 0
fi
cur_head="\${REMOTE_HEAD:-EMPTY}"
if [ "$cur_head" != "$EXPECT_HEAD" ]; then
  echo "@retry"
  exit 0
fi
if [ "$EMPTY" = "1" ]; then
  git checkout -q --orphan "$BRANCH"
  git rm -rfq --ignore-unmatch . 2>/dev/null || true
else
  git checkout -q -B "$BRANCH" "origin/$BRANCH"
fi
check_no_symlink() {
  local p="$1" acc=""
  local oldifs="$IFS"; IFS="/"
  for seg in $p; do
    acc="\${acc:+$acc/}$seg"
    if [ -L "$acc" ]; then
      printf '@symlink %s\\n' "$p"
      exit 0
    fi
  done
  IFS="$oldifs"
}
while IFS='|' read -r mode path b64; do
  [ -n "$mode" ] || continue
  check_no_symlink "$path"
  mkdir -p "$(dirname "$path")"
  printf '%s' "$b64" | base64 -d > "$path"
  if [ "$mode" = "755" ]; then
    chmod 0755 "$path"
    git add -- "$path"
    git update-index --chmod=+x -- "$path"
  else
    chmod 0644 "$path"
    git add -- "$path"
    git update-index --chmod=-x -- "$path"
  fi
  # Refuse a Git clean filter or line-ending conversion that changes the review.
  if [ "$REVIEWED" = "1" ] && [ "$(git rev-parse ":$path")" != "$(git hash-object --no-filters -- "$path")" ]; then
    echo "@converted"
    exit 0
  fi
done
if git diff --cached --quiet; then
  printf '@noop %s\\n' "$REMOTE_HEAD"
  exit 0
fi
msg=$(printf '%s\\n\\nIchor-Save: %s\\n' "$WHY" "$SAVE_ID")
git commit -q -m "$msg"
new_sha=$(git rev-parse HEAD)
if push_out=$(git push -q origin "HEAD:refs/heads/$BRANCH" 2>&1); then
  printf '@pushed %s\\n' "$new_sha"
else
  perr=$(printf '%s' "$push_out" | tr '\\r\\n' '  ' | head -c 400)
  if git fetch -q origin 2>/dev/null; then
    after_head=$(git rev-parse -q --verify "refs/remotes/origin/$BRANCH" 2>/dev/null || echo "EMPTY")
    if [ "$after_head" != "$EXPECT_HEAD" ]; then
      echo "@retry"
      exit 0
    fi
  fi
  printf '@pusherr %s\\n' "\${perr:-Push failed.}"
fi
`
