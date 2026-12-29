/** Bryta Q106 P17–19 and P23–25. Real candidate and release scripts, with stand-ins for .NET and the POS. */
import assert from "node:assert/strict"
import { execFileSync, spawnSync } from "node:child_process"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { proofShell } from "../../src/proof-shell.ts"
import { nativeRelease } from "../../src/release-checks.ts"
import { again, ownRun, sharedChecks, stepCodes } from "../../src/shared-checks.ts"
import type { ProofRun, Prove } from "../../src/types.ts"

const repo = { url: "https://github.com/bryta-tech/bryta" }
const limit = ".agents/skills/bryta-build/scripts/limited.sh"
const pos = ".agents/skills/bryta-journey/scripts/pos-conditional-proof.sh"
const program = "tests/Bryta.Journey/Program.cs"
const journey = `${limit} dotnet run --project tests/Bryta.Journey -c Release --no-build --`
const profiles = ["enabled", "disabled", "prerequisite"]
const direct = (p: string) => ({ run: `${limit} dotnet build src/Bryta.Host -c Release && ${limit} dotnet build src/Bryta.Pos -c Release && ${pos} ${p}` })
const wrapper = (p: string) => ({ run: `${journey} --pos-conditional ${p}` })
const six = [...profiles.map(direct), ...profiles.map(wrapper)]
const pair = [direct("disabled"), wrapper("disabled")]
const home = mkdtempSync(join(tmpdir(), "ichor-pos-pairs-")), work = join(home, "work"), calls = join(home, "calls")
const env = { HOME: home, PATH: process.env.PATH!, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" }
const git = (...args: string[]) => execFileSync("git", args, { cwd: work, env, encoding: "utf8" }).trim()
const write = (file: string, body: string) => {
  mkdirSync(dirname(join(work, file)), { recursive: true })
  writeFileSync(join(work, file), body, { mode: 0o755 })
}
const commit = () => {
  git("add", "."); git("commit", "-qm", "fixture")
  git("update-ref", "refs/remotes/origin/main", "HEAD")
  return git("rev-parse", "HEAD")
}
// The handler at Bryta 88af70a86. Changes outside the handler need not invalidate it.
const handler = `if (args is ["--pos-conditional", var posProfile] && posProfile is "enabled" or "disabled" or "prerequisite")
{
    var posRoot = new DirectoryInfo(Environment.CurrentDirectory);
    while (posRoot is not null && !File.Exists(Path.Combine(posRoot.FullName, "Bryta.slnx")))
    {
        posRoot = posRoot.Parent;
    }

    if (posRoot is null)
    {
        Console.Error.WriteLine("Run the POS conditional proof from the repository checkout.");
        return 2;
    }

    var startInfo = new ProcessStartInfo("bash") { UseShellExecute = false };
    startInfo.ArgumentList.Add(Path.Combine(posRoot.FullName, ".agents", "skills", "bryta-journey", "scripts", "pos-conditional-proof.sh"));
    startInfo.ArgumentList.Add(posProfile);
    using var proof = Process.Start(startInfo);
    if (proof is null)
    {
        Console.Error.WriteLine("Could not start the POS conditional proof.");
        return 2;
    }

    await proof.WaitForExitAsync();
    return proof.ExitCode;
}
`
try {
  mkdirSync(work)
  git("init", "-qb", "main")
  write(".gitignore", "artifacts/\n")
  write(program, handler)
  write(".agents/skills/bryta-review/scripts/review-diff.sh", "#!/bin/bash\n")
  write(limit, `#!/bin/bash
set -eu
if [ "$1" != dotnet ]; then echo startup >>"$HOME/calls"; exit 0; fi
if [ "$2" = build ]; then echo build >>"$HOME/calls"; exit 0; fi
if [ "\${!#}" = --storage ]; then echo changed >>"artifacts/proof/q106/$CHECKOUT/disabled/report-common.json"; exit 0; fi
WRAPPER=1 exec bash ${pos} "\${!#}"`)
  write(pos, `#!/usr/bin/env bash
set -eu
p=$1
if [ -z "\${WRAPPER:-}" ]; then
  echo "direct $p" >>"$HOME/calls"
  echo "independent $p"
  exit "$DIRECT_EXIT"
fi
echo "journey $p" >>"$HOME/calls"
case "$MODE" in
  same*|code|claims) mkdir -p "$PWD/artifacts/proof/q106/$CHECKOUT/$p"; echo "mint pairing code failed: HTTP 401"
    if [ "$MODE" = claims ]; then echo "pos conditional proof ok: profile=$p"; fi
    if [ "$MODE" = same-step ]; then echo "POS journey conditional-transfer: FAILED: after $$ ms"; fi
    echo "pos-conditional-proof: could not mint a pairing code for $p" >&2
    if [ "$MODE" = code ]; then exit 3; fi
    exit 1 ;;
  silent) echo "something else"; exit 1 ;;
  status) n=$(grep -c "journey $p" "$HOME/calls"); codes=(0 401 503)
    echo "mint pairing code failed: HTTP \${codes[$n]}"; exit 1 ;;
  numbered-step) n=$(grep -c "journey $p" "$HOME/calls")
    echo "POS journey pay-$n: FAILED: wrong amount"; echo "pos-conditional-proof: enabled dedicated journey exited 1" >&2; exit 1 ;;
  moving) n=$(grep -c "journey $p" "$HOME/calls"); steps=(zero add-scan pay-card)
    echo "POS journey \${steps[$n]}: FAILED: no"; echo "pos-conditional-proof: enabled dedicated journey exited 1" >&2; exit 1 ;;
esac
sha=$CHECKOUT
out="$PWD/artifacts/proof/q106/$CHECKOUT/$p"
if [ "$MODE" != retry ] || [ ! -d "$out" ]; then
  mkdir -p "$out"
  printf '%s\\n' "$sha" >"$out/combined-sha.txt"
  if [ "$p" = disabled ]; then
    echo '{}' >"$out/report-dedicated.json"; echo '{}' >"$out/report-common.json"
  else echo '{}' >"$out/report.json"; fi
  if [ "$MODE" = retry ]; then exit 31; fi
fi
case "$MODE" in
  absent) exit 0 ;;
  wrong-head) sha=bad ;;
  wrong-profile) p=enabled ;;
  wrong-path) out="$HOME" ;;
  missing-sha) rm "$out/combined-sha.txt" ;;
  bad-sha) echo wrong >"$out/combined-sha.txt" ;;
  dedicated) rm "$out/report-dedicated.json" ;;
  common) rm "$out/report-common.json" ;;
  empty) : >"$out/report-common.json" ;;
  stale) touch -d '2001-01-01' "$out/report-common.json" ;;
  link) ln -sf report-dedicated.json "$out/report-common.json" ;;
  extra) echo "pos conditional proof ok: profile=enabled sha=$sha evidence=$out" ;;
esac
echo "pos conditional proof ok: profile=$p sha=$sha evidence=$out"
if [ "$MODE" = failed ]; then exit 31; fi`)
  let head = commit()
  const run = (release: boolean, wants: Prove[], mode = "", directExit = 0) => {
    git("clean", "-qfdx")
    if (mode === "preexisting") write(`artifacts/proof/q106/${head}/disabled/report-common.json`, "{}")
    writeFileSync(calls, "")
    const shared = sharedChecks(repo, wants, [])![0]!
    const shell = release ? nativeRelease(repo, wants)!.what.run : shared.what.run!
    const r = spawnSync("bash", ["-c", proofShell(shell)], { cwd: work, encoding: "utf8",
      env: { ...env, CHECKOUT: head, COMPARISON_MAIN: head, MAIN_BRANCH: "main", ROLE: "now", MODE: mode, DIRECT_EXIT: String(directExit) } })
    const log = readFileSync(calls, "utf8").trim().split("\n"), out = r.stdout + r.stderr
    const tree = git("rev-parse", "HEAD^{tree}")
    const run: ProofRun = { key: "k", commit: head, tree, requested: head, code: r.status, ms: 1, at: 1, server: "s", last: out.trimEnd().split("\n").at(-1)! }
    const codes = release ? undefined : stepCodes(shared, run, { commit: head, tree }, out)
    if (!release) assert(codes, out)
    return { code: r.status, out, log, own: codes && shared.checks.map(c => ownRun(shared, c, codes, run, out)) }
  }
  const samples = [false, true].flatMap(release => [1, 2].map(attempt => {
    const r = run(release, six)
    assert.equal(r.code, 0, r.out)
    console.log(`${release ? "release" : "candidate"} ${attempt}: ${r.log.join(", ")}`)
    return r
  }))
  for (const r of samples) {
    assert.equal(r.log.filter(l => l === "build").length, 1)
    assert.deepEqual(r.log.filter(l => /^(direct|journey) /.test(l)), [...profiles].sort().map(p => "journey " + p))
    if (r.own) {
      assert.equal(new Set(r.own.map(o => o.run.key)).size, 6)
      for (const [i, o] of r.own.entries()) {
        assert.equal(o.lost, false, o.text)
        assert.equal(o.run.code, 0, o.text)
        assert(o.text.includes(`profile=${profiles[i % 3]} sha=${head}`), o.text)
      }
    } else assert(r.out.endsWith(`Verified Bryta ${head} on ${head}\n`), r.out)
  }
  for (const p of profiles) assert(readFileSync(join(home, `pos-${p}.log`), "utf8").includes(`profile=${p} sha=${head}`))

  const bad = ["absent", "wrong-head", "wrong-profile", "wrong-path", "missing-sha", "bad-sha", "dedicated", "common", "empty", "stale", "link", "extra", "preexisting"]
  const fallback = (mode: string, wants: Prove[] = pair) => {
    for (const release of [false, true]) {
      const r = run(release, wants, mode, 27)
      assert.equal(r.code, release ? 27 : 1, mode + "\n" + r.out)
      assert.equal(r.log.filter(l => l === "direct disabled").length, release ? 1 : 2, mode)
      if (r.own) assert.deepEqual(r.own.map(o => o.run.code), wants.map((_, i) => i ? 0 : 27), r.out)
    }
  }
  for (const mode of bad) fallback(mode)
  fallback("changed", [...pair, { run: `${journey} --storage` }])
  fallback("different", [direct("disabled"), wrapper("enabled")])
  fallback("normalized", [direct("disabled"), { run: wrapper("disabled").run + " " }])
  assert.equal(run(true, pair, "failed").code, 31)
  assert.deepEqual(run(false, pair, "failed").own!.map(o => o.run.code), [0, 31])
  assert.deepEqual(run(false, pair, "retry", 27).own!.map(o => o.run.code), [27, 0])
  // The very same failure twice is the answer of the direct check too. It cannot pass, and it starts no further host.
  for (const mode of ["same", "same-step"]) {
    const r = run(false, pair, mode)
    assert.deepEqual(r.own!.map(o => [o.run.code, o.lost]), [[1, false], [1, false]], r.out)
    assert.deepEqual(r.log.filter(l => /^(direct|journey) /.test(l)), ["journey disabled", "journey disabled"])
    for (const o of r.own!) assert.match(o.text, /could not mint a pairing code for disabled/)
    assert.match(r.own![0]!.text, /Journey ran the direct POS check twice/)
    assert.equal(run(true, pair, mode).code, 1, "The release went on after a failure")
  }
  // Another reason, another exit code, no reason or a claim of success leaves the direct check to itself, whatever it says.
  for (const mode of ["status", "numbered-step", "moving", "code", "silent", "claims"]) for (const exit of [0, 27]) {
    const r = run(false, pair, mode, exit)
    assert.deepEqual(r.own!.map(o => o.run.code), [exit, mode === "code" ? 3 : 1], mode + r.out)
    assert.equal(r.log.filter(l => l === "direct disabled").length, exit ? 2 : 1, mode)
    assert.equal(r.code, 1, mode)
  }
  console.log("A failure repeated for the same reason is shared as a failure. An uncertain one keeps the direct check.")
  console.log("Missing, stale, changed and mismatched evidence keeps the independent check. Wrapper failures and retries keep their own exit codes.")

  const compared = [direct("disabled"), { ...wrapper("disabled"), before: true }]
  const first = sharedChecks(repo, pair, [])![0]!
  for (const script of [
    ...sharedChecks(repo, compared, [undefined, head])!.map(r => r.what.run!), nativeRelease(repo, compared)!.what.run,
    again(repo, first, [0, 1]).what.run!, nativeRelease(repo, [{ ...direct("disabled"), before: true }, wrapper("disabled")])!.what.run,
    ...[{ exit: 1 }, { files: ["fake"] }].map(fields => nativeRelease(repo, [direct("disabled"), { ...wrapper("disabled"), ...fields }])!.what.run),
  ]) assert(!script.includes("reuse_pos"), script)
  for (const url of ["https://example.com/bryta-tech/bryta", "https://github.com/another/bryta"]) {
    assert.equal(sharedChecks({ url }, pair, []), undefined)
    assert.equal(nativeRelease({ url }, pair), undefined)
  }
  write(program, handler.replace("return proof.ExitCode;", "return 0;")); head = commit()
  fallback("changed-wrapper")
  assert.equal(run(false, pair, "same").log.filter(l => l === "direct disabled").length, 1, "A changed handler passed its failure on")
  write(program, handler); chmodSync(join(work, pos), 0o644); head = commit()
  for (const release of [false, true]) {
    const r = run(release, pair)
    assert.equal(r.code, release ? 126 : 1, r.out)
    if (r.own) assert.deepEqual(r.own.map(o => o.run.code), [126, 0])
  }
  console.log("Comparison sides, other repositories, a changed handler and a non-executable script retain the original checks.")
} finally { rmSync(home, { recursive: true, force: true }) }
