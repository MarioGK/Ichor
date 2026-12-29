/** The rental image and a repaired browser can live in different places. A proof sees neither via its own HOME. */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { journeyTools, usesJourney } from "../../src/journey-tools.ts"
import { nativeRelease } from "../../src/release-checks.ts"
import { sharedChecks } from "../../src/shared-checks.ts"

const root = mkdtempSync(join(tmpdir(), "ichor chrome "))
const home = join(root, "home"), proof = join(root, "proof"), opt = join(root, "opt/browsers"), repair = join(home, ".cache/ms-playwright")
const shell = "chromium_headless_shell-1243/chrome-headless-shell-linux64/chrome-headless-shell"
const full = "chromium-1243/chrome-linux64/chrome"
const bin = join(root, "bin")
const write = (path: string, mode = 0o755) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, "#!/bin/bash\n[ \"$1\" = --version ] && echo \"Chromium fixture\"\n", { mode })
}
const run = (env: Record<string, string> = {}) => {
  const fixture = journeyTools.replaceAll("/usr/bin/google-chrome", "/not-installed/google-chrome")
    .replaceAll("/nix/store/", "/not-installed/store/").replaceAll("/opt/browsers", opt)
  const script = `set -eu
real="$HOME"
keep=("HOME=$PROOF")
if [ -z "\${PLAYWRIGHT_BROWSERS_PATH:-}" ] && [ -d "$real/.cache/ms-playwright" ]; then keep+=("PLAYWRIGHT_BROWSERS_PATH=$real/.cache/ms-playwright"); fi
${fixture}
exec /usr/bin/env "\${keep[@]}" /bin/bash -c '
  test "$HOME" = "$PROOF" || exit 9
  candidate="\${BRYTA_CHROMIUM:-\${Bryta__Aspire__Chromium:-}}"
  if [ -z "$candidate" ]; then echo "FAIL Required chromium not found"; exit 3; fi
  "$candidate" --version || exit 4
  printf "%s\\n" "$candidate"'
`
  const r = Bun.spawnSync(["/bin/bash", "-c", script], { env: { HOME: home, PROOF: proof, PATH: bin, ICHOR_JOURNEY: "1", ...env } })
  return { code: r.exitCode, out: r.stdout.toString().trim(), err: r.stderr.toString() }
}
try {
  const repo = { url: "https://github.com/bryta-tech/bryta" }
  const cmd = ".agents/skills/bryta-build/scripts/limited.sh dotnet run --project tests/Bryta.Journey -c Release --no-build -- --app loja --no-build"
  for (const run of [cmd, sharedChecks(repo, [{ run: cmd }], [])![0]!.what.run!, nativeRelease(repo, [{ run: cmd }])!.what.run]) {
    assert(usesJourney(repo, run))
    assert(!usesJourney({ url: "https://example.org/bryta-tech/bryta" }, run))
  }
  const pw = { PLAYWRIGHT_BROWSERS_PATH: opt }
  const expect = (env: Record<string, string>, path: string) => {
    const result = run(env)
    assert.equal(result.code, 0, result.out + result.err)
    assert.equal(result.out, "Chromium fixture\n" + path)
  }
  write(join(opt, full))
  expect(pw, join(opt, full))
  write(join(opt, shell))
  expect(pw, join(opt, shell))
  write(join(repair, shell))
  expect(pw, join(opt, shell))
  console.log("The shared candidate and native release select the image browser before a fallback.")
  rmSync(opt, { recursive: true })
  expect(pw, join(repair, shell))
  expect({}, join(repair, shell))
  console.log("The repaired browser is visible after HOME isolation with the original image path set or unset.")
  const pinned = join(root, "configured browser")
  write(pinned)
  for (const key of ["BRYTA_CHROMIUM", "Bryta__Aspire__Chromium"]) {
    expect({ ...pw, [key]: pinned }, pinned)
    assert.equal(run({ ...pw, [key]: pinned + "-missing" }).code, 4, "A broken explicit path must be reported.")
  }
  rmSync(repair, { recursive: true })
  write(join(repair, shell), 0o644)
  assert.equal(run(pw).code, 3)
  write(join(proof, ".cache/ms-playwright", shell))
  assert.equal(run(pw).code, 3, "The isolated proof must not furnish its own fallback.")
  console.log("Both explicit overrides win. Missing and non-executable browsers stay unproven.")
} finally { rmSync(root, { recursive: true, force: true }) }
