/**
 * Safe read-only Codex CLI Leader runner and strict model-spec guards for deploy/god-cut.ts.
 *
 * Uses `codex exec` in ephemeral, read-only sandbox mode with user config, execpolicy rules,
 * memories, subagents, web search, apps, hooks, and plugins disabled so no user MCP servers
 * or local side effects run. Never substitutes a different provider, model, or reasoning effort.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { join } from "node:path"
import { UNREACHABLE_ERROR } from "./notes.ts"

export type SupportedProvider = "claudeAgent" | "codex"

export type ParsedModel =
  | { provider: "claudeAgent"; name: string; effort?: string; raw: string }
  | { provider: "codex"; name: string; effort?: string; raw: string }

export type CodexCallResult = {
  text: string
  sessionId?: string
  rawStdout: string
  rawStderr: string
  durationMs: number
  attempts: number
}

export type CodexJsonlSummary = {
  threadId?: string
  lastMessage?: string
  errors: string[]
}

const MODEL_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/
const EFFORT_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

// Reasoning efforts accepted by Codex CLI (`codex exec --effort`) without downgrading or substituting.
export const CODEX_EFFORTS = new Set(["none", "minimal", "low", "medium", "high", "xhigh"])

// Feature flags enabled by default in codex-cli 0.180.0 that are not needed for a read-only estimate.
export const CODEX_DISABLED_FEATURES = [
  "apps",
  "hooks",
  "plugins",
  "remote_plugin",
  "multi_agent",
  "skill_mcp_dependency_install",
] as const

const CODEX_ENV_KEYS = [
  "CODEX_HOME",
  "XDG_CONFIG_HOME",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "OPENAI_ORG_ID",
  "OPENAI_PROJECT",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
] as const

export const CODEX_UNREACHABLE_ERROR = new RegExp(
  `${UNREACHABLE_ERROR.source}|invalid model|unsupported model|model.*unsupported|model.*not.*support|no access to model|unknown reasoning effort|unsupported.*effort|reasoning.*effort.*not supported`,
  "i",
)

function parseStrictModel(spec: string): { provider: string; name: string; effort?: string; raw: string } {
  if (typeof spec !== "string" || !spec || spec.trim() !== spec) {
    throw new Error(`Invalid model spec "${String(spec)}". No substitute was used.`)
  }
  const slash = spec.indexOf("/")
  if (slash <= 0 || spec.indexOf("/", slash + 1) >= 0) {
    throw new Error(`Model spec "${spec}" must be "<provider>/<model>[:<effort>]". No substitute was used.`)
  }
  const provider = spec.slice(0, slash)
  const rest = spec.slice(slash + 1)
  const colon = rest.indexOf(":")
  if (colon >= 0 && rest.indexOf(":", colon + 1) >= 0) {
    throw new Error(`Model spec "${spec}" has multiple ":" separators. No substitute was used.`)
  }
  const name = colon >= 0 ? rest.slice(0, colon) : rest
  const effort = colon >= 0 ? rest.slice(colon + 1) : undefined
  if (!name || !MODEL_NAME_RE.test(name)) {
    throw new Error(`Model spec "${spec}" has an invalid model name. No substitute was used.`)
  }
  if (effort !== undefined && (!effort || !EFFORT_NAME_RE.test(effort))) {
    throw new Error(`Model spec "${spec}" has an invalid reasoning effort. No substitute was used.`)
  }
  return { provider, name, effort, raw: spec }
}

/** God turns run directly through the Claude CLI; refuse any other provider or malformed spec. */
export function requireClaudeModel(spec: string): Extract<ParsedModel, { provider: "claudeAgent" }> {
  const m = parseStrictModel(spec)
  if (m.provider !== "claudeAgent") {
    throw new Error(`Cannot measure ${spec} with the Claude-only runner. No substitute was used.`)
  }
  return { ...m, provider: "claudeAgent" }
}

/** Leader estimates support Claude or Codex CLI; refuse unrecognized providers, names, or efforts. */
export function requireLeaderModel(spec: string): ParsedModel {
  const m = parseStrictModel(spec)
  if (m.provider === "claudeAgent") {
    return { ...m, provider: "claudeAgent" }
  }
  if (m.provider === "codex") {
    if (m.effort !== undefined && !CODEX_EFFORTS.has(m.effort)) {
      throw new Error(
        `Unsupported Codex reasoning effort "${m.effort}" in ${spec}. Allowed: ${[...CODEX_EFFORTS].join(", ")}. No substitute was used.`,
      )
    }
    return { ...m, provider: "codex" }
  }
  throw new Error(
    `Cannot measure Leader model ${spec}: only claudeAgent and codex are supported. No substitute was used.`,
  )
}

export function buildCodexExecArgs(
  model: Extract<ParsedModel, { provider: "codex" }>,
  checkoutDir: string,
  lastMessageFile: string,
): string[] {
  return [
    "exec",
    "--model", model.name,
    ...(model.effort ? ["--effort", model.effort] : []),
    "--sandbox", "read-only",
    "--ephemeral",
    "--ignore-user-config",
    "--ignore-rules",
    "--no-read-memories",
    "--no-subagents",
    "--web-search", "disabled",
    ...CODEX_DISABLED_FEATURES.flatMap(f => ["--disable", f]),
    "--skip-git-repo-check",
    "--cd", checkoutDir,
    "--color", "never",
    "--json",
    "--output-last-message", lastMessageFile,
    "-",
  ]
}

