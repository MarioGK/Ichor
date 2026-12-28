/**
 * Shared types for the changes view modules under src/web/changes/.
 */
import type {
  ChangeCommit,
  ChangeFile,
  ChangeFilePatch,
  ChangeFileState,
  ChangeFileText,
  ChangesSummary,
  ChangesViews,
} from "../../changes.ts"

export type {
  ChangeCommit,
  ChangeFile,
  ChangeFilePatch,
  ChangeFileState,
  ChangeFileText,
  ChangesSummary,
  ChangesViews,
}

export type ChangesLoader = {
  views: (questId: string, signal?: AbortSignal) => Promise<ChangesViews>
  summary: (questId: string, view: string, signal?: AbortSignal, haveMark?: string) => Promise<ChangesSummary | { same: true }>
  file: (
    questId: string,
    view: string,
    mark: string,
    path: string,
    part?: string,
    signal?: AbortSignal,
  ) => Promise<ChangeFilePatch>
  text: (
    questId: string,
    view: string,
    mark: string,
    path: string,
    signal?: AbortSignal,
  ) => Promise<ChangeFileText>
  imageUrl?: (
    questId: string,
    view: string,
    mark: string,
    path: string,
    side: "old" | "new",
  ) => string
}

export type ChangesInitial = {
  views?: ChangesViews
  summary?: ChangesSummary
  error?: string
  patches?: Record<string, ChangeFilePatch | ChangeFilePatch[]>
}

export type ChangesViewProps = {
  questId: string
  projectId?: string
  questN?: number
  citeDisabled?: boolean
  view: string
  path?: string
  line?: number
  onPlace: (view: string, path?: string) => void
  now?: number
  load?: Partial<ChangesLoader>
  /** Optional preloaded snapshot for static rendering and tests. */
  initial?: ChangesInitial
}

export type ChangesLayoutPref = "auto" | "unified" | "split"

export type ChangesPrefs = {
  layout: ChangesLayoutPref
  wrap: boolean
  hideGenerated: boolean
}

export type SearchHit = {
  path: string
  partIndex: number
  line: number
  side: "additions" | "deletions"
  col: number
}

export type TreeRow =
  | { kind: "folder"; key: string; name: string; depth: number }
  | { kind: "file"; key: string; name: string; depth: number; file: ChangeFile }

export type FilePatchState = {
  mark: string
  parts: ChangeFilePatch[]
  loading: boolean
  loadingMore: boolean
  error?: string
  moreError?: string
  touchedAt: number
  bytes: number
}

export type LineMark = {
  path: string
  partIndex: number
  start: number
  end: number
  side: "additions" | "deletions"
}
