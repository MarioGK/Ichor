/** Exercise the real image gate with three local executables, no browser, login or provider calls. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { passes, readTools, testScript } from "../../src/rent-image.ts"

const root = mkdtempSync(join(tmpdir(), "ichor-image-clients-"))
try {
  const file = (p: string) => join(root, p), bin = file("bin")
  for (const d of [bin, file(".ichor"), file(".codex"), file(".t3/userdata"), file(".config/opencode")]) mkdirSync(d, { recursive: true })
  symlinkSync(process.execPath, file("bin/bun"))
  const base = "http://127.0.0.1:1/relay/model"
  writeFileSync(file(".ichor/env"), `export ANTHROPIC_BASE_URL=${base} ICHOR_MODEL_KEY=fixture ANTHROPIC_AUTH_TOKEN=fixture\n`)
  writeFileSync(file(".ichor/models.json"), JSON.stringify({ data: [{ id: "opencode-go/deepseek-v4.1-flash" }] }))
  writeFileSync(file(".config/opencode/opencode.json"), JSON.stringify({ provider: { cliproxy: { options: {
    baseURL: base + "/v1", apiKey: "{env:ICHOR_MODEL_KEY}",
  }, models: { "opencode-go/deepseek-v4.1-flash": {} } } } }))
  writeFileSync(file(".codex/config.toml"), `base_url = "${base}/v1"\nenv_key = "ICHOR_MODEL_KEY"\n`)
  writeFileSync(file(".t3/userdata/settings.json"), JSON.stringify({ providerInstances: { opencode: { driver: "opencode", enabled: true } } }))
  for (const client of ["claude", "codex", "opencode"]) writeFileSync(file("bin/" + client), `#!/bin/bash
set -eu
test -d .git && test ! -e answer.txt || exit 8
touch "$HOME/start-${client}"
for i in {1..100}; do
  if [ -e "$HOME/start-claude" ] && [ -e "$HOME/start-codex" ] && [ -e "$HOME/start-opencode" ]; then break; fi
  sleep 0.005
done
[ "$i" -lt 100 ] || exit 9
case "$MODE-${client}" in
  outage-claude) echo 'private 1' >&2; exit 124;;
  outage-codex) head -c 80000 /dev/zero; echo 'private 2. HTTP 429 Too Many Requests, Retry-After: 66833' >&2; exit 1;;
  outage-opencode|optional-opencode) echo 'private 3. API Error: 502'; exit 1;;
  quota-codex) echo 'status code 429 retry-after=999999999'; exit 1;;
  wrong-codex) echo 38 > answer.txt;;
  link-codex) echo 37 > other.txt; ln -s other.txt answer.txt;;
  failed-codex) echo 37 > answer.txt; exit 7;;
  missing-codex) exit 0;;
  *) echo 37 > answer.txt;;
esac
`, { mode: 0o700 })
  const program = testScript(), tools = readFileSync(new URL("../rent/test.sh", import.meta.url), "utf8")
  const versionCheck = tools.slice(0, tools.indexOf("w=$(mktemp -d)"))
  assert(versionCheck.includes("t() {") && !versionCheck.includes("Browser"))
  const versions = Bun.spawnSync(["bash", "-c", versionCheck + `
t Valid 2.3.4 printf "demo 2.3.4"
t Wrong 1.1.1 printf "demo 2.3.4"
t Silent "" printf "No version"
t Bad "" bash -c 'echo private-detail >&2; exit 31'`], {
    cwd: root, env: { HOME: root, PATH: "/usr/bin:/bin" }, stdout: "pipe", stderr: "pipe", timeout: 3_000,
  })
  assert.equal(versions.exitCode, 0)
  assert.equal(versions.stdout.toString(), "Valid\t2.3.4\tok\nWrong\t2.3.4\tshould be 1.1.1\nSilent\t\tno version\nBad\t\tdoes not run (exit 31)\n")
  assert.equal(versions.stderr.toString(), "")
  console.log("Required version matched. Wrong and missing versions failed. Raw diagnostics stayed private.")
  const core = ["T3 Code", "Claude Code", "OpenCode", "Codex", "Git", "Node", "Bun", "Browser (Chromium)", "Browser (WebKit)", "Picture of a page", "Font"]
  const healthy = Array.from({ length: 33 }, (_, i) => `${core[i] ?? "Tool " + i}\t1.2\tok`).join("\n")
  assert(program.includes(tools))
  function run(mode: string, broken = false) {
    for (const name of ["claude", "codex", "opencode"]) rmSync(file("start-" + name), { force: true })
    const fakeTools = "cat <<'TOOLS'\n" + (broken ? healthy.replace("Git\t1.2\tok", "Git\t\tdoes not run") : healthy) + "\nTOOLS"
    const p = Bun.spawnSync(["bash", "-c", program.replace(tools, fakeTools)], {
      cwd: root, env: { HOME: root, TMPDIR: root, PATH: bin + ":/usr/bin:/bin", MODE: mode },
      stdout: "pipe", stderr: "pipe", timeout: 10_000,
    })
    const out = p.stdout.toString(), err = p.stderr.toString()
    assert.equal(p.exitCode, 0, err)
    assert(!out.includes("private") && !err.includes("private"))
    const results = readTools(out)
    console.log(mode, results.filter(t => t.name.startsWith("Agent:") || t.why).map(t => t.name + " " + (t.why ?? "ok")).join(", "))
    return results
  }
  const outage = run("outage")
  assert(!passes(outage))
  assert.match(outage.find(t => t.name === "Agent: Codex")?.why ?? "", /HTTP 429, retry in 66833 s/)
  assert(outage.some(t => t.why?.includes("timeout")))
  assert(outage.some(t => t.why?.includes("HTTP 502")))
  assert(run("quota").some(t => t.why?.includes("retry in 604800 s")))
  assert(passes(run("healthy")))
  assert(passes(run("optional")))
  for (const reason of ["wrong", "link", "failed", "missing"]) assert(!passes(run(reason)), reason)
  const skipped = (results: ReturnType<typeof run>) => {
    assert(!passes(results))
    for (const client of ["claude", "codex", "opencode"]) assert(!existsSync(file("start-" + client)))
    assert(!results.some(t => t.name.startsWith("Agent:")))
  }
  skipped(run("tool", true))
  rmSync(file(".codex/config.toml"))
  skipped(run("relay"))
  console.log("All three clients ran concurrently. Broken tools and invalid relay settings each skipped all three clients.")
} finally { rmSync(root, { recursive: true, force: true }) }
