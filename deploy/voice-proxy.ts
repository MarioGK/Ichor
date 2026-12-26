/** bun deploy/voice-proxy.ts — only the owner's speech service and the two committed recordings. */
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir, userInfo } from "node:os"
import { join } from "node:path"

const root = mkdtempSync(join(tmpdir(), "ichor-voice-proxy-"))
try {
  process.env.ICHOR_HOME = root
  process.env.ICHOR_EMPTY = "1"
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  if (!process.env.SPEECH && !process.env.SPEECH_FILE) {
    const homes = [homedir()]
    try { homes.push(userInfo().homedir) } catch {}
    for (const home of homes) {
      const file = join(home, ".config/ichor/speech.json")
      if (existsSync(file)) { process.env.SPEECH_FILE = file; break }
    }
  }
  const { speech, transcribe } = await import("../src/speech.ts")
  const { keep } = await import("../src/media.ts")
  if (!speech()) throw new Error()
  const cases = [
    ["en", /\bemerald submarine\b.*\bpier (?:42|forty[ -]two)\b.*\bsunrise\b/i],
    ["pt", /\bfarol dourado\b.*\bilha (?:19|dezenove)\b.*\btempestade\b/i],
  ] as const
  for (const [lang, expected] of cases) {
    const start = performance.now()
    const elapsed = () => Math.round(performance.now() - start)
    try {
      const name = `live-${lang}.wav`
      const bytes = await Bun.file(join(import.meta.dir, "voice", name)).bytes()
      const doc = await keep(bytes, { name, type: "audio/wav", by: "owner" })
      const words = (await transcribe(doc.id)).replace(/\s+/g, " ").trim()
      if (!expected.test(words)) throw new Error()
      console.log(`${lang} proxy ${elapsed()} ms — ${words}`)
    } catch {
      console.error(`${lang} proxy ${elapsed()} ms — transcription failed or did not match the recording.`)
      process.exitCode = 1
    }
  }
} catch {
  console.error("Cannot run the proxy proof. Check the configured SPEECH service.")
  process.exitCode = 1
} finally {
  rmSync(root, { recursive: true, force: true })
}
