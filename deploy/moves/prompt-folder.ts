/** Split folder instruction formatting and budget helpers from the prompt entry point. Run: bun deploy/moves/run.ts prompt-folder */
import type { Move } from "./move.ts"

export const move: Move = {
  from: "src/prompts.ts",
  stay: [
    "json", "part", "bullets", "fullBullets",
    "GOD_LIMIT", "TODO_ABILITY_LIMIT", "ABILITIES_LIMIT", "FIX_LIMIT",
    "READ_LIMIT", "QUEST_PROOF_RULE_LIMIT", "QUEST_PROOF_RULE",
    "GOD", "ABILITIES", "ABILITIES_ORDER", "FIX", "abilitiesText", "abilityBlock",
    "GodState", "GodDelta", "NEAR_HEAD", "godNear", "god", "godOn",
    "godRead", "godReadRefused", "godSaveRefused", "godAnswerOnly",
    "modelGuide", "PLAN_JSON", "SPLIT_JSON", "SPLIT_RULE", "CampaignSibling",
    "PART_HEAD", "ownWordsOf", "PLAN_RULES", "planJson", "shorter", "peersOf",
    "wishText", "askCut", "badSplit", "NEVER_TRY", "leader",
    "SMALLER", "Rest", "scope", "replan", "ONLY_WRITE", "party", "repair",
    "FEATURE_OR_TEST", "mend", "redo", "redoMerge", "tookMain", "wishesOf",
    "judge", "small", "look", "steer", "askAnswer",
  ],
  to: {
    "src/prompt-folder.ts": {
      what: "Format folder instructions and skill summaries within the folder prompt budget.",
      names: ["FOLDER_LIMIT", "FOLDER_HEAD", "FOLDER_BODY_LIMIT", "cutAtLine", "FolderInput", "formatFolder"],
    },
  },
}
