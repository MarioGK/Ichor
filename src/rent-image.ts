/** The versions of the tools on a rented machine. They stand in deploy/rent/Dockerfile alone, and are those of our own servers. */
import { readFileSync } from "node:fs"

let known: Record<string, string> | undefined
export const pins = () => known ??= Object.fromEntries([...readFileSync(new URL("../deploy/rent/Dockerfile", import.meta.url), "utf8").matchAll(/\b([A-Z][A-Z0-9]+)=([\w.-]+)(?=\s)/g)].map(m => [m[1]!, m[2]!]))

/** What a machine without the image fetches: fixed versions, so that something new at npm in this very minute breaks nothing. */
export const npmTools = (bun = pins().BUN) => { const v = pins(); return `t3@${v.T3} @anthropic-ai/claude-code@${v.CLAUDE} @openai/codex@${v.CODEX} opencode-ai@1.19.6 bun@${bun}` }
