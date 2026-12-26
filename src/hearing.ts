/**
 * Tracks what is known of each model's native audio hearing, per server:
 * (a) the maker's documented word,
 * (b) T3 Code's cached `supportsAudioInput` flag (read safely from cache JSON),
 * (c) one real probe per model in use through T3 Code's attachment upload + launch flow.
 * Persisted atomically in `${home}/hearing.json` (mode 0600).
 * Never logs spoken words, recordings, or tokens.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { makerOf, splitModel, type ModelSound } from "./model-list.ts"
import { LIMIT, limitHit, limitSaid, spent } from "./models.ts"
import { worker } from "./server-role.ts"
import { run } from "./servers.ts"
import { all, home } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Server } from "./types.ts"

const THIRTY_DAYS_MS = 30 * 86_400_000
const RETRY_WAIT_MS = 30 * 60_000
const PROBE_TIMEOUT_MS = 90_000
const PROBE_POLL_MS = 1_500
const WATCH_LOOP_MS = 5 * 60_000

// --- (a) Maker's documented word (read 2026-12-25) ---

export type MakerHearing = {
  id: string
  yes: boolean
  url: string
  date: string
  note: string
  match: (key: string, maker: string) => boolean
}

export const MAKER_HEARING: readonly MakerHearing[] = [
  {
    id: "google-gemini",
    yes: true,
    url: "https://ai.google.dev/gemini-api/docs/audio",
    date: "2026-12-25",
    note: "Gemini models natively accept audio input (WAV, MP3, AAC, FLAC, OGG, M4A, WebM).",
    match: (key, maker) => {
      const low = key.toLowerCase()
      return (maker === "Google" || low.includes("gemini")) && !low.includes("gemma")
    },
  },
  {
    id: "anthropic-claude",
    yes: false,
    url: "https://docs.anthropic.com/en/docs/about-claude/models/overview",
    date: "2026-12-25",
    note: "Claude Messages API supports text and image inputs, not native audio input.",
    match: (key, maker) => maker === "Anthropic" || key.toLowerCase().includes("claude"),
  },
  {
    id: "openai-audio",
    yes: true,
    url: "https://platform.openai.com/docs/guides/audio",
    date: "2026-12-25",
    note: "OpenAI audio-capable chat/realtime models accept input_audio directly.",
    match: key => /(?:^|\/)(?:gpt-4o(?:-mini)?-audio|gpt-audio|gpt-realtime)/i.test(key),
  },
  {
    id: "openai-text",
    yes: false,
    url: "https://platform.openai.com/docs/guides/audio",
    date: "2026-12-25",
    note: "Standard OpenAI text/coding models require separate speech-to-text transcription.",
    match: (key, maker) => maker === "OpenAI" && !/(?:^|\/)(?:gpt-4o(?:-mini)?-audio|gpt-audio|gpt-realtime)/i.test(key),
  },
  {
    id: "deepseek",
    yes: false,
    url: "https://api-docs.deepseek.com/",
    date: "2026-12-25",
    note: "DeepSeek chat models do not take inline audio; audio goes through a separate ASR endpoint.",
    match: (_key, maker) => maker === "DeepSeek",
  },
  {
    id: "zai-glm",
    yes: false,
    url: "https://docs.z.ai/",
    date: "2026-12-25",
    note: "GLM chat models rely on a dedicated GLM-ASR transcription endpoint for speech.",
    match: (_key, maker) => maker === "Z.ai",
  },
]

export function makerHearing(modelStr: string): { yes: boolean; url: string; date: string; note: string } | undefined {
  const { key, provider, id } = splitModel(modelStr.trim())
  if (!key) return undefined
  const maker = makerOf(provider, id)
  for (const entry of MAKER_HEARING) {
    if (entry.match(key, maker)) return { yes: entry.yes, url: entry.url, date: entry.date, note: entry.note }
  }
  return undefined
}

// --- Persisted state (${home}/hearing.json, mode 0600) ---

export type RealHearing = "heard" | "not" | "unknown"

export type HearingRecord = {
  t3?: boolean
  maker?: boolean
  real: RealHearing
  at?: number
  ms?: number
  t3Version?: string
  why?: string
  /** Earliest timestamp for retrying an "unknown" result (at least 30 min after limit or server error). */
  retryAfter?: number
}

