# One script serves the base image, earlier images and the current versioned tool image.
set -e
set +x
umask 077
export PATH="$HOME/.ichor/bin:$HOME/.npm-global/bin:$PATH"
# An old login profile may export the previous credential. Never give either token to npm or probing tools.
export -n ANTHROPIC_AUTH_TOKEN ICHOR_MODEL_KEY
badInput() { echo "Invalid rental setup input." >&2; exit 3; }
phase=direct
case "${ICHOR_SETUP_VERSION:-}" in
  1) [[ "$ICHOR_SETUP_CHALLENGE" =~ ^[0-9a-f-]{36}$ ]] || badInput
     phase=$ICHOR_SETUP_PHASE
     [ "$phase" = probe ] || [ "$phase" = activate ] || badInput;;
  "") [ -n "${ICHOR_MODEL_KEY:-}" ] && [ "$ICHOR_MODEL_KEY" = "${ANTHROPIC_AUTH_TOKEN:-}" ] || badInput;;
  *) badInput;;
esac
[ -d ~/.ichor ] && [ -d ~/.codex ] && [ -d ~/.config/opencode ] || mkdir -p ~/.ichor ~/.codex ~/.config/opencode
# One at a time: after a new version of Ichor the setup of the old one may still run here.
exec 9>~/.ichor/setup.lock; flock -w 240 9 || { echo "Another setup still runs on the machine." >&2; exit 6; }
stage=$(mktemp -d "$HOME/.ichor/setup.XXXXXXXX")
trap 'rm -rf "$stage"' EXIT
{ echo 'export PATH="$HOME/.ichor/bin:$HOME/.npm-global/bin:$PATH"'
} > "$stage/env"

# A partial npm install can leave executable symlinks and a marker. Confirm all five run before clearing it.
have() { [ "$(command -v t3 claude codex opencode bun | wc -l)" = 5 ]; }
tools=(t3 claude codex opencode bun)
probeTools() {
  local i pid failed="" pids=()
  for i in "${!tools[@]}"; do
    timeout -k 2 15 "${tools[i]}" --version </dev/null > "$stage/version$i" 2>&1 &
    pids+=("$!")
  done
  for pid in "${pids[@]}"; do wait "$pid" || failed=1; done
  [ -z "$failed" ]
}
installed=; stale=; found=
have && found=1
if [ "$phase" = activate ]; then
  [ -n "$found" ] && [ ! -e ~/.ichor/installing ] || badInput
fi
if [ -e ~/.ichor/installing ]; then
  stale=1
  if [ -n "$found" ]; then probeTools || installed=repair; fi
fi
if [ -z "$found" ] || [ -n "$installed" ]; then
  g="$HOME/.npm-global"
  [ ! -L "$g" ] && [ ! -L "$g/lib" ] || { echo "@tools" >&2; exit 4; }
  for n in 1 2 3; do
    : > ~/.ichor/installing
    rm -rf "$g/lib/node_modules"; mkdir -p "$g/lib"
    [ $n = 1 ] || rm -rf ~/.npm/_cacache
    if timeout -k 5 150 npm install -g --prefix "$g" --no-fund --no-audit --allow-scripts=@anthropic-ai/claude-code,@opencode/cli,bun @NPM_TOOLS@ </dev/null >"$stage/npm.log" 2>&1 && have; then
      installed=1; break
    fi
    echo "@try $n"; grep -E '^npm (error|ERR!) (code [A-Z0-9_-]+|syscall [a-z]+|path /[-A-Za-z0-9_/@.]+)$' "$stage/npm.log" | head -12
    [ "$n" = 3 ] || sleep $((n * 2))
  done
  [ "$installed" = 1 ] || { echo "@tools" >&2; exit 4; }
