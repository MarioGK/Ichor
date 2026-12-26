/**
 * Generates the synthetic 16 kHz, mono, 16-bit PCM WAV benchmark set from deploy/voice/set.json.
 *
 * How to regenerate the WAV files on a machine with Nix (or local piper / uv / espeak-ng):
 *   bun deploy/voice/make.ts --out /tmp/ichor-voice-set
 *
 * Options:
 *   --out <dir>              Where WAV files and manifest.json are written (default: /tmp/ichor-voice-set)
 *   --set <path>             Path to set.json (default: deploy/voice/set.json)
 *   --voices <dir>           Folder for downloaded Piper voice models (default: a new empty /tmp/ichor-voice-models-* folder)
 *   --engine auto|piper|espeak   TTS backend (default: auto; prefers piper via PATH, nix shell nixpkgs#piper-tts, or uv; falls back to espeak-ng)
 *   --jobs <n>               Parallel workers for recording synthesis (default: min(4, cpu count))
 *   --only <id1,id2>         Generate only the named recording IDs
 *
 * Do not commit generated WAV files or downloaded voice models.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { cpus } from "node:os"
import { join, resolve } from "node:path"
import type { NoiseSpec, Recording, VoiceSet } from "./score.ts"

const SAMPLE_RATE = 16_000
const HF_BASE = "https://huggingface.co/rhasspy/piper-voices/resolve/main"

const PIPER_VOICES = {
  en: {
    name: "en_US-lessac-medium",
    path: "en/en_US/lessac/medium/en_US-lessac-medium",
    // Inline IPA phonemes for Piper so "Ichor" is pronounced "EYE-kor" (not "ɪkɚ" / "itcher").
    ichorPhonemes: "ˈaɪkɔːɹ",
  },
  pt: {
    name: "pt_BR-faber-medium",
    path: "pt/pt_BR/faber/medium/pt_BR-faber-medium",
    // Inline IPA phonemes for Brazilian Portuguese Piper so "Ichor" is "EYE-kor" (not "iʃˈor").
    ichorPhonemes: "ˈaɪkɔr",
  },
} as const

// Kirshenbaum inline phonemes for espeak-ng fallback ("EYE-kor").
const ESPEAK_ICHOR = {
  en: "[['aIkO:r]]",
  pt: "[['aIkOr]]",
} as const

type Engine =
  | { kind: "piper"; cmd: string[]; voicesDir: string; models: Record<"en" | "pt", { onnx: string; json: string; name: string }> }
  | { kind: "espeak"; cmd: string[] }

// --- CLI args ---

function parseArgs(argv: string[]) {
  let out = "/tmp/ichor-voice-set"
  let setPath = join(import.meta.dir, "set.json")
  let voicesDir: string | undefined
  let engine: "auto" | "piper" | "espeak" = "auto"
  let jobs = Math.min(4, Math.max(2, cpus().length))
  let only: Set<string> | undefined

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`)
      return argv[++i]!
    }
    if (a === "--out") out = resolve(next())
    else if (a === "--set") setPath = resolve(next())
    else if (a === "--voices") voicesDir = resolve(next())
    else if (a === "--engine") {
      const v = next()
      if (v !== "auto" && v !== "piper" && v !== "espeak") throw new Error(`Unknown engine: ${v}`)
      engine = v
    } else if (a === "--jobs") {
      const n = Number(next())
      if (!Number.isInteger(n) || n < 1 || n > 16) throw new Error(`Bad --jobs: ${n}`)
      jobs = n
    } else if (a === "--only") {
      only = new Set(next().split(",").map(s => s.trim()).filter(Boolean))
    } else if (a === "-h" || a === "--help") {
      console.log("Usage: bun deploy/voice/make.ts [--out /tmp/ichor-voice-set] [--set deploy/voice/set.json] [--voices <dir>] [--engine auto|piper|espeak] [--jobs 4] [--only id1,id2]")
      process.exit(0)
    } else {
      throw new Error(`Unknown argument: ${a}`)
    }
  }
  return { out, setPath, voicesDir, engine, jobs, only }
}

// --- Seeded PRNG & DSP ---

function hashSeed(base: number, key: string): number {
  let h = base >>> 0
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 16777619) >>> 0
  }
  return h >>> 0
}

/** Mulberry32 deterministic PRNG in [0, 1). */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function gaussian(rand: () => number): number {
  const u1 = Math.max(1e-7, rand())
  const u2 = rand()
  return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2)
}