type ServerHearing = {
  t3Version?: string
  readAt?: number
  models: Record<string, HearingRecord>
}

type HearingFile = {
  v: 1
  servers: Record<string, ServerHearing>
}

const hearingPath = () => `${home}/hearing.json`
let data: HearingFile = { v: 1, servers: {} }

function loadHearing() {
  try {
    const p = hearingPath()
    if (!existsSync(p)) return
    const parsed = JSON.parse(readFileSync(p, "utf8")) as Partial<HearingFile>
    if (!parsed || typeof parsed !== "object" || !parsed.servers || typeof parsed.servers !== "object") return
    const servers: Record<string, ServerHearing> = {}
    for (const [sid, srv] of Object.entries(parsed.servers)) {
      if (!srv || typeof srv !== "object" || !srv.models || typeof srv.models !== "object") continue
      const models: Record<string, HearingRecord> = {}
      for (const [mk, rec] of Object.entries(srv.models)) {
        if (!rec || typeof rec !== "object") continue
        const real: RealHearing = rec.real === "heard" || rec.real === "not" ? rec.real : "unknown"
        models[mk] = {
          ...(typeof rec.t3 === "boolean" && { t3: rec.t3 }),
          ...(typeof rec.maker === "boolean" && { maker: rec.maker }),
          real,
          ...(typeof rec.at === "number" && Number.isFinite(rec.at) && { at: rec.at }),
          ...(typeof rec.ms === "number" && Number.isFinite(rec.ms) && { ms: rec.ms }),
          ...(typeof rec.t3Version === "string" && rec.t3Version && { t3Version: rec.t3Version }),
          ...(typeof rec.why === "string" && rec.why && { why: rec.why }),
          ...(typeof rec.retryAfter === "number" && Number.isFinite(rec.retryAfter) && { retryAfter: rec.retryAfter }),
        }
      }
      servers[sid] = {
        ...(typeof srv.t3Version === "string" && srv.t3Version && { t3Version: srv.t3Version }),
        ...(typeof srv.readAt === "number" && Number.isFinite(srv.readAt) && { readAt: srv.readAt }),
        models,
      }
    }
    data = { v: 1, servers }
  } catch (e) {
    console.warn("Could not read cached hearing.json:", e instanceof Error ? e.message : String(e))
  }
}

