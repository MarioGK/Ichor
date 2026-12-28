import { PROMISE_SHAPE } from "./promise-verdict.ts"
import { GOD_HOME, isAngelServer, workerName } from "./server-role.ts"
import type { Run, Server } from "./types.ts"

export const FLASH_BRANCH = "-judge-flash-"

export const reviewBranch = (branch?: string) => /^ichor\/q\d+-judge-(?:flash-)?\d+$/.test(branch ?? "")

/** Model changes apply to the next review. Valid Angel threads on beta-gods or an owned worker may continue. */
export function canResumeReview(r: Run, server?: Server): boolean {
  if (!reviewBranch(r.branch)) return false
  if (server) return r.server === server.id && isAngelServer(server)
  return r.server === GOD_HOME || workerName(r.server)
}

/** Instructions for a bounded, independent check by the Flash Angel. */
export const FLASH_REVIEW_MINUTES = 5

const INDEPENDENT = `Reuse prior answers only within their original scope. Answers, earlier assurances and builder claims are never proof. Never ask the owner to certify implementation. Reject unsupported completion claims. Pass only with independent evidence and no blocker.`

export const FLASH_TEXT_ONLY = `All tool output must be text only throughout this review and follow-ups. Never use image-reading tools (including view_image) or return inline screenshots, image attachments, binary output or base64 image content in tool results or replies. Skip tools that automatically attach images, even in save-to-file mode. Do not open PNGs with Read, read_file, or browser screenshot tools. Use a shell script that writes the files to disk and prints measurements.`

const JOURNEY = `Only for requested cross-user journeys, check proof from bun deploy/angel-journey.ts in Ichor or the applicable isolated project fixture elsewhere. Use isolated test accounts only, never live data or access changes. Independently compare before and after at matching steps with equivalent inputs for a new Member, a returning Owner and a Member on a controlled poor connection. In evidence and asked.saw cite proof IDs, connection conditions observed, role expectations and actual outcomes per step, first unexpected divergence if any and unavailable evidence with reasons. Expected permission differences and missing results alone prove no regression. Attribute a regression only to a demonstrated change from the baseline. For UI changes require before/after pairs at 360 and 390 px touch and 1440 px desktop plus separate visual inspection by a capable reviewer. Flash reports text measurements only.`

export const FLASH_REVIEW = `${FLASH_TEXT_ONLY}
${INDEPENDENT}
Independently check the diff and Ichor's recorded proof against the wishes. Investigate gaps independently within budget and try the main affected path once if needed. Leave compilation, type checking and full test suites to the worker. Review the recorded results. Skip setup beyond budget, full suites and checks Ichor already ran.
For visible changes check 360 and 390 px with touch and 1440 px desktop. Reuse proof where it covers the change. For gaps run a browser from the shell, print only DOM text, computed layout, overflow, touch-target sizes and interaction results, and save screenshots to $HOME/ichor/shots/. Inspect existing PNGs and new screenshots with shell pixel measurements (e.g. contrast or changed pixels in the affected region). When asked to inspect phone-sheet.png, measure it in the shell too. Print only text. Report measurements and gaps. A screenshot path alone is not evidence. Give absolute paths in "shots":[{"file":"/abs.png","what":""}] and "pair":{"before":"/abs.png","after":"/abs.png"} when you have both.
Stop delivery only for a concrete, material regression caused by this change, a safety or data-loss issue, a falsified check, or an explicit wish that still fails. Give the affected path and what actually failed. Existing problems, hypothetical failures, preference, polish, extra tests and post-live observations do not block. Use "later" for an actionable optional issue only. Use "live" for what needs live data. No implementation or new scope.
In "evidence" include at least one string citing a changed path and what you observed there, or a proof ID and its result. Never copy example values. Return one short "asked" result per numbered wish, referring to actual proof IDs or [] and stating what you observed or could not verify. Set "there":false only for an observed miss (or with "live":true if live data is required). Set "passed":false for a blocker. Report each failure only once. For a missed wish put the path and actual failure in "asked" with "there":false, "saw", "plain" (impact in up to 90 chars) and "was". Leave "findings":[] unless there is a separate blocker or optional issue. For a separate blocker use {"stops":"must","text":"path and observed failure","plain":"impact","was":0}. Use "was":0 for a new finding, otherwise its earlier number. Pass only with evidence and no remaining blocker. Report all observed blockers in the same answer.`

/** Keep unrelated reviews compact. A planned fixture can identify the journey even in a translated wish. */
export function flashReview(wishes: string, proofs = ""): string {
  const context = wishes + "\n" + proofs
  const roles = /\bmembers?\b/i.test(context) && /\bowners?\b/i.test(context)
  return roles || /journey|cross[- ]user|different users|multiple users|poor connection|shaky connection/i.test(context)
    ? FLASH_REVIEW + "\n" + JOURNEY
    : FLASH_REVIEW
}

export const FLASH_REVIEW_SHAPE = `{"passed":true,"built":"","look":"","evidence":[],"asked":[{"of":1,"there":true,"saw":"","proof":[],${PROMISE_SHAPE}}],"findings":[],"gone":[],"shots":[]}`

const FLASH_FINISH = `${FLASH_TEXT_ONLY} Skip all further tool calls. Keep independent observations, proof IDs per wish, concrete failures and absolute screenshot paths in "shots" and "pair" when available. Keep exact promise quotes and their individual proof arrays. Paths alone prove nothing. State gaps separately. Never pass without evidence.`

export const FLASH_REVIEW_NOW = `Finish the Angel review now. Return the requested JSON with actual evidence and any observed material failures. Keep the path and observed failure for each blocker. Separate unverified gaps from failures. ${INDEPENDENT} ${FLASH_FINISH}`

export const FLASH_CORRECTION = `Your turn ended without the asked answer. Use your existing review. Return only one complete JSON verdict, with no commentary. Keep all observed failures with the affected path and actual result. ${INDEPENDENT} Include "passed" as a boolean and "evidence" as an array of specific observations, or give the observation in each checked wish's "saw". Give each checked wish a boolean "there". Use false only for an observed miss or a check requiring live data ("live":true). Describe it in "saw". For a separate blocker set "stops":"must" in "findings" and put the affected path and actual failure in "text". A proof ID needs its result. Omit copied examples. Never invent proof. Preserve the original fields and scope. Do not restart the review. ${FLASH_FINISH}`
