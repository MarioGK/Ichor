/**
 * File tree filter and navigation list shared between the wide sidebar and phone drawer.
 */
import { Button } from "../game/kit.tsx"
import { ChangeCount } from "../diff-lazy.tsx"
import { stateInfo } from "./helpers.ts"
import { SmallIcon } from "./parts.tsx"
import type { ChangeFile, TreeRow } from "./types.ts"

export type FileTreeProps = {
  fileFindId: string
  fileFilter: string
  onFileFilterChange: (value: string) => void
  isFiltering?: boolean
  filteredTreeFiles: readonly ChangeFile[]
  visibleCount: number
  treeRows: readonly TreeRow[]
  activePath?: string
  onOpenFile: (file: ChangeFile) => void
}

export function FileTree({
  fileFindId,
  fileFilter,
  onFileFilterChange,
  isFiltering,
  filteredTreeFiles,
  visibleCount,
  treeRows,
  activePath,
  onOpenFile,
}: FileTreeProps) {
  return (
    <div className="chg-tree-body" aria-busy={isFiltering || undefined}>
      <div className="chg-tree-filter">
        <label htmlFor={fileFindId} className="sr-only">Find a file</label>
        <input
          id={fileFindId}
          type="search"
          value={fileFilter}
          placeholder="Find a file"
          aria-label="Find a file"
          autoComplete="off"
          spellCheck={false}
          onChange={e => onFileFilterChange(e.target.value)}
          onKeyDown={e => {
            if (e.key === "Enter" && filteredTreeFiles.length > 0) {
              e.preventDefault()
              onOpenFile(filteredTreeFiles[0]!)
            } else if (e.key === "Escape" && fileFilter) {
              onFileFilterChange("")
            }
          }}
        />
        {fileFilter && (
          <Button
            feelKind={false}
            type="button"
            className="quiet chg-clear-btn"
            aria-label="Clear file filter"
            onClick={() => onFileFilterChange("")}
          >
            <SmallIcon kind="close" />
          </Button>
        )}
      </div>
      {fileFilter.trim() && (
        <div className="chg-tree-status" role="status">
          {isFiltering
            ? "Filtering…"
            : filteredTreeFiles.length === 0
              ? "No files match"
              : `${filteredTreeFiles.length} of ${visibleCount} ${visibleCount === 1 ? "file" : "files"}`}
        </div>
      )}
      <nav className="chg-tree-nav" aria-label="Changed files">
        {treeRows.length === 0 ? (
          <p className="chg-tree-empty dim">No matching files.</p>
        ) : (
          <ul className="chg-tree-list">
            {treeRows.map(row => {
              if (row.kind === "folder") {
                return (
                  <li
                    key={row.key}
                    className="chg-tree-folder"
                    style={{ ["--deep" as string]: row.depth }}
                  >
                    <SmallIcon kind="folder" />
                    <span className="chg-tree-folder-name" title={row.name}>{row.name}</span>
                  </li>
                )
              }
              const f = row.file
              const st = stateInfo(f.state)
              const active = activePath === f.path
              return (
                <li key={row.key}>
                  <button
                    type="button"
                    className="chg-tree-file"
                    data-active={active || undefined}
                    aria-current={active ? "location" : undefined}
                    style={{ ["--deep" as string]: row.depth }}
                    title={f.old ? `${f.old} → ${f.path}` : f.path}
                    onClick={() => onOpenFile(f)}
                  >
                    <span className="chg-tree-row-top">
                      <span className="chg-state chg-state-sm" data-state={f.state}>
                        <span className="chg-state-letter" aria-hidden="true">{st.letter}</span>
                        <span className="chg-state-word">{st.word}</span>
                      </span>
                      <span className="chg-tree-name">{row.name}</span>
                    </span>
                    <span className="chg-tree-row-meta">
                      {f.kind !== "text" && (
                        <span className="chg-tag">
                          {f.kind === "hidden" ? "Key" : f.kind === "image" ? "Image" : f.kind === "binary" ? "Binary" : "Submodule"}
                        </span>
                      )}
                      {f.generated && <span className="chg-tag">Generated</span>}
                      <ChangeCount added={f.added} removed={f.removed} />
                    </span>
                  </button>
                </li>
              )
            })}
          </ul>
        )}
      </nav>
    </div>
  )
}
