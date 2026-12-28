import { MOST } from "./limits.ts"

export const processingLimit = "The original is available only in Ichor. It exceeds the 50 MB model processing limit."

export function tooLarge(size: number) {
  return size > MOST
}
