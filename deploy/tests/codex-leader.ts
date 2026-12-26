/**
 * Offline tests for Codex Leader support in deploy/codex-leader.ts and deploy/god-cut.ts.
 * Uses synthetic stub executables only — never calls real models or reads private data.
 */
import assert from "node:assert/strict"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  CODEX_DISABLED_FEATURES,
  buildCodexEnv,
  buildCodexExecArgs,
  callCodex,
  parseCodexJsonl,
  requireClaudeModel,
  requireLeaderModel,
} from "../codex-leader.ts"
import { buildEstimatePrompt, collectMeasurementFailures, runLeaderEstimate } from "../god-cut.ts"

const repoRoot = resolve(import.meta.dir, "../..")
const tmp = mkdtempSync(join(tmpdir(), "ichor-codex-leader-test-"))

function makeStub(dir: string, name: string, source: string): string {
  const scriptPath = join(dir, `${name}.ts`)
  const path = join(dir, name)
  writeFileSync(scriptPath, source)
  writeFileSync(path, `#!/usr/bin/env bash\nexec "${process.execPath}" "${scriptPath}" "$@"\n`)
  chmodSync(path, 0o755)
  return path
}

function listCodexOutDirs(): string[] {
  try {
    return readdirSync("/tmp").filter(n => n.startsWith("ichor-codex-out-")).sort()
  } catch {
    return []
  }
}

