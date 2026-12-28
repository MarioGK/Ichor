/** A read-only page from one linked thread. Indices are stable across display modes. */
export type FullThreadEntry = {
  i: number
  role: "user" | "assistant" | "tool"
  text: string
  title?: string
  at?: number
  kind?: string
  status?: string
  /** Verified local T3 subagent thread, never a provider-native task reference. */
  child?: string
}

export type FullThreadPage = {
  entries: FullThreadEntry[]
  running: boolean
  mark?: string
  /** Exclusive cursor for the next page of older entries. */
  before?: number
}

export type FullThreadDescendant = {
  thread: string
  parent: string
  title: string
  status: string
  running: boolean
}

export type FullThreadTree = {
  root: string
  running: boolean
  descendants: FullThreadDescendant[]
  activity?: { thread: string; entry: FullThreadEntry }[]
  truncated?: boolean
  mark?: string
}
