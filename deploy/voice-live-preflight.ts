/**
 * Offline preflight checks for `deploy/voice-live.ts`.
 * Fails before any git setup, T3 call, or model call when the speech proxy,
 * test recordings, or basic runtime are missing or invalid.
 * Never makes network calls and never prints proxy URLs, tokens, or file contents.
 */
import { accessSync, constants, existsSync, readFileSync, statSync } from "node:fs"
import { join } from "node:path"
import { MODEL_KEY_RE } from "../src/model-list.ts"
import { hide, looksSecret } from "../src/secret.ts"
import { decodeWav } from "../src/wav.ts"

export const DEFAULT_SOUND_MODEL = "antigravity/gemini-4-neon"
export const DEFAULT_WORDS_MODEL = "claudeAgent/claude-opus-5-6"

const PROXY_MAX_BYTES = 25 * 1024 * 1024
const PROBE_MAX_BYTES = 10 * 1024 * 1024
const SILENCE_PEAK = 0.008
const SILENCE_FRAME_RMS = 0.003
const REQUIRED_TOOLS = ["bash", "git", "base64", "flock", "timeout", "head", "sed"] as const
const SAFE_FLAG_RE = /^--?[a-z][a-z0-9-]{0,31}$/i
const SAFE_VERSION_RE = /^[^\s/\\]+$/
const COMPACT_VERSION_RE = /"serverVersion":"[^"]+"/
const CHUNK_ID_RE = /^[\x20-\x7e]{4}$/
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/

const describeUnknownArg = (arg: string): string =>
  SAFE_FLAG_RE.test(arg) && !looksSecret(arg) ? arg : "(hidden)"

export type VoiceLiveArgs = {
  help?: boolean
  soundModel: string
  wordsModel: string
  soundModelExplicit: boolean
  wordsModelExplicit: boolean
}

export function parseVoiceLiveArgs(argv: readonly string[]): VoiceLiveArgs {
  let soundModel = DEFAULT_SOUND_MODEL
  let wordsModel = DEFAULT_WORDS_MODEL
  let soundModelExplicit = false
  let wordsModelExplicit = false
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`)
      return argv[++i]!
    }
    if (a === "--sound-model") {
      soundModel = next().trim()
      soundModelExplicit = true
    } else if (a === "--words-model") {
      wordsModel = next().trim()
      wordsModelExplicit = true
    } else if (a === "-h" || a === "--help") {
      return { help: true, soundModel, wordsModel, soundModelExplicit, wordsModelExplicit }
    } else {
      throw new Error(`Unknown option: ${describeUnknownArg(a)}`)
    }
  }
  return { soundModel, wordsModel, soundModelExplicit, wordsModelExplicit }
}

const isReadableFile = (path: string): boolean => {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.R_OK)
    return true
  } catch {
    return false
  }
}

const isExecutableFile = (path: string): boolean => {
  try {
    if (!statSync(path).isFile()) return false
    accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/** True when `dir/userdata/server-runtime.json` is an existing readable file. */
export const hasT3RuntimeFile = (dir: string): boolean =>
  Boolean(dir) && isReadableFile(join(dir, "userdata", "server-runtime.json"))

export type ResolvedVoiceLiveEnv = {
  t3Home: string
  useRealHome: boolean
  speechFile?: string
}

/**
 * Resolves `T3CODE_HOME` and fallback `speech.json` without overriding explicit env vars
 * (including explicitly empty `T3CODE_HOME`, `SPEECH`, or `SPEECH_FILE`).
 */
export function resolveVoiceLiveEnv(
  env: Readonly<Record<string, string | undefined>>,
  homes: readonly string[],
  realHome: string,
  curHome: string,
): ResolvedVoiceLiveEnv {
  const hasT3Env = env.T3CODE_HOME !== undefined
  const curT3 = join(curHome, ".t3")
  const realT3 = join(realHome, ".t3")
  const useRealHome = !hasT3Env && !hasT3RuntimeFile(curT3) && hasT3RuntimeFile(realT3)
  const t3Home = hasT3Env ? env.T3CODE_HOME! : (useRealHome ? realT3 : curT3)

  const hasSpeechEnv = env.SPEECH !== undefined
  const hasSpeechFileEnv = env.SPEECH_FILE !== undefined
  let speechFile = hasSpeechFileEnv ? env.SPEECH_FILE : undefined
  if (!hasSpeechEnv && !hasSpeechFileEnv) {
    for (const h of homes) {
      const f = join(h, ".config", "ichor", "speech.json")
      if (existsSync(f)) {
        speechFile = f
        break
      }
    }
  }
  return { t3Home, useRealHome, speechFile }
}

/** Validates raw SPEECH JSON without ever echoing the raw string, URL, token, or parser snippet. */
function validateSpeechJson(raw: string, label: string): string | undefined {
  if (!raw.trim()) return `${label} is empty (expected JSON with an http:// or https:// url).`
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return `${label} is not valid JSON.`
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return `${label} must be a JSON object.`
  }
  const obj = parsed as Record<string, unknown>
  if (typeof obj.url !== "string" || !obj.url.trim()) {
    return `${label} is missing a valid url.`
  }
  if (obj.url !== obj.url.trim() || CONTROL_CHAR_RE.test(obj.url) || !/^https?:\/\//.test(obj.url)) {
    return `${label} url must start with lowercase http:// or https:// without surrounding whitespace.`
  }
  let url: URL
  try {
    url = new URL(obj.url)
  } catch {
    return `${label} url is not a valid http:// or https:// URL.`
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) {
    return `${label} url must use http:// or https:// with a host.`
  }
  if (obj.token !== undefined && typeof obj.token !== "string") {
    return `${label} token must be a string when present.`
  }
  if (obj.model !== undefined && typeof obj.model !== "string") {
    return `${label} model must be a string when present.`
  }
  return undefined
}

