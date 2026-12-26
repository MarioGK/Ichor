import { GOD_HOME } from "./server-role.ts"
import type { Run } from "./types.ts"

export const FLASH_BRANCH = "-judge-flash-"

export const reviewBranch = (branch?: string) => /^ichor\/q\d+-judge-(?:flash-)?\d+$/.test(branch ?? "")

/** Model changes apply to the next review. Only a valid Angel thread on beta may continue. */
export function canResumeReview(r: Run): boolean {
  return r.server === GOD_HOME && reviewBranch(r.branch)
}

/** Instructions for a bounded, independent check by the Flash Angel. */
export const FLASH_REVIEW_MINUTES = 5

export const FLASH_REVIEW = `Review the changed paths against the person's wishes. Start with the diff and Ichor's recorded proof. If they leave a gap, try the main affected path once. For visible changes, use existing proof images if they cover the change. Otherwise check the changed view at 390 and 1440 px and capture evidence in $HOME/ichor/shots/. Report "shots":[{"file":"/abs.png","what":""}] and "pair":{"before":"/abs.png","after":"/abs.png"} when you have both. Skip setup that exceeds the review budget, full suites and checks Ichor already ran. Say what you could verify.
Stop delivery only for a concrete, material regression caused by this change, a safety or data-loss issue, a falsified check, or an explicit wish that still fails. Give the affected path and what actually failed. Existing problems, hypothetical failures, preference, polish, extra tests and post-live observations do not block. Use "later" for an actionable optional issue only. Use "live" for what needs live data. No implementation or new scope.
Return one short "asked" result per numbered wish, referring to actual proof IDs or [] and stating what you observed or could not verify. Set "there":false only for an observed miss (or with "live":true if live data is required). For each blocker use "stops":"must", the exact fault in "text" and its impact in "plain" (up to 90 chars). Use "was":0 for a new finding, otherwise its earlier number. Pass when no blocker remains. Report all observed blockers in the same answer.`

export const FLASH_REVIEW_SHAPE = `{"passed":true,"built":"","look":"","evidence":["one specific result"],"asked":[{"of":1,"there":true,"saw":"","proof":[]}],"findings":[],"gone":[],"shots":[]}`

export const FLASH_REVIEW_NOW = `Finish the Angel review now. Skip all further tool calls and return the requested JSON with actual evidence and any observed material failures. Say what you could not verify separately from failures.`
