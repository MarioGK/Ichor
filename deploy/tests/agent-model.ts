/**
 * Which model an agent gets, and where. The chosen model does the work as long as it has not reached its limit. A machine that does not have
 * it, or has not shown it yet, is no reason for another model: then the agent starts on a server that has it.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const dir = mkdtempSync("/tmp/ichor-agent-model-"), home = join(dir, "home")
mkdirSync(join(home, ".ichor"), { recursive: true }); mkdirSync(join(home, "bin"))
const ASTRA = "codex/gpt-6.3-astra:medium", OPUS = "claudeAgent/claude-opus-5-6:high", NEON = "antigravity/gemini-4-neon"
/** What the made-up model proxy answers with. The machine really runs its questions. */
let silent = new Set<string>(), statuses = new Map<string, number>()
let retryAfter = ""
const asked: string[] = []
const away = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(r) {
  const u = new URL(r.url)
  if (u.pathname.startsWith("/v1/")) {
    const { model } = await r.json() as { model: string }; asked.push(`${u.pathname.slice(4)} ${model}`)
    if (u.pathname.endsWith("/messages") !== r.headers.has("anthropic-version")) return new Response("Wrong protocol", { status: 400 })
    if (statuses.has(model)) return new Response("{}", { status: statuses.get(model)!, headers: retryAfter ? { "retry-after": retryAfter } : {} })
    if (silent.has(model)) return new Response("{}", { status: 502 })
    if (model === "empty") return Response.json({ output: [{ type: "message", content: [{ type: "output_text", text: "ok" }] }] })
    const input = { a: 73, b: 29 }, fn = { name: "sum", arguments: JSON.stringify(input) }
    if (u.pathname.endsWith("/messages")) return Response.json({ content: [{ type: "tool_use", name: "sum", input }] })
    if (u.pathname.endsWith("/chat/completions")) return Response.json({ choices: [{ message: { tool_calls: [{ function: fn }] } }] })
    return Response.json({ output: [{ type: "function_call", ...fn }] })
  }
  const { command } = await r.json() as { command: string }
  const p = Bun.spawn(["bash", "-c", command], { stdout: "pipe", stderr: "pipe", env: { PATH: `${home}/bin:${process.env.PATH}`, HOME: home } })
  const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
  return Response.json({ exit_code: await p.exited, stdout, stderr })
} })
writeFileSync(join(home, ".ichor/env"), `export ANTHROPIC_BASE_URL=http://127.0.0.1:${away.port} ICHOR_MODEL_KEY=k PATH="${home}/bin:$PATH"\n`)
for (const t of ["codex", "claude", "opencode"]) { writeFileSync(join(home, "bin", t), "#!/bin/sh\n"); Bun.spawnSync(["chmod", "+x", join(home, "bin", t)]) }
Object.assign(process.env, { ICHOR_HOME: join(dir, "ichor"), ICHOR_TEST: "1", AGENT37_KEY: "k", AGENT37_EXEC_URL: `http://127.0.0.1:${away.port}/x` })
let code = 0
try {
  const { save, get } = await import("../../src/store.ts"), { pick, spent, clearLimits } = await import("../../src/models.ts"), { canRun } = await import("../../src/catalog.ts")
  const { place, wanting, forgetWaiting } = await import("../../src/servers.ts"), { ask, timing, wants } = await import("../../src/rent-answers.ts")
  const { SETUP } = await import("../../src/elastic.ts")
  const flash = "opencode-go/deepseek-v4.1-flash", glm = "opencode-go/glm-5.3-fast"
  mkdirSync(join(home, ".config/opencode"), { recursive: true })
  writeFileSync(join(home, ".ichor/models.json"), JSON.stringify({ data: [flash, glm, "gemini-helium-low", "empty", "gemini-4-neon", "gemini-4-neon-medium"].map(id => ({ id })) }))
  writeFileSync(join(home, "bin/node"), `#!/bin/sh\nexec "${process.execPath}" "$@"\n`, { mode: 0o755 })
  const config = SETUP.slice(SETUP.indexOf("node -e '\nconst fs"), SETUP.indexOf("up() {"))
  const configure = () => Bun.spawnSync(["bash", "-ec", config], { env: { HOME: home, PATH: `${home}/bin:${process.env.PATH}`, ANTHROPIC_BASE_URL: "https://relay.test" } }).exitCode
  need(configure() === 0, "Cannot configure OpenCode.")
  const settings = join(home, ".t3/userdata/settings.json")
  need(JSON.parse(readFileSync(settings, "utf8")).providerInstances.opencode.enabled, "OpenCode was not registered in T3.")
  const restricted = JSON.stringify({ providerInstances: { opencode: { driver: "opencode", enabled: false } }, projectSettingsOverrides: { p: { providerInstances: { opencode: { enabled: false } } } } })
  writeFileSync(settings, restricted)
  need(configure() === 0 && readFileSync(settings, "utf8") === restricted, "Setup changed provider restrictions.")
  const installed = () => readFileSync(join(home, ".config/opencode/opencode.json"), "utf8")
  const previous = installed()
  need(Object.keys(JSON.parse(previous).provider.cliproxy.models).join() === [flash, "gemini-helium-low", "gemini-4-neon", "gemini-4-neon-medium"].join(), "Flash and the Antigravity transport must be the only installed relay routes.")
  for (const invalid of ["{}", "not json", '{"data":[]}', '{"data":[{"id":"a"},{}]}']) {
    writeFileSync(join(home, ".ichor/models.json"), invalid)
    need(configure() !== 0 && installed() === previous, "Bad CLIProxy catalog replaced the working config.")
  }
  const models = { god: OPUS, leader: ASTRA, party: ASTRA, judge: ASTRA, helper: ASTRA }
  const p = save("project", { id: "p", name: "P", url: "https://example.test/p", branch: "main", rule: "any", servers: [], push: "ask", models, allowed: { judge: [OPUS], party: [NEON, `opencode/cliproxy/${glm}`, `opencode/cliproxy/${flash}`, "opencode/cliproxy/empty", "opencode/cliproxy/missing"] }, fallback: "auto" })
  save("settings", { id: "main", rent: { on: true, day_usd: 1, month_usd: 1, cpu: 4, memory_gb: 8, disk_gb: 20, idle_min: 1, delete_days: 1, use: "both" } })
  const load = () => ({ at: Date.now(), online: true, cores: 8, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
  const own = save("server", { id: "own", ssh: null, on: true, load: load() })
  save("server", { id: "far", ssh: null, on: true, load: load(), rented: { instance: "i1", state: "awake", made: Date.now(), project: "p", shop: true, from: "ichor-tools@1" } })
  const model = () => { const m = pick(p, "judge", { avoid: ["codex/gpt-6.3-astra"] }); if ("wait" in m) throw new Error(m.wait); return m.model }
  const at = (m: string, only?: string) => { const s = place(p, undefined, m, sv => (!only || sv.id === only) && canRun(sv, m), true); return "full" in s ? s.full : s.id }

  const placements = (checking: boolean) => {
    for (const quest of [undefined, "q"]) {
      const far = place(p, quest, ASTRA, s => s.id === "far" && canRun(s, ASTRA), true)
      const where = quest ?? "without a quest"
      if (checking) {
        need("full" in far && far.full === "The rented machine still checks whether the model answers there." &&
          far.cause === "room" && !("none" in far), `Still checking (${where}): ${JSON.stringify(far)}`)
      } else {
        need("full" in far && far.full === "No server that this workspace may use has that model. Choose another one in the settings." &&
          far.cause === "owner" && far.none === true, `Confirmed missing (${where}): ${JSON.stringify(far)}`)
      }
      need(!wanting().projects.includes(p.id), `Looking created demand (${where}).`)

      // Real work waits for memory. Looking again when room opens must leave that demand alone.
      save("server", { ...own, load: { ...load(), freeGb: 0 } })
      const busy = place(p, quest, ASTRA, s => canRun(s, ASTRA))
      need("full" in busy && busy.cause === "room" && wanting().projects.includes(p.id), `No memory wait (${where}).`)
      save("server", own)
      const free = place(p, quest, ASTRA, s => canRun(s, ASTRA), true)
      need("id" in free && free.id === "own", `Skipped the alternative (${where}): ${JSON.stringify(free)}`)
      need(wanting().projects.includes(p.id), `Looking cleared demand (${where}).`)
      forgetWaiting(p.id)
    }
  }

  // Nobody has asked the machine yet: the same model, at home.
  need(model() === ASTRA && !canRun("far", ASTRA) && at(ASTRA) === "own", `Not asked yet: ${model()} on ${at(ASTRA)}`)
  need(/still checks/.test(at(ASTRA, "far")), `Where only that machine may be used it is not said that it still checks: ${at(ASTRA, "far")}`)
  placements(true)
  // The machine has no Astra: the same model, at home.
  silent = new Set(["gpt-6.3-astra"]); await ask("far")
  need(model() === ASTRA && !canRun("far", ASTRA) && at(ASTRA) === "own", `Astra is missing there: ${model()} on ${at(ASTRA)}`)
  placements(false)
  need(canRun("far", OPUS) && canRun("far", NEON), `What answers is not known: ${JSON.stringify(get("server", "far")!.rented!.answers)}`)
  need(!canRun("far", `opencode/cliproxy/${glm}`) && !asked.includes(`chat/completions ${glm}`), "A removed GLM route was probed.")
  need(canRun("far", `opencode/cliproxy/${flash}`) && asked.includes(`chat/completions ${flash}`), "Flash needs chat tool calls.")
  need(!canRun("far", "opencode/cliproxy/empty") && !canRun("far", "opencode/cliproxy/missing"), "Empty or unconfigured model passed.")
  need(asked.includes("responses gemini-4-neon") && asked.includes("messages claude-opus-5-6"), `Asked in the wrong language: ${asked}`)
  const helium = "antigravity/gemini-helium:low"
  need(!canRun("far", helium) && wants("p").includes(helium), "Helium never reaches rental checks.")
  await ask("far")
  need(asked.includes("responses gemini-helium-low") && canRun("far", helium) && !canRun("far", "antigravity/gemini-helium:high"), "Helium level mismatch.")
  const medium = NEON + ":medium"
  need(!canRun("far", medium) && wants("p").includes(medium), "Base Neon incorrectly certifies Medium.")
  silent.add("gemini-4-neon-medium"); await ask("far")
  need(asked.includes("responses gemini-4-neon-medium") && !canRun("far", medium) && canRun("far", NEON), "Neon levels share availability.")
  const n = asked.length; await ask("far"); need(asked.length === n, "It asks again and again.")
  // It answers now, and the agent may go there.
  silent = new Set(); await ask("far", Date.now() + timing.againMs + 1)
  need(canRun("far", medium), "Medium was not retried.")
  need(model() === ASTRA && canRun("far", ASTRA) && at(ASTRA, "far") === "far", "What answers there does not go there.")
  // Only a limit brings the stand-in.
  spent(ASTRA); need(model() === OPUS, `At its limit: ${model()}`); clearLimits(); need(model() === ASTRA, "The stand-in stays after the limit.")
  // A model that only one quest wants is asked too.
  need(!canRun("far", "claudeAgent/claude-fable-5-2:low") && wants("p").includes("claudeAgent/claude-fable-5-2"), "A model of a single quest is never asked.")
  // HTTP 400 (excluded/invalid) and 429 (rate-limited) back off longer than transient 502, while manual retry still works after 15 s.
  statuses.set("claude-fable-5-2", 400)
  const t0 = Date.now() + timing.againMs * 2
  await ask("far", t0)
  const after400 = asked.length
  await ask("far", t0 + timing.againMs + 1)
  need(asked.length === after400, "HTTP 400 must back off beyond againMs.")
  statuses.set("claude-fable-5-2", 429)
  await ask("far", t0 + 16_000, true)
  const after429 = asked.length
  need(after429 === after400 + 1, "Manual retry must bypass 400 backoff after 15 s.")
  await ask("far", t0 + 16_000 + timing.againMs + 1)
  need(asked.length === after429, "HTTP 429 must back off beyond againMs.")
  statuses.delete("claude-fable-5-2")
  await ask("far", t0 + 16_000 + timing.limitMs + 1)
  need(canRun("far", "claudeAgent/claude-fable-5-2:low"), "Model must recover once 429 backoff expires.")
  const route = "claudeAgent/claude-fable-5-2"
  statuses.set("claude-fable-5-2", 429)
  let probeAt = t0 + 16_000 + timing.limitMs + timing.freshMs + 1
  for (retryAfter of ["66833", new Date(Date.now() + 66_833_000).toUTCString()]) {
    await ask("far", probeAt)
    const delay = (get("server", "far")!.rented!.modelRetryAt?.[route] ?? 0) - probeAt
    need(delay > 66_800_000 && delay <= 66_834_000, `Retry-After ${retryAfter} gave ${delay} ms`)
    probeAt += delay + 1
  }
  console.log("Numeric and HTTP-date Retry-After both preserved an 18-hour wait through the rental script.")
  console.log("Model and server of an agent: a machine without the model is no reason for another one, only a limit is.")
} catch (e) { console.error(e); code = 1 } finally { away.stop(true); rmSync(dir, { recursive: true, force: true }) }
process.exit(code)
