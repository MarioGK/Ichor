import { soundLimits, type SoundFileSpec } from "./sound.ts"
import { AudioUnavailable } from "./transcript-unavailable.ts"

const formats: Record<string, [string, ...string[]]> = {
  wav: ["audio/wav", "audio/x-wav", "audio/wave"],
  mp3: ["audio/mpeg", "audio/mp3"],
  m4a: ["audio/mp4", "audio/m4a", "audio/x-m4a"],
  mp4: ["audio/mp4"],
  aac: ["audio/aac", "audio/x-aac"],
  flac: ["audio/flac", "audio/x-flac"],
  ogg: ["audio/ogg"],
  webm: ["audio/webm"],
}

/** Apply the same provider limits before copying and again before MCP upload.
 * Hearing is checked separately against the recipient's actual probe. */
export function requireAudioFormat(file: SoundFileSpec, model: string, usedCount: number, usedBytes: number) {
  const ext = /\.([a-z0-9]+)$/i.exec(file.name)?.[1]?.toLowerCase()
  const types = ext && Object.hasOwn(formats, ext) ? formats[ext] : undefined
  if (!types?.includes(file.type.split(";")[0]!.trim().toLowerCase()) || !Number.isSafeInteger(file.size)) {
    throw new AudioUnavailable("The audio format or size is invalid.")
  }
  const decision = soundLimits({ file, model, usedCount, usedBytes })
  if (decision.way !== "sound") throw new AudioUnavailable(decision.why + ".")
  return types[0]
}
