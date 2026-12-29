export type LocalRequest =
  | { op: "list" }
  | { op: "read"; path: string; commit?: string }
  | { op: "save"; path: string; text: string; base: string }
  | { op: "history"; path: string }
export type LocalResult = {
  files?: string[]
  path?: string
  text?: string
  base?: string
  commit?: string
  history?: { commit: string; at: number; message: string }[]
}
