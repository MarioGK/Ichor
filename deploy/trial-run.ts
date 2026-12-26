/** Runs the scenarios in deploy/trials/ that this process is for. */
import { need, trialsWith } from "./trial-root.ts"
import { type Trial, gitCmd, finishFakeThread, failed, scenario, cleanup, passCheck } from "./trial-kit.ts"
import { json, byRole } from "./trial-t3.ts"

try {

  // A process plays one scenario, so it loads only the file that has it.
  for (const f of trialsWith(process.env.ICHOR_TRIAL_EXACT)) await (await import(`./trials/${f}`)).default?.({ scenario, need, json, byRole, passCheck, gitCmd, finishFakeThread } satisfies Trial)
} finally {
  cleanup()
}

process.exit(failed ? 1 : 0)
