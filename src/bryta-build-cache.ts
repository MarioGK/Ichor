/** Warm per-worker incremental build slots for .NET checkouts. Pure shell snippets; no store or I/O. */

/** True only when the command runs a .NET build that writes artifacts/obj and artifacts/bin. Standalone --no-build checks stay in clean throwaway worktrees so binaries or sidecar files never leak across runs. */
export function usesWarmDotnet(cmd: string): boolean {
  return /\b(?:dotnet\s+build|bryta_build)\b/.test(cmd)
}

/** Acquires an exclusive warm checkout slot under $root/warm when ICHOR_WARM_DOTNET=1, keeping gitignored artifacts/obj and artifacts/bin across clean detached checkouts. Falls back to normal throwaway worktree if all slots are busy. */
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

/** Cleanly checks out $CHECKOUT inside a warm slot, resetting tracked/untracked source files and wiping obj/bin only when build definitions changed or a fresh rebuild was requested. */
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
  git -C "$wt" clean -q -fdx -e artifacts/
  rm -rf -- "$wt/artifacts/host-startup" "$wt/artifacts/proof" 2>/dev/null || true
  local sig prev
  sig=$(git -C "$wt" ls-tree -r "$CHECKOUT" -- '*.props' '*.targets' global.json '*.csproj' '*.slnx' '*packages.lock.json' 2>/dev/null | sha256sum | cut -d' ' -f1)
  prev=$(cat "$warm_sig_file" 2>/dev/null || true)
  if [ "$sig" != "$prev" ]; then
    rm -rf -- "$wt/artifacts/obj" "$wt/artifacts/bin" 2>/dev/null || true
  fi
  printf '%s' "$sig" > "$warm_sig_file" 2>/dev/null || true
}`
