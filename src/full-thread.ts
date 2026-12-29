export type FullThreadEntry = {
  i: number
  role: "user" | "assistant" | "tool"
  text: string
  title?: string
  at?: number
  kind?: string
  status?: string
  child?: string
}

export type FullThreadPage = {
  entries: FullThreadEntry[]
  running: boolean
  mark?: string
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
