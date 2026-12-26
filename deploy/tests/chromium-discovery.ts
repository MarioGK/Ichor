/**
 * Regression checks for shared Chromium discovery in deploy/logo-shots.ts.
 * Uses isolated temporary trees and executable stubs so host caches cannot mask failures.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { findChromium } from "../logo-shots.ts"

let passed = 0
function need(ok: unknown, msg: string): asserts ok {
  if (!ok) throw new Error(msg)
  passed++
}

type StubKind = "ok" | "fail" | "nonexec" | "dir"

function makeStub(filePath: string, kind: StubKind): string {
  if (kind === "dir") {
    mkdirSync(filePath, { recursive: true })
    return filePath
  }
  mkdirSync(dirname(filePath), { recursive: true })
  if (kind === "ok") {
    writeFileSync(filePath, '#!/bin/sh\nif [ "$1" = "--version" ]; then\n  echo "Chromium stub"\n  exit 0\nfi\nexit 2\n', "utf8")
    chmodSync(filePath, 0o755)
  } else if (kind === "fail") {
    writeFileSync(filePath, "#!/bin/sh\nexit 1\n", "utf8")
    chmodSync(filePath, 0o755)
  } else {
    writeFileSync(filePath, "#!/bin/sh\nexit 0\n", "utf8")
    chmodSync(filePath, 0o644)
  }
  return filePath
}

function t3Bin(home: string, version: string, platform = "linux64"): string {
  return join(home, ".t3", "tools", "chrome-headless-shell", platform, version, "chrome-headless-shell")
}

function playwrightBin(base: string, revisionDir: string, subpath: string): string {
  return join(base, revisionDir, subpath)
}

const tmp = mkdtempSync(join(tmpdir(), "ichor-chromium-discovery-"))
const prevIchorChrome = process.env.ICHOR_CHROME

try {
  // 1. Numeric version ordering and bounded layout for T3 Code chrome-headless-shell.
  const orderHome = join(tmp, "order")
  makeStub(t3Bin(orderHome, "99.0.9999.99"), "ok")
  makeStub(t3Bin(orderHome, "158.0.8127.88"), "ok")
  makeStub(t3Bin(orderHome, "159.0.8154"), "ok")
  makeStub(t3Bin(orderHome, "159.0.8154.20"), "ok")
  const newestT3 = makeStub(t3Bin(orderHome, "159.0.8154.112"), "ok")
  makeStub(t3Bin(orderHome, "z-custom"), "ok")
  // Deeper nested binary outside the <platform>/<version>/chrome-headless-shell layout must be ignored.
  makeStub(join(orderHome, ".t3", "tools", "chrome-headless-shell", "linux64", "999.0.0.1", "nested", "chrome-headless-shell"), "ok")
  // Stray regular files at the platform and version levels must not break discovery.
  writeFileSync(join(orderHome, ".t3", "tools", "chrome-headless-shell", "README"), "note\n", "utf8")
  writeFileSync(join(orderHome, ".t3", "tools", "chrome-headless-shell", "linux64", "NOTES"), "note\n", "utf8")

  const foundNewest = findChromium({ homes: [orderHome], env: {} })
  need(foundNewest === newestT3, `Expected newest numeric T3 version ${newestT3}, got ${String(foundNewest)}`)

  // 2. Repeated selection and deterministic path tie-breaker across homes and platforms.
  for (let i = 0; i < 5; i++) {
    const again = findChromium({ homes: [orderHome], env: {} })
    need(again === newestT3, `Repeated selection #${i + 1} drifted: got ${String(again)}`)
  }

  const tieHomeA = join(tmp, "tie-a")
  const tieHomeB = join(tmp, "tie-b")
  const tieBinA = makeStub(t3Bin(tieHomeA, "159.0.8154.112", "linux64"), "ok")
  makeStub(t3Bin(tieHomeB, "159.0.8154.112", "linux64"), "ok")
  const tieAB = findChromium({ homes: [tieHomeA, tieHomeB], env: {} })
  const tieBA = findChromium({ homes: [tieHomeB, tieHomeA], env: {} })
  need(tieAB === tieBinA && tieBA === tieBinA, `Tie-breaker must be deterministic: [A,B]=${String(tieAB)}, [B,A]=${String(tieBA)}`)

  const platTieHome = join(tmp, "plat-tie")
  const platLinux = makeStub(t3Bin(platTieHome, "159.0.8154.112", "linux64"), "ok")
  makeStub(t3Bin(platTieHome, "159.0.8154.112", "mac-arm64"), "ok")
  for (let i = 0; i < 3; i++) {
    const pick = findChromium({ homes: [platTieHome], env: {} })
    need(pick === platLinux, `Platform tie-breaker must deterministically pick ${platLinux}, got ${String(pick)}`)
  }

  // 3. Broken newest executables (missing binary, directory, non-executable, failing) are bypassed.
  const brokenHome = join(tmp, "broken-newest")
  mkdirSync(join(brokenHome, ".t3", "tools", "chrome-headless-shell", "linux64", "163.0.0.1"), { recursive: true })
  makeStub(t3Bin(brokenHome, "162.0.0.1"), "dir")
  makeStub(t3Bin(brokenHome, "161.0.0.1"), "nonexec")
  makeStub(t3Bin(brokenHome, "160.0.0.1"), "fail")
  const workingFallback = makeStub(t3Bin(brokenHome, "159.0.8154.112"), "ok")
  makeStub(t3Bin(brokenHome, "158.0.8127.88"), "ok")

  const foundFallback = findChromium({ homes: [brokenHome], env: {} })
  need(foundFallback === workingFallback, `Expected bypass to working ${workingFallback}, got ${String(foundFallback)}`)

  // 4. Working explicit ICHOR_CHROME override wins over both Playwright and T3 Code.
  const overrideHome = join(tmp, "override")
  const pwShell = makeStub(
    playwrightBin(join(overrideHome, ".cache", "ms-playwright"), "chromium_headless_shell-1140", "chrome-headless-shell-linux64/chrome-headless-shell"),
    "ok",
  )
  const overrideT3 = makeStub(t3Bin(overrideHome, "159.0.8154.112"), "ok")
  const explicitOk = makeStub(join(tmp, "bin", "explicit-ok"), "ok")

  const foundOverride = findChromium({ homes: [overrideHome], env: { ICHOR_CHROME: explicitOk } })
  need(foundOverride === explicitOk, `Working ICHOR_CHROME must win: expected ${explicitOk}, got ${String(foundOverride)}`)

  // Normal no-argument callers keep working with explicit ICHOR_CHROME.
  process.env.ICHOR_CHROME = explicitOk
  const foundNoArg = findChromium()
  need(foundNoArg === explicitOk, `No-argument findChromium() must honor ICHOR_CHROME: got ${String(foundNoArg)}`)
  if (prevIchorChrome === undefined) delete process.env.ICHOR_CHROME
  else process.env.ICHOR_CHROME = prevIchorChrome

  // 5. Unusable ICHOR_CHROME overrides (missing, non-executable, failing) are bypassed.
  const explicitMissing = join(tmp, "bin", "does-not-exist")
  const explicitNonExec = makeStub(join(tmp, "bin", "explicit-nonexec"), "nonexec")
  const explicitFail = makeStub(join(tmp, "bin", "explicit-fail"), "fail")

  for (const [label, bad] of [["missing", explicitMissing], ["non-executable", explicitNonExec], ["failing", explicitFail]] as const) {
    const got = findChromium({ homes: [orderHome], env: { ICHOR_CHROME: bad } })
    need(got === newestT3, `Unusable (${label}) ICHOR_CHROME must fall through to ${newestT3}, got ${String(got)}`)
  }

  // 6. Playwright precedence over T3, headless shell preference, PLAYWRIGHT_BROWSERS_PATH, and fallback on broken Playwright.
  makeStub(
    playwrightBin(join(overrideHome, ".cache", "ms-playwright"), "chromium-1150", "chrome-linux64/chrome"),
    "ok",
  )
  const foundPw = findChromium({ homes: [overrideHome], env: {} })
  need(foundPw === pwShell && pwShell !== overrideT3, `Playwright headless shell must precede T3: expected ${pwShell}, got ${String(foundPw)}`)

  const customPwDir = join(tmp, "custom-playwright")
  const customPwBin = makeStub(
    playwrightBin(customPwDir, "chromium_headless_shell-1200", "chrome-headless-shell-linux64/chrome-headless-shell"),
    "ok",
  )
  const foundCustomPw = findChromium({ homes: [orderHome], env: { PLAYWRIGHT_BROWSERS_PATH: customPwDir } })
  need(foundCustomPw === customPwBin, `PLAYWRIGHT_BROWSERS_PATH must precede T3: expected ${customPwBin}, got ${String(foundCustomPw)}`)

  const brokenPwHome = join(tmp, "broken-pw")
  makeStub(
    playwrightBin(join(brokenPwHome, ".cache", "ms-playwright"), "chromium_headless_shell-1140", "chrome-headless-shell-linux64/chrome-headless-shell"),
    "fail",
  )
  const fallbackAfterBrokenPw = makeStub(t3Bin(brokenPwHome, "159.0.8154.112"), "ok")
  const foundAfterBrokenPw = findChromium({ homes: [brokenPwHome], env: {} })
  need(foundAfterBrokenPw === fallbackAfterBrokenPw, `Broken Playwright must fall through to T3 ${fallbackAfterBrokenPw}, got ${String(foundAfterBrokenPw)}`)

  // 7. No usable candidate returns undefined (isolated from real host caches).
  const emptyHome = join(tmp, "empty-home")
  mkdirSync(emptyHome, { recursive: true })
  const foundEmpty = findChromium({ homes: [emptyHome], env: {} })
  need(foundEmpty === undefined, `Empty home must return undefined, got ${String(foundEmpty)}`)

  const allBrokenHome = join(tmp, "all-broken")
  makeStub(
    playwrightBin(join(allBrokenHome, ".cache", "ms-playwright"), "chromium_headless_shell-1140", "chrome-headless-shell-linux64/chrome-headless-shell"),
    "fail",
  )
  makeStub(t3Bin(allBrokenHome, "159.0.8154.112"), "fail")
  makeStub(t3Bin(allBrokenHome, "158.0.8127.88"), "nonexec")
  const foundAllBroken = findChromium({ homes: [allBrokenHome], env: { ICHOR_CHROME: explicitFail } })
  need(foundAllBroken === undefined, `All-unusable candidates must return undefined, got ${String(foundAllBroken)}`)
} finally {
  if (prevIchorChrome === undefined) delete process.env.ICHOR_CHROME
  else process.env.ICHOR_CHROME = prevIchorChrome
  rmSync(tmp, { recursive: true, force: true })
}

console.log(`Chromium discovery: ${passed} checks passed.`)
