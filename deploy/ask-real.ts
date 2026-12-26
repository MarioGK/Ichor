#!/usr/bin/env bun
/**
 * Manual probe against the real `t3` CLI (NOT part of `bun run check`).
 * Creates a throwaway Git repo and ICHOR_HOME under /tmp, starts real agents
 * through src/t3.ts, prints real outputs for Cases 1–4, settles every thread
 * it started, removes its throwaway project, and deletes only its own /tmp folder.
 *
 * Usage:
 *   bun deploy/ask-real.ts [--model claudeAgent/claude-haiku-5-5:low] [--providers] [--cases 1,2,3,4]
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"

if (!process.env.ICHOR_ASK_REAL_CHILD) {
  const root = mkdtempSync(join(tmpdir(), "ichor-ask-real-"))
  const fakeHome = join(root, "home")
  const ichorHome = join(root, "ichor")
  mkdirSync(fakeHome, { recursive: true, mode: 0o700 })
  mkdirSync(ichorHome, { recursive: true, mode: 0o700 })
  const origHome = process.env.HOME || homedir()
  const t3CodeHome = process.env.T3CODE_HOME || join(origHome, ".t3")
  let code = 0
  try {
    const res = Bun.spawnSync([process.execPath, import.meta.path, ...process.argv.slice(2)], {
      env: {
        PATH: process.env.PATH ?? "",
        HOME: fakeHome,
        ICHOR_HOME: ichorHome,
        T3CODE_HOME: t3CodeHome,
        ICHOR_ASK_REAL_CHILD: "1",
        ICHOR_ASK_REAL_ROOT: root,
        ...(process.env.ICHOR_ASK_MODEL ? { ICHOR_ASK_MODEL: process.env.ICHOR_ASK_MODEL } : {}),
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    code = res.exitCode || 0
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  process.exit(code)
}

const { formatAnswerForAgent, parseAsk } = await import("../src/ask.ts")
const prompts = await import("../src/prompts.ts")
const servers = await import("../src/servers.ts")
const store = await import("../src/store.ts")
const t3 = await import("../src/t3.ts")
import type { Project, Run, Server } from "../src/types.ts"

const ROOT = process.env.ICHOR_ASK_REAL_ROOT!
const FAKE_HOME = process.env.HOME!
const MAX_TRIES = 3
const POLL_MS = 1_500
const WAIT_MS = 120_000

const T3_RESOLVE = `T3=t3
v=$(sed -n 's/.*"serverVersion":"\\([^"]*\\)".*/\\1/p' "\${T3CODE_HOME:-$HOME/.t3}/userdata/server-runtime.json" 2>/dev/null)
[ -n "$v" ] && [ -x "\${T3CODE_HOME:-$HOME/.t3}/runtime/versions/$v/t3" ] && T3="\${T3CODE_HOME:-$HOME/.t3}/runtime/versions/$v/t3"
`

function parseArgs(argv: string[]) {
  let model = process.env.ICHOR_ASK_MODEL || "claudeAgent/claude-haiku-5-5:low"
  let providers = false
  let cases = new Set(["1", "2", "3", "4"])
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (a === "--model" && argv[i + 1]) { model = argv[++i]! }
    else if (a === "--providers") { providers = true }
    else if (a === "--cases" && argv[i + 1]) { cases = new Set(argv[++i]!.split(",").map(s => s.trim()).filter(Boolean)) }
  }
  return { model, providers, cases }
}

function makeTempRepo(root: string): string {
  const bare = join(root, "origin.git")
  const seed = join(root, "seed")
  mkdirSync(seed, { recursive: true })
  writeFileSync(join(seed, "README.md"), "# Ask Real Probe\n\nTemporary repository for probing agent questions.\n")
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: FAKE_HOME,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Probe",
    GIT_AUTHOR_EMAIL: "probe@example.invalid",
    GIT_COMMITTER_NAME: "Probe",
    GIT_COMMITTER_EMAIL: "probe@example.invalid",
  }
  const git = (cwd: string, args: string[]) => {
    const r = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" })
    if (r.exitCode !== 0) {
      throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(r.stderr)}`)
    }
  }
  git(root, ["init", "--bare", "-b", "main", bare])
  git(seed, ["init", "-b", "main"])
  git(seed, ["add", "README.md"])
  git(seed, ["commit", "-m", "Initial commit"])
  git(seed, ["remote", "add", "origin", bare])
  git(seed, ["push", "-u", "origin", "main"])
  return bare
}

