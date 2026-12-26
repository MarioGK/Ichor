/**
 * Regression checks for sharedFiles and IGNORED_PATH in src/leaders.ts:
 * - source files whose names resemble tests (src/spec-parser.ts, src/start-trial.tsx) count as ordinary source
 * - comparable hyphenated source controls also count without special-casing
 * - README variants, test/trial directories, conventional .test.* and .spec.* files, and trial/smoke scripts stay excluded
 * - normalization, deduplication, folder coverage, and overlap thresholds keep their existing results
 */
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Isolate ICHOR_HOME before importing src/leaders.ts (which imports src/store.ts).
const ownTmp = mkdtempSync(join(tmpdir(), "ichor-shared-files-"))
process.env.HOME = ownTmp
process.env.ICHOR_HOME = join(ownTmp, "ichor")
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.on("exit", () => {
  try { rmSync(ownTmp, { recursive: true, force: true }) } catch {}
})

const { IGNORED_PATH, sharedFiles } = await import("../../src/leaders.ts")

type Overlap = { much: boolean; files: string[] }

const mismatches: string[] = []
let checked = 0

function expectOverlap(label: string, actual: Overlap, expected: Overlap) {
  checked++
  if (actual.much !== expected.much || JSON.stringify(actual.files) !== JSON.stringify(expected.files)) {
    mismatches.push(`${label}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

function expectTrue(label: string, ok: boolean) {
  checked++
  if (!ok) mismatches.push(`${label}: expected true, got false`)
}

// 1. Public interface of IGNORED_PATH stays a stateless case-insensitive RegExp.
expectTrue("IGNORED_PATH is a RegExp", IGNORED_PATH instanceof RegExp)
expectTrue(
  "IGNORED_PATH is case-insensitive and stateless",
  IGNORED_PATH.ignoreCase && !IGNORED_PATH.global && !IGNORED_PATH.sticky,
)

// 2. Each reported source independently (direct and normalized paths).
expectOverlap(
  "reported source src/spec-parser.ts independently",
  sharedFiles(["src/spec-parser.ts"], ["src/spec-parser.ts"]),
  { much: true, files: ["src/spec-parser.ts"] },
)
expectOverlap(
  "reported source src/spec-parser.ts normalized",
  sharedFiles(["./src/spec-parser.ts"], [" src\\spec-parser.ts "]),
  { much: true, files: ["src/spec-parser.ts"] },
)
expectOverlap(
  "reported source src/start-trial.tsx independently",
  sharedFiles(["src/start-trial.tsx"], ["src/start-trial.tsx"]),
  { much: true, files: ["src/start-trial.tsx"] },
)
expectOverlap(
  "reported source src/start-trial.tsx normalized",
  sharedFiles(["/src//start-trial.tsx"], ["./src\\start-trial.tsx"]),
  { much: true, files: ["src/start-trial.tsx"] },
)

// 3. Both reported sources together.
expectOverlap(
  "both reported sources together",
  sharedFiles(["src/spec-parser.ts", "src/start-trial.tsx"], ["src/spec-parser.ts", "src/start-trial.tsx"]),
  { much: true, files: ["src/spec-parser.ts", "src/start-trial.tsx"] },
)

// 4. Comparable ordinary source controls (not special-cased).
for (const file of [
  "src/spec-loader.ts",
  "src/api-spec.ts",
  "src/trial-banner.tsx",
  "src/free-trial.ts",
  "src/smoke-effect.tsx",
  "src/ab-test.ts",
  "src/test-webhook.ts",
  "test-login.ts",
  "login-test.ts",
  "src/login-test.sh",
  "src/readmetadata.ts",
  "deploy/ichor.ts",
  "scripts/build.ts",
]) {
  expectOverlap(
    `ordinary source control ${file}`,
    sharedFiles([file], [file]),
    { much: true, files: [file] },
  )
}
expectOverlap(
  "ordinary core source pair",
  sharedFiles(["src/quests.ts", "src/leaders.ts"], ["src/quests.ts", "src/leaders.ts"]),
  { much: true, files: ["src/quests.ts", "src/leaders.ts"] },
)

// 5. Genuine excluded files alone.
const readmeVariants = [
  "README",
  "README.md",
  "readme.txt",
  "docs/README.pt-BR.md",
  "README-dev.md",
  "deploy/voice/README.md",
]
expectOverlap("README variants alone", sharedFiles(readmeVariants, readmeVariants), { much: false, files: [] })

const testAndTrialDirs = [
  "test/parser.ts",
  "tests/parser.ts",
  "src/__tests__/start-trial.tsx",
  "deploy/tests/shared-files.ts",
  "deploy/trials/live.ts",
  "trials/flow.ts",
  "trial/flow.ts",
]
expectOverlap(
  "test and trial directories alone",
  sharedFiles(testAndTrialDirs, testAndTrialDirs),
  { much: false, files: [] },
)

const conventionalTests = [
  "src/spec-parser.test.ts",
  "src/start-trial.spec.tsx",
  "src/auth.unit.test.ts",
  "src/app.smoke.ts",
  "pkg/parser_test.go",
  "src/parser_spec.rb",
  "src/test_parser.py",
  "deploy/tests.ts",
  "deploy/rent/test.sh",
]
expectOverlap(
  "conventional test and spec files alone",
  sharedFiles(conventionalTests, conventionalTests),
  { much: false, files: [] },
)

const trialAndSmokeScripts = [
  "deploy/trial.ts",
  "deploy/smoke.ts",
  "deploy/smoke-todo.ts",
  "deploy/relay-test.ts",
  "deploy/trial-kit.ts",
  "scripts/smoke.sh",
  "scripts/run-trial.ts",
  "e2e/checkout-spec.ts",
  "trial.ts",
  "smoke.ts",
  "smoke-test.sh",
  "test-login.sh",
  "login-test.sh",
]
expectOverlap(
  "genuine trial, smoke, and test scripts alone",
  sharedFiles(trialAndSmokeScripts, trialAndSmokeScripts),
  { much: false, files: [] },
)
expectOverlap("deploy/trial.ts alone", sharedFiles(["deploy/trial.ts"], ["deploy/trial.ts"]), { much: false, files: [] })
expectOverlap("deploy/smoke.ts alone", sharedFiles(["deploy/smoke.ts"], ["deploy/smoke.ts"]), { much: false, files: [] })

// 6. Genuine excluded files mixed with source.
expectOverlap(
  "src/spec-parser.ts mixed with excluded files",
  sharedFiles(
    ["src/spec-parser.ts", "README.md", "src/spec-parser.test.ts", "deploy/trial.ts"],
    ["src/spec-parser.ts", "README.md", "src/spec-parser.test.ts", "deploy/smoke.ts"],
  ),
  { much: true, files: ["src/spec-parser.ts"] },
)
expectOverlap(
  "src/start-trial.tsx mixed with excluded files",
  sharedFiles(
    ["src/start-trial.tsx", "deploy/tests/shared-files.ts", "deploy/trials/live.ts", "src/__tests__/start-trial.tsx"],
    ["src/start-trial.tsx", "deploy/tests/shared-files.ts", "deploy/trials/live.ts", "src/__tests__/start-trial.tsx"],
  ),
  { much: true, files: ["src/start-trial.tsx"] },
)
expectOverlap(
  "distinct source files sharing only excluded files",
  sharedFiles(
    ["src/spec-parser.ts", "README.md", "deploy/trial.ts", "deploy/smoke.ts", "tests/a.ts"],
    ["src/start-trial.tsx", "README.md", "deploy/trial.ts", "deploy/smoke.ts", "tests/a.ts"],
  ),
  { much: false, files: [] },
)

// 7. Folder coverage.
expectOverlap(
  "folder ./src/ covers src/spec-parser.ts",
  sharedFiles(["./src/"], ["src/spec-parser.ts"]),
  { much: true, files: ["src/spec-parser.ts"] },
)
expectOverlap(
  "src/start-trial.tsx covered by folder ./src/",
  sharedFiles(["src/start-trial.tsx"], ["./src/"]),
  { much: true, files: ["src/start-trial.tsx"] },
)
expectOverlap(
  "folder ./src/ covers both reported sources while ignoring co-located tests",
  sharedFiles(
    ["./src/"],
    ["src/spec-parser.ts", "src/start-trial.tsx", "src/spec-parser.test.ts", "src/__tests__/start-trial.tsx"],
  ),
  { much: true, files: ["src/spec-parser.ts", "src/start-trial.tsx"] },
)
expectOverlap(
  "folder ./src/web/ covers three files inside it",
  sharedFiles(["./src/web/"], ["src/web/a.tsx", "src/web/b.tsx", "src/web/c.tsx"]),
  { much: true, files: ["src/web/a.tsx", "src/web/b.tsx", "src/web/c.tsx"] },
)
expectOverlap(
  "excluded tests folder stays ignored",
  sharedFiles(["./deploy/tests/"], ["deploy/tests/shared-files.ts"]),
  { much: false, files: [] },
)
expectOverlap(
  "excluded trials folder stays ignored",
  sharedFiles(["./deploy/trials/"], ["deploy/trials/live.ts"]),
  { much: false, files: [] },
)

// 8. Duplicate paths normalize and deduplicate.
expectOverlap(
  "duplicate normalized paths collapse to one entry",
  sharedFiles(
    ["./src/spec-parser.ts", "src\\spec-parser.ts", "src//spec-parser.ts"],
    ["src/spec-parser.ts", "/src/spec-parser.ts"],
  ),
  { much: true, files: ["src/spec-parser.ts"] },
)
expectOverlap(
  "duplicate paths do not inflate overlap past threshold",
  sharedFiles(
    ["./src/a.ts", "src\\a.ts", "src//a.ts"],
    ["src/a.ts", "src/b.ts", "src/c.ts", "src/d.ts", "src/e.ts"],
  ),
  { much: false, files: [] },
)

// 9. Existing one-in-twelve and overlap thresholds.
expectOverlap(
  "one shared file in a plan of twelve does not overlap much",
  sharedFiles(["src/a.ts"], Array.from({ length: 12 }, (_, i) => i === 0 ? "src/a.ts" : `src/f${i}.ts`)),
  { much: false, files: [] },
)
expectOverlap(
  "one reported source in a plan of twelve does not overlap much",
  sharedFiles(
    ["src/spec-parser.ts"],
    ["src/spec-parser.ts", ...Array.from({ length: 11 }, (_, i) => `src/f${i + 1}.ts`)],
  ),
  { much: false, files: [] },
)
expectOverlap(
  "one reported source in a plan of four reaches the quarter threshold",
  sharedFiles(["src/start-trial.tsx"], ["src/start-trial.tsx", "src/f1.ts", "src/f2.ts", "src/f3.ts"]),
  { much: true, files: ["src/start-trial.tsx"] },
)
expectOverlap(
  "three shared files in a plan of twelve reach the three-file threshold",
  sharedFiles(
    ["src/spec-parser.ts", "src/start-trial.tsx", "src/a.ts"],
    ["src/spec-parser.ts", "src/start-trial.tsx", "src/a.ts", ...Array.from({ length: 9 }, (_, i) => `src/f${i + 1}.ts`)],
  ),
  { much: true, files: ["src/spec-parser.ts", "src/start-trial.tsx", "src/a.ts"] },
)
expectOverlap(
  "undefined and dot-only paths produce no overlap",
  sharedFiles(undefined, ["src/spec-parser.ts"]),
  { much: false, files: [] },
)
expectOverlap(
  "dot-only path produces no overlap",
  sharedFiles(["."], ["src/spec-parser.ts"]),
  { much: false, files: [] },
)

if (mismatches.length) {
  console.error(`${mismatches.length} of ${checked} sharedFiles checks failed:\n${mismatches.map(m => `- ${m}`).join("\n")}`)
  process.exit(1)
}
console.log(`All ${checked} sharedFiles checks passed.`)
