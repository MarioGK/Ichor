/** Shared Bash snippets and file-reading scripts executed read-only via Git or SSH. */

// --- Helper scripts ---

/** Bash snippet to materialize `merge-tree --write-tree` in a disposable object dir when MERGE_OTHER is set. */
export const MERGE_TREE_PREAMBLE = `EFF_BASE="$BASE"
TMP_OBJ=""
cleanup_tmp() { [ -n "$TMP_OBJ" ] && rm -rf "$TMP_OBJ" || true; }
trap cleanup_tmp EXIT
if [ -n "\${MERGE_OTHER:-}" ]; then
  TMP_OBJ=$(mktemp -d)
  OBJ_DIR="$(cd "$(git rev-parse --git-path objects)" && pwd)"
  if merged=$(GIT_OBJECT_DIRECTORY="$TMP_OBJ" GIT_ALTERNATE_OBJECT_DIRECTORIES="$OBJ_DIR" git merge-tree --write-tree --no-messages "$BASE" "$MERGE_OTHER" 2>/dev/null); then
    if [ -n "$merged" ]; then
      export GIT_OBJECT_DIRECTORY="$TMP_OBJ"
      export GIT_ALTERNATE_OBJECT_DIRECTORIES="$OBJ_DIR"
      EFF_BASE="$merged"
    fi
  fi
fi
`

/** Bash function to detect a `main` commit merged into BASE..HEAD so main's work is excluded from task/quest diffs. */
export const DETECT_MAIN_MERGE_FN = `detect_merge_other() {
  local base="$1" head="$2" mode="$3"
  local main_ref="refs/remotes/origin/$MAIN"
  git rev-parse -q --verify "\${main_ref}^{commit}" >/dev/null 2>&1 || return 0
  if ! git merge-base --is-ancestor "$head" "$main_ref" 2>/dev/null; then
    local mb
    mb=$(git merge-base "$main_ref" "$head" 2>/dev/null || true)
    if [ -n "$mb" ] && ! git merge-base --is-ancestor "$mb" "$base" 2>/dev/null; then
      printf '%s' "$mb"
    fi
    return 0
  fi
  local mc p1 p2 subj is_main oc tc in_p1 in_p2
  local rev_args=(--merges --topo-order)
  [ "$mode" = "task" ] && rev_args+=(--first-parent)
  while IFS= read -r mc; do
    [ -n "$mc" ] || continue
    p2=$(git rev-parse -q --verify "\${mc}^2" 2>/dev/null || true)
    [ -n "$p2" ] || continue
    if git merge-base --is-ancestor "$p2" "$base" 2>/dev/null; then continue; fi
    if [ "$mode" = "quest" ] && [ -n "\${TASK_COMMITS:-}" ] && printf '%s\\n' "$TASK_COMMITS" | grep -Fxq -- "$p2"; then
      continue
    fi
    if ! git merge-base --is-ancestor "$base" "$p2" 2>/dev/null; then
      printf '%s' "$p2"
      return 0
    fi
    subj=$(git log -1 --format='%s' "$mc" 2>/dev/null || true)
    is_main=0
    case "$subj" in
      *"Merge "*"'$MAIN'"*|*"Merge "*"'origin/$MAIN'"*) is_main=1 ;;
    esac
    if [ "$is_main" = "0" ] && [ -n "\${OTHER_DELIVERED:-}" ]; then
      while IFS= read -r oc; do
        [ -n "$oc" ] || continue
        if git merge-base --is-ancestor "$p2" "$oc" 2>/dev/null; then
          is_main=1
          break
        fi
      done <<< "$OTHER_DELIVERED"
    fi
    if [ "$is_main" = "1" ]; then
      printf '%s' "$p2"
      return 0
    fi
  done < <(git rev-list "\${rev_args[@]}" "$base..$head" 2>/dev/null || true)

  if [ "$mode" = "quest" ]; then
    p1=$(git rev-parse -q --verify "\${head}^1" 2>/dev/null || true)
    p2=$(git rev-parse -q --verify "\${head}^2" 2>/dev/null || true)
    if [ -n "$p1" ] && [ -n "$p2" ] && [ "$p1" != "$base" ] && git merge-base --is-ancestor "$base" "$p1" 2>/dev/null; then
      if [ -n "\${TASK_COMMITS:-}" ]; then
        in_p1=0; in_p2=0
        while IFS= read -r tc; do
          [ -n "$tc" ] || continue
          git merge-base --is-ancestor "$tc" "$p1" 2>/dev/null && in_p1=1
          git merge-base --is-ancestor "$tc" "$p2" 2>/dev/null && in_p2=1
        done <<< "$TASK_COMMITS"
        if [ "$in_p2" = "1" ] && [ "$in_p1" = "0" ]; then
          printf '%s' "$p1"
          return 0
        fi
      fi
    fi
  fi
}
`

