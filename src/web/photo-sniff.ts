/** Small magic-byte photo sniffer kept out of photo.ts so attach.ts stays light on first load. */

export type PhotoMime =
  | "image/png"
  | "image/jpeg"
  | "image/webp"
  | "image/gif"
  | "image/avif"
  | "image/heic"

const HEIF_STRICT_BRANDS = new Set(["heic", "heix", "heim", "heis", "hevc", "hevx"])
const HEIF_CONTAINER_BRANDS = new Set(["mif1", "msf1"])
const AVIF_BRANDS = new Set(["avif", "avis"])

function ascii(b: Uint8Array, at: number, len: number): string {
  if (at < 0 || at + len > b.length) return ""
  let s = ""
  for (let i = 0; i < len; i++) s += String.fromCharCode(b[at + i]!)
  return s
}

function u32be(b: Uint8Array, at: number): number {
  return ((b[at]! << 24) | (b[at + 1]! << 16) | (b[at + 2]! << 8) | b[at + 3]!) >>> 0
}

function readFtypBrands(b: Uint8Array): { major: string; compat: string[] } | undefined {
  if (b.length < 16 || ascii(b, 4, 4) !== "ftyp") return undefined
  const size = u32be(b, 0)
  const end = size === 0 ? b.length : size >= 16 ? Math.min(size, b.length) : 0
  if (end < 16) return undefined
  const major = ascii(b, 8, 4)
  const compat: string[] = []
  for (let p = 16; p + 4 <= end; p += 4) compat.push(ascii(b, p, 4))
  return { major, compat }
}

/** Sniffs a supported picture type from its first bytes only; never trusts file names or MIME types. */
export function sniffPhoto(b: Uint8Array): PhotoMime | undefined {
  if (b.length >= 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 &&
      b[4] === 0x0d && b[5] === 0x0a && b[6] === 0x1a && b[7] === 0x0a) return "image/png"
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg"
  if (b.length >= 6 && (ascii(b, 0, 6) === "GIF87a" || ascii(b, 0, 6) === "GIF89a")) return "image/gif"
  if (b.length >= 12 && ascii(b, 0, 4) === "RIFF" && ascii(b, 8, 4) === "WEBP") return "image/webp"
  const ftyp = readFtypBrands(b)
  if (ftyp) {
    if (AVIF_BRANDS.has(ftyp.major)) return "image/avif"
    if (HEIF_STRICT_BRANDS.has(ftyp.major)) return "image/heic"
    if (HEIF_CONTAINER_BRANDS.has(ftyp.major)) {
      if (ftyp.compat.some(c => HEIF_STRICT_BRANDS.has(c))) return "image/heic"
      if (ftyp.compat.some(c => AVIF_BRANDS.has(c))) return "image/avif"
      return "image/heic"
    }
  }
  return undefined
}
