/** Saving chooses exact versions and saves the remaining choices in dispatch order. */
import { GLM_53_FAST, isFlash, OPEN_CODE_GLM, pickLevel } from "./model-list.ts"
import type { ModelSet } from "./model-sets.ts"
import type { Pickable } from "./model-words.ts"
import { GOD_HOME, workerName } from "./server-role.ts"
import type { Tier } from "./types.ts"

const astra = "codex/gpt-6.3-astra"
const opus = "claudeAgent/claude-opus-5-6"

export function savingSet(list: readonly Pickable[]): ModelSet {
  const models: ModelSet["models"] = {}
  const allowed: NonNullable<ModelSet["allowed"]> = {}

  function choose(tier: Exclude<Tier, "helper">, keys: string[], effort?: string) {
    const home = tier === "god" || tier === "judge"
    const eligible = (s: Pickable["servers"][number]) => s.can && s.listed !== false && (home ? s.id === GOD_HOME : workerName(s.id))
    const choices: string[] = []
    for (const key of keys) {
      const m = list.find(m => (key === "flash" ? isFlash(m.key) : m.key === key) && m.servers.some(eligible))
      if (!m) continue
      const server = m.servers.find(eligible)!
      const level = pickLevel(effort, home ? server.levels ?? m.levels : m.levels)
      choices.push(level ? m.key + ":" + level : m.key)
    }
    const [first, ...rest] = choices
    // A backup cannot replace Flash as the saved Angel.
    if (!first || (tier === "judge" && !isFlash(first))) return
    models[tier] = first
    // A lone explicit primary prevents borrowing an unrelated model from another tier.
    allowed[tier] = rest.length || tier === "judge" ? rest : [first]
  }

  choose("god", [astra, opus], "low")
  choose("leader", [astra, opus, OPEN_CODE_GLM], "medium")
  choose("party", ["flash", astra, opus], "low")
  choose("judge", ["flash", GLM_53_FAST])
  return { id: "saving", name: "Saving", about: "Astra plans. DeepSeek Flash builds and reviews.", models, allowed }
}
