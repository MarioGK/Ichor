import type { ModelList } from "../../src/model-list.ts"
import { project } from "../made-up.ts"

export const forge = {
  ...project,
  id: "forge",
  name: "Forge",
  models: { ...project.models, god: "claudeAgent/claude-opus-5-6:medium" },
}
export const lantern = {
  ...project,
  models: { ...project.models, god: "antigravity/gemini-4-neon:high" },
}

const at = Date.now()
const shared = {
  levels: ["low", "medium", "high"],
  servers: [{ id: "north", can: true }],
  star: true,
}
export const list: ModelList = {
  at,
  servers: [{ id: "north", at, ok: true, more: 0 }],
  models: [
    { ...shared, key: "claudeAgent/claude-opus-5-6", name: "Claude Opus 5.6", maker: "Anthropic", level: "medium" },
    { ...shared, key: "antigravity/gemini-4-neon", name: "Gemini Neon", maker: "Google", level: "high" },
  ],
}
