/** Sent to the trial machine as one Bun program. Keep all dependencies local to this function. */
export async function checkImageAgents() {
  const fs = require("node:fs") as typeof import("node:fs")
  const dir = fs.mkdtempSync(require("node:os").tmpdir() + "/ichor-image-")
  const ask = "Write a file named answer.txt that holds the sum of 17 and 20, only the number. Then say done."
  // Drain both pipes concurrently. Never send client output, exception text, headers or a credential home.
  async function tail(stream: ReadableStream<Uint8Array>) {
    let last = ""
    const reader = stream.getReader()
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return last
      last = (last + Buffer.from(value).toString()).slice(-16_384)
    }
  }
  function failure(status: number, detail: string) {
    const http = /\b(?:http(?:\/\d(?:\.\d)?)?|status(?: code)?|error|API Error)[:= ]+([45]\d\d)\b/i.exec(detail)?.[1] ??
      /\b(429|502|503|504)\s+(?:too many requests|bad gateway|service unavailable|gateway timeout)/i.exec(detail)?.[1]
    if (http === "429" || /\brate_limit_error\b/.test(detail)) {
      const value = /\bretry-after["']?[:= ]+["']?(\d+|[A-Z][a-z]{2}, \d\d [A-Z][a-z]{2} \d{4} \d\d:\d\d:\d\d GMT)\b/i.exec(detail)?.[1] ?? ""
      const seconds = /^\d+$/.test(value) ? Number(value) : Math.ceil((Date.parse(value) - Date.now()) / 1000)
      return seconds > 0 ? "HTTP 429, retry in " + Math.min(seconds, 7 * 86_400) + " s" : "HTTP 429"
    }
    if (http) return "HTTP " + http
    if (status === 124 || status === 137 || /\b(?:timed out|timeout|ETIMEDOUT)\b/i.test(detail)) return "timeout"
    return "exit " + status
  }
  async function one(name: string, cmd: string[]) {
    const cwd = dir + "/" + name, file = cwd + "/answer.txt"
    const start = performance.now()
    const result = (why?: string) => "Agent: " + name + "\t" + Math.ceil((performance.now() - start) / 1000) + " s\t" +
      (why ? "No verified answer (" + why + ")" : "ok")
    try {
      fs.mkdirSync(cwd)
      if (Bun.spawnSync(["git", "init", "-q", "."], { cwd, stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 5_000 }).exitCode !== 0)
        return result("git init failed")
      const p = Bun.spawn(["timeout", "-k", "3", "90", ...cmd], { cwd, stdin: "ignore", stdout: "pipe", stderr: "pipe" })
      const [status, out, err] = await Promise.all([p.exited, tail(p.stdout), tail(p.stderr)])
      const stat = fs.lstatSync(file, { throwIfNoEntry: false })
      const valid = stat?.isFile() && stat.size <= 4 && /^37(?:\r?\n)?$/.test(fs.readFileSync(file, "utf8"))
      if (status === 0 && valid) return result()
      const cause = failure(status, out + "\n" + err)
      return result(cause === "exit 0" ? stat ? "wrong answer.txt" : "missing answer.txt" : cause)
    } catch { return result("client failed") }
  }
  try {
    const lines = await Promise.all([
      one("Claude Code", ["claude", "-p", ask, "--model", "claude-haiku-5-5", "--permission-mode", "acceptEdits"]),
      one("Codex", ["codex", "exec", "--skip-git-repo-check", "-m", "gpt-6.3-astra", "-c", "model_reasoning_effort=medium", "-s", "workspace-write", ask]),
      one("Flash (OpenCode Go)", ["opencode", "run", "-m", "cliproxy/opencode-go/deepseek-v4.1-flash", ask]),
    ])
    console.log(lines.join("\n"))
  } finally { fs.rmSync(dir, { recursive: true, force: true }) }
}