export function validateSpeechConfig(opts: {
  env: Readonly<Record<string, string | undefined>>
  homes?: readonly string[]
}): { ok: true; source: "env" | "file" } | { ok: false; error: string } {
  const { env, homes = [] } = opts
  const hasSpeech = env.SPEECH !== undefined
  const hasSpeechFile = env.SPEECH_FILE !== undefined

  if (hasSpeech) {
    const raw = env.SPEECH ?? ""
    const err = validateSpeechJson(raw, "SPEECH")
    return err ? { ok: false, error: err } : { ok: true, source: "env" }
  }

  let file = hasSpeechFile ? (env.SPEECH_FILE ?? "") : ""
  let label = "SPEECH_FILE"
  if (!hasSpeechFile) {
    for (const h of homes) {
      const cand = join(h, ".config", "ichor", "speech.json")
      if (existsSync(cand)) {
        file = cand
        label = "speech.json"
        break
      }
    }
    if (!file) {
      return { ok: false, error: "SPEECH proxy is not configured (set SPEECH or SPEECH_FILE, or create ~/.config/ichor/speech.json)." }
    }
  }

  if (!file.trim()) {
    return { ok: false, error: `${label} is empty.` }
  }
  if (!isReadableFile(file)) {
    return { ok: false, error: `${label} does not exist or is not a readable file.` }
  }
  let raw: string
  try {
    raw = readFileSync(file, "utf8")
  } catch {
    return { ok: false, error: `${label} could not be read.` }
  }
  const err = validateSpeechJson(raw, label)
  return err ? { ok: false, error: err } : { ok: true, source: "file" }
}

export function validateRuntimeTools(opts: {
  pathEnv?: string
  tools?: readonly string[]
}): string[] {
  const pathEnv = opts.pathEnv ?? process.env.PATH ?? ""
  const missing: string[] = []
  for (const tool of opts.tools ?? REQUIRED_TOOLS) {
    if (!Bun.which(tool, { PATH: pathEnv })) missing.push(tool)
  }
  return missing
}