/** Parses an uncompressed 16-bit PCM WAV buffer into mono float32 samples in [-1, 1]. */
export function decodeWav(buf: Uint8Array): { sampleRate: number; samples: Float32Array } {
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength)
  const tag = (at: number) => String.fromCharCode(buf[at]!, buf[at + 1]!, buf[at + 2]!, buf[at + 3]!)
  if (buf.byteLength < 44 || tag(0) !== "RIFF" || tag(8) !== "WAVE") {
    throw new Error("TTS did not produce a valid RIFF/WAVE file.")
  }

  let sampleRate = 0
  let channels = 0
  let bitsPerSample = 0
  let audioFormat = 0
  let dataStart = -1
  let dataSize = 0

  let pos = 12
  while (pos + 8 <= buf.byteLength) {
    const id = tag(pos)
    const size = view.getUint32(pos + 4, true)
    const body = pos + 8
    if (id === "fmt ") {
      audioFormat = view.getUint16(body, true)
      channels = view.getUint16(body + 2, true)
      sampleRate = view.getUint32(body + 4, true)
      bitsPerSample = view.getUint16(body + 14, true)
    } else if (id === "data") {
      dataStart = body
      dataSize = Math.min(size, buf.byteLength - body)
      break
    }
    pos = body + size + (size & 1)
  }

  if (audioFormat !== 1 || bitsPerSample !== 16 || !channels || !sampleRate || dataStart < 0) {
    throw new Error(`Unsupported WAV format: fmt=${audioFormat}, ch=${channels}, rate=${sampleRate}, bits=${bitsPerSample}`)
  }

  const frames = Math.floor(dataSize / (2 * channels))
  const samples = new Float32Array(frames)
  for (let i = 0; i < frames; i++) {
    let sum = 0
    for (let c = 0; c < channels; c++) {
      sum += view.getInt16(dataStart + (i * channels + c) * 2, true) / 32768
    }
    samples[i] = sum / channels
  }
  return { sampleRate, samples }
}

/** Encodes mono float32 samples into a 16-bit PCM WAV buffer at the given sample rate. */
export function encodeWav(samples: Float32Array, sampleRate = SAMPLE_RATE): Uint8Array {
  const dataSize = samples.length * 2
  const out = new Uint8Array(44 + dataSize)
  const view = new DataView(out.buffer)
  const putStr = (at: number, s: string) => { for (let i = 0; i < s.length; i++) out[at + i] = s.charCodeAt(i) }

  putStr(0, "RIFF")
  view.setUint32(4, 36 + dataSize, true)
  putStr(8, "WAVE")
  putStr(12, "fmt ")
  view.setUint32(16, 16, true) // PCM fmt chunk size
  view.setUint16(20, 1, true)  // PCM format
  view.setUint16(22, 1, true)  // mono
  view.setUint32(24, sampleRate, true)
  view.setUint32(28, sampleRate * 2, true) // byte rate
  view.setUint16(32, 2, true)  // block align
  view.setUint16(34, 16, true) // bits per sample
  putStr(36, "data")
  view.setUint32(40, dataSize, true)

  for (let i = 0; i < samples.length; i++) {
    const x = Math.max(-1, Math.min(1, samples[i]!))
    view.setInt16(44 + i * 2, x < 0 ? Math.round(x * 32768) : Math.round(x * 32767), true)
  }
  return out
}

/** Band-limited windowed-sinc (Lanczos-3) resampler for clean downsampling to 16 kHz. */
function resample(input: Float32Array, srcRate: number, dstRate: number): Float32Array {
  if (srcRate === dstRate || input.length === 0) return input
  const ratio = dstRate / srcRate
  const outLen = Math.max(1, Math.round(input.length * ratio))
  const out = new Float32Array(outLen)
  const cutoff = Math.min(1, ratio)
  const a = 3
  const support = a / cutoff

  for (let i = 0; i < outLen; i++) {
    const center = i / ratio
    const left = Math.max(0, Math.floor(center - support))
    const right = Math.min(input.length - 1, Math.ceil(center + support))
    let sum = 0
    let norm = 0
    for (let j = left; j <= right; j++) {
      const dx = (center - j) * cutoff
      let w: number
      if (Math.abs(dx) < 1e-8) {
        w = 1
      } else if (Math.abs(dx) < a) {
        const px = Math.PI * dx
        w = (Math.sin(px) / px) * (Math.sin(px / a) / (px / a))
      } else {
        w = 0
      }
      sum += input[j]! * w
      norm += w
    }
    out[i] = norm > 1e-8 ? sum / norm : 0
  }
  return out
}

