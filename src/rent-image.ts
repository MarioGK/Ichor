/**
 * The image of a rented machine, deploy/rent/Dockerfile: every tool of our own servers in the same versions. Ichor builds it by itself at
 * Agent 37 (which costs nothing), at most once a day, when a tool on our servers or the packages of a project have changed. A new image is
 * used only after a real machine from it has passed its test. Until then, and when it fails, the last good one stays.
 * No key goes into it. What Ichor sends is the recipe and the lists of packages of the projects, no code.
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import * as a37 from "./agent37.ts"
import { worker } from "./server-role.ts"
import { run } from "./servers.ts"
import { all, get, save } from "./store.ts"
import type { RentImage, Tool } from "./types.ts"

const NAME = process.env.ICHOR_RENT_IMAGE || "ichor-tools"
const text = (file: string) => readFileSync(new URL(`../deploy/rent/${file}`, import.meta.url), "utf8")
export const timing = { lookMs: 60 * 60_000, dayMs: 24 * 60 * 60_000, againMs: 3 * 60 * 60_000, /** When the recipe itself has changed. */ recipeMs: 20 * 60_000, pollMs: 15_000, longMs: 60 * 60_000, /** After something went wrong. */ restMs: 2 * 60_000, /** After a memory-limit refusal. */ limitRestMs: 15 * 60_000 }

const ARG = /^ARG\s+((?:[^\n]*\\\r?\n)*[^\n]*)/gm
const PIN = /\b([A-Z][A-Z0-9]+)=([\w.-]+)(?=\s|$)/g
const VERSION = /^\d+\.\d+\.\d+[\w.-]*$/
/** Only the versions that stand in ARG lines, never an ENV or a script assignment. */
const argText = (from: string) => [...from.matchAll(ARG)].map(m => m[1]!).join(" ")
let known: Record<string, string> | undefined
/** The versions as they stand in the recipe. */
export const pins = () => known ??= Object.fromEntries([...argText(text("Dockerfile")).matchAll(PIN)].map(m => [m[1]!, m[2]!]))
/** What a machine without the image fetches: fixed versions, so that something new at npm in this very minute breaks nothing. */
export function npmTools(bun = pins().BUN) {
  const v = pins()
  if (![v.T3, v.CLAUDE, v.CODEX, v.OPENCODE, bun].every(n => n && VERSION.test(n))) throw new Error("Missing or invalid Agent 37 tool versions.")
  return `t3@${v.T3} @anthropic-ai/claude-code@${v.CLAUDE} @openai/codex@${v.CODEX} @opencode/cli@${v.OPENCODE} bun@${bun}`
}

/** Send one reviewed script on create, wake and image trial, including to machines made before the manifest existed. */
export function bootstrap(bun: string) {
  const source = text("bootstrap.sh")
  if (source.split("@NPM_TOOLS@").length !== 2) throw new Error("Invalid Agent 37 tool placeholder.")
  return source.replace("@NPM_TOOLS@", npmTools(bun))
}

/** The recipe with the versions that our own server has now. What it does not have stays as it is. */
export const recipe = (now: Record<string, string>, from = text("Dockerfile")) => from.replace(ARG, block => block.replace(PIN, (all_, name: string) => {
  const next = now[name]
  return next && VERSION.test(next) ? `${name}=${next}` : all_
}))

/** On an own server: which versions it has, and all lists of packages in one archive. The recipe comes in with the second run. */
const VERSIONS = `v() { timeout 15 "$1" --version 2>/dev/null </dev/null | grep -oE '[0-9]+(\\.[0-9]+)+[-.0-9a-z]*' | head -1; }
for x in T3:t3 CLAUDE:claude CODEX:codex OPENCODE:opencode GH:gh BUN:bun; do n=$(v "\${x#*:}"); [ -z "$n" ] || echo "@v \${x%%:*} $n"; done`
const PACK = `set -e
w=$(mktemp -d); trap 'rm -rf "$w"' EXIT; mkdir "$w/raw" "$w/out" "$w/out/seed"; cat > "$w/in"
sed '/^@seed.sh$/,$d' "$w/in" > "$w/out/Dockerfile"; sed '1,/^@seed.sh$/d' "$w/in" > "$w/seed.sh"
for x in $IDS; do id=\${x%%:*}; d="$HOME/ichor/projects/$id"; [ -d "$d/.git" ] || continue; mkdir "$w/raw/$id"
  git -C "$d" archive "origin/\${x#*:}" 2>/dev/null | tar x -C "$w/raw/$id" 2>/dev/null || true; bash "$w/seed.sh" "$w/raw/$id" "$w/out/seed/$id"; done
# The same lists give the same mark, whatever the times of the files are.
echo "@mark $(cd "$w/out" && find . -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum | cut -c1-24)"
echo "@tgz $(tar cz -C "$w/out" Dockerfile seed | base64 -w0)"`

