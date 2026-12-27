/** The receiver runs under the same per-home flock for normal and recovery batches. */
export function skillBringScript(hashDirFn: string, knownDirsBash: string, extraDirsBash: string): string {
  return `set -e
${hashDirFn}
mkdir -p "$HOME/.ichor"
exec 9>"$HOME/.ichor/skills.lock"
flock -w 120 9

tmpin=$(mktemp "$HOME/.ichor/.in.XXXXXX")
HASH_TMP=$(mktemp -d)
trap 'rm -rf "$tmpin" "$HASH_TMP"' EXIT
cat > "$tmpin"
last_line=$(tail -n 1 "$tmpin" 2>/dev/null || true)
if [ "$last_line" != "END" ]; then
  echo "@truncated"
  exit 1
fi

KNOWN_DIRS=(${knownDirsBash})
EXTRA_DIRS=(${extraDirsBash})

in_lock_file() {
  local name="$1"
  [ -f "$HOME/.agents/.skill-lock.json" ] || return 1
  tr -d ' \\t\\r\\n' < "$HOME/.agents/.skill-lock.json" | grep -qF "\\"$name\\":{"
}

exists_anywhere() {
  local name="$1"
  local rel p
  for rel in "\${KNOWN_DIRS[@]}"; do
    p="$HOME/$rel/$name"
    if [ -e "$p" ] || [ -L "$p" ]; then
      return 0
    fi
  done
  return 1
}

exists_in_extra() {
  local name="$1"
  local rel p
  for rel in "\${EXTRA_DIRS[@]}"; do
    p="$HOME/$rel/$name"
    if [ -e "$p" ] || [ -L "$p" ]; then
      return 0
    fi
  done
  return 1
}

links_intact() {
  local name="$1"
  local l1="$HOME/.claude/skills/$name"
  local l2="$HOME/.gemini/config/skills/$name"
  [ -L "$l1" ] && [ "$(readlink -- "$l1")" = "../../.agents/skills/$name" ] || return 1
  [ -L "$l2" ] && [ "$(readlink -- "$l2")" = "../../../.agents/skills/$name" ] || return 1
  return 0
}

is_unchanged_ours() {
  local name="$1" old_hash="$2"
  local target="$HOME/.agents/skills/$name"
  if in_lock_file "$name"; then return 1; fi
  if exists_in_extra "$name"; then return 1; fi
  [ -d "$target" ] && [ ! -L "$target" ] || return 1
  links_intact "$name" || return 1
  local cur_hash
  cur_hash=$(hash_dir "$target" 2>/dev/null || true)
  [ "$cur_hash" = "$old_hash" ]
}

declare -A state_hash
declare -A state_commit
dirty=0

write_manifest() {
  local tmpf
  tmpf=$(mktemp "$HOME/.ichor/skills.json.XXXXXX")
  {
    printf '{"version":1,"skills":{'
    local first=1 name h c
    for name in $(printf '%s\\n' "\${!state_hash[@]}" | LC_ALL=C sort); do
      [ -n "$name" ] || continue
      h="\${state_hash[$name]}"
      c="\${state_commit[$name]}"
      if [ "$first" = "0" ]; then printf ','; fi
      first=0
      printf '"%s":{"name":"%s","hash":"%s","commit":"%s","places":[".agents/skills/%s",".claude/skills/%s",".gemini/config/skills/%s"]}' \\
        "$name" "$name" "$h" "$c" "$name" "$name" "$name"
    done
    printf '}}\\n'
  } > "$tmpf"
  chmod 0600 "$tmpf" 2>/dev/null || true
  mv -f "$tmpf" "$HOME/.ichor/skills.json"
}

base="$HOME/.agents/skills"
pending="$HOME/.ichor/skills.unfinished"

# A rename preserves these identities. Birth time where available distinguishes
# inode reuse. The staging parent stays in place until after the manifest write.
identity() {
  [ -d "$1" ] && [ ! -L "$1" ] || return 1
  TZ=UTC stat -c '%d:%i:%w' -- "$1" | tr ' ' _
}

matches() {
  [ "$(identity "$1")" = "$2" ] && [ "$(hash_dir "$1" 2>/dev/null)" = "$3" ]
}

record() {
  local tmp
  tmp=$(mktemp "$pending.XXXXXX")
  printf '%s %s %s %s %s %s %s %s %s\\n' "$name" "$new_hash" "$commit" "$old_hash" "$old_id" "\${stage##*/}" "$stage_id" "$new_id" "$1" > "$tmp"
  mv -f "$tmp" "$pending"
}

# Only remove known children of this operation. Never sweep by prefix.
finish() {
  if [ -n "$stage" ] && [ "$(identity "$stage")" = "$stage_id" ]; then
    if [ "$(identity "$stage/dir")" = "$new_id" ]; then
      if [ "$phase" = extracting ] || matches "$stage/dir" "$new_id" "$new_hash"; then
        rm -rf -- "$stage/dir"
      fi
    elif matches "$stage/dir" "$old_id" "$old_hash"; then
      rm -rf -- "$stage/dir"
    fi
    if [ "$(identity "$base/$name")" = "$new_id" ] && matches "$stage/old" "$old_id" "$old_hash"; then
      rm -rf -- "$stage/old"
    fi
    rmdir "$stage" 2>/dev/null || true
  fi
  rm -f -- "$pending"
}

compatible() {
  if [ -L "$1" ]; then
    [ "$(readlink -- "$1")" = "$2" ]
  else
    [ ! -e "$1" ]
  fi
}

# A conflicting or edited target must not be claimed by a subsequent delta,
# even if its replacement happens to have the old manifest's exact bytes.
foreign() {
  if [ -n "\${state_hash[$name]}" ]; then
    unset 'state_hash[$name]' 'state_commit[$name]'
    write_manifest
  fi
  printf '@foreign\\t%s\\tchanged\\n' "$name"
}

publish() {
  if [ "$old_hash" = "-" ]; then
    mv -n -T "$stage/dir" "$target"
  else
    trap '' HUP PIPE
    if ! mv --exchange -T "$stage/dir" "$target" 2>/dev/null; then
      mv -T "$target" "$stage/old"
      if ! mv -n -T "$stage/dir" "$target"; then
        mv -n -T "$stage/old" "$target" || true
        exit 1
      fi
    fi
    trap - HUP PIPE
  fi
}

# Both normal delivery and replay enter here. The desired revision gates
# publication. If a rename already happened, describe the actual bytes so
# the caller can compute its latest update or removal from a fresh scan.
resume() {
  local want="$1" wanted_commit="$2" listed="\${state_hash[$name]:--}"
  local target="$base/$name" l1="$HOME/.claude/skills/$name" l2="$HOME/.gemini/config/skills/$name"
  local to1="../../.agents/skills/$name" to2="../../../.agents/skills/$name"
  if [ "$listed" != "$old_hash" ] && [ "$listed" != "$new_hash" ]; then return 0; fi
  if in_lock_file "$name" || exists_in_extra "$name" ||
    ! compatible "$l1" "$to1" || ! compatible "$l2" "$to2"; then
    foreign
    return
  fi

  if [ "$phase" = legacy ]; then
    # The original two-field fresh intent is the only ownership witness
    # available on older servers. Never apply it to an update.
    [ "$listed" = "-" ] || return 0
    new_id=$(identity "$target") || return 0
  elif [ "$(identity "$target")" != "$new_id" ]; then
    [ -n "$stage" ] || return 0
    if [ "$old_hash" != "-" ]; then
      # A fallback rename can leave the canonical path absent. Restore
      # the previous version first, even if the desired revision changed.
      if [ ! -e "$target" ] && [ ! -L "$target" ] && matches "$stage/old" "$old_id" "$old_hash"; then
        mv -n -T "$stage/old" "$target"
      fi
      if [ "$listed" != "$old_hash" ] || ! matches "$target" "$old_id" "$old_hash"; then
        foreign
        return
      fi
    elif exists_anywhere "$name"; then
      foreign
      return
    fi
    [ "$new_hash" = "$want" ] || return 0
    if [ "$3" != verified ]; then
      matches "$stage/dir" "$new_id" "$new_hash" || return 0
      if [ "$phase" = extracting ]; then
        phase=ready
        record "$phase"
      fi
    fi
    publish
  fi

  if [ "$phase" = extracting ] || ! matches "$target" "$new_id" "$new_hash"; then
    foreign
    return
  fi
  # Do not create new links to a superseded or withdrawn fresh install.
  # Moving it back into its private stage makes a second cut replayable.
  if [ "$new_hash" != "$want" ] && [ "$old_hash" = "-" ] && [ "$listed" = "-" ] &&
    [ -n "$stage" ] && ! links_intact "$name"; then
    if [ -L "$l1" ]; then rm -- "$l1"; fi
    if [ -L "$l2" ]; then rm -- "$l2"; fi
    mv -n -T "$target" "$stage/dir"
    [ ! -e "$target" ] || exit 1
    return 0
  fi
  mkdir -p "$HOME/.claude/skills" "$HOME/.gemini/config/skills"
  [ -L "$l1" ] || ln -s -T "$to1" "$l1"
  [ -L "$l2" ] || ln -s -T "$to2" "$l2"
  if ! links_intact "$name"; then foreign; return; fi
  if [ "$new_hash" = "$want" ]; then commit="$wanted_commit"; fi
  if [ "$listed" != "$new_hash" ] || [ "\${state_commit[$name]}" != "$commit" ]; then
    state_hash["$name"]="$new_hash"
    state_commit["$name"]="$commit"
    write_manifest
  fi
  if [ "$old_hash" = "-" ]; then
    printf '@installed\\t%s\\t%s\\n' "$name" "$new_hash"
  else
    printf '@updated\\t%s\\t%s\\n' "$name" "$new_hash"
  fi
}

declare -A desired revision
# First pass: load KEEP entries and verify they are still intact.
while IFS=' ' read -r cmd a1 a2 a3 a4 a5; do
  if [ "$cmd" = "KEEP" ]; then
    name="$a1"; old_hash="$a2"; old_commit="$a3"
    if is_unchanged_ours "$name" "$old_hash"; then
      state_hash["$name"]="$old_hash"
      state_commit["$name"]="$old_commit"
      printf '@kept\\t%s\\t%s\\n' "$name" "$old_hash"
    else
      dirty=1
      printf '@tampered\\t%s\\n' "$name"
    fi
  elif [ "$cmd" = "RECOVER" ]; then
    desired["$a1"]="$a2"
    revision["$a1"]="$a3"
  elif [ "$cmd" = "MISSING" ]; then
    # Only a manifest entry without a pending swap can vouch for dangling links.
    # Recheck every location under the lock before freeing the name for a fresh install.
    name="$a1"
    target="$base/$name"
    l1="$HOME/.claude/skills/$name"
    l2="$HOME/.gemini/config/skills/$name"
    if [ ! -e "$target" ] && [ ! -L "$target" ] && ! in_lock_file "$name" && ! exists_in_extra "$name" &&
      compatible "$l1" "../../.agents/skills/$name" && compatible "$l2" "../../../.agents/skills/$name"; then
      if [ -L "$l1" ]; then rm -- "$l1"; fi
      if [ -L "$l2" ]; then rm -- "$l2"; fi
      dirty=1
    else
      state_hash["$name"]="$a2"
      state_commit["$name"]="$a3"
    fi
  elif [ "$cmd" = "PRE" ]; then
    # Previous manifest entry for skills we are about to update or remove (kept until processed).
    state_hash["$a1"]="$a2"
    state_commit["$a1"]="$a3"
  fi
done < "$tmpin"

if [ -f "$pending" ]; then
  IFS=' ' read -r name new_hash commit old_hash old_id folder stage_id new_id phase < "$pending"
  [[ "$name" =~ ^[a-z0-9]([a-z0-9-]{0,62}[a-z0-9])?$ && "$new_hash" =~ ^[a-f0-9]{64}$ ]]
  [ -n "\${desired[$name]}" ] || exit 1
  if [ -z "$commit" ] && [ -z "$folder" ]; then
    phase=legacy; stage=""; old_hash="-"; commit=0000000
  else
    [[ "$folder" == ".ichor-swap.$name."* && "\${folder##*.}" =~ ^[a-zA-Z0-9]{6}$ && "$folder" != */* ]]
    [[ "$commit" =~ ^[a-f0-9]+$ && ( "$phase" = ready || "$phase" = extracting ) ]]
    stage="$base/$folder"
    if [ "$(identity "$stage")" != "$stage_id" ]; then
      # A cut after cleanup but before clearing the intent needs no staging.
      stage=""
    fi
  fi
  resume "\${desired[$name]}" "\${revision[$name]}"
  finish
fi

# Second pass: REMOVE and INSTALL actions.
while IFS=' ' read -r cmd a1 a2 a3 a4 a5; do
  if [ "$cmd" = "REMOVE" ]; then
    name="$a1"; old_hash="$a2"
    if is_unchanged_ours "$name" "$old_hash"; then
      l1="$HOME/.claude/skills/$name"
      l2="$HOME/.gemini/config/skills/$name"
      [ -L "$l1" ] && [ "$(readlink -- "$l1")" = "../../.agents/skills/$name" ] && rm -f -- "$l1"
      [ -L "$l2" ] && [ "$(readlink -- "$l2")" = "../../../.agents/skills/$name" ] && rm -f -- "$l2"
      target="$HOME/.agents/skills/$name"
      rmtmp=$(mktemp -d "$HOME/.agents/skills/.ichor-rm.XXXXXX")
      mv -T "$target" "$rmtmp/old"
      rm -rf "$rmtmp"
      unset 'state_hash[$name]' 2>/dev/null || true
      unset 'state_commit[$name]' 2>/dev/null || true
      dirty=1
      write_manifest
      printf '@removed\\t%s\\n' "$name"
    else
      unset 'state_hash[$name]' 2>/dev/null || true
      unset 'state_commit[$name]' 2>/dev/null || true
      dirty=1
      write_manifest
      printf '@kept_foreign\\t%s\\n' "$name"
    fi
  elif [ "$cmd" = "INSTALL" ]; then
    name="$a1"; new_hash="$a2"; old_hash="$a3"; commit="$a4"; tar_b64="$a5"
    mkdir -p "$base"
    target="$base/$name"
    old_id="-"
    if [ "$old_hash" = "-" ]; then
      if in_lock_file "$name" || exists_anywhere "$name"; then
        printf '@foreign\\t%s\\texists\\n' "$name"
        continue
      fi
    else
      old_id=$(identity "$target" || true)
      if ! is_unchanged_ours "$name" "$old_hash"; then
        foreign
        continue
      fi
    fi

    stage=$(mktemp -d "$base/.ichor-swap.$name.XXXXXX")
    mkdir "$stage/dir"
    stage_id=$(identity "$stage")
    new_id=$(identity "$stage/dir")
    phase=extracting
    record "$phase"
    if ! (umask 022; printf '%s' "$tar_b64" | base64 -d | tar --no-same-owner -xf - -C "$stage/dir"); then
      finish
      printf '@error\\t%s\\ttar_failed\\n' "$name"
      exit 1
    fi
    if ! matches "$stage/dir" "$new_id" "$new_hash"; then
      finish
      printf '@error\\t%s\\thash_mismatch\\n' "$name"
      exit 1
    fi
    phase=ready
    record "$phase"
    resume "$new_hash" "$commit" verified
    finish
  fi
done < "$tmpin"

if [ "$dirty" = "1" ]; then write_manifest; fi
echo "@done"
`
}
