import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { classifyBeforeOutputFailure } from "../../src/proof-evidence.ts"
import { journeyTools, usesJourney } from "../../src/journey-tools.ts"
import { sectionShell } from "../../src/shared-check-log.ts"

const reason = "FAIL Required chromium not found. Set Bryta:Aspire:Chromium / BRYTA_CHROMIUM"
assert.equal(classifyBeforeOutputFailure(reason), reason, "Missing Chromium cannot prove a regression")
for (const tool of ["Xvfb", "mailpit", "nats-server"]) {
  const absent = "FAIL Required " + tool + " not found."
  assert.equal(classifyBeforeOutputFailure(absent), absent)
}
const broken = "FAIL Bryta:Aspire:Chromium / BRYTA_CHROMIUM: configured executable cannot run: /bad"
assert.equal(classifyBeforeOutputFailure(broken), broken)
assert.equal(classifyBeforeOutputFailure("FAIL Required receipt not found"), undefined)
const home = mkdtempSync(join(tmpdir(), "journey tools "))
try {
  const run = (script: string, env: Record<string, string> = {}) => {
    const r = Bun.spawnSync([Bun.which("bash")!, "-c", "set -eu\n" + script], { env: { HOME: home, PATH: "/usr/bin:/bin", ...env } })
    assert.equal(r.exitCode, 0, r.stderr.toString())
    return r.stdout.toString().trim()
  }
  const test = "dotnet run --project tests/Bryta.Journey -c Release -- --app loja"
  assert(usesJourney({ url: "git@github.com:Bryta-Tech/Bryta.git" }, test))
  assert(!usesJourney({ url: "https://github.com/example/bryta" }, test))
  assert(!usesJourney({ url: "https://github.com/bryta-tech/bryta" }, "dotnet build"))
  const installed = join(home, "chromium_headless_shell-123/chrome-headless-shell-linux64/chrome-headless-shell")
  mkdirSync(dirname(installed), { recursive: true })
  writeFileSync(installed, "#!/bin/sh\necho ok\n", { mode: 0o755 })
  // Isolate discovery from the machine running the test.
  const fixture = journeyTools.replaceAll("/usr/bin/google-chrome", "/nothing/google-chrome")
    .replaceAll("/nix/store/", "/nothing/store/")
  const script = "keep=()\n" + fixture + '\nprintf "%s\\n" "${keep[@]}"'
  const env = { ICHOR_JOURNEY: "1", PLAYWRIGHT_BROWSERS_PATH: home, PATH: home }
  assert.equal(run(script, env), "BRYTA_CHROMIUM=" + installed)
  const overrides: Record<string, string>[] = [{ BRYTA_CHROMIUM: "/pinned" }, { Bryta__Aspire__Chromium: "/other" },
    { ICHOR_JOURNEY: "0" }, { PLAYWRIGHT_BROWSERS_PATH: "/absent" }]
  for (const edit of overrides) assert.equal(run(script, { ...env, ...edit }), "")
  writeFileSync(join(home, "chromium"), "", { mode: 0o755 })
  assert.equal(run(script, env), "")
  console.log("Found the installed browser in a path with spaces. Preserved configured tools, checkout scope and other projects.")
  writeFileSync(join(home, "app.log"), reason + "\n" + "other detail\n".repeat(400))
  const output = run("declare -A codes=([app]=1) took=([app]=3)\n" + sectionShell("before", 4) + "\nshow app")
  assert(output.includes(", unclear") && output.includes(reason))
  console.log("Missing browser, display, mailbox or server cannot stand in for a failed regression, even in a long log.")
} finally { rmSync(home, { recursive: true, force: true }) }