/** Bash preamble that locates the builder's worktree strictly below T3 Code's worktree folder, read-only. */
export const WORKTREE_LOCATE = `set -e
export GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 GIT_LITERAL_PATHSPECS=1 GIT_CONFIG_COUNT=4 GIT_CONFIG_KEY_0=gc.auto GIT_CONFIG_VALUE_0=0 GIT_CONFIG_KEY_1=maintenance.auto GIT_CONFIG_VALUE_1=false GIT_CONFIG_KEY_2=core.fsmonitor GIT_CONFIG_VALUE_2=false GIT_CONFIG_KEY_3=core.quotePath GIT_CONFIG_VALUE_3=false
case "\${ID:-}" in ''|*[!A-Za-z0-9_.-]*|.|..) echo "Invalid project id" >&2; exit 2 ;; esac
d="$HOME/ichor/projects/$ID"
[ -d "$d/.git" ] || { echo @nowt; exit 0; }
real_d=$(realpath -e "$d" 2>/dev/null || true)
t3_wt="\${T3CODE_HOME:-$HOME/.t3}/worktrees"
real_root=$(realpath -e "$t3_wt" 2>/dev/null || true)
[ -n "$real_root" ] || { echo @nowt; exit 0; }
real_root="\${real_root%/}/"
wt=""
cur_w=""; cur_b=""
while IFS= read -r line; do
  if [ -z "$line" ]; then
    if [ "$cur_b" = "refs/heads/$BRANCH" ] && [ -n "$cur_w" ]; then wt="$cur_w"; break; fi
    cur_w=""; cur_b=""
  else
    case "$line" in
      "worktree "*) cur_w="\${line#worktree }" ;;
      "branch "*) cur_b="\${line#branch }" ;;
      "detached") cur_b="" ;;
    esac
  fi
done < <(git -C "$d" worktree list --porcelain 2>/dev/null || true)
if [ -z "$wt" ] && [ "$cur_b" = "refs/heads/$BRANCH" ] && [ -n "$cur_w" ]; then wt="$cur_w"; fi
[ -n "$wt" ] && [ -d "$wt" ] || { echo @nowt; exit 0; }
real_w=$(realpath -e "$wt" 2>/dev/null || true)
[ -n "$real_w" ] && [ "$real_w" != "$real_d" ] || { echo @nowt; exit 0; }
case "\${real_w%/}/" in
  "$real_root"?*) ;;
  *) echo @nowt; exit 0 ;;
esac

safe_wt_file() {
  local p="$1"
  case "$p" in ''|/*|*/..|../*|*/../*|..) echo escape; return 1 ;; esac
  local full="$real_w/$p"
  if [ -L "$full" ]; then
    local pdir
    pdir=$(realpath -e "$(dirname -- "$full")" 2>/dev/null || true)
    case "\${pdir%/}/" in
      "\${real_w%/}/"*) echo symlink; return 0 ;;
      *) echo escape; return 1 ;;
    esac
  fi
  if [ ! -f "$full" ]; then echo other; return 1; fi
  local rf
  rf=$(realpath -e "$full" 2>/dev/null || true)
  case "$rf" in
    "\${real_w%/}/"*) echo file; return 0 ;;
    *) echo escape; return 1 ;;
  esac
}
`

// --- Server scripts for /file, /text, /image ---

export const GIT_FILE_PATCH_SCRIPT = MERGE_TREE_PREAMBLE + `
args=(diff --no-ext-diff --no-textconv --no-color -M "$EFF_BASE" "$HEAD" --)
if [ -n "\${OLD_PATH:-}" ] && [ "$OLD_PATH" != "$FILE_PATH" ]; then
  args+=("$OLD_PATH" "$FILE_PATH")
else
  args+=("$FILE_PATH")
fi
if [ "\${SKIP:-0}" -gt 0 ]; then
  git "\${args[@]}" | tail -n "+$((SKIP + 1))" | head -n "$LIMIT_LINES" | head -c "$LIMIT_BYTES"
else
  git "\${args[@]}" | head -n "$LIMIT_LINES" | head -c "$LIMIT_BYTES"
fi
`

export const GIT_FILE_TEXT_SCRIPT = MERGE_TREE_PREAMBLE + `
read_side() {
  local rev="$1" p="$2" tag="$3"
  [ -n "$p" ] || return 0
  [ "$rev" = "$EMPTY_TREE" ] && return 0
  local sz
  sz=$(git cat-file -s "$rev:$p" 2>/dev/null || echo "")
  [ -n "$sz" ] || return 0
  if [ "$sz" -gt "$MAX_WHOLE" ]; then
    printf '\\0%s:%s_BIG\\0' "$SEP" "$tag"
    return 0
  fi
  printf '\\0%s:%s\\0' "$SEP" "$tag"
  git cat-file blob "$rev:$p" 2>/dev/null | head -c "$MAX_WHOLE"
}
read_side "$EFF_BASE" "\${OLD_PATH:-}" "OLD"
read_side "$HEAD" "\${NEW_PATH:-}" "NEW"
`