export function validateT3Runtime(opts: {
  t3Home: string
  pathEnv?: string
}): { ok: true; serverVersion: string; binary: string } | { ok: false; error: string } {
  const t3Home = opts.t3Home.trim()
  if (!t3Home) {
    return { ok: false, error: "T3CODE_HOME is empty; cannot locate a running T3 Code server." }
  }
  const rtPath = join(t3Home, "userdata", "server-runtime.json")
  if (!isReadableFile(rtPath)) {
    return { ok: false, error: `No running T3 Code server runtime metadata found at ${rtPath}.` }
  }
  let raw: string
  try {
    raw = readFileSync(rtPath, "utf8")
  } catch {
    return { ok: false, error: `Could not read T3 Code runtime metadata at ${rtPath}.` }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    return { ok: false, error: `T3 Code runtime metadata at ${rtPath} is not valid JSON.` }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: `T3 Code runtime metadata at ${rtPath} must be a JSON object.` }
  }
  const ver = (parsed as Record<string, unknown>).serverVersion
  if (typeof ver !== "string" || !ver.trim() || !SAFE_VERSION_RE.test(ver) || ver === "." || ver === "..") {
    return { ok: false, error: `T3 Code runtime metadata at ${rtPath} has a missing or invalid serverVersion.` }
  }

  const pathEnv = opts.pathEnv ?? process.env.PATH ?? ""
  const versionedBin = join(t3Home, "runtime", "versions", ver, "t3")
  const hasVersioned = isExecutableFile(versionedBin)
  const pathBin = Bun.which("t3", { PATH: pathEnv })

  if (hasVersioned) {
    if (!COMPACT_VERSION_RE.test(raw) && !pathBin) {
      return {
        ok: false,
        error: `T3 Code runtime metadata at ${rtPath} is pretty-printed and no t3 binary is on PATH; src/t3.ts needs compact "serverVersion":"..." to find ${versionedBin}.`,
      }
    }
    return { ok: true, serverVersion: ver, binary: COMPACT_VERSION_RE.test(raw) ? versionedBin : (pathBin ?? versionedBin) }
  }
  if (pathBin) {
    return { ok: true, serverVersion: ver, binary: pathBin }
  }
  return { ok: false, error: `T3 Code CLI binary not found (expected executable ${versionedBin} or t3 on PATH).` }
}

export type ValidatedRecording = {
  path: string
  bytes: Uint8Array
  sampleRate: number
  seconds: number
  peak: number
}

