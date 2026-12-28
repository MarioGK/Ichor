/** A caller-specific snapshot. Send confirmation back unchanged with the retry. */
export type RetryPreview = {
  kept: string[]
  repeat: string[]
  protected: string[]
  extraUsd: number | null
  confirmation: string
}
