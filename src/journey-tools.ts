/** Bryta's Journey only looks for 'chromium' and 'Xvfb'. Proofs get a new
 * HOME, so bind the installed tools before entering it. Never install or
 * download a browser in a proof, or replace an explicitly configured tool. */
import { needsNativeRelease } from "./release-checks.ts"

export function usesJourney(target: { url: string }, command: string) {
  return command.includes("tests/Bryta.Journey") && needsNativeRelease(target)
}

export const journeyTools = `if [ "\${ICHOR_JOURNEY:-}" = 1 ]; then
  journey_tool() {
    local name="$1" setting="$2" bin="$3" path bundle
    shift 3
    if [ -n "\${!name:-}" ] || [ -n "\${!setting:-}" ] || type -P "$bin" >/dev/null; then return; fi
    for path in "$@"; do
      [[ "$path" = /* && -f "$path" && -x "$path" ]] || continue
      # A Nix store can contain local derivations. Only accept a signed
      # package when no configured path or profile provides this tool.
      if [[ "$path" == /nix/store/* ]]; then
        bundle="\${path%/bin/*}"
        timeout 4 nix --extra-experimental-features nix-command store verify --offline --no-contents --sigs-needed 1 "$bundle" >/dev/null 2>&1 || continue
      fi
      keep+=("$name=$path")
      return
    done
  }
  # elastic.ts may have repaired a read-only image in the worker's cache. HOME is
  # still the real one here. The proof's PLAYWRIGHT_BROWSERS_PATH may only be in keep.
  journey_chromium=()
  for cache in "\${PLAYWRIGHT_BROWSERS_PATH:-/opt/browsers}" "$HOME/.cache/ms-playwright"; do
    journey_chromium+=("$cache"/chromium_headless_shell-*/chrome*/*headless?shell "$cache"/chromium-*/chrome-linux*/chrome)
  done
  journey_tool BRYTA_CHROMIUM Bryta__Aspire__Chromium chromium \\
    /usr/bin/google-chrome-stable /usr/bin/google-chrome \\
    "\${journey_chromium[@]}" \\
    /nix/store/*-chromium-[0-9]*/bin/chromium
  journey_tool BRYTA_XVFB Bryta__Aspire__Xvfb Xvfb /nix/store/*-xvfb-[0-9]*/bin/Xvfb
fi`
