/** Run the exact remote shell in a fake home with a loopback relay. No provider credentials. */
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

export async function batch(ask: string, size: number, failures = false) {
  const home = mkdtempSync(join(tmpdir(), "ichor-probes-")), bin = join(home, "bin")
  const rows = ["codex one", "claudeAgent two", "opencode three", "opencode four", "codex five", "codex six", "codex seven", "codex eight"].slice(0, size)
  let pending = 0, peak = 0
  const requests = new Map<string, number>()
  const relay = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(req) {
    const body = await req.json() as { model: string; tools: { name?: string; function?: {name: string} }[] }
    const key = body.model, route = new URL(req.url).pathname
    requests.set(key, (requests.get(key) ?? 0) + 1)
    if (route !== (key === "two" ? "/v1/messages" : key === "three" ? "/v1/chat/completions" : "/v1/responses") ||
        req.headers.get("authorization") !== "Bearer local-fixture" ||
        (body.tools[0]?.name ?? body.tools[0]?.function?.name) !== "sum") return new Response("", {status: 400})
    peak = Math.max(peak, ++pending)
    await Bun.sleep(10)
    pending--
    if (failures) {
      if (key === "two") return new Response("private detail", { status: 429, headers: { "Retry-After": "1201" } })
      if (key === "three") return new Response("", { status: 429, headers: { "x-ichor-limit": "machine" } })
      if (key === "four") return new Response("", { status: 502 })
      if (key === "five") return Response.json({ ok: true })
      if (key === "six") return Response.json({ output: [{ type: "function_call", name: "sum", arguments: '{"a":29,"b":73}' }] })
      if (key === "seven") return new Response("", { status: 503 })
    }
    const args = { a: 73, b: 29 }, fn = { name: "sum", arguments: JSON.stringify(args) }
    return Response.json(key === "two" ? { content: [{ type: "tool_use", name: fn.name, input: args }] } :
      key === "three" ? { choices: [{ message: { tool_calls: [{ function: fn }] } }] } : { output: [{ type: "function_call", ...fn }] })
  } })
  try {
    for (const d of [bin, join(home, ".ichor"), join(home, ".config/opencode")]) mkdirSync(d, { recursive: true })
    writeFileSync(join(home, ".ichor/env"), `export ICHOR_MODEL_KEY=local-fixture ANTHROPIC_BASE_URL=http://127.0.0.1:${relay.port}\n`)
    writeFileSync(join(home, ".config/opencode/opencode.json"), JSON.stringify({ provider: { cliproxy: {
      models: { three: { provider: { npm: "@ai-sdk/openai-compatible" } }, four: {} },
    } } }))
    for (const name of ["bun", "codex", "claude", "opencode"]) {
      const path = join(bin, name)
      writeFileSync(path, "#!/bin/sh\n" + (name === "bun" ? 'echo 1 >>"$HOME/count"\nexec "$TEST_BUN" "$@"\n' : "exit 55\n"))
      chmodSync(path, 0o700)
    }
    const stdin = rows.map((row, i) => `k${i} ${row}\n`).join("")
    const start = performance.now()
    const proc = Bun.spawn(["bash", "-c", ask], { cwd: home, env: { HOME: home, PATH: bin + ":/usr/bin:/bin",
      TEST_BUN: process.execPath, ICHOR_PROBE_RETRY_MS: "0" }, stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe" })
    const [exit, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()])
    const wallMs = performance.now() - start, cpuMs = Number(proc.resourceUsage()?.cpuTime.total) / 1000
    assert.equal(exit, 0)
    assert.equal(stderr, "")
    const codes = failures ? ["", "429:1201", "relay-full", "502", "no-tool-call", "no-tool-call", "503", ""] : []
    const expected = rows.map((_, i) => codes[i] ? `@silent k${i} ${codes[i]}` : `@answers k${i}`)
    assert.deepEqual(stdout.trim().split("\n").sort(), expected.sort())
    for (const row of rows) assert.equal(requests.get(row.split(" ")[1]!), failures && row === "opencode four" ? 2 : 1)
    return { launches: readFileSync(join(home, "count"), "utf8").trim().split("\n").length, peak, wallMs, cpuMs }
  } finally { relay.stop(true); rmSync(home, { recursive: true, force: true }) }
}

if (import.meta.main) {
  const { ASK } = await import("../../src/rent-answers.ts")
  for (const failures of [false, true]) {
    const { launches, peak } = await batch(ASK, 8, failures)
    console.log(`8 receipts, ${launches} Bun launches, ${peak} concurrent requests, mixed errors ${failures}.`)
    assert.equal(launches, 1)
    assert(peak > 1)
  }
}
