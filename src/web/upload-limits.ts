/** Tiny pre-upload size refusal helper kept out of upload.ts so >500 MB checks make zero requests. */
import { ATTACHMENT_MAX_BYTES } from "../limits.ts"

const VIDEO_EXT = /\.(mp4|m4v|mov|webm|mkv|avi|3gp)$/i
const AUDIO_EXT = /\.(mp3|m4a|wav|ogg|opus|flac|aac|weba)$/i
const IMAGE_OR_DOC_EXT = /\.(png|jpe?g|gif|webp|avif|heic|heif|pdf|txt|md)$/i

function formatMb(bytes: number): string {
  const mb = bytes / (1024 * 1024)
  const limitMb = ATTACHMENT_MAX_BYTES / (1024 * 1024)
  if (bytes > ATTACHMENT_MAX_BYTES && mb < limitMb + 0.5) return `${(Math.ceil(mb * 10) / 10).toFixed(1)} MB`
  return mb >= 10 || Math.abs(mb - Math.round(mb)) < 0.05 ? `${Math.round(mb)} MB` : `${mb.toFixed(1)} MB`
}

/** Plain pre-upload refusal for files larger than ATTACHMENT_MAX_BYTES. */
export function tooLargeMessage(bytes: number, type = "", name = ""): string {
  const limit = formatMb(ATTACHMENT_MAX_BYTES)
  const actual = formatMb(bytes)
  let tip = "Shorten the video or send a smaller one."
  if (type.startsWith("audio/") || (!type && AUDIO_EXT.test(name))) {
    tip = "Shorten the recording or send a smaller one."
  } else if (
    type.startsWith("image/") ||
    type === "application/pdf" ||
    type.startsWith("text/") ||
    (!type && IMAGE_OR_DOC_EXT.test(name) && !VIDEO_EXT.test(name))
  ) {
    tip = "Send a smaller file."
  }
  return `This file is ${actual}. Ichor takes at most ${limit}. ${tip}`
}
