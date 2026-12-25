/** Cheap ZIP-aware file kind detection reading only the leading bytes and (for ZIPs) the end of the file. */
import { kindOf } from "./kinds.ts"
import { names as zipNames } from "./zip.ts"

export type ReadRange = (start: number, length: number) => Promise<Uint8Array> | Uint8Array

// 22-byte EOCD + max 65,535-byte comment + ZIP64 locator/EOCD
const ZIP_TAIL_BYTES = 65_664

function hasZipMagic(b: Uint8Array): boolean {
  return b.length >= 4 && b[0] === 0x50 && b[1] === 0x4b && (
    (b[2] === 0x03 && b[3] === 0x04)
    || (b[2] === 0x05 && b[3] === 0x06)
    || (b[2] === 0x07 && b[3] === 0x08)
  )
}

/**
 * Classifies a file using its leading bytes, name, declared MIME type, and (for ZIP files)
 * entry names read only from the end of the file via `names()` of src/zip.ts.
 */
export async function kindOfFile(
  head: Uint8Array,
  name: string,
  said: string | undefined,
  readRange: ReadRange,
  size: number,
): Promise<ReturnType<typeof kindOf>> {
  let entries: string[] | undefined
  if (hasZipMagic(head) && size >= 22) {
    try {
      const tailLen = Math.min(size, ZIP_TAIL_BYTES)
      const tailStart = size - tailLen
      const tail = tailStart === 0 && head.length >= size
        ? head.subarray(0, size)
        : await readRange(tailStart, tailLen)
      if (tail.length >= 22) {
        entries = await zipNames(tail, readRange, { totalSize: size })
      }
    } catch {
      // Truncated or malformed zip: fall back to head/name detection without entry list.
    }
  }
  return kindOf({ head, name, type: said, entries })
}