export const GIT_FILE_IMAGE_SCRIPT = MERGE_TREE_PREAMBLE + `
rev="$HEAD"
[ "$SIDE" = "old" ] && rev="$EFF_BASE"
[ "$rev" = "$EMPTY_TREE" ] && exit 0
sz=$(git cat-file -s "$rev:$FILE_PATH" 2>/dev/null || echo "")
[ -n "$sz" ] || exit 0
if [ "$sz" -gt "$MAX_IMG" ]; then
  echo @toobig
  exit 0
fi
echo @img
git cat-file blob "$rev:$FILE_PATH" 2>/dev/null | head -c "$((MAX_IMG + 1))" | base64 | tr -d '\\r\\n'
`

export const OPEN_TRACKED_PATCH_SCRIPT = WORKTREE_LOCATE + `
args=(-C "$real_w" diff --no-ext-diff --no-textconv --no-color -M "$WT_HEAD" --)
if [ -n "\${OLD_PATH:-}" ] && [ "$OLD_PATH" != "$FILE_PATH" ]; then
  args+=("$OLD_PATH" "$FILE_PATH")
else
  args+=("$FILE_PATH")
fi
if [ "\${SKIP:-0}" -gt 0 ]; then
  git "\${args[@]}" | tail -n "+$((SKIP + 1))" | head -n "$LIMIT_LINES" | head -c "$LIMIT_BYTES"
else
  git "\${args[@]}" | head -n "$LIMIT_LINES" | head -c "$LIMIT_BYTES"
fi
`

export const OPEN_UNTRACKED_PATCH_SCRIPT = WORKTREE_LOCATE + `
kind=$(safe_wt_file "$FILE_PATH") || { echo @nope; exit 0; }
full="$real_w/$FILE_PATH"
if [ "$kind" = "symlink" ]; then
  printf '@sym\\n'
  readlink -- "$full"
  exit 0
fi
lastc=$(tail -c 1 -- "$full" 2>/dev/null | od -An -tx1 | tr -d ' \\n')
printf '@nl %s\\n@body\\n' "$([ "$lastc" = "0a" ] && echo 1 || echo 0)"
if [ "\${SKIP:-0}" -gt 0 ]; then
  tail -n "+$((SKIP + 1))" -- "$full" | head -n "$LIMIT_LINES" | head -c "$LIMIT_BYTES"
else
  head -n "$LIMIT_LINES" -- "$full" | head -c "$LIMIT_BYTES"
fi
`

export const OPEN_TEXT_SCRIPT = WORKTREE_LOCATE + `
if [ -n "\${OLD_PATH:-}" ] && [ "$WT_HEAD" != "$EMPTY_TREE" ]; then
  sz=$(git -C "$real_w" cat-file -s "$WT_HEAD:$OLD_PATH" 2>/dev/null || echo "")
  if [ -n "$sz" ]; then
    if [ "$sz" -gt "$MAX_WHOLE" ]; then
      printf '\\0%s:OLD_BIG\\0' "$SEP"
    else
      printf '\\0%s:OLD\\0' "$SEP"
      git -C "$real_w" cat-file blob "$WT_HEAD:$OLD_PATH" 2>/dev/null | head -c "$MAX_WHOLE"
    fi
  fi
fi
if [ -n "\${NEW_PATH:-}" ]; then
  kind=$(safe_wt_file "$NEW_PATH") || { printf '\\0%s:ESC\\0' "$SEP"; exit 0; }
  full="$real_w/$NEW_PATH"
  if [ "$kind" = "symlink" ]; then
    printf '\\0%s:NEW\\0' "$SEP"
    readlink -- "$full"
  else
    sz=$(stat -c '%s' -- "$full" 2>/dev/null || echo 0)
    if [ "$sz" -gt "$MAX_WHOLE" ]; then
      printf '\\0%s:NEW_BIG\\0' "$SEP"
    else
      printf '\\0%s:NEW\\0' "$SEP"
      head -c "$MAX_WHOLE" -- "$full"
    fi
  fi
fi
`

export const OPEN_IMAGE_SCRIPT = WORKTREE_LOCATE + `
if [ "$SIDE" = "old" ]; then
  [ "$WT_HEAD" = "$EMPTY_TREE" ] && exit 0
  sz=$(git -C "$real_w" cat-file -s "$WT_HEAD:$FILE_PATH" 2>/dev/null || echo "")
  [ -n "$sz" ] || exit 0
  [ "$sz" -gt "$MAX_IMG" ] && { echo @toobig; exit 0; }
  echo @img
  git -C "$real_w" cat-file blob "$WT_HEAD:$FILE_PATH" 2>/dev/null | head -c "$((MAX_IMG + 1))" | base64 | tr -d '\\r\\n'
else
  kind=$(safe_wt_file "$FILE_PATH") || exit 0
  [ "$kind" = "file" ] || exit 0
  full="$real_w/$FILE_PATH"
  sz=$(stat -c '%s' -- "$full" 2>/dev/null || echo 0)
  [ "$sz" -gt "$MAX_IMG" ] && { echo @toobig; exit 0; }
  echo @img
  head -c "$((MAX_IMG + 1))" -- "$full" | base64 | tr -d '\\r\\n'
fi
`
