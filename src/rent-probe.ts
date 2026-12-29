/** All probes share one Bun process on the rental. Each route needs its own valid tool call. */
export async function probeModel(tool: string, model: string, env: NodeJS.ProcessEnv,
  request: (url: string, init: RequestInit) => Promise<Response> = fetch, now = () => performance.now()) {
  let route = tool === "claude" ? "messages" : "responses"
  if (tool === "opencode") {
    const cfg = require(env.HOME + "/.config/opencode/opencode.json").provider.cliproxy
    if (!Object.hasOwn(cfg.models, model)) return "missing"
    if ((cfg.models[model].provider?.npm ?? cfg.npm) === "@ai-sdk/openai-compatible") route = "chat/completions"
  }
  const messages = [{ role: "user", content: "Call sum with a=73 and b=29. No text." }]
  const parameters = { type: "object", properties: { a: { type: "integer" }, b: { type: "integer" } }, required: ["a", "b"] }
  const fn = { name: "sum", description: "Add two integers.", parameters }
  const body = route === "responses" ? { model, input: messages, tools: [{ type: "function", ...fn }] } :
    route === "messages" ? { model, messages, max_tokens: 512, tools: [{ name: fn.name, description: fn.description, input_schema: parameters }] } :
    { model, messages, tools: [{ type: "function", function: fn }] }
  // One 60 s exec includes loading Bun, the retry pause, response bodies and writing all results.
  const end = now() + 55_000, pause = Math.max(0, Math.min(2_500, Number(env.ICHOR_PROBE_RETRY_MS ?? 2_500)))
  for (let attempt = 0; ; attempt++) {
    const left = Math.floor(end - now())
    if (left < 1) return "timeout"
    const signal = AbortSignal.timeout(Math.min(45_000, left))
    let response: Response
    try {
      response = await request(env.ANTHROPIC_BASE_URL + "/v1/" + route, {
        method: "POST", signal, redirect: "manual", body: JSON.stringify(body),
        headers: { authorization: "Bearer " + env.ICHOR_MODEL_KEY, "content-type": "application/json",
          ...(route === "messages" && { "anthropic-version": "2023-06-01" }) },
      })
    } catch {
      if (attempt === 0 && now() + pause < end) { await Bun.sleep(pause); continue }
      return signal.aborted || now() >= end ? "timeout" : "failed"
    }
    if (!response.ok) {
      void response.body?.cancel().catch(() => {})
      if (response.status === 502 && attempt === 0 && now() + pause < end) { await Bun.sleep(pause); continue }
      if (response.status !== 429) return String(response.status)
      if (response.headers.get("x-ichor-limit") === "machine") return "relay-full"
      const header = response.headers.get("retry-after")?.trim() || ""
      const seconds = /^\d+$/.test(header) ? Number(header) : Math.ceil((Date.parse(header) - Date.now()) / 1000)
      return Number.isFinite(seconds) && seconds > 0 ? "429:" + Math.min(seconds, 7 * 86_400) : "429"
    }
    try {
      const data = await response.json() as any
      const call = route === "messages" ? data.content?.find((x: any) => x.type === "tool_use") :
        route === "responses" ? data.output?.find((x: any) => x.type === "function_call") :
        data.choices?.[0]?.message?.tool_calls?.[0]?.function
      const args = call?.input ?? JSON.parse(call?.arguments || "{}")
      return !data.error && call?.name === "sum" && args.a === 73 && args.b === 29 ? "ok" : "no-tool-call"
    } catch { return signal.aborted ? "timeout" : "failed" }
  }
}

async function runProbes() {
  const lines = (await Bun.stdin.text()).trim().split("\n")
  if (lines.length > 8) throw Error("Too many model probes.")
  await Promise.all(lines.map(async line => {
    const parts = /^(\S+) (\S+) (\S+)$/.exec(line)
    if (!parts) return
    const [, key, provider, model] = parts
    const tool = provider === "codex" ? "codex" : provider === "claudeAgent" ? "claude" : "opencode"
    const result = Bun.which(tool) ? await probeModel(tool, model!, process.env).catch(() => "failed") : "missing"
    console.log(result === "ok" ? "@answers " + key : "@silent " + key + " " + result)
  }))
}

const code = [probeModel, `await (${runProbes})()`].join("\n")
export const ASK = `. ~/.ichor/env || exit 1
# A receipt per model, either @answers $k or @silent $k followed by the reason.
exec bun --no-install --no-env-file --config=/dev/null -e '${code.replaceAll("'", "'\\''")}'`
