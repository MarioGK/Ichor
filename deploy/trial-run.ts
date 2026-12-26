/** Runs the scenarios in deploy/trials/ that this process is for. */
import { trialsWith } from "./trial-root.ts"
import { failed, cleanup } from "./trial-kit.ts"
import { kit } from "./trial-help.ts"

try {
  // A process plays one scenario, so it loads only the file that has it.
  for (const f of trialsWith(process.env.ICHOR_TRIAL_EXACT)) await (await import(`./trials/${f}`)).default?.(kit)
} finally {
  cleanup()
}

process.exit(failed ? 1 : 0)