function validateWavStructure(
  bytes: Uint8Array,
  path: string,
  opts: { label: string; require16kMono?: boolean },
): string | undefined {
  const expectedKind = opts.require16kMono ? "16000 Hz mono 16-bit PCM WAV" : "WAV file"
  if (bytes.byteLength < 44) {
    return `${opts.label} recording at ${path} is not a valid ${expectedKind}.`
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const tag = (off: number) => String.fromCharCode(bytes[off]!, bytes[off + 1]!, bytes[off + 2]!, bytes[off + 3]!)
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") {
    return `${opts.label} recording at ${path} is not a valid ${expectedKind}.`
  }

  const riffSize = view.getUint32(4, true)
  const expectedRiff = bytes.byteLength - 8
  if (riffSize < 36 || riffSize > expectedRiff || expectedRiff - riffSize > 1) {
    return `${opts.label} recording at ${path} has a WAV header length that does not match its bytes.`
  }

  let hasFmt = false
  let audioFormat = 0
  let channels = 0
  let sampleRate = 0
  let byteRate = 0
  let blockAlign = 0
  let bitsPerSample = 0
  let dataOffset = -1
  let dataSize = 0
  let off = 12
  const end = Math.min(bytes.byteLength, riffSize + 8)

  while (off + 8 <= end) {
    const id = tag(off)
    if (!CHUNK_ID_RE.test(id)) {
      return `${opts.label} recording at ${path} contains an invalid WAV chunk identifier.`
    }
    const size = view.getUint32(off + 4, true)
    const body = off + 8
    if (body + size > end) {
      return `${opts.label} recording at ${path} has a WAV chunk whose length exceeds the file bytes.`
    }
    if (id === "fmt ") {
      if (hasFmt) {
        return `${opts.label} recording at ${path} has duplicate WAV fmt chunks.`
      }
      if (size < 16) {
        return `${opts.label} recording at ${path} has an incomplete WAV fmt chunk.`
      }
      audioFormat = view.getUint16(body, true)
      channels = view.getUint16(body + 2, true)
      sampleRate = view.getUint32(body + 4, true)
      byteRate = view.getUint32(body + 8, true)
      blockAlign = view.getUint16(body + 12, true)
      bitsPerSample = view.getUint16(body + 14, true)
      hasFmt = true
    } else if (id === "data") {
      if (dataOffset >= 0) {
        return `${opts.label} recording at ${path} has duplicate WAV data chunks.`
      }
      dataOffset = body
      dataSize = size
    }
    off = body + size + (size & 1)
  }

  if (!hasFmt || dataOffset < 0) {
    return `${opts.label} recording at ${path} is missing a WAV fmt or data chunk.`
  }
  if (off < end) {
    return `${opts.label} recording at ${path} has unexpected trailing WAV bytes.`
  }
  if (channels < 1 || sampleRate < 1) {
    return `${opts.label} recording at ${path} has an invalid WAV fmt chunk.`
  }
  if (audioFormat !== 1 && audioFormat !== 3) {
    return `${opts.label} recording at ${path} uses unsupported WAV format ${audioFormat}.`
  }
  if ((audioFormat === 1 && bitsPerSample !== 16) || (audioFormat === 3 && bitsPerSample !== 32)) {
    return `${opts.label} recording at ${path} uses unsupported ${bitsPerSample}-bit WAV sample depth for format ${audioFormat}.`
  }

  const frameBytes = channels * (bitsPerSample / 8)
  if (opts.require16kMono && (audioFormat !== 1 || channels !== 1 || sampleRate !== 16_000 || bitsPerSample !== 16)) {
    return `${opts.label} recording at ${path} must be 16000 Hz mono 16-bit PCM WAV (got ${sampleRate} Hz, ${channels} ch, ${bitsPerSample}-bit fmt ${audioFormat}).`
  }
  if (blockAlign !== frameBytes || byteRate !== sampleRate * frameBytes) {
    return `${opts.label} recording at ${path} has an invalid WAV fmt header (byteRate/blockAlign mismatch).`
  }
  if (dataSize === 0 || dataSize % frameBytes !== 0) {
    return `${opts.label} recording at ${path} has an invalid WAV data chunk length.`
  }
  return undefined
}

export function validateRecordingFile(
  path: string,
  opts: { label: string; require16kMono?: boolean; maxBytes?: number; minSeconds?: number; maxSeconds?: number },
): { ok: true; recording: ValidatedRecording } | { ok: false; error: string } {
  const maxBytes = opts.maxBytes ?? (opts.require16kMono ? PROBE_MAX_BYTES : PROXY_MAX_BYTES)
  const minSeconds = opts.minSeconds ?? 0.2
  const maxSeconds = opts.maxSeconds ?? (opts.require16kMono ? 20 : 30)

  if (!isReadableFile(path)) {
    return { ok: false, error: `Missing or unreadable ${opts.label} recording at ${path}.` }
  }
  let bytes: Uint8Array
  try {
    bytes = new Uint8Array(readFileSync(path))
  } catch {
    return { ok: false, error: `Could not read ${opts.label} recording at ${path}.` }
  }
  if (bytes.byteLength === 0) {
    return { ok: false, error: `${opts.label} recording at ${path} is empty.` }
  }
  if (bytes.byteLength > maxBytes) {
    return { ok: false, error: `${opts.label} recording at ${path} exceeds ${Math.round(maxBytes / 1024)} KB.` }
  }

  const structureError = validateWavStructure(bytes, path, opts)
  if (structureError) return { ok: false, error: structureError }

  let sampleRate = 0
  let channels = 0
  let samples: Float32Array
  try {
    const decoded = decodeWav(bytes)
    sampleRate = decoded.sampleRate
    channels = decoded.channels
    samples = decoded.samples
  } catch {
    const expectedKind = opts.require16kMono ? "16000 Hz mono 16-bit PCM WAV" : "WAV file"
    return { ok: false, error: `${opts.label} recording at ${path} is not a valid ${expectedKind}.` }
  }

  if (!Number.isFinite(sampleRate) || sampleRate <= 0 || samples.length === 0) {
    return { ok: false, error: `${opts.label} recording at ${path} has no audio samples.` }
  }
  if (opts.require16kMono && (channels !== 1 || sampleRate !== 16_000)) {
    return { ok: false, error: `${opts.label} recording at ${path} must be 16000 Hz mono 16-bit PCM WAV (got ${sampleRate} Hz, ${channels} ch).` }
  }

  const seconds = samples.length / sampleRate
  if (seconds < minSeconds || seconds > maxSeconds) {
    return { ok: false, error: `${opts.label} recording at ${path} must be between ${minSeconds} and ${maxSeconds} seconds (got ${seconds.toFixed(2)}s).` }
  }

  let peak = 0
  let maxFrameRms = 0
  const frameLen = Math.max(1, Math.round(sampleRate * 0.05))
  for (let start = 0; start < samples.length; start += frameLen) {
    const end = Math.min(samples.length, start + frameLen)
    let sumSq = 0
    for (let i = start; i < end; i++) {
      const s = samples[i]!
      const abs = s < 0 ? -s : s
      if (abs > peak) peak = abs
      sumSq += s * s
    }
    const rms = Math.sqrt(sumSq / (end - start))
    if (rms > maxFrameRms) maxFrameRms = rms
  }

  if (peak < SILENCE_PEAK || (opts.require16kMono && maxFrameRms < SILENCE_FRAME_RMS)) {
    return { ok: false, error: `${opts.label} recording at ${path} is silent.` }
  }

  return { ok: true, recording: { path, bytes, sampleRate, seconds, peak } }
}

