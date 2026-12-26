/**
 * Changes of a quest, task, commit, or running builder worktree, read safely and in parts from Git.
 * Delivers real unified patches and whole texts (for expanding folded context) with secrets hidden and limits enforced
 * before any text reaches a browser. Never touches branches, indexes, or working trees.
 */
export type {
  ChangeCommit,
  ChangeFile,
  ChangeFileKind,
  ChangeFilePatch,
  ChangeFileState,
  ChangeFileText,
  ChangeViewOption,
  ChangesSummary,
  ChangesViews,
} from "./changes/types.ts"
export {
  isGeneratedPath,
  isSecretPath,
  isTestPath,
  scrubLine,
} from "./changes/scrub.ts"
export {
  changesCacheStats,
  clearChangesCache,
} from "./changes/cache.ts"
export { changesRoute } from "./changes/route.ts"
