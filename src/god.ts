/**
 * The God of a workspace and its board. Every message of a person is an open note the moment it arrives, and only
 * a turn of the God that says what became of it closes it. Ichor keeps the board, not the model.
 */
import * as prompts from "./prompts.ts"

if (process.env.ICHOR_DEV && prompts.GOD.length > prompts.GOD_LIMIT) {
  throw new Error(`The fixed part of the God's prompt has ${prompts.GOD.length} characters, more than ${prompts.GOD_LIMIT}.`)
}
if (process.env.ICHOR_DEV && prompts.abilitiesText(prompts.ABILITIES_ORDER).length > prompts.ABILITIES_LIMIT) {
  throw new Error(`The ability lines have ${prompts.abilitiesText(prompts.ABILITIES_ORDER).length} characters, more than ${prompts.ABILITIES_LIMIT}.`)
}
if (process.env.ICHOR_DEV && (prompts.ABILITIES.todo.includes("\n") || prompts.ABILITIES.todo.length > prompts.TODO_ABILITY_LIMIT)) {
  throw new Error(`The todo ability line has ${prompts.ABILITIES.todo.length} characters, more than ${prompts.TODO_ABILITY_LIMIT}.`)
}
if (process.env.ICHOR_DEV && (prompts.FIX.includes("\n") || prompts.FIX.length > prompts.FIX_LIMIT)) {
  throw new Error(`FIX must be one line within ${prompts.FIX_LIMIT} characters.`)
}
if (process.env.ICHOR_DEV && (prompts.DECIDE.includes("\n") || prompts.DECIDE.length > prompts.DECIDE_LIMIT)) {
  throw new Error(`DECIDE must be one line within ${prompts.DECIDE_LIMIT} characters.`)
}
if (process.env.ICHOR_DEV && prompts.QUEST_PROOF_RULE.length > prompts.QUEST_PROOF_RULE_LIMIT) {
  throw new Error(`The quest proof rule has ${prompts.QUEST_PROOF_RULE.length} characters, more than ${prompts.QUEST_PROOF_RULE_LIMIT}.`)
}

export { aboutTiming, freshTiming, retryTiming, type BuiltTurn, type TurnCarry } from "./god/shared.ts"
export { startFresh, wish } from "./god/notes.ts"
export { normalizeSavePath } from "./god/saves.ts"
export { buildTurn, formatNotes } from "./god/prompt.ts"
export { NOTICE_PROMPT, noticePrompt } from "./god/notice-prompt.ts"
export { apply } from "./god/apply.ts"
export { godFailed, godModelChanged, godWaitingForBeta } from "./god/start.ts"
export { godStep } from "./god/read.ts"
