/**
 * Offline unit and subprocess tests for `deploy/voice-live-preflight.ts` and `deploy/voice-live.ts`.
 * Never uses real T3 Code, live models, credentials, network, or private user files.
 */
import assert from "node:assert/strict"
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { encodeWav } from "../../src/wav.ts"
import {
  formatPreflightFailure,
  parseVoiceLiveArgs,
  resolveVoiceLiveEnv,
  runVoiceLivePreflight,
  validateRecordingFile,
  validateRuntimeTools,
  validateSpeechConfig,
  validateT3Runtime,
} from "../voice-live-preflight.ts"

const REPO = join(import.meta.dir, "..", "..")
const tmp = mkdtempSync(join(tmpdir(), "ichor-voice-live-preflight-"))

function makeToneWav(sampleRate: number, seconds: number, amplitude = 0.4): Uint8Array {
  const n = Math.round(sampleRate * seconds)
  const samples = new Float32Array(n)
  for (let i = 0; i < n; i++) samples[i] = amplitude * Math.sin((2 * Math.PI * 440 * i) / sampleRate)
  return encodeWav(samples, sampleRate)
}

function makeStereoWav(sampleRate: number, seconds: number): Uint8Array {
  const frames = Math.round(sampleRate * seconds)
  const buf = new ArrayBuffer(44 + frames * 4)
  const v = new DataView(buf)
  const put = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)) }
  put(0, "RIFF"); v.setUint32(4, 36 + frames * 4, true); put(8, "WAVE")
  put(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 2, true)
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 4, true)
  v.setUint16(32, 4, true); v.setUint16(34, 16, true)
  put(36, "data"); v.setUint32(40, frames * 4, true)
  for (let i = 0; i < frames; i++) {
    const s = Math.round(0.4 * Math.sin((2 * Math.PI * 440 * i) / sampleRate) * 32767)
    v.setInt16(44 + i * 4, s, true)
    v.setInt16(44 + i * 4 + 2, s, true)
  }
  return new Uint8Array(buf)
}

function makeFloat32Wav(sampleRate: number, seconds: number, amplitude = 0.4): Uint8Array {
  const frames = Math.round(sampleRate * seconds)
  const buf = new ArrayBuffer(44 + frames * 4)
  const v = new DataView(buf)
  const put = (o: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)) }
  put(0, "RIFF"); v.setUint32(4, 36 + frames * 4, true); put(8, "WAVE")
  put(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 3, true); v.setUint16(22, 1, true)
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 4, true)
  v.setUint16(32, 4, true); v.setUint16(34, 32, true)
  put(36, "data"); v.setUint32(40, frames * 4, true)
  for (let i = 0; i < frames; i++) {
    v.setFloat32(44 + i * 4, amplitude * Math.sin((2 * Math.PI * 440 * i) / sampleRate), true)
  }
  return new Uint8Array(buf)
}

function appendChunk(wav: Uint8Array, id: string, declaredSize: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(wav.byteLength + 8 + payload.byteLength)
  out.set(wav, 0)
  const v = new DataView(out.buffer, out.byteOffset, out.byteLength)
  const off = wav.byteLength
  for (let i = 0; i < 4; i++) v.setUint8(off + i, id.charCodeAt(i))
  v.setUint32(off + 4, declaredSize, true)
  out.set(payload, off + 8)
  v.setUint32(4, out.byteLength - 8, true)
  return out
}

function writeExe(path: string, body: string) {
  writeFileSync(path, body)
  chmodSync(path, 0o755)
}

function makeFakeT3Home(name: string, runtimeJson: string, withVersionedBin?: string): string {
  const dir = join(tmp, name)
  mkdirSync(join(dir, "userdata"), { recursive: true })
  writeFileSync(join(dir, "userdata", "server-runtime.json"), runtimeJson)
  if (withVersionedBin) {
    const binDir = join(dir, "runtime", "versions", withVersionedBin)
    mkdirSync(binDir, { recursive: true })
    writeExe(join(binDir, "t3"), "#!/bin/sh\nexit 0\n")
  }
  return dir
}

