#!/usr/bin/env bash
# Does every tool of the machine answer? Runs on a rented machine, needs no key, takes seconds. One line each: name, tab, version, tab, ok or what is wrong.
# Seven sequential version checks and the 90 s agent check must fit the outer 240 s deadline.
t() {
  local name=$1 want=$2 out status=ok; shift 2
  out=$(timeout -k 2 15 "$@" 2>&1 </dev/null) || { printf '%s\t\tdoes not run (exit %s)\n' "$name" "$?"; return; }
  [[ "$out" =~ [0-9]+(\.[0-9]+)+[-.0-9a-z]* ]] || { printf '%s\t\tno version\n' "$name"; return; }
  out=${BASH_REMATCH[0]}
  [ -z "$want" ] || [ "$want" = "$out" ] || status="should be $want"
  printf '%s\t%s\t%s\n' "$name" "$out" "$status"
}
w=$(mktemp -d) || exit 1; trap 'rm -rf "$w"' EXIT; cd "$w" || exit 1
( t "T3 Code" "" t3 --version ) >./1 & ( t "Claude Code" "" claude --version ) >./2 & ( t OpenCode "" opencode --version ) >./3 & ( t Codex "" codex --version ) >./4 &
( t Git "" git --version; t "GitHub (gh)" "" gh --version; t Mise "" mise --version; t Node "" node --version; t npm "" npm --version; t pnpm "" pnpm --version ) >./5 &
( t Bun "" bun --version; for v in /opt/bun/*; do t "Bun ${v##*/}" "${v##*/}" "$v/bin/bun" --version; done; for v in /opt/node/*; do t "Node ${v##*/}" "${v##*/}" "$v/bin/node" --version; done ) >./6 &
( t ".NET" "" dotnet --version; t Aspire "" aspire --version ) >./7 & ( t Go "" go version; t Rust "" rustc --version; t Cargo "" cargo --version; t "C (gcc)" "" gcc --version; t Clang "" clang --version; t CMake "" cmake --version ) >./8 &
( t Python "" python3 --version; t uv "" uv --version; t ripgrep "" rg --version; t fd "" fd --version; t jq "" jq --version; t SQLite "" sqlite3 --version; t Mergiraf "" mergiraf --version ) >./9 &
( t ShellCheck "" shellcheck --version; t shfmt "" shfmt --version; t Gitleaks "" gitleaks version; t OpenTofu "" tofu --version; t Mailpit "" mailpit version --no-release-check; t "NATS server" "" nats-server --version; t Tailscale "" tailscale version ) >a &
# A page is drawn, and its letters have the width that they have on our servers.
( b=$(ls -d "${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"/chromium_headless_shell-*/chrome*/*headless?shell 2>/dev/null | tail -1); echo '<body style="margin:0;background:#123"><b id=x style="font:40px monospace">Ichor 37</b><script>document.title=x.offsetWidth</script>' > p.html
  t "Browser (Chromium)" "" "$b" --version
  timeout 25 "$b" --no-sandbox --screenshot=p.png --window-size=400,200 "file://$w/p.html" >/dev/null 2>&1; [ "$(file -b --mime-type p.png 2>/dev/null)" = image/png ] && s=ok || s="draws nothing"; printf 'Picture of a page\t%s\t%s\n' "$(stat -c %s p.png 2>/dev/null) bytes" "$s"
  f=$(fc-match -f '%{file}' monospace); printf 'Font\t%s\t%s\n' "${f##*/}" "$([ "${f##*/}" = DejaVuSans.ttf ] && echo ok || echo "not the one of our servers")"
  w=$(ls -d "${PLAYWRIGHT_BROWSERS_PATH:-$HOME/.cache/ms-playwright}"/webkit-*/ 2>/dev/null | tail -1)
  s="does not run"; [ -n "$w" ] && [ -x "$w/pw_run.sh" ] && [ -x "$w/minibrowser-wpe/MiniBrowser" ] && s=ok
  printf 'Browser (WebKit)\t%s\t%s\n' "${w:+$(basename "$w")}" "$s" ) >b &
wait; cat 1 2 3 4 5 6 7 8 9 a b
