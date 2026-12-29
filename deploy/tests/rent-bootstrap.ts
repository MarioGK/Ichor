/**
 * Golden image pins, bootstrap and model readiness, in isolated local fixtures only:
 * - Only ARG pins are read/replaced; absent, stale, malformed and mismatched pins stay safe.
 * - SETUP cold, warm with a new token and warm with the same environment: warm unchanged boots no T3
 *   and never sleeps two seconds; a new token restarts T3 cleanly; stale install markers self-heal.
 * - Setup failures (HTTP error, empty model list, bad T3 settings, failed npm install) keep previous
 *   working files and return the documented exit code.
 * - The embedded CLIProxy readiness check passes only when configs, model list, token and T3 provider match,
 *   and reports each missing or malformed piece without contacting a provider.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const nodeBin = Bun.which("node")
if (!process.env.RENT_BOOTSTRAP) {
  const dir = mkdtempSync("/tmp/ichor-rent-bootstrap-"), home = join(dir, "home")
  mkdirSync(home)
  const p = Bun.spawn([process.execPath, import.meta.path], {
    stdout: "inherit", stderr: "inherit",
    env: {
      PATH: process.env.PATH!, HOME: home, ICHOR_HOME: join(dir, "ichor"), ICHOR_TEST: "1",
      RENT_BOOTSTRAP: dir, ...(nodeBin ? { RENT_BOOTSTRAP_NODE: nodeBin } : {}),
    },
  })
  const code = await p.exited
  rmSync(dir, { recursive: true, force: true })
  process.exit(code)
}

const root = process.env.RENT_BOOTSTRAP!
const node = process.env.RENT_BOOTSTRAP_NODE ?? Bun.which("node")
need(node, "node is needed by the rental bootstrap fixture.")
const home = process.env.HOME!
const image = await import("../../src/rent-image.ts")
const SETUP = readFileSync(new URL("../../deploy/rent/bootstrap.sh", import.meta.url), "utf8").replace("@NPM_TOOLS@", image.npmTools())
need(SETUP.includes(`bun@${image.pins().BUN}`) && SETUP.includes('command -v t3 claude codex opencode bun | wc -l)" = 5'), "The bootstrap script lost its pinned tools or five-program check.")
const syntax = Bun.spawnSync(["bash", "-n"], { stdin: Buffer.from(SETUP), stdout: "pipe", stderr: "pipe" })
need(syntax.exitCode === 0, `bash -n failed on the bootstrap script: ${syntax.stderr.toString()}`)

// --- Pins and recipe: only ARG lines, safe versions, absent/stale/mismatched pins ---
const pins = image.pins()
need(pins.CODEX && pins.T3 && pins.OPENCODE && pins.BUN, "The recipe pins are missing.")
need(!("GOFLAGS" in pins) && !("DEBIAN_FRONTEND" in pins), `A non-ARG assignment was read as a pin: ${JSON.stringify(pins)}`)
const custom = "ARG AAA=1.0.0 BBB=2.0.0 \\\n  CCC=3.0.0\nENV GOFLAGS=-modcacherw\n"
need(image.recipe({ AAA: "9.9.9", CCC: "8.8.8", GOFLAGS: "x", MISSING: "7.7.7" }, custom) === "ARG AAA=9.9.9 BBB=2.0.0 \\\n  CCC=8.8.8\nENV GOFLAGS=-modcacherw\n", "The recipe changed something outside its ARG pins.")
need(image.recipe({ AAA: "bad value", BBB: "1\nRUN nope", CCC: "" }, custom) === custom, "A malformed version changed the recipe.")
const real = readFileSync(new URL("../../deploy/rent/Dockerfile", import.meta.url), "utf8")
const updated = image.recipe({ CODEX: "9.9.9", BUN: "1.6.0" }, real)
need(updated.includes("CODEX=9.9.9") && updated.includes("BUN=1.6.0") && updated.includes("CLAUDE=2.1.357"), "Stale pins were not updated or untouched pins changed.")
need(image.recipe({}, real) === real, "An absent server version changed the recipe.")
need(image.npmTools("1.6.7").includes("bun@1.6.7") && image.npmTools().includes(`bun@${pins.BUN}`), "The fallback tool list does not use its Bun version.")
need(image.testScript().includes("Browser (WebKit)"), "The golden image test does not check WebKit.")
console.log("Pins: only ARG lines; absent, stale and malformed versions stay safe.")

// --- Fake isolated tools for SETUP ---
const bin = join(root, "bin")
mkdirSync(bin)
const writeBin = (dir: string, name: string, text: string) => { writeFileSync(join(dir, name), text); chmodSync(join(dir, name), 0o755) }
const makeBin = (dir: string, missing?: string) => {
  mkdirSync(dir, { recursive: true })
  if (missing !== "t3") writeBin(dir, "t3", `#!/usr/bin/env bash
case "\${1:-}" in
  --version) echo "0.1.18-nightly.20261225.6761" ;;
  serve) /bin/sleep 0.15; echo $$ > "$HOME/fake-t3.pid"; echo serve >> "$HOME/fake-t3.starts"; exec /bin/sleep 100000 ;;
  *) exit 0 ;;
esac
`)
  for (const [name, version] of [["claude", "2.1.357 (Claude Code)"], ["codex", "codex-cli 0.180.0"], ["opencode", "2.6.7"], ["bun", "1.5.0"]] as const) {
    if (name === missing) continue
    writeBin(dir, name, `#!/usr/bin/env bash\n[ "\${1:-}" = "--version" ] && echo "${version}"\nexit 0\n`)
  }
  writeBin(dir, "npm", `#!/usr/bin/env bash
echo "$*" >> "$HOME/fake-npm.log"
[ "\${1:-}" = "prefix" ] && { echo "$HOME/.npm-global"; exit 0; }
[ "\${FAKE_NPM_FAIL:-0}" = 1 ] && exit 1
exit 0
`)
  writeBin(dir, "pkill", `#!/usr/bin/env bash
f="$HOME/fake-t3.pid"; [ -f "$f" ] || exit 1; p=$(cat "$f"); kill -0 "$p" 2>/dev/null || exit 1; kill "$p" 2>/dev/null; exit 0
`)
  writeBin(dir, "pgrep", `#!/usr/bin/env bash
f="$HOME/fake-t3.pid"; [ -f "$f" ] || exit 1; kill -0 "$(cat "$f")" 2>/dev/null
`)
  writeBin(dir, "sleep", `#!/usr/bin/env bash
echo "$*" >> "$HOME/fake-sleep.log"
case "\${1:-}" in 0.*) exec /bin/sleep "$@" ;; *) exit 0 ;; esac
`)
  writeBin(dir, "curl", `#!/usr/bin/env bash
out= fmt= url=
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out=$2; shift 2 ;;
    -w) fmt=$2; shift 2 ;;
    -H|-m|--retry|--retry-delay|--retry-max-time) shift 2 ;;
    -*) shift ;;
    *) url=$1; shift ;;
  esac
done
case "$url" in
  */v1/models)
    if [ "\${FAKE_MODELS_FAIL:-0}" = 1 ]; then [ -z "$fmt" ] || printf 500; exit 22; fi
    if [ "\${FAKE_MODELS_BAD:-0}" = 1 ]; then : > "$out"; else printf '{"data":[{"id":"opencode-go/deepseek-v4.1-flash"},{"id":"gemini-4-neon"}]}' > "$out"; fi
    [ -z "$fmt" ] || printf 200 ;;
  http://127.0.0.1:3773/)
    if [ -f "$HOME/fake-t3.pid" ] && kill -0 "$(cat "$HOME/fake-t3.pid")" 2>/dev/null; then printf 200; else printf 000; fi ;;
  *) exit 0 ;;
