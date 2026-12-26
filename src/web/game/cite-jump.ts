/** Open a citation locally or navigate to its source. */
import { agentHref, changesHref, godTurnHref } from "../places.ts"
import { go } from "../ui.tsx"
import { activeChatScope, type CiteTarget, type CiteOpenResult, type CiteOpenRequest, citeHandlers, pendingJump } from "../cite.tsx"

let citeOpenSeq = 0

/** Chooses where to go for a cited passage and hands it to the page that shows it. */
export function openCite(
  cite: CiteTarget,
  opts?: { viaKeyboard?: boolean; projectId?: string },
): Promise<CiteOpenResult> {
  const target: CiteTarget = {
    ...cite,
    ...(cite.project || opts?.projectId ? { project: cite.project ?? opts?.projectId } : {}),
  }
  return new Promise<CiteOpenResult>(resolve => {
    let settled = false
    const done = (res: CiteOpenResult) => {
      if (settled) return
      settled = true
      if (pendingJump.current?.seq === req.seq) pendingJump.current = undefined
      resolve(res)
    }
    const req: CiteOpenRequest = {
      seq: ++citeOpenSeq,
      cite: target,
      viaKeyboard: opts?.viaKeyboard,
      resolve: done,
    }
    for (const h of citeHandlers) {
      if (h(req)) return
    }
    // No mounted page claimed it locally -> navigate to the destination route.
    let dest: string | undefined
    const isQuestPageTarget = !!target.quest && (
      !!target.task || !!target.agent || !!target.change ||
      (!!target.part && target.part !== "plan" && target.part !== "built")
    )
    if (target.turn !== undefined) {
      if (target.project) dest = godTurnHref(target.project, target.turn).slice(1)
    } else if (target.message) {
      if (target.project) dest = `w/${target.project}/chat/${target.message}`
    } else if (target.quest) {
      if (target.agent) {
        if (target.project) dest = agentHref({ at: "w", id: target.project }, target.quest, target.agent).slice(1)
      } else if (target.change) {
        if (target.project) {
          dest = changesHref(
            { at: "w", id: target.project },
            target.quest,
            target.change.view || "quest",
            target.change.path,
            target.change.line,
          ).slice(1)
        }
      } else {
        const questSub = target.task
          ? `/task/${encodeURIComponent(target.task)}`
          : target.part
            ? `/${encodeURIComponent(target.part)}`
            : ""
        if (isQuestPageTarget || (!!target.project && activeChatScope?.chat === target.project)) {
          dest = target.project ? `w/${target.project}/quest/${target.quest}${questSub}` : undefined
        } else if (target.project) {
          dest = `w/${target.project}/chat`
        }
      }
    }
    if (!dest) {
      done("gone")
      return
    }
    pendingJump.current = req
    go(dest)
    // Safety timeout if target route never claims the pending request.
    setTimeout(() => {
      if (!settled && pendingJump.current?.seq === req.seq) done("gone")
    }, 10_000)
  })
}