/** Trims excess leading/trailing silence from a synthesized segment while keeping a short fade margin. */
function trimSilence(samples: Float32Array, sr = SAMPLE_RATE): Float32Array {
  const threshold = 0.004
  const pad = Math.round(sr * 0.025)
  let start = 0
  while (start < samples.length && Math.abs(samples[start]!) < threshold) start++
  let end = samples.length - 1
  while (end > start && Math.abs(samples[end]!) < threshold) end--
  if (start >= end) return new Float32Array(0)
  const from = Math.max(0, start - pad)
  const to = Math.min(samples.length, end + 1 + pad)
  const sliced = samples.slice(from, to)
  const fade = Math.min(Math.round(sr * 0.008), Math.floor(sliced.length / 4))
  for (let i = 0; i < fade; i++) {
    const g = i / fade
    sliced[i] = sliced[i]! * g
    sliced[sliced.length - 1 - i] = sliced[sliced.length - 1 - i]! * g
  }
  return sliced
}

/** Steady room/HVAC/street background noise (Paul Kellet pink noise + subtle 60/120 Hz hum + gentle air hiss). */
function makeSteadyNoise(length: number, rand: () => number): Float32Array {
  const out = new Float32Array(length)
  let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0
  const phase1 = rand() * Math.PI * 2
  const phase2 = rand() * Math.PI * 2
  for (let i = 0; i < length; i++) {
    const white = gaussian(rand) * 0.25
    b0 = 0.99886 * b0 + white * 0.0555179
    b1 = 0.99332 * b1 + white * 0.0750759
    b2 = 0.96900 * b2 + white * 0.1538520
    b3 = 0.86650 * b3 + white * 0.3104856
    b4 = 0.55000 * b4 + white * 0.5329522
    b5 = -0.7616 * b5 - white * 0.0168980
    const pink = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + white * 0.5362) * 0.14
    b6 = white * 0.115926
    const t = i / SAMPLE_RATE
    const hum = 0.06 * Math.sin(2 * Math.PI * 60 * t + phase1) + 0.03 * Math.sin(2 * Math.PI * 120 * t + phase2)
    out[i] = pink + hum + white * 0.05
  }
  return out
}

/** Synthetic multi-voice babble-like background noise (overlapping syllable-modulated formant bands + light room floor). */
function makeBabbleNoise(length: number, rand: () => number): Float32Array {
  const out = makeSteadyNoise(length, rand)
  for (let i = 0; i < length; i++) out[i] = out[i]! * 0.35

  const voices = 8
  for (let v = 0; v < voices; v++) {
    // Center frequency in speech formant band (350 Hz .. 2400 Hz) and syllabic modulation rate (3..6 Hz).
    const fc = 350 + rand() * 2050
    const q = 2.5 + rand() * 3.0
    const w0 = (2 * Math.PI * fc) / SAMPLE_RATE
    const alpha = Math.sin(w0) / (2 * q)
    const cosw0 = Math.cos(w0)
    const a0 = 1 + alpha
    const b0 = alpha / a0
    const b2 = -alpha / a0
    const a1 = (-2 * cosw0) / a0
    const a2 = (1 - alpha) / a0

    const syllHz = 2.8 + rand() * 3.4
    const burstHz = 0.35 + rand() * 0.55
    const pSyll = rand() * Math.PI * 2
    const pBurst = rand() * Math.PI * 2
    const f0 = 95 + rand() * 140
    const pF0 = rand() * Math.PI * 2

    let x1 = 0, x2 = 0, y1 = 0, y2 = 0
    for (let i = 0; i < length; i++) {
      const t = i / SAMPLE_RATE
      // Mix voiced pulse-like harmonic excitation + fricative noise.
      const buzz = Math.sin(2 * Math.PI * f0 * t + pF0) + 0.5 * Math.sin(4 * Math.PI * f0 * t + pF0)
      const x0 = 0.55 * gaussian(rand) + 0.45 * buzz
      const y0 = b0 * x0 + b2 * x2 - a1 * y1 - a2 * y2
      x2 = x1; x1 = x0; y2 = y1; y1 = y0

      const burst = Math.max(0, Math.sin(2 * Math.PI * burstHz * t + pBurst) + 0.25)
      const syll = 0.5 + 0.5 * Math.sin(2 * Math.PI * syllHz * t + pSyll)
      out[i] = out[i]! + (y0 * burst * syll) * 0.45
    }
  }
  return out
}