function saveHearing() {
  try {
    const p = hearingPath()
    const tmp = `${p}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
    writeFileSync(tmp, JSON.stringify(data), { mode: 0o600 })
    renameSync(tmp, p)
  } catch (e) {
    console.warn("Could not save hearing.json:", e instanceof Error ? e.message : String(e))
  }
}

loadHearing()

/** Reloads hearing.json from disk (for tests). */
export function reloadHearing() {
  data = { v: 1, servers: {} }
  loadHearing()
}

function serverEntry(serverId: string): ServerHearing {
  return (data.servers[serverId] ??= { models: {} })
}

/** Looks up the stored hearing record for a server and model (with or without :level). */
export function getHearing(serverId: string, modelStr: string): HearingRecord | undefined {
  const key = splitModel(modelStr.trim()).key
  if (!key) return undefined
  const rec = data.servers[serverId]?.models[key]
  if (rec) return rec
  const mh = makerHearing(key)
  return mh ? { maker: mh.yes, real: "unknown" } : undefined
}

/** Records a hearing result directly (useful for tests and internal updates). */
export function setHearingRecord(serverId: string, modelStr: string, rec: HearingRecord, t3Version?: string) {
  const key = splitModel(modelStr.trim()).key
  if (!key) return
  const srv = serverEntry(serverId)
  if (t3Version) srv.t3Version = t3Version
  const mh = makerHearing(key)
  srv.models[key] = {
    ...(mh && { maker: mh.yes }),
    ...rec,
  }
  saveHearing()
}

// --- (b) Reading T3's cached supportsAudioInput flag per server ---

/**
 * Reads ONLY `serverVersion` (from server-runtime.json / `t3 --version`) and
 * `{ slug, supportsAudioInput }` from `${T3CODE_HOME:-$HOME/.t3}/caches/*.json`.
 * Never reads or prints emails, auth, account IDs, or tokens.
 */
const CACHE_SCRIPT = `set -u
base="\${T3CODE_HOME:-$HOME/.t3}"
ver=$(sed -n 's/.*"serverVersion":"\\([^"]*\\)".*/\\1/p' "$base/userdata/server-runtime.json" 2>/dev/null)
if [ -z "$ver" ]; then
  ver=$("$T3" --version 2>/dev/null | head -n 1 | tr -d '\\r')
fi
[ -n "$ver" ] && printf '@t3ver %s\\n' "$ver"

[ -d "$base/caches" ] || exit 0
export ICHOR_CACHES="$base/caches"

js_code='const fs=require("fs"),p=require("path"),d=process.env.ICHOR_CACHES;for(const n of fs.readdirSync(d).sort()){if(!n.endsWith(".json")||n.startsWith("acp-model-options-"))continue;let o;try{o=JSON.parse(fs.readFileSync(p.join(d,n),"utf8"))}catch{continue}if(!o||typeof o!=="object"||!Array.isArray(o.models))continue;const i=(typeof o.instanceId==="string"&&o.instanceId.trim())?o.instanceId.trim():n.slice(0,-5);for(const m of o.models){if(!m||typeof m!=="object"||typeof m.slug!=="string"||!m.slug.trim())continue;console.log("@audio "+i+"/"+m.slug.trim()+" "+(m.supportsAudioInput===true?1:0))}}'
py_code='import glob,json,os
d=os.environ["ICHOR_CACHES"]
for path in sorted(glob.glob(os.path.join(d,"*.json"))):
 n=os.path.basename(path)
 if n.startswith("acp-model-options-"): continue
 try: o=json.load(open(path,encoding="utf-8"))
 except Exception: continue
 if not isinstance(o,dict) or not isinstance(o.get("models"),list): continue
 i=o.get("instanceId")
 i=i.strip() if isinstance(i,str) and i.strip() else n[:-5]
 for m in o["models"]:
  if not isinstance(m,dict): continue
  s=m.get("slug")
  if not isinstance(s,str) or not s.strip(): continue
  print("@audio %s/%s %d"%(i,s.strip(),1 if m.get("supportsAudioInput") is True else 0))'

run_cache() {
  for cand in "\${ICHOR_RT:-}" bun node "$HOME/.bun/bin/bun" "$HOME/.local/share/mise/shims/bun" "$HOME/.local/share/mise/shims/node"; do
    [ -n "$cand" ] || continue
    if "$cand" -e "$js_code" 2>/dev/null; then return 0; fi
  done
  for cand in python3 python; do
    if "$cand" -c "$py_code" 2>/dev/null; then return 0; fi
  done
  if command -v jq >/dev/null 2>&1; then
    for f in "$ICHOR_CACHES"/*.json; do
      [ -f "$f" ] || continue
      bn=$(basename "$f")
      case "$bn" in acp-model-options-*) continue ;; esac
      jq -r --arg fb "\${bn%.json}" '
        if (type == "object") and (.models | type == "array") then
          ((if (.instanceId | type == "string") and ((.instanceId | sub("^ +";"") | sub(" +$";"")) != "") then (.instanceId | sub("^ +";"") | sub(" +$";"")) else $fb end) as $inst |
          .models[] | select((type == "object") and (.slug | type == "string") and ((.slug | sub("^ +";"") | sub(" +$";"")) != "")) |
          "@audio \\($inst)/\\(.slug | sub("^ +";"") | sub(" +$";"")) \\(if .supportsAudioInput == true then 1 else 0 end)")
        else empty end
      ' "$f" 2>/dev/null || true
    done
    return 0
  fi
  return 1
}
run_cache
:
`

export function parseServerHearingOutput(out: string): { t3Version?: string; flags: Map<string, boolean> } {
  const verMatch = out.match(/^@t3ver ([^\r\n]+)$/m)
  const t3Version = verMatch?.[1]?.trim() || undefined
  const flags = new Map<string, boolean>()
  for (const line of out.split(/\r?\n/)) {
    if (!line.startsWith("@audio ")) continue
    const rest = line.slice("@audio ".length).trim()
    const sp = rest.lastIndexOf(" ")
    if (sp <= 0) continue
    const key = rest.slice(0, sp).trim()
    const val = rest.slice(sp + 1).trim()
    if (key && (val === "0" || val === "1")) flags.set(key, val === "1")
  }
  return { t3Version, flags }
}

/** Reads T3's cache files on `s` for only `serverVersion`, model `slug` and `supportsAudioInput`. */
export async function readServerHearing(s: Server): Promise<{ t3Version?: string; flags: Map<string, boolean> }> {
  const r = await t3.cli(s, CACHE_SCRIPT, s.ssh ? {} : { ICHOR_RT: process.execPath }, "", 20_000)
  const parsed = parseServerHearingOutput(r.out)
  if (!parsed.t3Version && !parsed.flags.size) return parsed
  const srv = serverEntry(s.id)
  if (parsed.t3Version) srv.t3Version = parsed.t3Version
  srv.readAt = Date.now()
  for (const [key, flag] of parsed.flags) {
    const prev = srv.models[key]
    const mh = makerHearing(key)
    srv.models[key] = {
      ...(prev ?? { real: "unknown" as const }),
      t3: flag,
      ...(mh && { maker: mh.yes }),
    }
  }
  saveHearing()
  return parsed
}

// --- (c) Real hearing probe with committed WAV ---

/** The unusual sentence spoken in `src/hearing-probe.wav` (never placed in the prompt). */
const PROBE_TOKENS = ["copper", "pelican", "juggle", "seven", "velvet", "compass"] as const

/** Prompt sent to the model: contains NO words from the sentence, NO file path, forbids tools. */
export const PROBE_PROMPT = "Listen to the attached audio recording. Do not use any tools, do not read any files, and do not add commentary. Answer with only the exact sentence spoken in the recording."

const PROBE_URL = new URL("./hearing-probe.wav", import.meta.url)

function normWords(text: string): string {
  return text
    .normalize("NFD")
    .replace(/\p{Diacritic}/gu, "")
    .toLowerCase()
    .replace(/\b7\b/g, "seven")
    .replace(/[^a-z0-9\s]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

/** Checks in code whether the model's answer matches the unusual sentence spoken in the probe WAV. */
export function heardProbe(reply: string): boolean {
  const clean = normWords(reply)
  if (!clean || clean.length > 600) return false
  let hits = 0
  for (const tok of PROBE_TOKENS) {
    if (clean.includes(tok)) hits++
  }
  return hits >= 5
}

const COPY_PROBE_SCRIPT = `set -euo pipefail
umask 077
d="$HOME/ichor/media/ichor-hearing-probe"
mkdir -p -m 700 -- "$d"
f="$d/probe.wav"
tmp="$d/.probe.$$"
base64 -d > "$tmp"
chmod 0600 "$tmp"
mv -f "$tmp" "$f"
printf '@probe_path %s\\n' "$f"
`

async function copyProbeWav(s: Server, wavBytes: Uint8Array): Promise<string> {
  const b64 = Buffer.from(wavBytes).toString("base64")
  const r = await run(s, COPY_PROBE_SCRIPT, {}, b64, 30_000)
  const line = r.out.split("\n").findLast(l => l.startsWith("@probe_path "))
  const path = line?.slice("@probe_path ".length).trim()
  if (!r.ok || !path) throw new Error(r.err || "Could not copy probe audio to server.")
  return path
}

const UNREACHABLE_RE = /took too long|timed? ?out|ssh:|mux_client|kex_exchange|connection (refused|reset|closed)|broken pipe|econn|not running|could not (reach|resolve)|server .* is gone|did not answer|auth|url|init/i

/** Whether a model/server pair needs a real hearing try now. */
export function needsTry(serverId: string, modelStr: string, now = Date.now(), force = false): boolean {
  const key = splitModel(modelStr.trim()).key
  if (!key) return false
  const srv = data.servers[serverId]
  const rec = srv?.models[key]
  if (force) return true
  if (!rec) return true
  if (rec.real === "unknown") {
    return !rec.retryAfter || now >= rec.retryAfter
  }
  if (srv?.t3Version && rec.t3Version && rec.t3Version !== srv.t3Version) return true
  if (rec.at && now - rec.at >= THIRTY_DAYS_MS) return true
  return false
}

/** Collects every model key currently in use across workspaces, allowed lists, and open quests/tasks. */
export function modelsInUse(): string[] {
  const keys = new Set<string>()
  const add = (m?: string) => {
    if (!m) return
    const k = splitModel(m.trim()).key
    if (k && k.includes("/")) keys.add(k)
  }
  for (const p of all("project")) {
    if (p.archived) continue
    for (const m of Object.values(p.models)) add(m)
    for (const list of Object.values(p.allowed ?? {})) {
      for (const m of list ?? []) add(m)
    }
  }
  for (const q of all("quest")) {
    if (q.state === "delivered" || q.state === "stopped") continue
    for (const m of Object.values(q.own ?? {})) add(m)
    for (const m of Object.values(q.instead ?? {})) add(m)
    add(q.plan?.judge)
  }
  for (const t of all("task")) {
    if (t.state === "done") continue
    add(t.model)
  }
  return [...keys]
}

// Serialize all probes so at most ONE model is probed at a time across the whole process.
let probeQueue: Promise<void> = Promise.resolve()
const pendingProbes = new Set<string>()

export type ProbeOptions = {
  force?: boolean
  pollMs?: number
  timeoutMs?: number
  wavBytes?: Uint8Array
}

/** Runs one real hearing probe for `modelStr` on server `s`, serialized one at a time. */
export function probeModel(s: Server, modelStr: string, opts: ProbeOptions = {}): Promise<HearingRecord> {
  if (!worker(s)) return Promise.resolve({ real: "unknown" })
  const key = splitModel(modelStr.trim()).key
  const id = `${s.id} ${key}`
  const task = probeQueue.catch(() => {}).then(async (): Promise<HearingRecord> => {
    const now = Date.now()
    if (!opts.force && !needsTry(s.id, key, now, false)) {
      return getHearing(s.id, key) ?? { real: "unknown" }
    }
    const srv = serverEntry(s.id)
    const prev = srv.models[key]
    const mh = makerHearing(key)
    const t3Version = srv.t3Version
    const t0 = Date.now()
    let startedRun: { server: string; thread: string; link: string; model: string; started: number } | undefined

    const saveResult = (rec: HearingRecord): HearingRecord => {
      const merged: HearingRecord = {
        ...(prev?.t3 !== undefined && { t3: prev.t3 }),
        ...(mh && { maker: mh.yes }),
        ...rec,
      }
      srv.models[key] = merged
      saveHearing()
      return merged
    }

    try {
      const wavBytes = opts.wavBytes ?? new Uint8Array(readFileSync(PROBE_URL))
      const remotePath = await copyProbeWav(s, wavBytes)
      startedRun = await t3.startScratch(s, {
        title: `[HEAR] ${key}`.slice(0, 120),
        message: PROBE_PROMPT,
        model: key,
        attachments: [{ path: remotePath, name: "probe.wav", mimeType: "audio/wav", sizeBytes: wavBytes.byteLength }],
      })

      const deadline = Date.now() + (opts.timeoutMs ?? PROBE_TIMEOUT_MS)
      const pollMs = opts.pollMs ?? PROBE_POLL_MS
      let lastLook: t3.Look = { state: "busy", text: "", link: startedRun.link }

      while (Date.now() < deadline) {
        lastLook = await t3.look(startedRun)
        if (lastLook.state === "done" || lastLook.state === "failed") break
        if (lastLook.state === "unknown") {
          return saveResult({
            real: "unknown",
            at: Date.now(),
            ...(t3Version && { t3Version }),
            why: "Server did not answer during test",
            retryAfter: Date.now() + RETRY_WAIT_MS,
          })
        }
        await Bun.sleep(pollMs)
      }

      const elapsed = Date.now() - t0
      if (lastLook.state === "busy") {
        return saveResult({
          real: "unknown",
          at: Date.now(),
          ...(t3Version && { t3Version }),
          why: "Hearing test took too long",
          retryAfter: Date.now() + RETRY_WAIT_MS,
        })
      }

      if (limitHit(lastLook, key)) {
        spent(key, limitSaid(lastLook))
        return saveResult({
          real: "unknown",
          at: Date.now(),
          ...(t3Version && { t3Version }),
          why: "Model reached its limit during test",
          retryAfter: Date.now() + RETRY_WAIT_MS,
        })
      }

      if (lastLook.state === "done" && heardProbe(lastLook.text)) {
        return saveResult({
          real: "heard",
          at: Date.now(),
          ms: elapsed,
          ...(t3Version && { t3Version }),
          why: "Heard the test recording",
        })
      }

      if (lastLook.state === "failed" && UNREACHABLE_RE.test(lastLook.why ?? "")) {
        return saveResult({
          real: "unknown",
          at: Date.now(),
          ...(t3Version && { t3Version }),
          why: "Server did not answer during test",
          retryAfter: Date.now() + RETRY_WAIT_MS,
        })
      }

      return saveResult({
        real: "not",
        at: Date.now(),
        ms: elapsed,
        ...(t3Version && { t3Version }),
        why: "Did not hear the test recording",
      })
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      if (LIMIT.test(msg, key)) {
        spent(key, msg)
        return saveResult({
          real: "unknown",
          at: Date.now(),
          ...(t3Version && { t3Version }),
          why: "Model reached its limit during test",
          retryAfter: Date.now() + RETRY_WAIT_MS,
        })
      }
      return saveResult({
        real: "unknown",
        at: Date.now(),
        ...(t3Version && { t3Version }),
        why: "Could not reach server for test",
        retryAfter: Date.now() + RETRY_WAIT_MS,
      })
    } finally {
      if (startedRun) {
        await t3.settle(startedRun, s).catch(() => {})
      }
    }
  })

  pendingProbes.add(id)
  probeQueue = task.then(() => {}, () => {}).finally(() => { pendingProbes.delete(id) })
  return task
}

/** Triggers a background probe for `modelStr` on `s` if needed and not already queued. Respects ICHOR_EMPTY. */
export function scheduleProbe(s: Server | undefined, modelStr: string, opts: { force?: boolean; allowEmpty?: boolean } = {}) {
  if (!s || !worker(s) || !s.on || (s.rented && s.rented.state !== "awake")) return
  if (s.load && !s.load.online) return
  if (process.env.ICHOR_EMPTY && !opts.allowEmpty) return
  const key = splitModel(modelStr.trim()).key
  if (!key) return
  if (!opts.force && !needsTry(s.id, key)) return
  const id = `${s.id} ${key}`
  if (pendingProbes.has(id)) return
  void probeModel(s, key, { force: opts.force }).catch(() => {})
}

export type ForceHearOptions = {
  serverId?: string
}

/** Owner order "model.hear": runs a fresh probe on eligible online server(s), serialized one at a time. */
export async function forceHear(
  modelStr: string,
  canRunFn?: (serverId: string, model: string) => boolean,
  opts: ForceHearOptions = {},
): Promise<boolean> {
  const key = splitModel(modelStr.trim()).key
  if (!key) return false
  if (process.env.ICHOR_EMPTY) return false
  const candidates = all("server")
    .filter(s =>
      worker(s) && (!opts.serverId || s.id === opts.serverId)
      && s.on
      && (!s.rented || s.rented.state === "awake")
      && (!s.load || s.load.online)
      && (!canRunFn || canRunFn(s.id, key)),
    )
    .sort((a, b) => a.id.localeCompare(b.id))
  if (!candidates.length) return false
  for (const target of candidates) {
    await probeModel(target, key, { force: true })
  }
  return true
}

/** Background loop: probes models in use one at a time on online servers. Skipped when ICHOR_EMPTY is set. */
export async function watchHearing(canRunFn?: (serverId: string, model: string) => boolean): Promise<never> {
  await Bun.sleep(15_000)
  for (;;) {
    if (!process.env.ICHOR_EMPTY) {
      const used = modelsInUse()
      const servers = all("server").filter(s => worker(s) && s.on && (!s.rented || s.rented.state === "awake") && !!s.load?.online)
      for (const key of used) {
        for (const s of servers) {
          if (canRunFn && !canRunFn(s.id, key)) continue
          if (!needsTry(s.id, key)) continue
          await probeModel(s, key).catch(() => {})
        }
      }
    }
    await Bun.sleep(WATCH_LOOP_MS)
  }
}

/** Builds the `Model.sound` summary for `modelList()` from cached hearing records and maker docs.
 *  Reports `way: "sound"` only when every listed runnable server in `serverIds` has a current `heard` probe. */
export function soundSummary(modelKey: string, serverIds: readonly string[], now = Date.now()): ModelSound {
  const key = splitModel(modelKey.trim()).key
  const mh = makerHearing(key)
  const maker = mh?.yes

  let sawHeard = false
  let latestHeard: HearingRecord | undefined
  let latestNot: HearingRecord | undefined
  let allHeard = serverIds.length > 0
  let allNot = serverIds.length > 0
  let allT3True = serverIds.length > 0
  let allT3False = serverIds.length > 0

  for (const sid of serverIds) {
    const srv = data.servers[sid]
    const rec = srv?.models[key]
    if (!rec) {
      allHeard = false
      allNot = false
      allT3True = false
      allT3False = false
      continue
    }
    if (rec.t3 === true) allT3False = false
    else if (rec.t3 === false) allT3True = false
    else { allT3True = false; allT3False = false }

    const staleVersion = Boolean(srv?.t3Version && rec.t3Version && rec.t3Version !== srv.t3Version)
    const staleAge = !rec.at || rec.at > now || now - rec.at >= THIRTY_DAYS_MS
    const real = staleVersion || staleAge ? "unknown" : rec.real

    if (real === "heard") {
      sawHeard = true
      allNot = false
      if (!latestHeard || (rec.at ?? 0) > (latestHeard.at ?? 0)) latestHeard = rec
    } else if (real === "not") {
      allHeard = false
      if (!latestNot || (rec.at ?? 0) > (latestNot.at ?? 0)) latestNot = rec
    } else {
      allHeard = false
      allNot = false
    }
  }

  const t3 = allT3True ? true : allT3False ? false : undefined

  if (allHeard && latestHeard) {
    return {
      way: "sound",
      why: "Hears sound directly",
      ...(maker !== undefined && { maker }),
      ...(t3 !== undefined && { t3 }),
      real: "heard",
      ...(latestHeard.at !== undefined && { at: latestHeard.at }),
      ...(latestHeard.ms !== undefined && { ms: latestHeard.ms }),
    }
  }
  if (latestNot) {
    return {
      way: "words",
      why: allNot ? "Did not hear the test recording" : "Did not hear on every server",
      ...(maker !== undefined && { maker }),
      ...(t3 !== undefined && { t3 }),
      real: "not",
      ...(latestNot.at !== undefined && { at: latestNot.at }),
      ...(latestNot.ms !== undefined && { ms: latestNot.ms }),
    }
  }
  return {
    way: "words",
    why: sawHeard ? "Not tested on every server yet" : "Not tested for sound yet",
    ...(maker !== undefined && { maker }),
    ...(t3 !== undefined && { t3 }),
    real: "unknown",
  }
}