export function buildCodexEnv(realHome: string, baseEnv: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {
    PATH: baseEnv.PATH ?? "",
    HOME: realHome,
    TERM: "dumb",
  }
  for (const k of CODEX_ENV_KEYS) {
    if (baseEnv[k]) env[k] = baseEnv[k]!
  }
  return env
}

export function parseCodexJsonl(stdout: string): CodexJsonlSummary {
  let threadId: string | undefined
  let lastMessage: string | undefined
  const errors: string[] = []
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line.startsWith("{")) continue
    let event: Record<string, unknown>
    try {
      const parsed = JSON.parse(line)
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) continue
      event = parsed as Record<string, unknown>
    } catch {
      continue
    }
    const type = event.type
    if (type === "thread.started" && typeof event.thread_id === "string" && event.thread_id.trim()) {
      threadId = event.thread_id.trim()
    } else if (type === "item.completed" && event.item && typeof event.item === "object" && !Array.isArray(event.item)) {
      const item = event.item as Record<string, unknown>
      if (item.type === "agent_message" && typeof item.text === "string") {
        lastMessage = item.text
      }
    } else if (type === "error") {
      if (typeof event.message === "string" && event.message.trim()) {
        errors.push(event.message.trim())
      } else if (event.error && typeof event.error === "object" && typeof (event.error as Record<string, unknown>).message === "string") {
        const msg = String((event.error as Record<string, unknown>).message).trim()
        if (msg) errors.push(msg)
      }
    } else if (type === "turn.failed") {
      const errObj = event.error && typeof event.error === "object" ? event.error as Record<string, unknown> : undefined
      const msg = typeof errObj?.message === "string"
        ? errObj.message.trim()
        : typeof event.message === "string"
          ? event.message.trim()
          : "turn failed"
      if (msg) errors.push(msg)
    }
  }
  return { threadId, lastMessage, errors }
}

/**
 * Invokes `codex exec` once in read-only ephemeral mode against an isolated checkout directory.
 * No retries are attempted so failures stay explicit and API cost cannot silently multiply.
 */
export async function callCodex(
  prompt: string,
  modelSpec: string,
  checkoutDir: string,
  realHome: string,
  opts?: { timeoutMs?: number; codexBin?: string },
): Promise<CodexCallResult> {
  const parsed = requireLeaderModel(modelSpec)
  if (parsed.provider !== "codex") {
    throw new Error(`Cannot invoke Codex CLI for non-Codex model ${modelSpec}. No substitute was used.`)
  }
  const timeoutMs = opts?.timeoutMs ?? 300_000
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    throw new Error(`Invalid Codex timeoutMs: ${String(timeoutMs)}`)
  }
  if (!checkoutDir || !existsSync(checkoutDir) || !statSync(checkoutDir).isDirectory()) {
    throw new Error(`Codex checkout directory does not exist: ${checkoutDir}`)
  }

  const outDir = mkdtempSync("/tmp/ichor-codex-out-")
  const lastMessageFile = join(outDir, "last-message.txt")
  const started = Date.now()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    const args = buildCodexExecArgs(parsed, checkoutDir, lastMessageFile)
    const bin = opts?.codexBin ?? "codex"
    let proc: ReturnType<typeof Bun.spawn>
    try {
      proc = Bun.spawn([bin, ...args], {
        cwd: checkoutDir,
        stdin: new TextEncoder().encode(prompt),
        stdout: "pipe",
        stderr: "pipe",
        env: buildCodexEnv(realHome),
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      throw new Error(`MODEL_UNREACHABLE: ${parsed.name} (failed to start codex CLI: ${msg})`)
    }

    let timedOut = false
    timer = setTimeout(() => {
      timedOut = true
      try { proc.kill("SIGKILL") } catch {}
    }, timeoutMs)

    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout as ReadableStream).text(),
      new Response(proc.stderr as ReadableStream).text(),
      proc.exited,
    ])
    const durationMs = Date.now() - started

    if (timedOut) {
      const waited = timeoutMs < 1000 ? `${timeoutMs}ms` : `${Math.round(timeoutMs / 1000)}s`
      throw new Error(`CONNECTION_FAILED: codex exec timed out after ${waited}`)
    }

    const fileText = existsSync(lastMessageFile) ? readFileSync(lastMessageFile, "utf8") : undefined
    const summary = parseCodexJsonl(stdout)

    if (exitCode === 0 && summary.errors.length === 0) {
      const text = fileText?.trim() || summary.lastMessage?.trim() || ""
      if (text) {
        return {
          text,
          sessionId: summary.threadId,
          rawStdout: stdout,
          rawStderr: stderr,
          durationMs,
          attempts: 1,
        }
      }
    }

    const detail = [stderr, ...summary.errors, fileText ?? "", summary.lastMessage ?? "", stdout]
      .map(s => s.trim())
      .filter(Boolean)
      .join("\n")
      .slice(0, 600)
    const empty = exitCode === 0 && summary.errors.length === 0
    const err = `codex exec exit=${exitCode}${empty ? " (empty response)" : ""}${detail ? ` ${detail}` : ""}`
    if (CODEX_UNREACHABLE_ERROR.test(detail)) {
      throw new Error(`MODEL_UNREACHABLE: ${parsed.name} (${err})`)
    }
    throw new Error(`CONNECTION_FAILED: ${err}`)
  } finally {
    if (timer) clearTimeout(timer)
    rmSync(outDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}