export type VoiceLiveRecordingSpec = {
  id: string
  path: string
  label: string
  require16kMono?: boolean
}

export type VoiceLivePreflightOptions = {
  args: Pick<VoiceLiveArgs, "soundModel" | "wordsModel">
  env: Readonly<Record<string, string | undefined>>
  homes?: readonly string[]
  t3Home: string
  pathEnv?: string
  recordings: readonly VoiceLiveRecordingSpec[]
  requireEmptyEnv?: boolean
}

export type VoiceLivePreflightResult =
  | { ok: true; recordings: Map<string, ValidatedRecording> }
  | { ok: false; problems: string[] }

export function runVoiceLivePreflight(opts: VoiceLivePreflightOptions): VoiceLivePreflightResult {
  const problems: string[] = []
  const recordings = new Map<string, ValidatedRecording>()

  if (opts.requireEmptyEnv && opts.env.ICHOR_EMPTY !== "1") {
    problems.push("ICHOR_EMPTY=1 is required so background hearing probes stay disabled.")
  }

  if (!MODEL_KEY_RE.test(opts.args.soundModel)) {
    problems.push("Invalid --sound-model (expected provider/model).")
  }
  if (!MODEL_KEY_RE.test(opts.args.wordsModel)) {
    problems.push("Invalid --words-model (expected provider/model).")
  }

  const speech = validateSpeechConfig({ env: opts.env, homes: opts.homes })
  if (!speech.ok) problems.push(speech.error)

  const missingTools = validateRuntimeTools({ pathEnv: opts.pathEnv })
  if (missingTools.length) {
    problems.push(`Missing required runtime tool(s) on PATH: ${missingTools.join(", ")}.`)
  }

  const t3 = validateT3Runtime({ t3Home: opts.t3Home, pathEnv: opts.pathEnv })
  if (!t3.ok) problems.push(t3.error)

  for (const spec of opts.recordings) {
    const rec = validateRecordingFile(spec.path, { label: spec.label, require16kMono: spec.require16kMono })
    if (!rec.ok) problems.push(rec.error)
    else recordings.set(spec.id, rec.recording)
  }

  if (problems.length) return { ok: false, problems }
  return { ok: true, recordings }
}

export function formatPreflightFailure(problems: readonly string[]): string {
  return `Voice live preflight failed before any model call:\n${problems.map(p => `- ${hide(p)}`).join("\n")}`
}
