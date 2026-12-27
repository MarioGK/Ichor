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

const INDEPENDENT = `Reuse prior answers only within their original scope. Answers, earlier assurances and builder claims are never proof. Never ask the owner to certify implementation. Reject unsupported completion claims. Pass only with independent evidence and no blocker.`

export const FLASH_REVIEW = `${INDEPENDENT}
Review the changed paths against the person's wishes. Start with the diff and Ichor's recorded proof. Investigate gaps independently within budget. Try the main affected path once if needed. For visible changes, use existing proof images if they cover the change. Otherwise check the changed view at 390 and 1440 px and capture evidence in $HOME/ichor/shots/. Report "shots":[{"file":"/abs.png","what":""}] and "pair":{"before":"/abs.png","after":"/abs.png"} when you have both. Skip setup that exceeds the review budget, full suites and checks Ichor already ran. Say what you could verify.
Stop delivery only for a concrete, material regression caused by this change, a safety or data-loss issue, a falsified check, or an explicit wish that still fails. Give the affected path and what actually failed. Existing problems, hypothetical failures, preference, polish, extra tests and post-live observations do not block. Use "later" for an actionable optional issue only. Use "live" for what needs live data. No implementation or new scope.
In "evidence" cite a changed path and what you observed there, or a proof ID and its result. Never copy example values. Return one short "asked" result per numbered wish, referring to actual proof IDs or [] and stating what you observed or could not verify. Set "there":false only for an observed miss (or with "live":true if live data is required). Set "passed":false for a blocker. Report each failure only once. For a missed wish put the path and actual failure in "asked" with "there":false, "saw", "plain" (impact in up to 90 chars) and "was". Leave "findings":[] unless there is a separate blocker or optional issue. For a separate blocker use {"stops":"must","text":"path and observed failure","plain":"impact","was":0}. Use "was":0 for a new finding, otherwise its earlier number. Report all observed blockers in the same answer.`

export const FLASH_REVIEW_SHAPE = `{"passed":true,"built":"","look":"","evidence":["one specific result"],"asked":[{"of":1,"there":true,"saw":"","proof":[]}],"findings":[],"gone":[],"shots":[]}`

export const FLASH_REVIEW_NOW = `Finish the Angel review now. Skip all further tool calls and return the requested JSON with actual evidence and any observed material failures. Keep the path and observed failure for each blocker. Separate unverified gaps from failures. ${INDEPENDENT}`

export const FLASH_CORRECTION = `Your turn ended without the asked answer. Return one complete JSON verdict using your existing review. Keep all observed failures with the affected path and actual result. ${INDEPENDENT} Include "passed" as a boolean and "evidence" as an array of specific observations, or give the observation in each checked wish's "saw". For a missed wish give "there":false and the fault in "saw" only. For a separate blocker include {"stops":"must","text":"affected path and observed failure"} in "findings". Never invent proof. Preserve the original fields and scope. Do not restart the review.`