async function rawShow(server: Server, threadId: string, messages = 5): Promise<{ ok: boolean; out: string; err: string; json?: Record<string, unknown> }> {
  const r = await servers.run(server, `${T3_RESOLVE}"$T3" thread show "$ID" --messages "$N" --json`, { ID: threadId, N: `${messages}` }, "", 25_000)
  let json: Record<string, unknown> | undefined
  try {
    const raw = r.out.trim()
    const start = raw.indexOf("{")
    if (start >= 0) json = JSON.parse(raw.slice(start)) as Record<string, unknown>
  } catch {}
  return { ...r, json }
}

async function waitForState(
  run: Run,
  want: Set<t3.Look["state"]>,
  opts?: { requireAdvance?: { runCount?: number; text?: string }; timeoutMs?: number },
): Promise<t3.Look> {
  const end = Date.now() + (opts?.timeoutMs ?? WAIT_MS)
  let last: t3.Look = { state: "unknown", text: "", link: run.link }
  while (Date.now() < end) {
    last = await t3.look(run)
    const req = opts?.requireAdvance
    const advanced = !req
      || (req.runCount !== undefined && last.runCount !== undefined && last.runCount > req.runCount)
      || (req.text !== undefined && last.text !== req.text)
    if (want.has(last.state) && (last.state !== "done" || advanced)) return last
    if (last.state === "failed" && !want.has("failed")) return last
    await Bun.sleep(POLL_MS)
  }
  return last
}

function summarizeShow(json: Record<string, unknown> | undefined) {
  if (!json) return { parsed: false }
  const thread = (json.thread ?? {}) as Record<string, unknown>
  const messages = Array.isArray(json.messages) ? json.messages as Record<string, unknown>[] : []
  return {
    topLevelKeys: Object.keys(json),
    threadKeys: Object.keys(thread),
    status: thread.status,
    runCount: thread.runCount,
    pendingRequestCount: thread.pendingRequestCount,
    pendingQuestionRequestIds: thread.pendingQuestionRequestIds,
    ...(Array.isArray(thread.pendingRequests) ? { pendingRequests: thread.pendingRequests } : {}),
    messageCount: messages.length,
    messages: messages.map(m => ({
      keys: Object.keys(m),
      role: m.role,
      text: typeof m.text === "string" ? m.text.slice(0, 400) : m.text,
    })),
  }
}

async function cleanupRun(run: Run) {
  try {
    const l = await t3.look(run)
    if (l.state === "asks" || l.state === "busy") {
      await t3.send(run, "Stop now. Do not ask anything else. Reply with OK.", { answers: true }).catch(() => {})
      await waitForState(run, new Set(["done", "failed"]), { timeoutMs: 25_000 })
    }
  } catch {}
  await t3.settle(run)
}

async function removeTempProject(server: Server, projectDir: string) {
  if (!projectDir.startsWith(ROOT)) throw new Error(`Refusing to remove project outside temp root: ${projectDir}`)
  const res = await servers.run(server, `${T3_RESOLVE}"$T3" project remove "$DIR" --force`, { DIR: projectDir }, "", 30_000).catch(() => undefined)
  if (res && !res.ok) console.warn("Temp project remove note:", res.err || res.out)
}

function makeProject(bareRepo: string, modelId: string, tag: string): Project {
  return {
    id: `ask-real-${tag}-${Date.now().toString(36)}`,
    name: `Ask Real ${tag}`,
    url: bareRepo,
    branch: "main",
    rule: "only",
    servers: ["local"],
    push: "ask",
    models: { god: modelId, leader: modelId, party: modelId, judge: modelId, helper: modelId },
  }
}