const id = (k: a37.KeyId) => k ?? "shared"
export const imageOf = (k: a37.KeyId): RentImage => get("settings", "main")?.rent_images?.[id(k)] ?? {}
function keep(k: a37.KeyId, change: Partial<RentImage>) {
  const s = get("settings", "main")
  if (!s) return
  const next = { ...imageOf(k), ...change }
  for (const x of Object.keys(next) as (keyof RentImage)[]) if (next[x] === undefined) delete next[x]
  save("settings", { ...s, rent_images: { ...s.rent_images, [id(k)]: next } })
}
/** What a machine starts from while there is no image. */
export const PLAIN = "agent37-base"
/** From what a new machine starts. */
export const template = (k: a37.KeyId) => imageOf(k).use ?? PLAIN

/** The lines of deploy/rent/test.sh and AGENTS: name, version, and "ok" or what is wrong. */
export const readTools = (out: string): Tool[] => out.split("\n").map(l => l.split("\t")).filter(c => c.length === 3 && c[0] && c[2]).map(([name, version, how]) => ({ name: name!, ...(version && { version }), ...(how !== "ok" && { why: how!.slice(0, 160) }) }))
/** Each kind of agent does a small task for real, through the relay. OpenCode Go uses the Flash route. */
const AGENTS = `
. ~/.ichor/env
bun - <<'JS'
const fs = require("fs"), home = process.env.HOME
try {
  const proxy = require(home + "/.config/opencode/opencode.json").provider.cliproxy
  const ids = require(home + "/.ichor/models.json").data.map(m => m.id).filter(id => id === "opencode-go/deepseek-v4.1-flash" || id.startsWith("gemini-"))
  const base = process.env.ANTHROPIC_BASE_URL + "/v1"
  const codex = fs.readFileSync(home + "/.codex/config.toml", "utf8")
  const settings = require((process.env.T3CODE_HOME || home + "/.t3") + "/userdata/settings.json")
  const opencode = settings.providerInstances?.opencode
  const ok = opencode?.driver === "opencode" && opencode.enabled === true && opencode.config?.enabled !== false &&
    process.env.ICHOR_MODEL_KEY && process.env.ANTHROPIC_AUTH_TOKEN && ids.length &&
    ids.every(id => Object.hasOwn(proxy.models, id)) && proxy.options.baseURL === base &&
    proxy.options.apiKey === "{env:ICHOR_MODEL_KEY}" && codex.includes("base_url = " + JSON.stringify(base)) &&
    codex.includes('env_key = "ICHOR_MODEL_KEY"')
  console.log("CLIProxy\\t" + ids.length + " models\\t" + (ok ? "ok" : "Agent relay settings incomplete"))
} catch { console.log("CLIProxy\\t\\tCannot read the agent relay settings") }
JS
w=$(mktemp -d) || exit 1; cd "$w" || exit 1
ask="Write a file named answer.txt that holds the sum of 17 and 20, only the number. Then say done."
a() { local name=$1 s=$(date +%s); shift; mkdir "$w/$name"; cd "$w/$name"; git init -q .; timeout -k 3 90 "$@" >/dev/null 2>&1 </dev/null
  local status=$?
  if [ "$status" = 0 ] && [ -f answer.txt ] && [ "$(cat answer.txt)" = 37 ]; then printf 'Agent: %s\\t%s s\\tok\\n' "$name" "$(( $(date +%s) - s ))"; else printf 'Agent: %s\\t\\tNo verified answer (exit %s)\\n' "$name" "$status"; fi; }
( a "Claude Code" claude -p "$ask" --model claude-haiku-5-5 --permission-mode acceptEdits ) >1 & ( a Codex codex exec --skip-git-repo-check -m gpt-6.3-astra -c model_reasoning_effort=medium -s workspace-write "$ask" ) >4 & ( a "Flash (OpenCode Go)" opencode run -m cliproxy/opencode-go/deepseek-v4.1-flash "$ask" ) >2 & wait
cat 1 4 2; rm -rf "$w"`
export const testScript = () => `(\nunset ICHOR_MODEL_KEY ANTHROPIC_AUTH_TOKEN\n${text("test.sh")}\n)\n${AGENTS}`
/** Since 26 December 2026 nearly all work is done by Codex, so an image without it is of no use. */
const MUST = "Agent: Codex"
const required = ["T3 Code", "Claude Code", "OpenCode", "Codex", "Git", "Node", "Bun", "Browser (Chromium)", "Browser (WebKit)", "Picture of a page", "Font", "CLIProxy", MUST]
/** What must work before an image is used. Another model that is away for a while does not make the image bad. */
export const passes = (t: Tool[]) => new Set(t.map(x => x.name)).size > 30 && t.every(x => !x.why || (x.name.startsWith("Agent: ") && x.name !== MUST)) && required.every(name => t.some(x => x.name === name))