function activeSpeechRms(samples: Float32Array): number {
  const win = Math.round(SAMPLE_RATE * 0.02)
  let energy = 0
  let count = 0
  for (let i = 0; i + win <= samples.length; i += win) {
    let s = 0
    for (let j = 0; j < win; j++) {
      const v = samples[i + j]!
      s += v * v
    }
    const rms = Math.sqrt(s / win)
    if (rms > 0.01) {
      energy += s
      count += win
    }
  }
  return count > 0 ? Math.sqrt(energy / count) : 0
}

function fullRms(samples: Float32Array): number {
  if (!samples.length) return 0
  let s = 0
  for (let i = 0; i < samples.length; i++) s += samples[i]! * samples[i]!
  return Math.sqrt(s / samples.length)
}

function mixNoise(speech: Float32Array, spec: NoiseSpec | undefined, seed: number): Float32Array {
  if (!spec || spec.kind === "none") return speech
  const rand = mulberry32(seed)
  const noise = spec.kind === "steady" ? makeSteadyNoise(speech.length, rand) : makeBabbleNoise(speech.length, rand)
  const nRms = fullRms(noise)
  if (nRms < 1e-8) return speech

  let targetRms: number
  if (typeof spec.level === "number") {
    targetRms = spec.level
  } else {
    const sRms = activeSpeechRms(speech)
    const snrDb = spec.snrDb ?? 15
    targetRms = sRms > 0 ? sRms / Math.pow(10, snrDb / 20) : 0.04
  }

  const gain = targetRms / nRms
  const mixed = new Float32Array(speech.length)
  for (let i = 0; i < speech.length; i++) {
    let v = speech[i]! + noise[i]! * gain
    if (Math.abs(v) > 0.95) v = Math.sign(v) * (0.95 + 0.05 * Math.tanh((Math.abs(v) - 0.95) / 0.05))
    mixed[i] = v
  }
  return mixed
}

// --- Engine discovery & downloads ---

