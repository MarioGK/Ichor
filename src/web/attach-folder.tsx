/**
 * Desktop folder attaching for the composer: synchronous drop capture via `dropped()`,
 * desktop-only `Attach a folder` button via `canPickFolder()` + `picked()`, packing-chip
 * lifecycle (cancellation, 10-file limit, workspace affinity), and stacked multi-line notes.
 */
import { useEffect, useRef, useState } from "react"
import { MAX_FILES } from "./chip.tsx"
import { canPickFolder, dropped, MOST as FOLDER_MAX_BYTES, picked, type FolderResult } from "./folder.ts"
import { Icon } from "./ui.tsx"

export type FolderHooks = {
  count: () => number
  addPacking: (name: string, onStop: () => void) => string
  finishPacking: (key: string, zip: File) => void
  dropPacking: (key: string, cancelQueued: boolean) => void
  takeLoose: (files: File[], stem: string) => void
  addNotes: (notes: string[]) => void
}

type EntryLike = {
  isFile?: boolean
  isDirectory?: boolean
  name?: string
}

type ItemLike = DataTransferItem & {
  webkitGetAsEntry?: () => EntryLike | null
}

const POINTER_QUERY = "(hover: hover) and (pointer: fine)"
const MAX_NOTES = 20

function cleanFolderName(raw: string | undefined): string {
  const clean = (raw ?? "").replace(/[/\\]/g, "_").replace(/[\x00-\x1f\x7f]/g, "").trim()
  return clean && clean !== "." && clean !== ".." ? clean : "folder"
}

function formatLeftOutFolders(names: string[]): string {
  if (names.length === 1) {
    return `A message takes ${MAX_FILES} files at most. Folder "${names[0]}" was left out.`
  }
  const shown = names.length <= 3
    ? names.map(n => `"${n}"`).join(", ")
    : `${names.slice(0, 3).map(n => `"${n}"`).join(", ")} and ${names.length - 3} more`
  return `A message takes ${MAX_FILES} files at most. ${names.length} folders (${shown}) were left out.`
}

/** Appends unique non-empty notes without overwriting earlier ones. */
export function mergeNotes(existing: string[], incoming: Iterable<string>): string[] {
  let out: string[] | undefined
  for (const raw of incoming) {
    const line = raw.trim()
    if (!line) continue
    const list = out ?? existing
    if (list.includes(line)) continue
    out ??= [...existing]
    out.push(line)
  }
  if (!out) return existing
  return out.length > MAX_NOTES ? out.slice(out.length - MAX_NOTES) : out
}

function settleFolderPromise(
  promise: Promise<FolderResult>,
  key: string,
  isCancelled: () => boolean,
  hooks: FolderHooks,
) {
  void promise.then(res => {
    if (isCancelled()) return
    if (res.notes.length) hooks.addNotes(res.notes)
    const zip = res.files[0]
    if (!zip) {
      hooks.dropPacking(key, true)
      return
    }
    if (zip.size === 0) {
      hooks.addNotes([`${zip.name} is empty and was not attached.`])
      hooks.dropPacking(key, true)
      return
    }
    if (zip.size > FOLDER_MAX_BYTES) {
      hooks.addNotes([`${zip.name} is over 50 MB and was not attached.`])
      hooks.dropPacking(key, true)
      return
    }
    hooks.finishPacking(key, zip)
  }).catch(() => {
    if (isCancelled()) return
    hooks.addNotes(["Could not zip that folder."])
    hooks.dropPacking(key, true)
  })
}

/**
 * Handles a drop event synchronously before any await.
 * Calls `dropped()` synchronously so Chromium DataTransfer entries stay valid; loose files upload
 * right away while each folder shows a removable packing chip counting toward the 10-file limit.
 */
export function attachDropped(data: DataTransfer | null | undefined, hooks: FolderHooks): void {
  const dirs: Array<{ entry: EntryLike; name: string }> = []
  const loose: Array<{ entry: EntryLike | null; file: File | null }> = []
  let hasGetAsEntry = false

  try {
    const items = data?.items
    if (items && items.length > 0) {
      for (let i = 0; i < items.length; i++) {
        const item = items[i] as ItemLike | undefined
        if (!item) continue
        if (typeof item.kind === "string" && item.kind !== "file") continue
        if (typeof item.webkitGetAsEntry === "function") {
          hasGetAsEntry = true
          let entry: EntryLike | null = null
          try { entry = item.webkitGetAsEntry() } catch { entry = null }
          if (entry?.isDirectory) {
            dirs.push({ entry, name: cleanFolderName(entry.name) })
          } else if (entry) {
            loose.push({ entry, file: null })
          } else if (typeof item.getAsFile === "function") {
            let file: File | null = null
            try { file = item.getAsFile() } catch { file = null }
            if (file) loose.push({ entry: null, file })
          }
        }
      }
    }
  } catch {
    const fallback = dropped(data)
    void fallback.then(res => {
      if (res.notes.length) hooks.addNotes(res.notes)
      if (res.files.length) hooks.takeLoose(res.files, "file")
    })
    return
  }

  // Plain file drop or fallback without webkitGetAsEntry: hand the whole DataTransfer straight to dropped().
  if (!hasGetAsEntry || dirs.length === 0) {
    const promise = dropped(data)
    void promise.then(res => {
      if (res.notes.length) hooks.addNotes(res.notes)
      if (res.files.length) hooks.takeLoose(res.files, "file")
    })
    return
  }

  // Start loose files via dropped() synchronously so they upload right away without waiting for zipping.
  if (loose.length > 0) {
    const looseShim = {
      items: loose.map(x => ({
        kind: "file",
        webkitGetAsEntry: () => x.entry,
        getAsFile: () => x.file,
      })),
      files: [],
    } as unknown as DataTransfer
    const loosePromise = dropped(looseShim)
    void loosePromise.then(res => {
      if (res.notes.length) hooks.addNotes(res.notes)
      if (res.files.length) hooks.takeLoose(res.files, "file")
    })
  }

  // Start each folder synchronously via dropped() and reserve one of the 10 slots while it packs.
  const leftOut: string[] = []
  for (const dir of dirs) {
    if (hooks.count() >= MAX_FILES) {
      leftOut.push(dir.name)
      continue
    }
    let cancelled = false
    const key = hooks.addPacking(dir.name, () => { cancelled = true })
    const dirShim = {
      items: [{ kind: "file", webkitGetAsEntry: () => dir.entry, getAsFile: () => null }],
      files: [],
    } as unknown as DataTransfer
    const promise = dropped(dirShim)
    settleFolderPromise(promise, key, () => cancelled, hooks)
  }

  if (leftOut.length > 0) {
    hooks.addNotes([formatLeftOutFolders(leftOut)])
  }
}

