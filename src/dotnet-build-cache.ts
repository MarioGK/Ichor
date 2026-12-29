export function usesWarmDotnet(cmd: string): boolean {
  return /\bdotnet\s+build\b/i.test(cmd)
}

export const warmDotnetAcquire = `warm_slot=0
warm_sig_file=
if [ "\${ICHOR_WARM_DOTNET:-}" = "1" ]; then
  mkdir -p "$root/warm"
  for s in 1 2 3 4; do
    exec 4>>"$root/warm/\${ID}-slot-$s.lock"
    if flock -n 4; then
      rmdir "$wt" 2>/dev/null || true
      wt="$root/warm/\${ID}-slot-$s"
      warm_sig_file="$root/warm/\${ID}-slot-$s.sig"
      warm_slot=1
      break
    fi
    exec 4>&-
  done
fi`

export const warmDotnetCheckout = `warm_checkout() {
  if [ ! -d "$wt/.git" ]; then
    rm -rf -- "$wt"
    git clone -q --shared --no-checkout -- "$d" "$wt"
  else
    git -C "$wt" config remote.origin.url "$d" 2>/dev/null || true
  fi
  if [ -n "$COMPARISON_MAIN" ]; then
    git check-ref-format "refs/heads/$MAIN_BRANCH" || return 1
    git -C "$wt" update-ref --no-deref "refs/remotes/origin/$MAIN_BRANCH" "$COMPARISON_MAIN"
  fi
  git -C "$wt" checkout -q --detach --force "$CHECKOUT"
  git -C "$wt" reset -q --hard "$CHECKOUT"
  git -C "$wt" clean -q -fdx -e 'artifacts/obj/' -e 'artifacts/bin/' -e 'obj/' -e 'bin/' -e '**/obj/' -e '**/bin/'
  local sig prev
  sig=$({ git -C "$wt" ls-tree -r "$CHECKOUT" 2>/dev/null | grep -E '(\\.(props|targets|csproj|fsproj|vbproj|sln|slnx)|(^|/)global\\.json|packages\\.lock\\.json)$' || true; } | sha256sum | cut -d' ' -f1)
  prev=$(cat "$warm_sig_file" 2>/dev/null || true)
  if [ "$sig" != "$prev" ]; then
    rm -rf -- "$wt/artifacts/obj" "$wt/artifacts/bin" 2>/dev/null || true
    find "$wt" -maxdepth 6 -type d \\( -name obj -o -name bin \\) -not -path "$wt/.git/*" -exec rm -rf -- {} + 2>/dev/null || true
  fi
  printf '%s' "$sig" > "$warm_sig_file" 2>/dev/null || true
}`