try {
  // 1. Model guards (no substitutions, explicit rejection)
  {
    const claude = requireClaudeModel("claudeAgent/claude-opus-5-6:medium")
    assert.deepEqual(claude, { provider: "claudeAgent", name: "claude-opus-5-6", effort: "medium", raw: "claudeAgent/claude-opus-5-6:medium" })
    assert.throws(() => requireClaudeModel("codex/gpt-6.3-astra:medium"), /Claude-only runner/)
    assert.throws(() => requireClaudeModel("claude-opus-5-6:medium"), /<provider>\/<model>/)

    const codex = requireLeaderModel("codex/gpt-6.3-astra:medium")
    assert.deepEqual(codex, { provider: "codex", name: "gpt-6.3-astra", effort: "medium", raw: "codex/gpt-6.3-astra:medium" })
    const noEffort = requireLeaderModel("codex/gpt-6.3-astra")
    assert.deepEqual(noEffort, { provider: "codex", name: "gpt-6.3-astra", effort: undefined, raw: "codex/gpt-6.3-astra" })
    assert.equal(requireLeaderModel("claudeAgent/claude-opus-5-6:high").provider, "claudeAgent")

    for (const bad of [
      "",
      " codex/gpt-6.3-astra:medium",
      "codex/gpt-6.3-astra:medium ",
      "gpt-6.3-astra",
      "antigravity/gemini-4-neon",
      "opencode/cliproxy/example",
      "openai/gpt-5",
      "codex/",
      "codex/:medium",
      "codex/gpt-6.3-astra:",
      "codex/a:b:c",
      "codex/a/b",
      "codex/--sandbox",
      "codex/gpt 6.3",
      "codex/gpt-6.3-astra:-x",
      "codex/gpt-6.3-astra:turbo",
      "codex/gpt-6.3-astra:max",
    ]) {
      assert.throws(() => requireLeaderModel(bad), /No substitute was used/, `Expected rejection for "${bad}"`)
    }
  }

  // 2. Exec args enforce read-only, ephemeral, isolated, no user MCP/hooks/plugins/web/subagents
  {
    const parsed = requireLeaderModel("codex/gpt-6.3-astra:medium")
    if (parsed.provider !== "codex") assert.fail("expected codex provider")
    const args = buildCodexExecArgs(parsed, "/tmp/iso-checkout", "/tmp/out/last.txt")
    assert.equal(args[0], "exec")
    assert.equal(args.at(-1), "-")
    const val = (flag: string) => {
      const i = args.indexOf(flag)
      return i >= 0 ? args[i + 1] : undefined
    }
    assert.equal(val("--model"), "gpt-6.3-astra")
    assert.equal(val("--effort"), "medium")
    assert.equal(val("--sandbox"), "read-only")
    assert.equal(val("--web-search"), "disabled")
    assert.equal(val("--cd"), "/tmp/iso-checkout")
    assert.equal(val("--color"), "never")
    assert.equal(val("--output-last-message"), "/tmp/out/last.txt")
    for (const f of ["--ephemeral", "--ignore-user-config", "--ignore-rules", "--no-read-memories", "--no-subagents", "--skip-git-repo-check", "--json"]) {
      assert.ok(args.includes(f), `Missing required flag ${f}`)
    }
    for (const feat of CODEX_DISABLED_FEATURES) {
      const pair = args.some((a, i) => a === "--disable" && args[i + 1] === feat)
      assert.ok(pair, `Missing --disable ${feat}`)
    }
    for (const forbidden of ["--trust", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust", "--approve-for-me", "--worktree", "--add-dir"]) {
      assert.ok(!args.includes(forbidden), `Forbidden flag present: ${forbidden}`)
    }

    const noEffortParsed = requireLeaderModel("codex/gpt-6.3-astra")
    if (noEffortParsed.provider !== "codex") assert.fail("expected codex provider")
    const noEffortArgs = buildCodexExecArgs(noEffortParsed, "/tmp/iso-checkout", "/tmp/out/last.txt")
    assert.ok(!noEffortArgs.includes("--effort"), "Must omit --effort when spec has none")
  }

  // 3. Env isolation forwards only Codex/TLS/proxy vars
  {
    const env = buildCodexEnv("/tmp/fake-home", {
      PATH: "/custom/bin",
      CODEX_HOME: "/tmp/codex-home",
      OPENAI_API_KEY: "sk-synthetic",
      HTTPS_PROXY: "http://proxy.local:8080",
      ANTHROPIC_API_KEY: "must-drop",
      CLAUDE_CODE_OAUTH_TOKEN: "must-drop",
      ICHOR_KEY: "must-drop",
      UNRELATED_SECRET: "must-drop",
    })
    assert.equal(env.HOME, "/tmp/fake-home")
    assert.equal(env.PATH, "/custom/bin")
    assert.equal(env.TERM, "dumb")
    assert.equal(env.CODEX_HOME, "/tmp/codex-home")
    assert.equal(env.OPENAI_API_KEY, "sk-synthetic")
    assert.equal(env.HTTPS_PROXY, "http://proxy.local:8080")
    assert.equal(env.ANTHROPIC_API_KEY, undefined)
    assert.equal(env.CLAUDE_CODE_OAUTH_TOKEN, undefined)
    assert.equal(env.ICHOR_KEY, undefined)
    assert.equal(env.UNRELATED_SECRET, undefined)
  }

  // 4. JSONL parsing
  {
    const parsed = parseCodexJsonl([
      "not json banner",
      JSON.stringify({ type: "thread.started", thread_id: "thr-codex-42" }),
      JSON.stringify({ type: "item.completed", item: { id: "i1", type: "reasoning", text: "thinking" } }),
      JSON.stringify({ type: "item.completed", item: { id: "i2", type: "agent_message", text: "first draft" } }),
      JSON.stringify({ type: "item.completed", item: { id: "i3", type: "agent_message", text: '{"ok":true}' } }),
      JSON.stringify({ type: "turn.completed" }),
    ].join("\n"))
    assert.equal(parsed.threadId, "thr-codex-42")
    assert.equal(parsed.lastMessage, '{"ok":true}')
    assert.deepEqual(parsed.errors, [])

    const failed = parseCodexJsonl([
      JSON.stringify({ type: "error", message: "boom" }),
      JSON.stringify({ type: "turn.failed", error: { message: "bad model" } }),
    ].join("\n"))
    assert.deepEqual(failed.errors, ["boom", "bad model"])
  }

  // 5. callCodex with synthetic stub executables
  const stubDir = join(tmp, "bin")
  const checkout = join(tmp, "checkout")
  const fakeHome = join(tmp, "home")
  mkdirSync(stubDir, { recursive: true })
  mkdirSync(checkout, { recursive: true })
  mkdirSync(fakeHome, { recursive: true })
  writeFileSync(join(checkout, "README.md"), "# synthetic checkout\n")
  const captureFile = join(tmp, "capture.json")
  const outDirsBefore = listCodexOutDirs()

  const stubOk = makeStub(stubDir, "codex", `
    import { readFileSync, writeFileSync } from "node:fs"
    const args = process.argv.slice(2)
    const stdin = await Bun.stdin.text()
    const outIdx = args.indexOf("--output-last-message")
    const outFile = outIdx >= 0 ? args[outIdx + 1] : undefined
    writeFileSync(${JSON.stringify(captureFile)}, JSON.stringify({
      args,
      cwd: process.cwd(),
      stdin,
      envKeys: Object.keys(process.env).sort(),
      home: process.env.HOME,
      anthropicLeak: process.env.ANTHROPIC_API_KEY ?? null,
    }))
    if (outFile) writeFileSync(outFile, 'Answer\\n\`\`\`json\\n{"quests":[{"order":1,"parts":1,"files":["src/a.ts"],"afterCheck":[]}],"missingDemands":[],"duplicateDemands":[]}\\n\`\`\`')
    console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-stub-1" }))
    console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "from-jsonl" } }))
    console.log(JSON.stringify({ type: "turn.completed" }))
  `)

  const prevPath = process.env.PATH
  const prevAnthropic = process.env.ANTHROPIC_API_KEY
  try {
    process.env.PATH = `${stubDir}:${prevPath ?? ""}`
    process.env.ANTHROPIC_API_KEY = "should-not-leak"

    // 5a. Success via default `codex` on PATH
    const okRes = await callCodex("estimate prompt", "codex/gpt-6.3-astra:medium", checkout, fakeHome, { timeoutMs: 5_000 })
    assert.equal(okRes.sessionId, "thr-stub-1")
    assert.equal(okRes.attempts, 1)
    assert.ok(okRes.text.includes('"quests"'))
    const cap = JSON.parse(readFileSync(captureFile, "utf8")) as {
      args: string[]; cwd: string; stdin: string; home: string; anthropicLeak: string | null
    }
    assert.equal(cap.cwd, checkout)
    assert.equal(cap.stdin, "estimate prompt")
    assert.equal(cap.home, fakeHome)
    assert.equal(cap.anthropicLeak, null)
    assert.ok(cap.args.includes("--model") && cap.args[cap.args.indexOf("--model") + 1] === "gpt-6.3-astra")
    assert.ok(cap.args.includes("--effort") && cap.args[cap.args.indexOf("--effort") + 1] === "medium")
    assert.deepEqual(readdirSync(checkout), ["README.md"], "Isolated checkout must remain untouched")
    assert.deepEqual(listCodexOutDirs(), outDirsBefore, "Temp output dir must be cleaned up")

    // 5b. Fallback to JSONL agent_message when -o file is empty/absent
    const stubFallback = makeStub(stubDir, "codex-fallback", `
      console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-fb" }))
      console.log(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "jsonl-only-answer" } }))
      console.log(JSON.stringify({ type: "turn.completed" }))
    `)
    const fbRes = await callCodex("hi", "codex/gpt-6.3-astra:medium", checkout, fakeHome, { codexBin: stubFallback, timeoutMs: 5_000 })
    assert.equal(fbRes.text, "jsonl-only-answer")
    assert.equal(fbRes.sessionId, "thr-fb")

    // 5c. Non-zero exit with model rejection -> MODEL_UNREACHABLE
    const stubBadModel = makeStub(stubDir, "codex-bad-model", `
      console.error("Error: model gpt-6.3-astra not found or not available")
      process.exit(1)
    `)
    await assert.rejects(
      () => callCodex("hi", "codex/gpt-6.3-astra:medium", checkout, fakeHome, { codexBin: stubBadModel, timeoutMs: 5_000 }),
      /^Error: MODEL_UNREACHABLE: gpt-6\.3-astra/,
    )

    // 5d. Non-zero exit with generic error -> CONNECTION_FAILED
    const stubFail = makeStub(stubDir, "codex-fail", `
      console.error("unexpected crash")
      process.exit(7)
    `)
    await assert.rejects(
      () => callCodex("hi", "codex/gpt-6.3-astra:medium", checkout, fakeHome, { codexBin: stubFail, timeoutMs: 5_000 }),
      /^Error: CONNECTION_FAILED: codex exec exit=7 .*unexpected crash/,
    )

    // 5e. Exit 0 with turn.failed event must fail explicitly
    const stubTurnFailed = makeStub(stubDir, "codex-turn-failed", `
      console.log(JSON.stringify({ type: "turn.failed", error: { message: "invalid model configuration" } }))
      process.exit(0)
    `)
    await assert.rejects(
      () => callCodex("hi", "codex/gpt-6.3-astra:medium", checkout, fakeHome, { codexBin: stubTurnFailed, timeoutMs: 5_000 }),
      /^Error: MODEL_UNREACHABLE: gpt-6\.3-astra/,
    )

    // 5f. Exit 0 with empty response must fail explicitly
    const stubEmpty = makeStub(stubDir, "codex-empty", `
      console.log(JSON.stringify({ type: "turn.completed" }))
    `)
    await assert.rejects(
      () => callCodex("hi", "codex/gpt-6.3-astra:medium", checkout, fakeHome, { codexBin: stubEmpty, timeoutMs: 5_000 }),
      /^Error: CONNECTION_FAILED: codex exec exit=0.*empty response/,
    )

    // 5g. Timeout kills hanging stub promptly and cleans up temp dir
    const stubSlow = makeStub(stubDir, "codex-slow", `await Bun.sleep(10_000)`)
    const t0 = Date.now()
    await assert.rejects(
      () => callCodex("hi", "codex/gpt-6.3-astra:medium", checkout, fakeHome, { codexBin: stubSlow, timeoutMs: 250 }),
      /^Error: CONNECTION_FAILED: codex exec timed out after 250ms/,
    )
    assert.ok(Date.now() - t0 < 3_000, "Timeout should terminate stub promptly")
    assert.deepEqual(listCodexOutDirs(), outDirsBefore, "Temp output dir must be cleaned up after timeout")

    // 5h. Missing executable fails explicitly with MODEL_UNREACHABLE
    await assert.rejects(
      () => callCodex("hi", "codex/gpt-6.3-astra:medium", checkout, fakeHome, { codexBin: join(tmp, "missing-codex"), timeoutMs: 2_000 }),
      /^Error: MODEL_UNREACHABLE: gpt-6\.3-astra/,
    )

    // 5i. Invalid model spec never spawns executable
    const markerFile = join(tmp, "should-not-exist")
    const stubGuard = makeStub(stubDir, "codex-guard", `
      import { writeFileSync } from "node:fs"
      writeFileSync(${JSON.stringify(markerFile)}, "ran")
    `)
    await assert.rejects(
      () => callCodex("hi", "codex/gpt-6.3-astra:turbo", checkout, fakeHome, { codexBin: stubGuard, timeoutMs: 2_000 }),
      /Unsupported Codex reasoning effort/,
    )
    assert.equal(existsSync(markerFile), false, "Must never spawn CLI for invalid model spec")

    // 5j. runLeaderEstimate in deploy/god-cut.ts routes Codex through callCodex and parses JSON
    const cut = {
      n: 1,
      run: 1,
      durationMs: 100,
      skillRead: true,
      skillReadFirst: true,
      noteClosed: true,
      replyText: "Line 1\nLine 2",
      replyLines: 2,
      campaignId: "c1",
      campaignName: "Synthetic",
      quests: [
        { n: 10, id: "q10", title: "Part A", goal: "Build A", state: "posted" as const, campaign: { id: "c1", name: "Synthetic", order: 1 } },
      ],
      calls: [],
    }
    const codexPrompt = buildEstimatePrompt({ n: 1, text: "Synthetic wish" }, cut, "codex")
    const claudePrompt = buildEstimatePrompt({ n: 1, text: "Synthetic wish" }, cut, "claudeAgent")
    assert.ok(codexPrompt.includes("read-only inspection only"))
    assert.ok(claudePrompt.includes("Read, Glob, Grep only"))

    const est = await runLeaderEstimate(
      { n: 1, text: "Synthetic wish" },
      cut,
      "codex/gpt-6.3-astra:medium",
      fakeHome,
      repoRoot,
    )
    assert.equal(est.error, undefined)
    assert.equal(est.model, "codex/gpt-6.3-astra:medium")
    assert.equal(est.rawCall?.model, "codex/gpt-6.3-astra:medium")
    assert.equal(est.rawCall?.effort, "medium")
    assert.equal(est.rawCall?.sessionId, "thr-stub-1")
    assert.deepEqual(est.quests, [{ order: 1, parts: 1, files: ["src/a.ts"], afterCheck: [] }])

    // 5j-2. Zero-call, failed-cut, and incomplete/empty Codex Leader estimates fail explicitly
    const noSpawnMarker = join(tmp, "codex-should-not-run")
    makeStub(stubDir, "codex-nospawn", `
      import { writeFileSync } from "node:fs"
      writeFileSync(${JSON.stringify(noSpawnMarker)}, "ran")
    `)
    const prevCodexOnPath = readFileSync(join(stubDir, "codex"), "utf8")
    const prevCodexTsOnPath = readFileSync(join(stubDir, "codex.ts"), "utf8")
    try {
      writeFileSync(join(stubDir, "codex.ts"), `
        import { writeFileSync } from "node:fs"
        writeFileSync(${JSON.stringify(noSpawnMarker)}, "ran")
      `)
      const emptyCutEst = await runLeaderEstimate(
        { n: 1, text: "Synthetic wish" },
        { ...cut, quests: [] },
        "codex/gpt-6.3-astra:medium",
        fakeHome,
        repoRoot,
      )
      assert.match(emptyCutEst.error ?? "", /empty cut/)
      assert.equal(emptyCutEst.rawCall, undefined)
      assert.equal(existsSync(noSpawnMarker), false, "Must not spawn Codex for empty cut")

      const failedCutEst = await runLeaderEstimate(
        { n: 1, text: "Synthetic wish" },
        { ...cut, error: "cut failed" },
        "codex/gpt-6.3-astra:medium",
        fakeHome,
        repoRoot,
      )
      assert.match(failedCutEst.error ?? "", /failed cut/)
      assert.equal(existsSync(noSpawnMarker), false, "Must not spawn Codex for failed cut")

      const twoQuestCut = {
        ...cut,
        quests: [
          { n: 10, id: "q10", title: "Part A", goal: "Build A", state: "posted" as const, campaign: { id: "c1", name: "Synthetic", order: 1 } },
          { n: 11, id: "q11", title: "Part B", goal: "Build B", state: "posted" as const, campaign: { id: "c1", name: "Synthetic", order: 2 }, after: [10] },
        ],
      }
      const badCodexPayloads: [string, unknown, RegExp][] = [
        ["empty quests", { quests: [], missingDemands: [], duplicateDemands: [] }, /no quest estimates/],
        ["missing quest #2", { quests: [{ order: 1, parts: 1, files: ["src/a.ts"], afterCheck: [] }], missingDemands: [], duplicateDemands: [] }, /missing quest #2/],
        ["duplicate order", { quests: [{ order: 1, parts: 1, files: ["src/a.ts"], afterCheck: [] }, { order: 1, parts: 1, files: ["src/b.ts"], afterCheck: [] }], missingDemands: [], duplicateDemands: [] }, /duplicate quest order/],
        ["parts === 0", { quests: [{ order: 1, parts: 0, files: ["src/a.ts"], afterCheck: [] }, { order: 2, parts: 1, files: ["src/b.ts"], afterCheck: [{ afterOrder: 1, needed: true, why: "dep" }] }], missingDemands: [], duplicateDemands: [] }, /invalid parts/],
        ["empty files", { quests: [{ order: 1, parts: 1, files: [], afterCheck: [] }, { order: 2, parts: 1, files: ["src/b.ts"], afterCheck: [{ afterOrder: 1, needed: true, why: "dep" }] }], missingDemands: [], duplicateDemands: [] }, /empty files/],
        ["missing missingDemands", { quests: [{ order: 1, parts: 1, files: ["src/a.ts"], afterCheck: [] }, { order: 2, parts: 1, files: ["src/b.ts"], afterCheck: [{ afterOrder: 1, needed: true, why: "dep" }] }], duplicateDemands: [] }, /missingDemands/],
        ["missing afterCheck", { quests: [{ order: 1, parts: 1, files: ["src/a.ts"], afterCheck: [] }, { order: 2, parts: 1, files: ["src/b.ts"], afterCheck: [] }], missingDemands: [], duplicateDemands: [] }, /missing afterCheck/],
        ["non-boolean needed", { quests: [{ order: 1, parts: 1, files: ["src/a.ts"], afterCheck: [] }, { order: 2, parts: 1, files: ["src/b.ts"], afterCheck: [{ afterOrder: 1, needed: "yes", why: "dep" }] }], missingDemands: [], duplicateDemands: [] }, /invalid afterCheck/],
      ]
      for (const [label, payload, re] of badCodexPayloads) {
        writeFileSync(join(stubDir, "codex.ts"), `
          import { writeFileSync } from "node:fs"
          const args = process.argv.slice(2)
          const outIdx = args.indexOf("--output-last-message")
          const outFile = outIdx >= 0 ? args[outIdx + 1] : undefined
          if (outFile) writeFileSync(outFile, ${JSON.stringify(JSON.stringify(payload))})
          console.log(JSON.stringify({ type: "thread.started", thread_id: "thr-bad" }))
          console.log(JSON.stringify({ type: "turn.completed" }))
        `)
        const badEst = await runLeaderEstimate(
          { n: 1, text: "Synthetic wish" },
          twoQuestCut,
          "codex/gpt-6.3-astra:medium",
          fakeHome,
          repoRoot,
        )
        assert.match(badEst.error ?? "", re, `Case "${label}" should fail with ${re}, got ${String(badEst.error)}`)
        assert.equal(badEst.rawCall?.attempts, 1, `Case "${label}" should preserve rawCall for debugging`)
        const failures = collectMeasurementFailures(
          [{ n: 1, run: 1, cut: { ...twoQuestCut, calls: [badEst.rawCall!] }, estimate: badEst }],
          1,
          "codex/gpt-6.3-astra:medium",
        )
        assert.ok(failures.length >= 1, `collectMeasurementFailures must reject "${label}"`)
      }

      const modelMismatch = collectMeasurementFailures(
        [{ n: 1, run: 1, cut: { ...cut, calls: [est.rawCall!] }, estimate: { ...est, model: "claudeAgent/claude-opus-5-6:high" } }],
        1,
        "codex/gpt-6.3-astra:medium",
      )
      assert.ok(modelMismatch.some(f => f.includes("model mismatch")))
    } finally {
      writeFileSync(join(stubDir, "codex"), prevCodexOnPath)
      writeFileSync(join(stubDir, "codex.ts"), prevCodexTsOnPath)
      chmodSync(join(stubDir, "codex"), 0o755)
    }

    // 5k. runLeaderEstimate preserves Claude path via stub `claude`
    const claudeCapFile = join(tmp, "claude-capture.json")
    makeStub(stubDir, "claude", `
      import { writeFileSync } from "node:fs"
      const args = process.argv.slice(2)
      const stdin = await Bun.stdin.text()
      writeFileSync(${JSON.stringify(claudeCapFile)}, JSON.stringify({ args, cwd: process.cwd(), stdin }))
      console.log(JSON.stringify({
        is_error: false,
        session_id: "sess-claude-stub",
        result: '\`\`\`json\\n{"quests":[{"order":1,"parts":2,"files":["src/b.ts"],"afterCheck":[]}],"missingDemands":[],"duplicateDemands":[]}\\n\`\`\`',
      }))
    `)
    const claudeEst = await runLeaderEstimate(
      { n: 1, text: "Synthetic wish" },
      cut,
      "claudeAgent/claude-opus-5-6:high",
      fakeHome,
      repoRoot,
    )
    assert.equal(claudeEst.error, undefined)
    assert.equal(claudeEst.model, "claudeAgent/claude-opus-5-6:high")
    assert.equal(claudeEst.rawCall?.effort, "high")
    assert.equal(claudeEst.rawCall?.sessionId, "sess-claude-stub")
    assert.deepEqual(claudeEst.quests, [{ order: 1, parts: 2, files: ["src/b.ts"], afterCheck: [] }])
    const claudeCap = JSON.parse(readFileSync(claudeCapFile, "utf8")) as { args: string[]; stdin: string }
    assert.ok(claudeCap.args.includes("--model") && claudeCap.args[claudeCap.args.indexOf("--model") + 1] === "claude-opus-5-6")
    assert.ok(claudeCap.args.includes("--effort") && claudeCap.args[claudeCap.args.indexOf("--effort") + 1] === "high")
    assert.ok(claudeCap.stdin.includes("Read, Glob, Grep only"))
    assert.ok(stubOk.length > 0)

    // 5l. CLI refuses Codex as God and refuses unsupported/malformed Leader specs before any model call
    const wishesFile = join(tmp, "wishes.json")
    writeFileSync(wishesFile, JSON.stringify([{ n: 1, text: "Synthetic wish" }]))
    const godCutScript = join(repoRoot, "deploy", "god-cut.ts")
    const runCli = (args: string[]) => Bun.spawnSync([process.execPath, godCutScript, ...args], {
      cwd: repoRoot,
      env: { PATH: `${stubDir}:${prevPath ?? ""}`, HOME: fakeHome },
      stdout: "pipe",
      stderr: "pipe",
    })

    const badGod = runCli(["--wishes", wishesFile, "--model", "codex/gpt-6.3-astra:medium", "--leader-model", "codex/gpt-6.3-astra:medium"])
    assert.equal(badGod.exitCode, 2)
    assert.match(new TextDecoder().decode(badGod.stderr), /Claude-only runner/)

    for (const badLeader of ["antigravity/gemini-4-neon", "codex/", "codex/gpt-6.3-astra:turbo", "gpt-6.3-astra"]) {
      const r = runCli(["--wishes", wishesFile, "--model", "claudeAgent/claude-opus-5-6:medium", "--leader-model", badLeader])
      assert.equal(r.exitCode, 2, `Expected exit 2 for leader ${badLeader}, got ${r.exitCode}`)
      assert.match(new TextDecoder().decode(r.stderr), /No substitute was used/)
    }
  } finally {
    if (prevPath === undefined) delete process.env.PATH
    else process.env.PATH = prevPath
    if (prevAnthropic === undefined) delete process.env.ANTHROPIC_API_KEY
    else process.env.ANTHROPIC_API_KEY = prevAnthropic
  }

  console.log("deploy/codex-leader.ts and deploy/god-cut.ts Codex Leader offline tests passed.")
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
