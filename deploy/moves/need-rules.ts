/** Split exhaustive need decision tables from the need builder entry point. Run: bun deploy/moves/run.ts need-rules */
import type { Move } from "./move.ts"

export const move: Move = {
  from: "src/needs.ts",
  stay: [
    "NeedKind", "NeedAnswer", "Need",
    "TITLE_MAX", "BODY_MAX", "ANSWER_MAX", "NOTICE_PREFIXES",
    "oneLine", "clipWord", "shortModel", "framedTitle", "noticeEntry",
    "CASE_STATES", "QuestNeedKind", "behindStoppedNums", "questNeedKind", "NEEDED", "needsYou",
    "personAt", "questNeedAt", "openWaitAt", "openWaitWhy", "ownerWaitKind", "ownerWaitTitle",
    "questTitle", "moneyTitle", "reasonWithoutNumbers", "utcMonth", "questionParts", "inOrder",
    "OpenNeedsInput", "openNeeds",
  ],
  to: {
    "src/need-rules.ts": {
      what: "Exhaustive decision tables for what needs the owner.",
      names: ["RuleEntry", "RULE"],
    },
  },
}