/** Something that is no agent failed or is missing. */
const broken = (t: Tool[]) => t.length > 0 && (t.some(x => x.why && !x.name.startsWith("Agent: ")) || required.some(name => name !== MUST && !t.some(x => x.name === name)))

let working = false
const looked = new Map<string, number>(), lastError = new Map<string, string>()
const isMemoryLimit = (msg: string) => /GB of memory awake at once|GB are awake already/i.test(msg)
/** Everything that decides whether the image and its test are still the ones we tried. */
const recipeMark = () => createHash("sha256").update(text("Dockerfile")).update("\0").update(text("seed.sh")).update("\0").update(text("bootstrap.sh")).update("\0").update(testScript()).digest("hex").slice(0, 24)
/** One look, for each account. `trial` starts a machine from this image, tests it and gives it back. */
export function imageTick(now: number, keys: a37.KeyId[], trial: (k: a37.KeyId, template: string) => Promise<Tool[]>) {
  if (working) return
  const mine = recipeMark()
  for (const k of keys) {
    const x = imageOf(k), wait = x.building ? timing.pollMs : x.use ? (x.recipe !== mine ? timing.recipeMs : timing.lookMs) : 60_000
    if (now - (looked.get(id(k)) ?? 0) < wait) continue
    looked.set(id(k), now)
    working = true
    void one(k, x, now, trial, mine).then(() => {
      lastError.delete(id(k))
    }).catch(e => {
      const msg = e instanceof Error ? e.message : String(e)
      const limited = isMemoryLimit(msg)
      if (!limited || lastError.get(id(k)) !== msg) console.error("Agent 37: the image:", msg)
      lastError.set(id(k), msg)
      const delay = limited ? timing.limitRestMs : timing.restMs
      looked.set(id(k), now + Math.max(0, delay - wait))
    }).finally(() => { working = false })
    return
  }
}
async function one(k: a37.KeyId, x: RentImage, now: number, trial: (k: a37.KeyId, template: string) => Promise<Tool[]>, mine: string) {
  const why = (tools: Tool[]) => `Its test failed: ${tools.filter(t => t.why).map(t => `${t.name} ${t.why}`).join(", ").slice(0, 300) || "it said nothing"}`
  if (x.building) {
    const { mark, id: build, at } = x.building
    const stop = (why: string) => keep(k, { building: undefined, bad: { at: now, mark, why } })
    const b = await a37.buildState(k, build).catch(e => {
      if (now - at > timing.longMs) stop("The image build could not be confirmed in time.")
      throw e
    })
    if (b?.id === build && b.status === "failed") return stop("Agent 37 could not build the image.")
    // In particular, a succeeded response without a usable revision must not keep this account polling forever.
    if (b?.id !== build || b.status !== "succeeded" || b.template?.name !== NAME ||
        !Number.isSafeInteger(b.template.revision) || b.template.revision < 1) {
      if (now - at > timing.longMs) stop("Agent 37 did not confirm the image and revision in time.")
      return
    }
    const use = `${b.template.name}@${b.template.revision}`
    let tools: Tool[]
    // A machine that did not come at all says nothing about the image. It is tried again at the next look.
    try { tools = await trial(k, use) } catch (e) { if (now - x.building.at > 6 * timing.longMs) keep(k, { building: undefined, bad: { at: now, mark, why: `It could not be tested: ${e instanceof Error ? e.message : e}` } }); throw e }
    if (!passes(tools)) return keep(k, { building: undefined, bad: { at: now, mark, why: why(tools) } })
    return keep(k, { use, mark, at: now, tested: now, tools, building: undefined, bad: undefined })
  }
  // Every day the one in use shows that it still works. An agent that did not do its task there is tried again sooner.
  if (x.use && now - (x.tested ?? 0) > (x.tools?.some(t => t.why) ? timing.againMs : timing.dayMs)) {
    const tools = await trial(k, x.use)
    // A command that was cut off says nothing about the image and replaces no result.
    if (!tools.length) throw new Error("the daily test said nothing.")
    // An agent can fail for its provider. A tool that is broken twice is the image itself.
    if (x.mark && broken(tools) && broken(x.tools ?? [])) return keep(k, { tested: now, tools, use: undefined, mark: undefined, bad: { at: now, mark: x.mark, why: why(tools) } })
    return keep(k, { tested: now, tools })
  }
  if (x.tried && now - x.tried < (x.recipe !== mine ? timing.recipeMs : x.use ? timing.dayMs : timing.againMs)) return
  const own = all("server").filter(s => s.on && !s.rented && worker(s) && s.load?.online).sort((a, b) => (a.load?.load1 ?? 0) / (a.load?.cores ?? 1) - (b.load?.load1 ?? 0) / (b.load?.cores ?? 1))[0]
  // Right after a start nothing is measured yet. It looks again soon and not in an hour, or a day with many releases would never have a new image.
  if (!own) return void looked.set(id(k), now - timing.lookMs + timing.pollMs)
  const v = await run(own, VERSIONS, {}, "", 90_000), have = Object.fromEntries([...v.out.matchAll(/^@v (\w+) ([\w.-]+)$/gm)].map(m => [m[1]!, m[2]!]))
  const ids = all("project").filter(p => !p.archived && /^[\w./-]+$/.test(p.branch)).map(p => `${p.id}:${p.branch}`).sort().join(" ")
  const r = await run(own, PACK, { IDS: ids }, `${recipe(have)}\n@seed.sh\n${text("seed.sh")}`, 120_000), mark = /^@mark (\w+)$/m.exec(r.out)?.[1], tgz = /^@tgz (\S+)$/m.exec(r.out)?.[1]
  if (!r.ok || !mark || !tgz) throw new Error(`its parts could not be brought together on ${own.id}. ${r.err}`)
  if (mark === x.mark || mark === x.bad?.mark) {
    // A changed test must run on the image already in use before it stays trusted.
    if (mark === x.mark && x.use && x.recipe !== mine) {
      const tools = await trial(k, x.use)
      if (!passes(tools)) return keep(k, { tried: now, recipe: mine, use: undefined, mark: undefined, bad: { at: now, mark, why: why(tools) } })
      return keep(k, { tried: now, recipe: mine, tested: now, tools, ...(x.bad?.mark === mark ? { bad: undefined } : {}) })
    }
    return x.recipe === mine ? undefined : keep(k, { recipe: mine })
  }
  keep(k, { tried: now, recipe: mine })
  keep(k, { building: { id: await a37.build(k, NAME, Buffer.from(tgz, "base64"), `Tools for rented machines, made by Ichor. ${createHash("sha256").update(mark).digest("hex").slice(0, 8)}`), mark, at: now } })
}
