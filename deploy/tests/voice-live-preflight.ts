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
  assert.throws(() => parseVoiceLiveArgs(["--unknown"]), /Unknown option/)
  assert.throws(() => parseVoiceLiveArgs(["--sound-model"]), /Missing value/)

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

  const badUrlRes = validateSpeechConfig({ env: { SPEECH: JSON.stringify({ url: "ftp://private.invalid/v1", token: fakeSecret }) } })
  assert.equal(badUrlRes.ok, false)
  if (!badUrlRes.ok) {
    assert.ok(!badUrlRes.error.includes("private.invalid"), "error leaked URL host")
    assert.ok(!badUrlRes.error.includes(fakeSecret), "error leaked token")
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
  assert.deepEqual(validateRuntimeTools({ pathEnv: "" }), ["bash", "git", "base64", "flock"])
  const partialBin = makeFakeBin("partial-bin", ["bash", "git"])
  assert.deepEqual(validateRuntimeTools({ pathEnv: partialBin }), ["base64", "flock"])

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
  assert.equal(validateRecordingFile(garbagePath, { label: "garbage" }).ok, false)

  const tooShortPath = join(tmp, "short.wav")
  writeFileSync(tooShortPath, makeToneWav(16_000, 0.05, 0.5))
  assert.equal(validateRecordingFile(tooShortPath, { label: "short" }).ok, false)

  const stereoPath = join(tmp, "stereo.wav")
  writeFileSync(stereoPath, makeStereoWav(16_000, 1.0))
  assert.equal(validateRecordingFile(stereoPath, { label: "stereo", require16kMono: true }).ok, false)

  assert.equal(validateRecordingFile(join(REPO, "deploy/voice/live-en.wav"), { label: "probe-22k", require16kMono: true }).ok, false)

  const truncPath = join(tmp, "trunc.wav")
  const full16k = makeToneWav(16_000, 1.0, 0.5)
  writeFileSync(truncPath, full16k.subarray(0, full16k.byteLength - 100))
  assert.equal(validateRecordingFile(truncPath, { label: "trunc", require16kMono: true }).ok, false)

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

  const goodBin = makeFakeBin("good-bin", ["bash", "git", "base64", "flock", "t3"])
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
  const supportBin = makeFakeBin("support-bin", ["bash", "base64", "flock"])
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