esac
`)
}
makeBin(bin)
const binMissing = join(root, "bin-missing")
makeBin(binMissing, "codex")
const pathFor = (b: string) => `${b}:${dirname(node)}:/usr/local/bin:/usr/bin:/bin`
const envFor = (home: string, b: string, token: string, more: Record<string, string> = {}) => ({
  ...process.env, HOME: home, PATH: pathFor(b),
  ICHOR_ORIGIN: "https://ichor.example.test", ANTHROPIC_BASE_URL: "https://ichor.example.test/relay/model",
  ANTHROPIC_AUTH_TOKEN: token, ICHOR_MODEL_KEY: token, ...more,
})
const runSetup = (home: string, b: string, token: string, more: Record<string, string> = {}) => {
  const env = envFor(home, b, token, more)
  delete env.T3CODE_HOME
  const at = performance.now()
  const r = Bun.spawnSync(["bash", "-c", SETUP], { env, stdout: "pipe", stderr: "pipe" })
  return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString(), ms: performance.now() - at }
}
const killFake = (home: string) => {
  try { process.kill(Number(readFileSync(join(home, "fake-t3.pid"), "utf8")), "SIGKILL") } catch {}
}
const readLog = (file: string) => existsSync(file) ? readFileSync(file, "utf8") : ""
const sleptLong = (home: string) => readLog(join(home, "fake-sleep.log")).split("\n").filter(Boolean).some(line => Number(line.split(" ")[0]) >= 1)
const homes: string[] = []
const freshHome = (name: string) => { const h = join(root, name); mkdirSync(h); homes.push(h); return h }

try {
  // --- Cold and warm bootstrap, measured and checked for work actually skipped ---
  const h = freshHome("warm")
  const cold = runSetup(h, bin, "token-one")
  need(cold.code === 0, `Cold setup failed: ${cold.err || cold.out}`)
  need(existsSync(join(h, ".ichor/env")) && existsSync(join(h, ".ichor/models.json")) && existsSync(join(h, ".codex/config.toml")) && existsSync(join(h, ".config/opencode/opencode.json")), "Cold setup did not write its configs.")
  need(readFileSync(join(h, ".ichor/models.json"), "utf8").includes("deepseek"), "Cold setup did not keep the model list.")
  need(readLog(join(h, "fake-t3.starts")).trim() === "serve", "Cold setup did not start T3 once.")
  const pid1 = readFileSync(join(h, "fake-t3.pid"), "utf8").trim()

  writeFileSync(join(h, "fake-sleep.log"), "")
  const same = runSetup(h, bin, "token-one")
  need(same.code === 0, `Warm unchanged setup failed: ${same.err || same.out}`)
  need(readLog(join(h, "fake-t3.starts")).trim() === "serve", "Warm unchanged setup restarted T3.")
  need(readFileSync(join(h, "fake-t3.pid"), "utf8").trim() === pid1, "Warm unchanged setup replaced T3.")
  need(!sleptLong(h), `Warm unchanged setup slept: ${readLog(join(h, "fake-sleep.log"))}`)

  const warm = runSetup(h, bin, "token-two")
  need(warm.code === 0, `Warm new-token setup failed: ${warm.err || warm.out}`)
  need(readFileSync(join(h, ".ichor/env"), "utf8").includes("token-two"), "Warm setup did not replace the token.")
  need(readLog(join(h, "fake-t3.starts")).trim().split("\n").length === 2, "Warm new-token setup did not restart T3 exactly once.")
  need(readFileSync(join(h, "fake-t3.pid"), "utf8").trim() !== pid1, "Warm new-token setup kept the old T3 process.")
  need(!sleptLong(h), `Warm setup still slept two seconds: ${readLog(join(h, "fake-sleep.log"))}`)
  console.log(`Bootstrap: cold ${cold.ms.toFixed(0)} ms, warm unchanged ${same.ms.toFixed(0)} ms, warm new token ${warm.ms.toFixed(0)} ms.`)

  // A marker left by an interrupted install does not force a reinstall when all tools are present.
  const stale = freshHome("stale-marker")
  mkdirSync(join(stale, ".ichor"), { recursive: true })
  writeFileSync(join(stale, ".ichor/installing"), "")
  const healed = runSetup(stale, bin, "token-one")
  need(healed.code === 0, `Stale marker setup failed: ${healed.err || healed.out}`)
  need(!existsSync(join(stale, ".ichor/installing")) && !existsSync(join(stale, "fake-npm.log")), "A stale install marker forced an npm reinstall.")

  // --- Failure cases preserve the previous working setup ---
  const fail = freshHome("failures")
  need(runSetup(fail, bin, "token-one").code === 0, "The failure fixture did not start.")
  const goodModels = readFileSync(join(fail, ".ichor/models.json"), "utf8")
  const goodConfig = readFileSync(join(fail, ".config/opencode/opencode.json"), "utf8")
  const down = runSetup(fail, bin, "token-down", { FAKE_MODELS_FAIL: "1" })
  need(down.code === 3 && down.err.includes("HTTP 500"), `HTTP failure did not return 3 with its reason: ${down.code} ${down.err}`)
  need(readFileSync(join(fail, ".ichor/models.json"), "utf8") === goodModels && readFileSync(join(fail, ".config/opencode/opencode.json"), "utf8") === goodConfig, "An HTTP failure overwrote the last working model list or config.")
  need(!existsSync(join(fail, ".ichor/models.json.new")), "A failed fetch left its temporary model list.")
  const empty = runSetup(fail, bin, "token-empty", { FAKE_MODELS_BAD: "1" })
  need(empty.code === 3 && empty.err.includes("empty or invalid model list"), `An empty model list did not fail cleanly: ${empty.code} ${empty.err}`)
  need(readFileSync(join(fail, ".ichor/models.json"), "utf8") === goodModels && readFileSync(join(fail, ".config/opencode/opencode.json"), "utf8") === goodConfig, "A malformed model list replaced the last working files.")
  writeFileSync(join(fail, ".t3/userdata/settings.json"), "{ broken")
  const badSettings = runSetup(fail, bin, "token-settings")
  need(badSettings.code === 3 && badSettings.err.includes("T3 settings are invalid"), `Invalid T3 settings did not fail cleanly: ${badSettings.code} ${badSettings.err}`)
  need(readFileSync(join(fail, ".t3/userdata/settings.json"), "utf8") === "{ broken" && readFileSync(join(fail, ".ichor/models.json"), "utf8") === goodModels, "Invalid T3 settings were overwritten or replaced a working model list.")

  const missing = freshHome("missing-tools")
  const noTools = runSetup(missing, binMissing, "token-one", { FAKE_NPM_FAIL: "1" })
  need(noTools.code === 4 && noTools.out.includes("@try 1") && noTools.out.includes("@try 3") && noTools.err.includes("@tools"), `Failed tool installation did not stop after three tries: ${noTools.code} ${noTools.out} ${noTools.err}`)
  need(existsSync(join(missing, ".ichor/installing")), "A failed installation did not keep the interrupted marker.")
  console.log("Bootstrap failures: HTTP, empty models, bad settings and failed npm keep working files and exit codes.")

  // --- Model readiness: the embedded CLIProxy check without any provider call ---
  const ts = image.testScript()
  const js = ts.match(/node - <<'JS'\n([\s\S]+?)\nJS/)?.[1]
  need(js, "The embedded CLIProxy check is missing.")
  const readiness = (label: string, setup: (h: string) => void, env: Record<string, string | undefined> = {}) => {
    const r = join(root, "readiness-" + label); mkdirSync(r, { recursive: true })
    setup(r)
    const e: Record<string, string> = { HOME: r, PATH: dirname(node), ANTHROPIC_BASE_URL: "https://ichor.example.test/relay/model", ICHOR_MODEL_KEY: "k", ANTHROPIC_AUTH_TOKEN: "t", ...Object.fromEntries(Object.entries(env).filter(([, v]) => v !== undefined) as [string, string][]) }
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete e[k]
    const p = Bun.spawnSync([node, "-"], { env: e, stdin: Buffer.from(js), stdout: "pipe", stderr: "pipe" })
    return p.stdout.toString().trim()
  }
  const goodReadiness = (r: string) => {
    mkdirSync(join(r, ".ichor"), { recursive: true }); mkdirSync(join(r, ".config/opencode"), { recursive: true }); mkdirSync(join(r, ".codex"), { recursive: true }); mkdirSync(join(r, ".t3/userdata"), { recursive: true })
    writeFileSync(join(r, ".ichor/models.json"), JSON.stringify({ data: [{ id: "opencode-go/deepseek-v4.1-flash" }, { id: "gemini-4-neon" }, { id: "claude-sonnet" }] }))
    writeFileSync(join(r, ".config/opencode/opencode.json"), JSON.stringify({ provider: { cliproxy: { options: { baseURL: "https://ichor.example.test/relay/model/v1", apiKey: "{env:ICHOR_MODEL_KEY}" }, models: { "opencode-go/deepseek-v4.1-flash": {}, "gemini-4-neon": {} } } } }))
    writeFileSync(join(r, ".codex/config.toml"), 'base_url = "https://ichor.example.test/relay/model/v1"\nenv_key = "ICHOR_MODEL_KEY"\n')
    writeFileSync(join(r, ".t3/userdata/settings.json"), JSON.stringify({ providerInstances: { opencode: { driver: "opencode", enabled: true } } }))
  }
  need(readiness("ok", goodReadiness) === "CLIProxy\t2 models\tok", "A complete model relay setup did not pass.")
  const checkBad = (label: string, change: (r: string) => void, env: Record<string, string | undefined> = {}) => {
    const out = readiness(label, r => { goodReadiness(r); change(r) }, env)
    need(!out.endsWith("\tok") && /CLIProxy\t/.test(out), `${label} was accepted: ${out}`)
  }
  checkBad("missing-models", r => rmSync(join(r, ".ichor/models.json")))
  checkBad("malformed-models", r => writeFileSync(join(r, ".ichor/models.json"), "{ broken"))
  checkBad("missing-model-entry", r => writeFileSync(join(r, ".config/opencode/opencode.json"), JSON.stringify({ provider: { cliproxy: { options: { baseURL: "https://ichor.example.test/relay/model/v1", apiKey: "{env:ICHOR_MODEL_KEY}" }, models: { "gemini-4-neon": {} } } } })))
  checkBad("wrong-base", r => writeFileSync(join(r, ".config/opencode/opencode.json"), JSON.stringify({ provider: { cliproxy: { options: { baseURL: "https://elsewhere.invalid/v1", apiKey: "{env:ICHOR_MODEL_KEY}" }, models: { "opencode-go/deepseek-v4.1-flash": {}, "gemini-4-neon": {} } } } })))
  checkBad("wrong-key-ref", r => writeFileSync(join(r, ".config/opencode/opencode.json"), JSON.stringify({ provider: { cliproxy: { options: { baseURL: "https://ichor.example.test/relay/model/v1", apiKey: "literal" }, models: { "opencode-go/deepseek-v4.1-flash": {}, "gemini-4-neon": {} } } } })))
  checkBad("missing-codex-env", r => writeFileSync(join(r, ".codex/config.toml"), 'base_url = "https://ichor.example.test/relay/model/v1"\n'))
  checkBad("missing-token", _ => {}, { ICHOR_MODEL_KEY: undefined })
  checkBad("missing-auth-token", _ => {}, { ANTHROPIC_AUTH_TOKEN: undefined })
  checkBad("disabled-opencode", r => writeFileSync(join(r, ".t3/userdata/settings.json"), JSON.stringify({ providerInstances: { opencode: { driver: "opencode", enabled: false } } })))
  checkBad("wrong-driver", r => writeFileSync(join(r, ".t3/userdata/settings.json"), JSON.stringify({ providerInstances: { opencode: { driver: "other", enabled: true } } })))
  console.log("Model readiness: complete CLIProxy config passes; missing, malformed or mismatched config, models and token fail.")
  console.log("Golden image pins, bootstrap and model readiness passed.")
} finally {
  for (const h of homes) killFake(h)
}
