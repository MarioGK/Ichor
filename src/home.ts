/**
 * The God's own folder in Git: instructions, quest plans, and skills.
 * Pending saves live in private-store (`home_pending`) until pushed; contents are never stored in store.ts.
 * All Git work runs on an own server via src/git.ts (never in the container, never on rented machines, never force-pushed).
 */
export { FIRST_INSTRUCTIONS, homeTiming } from "./home/types.ts"
export type {
  ChangeOp,
  CommitEntry,
  FailedSave,
  FileKind,
  FolderSnapshot,
  HomeFile,
  HomeStatus,
  LibraryFile,
  LibrarySkill,
  LibrarySnapshot,
  PeekInstructions,
  ReadResult,
  SaveResult,
  SkillInputFile,
  SkillSummary,
} from "./home/types.ts"
export { parseSkill, planPath, slugify, validReadPath, validWritePath, workspaceFolder } from "./home/paths.ts"
export { checkSave, listenHome, onAddressChange, queueSave, saveState, status } from "./home/state.ts"
export {
  history,
  instructionsFor,
  library,
  list,
  peekInstructions,
  peekSkills,
  peekTakeBacks,
  read,
  readCached,
  readForGod,
  skills,
  snapshotFor,
  takenBackCut,
} from "./home/read.ts"
export { homeTick, recordPlan, refresh, save, saveSkill, takeBack } from "./home/write.ts"