fi
[ ! -e ~/.ichor/installing ] || rm -f ~/.ichor/installing
[ ! -d /opt/t3-runtime ] || [ -e ~/.t3/runtime ] || { mkdir -p ~/.t3; ln -s /opt/t3-runtime ~/.t3/runtime; }
[ ! -d /opt/mergiraf ] || [ ~/ichor/bin/mergiraf -ef /opt/mergiraf ] || { mkdir -p ~/ichor/bin; ln -sfn /opt/mergiraf ~/ichor/bin/mergiraf; }
# The one of npm is called bun.exe inside, and a program that looks for itself then finds no bun.
badTools() { echo "The rental tool versions could not be verified." >&2; exit 4; }
mapfile -t paths < <(type -P "${tools[@]}")
[ "${#paths[@]}" = 5 ] || badTools
for path in "${paths[@]}"; do [ -f "$path" ] && [ -x "$path" ] || badTools; done
b=$(readlink -f "${paths[4]}"); [ "${b##*/}" = bun ] || {
  mkdir -p ~/.ichor/bin; cp -f "$b" ~/.ichor/bin/bun.new; mv ~/.ichor/bin/bun.new ~/.ichor/bin/bun; ln -sf bun ~/.ichor/bin/bunx
  paths[4]=$HOME/.ichor/bin/bun
  hash -r
}

# Read data only. Old images do not advertise versions, so probe their tools without assuming today's pins.
kind=legacy; marker=; expected=()
if [ -f /opt/ichor-tools ]; then
  IFS= read -r marker < /opt/ichor-tools || badTools
  if [[ "$marker" = ichor-tools-v1 || "$marker" = "ichor-tools-v1 "* ]]; then
    read -r -a expected <<< "$marker"
    [ "${#expected[@]}" = 6 ] && [ "${expected[0]}" = ichor-tools-v1 ] || badTools
    kind=image
  fi
fi
if [ -n "$installed" ]; then kind=installed; fi
# Bind the cache to the actual binary behind each symlink. Never cache credentials, model access or service health.
files=$(stat -Lc '%n %d:%i %s %y %z' -- "${paths[@]}") || badTools
printf '%s\n' "ichor-tools-v1" "$marker" "$files" | sha256sum > "$stage/tools"
read -r digest _ < "$stage/tools"
[[ "$digest" =~ ^[0-9a-f]{64}$ ]] || badTools
if [ "$phase" = activate ]; then
  [ "$digest" = "$ICHOR_SETUP_DIGEST" ] || badTools
  check=checked
elif [ -z "$stale$installed" ] && cmp -s "$stage/tools" ~/.ichor/tools-v1; then
  check=cached
else
  check=checked
  if [ -z "$stale" ] || [ -n "$installed" ]; then probeTools || badTools; fi
  for i in "${!tools[@]}"; do
    IFS= read -r -d '' -n 8192 report < "$stage/version$i" || true
    [[ "$report" =~ [0-9]+(\.[0-9]+)+[-.0-9a-z]* ]] || badTools
    version=${BASH_REMATCH[0]}
    [ -n "$version" ] && [ "$version" = "${expected[i+1]:-$version}" ] || badTools
  done
fi
if [ "$phase" = probe ]; then
  # The controller sends no credentials on this pass. Authorization follows only after it checks the receipt.
  printf '@ichor-tools 1 %s %s %s %s\n' "$ICHOR_SETUP_CHALLENGE" "$kind" "$check" "$digest"
  exit 0
fi
if [ "$phase" = activate ]; then
  IFS= read -r ICHOR_MODEL_KEY && [[ "$ICHOR_MODEL_KEY" =~ ^[A-Za-z0-9_-]{43}$ ]] || badInput
  ANTHROPIC_AUTH_TOKEN=$ICHOR_MODEL_KEY
