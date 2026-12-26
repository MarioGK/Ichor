// Only the read-only scan uses this snapshot. Writers and take still verify file bytes independently.
export function makeSkillScan(hashDirFn: string, knownDirsBash: string): string {
  return `set -eo pipefail
umask 077
${hashDirFn}
HASH_TMP=$(mktemp -d)
trap 'rm -rf "$HASH_TMP"' EXIT
if [ -f "$HOME/.ichor/skills.json" ]; then
  b64=$(base64 < "$HOME/.ichor/skills.json" | tr -d '\\r\\n')
  printf '@ichor %s\\n' "$b64"
fi
if [ -f "$HOME/.agents/.skill-lock.json" ]; then
  b64=$(base64 < "$HOME/.agents/.skill-lock.json" | tr -d '\\r\\n')
  printf '@lock %s\\n' "$b64"
fi
if [ -f "$HOME/.ichor/skills.unfinished" ]; then
  u_name=""
  IFS=' ' read -r u_name _ < "$HOME/.ichor/skills.unfinished" || true
  printf '@unfinished\\t%s\\n' "$u_name"
fi
KNOWN_DIRS=(${knownDirsBash})
declare -A primary_dir
declare -A primary_place
declare -a names places links dirs is_link has_skill
for rel in "\${KNOWN_DIRS[@]}"; do
  base="$HOME/$rel"
  [ -d "$base" ] || continue
  [ -r "$base" ] && [ -x "$base" ] || exit 1
  for e in "$base"/*; do
    [ -e "$e" ] || [ -L "$e" ] || continue
    name="\${e##*/}"
    case "$name" in
      .*|*$'\t'*|*$'\n'*) continue ;;
    esac
    i=\${#names[@]}
    names+=("$name")
    places+=("$rel")
    if [[ -L "$e" ]]; then
      links+=("$e")
      is_link[i]=1
    fi
    if [[ -d "$e" && ! -x "$e" ]]; then exit 1; fi
    if [[ -f "$e/SKILL.md" ]]; then
      dirs+=("$e")
      has_skill[i]=1
    fi
  done
done

# Batch literal targets separately from resolved paths. xargs preserves input order,
# splits at the argument limit and fails the scan if any readlink fails.
if (( \${#links[@]} )); then
  printf '%s\\0' "\${links[@]}" | xargs -0 -r readlink -z -- > "$HASH_TMP/targets"
fi
if (( \${#dirs[@]} )); then
  printf '%s\\0' "\${dirs[@]}" | xargs -0 -r readlink -fz -- > "$HASH_TMP/resolved"
fi
for i in "\${!names[@]}"; do
  name=\${names[i]}
  rel=\${places[i]}
  link_target=""
  real=""
  if [[ \${is_link[i]-0} == 1 ]]; then
    IFS= read -r -d '' link_target <&3 || exit 1
  fi
  if [[ \${has_skill[i]-0} == 1 ]]; then
    IFS= read -r -d '' real <&4 || exit 1
    if [[ -z "\${primary_dir[$name]+x}" ]]; then
      primary_dir["$name"]="$real"
      primary_place["$name"]="$rel"
    fi
  fi
  case "$link_target$real" in *$'\\t'*|*$'\\n'*) exit 1 ;; esac
  printf '@entry\\t%s\\t%s\\t%s\\t%s\\t%s\\t%s\\n' "$rel" "$name" "\${has_skill[i]-0}" "\${is_link[i]-0}" "$link_target" "$real"
done 3<> "$HASH_TMP/targets" 4<> "$HASH_TMP/resolved"
if [ "\${FULL_SCAN:-0}" = 1 ]; then
  export LC_ALL=C
  cache_dir="$HOME/.ichor"
  cache="$cache_dir/skill-scan.v1"
  pending=""
  trap 'rm -rf "$HASH_TMP"; if [[ -n "$pending" ]]; then rm -f -- "$pending"; fi' EXIT
  declare -A hashes headers
  hex='^[0-9a-f]{64}$'
  # Check a single bounded snapshot, never interpret its contents as shell or paths.
  load_cache() {
    local size version digest rows actual key hash header extra
    [[ -f "$cache" && ! -L "$cache" && -O "$cache" && -w "$cache" ]] || return 1
    size=$(stat -c '%a:%s' -- "$cache") || return 1
    [[ "$size" == 600:* && \${size#*:} -le 1600000 ]] || return 1
    {
      read -r version digest || return 1
      rows=$(cat) || return 1
    } < "$cache"
    [[ "$version" == v1 && "$digest" =~ $hex ]] || return 1
    actual=$(printf '%s' "$rows" | sha256sum) || return 1
    [[ \${actual%% *} == "$digest" ]] || return 1
    while read -r key hash header extra; do
      [[ "$key" =~ $hex && "$hash" =~ $hex && "$header" =~ ^[A-Za-z0-9+/]+=*$ &&
         \${#header} -le 2740 && -z "$extra" ]] || return 1
      hashes[$key]=$hash
      headers[$key]=$header
    done <<< "$rows"
  }

  # Reserve a private sibling before trusting any hits. A read-only home can still be scanned.
  if [[ ! -L "$cache_dir" ]] && mkdir -p -- "$cache_dir" 2>/dev/null &&
     [[ -O "$cache_dir" && ! -L "$cache" && ( ! -e "$cache" || ( -f "$cache" && -w "$cache" ) ) ]] &&
     pending=$(mktemp "$cache_dir/.scan.XXXXXXXX" 2>/dev/null); then
    if ! load_cache 2>/dev/null; then hashes=(); headers=(); fi
  fi

  # One traversal per tree. NUL framing keeps arbitrary names and link targets unambiguous.
  # Enumeration order changes only cost a miss. No atime, which our own reads would change.
  inventory() {
    {
      printf '%s\\0%s\\0%s\\0' "$name" "$place" "$real"
      find "$real" -printf '%P\\0%y %D %i %s %m %T@ %C@ %l\\0'
    } | sha256sum
  }

  # Only cache a complete front matter block. Ambiguous or malformed heads still go
  # through the original parser on every scan, without persisting body text.
  front_matter() {
    awk '
      { sub(/\\r$/, "") }
      NR == 1 && $0 != "---" { exit }
      !closed {
        front = front $0 "\\n"
        if (/^description:[ \\t]*[^ \\t]/) desc = 1
        if (NR > 1 && /^---[ \\t]*$/) closed = 1
        next
      }
      !body && /[^[:space:]]/ { body = 1; if ($0 == "---") ambiguous = 1 }
      END { if (closed && desc && !ambiguous) printf "%s", front }
    ' "$HASH_TMP/head" | base64 | tr -d '\\r\\n'
  }

  # hash_dir runs both batches in a pipeline group. Explicitly stop that stage
  # on a failed stat or file read, even where bash suppresses errexit.
  xargs() { command xargs "$@" || exit 1; }

  rows=""
  count=0
  dirty=0
  for name in "\${!primary_dir[@]}"; do
    real="\${primary_dir[$name]}"
    place="\${primary_place[$name]}"
    [[ -d "$real" && -f "$real/SKILL.md" && -r "$real/SKILL.md" ]] || exit 1
    before=$(inventory)
    key=\${before%% *}
    [[ "$key" =~ $hex ]] || exit 1
    if [[ -n "\${hashes[$key]-}" && ! -L "$real/SKILL.md" ]]; then
      h=\${hashes[$key]}
      hb64=\${headers[$key]}
      header=$hb64
    else
      # Command substitutions normally clear errexit. Keep failures inside hash_dir
      # (including xargs and upstream pipeline failures) fatal before emitting @done.
      h=$(set -e; hash_dir "$real")
      [[ "$h" =~ $hex ]] || exit 1
      head -c 2048 "$real/SKILL.md" > "$HASH_TMP/head"
      hb64=$(base64 < "$HASH_TMP/head" | tr -d '\\r\\n')
      after=$(inventory)
      [[ "$before" == "$after" ]] || exit 1
      header=""
      if [[ -n "$pending" && ! -L "$real/SKILL.md" ]]; then header=$(front_matter); fi
      dirty=1
    fi
    printf '@hash\\t%s\\t%s\\t%s\\n' "$name" "$place" "$h"
    printf '@head\\t%s\\t%s\\n' "$name" "$hb64"
    if [[ -n "$header" && $count -lt 512 ]]; then
      if (( count )); then rows+=$'\\n'; fi
      rows+="$key $h $header"
      count=$((count + 1))
    fi
  done
  if [[ -n "$pending" && ( $dirty == 1 || $count != \${#hashes[@]} ) ]]; then
    if digest=$(printf '%s' "$rows" | sha256sum) &&
       printf 'v1 %s\\n%s\\n' "\${digest%% *}" "$rows" > "$pending" &&
       mv -fT -- "$pending" "$cache" 2>/dev/null; then pending=""; fi
  fi
fi
echo "@done"
`
}