async function runCmd(cmd: string[], stdinText?: string): Promise<{ code: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn(cmd, {
    stdin: stdinText !== undefined ? new TextEncoder().encode(stdinText) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { code, stdout, stderr }
}

async function resolveNixBinary(pkg: string, bin: string): Promise<string[] | undefined> {
  if (!Bun.which("nix")) return undefined
  const r = await runCmd(["nix", "shell", pkg, "-c", "sh", "-c", `command -v ${bin}`])
  const path = r.stdout.trim().split("\n").at(-1)?.trim()
  if (r.code === 0 && path && existsSync(path)) return [path]
  return undefined
}

async function downloadFile(url: string, dest: string) {
  if (existsSync(dest) && Bun.file(dest).size > 0) return
  const r = await fetch(url, { redirect: "follow" })
  if (!r.ok) throw new Error(`Failed to download ${url} (HTTP ${r.status})`)
  await Bun.write(dest, await r.arrayBuffer())
}

async function ensurePiperVoices(voicesDir: string) {
  mkdirSync(voicesDir, { recursive: true })
  const out = {} as Record<"en" | "pt", { onnx: string; json: string; name: string }>
  await Promise.all((["en", "pt"] as const).map(async lang => {
    const v = PIPER_VOICES[lang]
    const onnx = join(voicesDir, `${v.name}.onnx`)
    const json = join(voicesDir, `${v.name}.onnx.json`)
    await Promise.all([
      downloadFile(`${HF_BASE}/${v.path}.onnx?download=true`, onnx),
      downloadFile(`${HF_BASE}/${v.path}.onnx.json?download=true`, json),
    ])
    out[lang] = { onnx, json, name: v.name }
  }))
  return out
}

async function resolveEngine(want: "auto" | "piper" | "espeak", explicitVoicesDir?: string): Promise<Engine> {
  const tryPiper = async (): Promise<string[] | undefined> => {
    const direct = Bun.which("piper")
    if (direct) return [direct]
    const fromNix = await resolveNixBinary("nixpkgs#piper-tts", "piper")
    if (fromNix) return fromNix
    if (Bun.which("uvx")) {
      const probe = await runCmd(["uvx", "--from", "piper-tts", "piper", "--help"])
      if (probe.code === 0) return ["uvx", "--from", "piper-tts", "piper"]
    }
    return undefined
  }
  const tryEspeak = async (): Promise<string[] | undefined> => {
    const direct = Bun.which("espeak-ng")
    if (direct) return [direct]
    return await resolveNixBinary("nixpkgs#espeak-ng", "espeak-ng")
  }

  if (want === "piper" || want === "auto") {
    const cmd = await tryPiper()
    if (cmd) {
      // Put downloads into a new empty folder of their own unless caller gave --voices.
      const voicesDir = explicitVoicesDir ?? mkdtempSync("/tmp/ichor-voice-models-")
      console.log(`Using piper (${cmd.join(" ")}); voices folder: ${voicesDir}`)
      const models = await ensurePiperVoices(voicesDir)
      return { kind: "piper", cmd, voicesDir, models }
    }
    if (want === "piper") throw new Error("Piper was requested but neither piper, nix shell nixpkgs#piper-tts, nor uvx piper-tts is available.")
  }

  const espeak = await tryEspeak()
  if (espeak) {
    console.log(`Piper unavailable; falling back to espeak-ng (${espeak.join(" ")})`)
    return { kind: "espeak", cmd: espeak }
  }
  throw new Error("No synthetic TTS engine found. Install Nix (for nixpkgs#piper-tts or nixpkgs#espeak-ng), piper, uv, or espeak-ng.")
}

// --- Ichor -> "EYE-kor" pronunciation substitution & verification ---

function prepareText(text: string, lang: "en" | "pt", engine: Engine["kind"]): string {
  const replacement = engine === "piper"
    ? `[[ ${PIPER_VOICES[lang].ichorPhonemes} ]]`
    : ESPEAK_ICHOR[lang]
  return text.replace(/\bIchor\b/g, replacement)
}

async function verifyIchorPronunciation(engine: Engine, tmpDir: string) {
  if (engine.kind === "piper") {
    for (const lang of ["en", "pt"] as const) {
      const spec = PIPER_VOICES[lang]
      const cfg = JSON.parse(readFileSync(engine.models[lang].json, "utf8")) as { phoneme_id_map?: Record<string, number[]> }
      const map = cfg.phoneme_id_map ?? {}
      for (const ch of spec.ichorPhonemes) {
        if (!(ch in map)) {
          throw new Error(`Piper ${lang} voice ${spec.name} is missing phoneme "${ch}" needed for Ichor ("EYE-kor").`)
        }
      }
      // Run Piper with --debug on substituted "Ichor" to confirm zero missing-phoneme warnings and non-empty audio.
      const wavPath = join(tmpDir, `check-ichor-${lang}.wav`)
      const input = prepareText("Ichor", lang, "piper")
      const r = await runCmd([...engine.cmd, "--model", engine.models[lang].onnx, "--output_file", wavPath, "--debug"], `${input}\n`)
      if (r.code !== 0 || !existsSync(wavPath)) {
        throw new Error(`Piper Ichor check failed (${lang}): ${r.stderr}`)
      }
      if (/Missing phoneme from id map/i.test(r.stderr)) {
        throw new Error(`Piper dropped a phoneme when saying Ichor (${lang}): ${r.stderr}`)
      }
      const decoded = decodeWav(new Uint8Array(readFileSync(wavPath)))
      if (decoded.samples.length < decoded.sampleRate * 0.15) {
        throw new Error(`Piper produced suspiciously short audio for Ichor (${lang}).`)
      }
      rmSync(wavPath, { force: true })
    }
    return `piper inline IPA: en=[[ ${PIPER_VOICES.en.ichorPhonemes} ]], pt=[[ ${PIPER_VOICES.pt.ichorPhonemes} ]]`
  }

  for (const lang of ["en", "pt"] as const) {
    const voice = lang === "en" ? "en-us" : "pt-br"
    const r = await runCmd([...engine.cmd, "-v", voice, "-q", "--ipa", prepareText("Ichor", lang, "espeak")])
    const ipa = r.stdout.trim()
    if (r.code !== 0 || !ipa.includes("aɪ") || !ipa.includes("k")) {
      throw new Error(`espeak-ng did not pronounce Ichor as EYE-kor (${lang}): got "${ipa}"`)
    }
  }
  return `espeak-ng Kirshenbaum: en=${ESPEAK_ICHOR.en}, pt=${ESPEAK_ICHOR.pt}`
}

// --- Segment synthesis ---

/**
 * Synthesizes a list of texts for one voice.
 * For Piper, batches all lines in a single process invocation via `--output-dir` so the ONNX model
 * is loaded once instead of once per segment (10x faster on 3-minute recordings).
 */
async function synthBatch(
  engine: Engine,
  voice: "en" | "pt",
  texts: readonly string[],
  workDir: string,
): Promise<Float32Array[]> {
  if (!texts.length) return []
  const prepared = texts.map(t => prepareText(t.replace(/\s+/g, " ").trim(), voice, engine.kind))

  if (engine.kind === "piper") {
    const batchDir = mkdtempSync(join(workDir, `piper-${voice}-`))
    try {
      const model = engine.models[voice].onnx
      const r = await runCmd(
        [...engine.cmd, "--model", model, "--output-dir", batchDir],
        `${prepared.join("\n")}\n`,
      )
      if (r.code !== 0) throw new Error(`piper failed (${voice}): ${r.stderr.slice(0, 400)}`)
      // Piper names files with monotonic_ns timestamps in input order.
      const files = Array.from(new Bun.Glob("*.wav").scanSync(batchDir)).sort((a, b) => {
        const na = BigInt(a.replace(/\.wav$/, ""))
        const nb = BigInt(b.replace(/\.wav$/, ""))
        return na < nb ? -1 : na > nb ? 1 : 0
      })
      if (files.length !== texts.length) {
        throw new Error(`piper produced ${files.length} WAV files for ${texts.length} lines (${voice}).`)
      }
      return files.map(f => {
        const raw = new Uint8Array(readFileSync(join(batchDir, f)))
        const decoded = decodeWav(raw)
        return trimSilence(resample(decoded.samples, decoded.sampleRate, SAMPLE_RATE), SAMPLE_RATE)
      })
    } finally {
      rmSync(batchDir, { recursive: true, force: true })
    }
  }

  const out: Float32Array[] = []
  const v = voice === "en" ? "en-us" : "pt-br"
  for (let i = 0; i < prepared.length; i++) {
    const tmpFile = join(workDir, `espeak-${voice}-${i}-${Math.random().toString(36).slice(2, 8)}.wav`)
    try {
      const r = await runCmd([...engine.cmd, "-v", v, "-w", tmpFile, prepared[i]!])
      if (r.code !== 0) throw new Error(`espeak-ng failed (${voice}): ${r.stderr.slice(0, 400)}`)
      const decoded = decodeWav(new Uint8Array(readFileSync(tmpFile)))
      out.push(trimSilence(resample(decoded.samples, decoded.sampleRate, SAMPLE_RATE), SAMPLE_RATE))
    } finally {
      rmSync(tmpFile, { force: true })
    }
  }
  return out
}

async function buildRecording(engine: Engine, rec: Recording, seed: number, outDir: string, tmpDir: string) {
  // Batch speech segments per language within this recording so each Piper model loads at most once per recording.
  const enIdx: number[] = []
  const enTexts: string[] = []
  const ptIdx: number[] = []
  const ptTexts: string[] = []
  for (let i = 0; i < rec.segments.length; i++) {
    const seg = rec.segments[i]!
    if (seg.voice === "en" && seg.text.trim()) { enIdx.push(i); enTexts.push(seg.text) }
    else if (seg.voice === "pt" && seg.text.trim()) { ptIdx.push(i); ptTexts.push(seg.text) }
  }

  const [enAudio, ptAudio] = await Promise.all([
    synthBatch(engine, "en", enTexts, tmpDir),
    synthBatch(engine, "pt", ptTexts, tmpDir),
  ])
  const byIndex = new Map<number, Float32Array>()
  enIdx.forEach((segIndex, k) => byIndex.set(segIndex, enAudio[k]!))
  ptIdx.forEach((segIndex, k) => byIndex.set(segIndex, ptAudio[k]!))

  const parts: Float32Array[] = []
  if (!rec.silenceOrNoise) {
    // 150 ms lead-in silence so initial plosives are never clipped.
    parts.push(new Float32Array(Math.round(SAMPLE_RATE * 0.15)))
  }

  for (let i = 0; i < rec.segments.length; i++) {
    const seg = rec.segments[i]!
    const audio = byIndex.get(i)
    if (audio) parts.push(audio)
    if (seg.pauseAfterMs > 0) {
      parts.push(new Float32Array(Math.round((seg.pauseAfterMs / 1000) * SAMPLE_RATE)))
    }
  }

  const totalSamples = parts.reduce((acc, p) => acc + p.length, 0)
  const clean = new Float32Array(totalSamples)
  let offset = 0
  for (const p of parts) {
    clean.set(p, offset)
    offset += p.length
  }

  const finalSamples = mixNoise(clean, rec.noise, hashSeed(seed, rec.id))
  const wav = encodeWav(finalSamples, SAMPLE_RATE)
  const filePath = join(outDir, `${rec.id}.wav`)
  writeFileSync(filePath, wav)

  return {
    id: rec.id,
    file: `${rec.id}.wav`,
    language: rec.language,
    durationMs: Math.round((finalSamples.length / SAMPLE_RATE) * 1000),
    sizeBytes: wav.byteLength,
    noise: rec.noise?.kind ?? "none",
  }
}

// --- Parallel worker pool ---

async function runPool<T, R>(items: readonly T[], jobs: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length)
  let next = 0
  const workers = Array.from({ length: Math.min(jobs, items.length) }, async () => {
    for (;;) {
      const idx = next++
      if (idx >= items.length) return
      results[idx] = await fn(items[idx]!)
    }
  })
  await Promise.all(workers)
  return results
}

// --- Main ---

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2))
  const set = JSON.parse(readFileSync(args.setPath, "utf8")) as VoiceSet
  const targets = args.only ? set.recordings.filter(r => args.only!.has(r.id)) : set.recordings
  if (!targets.length) throw new Error("No recordings matched.")

  mkdirSync(args.out, { recursive: true })
  const tmpDir = mkdtempSync("/tmp/ichor-voice-work-")
  const started = Date.now()
  try {
    const engine = await resolveEngine(args.engine, args.voicesDir)
    const ichorCheck = await verifyIchorPronunciation(engine, tmpDir)
    console.log(`Ichor pronunciation verified: ${ichorCheck}`)
    console.log(`Generating ${targets.length} recordings into ${args.out} (${args.jobs} workers)...`)

    const entries = await runPool(targets, args.jobs, async rec => {
      const t0 = Date.now()
      const info = await buildRecording(engine, rec, set.seed, args.out, tmpDir)
      console.log(`  ${info.id.padEnd(24)} ${(info.durationMs / 1000).toFixed(1).padStart(6)}s  ${(info.sizeBytes / 1024).toFixed(0).padStart(5)} KiB  (${Date.now() - t0} ms)`)
      return info
    })

    const manifest = {
      generatedAt: new Date().toISOString(),
      seed: set.seed,
      engine: engine.kind,
      voices: engine.kind === "piper" ? { en: engine.models.en.name, pt: engine.models.pt.name } : { en: "en-us", pt: "pt-br" },
      ichorCheck,
      sampleRate: SAMPLE_RATE,
      channels: 1,
      bitsPerSample: 16,
      recordings: entries,
    }
    writeFileSync(join(args.out, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`)
    console.log(`Done: ${entries.length} WAV files written to ${args.out} in ${((Date.now() - started) / 1000).toFixed(1)}s.`)
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}
