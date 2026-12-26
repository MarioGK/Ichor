/**
 * Pure game-HUD projection: turns stored Ichor documents (Quest, Task, Leader, Server, Project)
 * into plain-language QuestGlance, GodGlance, LeaderGlance and ServerGlance objects.
 * No React, no fetch, no side effects. Memoized by document references so unchanged inputs
 * return the exact same object references.
 */
export { estimateEta, etaModel, type EtaModel, type EtaModelOpts, type EtaSample } from "../../eta.ts"
export type { GodGlanceCtx, LeaderGlanceCtx, QuestGlanceCtx, ServerGlanceCtx } from "./glance/shared.ts"
export { passedFirstTry } from "./glance/analyze.ts"
export { modelFromMove } from "./glance/quest-you.ts"
export { questGlance } from "./glance/quest.ts"
export { godGlance } from "./glance/god.ts"
export { formatQuestGlance, leaderGlance, serverGlance } from "./glance/entities.ts"