function makeFakeBin(name: string, tools: readonly string[], sentinel?: string): string {
  const dir = join(tmp, name)
  mkdirSync(dir, { recursive: true })
  for (const t of tools) {
    const p = join(dir, t)
    if (sentinel) {
      writeExe(p, `#!/bin/sh\necho "${t}" >> "${sentinel}"\nexit 99\n`)
    } else {
      const real = Bun.which(t)
      if (real) symlinkSync(real, p)
      else writeExe(p, "#!/bin/sh\nexit 0\n")
    }
  }
  return dir
}

try {
  // 1. CLI arg parsing
  const def = parseVoiceLiveArgs([])
  assert.equal(def.soundModelExplicit, false)
  assert.equal(def.wordsModelExplicit, false)
  assert.equal(parseVoiceLiveArgs(["--help"]).help, true)
  const custom = parseVoiceLiveArgs(["--sound-model", "antigravity/gemini-4-neon", "--words-model", "codex/gpt-6.3-astra"])
  assert.equal(custom.soundModel, "antigravity/gemini-4-neon")
  assert.equal(custom.wordsModel, "codex/gpt-6.3-astra")
  assert.equal(custom.soundModelExplicit, true)
  assert.equal(custom.wordsModelExplicit, true)
  assert.throws(() => parseVoiceLiveArgs(["--unknown"]), /Unknown option: --unknown/)
  assert.throws(() => parseVoiceLiveArgs(["--sound-model"]), /Missing value/)
  assert.throws(() => parseVoiceLiveArgs(["--token=sk_live_MUST_NOT_LEAK_9876543210"]), err => {
    assert.ok(err instanceof Error)
    assert.ok(!err.message.includes("sk_live_MUST_NOT_LEAK_9876543210"))
    assert.ok(!err.message.includes("--token"))
    assert.match(err.message, /Unknown option: \(hidden\)/)
    return true
  })
  assert.throws(() => parseVoiceLiveArgs(["sk_live_MUST_NOT_LEAK_9876543210"]), err => {
    assert.ok(err instanceof Error)
    assert.ok(!err.message.includes("sk_live_MUST_NOT_LEAK_9876543210"))
    assert.match(err.message, /Unknown option: \(hidden\)/)
    return true
  })
  assert.throws(() => parseVoiceLiveArgs(["--sound-model=hunter2secret"]), err => {
    assert.ok(err instanceof Error)
    assert.ok(!err.message.includes("hunter2secret"))
    assert.match(err.message, /Unknown option: \(hidden\)/)
    return true
  })

  // 2. Environment resolution preserves explicit empty env vars
  const realHome = join(tmp, "real-home")
  const curHome = join(tmp, "cur-home")
  mkdirSync(join(realHome, ".config", "ichor"), { recursive: true })
  mkdirSync(join(realHome, ".t3", "userdata"), { recursive: true })
  mkdirSync(curHome, { recursive: true })
  writeFileSync(join(realHome, ".t3", "userdata", "server-runtime.json"), JSON.stringify({ serverVersion: "0.1.19" }))
  const realSpeechPath = join(realHome, ".config", "ichor", "speech.json")
  writeFileSync(realSpeechPath, JSON.stringify({ url: "http://127.0.0.1:1/v1" }))

  const autoRes = resolveVoiceLiveEnv({}, [curHome, realHome], realHome, curHome)
  assert.equal(autoRes.useRealHome, true)
  assert.equal(autoRes.t3Home, join(realHome, ".t3"))
  assert.equal(autoRes.speechFile, realSpeechPath)

  const emptyExplicit = resolveVoiceLiveEnv({ T3CODE_HOME: "", SPEECH: "", SPEECH_FILE: undefined }, [curHome, realHome], realHome, curHome)
  assert.equal(emptyExplicit.useRealHome, false)
  assert.equal(emptyExplicit.t3Home, "")
  assert.equal(emptyExplicit.speechFile, undefined)

  const emptyFileExplicit = resolveVoiceLiveEnv({ SPEECH_FILE: "" }, [curHome, realHome], realHome, curHome)
  assert.equal(emptyFileExplicit.speechFile, "")

  // 3. Speech config validation never leaks raw input, URLs, or tokens
  const fakeSecret = "sk_live_MUST_NOT_LEAK_9876543210"
  const fakeUrl = "https://private-stt.invalid:8443/v1"
  assert.equal(validateSpeechConfig({ env: {}, homes: [curHome] }).ok, false)

  const emptySpeechRes = validateSpeechConfig({ env: { SPEECH: "" }, homes: [realHome] })
  assert.equal(emptySpeechRes.ok, false)
  assert.match(!emptySpeechRes.ok ? emptySpeechRes.error : "", /SPEECH is empty/)

  const badJsonRes = validateSpeechConfig({ env: { SPEECH: `{${fakeSecret}` } })
  assert.equal(badJsonRes.ok, false)
  if (!badJsonRes.ok) {
    assert.ok(!badJsonRes.error.includes(fakeSecret), "error leaked raw secret")
    assert.match(badJsonRes.error, /not valid JSON/)
  }

  for (const badUrl of [
    "ftp://private.invalid/v1",
    "HTTPS://private.invalid/v1",
    "HTTP://private.invalid/v1",
    "Http://private.invalid/v1",
    " https://private.invalid/v1",
    "\thttps://private.invalid/v1",
    "https://private.invalid/v1 ",
    "https://private.invalid/v1\n",
    "https://private.invalid/\tv1",
    "https://",
    "http://:8080/v1",
  ]) {
    const res = validateSpeechConfig({ env: { SPEECH: JSON.stringify({ url: badUrl, token: fakeSecret }) } })
    assert.equal(res.ok, false, `expected invalid url to fail: ${JSON.stringify(badUrl)}`)
    if (!res.ok) {
      assert.ok(!res.error.includes("private.invalid"), `error leaked URL host for ${JSON.stringify(badUrl)}`)
      assert.ok(!res.error.includes(fakeSecret), `error leaked token for ${JSON.stringify(badUrl)}`)
    }
  }

  const badTokenType = validateSpeechConfig({ env: { SPEECH: JSON.stringify({ url: fakeUrl, token: 123 }) } })
  assert.equal(badTokenType.ok, false)

  const badModelType = validateSpeechConfig({ env: { SPEECH: JSON.stringify({ url: fakeUrl, model: {} }) } })
  assert.equal(badModelType.ok, false)

  const missingFileRes = validateSpeechConfig({ env: { SPEECH_FILE: join(tmp, "missing-speech.json") } })
  assert.equal(missingFileRes.ok, false)

  const validEnvRes = validateSpeechConfig({ env: { SPEECH: JSON.stringify({ url: fakeUrl, token: fakeSecret }) } })
  assert.deepEqual(validEnvRes, { ok: true, source: "env" })

  const validFileRes = validateSpeechConfig({ env: { SPEECH_FILE: realSpeechPath } })
  assert.deepEqual(validFileRes, { ok: true, source: "file" })

  const fallbackRes = validateSpeechConfig({ env: {}, homes: [curHome, realHome] })
  assert.deepEqual(fallbackRes, { ok: true, source: "file" })

  // 4. Runtime tools check
  const allTools = ["bash", "git", "base64", "flock", "timeout", "head", "sed"]
  assert.deepEqual(validateRuntimeTools({ pathEnv: "" }), allTools)
  const partialBin = makeFakeBin("partial-bin", ["bash", "git"])
  assert.deepEqual(validateRuntimeTools({ pathEnv: partialBin }), ["base64", "flock", "timeout", "head", "sed"])
  for (const omit of ["timeout", "head", "sed"]) {
    const bin = makeFakeBin(`omit-${omit}`, allTools.filter(t => t !== omit))
    assert.deepEqual(validateRuntimeTools({ pathEnv: bin }), [omit])
  }

  // 5. T3 runtime validation
  assert.equal(validateT3Runtime({ t3Home: "", pathEnv: "" }).ok, false)
  assert.equal(validateT3Runtime({ t3Home: join(tmp, "no-t3"), pathEnv: "" }).ok, false)

  const corruptT3 = makeFakeT3Home("t3-corrupt", "{bad json")
  assert.equal(validateT3Runtime({ t3Home: corruptT3, pathEnv: "" }).ok, false)

  const badVerT3 = makeFakeT3Home("t3-badver", JSON.stringify({ serverVersion: "../escape" }))
  assert.equal(validateT3Runtime({ t3Home: badVerT3, pathEnv: "" }).ok, false)

  const noBinT3 = makeFakeT3Home("t3-nobin", JSON.stringify({ serverVersion: "0.1.19" }))
  assert.equal(validateT3Runtime({ t3Home: noBinT3, pathEnv: "" }).ok, false)

  const verBinT3 = makeFakeT3Home("t3-verbin", JSON.stringify({ serverVersion: "0.1.19" }), "0.1.19")
  assert.equal(validateT3Runtime({ t3Home: verBinT3, pathEnv: "" }).ok, true)

  const prettyT3 = makeFakeT3Home("t3-pretty", '{\n  "serverVersion": "0.1.19"\n}', "0.1.19")
  const prettyFail = validateT3Runtime({ t3Home: prettyT3, pathEnv: "" })
  assert.equal(prettyFail.ok, false)
  assert.match(!prettyFail.ok ? prettyFail.error : "", /pretty-printed/)

  const pathT3Bin = makeFakeBin("t3-path-bin", ["t3"])
  assert.equal(validateT3Runtime({ t3Home: prettyT3, pathEnv: pathT3Bin }).ok, true)
  assert.equal(validateT3Runtime({ t3Home: noBinT3, pathEnv: pathT3Bin }).ok, true)

  // 6. Recording validation: real committed WAVs pass, bad/silent/wrong-format WAVs fail
  assert.equal(validateRecordingFile(join(REPO, "deploy/voice/live-en.wav"), { label: "EN" }).ok, true)
  assert.equal(validateRecordingFile(join(REPO, "deploy/voice/live-pt.wav"), { label: "PT" }).ok, true)
  assert.equal(validateRecordingFile(join(REPO, "src/hearing-probe.wav"), { label: "probe", require16kMono: true }).ok, true)

  const silentPath = join(tmp, "silent.wav")
  writeFileSync(silentPath, makeToneWav(16_000, 1.0, 0))
  assert.equal(validateRecordingFile(silentPath, { label: "silent" }).ok, false)

  const garbagePath = join(tmp, "garbage.wav")
  writeFileSync(garbagePath, "not a wav file")
  const garbageRes = validateRecordingFile(garbagePath, { label: "garbage" })
  assert.equal(garbageRes.ok, false)
  if (!garbageRes.ok) assert.ok(!/16-bit PCM mono/i.test(garbageRes.error), `misleading format error: ${garbageRes.error}`)

  const tooShortPath = join(tmp, "short.wav")
  writeFileSync(tooShortPath, makeToneWav(16_000, 0.05, 0.5))
  assert.equal(validateRecordingFile(tooShortPath, { label: "short" }).ok, false)

  const stereoPath = join(tmp, "stereo.wav")
  writeFileSync(stereoPath, makeStereoWav(16_000, 1.0))
  assert.equal(validateRecordingFile(stereoPath, { label: "stereo" }).ok, true)
  assert.equal(validateRecordingFile(stereoPath, { label: "stereo", require16kMono: true }).ok, false)

  const floatPath = join(tmp, "float32.wav")
  writeFileSync(floatPath, makeFloat32Wav(22_050, 0.5, 0.5))
  assert.equal(validateRecordingFile(floatPath, { label: "float32" }).ok, true)
  assert.equal(validateRecordingFile(floatPath, { label: "float32", require16kMono: true }).ok, false)

  assert.equal(validateRecordingFile(join(REPO, "deploy/voice/live-en.wav"), { label: "probe-22k", require16kMono: true }).ok, false)

  // Chunk-bounds validation applies to ALL WAV files, not just require16kMono
  const trunc16kPath = join(tmp, "trunc-16k.wav")
  const full16k = makeToneWav(16_000, 1.0, 0.5)
  writeFileSync(trunc16kPath, full16k.subarray(0, full16k.byteLength - 100))
  assert.equal(validateRecordingFile(trunc16kPath, { label: "trunc-16k", require16kMono: true }).ok, false)

  const liveEnBytes = new Uint8Array(readFileSync(join(REPO, "deploy/voice/live-en.wav")))
  const truncLiveEnPath = join(tmp, "trunc-live-en.wav")
  writeFileSync(truncLiveEnPath, liveEnBytes.subarray(0, liveEnBytes.byteLength - 100))
  assert.equal(validateRecordingFile(truncLiveEnPath, { label: "trunc-live-en" }).ok, false)

  const badExtraChunk22k = join(tmp, "bad-extra-22k.wav")
  writeFileSync(badExtraChunk22k, appendChunk(makeToneWav(22_050, 0.5, 0.5), "JUNK", 64, new Uint8Array(4)))
  assert.equal(validateRecordingFile(badExtraChunk22k, { label: "bad-extra-22k" }).ok, false)

  const badExtraChunk16k = join(tmp, "bad-extra-16k.wav")
  writeFileSync(badExtraChunk16k, appendChunk(makeToneWav(16_000, 0.5, 0.5), "JUNK", 64, new Uint8Array(4)))
  assert.equal(validateRecordingFile(badExtraChunk16k, { label: "bad-extra-16k", require16kMono: true }).ok, false)

  const oddChunkNoPad = join(tmp, "odd-nopad.wav")
  writeFileSync(oddChunkNoPad, appendChunk(makeToneWav(22_050, 0.5, 0.5), "JUNK", 3, new Uint8Array([1, 2, 3])))
  assert.equal(validateRecordingFile(oddChunkNoPad, { label: "odd-nopad" }).ok, true)

  const oddChunkWithPad = join(tmp, "odd-pad.wav")
  writeFileSync(oddChunkWithPad, appendChunk(makeToneWav(22_050, 0.5, 0.5), "JUNK", 3, new Uint8Array([1, 2, 3, 0])))
  assert.equal(validateRecordingFile(oddChunkWithPad, { label: "odd-pad" }).ok, true)

  const trailingGarbagePath = join(tmp, "trailing-garbage.wav")
  const base22k = makeToneWav(22_050, 0.5, 0.5)
  const withTrail = new Uint8Array(base22k.byteLength + 2)
  withTrail.set(base22k, 0)
  new DataView(withTrail.buffer).setUint32(4, withTrail.byteLength - 8, true)
  writeFileSync(trailingGarbagePath, withTrail)
  assert.equal(validateRecordingFile(trailingGarbagePath, { label: "trailing-garbage" }).ok, false)

  const trailingOneBytePath = join(tmp, "trailing-1byte.wav")
  const with1Byte = new Uint8Array(base22k.byteLength + 1)
  with1Byte.set(base22k, 0)
  new DataView(with1Byte.buffer).setUint32(4, with1Byte.byteLength - 8, true)
  writeFileSync(trailingOneBytePath, with1Byte)
  assert.equal(validateRecordingFile(trailingOneBytePath, { label: "trailing-1byte" }).ok, false)

  const unindexedTailPath = join(tmp, "unindexed-tail.wav")
  const withUnindexed = new Uint8Array(base22k.byteLength + 4)
  withUnindexed.set(base22k, 0)
  writeFileSync(unindexedTailPath, withUnindexed)
  assert.equal(validateRecordingFile(unindexedTailPath, { label: "unindexed-tail" }).ok, false)

  const badRiffSizePath = join(tmp, "bad-riff-size.wav")
  const badRiff = base22k.slice()
  new DataView(badRiff.buffer).setUint32(4, badRiff.byteLength + 16, true)
  writeFileSync(badRiffSizePath, badRiff)
  assert.equal(validateRecordingFile(badRiffSizePath, { label: "bad-riff-size" }).ok, false)

  const misalignedDataPath = join(tmp, "misaligned-data.wav")
  const misaligned = base22k.slice()
  const misView = new DataView(misaligned.buffer)
  misView.setUint32(40, misView.getUint32(40, true) - 1, true)
  misView.setUint32(4, misView.getUint32(4, true) - 1, true)
  writeFileSync(misalignedDataPath, misaligned.subarray(0, misaligned.byteLength - 1))
  assert.equal(validateRecordingFile(misalignedDataPath, { label: "misaligned-data" }).ok, false)

  const badByteRatePath = join(tmp, "bad-byterate.wav")
  const badRate = base22k.slice()
  new DataView(badRate.buffer).setUint32(28, 99999, true)
  writeFileSync(badByteRatePath, badRate)
  assert.equal(validateRecordingFile(badByteRatePath, { label: "bad-byterate" }).ok, false)

  const badByteRate16kPath = join(tmp, "bad-byterate-16k.wav")
  const badRate16k = full16k.slice()
  new DataView(badRate16k.buffer).setUint32(28, 99999, true)
  writeFileSync(badByteRate16kPath, badRate16k)
  assert.equal(validateRecordingFile(badByteRate16kPath, { label: "bad-byterate-16k", require16kMono: true }).ok, false)

  const dupDataPath = join(tmp, "dup-data.wav")
  writeFileSync(dupDataPath, appendChunk(base22k, "data", 4, new Uint8Array(4)))
  assert.equal(validateRecordingFile(dupDataPath, { label: "dup-data" }).ok, false)

  assert.equal(validateRecordingFile(join(tmp, "nonexistent.wav"), { label: "missing" }).ok, false)

  // 7. Full preflight aggregates problems and succeeds on valid fixture inputs
  const multiFail = runVoiceLivePreflight({
    args: { soundModel: "bad", wordsModel: "also-bad" },
    env: { ICHOR_EMPTY: "0" },
    homes: [curHome],
    t3Home: join(tmp, "missing-t3"),
    pathEnv: "",
    requireEmptyEnv: true,
    recordings: [{ id: "missing", path: join(tmp, "missing.wav"), label: "missing" }],
  })
  assert.equal(multiFail.ok, false)
  if (!multiFail.ok) {
    const formatted = formatPreflightFailure(multiFail.problems)
    assert.match(formatted, /ICHOR_EMPTY=1/)
    assert.match(formatted, /Invalid --sound-model/)
    assert.match(formatted, /Invalid --words-model/)
    assert.match(formatted, /SPEECH proxy is not configured/)
    assert.match(formatted, /Missing required runtime tool/)
    assert.match(formatted, /No running T3 Code server/)
    assert.match(formatted, /Missing or unreadable missing recording/)
  }

  const goodBin = makeFakeBin("good-bin", ["bash", "git", "base64", "flock", "timeout", "head", "sed", "t3"])
  const validPf = runVoiceLivePreflight({
    args: def,
    env: { ICHOR_EMPTY: "1", SPEECH: JSON.stringify({ url: fakeUrl }) },
    t3Home: noBinT3,
    pathEnv: goodBin,
    requireEmptyEnv: true,
    recordings: [
      { id: "live-en", path: join(REPO, "deploy/voice/live-en.wav"), label: "English test" },
      { id: "live-pt", path: join(REPO, "deploy/voice/live-pt.wav"), label: "Portuguese test" },
      { id: "hearing-probe", path: join(REPO, "src/hearing-probe.wav"), label: "hearing probe", require16kMono: true },
    ],
  })
  assert.equal(validPf.ok, true)
  if (validPf.ok) assert.equal(validPf.recordings.size, 3)

  // 8. Subprocess proofs: deploy/voice-live.ts fails BEFORE invoking t3 or git
  const sentinel = join(tmp, "invoked.log")
  const trapBin = makeFakeBin("trap-bin", ["t3", "git"], sentinel)
  const supportBin = makeFakeBin("support-bin", ["bash", "base64", "flock", "timeout", "head", "sed"])
  const trapPath = `${trapBin}:${supportBin}`
  const goodT3 = makeFakeT3Home("sub-t3", JSON.stringify({ serverVersion: "0.1.19" }))

  const runCli = (argv: string[], extraEnv: Record<string, string>) => {
    const baseEnv: Record<string, string> = {
      PATH: trapPath,
      HOME: curHome,
      T3CODE_HOME: goodT3,
      ...extraEnv,
    }
    return Bun.spawnSync([process.execPath, join(REPO, "deploy/voice-live.ts"), ...argv], {
      cwd: REPO,
      env: baseEnv,
      stdout: "pipe",
      stderr: "pipe",
    })
  }

  const helpRes = runCli(["--help"], { SPEECH: JSON.stringify({ url: fakeUrl }) })
  assert.equal(helpRes.exitCode, 0)

  const badFlag = runCli(["--bogus"], { SPEECH: JSON.stringify({ url: fakeUrl }) })
  assert.equal(badFlag.exitCode, 1)
  assert.match(badFlag.stderr.toString(), /Unknown option: --bogus/)

  const badModel = runCli(["--sound-model", "not-a-key"], { SPEECH: JSON.stringify({ url: fakeUrl }) })
  assert.equal(badModel.exitCode, 1)
  assert.match(badModel.stderr.toString(), /Invalid --sound-model/)

  const secretSoundModel = runCli(["--sound-model", fakeSecret], { SPEECH: JSON.stringify({ url: fakeUrl }) })
  assert.equal(secretSoundModel.exitCode, 1)
  assert.match(secretSoundModel.stderr.toString(), /Invalid --sound-model/)
  assert.ok(!secretSoundModel.stderr.toString().includes(fakeSecret), "CLI leaked --sound-model secret")

  const secretWordsModel = runCli(["--words-model", fakeSecret], { SPEECH: JSON.stringify({ url: fakeUrl }) })
  assert.equal(secretWordsModel.exitCode, 1)
  assert.match(secretWordsModel.stderr.toString(), /Invalid --words-model/)
  assert.ok(!secretWordsModel.stderr.toString().includes(fakeSecret), "CLI leaked --words-model secret")

  const secretFlag = runCli([`--token=${fakeSecret}`], { SPEECH: JSON.stringify({ url: fakeUrl }) })
  assert.equal(secretFlag.exitCode, 1)
  assert.match(secretFlag.stderr.toString(), /Unknown option: \(hidden\)/)
  assert.ok(!secretFlag.stderr.toString().includes(fakeSecret), "CLI leaked flag secret")

  const secretPos = runCli([fakeSecret], { SPEECH: JSON.stringify({ url: fakeUrl }) })
  assert.equal(secretPos.exitCode, 1)
  assert.match(secretPos.stderr.toString(), /Unknown option: \(hidden\)/)
  assert.ok(!secretPos.stderr.toString().includes(fakeSecret), "CLI leaked positional secret")

  const secretUrlFlag = runCli(["--url=https://user:secretpass@private.invalid/v1"], { SPEECH: JSON.stringify({ url: fakeUrl }) })
  assert.equal(secretUrlFlag.exitCode, 1)
  assert.ok(!secretUrlFlag.stderr.toString().includes("secretpass"), "CLI leaked URL password")
  assert.ok(!secretUrlFlag.stderr.toString().includes("private.invalid"), "CLI leaked URL host")

  const uppercaseSpeech = runCli([], { SPEECH: JSON.stringify({ url: "HTTPS://private-stt.invalid:8443/v1", token: fakeSecret }) })
  assert.equal(uppercaseSpeech.exitCode, 1)
  assert.ok(!uppercaseSpeech.stderr.toString().includes("private-stt.invalid"), "CLI leaked uppercase URL host")
  assert.ok(!uppercaseSpeech.stderr.toString().includes(fakeSecret), "CLI leaked uppercase URL token")

  const paddedSpeech = runCli([], { SPEECH: JSON.stringify({ url: " https://private-stt.invalid:8443/v1", token: fakeSecret }) })
  assert.equal(paddedSpeech.exitCode, 1)
  assert.ok(!paddedSpeech.stderr.toString().includes("private-stt.invalid"), "CLI leaked padded URL host")
  assert.ok(!paddedSpeech.stderr.toString().includes(fakeSecret), "CLI leaked padded URL token")

  const noSpeech = runCli([], { SPEECH: "" })
  assert.equal(noSpeech.exitCode, 1)
  assert.match(noSpeech.stderr.toString(), /SPEECH is empty/)

  const badSpeech = runCli([], { SPEECH: `{${fakeSecret}` })
  assert.equal(badSpeech.exitCode, 1)
  assert.ok(!badSpeech.stderr.toString().includes(fakeSecret), "CLI leaked secret on stderr")
  assert.ok(!badSpeech.stdout.toString().includes(fakeSecret), "CLI leaked secret on stdout")

  const noSpeechFile = runCli([], { SPEECH_FILE: join(tmp, "absent.json") })
  assert.equal(noSpeechFile.exitCode, 1)
  assert.match(noSpeechFile.stderr.toString(), /SPEECH_FILE does not exist/)

  const noT3 = runCli([], { T3CODE_HOME: join(tmp, "absent-t3"), SPEECH: JSON.stringify({ url: fakeUrl }) })
  assert.equal(noT3.exitCode, 1)
  assert.match(noT3.stderr.toString(), /No running T3 Code server/)

  const badT3 = runCli([], { T3CODE_HOME: corruptT3, SPEECH: JSON.stringify({ url: fakeUrl }) })
  assert.equal(badT3.exitCode, 1)
  assert.match(badT3.stderr.toString(), /not valid JSON/)

  const missingTools = runCli([], { PATH: supportBin, SPEECH: JSON.stringify({ url: fakeUrl }) })
  assert.equal(missingTools.exitCode, 1)
  assert.match(missingTools.stderr.toString(), /Missing required runtime tool/)

  for (const omit of ["timeout", "head", "sed"]) {
    const noToolBin = makeFakeBin(`cli-no-${omit}`, ["bash", "base64", "flock", "timeout", "head", "sed"].filter(t => t !== omit))
    const res = runCli([], { PATH: `${trapBin}:${noToolBin}`, SPEECH: JSON.stringify({ url: fakeUrl }) })
    assert.equal(res.exitCode, 1, `expected exit 1 when ${omit} is missing`)
    assert.match(res.stderr.toString(), new RegExp(`Missing required runtime tool.*\\b${omit}\\b`))
  }

  const missingWork = runCli([], {
    ICHOR_VOICE_LIVE_RUN: "1",
    ICHOR_EMPTY: "1",
    SPEECH: JSON.stringify({ url: fakeUrl }),
  })
  assert.equal(missingWork.exitCode, 1)
  assert.match(missingWork.stderr.toString(), /ICHOR_VOICE_LIVE_WORK/)

  const missingEmpty = runCli([], {
    ICHOR_VOICE_LIVE_RUN: "1",
    ICHOR_VOICE_LIVE_WORK: tmp,
    ICHOR_EMPTY: "0",
    SPEECH: JSON.stringify({ url: fakeUrl }),
  })
  assert.equal(missingEmpty.exitCode, 1)
  assert.match(missingEmpty.stderr.toString(), /ICHOR_EMPTY=1/)

  assert.equal(existsSync(sentinel), false, `Expected t3/git never to be invoked, got: ${existsSync(sentinel) ? readFileSync(sentinel, "utf8") : ""}`)

  // 9. Preserve explicit app hearing pause (read-only assertion)
  const modelOrder = readFileSync(join(REPO, "src/orders/model.ts"), "utf8")
  assert.match(modelOrder, /"model\.hear"\(\)\s*\{\s*no\("Model hearing checks are paused\."\)\s*\}/)

  console.log("Voice live preflight blocks missing proxy, recordings, and runtime before any T3/git/model call.")
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
