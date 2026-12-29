/** Per account and God, in this tab only. A pending Git reply can outlive the page that sent it. */
import { holds } from "./live.ts"
import { requestLocal } from "./local-files.ts"

export const instructions = "INSTRUCTIONS.md"
export const tooLong = (path: string, edit: Edit) => path === instructions && gitText(edit).length > 1500
export const errorText = (error: unknown) => error instanceof Error ? error.message : "The repository could not be reached."

export type Selection = { start: number; end: number }
type Snapshot = Selection & { text: string }
export type Edit = {
  text: string
  saved: string
  base: string
  eol: string
  saving?: boolean
  issue?: string
  conflict?: boolean
  status?: string
  selection: Selection
  scroll: number
  undo: Snapshot[]
  redo: Snapshot[]
  typed?: number
}

export const dirty = (edit?: Edit) => !!edit && (!edit.base || edit.saved !== edit.text)
// The textarea exposes LF offsets even when Git contains CRLF. Keep its ink and selection in the same coordinates.
export const editorText = (text: string) => text.replace(/\r\n?/g, "\n")
export const gitText = (edit: Edit) => edit.eol === "\n" ? edit.text : edit.text.replaceAll("\n", edit.eol)
export const savedVersion = (text: string, base: string) => ({
  saved: editorText(text), base, eol: text.match(/\r\n?|\n/)?.[0] ?? "\n",
})
export function opened(text: string, base: string): Edit {
  const version = savedVersion(text, base)
  return { ...version, text: version.saved, selection: { start: 0, end: 0 }, scroll: 0, undo: [], redo: [] }
}

function remember(stack: Snapshot[], edit: Edit) {
  // Bound the extra text even for the largest editable files.
  const keep = [{ text: edit.text, ...edit.selection }]
  let size = edit.text.length
  for (const entry of stack) {
    size += entry.text.length
    if (size > 512_000 || keep.length === 100) break
    keep.push(entry)
  }
  return keep
}

/** A file keeps its own undo history across switches. Group adjacent typing, never paste or a selection change. */
export function written(edit: Edit, text: string, selection: Selection, typing = false): Edit {
  const now = Date.now()
  const group = typing && edit.typed && now - edit.typed < 750 && edit.selection.start === edit.selection.end &&
    selection.start === edit.selection.start + 1 && text.length === edit.text.length + 1
  return {
    ...edit, text, selection, typed: typing ? now : undefined, status: undefined,
    undo: group ? edit.undo : remember(edit.undo, edit), redo: [],
  }
}

export function step(edit: Edit, direction: "undo" | "redo"): Edit {
  const [next, ...rest] = edit[direction]
  if (!next) return edit
  const other = direction === "undo" ? "redo" : "undo"
  return {
    ...edit, text: next.text, selection: { start: next.start, end: next.end }, typed: undefined,
    [direction]: rest, [other]: remember(edit[other], edit), status: undefined,
  }
}

export class WorkspaceFiles {
  files: string[] = []
  loaded = false
  edits = new Map<string, Edit>()
  drafts = new Set<string>()
  active = ""
  tabs: string[] = []
  expanded = new Set(["plans"])
  private version = 0
  private listeners = new Set<() => void>()
  constructor(readonly id: string) {}
  snapshot = () => this.version
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }
  notify() {
    this.version++
    for (const listener of this.listeners) listener()
  }
  patch(path: string, edit: Edit) {
    this.edits.set(path, edit)
    if (this.drafts.has(path) !== dirty(edit)) {
      this.drafts = new Set(this.drafts)
      if (dirty(edit)) this.drafts.add(path)
      else this.drafts.delete(path)
    }
    this.notify()
  }
  choose(path: string) {
    this.active = path
    if (!this.tabs.includes(path)) this.tabs = [...this.tabs, path]
    for (let i = path.indexOf("/"); i >= 0; i = path.indexOf("/", i + 1)) this.expanded.add(path.slice(0, i))
    this.notify()
  }
  close(path: string, discard = false) {
    const edit = this.edits.get(path)
    if (edit?.saving) return
    // Closing an unsaved tab leaves a recoverable Draft in the explorer.
    if (discard || !dirty(edit)) {
      this.edits.delete(path)
      if (this.drafts.has(path)) {
        this.drafts = new Set(this.drafts)
        this.drafts.delete(path)
      }
    }
    const index = this.tabs.indexOf(path)
    this.tabs = this.tabs.filter(tab => tab !== path)
    if (path === this.active) this.active = this.tabs[index] ?? this.tabs.at(-1) ?? ""
    this.notify()
  }
  async save(path: string) {
    const edit = this.edits.get(path)
    if (!edit || edit.saving || edit.conflict || !dirty(edit) || tooLong(path, edit)) return
    this.patch(path, { ...edit, saving: true, issue: undefined, status: undefined })
    try {
      const result = await requestLocal(this.id, { op: "save", path, text: gitText(edit), base: edit.base })
      if (!result.base) throw new Error("Git did not confirm the saved version. Check the current version before you retry.")
      const latest = this.edits.get(path)!
      if (!this.files.includes(path)) this.files = [...this.files, path].sort()
      this.patch(path, {
        ...latest, saving: false, saved: edit.text, base: result.base,
        status: latest.text !== edit.text ? undefined : result.commit ? "Saved in " + result.commit.slice(0, 7) : "Saved",
      })
    } catch (error) {
      const issue = errorText(error)
      this.patch(path, { ...this.edits.get(path)!, saving: false, issue, conflict: /file changed/i.test(issue) })
    }
  }
}

const caches = new Map<string, WorkspaceFiles>()
export function stateFor(account: string | undefined, id: string) {
  const key = JSON.stringify([account, id])
  let state = caches.get(key)
  if (!state) {
    state = new WorkspaceFiles(id)
    caches.set(key, state)
  }
  return state
}

// Keep a live update from reloading drafts, even on a different page or after closing the tab in the editor.
holds.add(() => {
  for (const cache of caches.values()) {
    for (const edit of cache.edits.values()) if (dirty(edit) || edit.saving) return true
  }
  return false
})
