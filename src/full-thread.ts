/** A read-only page from one linked thread. Indices are stable across display modes. */
export type FullThreadEntry = {
  i: number
  role: "user" | "assistant" | "tool"
  text: string
  title?: string
  at?: number
}

export type FullThreadPage = {
  entries: FullThreadEntry[]
  /** Exclusive cursor for the next page of older entries. */
  before?: number
}
