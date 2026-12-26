/**
 * Public entry point and barrel re-exporting all ChangesView exports from ./changes/.
 */
export { ChangeCount } from "./diff-lazy.tsx"

export type {
  ChangeCommit,
  ChangeFile,
  ChangeFilePatch,
  ChangeFileState,
  ChangeFileText,
  ChangesInitial,
  ChangesLayoutPref,
  ChangesLoader,
  ChangesPrefs,
  ChangesSummary,
  ChangesViewProps,
  ChangesViews,
  SearchHit,
  TreeRow,
} from "./changes/types.ts"

export {
  ChangesLoadError,
  defaultImageUrl,
  httpChangesLoader,
} from "./changes/loader.ts"

export {
  buildFileTree,
  defaultFolded,
  extractPatchLines,
  foldedReason,
  formatBytes,
  patchHasHunks,
  searchLoadedPatches,
  sortFilesLikeTree,
  stateInfo,
} from "./changes/helpers.ts"

export { ChangesView } from "./changes/view.tsx"
