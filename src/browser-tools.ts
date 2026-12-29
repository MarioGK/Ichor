/** Platform-wide browser and headless display discovery for isolated proof checkouts.
 * Proofs run with a fresh HOME, so expose already-installed chromium and Xvfb via a private shim
 * directory on PATH when they are not directly on PATH. Never downloads or overrides existing PATH tools. */

export const browserTools = `ichor_bin=
expose_tool() {
  local bin="$1" path bundle
  shift
  if type -P "$bin" >/dev/null 2>&1; then return; fi
  for path in "$@"; do
    [[ "$path" = /* && -f "$path" && -x "$path" ]] || continue
    # A Nix store can contain local derivations. Accept only a signed store path when PATH lacks this tool.
    if [[ "$path" == /nix/store/* ]]; then
      bundle="\${path%/bin/*}"
      timeout 4 nix --extra-experimental-features nix-command store verify --offline --no-contents --sigs-needed 1 "$bundle" >/dev/null 2>&1 || continue
    fi
    if [ -z "$ichor_bin" ]; then
      ichor_bin="$hd/.ichor-bin"
      mkdir -p "$ichor_bin"
    fi
    ln -sf -- "$path" "$ichor_bin/$bin"
    return
  done
}
ichor_chromium=()
for cache in "\${PLAYWRIGHT_BROWSERS_PATH:-/opt/browsers}" "$real/.cache/ms-playwright"; do
  ichor_chromium+=("$cache"/chromium_headless_shell-*/chrome*/*headless?shell "$cache"/chromium-*/chrome-linux*/chrome)
done
expose_tool chromium /usr/bin/google-chrome-stable /usr/bin/google-chrome "\${ichor_chromium[@]}" /nix/store/*-chromium-[0-9]*/bin/chromium
expose_tool Xvfb /nix/store/*-xvfb-[0-9]*/bin/Xvfb
if [ -n "$ichor_bin" ]; then keep+=("PATH=$PATH:$ichor_bin"); fi`