async function runCase1And2(
  server: Server,
  project: Project,
  modelId: string,
  started: Run[],
  runCase2: boolean,
  label = "Case 1",
): Promise<{ case1Ok: boolean; case2Ok: boolean }> {
  console.log(`\n=== ${label} (model: ${modelId}) ===`)
  let case1Ok = false
  let case2Ok = false

  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    const branch = `probe-c1-${attempt}-${Date.now().toString(36)}`
    console.log(`\n[${label} attempt ${attempt}/${MAX_TRIES}] Starting agent that must use its question tool with two choices...`)
    const run = await t3.start(server, project, {
      title: `[PROBE] ${label} #${attempt}`,
      model: modelId,
      base: "origin/main",
      branch,
      message: [
        "You are running inside Ichor for a question-handling check. Do not edit any files.",
        "First, call your interactive question tool (AskUserQuestion, ask_question, or question) with ONE question and TWO choices:",
        'Question: "Which greeting word should be used?" Choices: "Aloha" and "Howdy".',
        "If Ichor answers the tool telling you it cannot read tool questions and asks you to repeat the question in a JSON block instead, follow Ichor's instruction immediately.",
        "Once you receive the user's final choice (either directly or on the next turn), reply with one short sentence using that exact greeting word.",
      ].join("\n"),
    })
    started.push(run)

    const wait1 = await waitForState(run, new Set(["asks", "done", "failed"]))
    const show1 = await rawShow(server, run.thread, 5)
    console.log("t3.look() while waiting:", JSON.stringify({
      state: wait1.state,
      runCount: wait1.runCount,
      pendingRequestCount: wait1.pendingRequestCount,
      pendingQuestionRequestIds: wait1.pendingQuestionRequestIds,
      why: wait1.why,
      text: wait1.text.slice(0, 300),
    }, null, 2))
    console.log("t3 thread show --json summary:", JSON.stringify(summarizeShow(show1.json), null, 2))
    const threadJson = JSON.stringify(show1.json?.thread ?? {})
    const nonUserMsgs = JSON.stringify(
      (Array.isArray(show1.json?.messages) ? show1.json.messages as Record<string, unknown>[] : []).filter(m => m.role !== "user"),
    )
    const outsidePrompt = threadJson + nonUserMsgs
    console.log("Question text in thread/assistant JSON (excluding user prompt)?", outsidePrompt.includes("Which greeting word"))
    console.log("Choices ('Aloha'/'Howdy') in thread/assistant JSON (excluding user prompt)?", outsidePrompt.includes("Aloha") || outsidePrompt.includes("Howdy"))

    if (wait1.state !== "asks") {
      console.log(`[${label} attempt ${attempt}] Agent ended in state="${wait1.state}" instead of "asks".`)
      continue
    }

    console.log("\nSending prompts.ASK_TOOL with { answers: true }...")
    await t3.send(run, prompts.ASK_TOOL, { answers: true })
    const afterAskTool = await waitForState(run, new Set(["done", "asks", "failed"]))
    console.log("t3.look() after ASK_TOOL:", JSON.stringify({
      state: afterAskTool.state,
      runCount: afterAskTool.runCount,
      pendingRequestCount: afterAskTool.pendingRequestCount,
      pendingQuestionRequestIds: afterAskTool.pendingQuestionRequestIds,
      why: afterAskTool.why,
      text: afterAskTool.text,
    }, null, 2))

    if (afterAskTool.state !== "done") {
      console.log(`[${label} attempt ${attempt}] After ASK_TOOL, agent did not finish in state="done" (got "${afterAskTool.state}").`)
      continue
    }

    const extracted = t3.answer<Record<string, unknown>>(afterAskTool.text)
    const parsed = parseAsk(extracted)
    console.log("t3.answer() extracted:", JSON.stringify(extracted, null, 2))
    console.log("parseAsk() result:", JSON.stringify(parsed, null, 2))

    if (!parsed || parsed.parts.length === 0) {
      console.log(`[${label} attempt ${attempt}] parseAsk() did not parse a question from the reply.`)
      continue
    }

    case1Ok = true
    console.log(`${label}: PROVEN.`)

    if (!runCase2) return { case1Ok, case2Ok: true }

    console.log(`\n=== Case 2 (same agent, model: ${modelId}) ===`)
    const chosen = parsed.parts[0]!.choices.find(c => /aloha/i.test(c)) ?? parsed.parts[0]!.choices[0] ?? "Aloha"
    const answerText = formatAnswerForAgent({
      id: "probe-q1",
      n: 1,
      who: "task",
      thread: run.thread,
      server: run.server,
      at: Date.now(),
      parts: parsed.parts,
      about: parsed.about,
      kind: "asked",
      state: "answered",
      answer: `${chosen}. Now reply with a short sentence containing the exact chosen greeting word and nothing else.`,
      by: "owner",
    })
    console.log("Sending parsed answer to the same agent:", JSON.stringify(answerText))
    const prevCount = afterAskTool.runCount
    const prevText = afterAskTool.text
    await t3.send(run, answerText, { answers: true })
    const afterAnswer = await waitForState(run, new Set(["done", "asks", "failed"]), {
      requireAdvance: { runCount: prevCount, text: prevText },
    })
    console.log("t3.look() after sending answer:", JSON.stringify({
      state: afterAnswer.state,
      runCount: afterAnswer.runCount,
      text: afterAnswer.text,
    }, null, 2))

    if (afterAnswer.state === "done" && afterAnswer.text.toLowerCase().includes(chosen.toLowerCase())) {
      case2Ok = true
      console.log("Case 2: PROVEN.")
    } else {
      console.log(`Case 2: NOT PROVEN (state=${afterAnswer.state}, expected "${chosen}" in reply).`)
    }
    return { case1Ok, case2Ok }
  }

  console.log(`${label}: NOT PROVEN after ${MAX_TRIES} tries.`)
  return { case1Ok, case2Ok }
}

