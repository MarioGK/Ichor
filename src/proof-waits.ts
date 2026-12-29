/** Workshop waits can clear on an owned machine while rentals are stopped.
 * Only fixed messages may surface verbatim, never arbitrary worker output. */
import { PRESSURE_WAIT } from "./proof-pressure.ts"

export const proofWaitSentences = {
  "workshop:pressure": PRESSURE_WAIT,
  "workshop:output": "Waiting for the saved check output to become available.",
  "workshop:startup": "Waiting for Bryta host startup checks to finish.",
  "workshop:candidate": "A worker is already compiling this revision.",
  "workshop:job": "Waiting for earlier workshop jobs to finish.",
  "workshop:preempted": "Interrupted checks are waiting to retry.",
}
export type ProofWaitKind = keyof typeof proofWaitSentences

export function proofWaitKey(why?: string): ProofWaitKind | undefined {
  if (!why) return
  if (why === PRESSURE_WAIT) return "workshop:pressure"
  if (why === proofWaitSentences["workshop:output"]) return "workshop:output"
  if (/^Waiting for the Bryta host startup check on [a-zA-Z][\w-]{0,63} to finish\.$/.test(why)) return "workshop:startup"
  if (/^Server [a-zA-Z][\w-]{0,63} is already compiling this revision\.$/.test(why)) return "workshop:candidate"
  if (/^Server [a-zA-Z][\w-]{0,63} (?:is finishing another job|still ends its last job)\.$/.test(why)) return "workshop:job"
  if (/^The check on [a-zA-Z][\w-]{0,63} was interrupted\. Waiting to retry\.$/.test(why)) return "workshop:preempted"
}