fi
[[ "$ICHOR_ORIGIN" =~ ^https?://([A-Za-z0-9._-]+|\[[a-fA-F0-9:]+\])(:[0-9]+)?$ ]] || badInput
export ANTHROPIC_BASE_URL="$ICHOR_ORIGIN/relay/model"
{
  for k in ANTHROPIC_BASE_URL ANTHROPIC_AUTH_TOKEN ICHOR_MODEL_KEY; do printf 'export %s=%q\n' "$k" "${!k}"; done
  [ ! -d /opt/aspire/bundle ] || echo 'export AspireCliBundlePath=/opt/aspire/bundle'
} >> "$stage/env"
changed=; cmp -s "$stage/env" ~/.ichor/env || changed=1
printf '%s://ichor:%s@%s\n' "${ICHOR_ORIGIN%%://*}" "$ICHOR_MODEL_KEY" "${ICHOR_ORIGIN#*://}" > "$stage/git"
models="$stage/models"
# A transfer can fail after HTTP 200. Require both results and keep last good files until validation succeeds.
if ! code=$(printf 'Authorization: Bearer %s\n' "$ICHOR_MODEL_KEY" | curl -q -s --retry 2 --retry-delay 1 --retry-max-time 40 -m 20 \
    --max-filesize 8388608 -o "$models" -w '%{http_code}' -H @- "$ANTHROPIC_BASE_URL/v1/models") || [ "$code" != 200 ]; then
  [[ "$code" =~ ^[0-9]{3}$ ]] || code=000
  echo "The machine cannot use the models through Ichor (HTTP $code)." >&2; exit 3
fi

printf 'model_provider = "ichor"\n[model_providers.ichor]\nname = "Ichor"\nbase_url = "%s/v1"\nenv_key = "ICHOR_MODEL_KEY"\nwire_api = "responses"\n' "$ANTHROPIC_BASE_URL" > "$stage/codex"
ICHOR_MODELS_FILE="$models" ICHOR_OPENCODE_FILE="$stage/opencode" bun -e '
const fs = require("fs"), home = process.env.HOME
let ids
try {
  ids = JSON.parse(fs.readFileSync(process.env.ICHOR_MODELS_FILE || home + "/.ichor/models.json")).data.map(m => m.id)
  if (!ids.length || ids.some(id => typeof id !== "string" || !id.trim())) throw Error()
} catch {
  console.error("CLIProxy returned an empty or invalid model list. OpenCode configuration was left unchanged.")
  process.exit(3)
}
// Gemini is an internal transport for Antigravity on machines without a login.
ids = ids.filter(id => id === "opencode-go/deepseek-v4.1-flash" || id.startsWith("gemini-"))
const config = process.env.ICHOR_OPENCODE_FILE || home + "/.config/opencode/opencode.json"
// An installed CLI alone does not register the optional provider in T3.
const data = (process.env.T3CODE_HOME || home + "/.t3") + "/userdata"
fs.mkdirSync(data, { recursive: true })
const file = data + "/settings.json"
let settings = {}
try {
  if (fs.existsSync(file)) settings = JSON.parse(fs.readFileSync(file, "utf8"))
  for (const entry of [settings, settings.providerInstances ?? {}]) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) throw Error()
  }
} catch {
  console.error("T3 settings are invalid. Existing settings were left unchanged.")
  process.exit(3)
}
fs.writeFileSync(config + ".new", JSON.stringify({ provider: { cliproxy: { npm: "@ai-sdk/openai", name: "CLI proxy",
  options: { baseURL: process.env.ANTHROPIC_BASE_URL + "/v1", apiKey: "{env:ICHOR_MODEL_KEY}" }, models: Object.fromEntries(ids.map(id => [id,
    // OpenCode Go models can finish without sending its tool calls over Responses.
    id.startsWith("opencode-go/") ? { provider: { npm: "@ai-sdk/openai-compatible" } } : {}])) } } }))
fs.renameSync(config + ".new", config)
const providers = settings.providerInstances ??= {}
if (!Object.hasOwn(providers, "opencode")) {
  providers.opencode = { driver: "opencode", enabled: true }
  const tmp = file + "." + process.pid
  fs.writeFileSync(tmp, JSON.stringify(settings), { mode: 0o600, flag: "wx" })
  fs.renameSync(tmp, file)
}' || exit 3
up() { [ "$(curl -q -s -m 2 -o /dev/null -w '%{http_code}' http://127.0.0.1:3773/)" = 200 ]; }
stopT3() {
  local service='[t]3 serve --host 127\.0\.0\.1 --port 3773([[:space:]]|$)'
  pkill -f "$service" 2>/dev/null || return 0
  for ((i=0; i<50; i++)); do pgrep -f "$service" >/dev/null 2>&1 || return 0; sleep 0.1; done
  pkill -9 -f "$service" 2>/dev/null || true
  sleep 0.1
}
start=
if [ -n "$changed" ]; then
  stopT3
  if up; then echo "T3 Code did not stop." >&2; exit 5; fi
  start=1
elif ! up; then
  start=1
