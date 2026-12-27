/**
 * Pure quest and task status and time estimates in plain words, for somebody who knows no Git.
 * Runs on the server, in the browser and in deploy/ichor.ts; uses only shared words, calculations and types.
 */
export { needsYou } from "./needs.ts"
export { partialNote, stateWord } from "./history.ts"
export type { Forecast } from "./eta.ts"
export {
  canBeFirst,
  inferStuckCause,
  lookingLine,
  lookOnly,
  modelChoiceName,
  openWait,
  rentWaitSentence,
  shownQuestions,
  WAIT_PLACE,
  WAIT_SHOP,
  waitsForOwner,
  whoLabel,
  type ActionWhat,
  type AgainInput,
  type AgainWho,
  type EtaOpts,
  type GroupWaitKind,
  type QuestEta,
  type QuestStep,
  type SayOpts,
  type SpaceLine,
  type SpaceLineInput,
  type Status,
  type StatusAction,
  type StatusGroup,
  type StepEta,
  type StepId,
  type StepState,
  type TaskSay,
  type Usual,
} from "./status/shared.ts"
export { again, eventReason, taskSay } from "./status/reasons.ts"
export { cleanupGiveUpLine, groupWaitLine, line, say, waitLine } from "./status/say.ts"
export { badge, isStateLine, spaceLine } from "./status/space.ts"
export { steps, usual } from "./status/steps.ts"
export { ETA_ESTIMATOR_VERSION, eta, type EtaPresentation } from "./status/eta.ts"
