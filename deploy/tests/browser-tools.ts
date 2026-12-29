/** Platform-wide browser and headless display discovery for isolated proof checkouts. */
import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { browserTools } from "../../src/browser-tools.ts"
import { classifyBeforeOutputFailure } from "../../src/proof-evidence.ts"

const reason = "FAIL Required chromium not found."
assert.equal(classifyBeforeOutputFailure(reason), reason, "Missing Chromium cannot prove a regression")
for (const tool of ["Xvfb", "mailpit", "nats-server"]) {
  const absent = "FAIL Required " + tool + " not found."
  assert.equal(classifyBeforeOutputFailure(absent), absent)
}
const broken = "FAIL configured executable cannot run: /bad"
assert.equal(classifyBeforeOutputFailure(broken), broken)
assert.equal(classifyBeforeOutputFailure("FAIL Required receipt not found"), undefined)

const home = mkdtempSync(join(tmpdir(), "browser tools "))
try {
  const hd = join(home, "proof-home")
  mkdirSync(hd, { recursive: true })
  const run = (script: string, env: Record<string, string> = {}) => {
    const r = Bun.spawnSync([Bun.which("bash")!, "-c", "set -eu\n" + script], { env: { HOME: home, PATH: "/usr/bin:/bin", ...env } })
    assert.equal(r.exitCode, 0, r.stderr.toString())
    return r.stdout.toString().trim()
  }
  const installed = join(home, "chromium_headless_shell-123/chrome-headless-shell-linux64/chrome-headless-shell")
  mkdirSync(dirname(installed), { recursive: true })
  writeFileSync(installed, "#!/bin/sh\necho ok\n", { mode: 0o755 })
  const fixture = browserTools
    .replaceAll("/usr/bin/google-chrome", "/nothing/google-chrome")
    .replaceAll("/nix/store/", "/nothing/store/")
  const script = `real=${JSON.stringify(home)}\nhd=${JSON.stringify(hd)}\nkeep=()\n` + fixture + '\nprintf "%s\\n" "${keep[@]}"'
  const baseBin = join(home, "base-bin")
  mkdirSync(baseBin, { recursive: true })
  const sys = Bun.spawnSync(["sh", "-c", `ln -sf "$(command -v mkdir)" "$(command -v ln)" ${JSON.stringify(baseBin)}/`])
  assert.equal(sys.exitCode, 0)
  const env = { PLAYWRIGHT_BROWSERS_PATH: home, PATH: baseBin }
  const out = run(script, env)
  assert.equal(out, `PATH=${baseBin}:${hd}/.ichor-bin`)
  // Verify the shim actually executes the discovered browser binary.
  const exec = Bun.spawnSync([join(hd, ".ichor-bin/chromium")])
  assert.equal(exec.exitCode, 0)
  assert.equal(exec.stdout.toString().trim(), "ok")

  // Existing chromium on PATH is never overridden.
  const existing = join(home, "existing-bin")
  mkdirSync(existing, { recursive: true })
  writeFileSync(join(existing, "chromium"), "#!/bin/sh\necho system\n", { mode: 0o755 })
  const hd2 = join(home, "proof-home-2")
  mkdirSync(hd2, { recursive: true })
  const script2 = `real=${JSON.stringify(home)}\nhd=${JSON.stringify(hd2)}\nkeep=()\n` + fixture + '\nprintf "%s\\n" "${keep[@]}"'
  assert.equal(run(script2, { PLAYWRIGHT_BROWSERS_PATH: home, PATH: `${existing}:${baseBin}` }), "")

  console.log("Found installed chromium in a path with spaces via private PATH shim without overriding existing PATH tools.")
} finally { rmSync(home, { recursive: true, force: true }) }
