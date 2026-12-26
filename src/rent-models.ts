/**
 * Which model runs on a rented machine, and under which name. No login lies there: Claude Code and OpenCode reach every model through the relay
 * of Ichor. Neon has its own program on our servers (Antigravity, with a login); there OpenCode runs it, and the level is part of its name.
 */
const LEVELS: Record<string, string> = { low: "low", medium: "medium", high: "high", xhigh: "xhigh", max: "xhigh" }

/** The same model as a rented machine knows it, or nothing when none of its programs has it. */
export function onRented(model: string): string | undefined {
  if (/^(claudeAgent|opencode\/cliproxy)\//.test(model)) return model
  const neon = /^antigravity\/(gemini-4-neon)(?::(\w+))?$/.exec(model)
  if (neon) { const level = LEVELS[neon[2] ?? ""]; return `opencode/cliproxy/${neon[1]}${level ? `-${level}` : ""}` }
  // Codex is there and set up for the relay. The owner decides when it gets work.
}
export const rentedCan = (model?: string) => !model || onRented(model) !== undefined