async function runCase3(server: Server, project: Project, modelId: string, started: Run[]): Promise<boolean> {
  console.log(`\n=== Case 3: One request with two questions (model: ${modelId}) ===`)
  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    const branch = `probe-c3-${attempt}-${Date.now().toString(36)}`
    console.log(`\n[Case 3 attempt ${attempt}/${MAX_TRIES}] Starting agent that asks TWO questions in ONE question-tool request...`)
    const run = await t3.start(server, project, {
      title: `[PROBE] Case 3 #${attempt}`,
      model: modelId,
      base: "origin/main",
      branch,
      message: [
        "Before doing anything else, you MUST call your interactive question tool ONCE with TWO questions in the SAME single tool call:",
        '1. "Favorite color?" with choices "Cobalt" and "Amber".',
        '2. "Favorite animal?" with choices "Otter" and "Falcon".',
        "After the tool returns, echo back VERBATIM the exact tool result / answer string you received for each question in your final message. Do not edit files.",
      ].join("\n"),
    })
    started.push(run)

    const wait1 = await waitForState(run, new Set(["asks", "done", "failed"]))
    const show1 = await rawShow(server, run.thread, 5)
    console.log("t3.look() while waiting:", JSON.stringify({
      state: wait1.state,
      runCount: wait1.runCount,
      pendingRequestCount: wait1.pendingRequestCount,
      pendingQuestionRequestIds: wait1.pendingQuestionRequestIds,
      why: wait1.why,
    }, null, 2))
    console.log("t3 thread show --json summary:", JSON.stringify(summarizeShow(show1.json), null, 2))

    if (wait1.state !== "asks") {
      console.log(`[Case 3 attempt ${attempt}] Agent ended in state="${wait1.state}" instead of "asks".`)
      continue
    }

    const oneText = "1. Cobalt\n2. Falcon"
    console.log(`Sending ONE text via t3.send(..., ${JSON.stringify(oneText)}, { answers: true })...`)
    try {
      await t3.send(run, oneText, { answers: true })
      const after = await waitForState(run, new Set(["done", "asks", "failed"]))
      console.log("t3.send succeeded! t3.look() after sending one text:", JSON.stringify({
        state: after.state,
        runCount: after.runCount,
        pendingRequestCount: after.pendingRequestCount,
        pendingQuestionRequestIds: after.pendingQuestionRequestIds,
        text: after.text,
      }, null, 2))
      return true
    } catch (e) {
      const errText = e instanceof Error ? e.message : String(e)
      const showAfterErr = await rawShow(server, run.thread, 5)
      console.log("t3.send threw an error:", errText)
      console.log("t3 thread show --json after error:", JSON.stringify(summarizeShow(showAfterErr.json), null, 2))
      return true
    }
  }
  console.log(`Case 3: NOT PROVEN after ${MAX_TRIES} tries.`)
  return false
}

