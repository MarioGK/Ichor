/** Owner-only files in one God's local Git repository. Base is the file blob at edit time. */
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