/**
 * Handles files chosen through `<input type="file" webkitdirectory>`, grouping by top-level folder
 * so each folder shows a removable packing chip while `picked()` builds its zip.
 */
export function attachPicked(list: FileList | File[] | null | undefined, hooks: FolderHooks): void {
  if (!list) return
  const all: File[] = []
  for (let i = 0; i < list.length; i++) {
    const f = list[i]
    if (f) all.push(f)
  }
  if (all.length === 0) return

  const loose: File[] = []
  const order: Array<{ name: string; files: File[] }> = []
  const byRoot = new Map<string, { name: string; files: File[] }>()

  for (const file of all) {
    const rawRel = (file as File & { webkitRelativePath?: string }).webkitRelativePath ?? ""
    const cleaned = rawRel.replace(/\\/g, "/").replace(/^\/+/, "")
    const slash = cleaned.indexOf("/")
    if (slash <= 0) {
      loose.push(file)
      continue
    }
    const root = cleaned.slice(0, slash)
    let group = byRoot.get(root)
    if (!group) {
      group = { name: cleanFolderName(root), files: [] }
      byRoot.set(root, group)
      order.push(group)
    }
    group.files.push(file)
  }

  if (loose.length > 0) {
    void picked(loose).then(res => {
      if (res.notes.length) hooks.addNotes(res.notes)
      if (res.files.length) hooks.takeLoose(res.files, "file")
    })
  }

  const leftOut: string[] = []
  for (const group of order) {
    if (hooks.count() >= MAX_FILES) {
      leftOut.push(group.name)
      continue
    }
    let cancelled = false
    const key = hooks.addPacking(group.name, () => { cancelled = true })
    settleFolderPromise(picked(group.files), key, () => cancelled, hooks)
  }

  if (leftOut.length > 0) {
    hooks.addNotes([formatLeftOutFolders(leftOut)])
  }
}

/** Reactive wrapper around `canPickFolder()` so viewport/pointer changes hide or show the button live. */
export function useCanPickFolder(): boolean {
  const [ok, setOk] = useState(() => canPickFolder())
  useEffect(() => {
    setOk(canPickFolder())
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const mq = window.matchMedia(POINTER_QUERY)
    const update = () => setOk(canPickFolder())
    if (typeof mq.addEventListener === "function") {
      mq.addEventListener("change", update)
      return () => mq.removeEventListener("change", update)
    }
    mq.addListener?.(update)
    return () => mq.removeListener?.(update)
  }, [])
  return ok
}

/** Desktop-only `Attach a folder` button backed by `<input type="file" webkitdirectory>`. Absent on touch phones. */
export function FolderButton({ onPick }: { onPick: (files: File[]) => void }) {
  const allowed = useCanPickFolder()
  const inputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    ;(el as HTMLInputElement & { webkitdirectory?: boolean }).webkitdirectory = true
    el.setAttribute("webkitdirectory", "")
  }, [allowed])

  if (!allowed) return null

  return <>
    <input
      ref={inputRef}
      type="file"
      multiple
      hidden
      {...({ webkitdirectory: "" } as Record<string, unknown>)}
      onChange={e => {
        const chosen = [...(e.target.files ?? [])]
        e.target.value = ""
        if (chosen.length) onPick(chosen)
      }}
    />
    <button
      type="button"
      className="icon-button"
      aria-label="Attach a folder"
      title="Attach a folder"
      onClick={() => inputRef.current?.click()}
    >
      <Icon name="folder" />
    </button>
  </>
}

/** Displays all composer notes plus queued/offline state as stacked lines that never hide each other or the text box. */
export function ComposerNotes({ notes, queued, open }: { notes: string[]; queued: boolean; open: boolean }) {
  const lines: string[] = [...notes]
  if (queued) lines.push("Sends when the files are through.")
  if (!open) lines.push("No connection. Messages you send wait here and go out by themselves.")
  if (!lines.length) return null
  return (
    <div className="note" role="status">
      {lines.map((line, i) => <p key={i} className="note-line">{line}</p>)}
    </div>
  )
}