fi
if [ -n "$start" ]; then
  # A rejected activation must never leave T3 serving with an unpublished credential.
  trap 'if [ "$?" != 0 ]; then stopT3; fi; rm -rf "$stage"' EXIT
  ( . "$stage/env"; cd ~; exec nohup setsid t3 serve --host 127.0.0.1 --port 3773 --no-browser ) >~/.ichor/t3.log 2>&1 </dev/null 9>&- &
  deadline=$((SECONDS + 90)); pause=0.025
  until up; do
    [ "$SECONDS" -lt "$deadline" ] || { echo "T3 Code did not start." >&2; exit 5; }
    sleep "$pause"
    case "$pause" in 0.025) pause=0.05;; 0.05) pause=0.075;; *) pause=0.2;; esac
  done
fi
timeout -k 2 20 t3 thread list --project "$HOME" --json >/dev/null 2>&1 || timeout -k 2 20 t3 project add "$HOME" --title Home >/dev/null 2>&1 || {
  echo "T3 Code could not open the home project." >&2; exit 5
}
grep -qs ichor/env ~/.profile || echo '. "$HOME/.ichor/env"' >> ~/.profile
# Read the effective entries on every wake. An unchanged configuration needs no series of Git writes.
urls=(https://github.com/ git@github.com: ssh://git@github.com/)
gitReady() {
  local entry key value helper="" name="" email="" n=0
  while IFS= read -r -d '' entry; do
    if [ "$entry" = "done" ]; then [ "$helper$name$email" = 111 ] && [ "$n" = 3 ]; return; fi
    key=${entry%%$'\n'*}; value=${entry#*$'\n'}
    case "$key" in
      credential.helper) return 1;;
      "credential.$ICHOR_ORIGIN.helper") [ -z "$helper" ] && [ "$value" = "store --file=$HOME/.git-credentials" ] || return 1; helper=1;;
      "url.$ICHOR_ORIGIN/relay/git/.insteadof") [ "$value" = "${urls[n]}" ] || return 1; ((n+=1));;
      user.name) name=1;;
      user.email) email=1;;
    esac
  done < <(git config --global --null --get-regexp '^(credential(\..+)?\.helper|url\..+\.insteadof|user\.(name|email))$' 2>/dev/null && printf 'done\0')
  return 1
}
if ! gitReady; then
  git config --global --unset-all credential.helper || [ "$?" = 5 ]
  git config --global --replace-all "credential.$ICHOR_ORIGIN.helper" "store --file=$HOME/.git-credentials"
  git config --global --unset-all "url.$ICHOR_ORIGIN/relay/git/.insteadOf" || [ "$?" = 5 ]
  for u in "${urls[@]}"; do git config --global --add "url.$ICHOR_ORIGIN/relay/git/.insteadOf" "$u"; done
  git config --global user.name >/dev/null || git config --global user.name Ichor
  git config --global user.email >/dev/null || git config --global user.email ichor@localhost
  gitReady || badInput
fi
# Check every target before publishing any of the new files. Keep old files available until the last rename succeeds.
ICHOR_STAGE="$stage" bun -e '
const fs = require("node:fs"), home = process.env.HOME, stage = process.env.ICHOR_STAGE
const files = { tools: ".ichor/tools-v1", models: ".ichor/models.json", opencode: ".config/opencode/opencode.json",
  codex: ".codex/config.toml", git: ".git-credentials", env: ".ichor/env" }
const done = []
try {
  const moves = Object.entries(files).map(([key, path]) => {
    const to = home + "/" + path, from = stage + "/" + key
    const old = fs.lstatSync(to, { throwIfNoEntry: false })
    if (old && !old.isFile()) throw Error()
    if (old) fs.linkSync(to, from + ".old")
    return { to, from, old }
  })
  for (const m of moves) { fs.renameSync(m.from, m.to); done.push(m) }
} catch {
  for (const m of done.reverse()) {
    try { if (m.old) fs.renameSync(m.from + ".old", m.to); else fs.unlinkSync(m.to) } catch {}
  }
  console.error("The rented machine could not finish setup.")
  process.exit(3)
}' || exit 3
if [ "$phase" = activate ]; then
  printf '@ichor-setup 1 %s %s\n' "$ICHOR_SETUP_CHALLENGE" "$digest"
fi