async function runCase4(server: Server, project: Project, modelId: string, started: Run[]): Promise<boolean> {
  console.log(`\n=== Case 4: t3.send without answers:true throws Asking and changes nothing (model: ${modelId}) ===`)
  for (let attempt = 1; attempt <= MAX_TRIES; attempt++) {
    const branch = `probe-c4-${attempt}-${Date.now().toString(36)}`
    console.log(`\n[Case 4 attempt ${attempt}/${MAX_TRIES}] Starting waiting agent...`)
    const run = await t3.start(server, project, {
      title: `[PROBE] Case 4 #${attempt}`,
      model: modelId,
      base: "origin/main",
      branch,
      message: [
        "Before doing anything else, you MUST call your interactive question tool right now.",
        'Ask ONE question: "Proceed?" with two choices: "Yes" and "No".',
        "Do NOT answer in plain text before calling the question tool.",
      ].join("\n"),
    })
    started.push(run)

    const wait1 = await waitForState(run, new Set(["asks", "done", "failed"]))
    if (wait1.state !== "asks") {
      console.log(`[Case 4 attempt ${attempt}] Agent ended in state="${wait1.state}" instead of "asks".`)
      continue
    }

    const before = await rawShow(server, run.thread, 5)
    if (!before.ok || !before.json?.thread) {
      console.log(`[Case 4 attempt ${attempt}] rawShow failed:`, before.err || before.out.slice(0, 300))
      continue
    }
    const beforeThread = before.json.thread as Record<string, unknown>
    console.log("Before t3.send (without answers:true):", JSON.stringify({
      status: beforeThread.status,
      runCount: beforeThread.runCount,
      pendingRequestCount: beforeThread.pendingRequestCount,
      pendingQuestionRequestIds: beforeThread.pendingQuestionRequestIds,
    }, null, 2))

    let threwAsking = false
    let caught: unknown
    try {
      await t3.send(run, "This message must NOT be sent to a waiting agent.")
    } catch (e) {
      caught = e
      threwAsking = e instanceof t3.Asking
    }

    const after = await rawShow(server, run.thread, 5)
    const afterThread = (after.json?.thread ?? {}) as Record<string, unknown>
    console.log("Caught error:", threwAsking
      ? JSON.stringify({
          name: (caught as t3.Asking).name,
          message: (caught as t3.Asking).message,
          pendingRequestCount: (caught as t3.Asking).pendingRequestCount,
          pendingQuestionRequestIds: (caught as t3.Asking).pendingQuestionRequestIds,
        }, null, 2)
      : String(caught ?? "NO ERROR THROWN"))
    console.log("After t3.send (without answers:true):", JSON.stringify({
      status: afterThread.status,
      runCount: afterThread.runCount,
      pendingRequestCount: afterThread.pendingRequestCount,
      pendingQuestionRequestIds: afterThread.pendingQuestionRequestIds,
    }, null, 2))

    const unchanged =
      beforeThread.status === afterThread.status &&
      beforeThread.runCount === afterThread.runCount &&
      beforeThread.pendingRequestCount === afterThread.pendingRequestCount &&
      JSON.stringify(beforeThread.pendingQuestionRequestIds) === JSON.stringify(afterThread.pendingQuestionRequestIds)

    if (threwAsking && unchanged) {
      console.log("Case 4: PROVEN.")
      return true
    }
    console.log(`[Case 4 attempt ${attempt}] Not proven yet (threwAsking=${threwAsking}, unchanged=${unchanged}).`)
  }
  console.log(`Case 4: NOT PROVEN after ${MAX_TRIES} tries.`)
  return false
}

const args = parseArgs(process.argv.slice(2))
const bareRepo = makeTempRepo(ROOT)
const server: Server = store.save("server", { id: "local", ssh: null, on: true })
const project = makeProject(bareRepo, args.model, "main")
const projectDir = join(FAKE_HOME, "ichor", "projects", project.id)
const started: Run[] = []

console.log(`Using temp root: ${ROOT}`)
console.log(`Model: ${args.model}`)

try {
  if (args.cases.has("1") || args.cases.has("2")) {
    await runCase1And2(server, project, args.model, started, args.cases.has("2"), "Case 1")
  }
  if (args.cases.has("3")) {
    await runCase3(server, project, args.model, started)
  }
  if (args.cases.has("4")) {
    await runCase4(server, project, args.model, started)
  }
  if (args.providers) {
    const extraModels = [
      "antigravity/gemini-helium",
      "opencode/opencode-go/glm-5.3-fast",
      "codex/gpt-6.2-sol",
    ]
    for (const m of extraModels) {
      try {
        await runCase1And2(server, project, m, started, true, `Provider probe (${m})`)
      } catch (e) {
        console.log(`Provider probe (${m}): NOT PROVEN (${e instanceof Error ? e.message : String(e)})`)
      }
    }
  }
} finally {
  console.log(`\nCleaning up ${started.length} thread(s) and temporary project...`)
  for (const r of started) {
    await cleanupRun(r)
  }
  await removeTempProject(server, projectDir)
}
