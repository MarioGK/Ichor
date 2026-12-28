import { isDeepStrictEqual } from "node:util"
import { sha } from "../auth.ts"
import { explain } from "../capabilities/read.ts"
import { policyCall, policyCandidate } from "../god/admin-policy-intent.ts"
import { verifiedOwnerNote } from "../owner-action.ts"
import { managePolicy } from "../policies/manage.ts"
import { get } from "../store.ts"
import { adminSubmission, resolveAdmin, type AdminBinding } from "./binding.ts"
import { requireAdmin } from "./input.ts"
import { originalAdminText } from "./intake.ts"
import type { IchorCall, IchorReply } from "./mcp-contract.ts"

// Even a permissive SDK host cannot reinterpret a policy request as a
// one-off setting change or Undo.
export function policySubmission(binding: AdminBinding) {
  return adminSubmission(binding)?.ids.some(id => {
    const note = get("message", id)
    return note && policyCandidate(originalAdminText(note) ?? "")
  })
}

export async function callPolicy(binding: AdminBinding, call: IchorCall): Promise<IchorReply> {
  const c = resolveAdmin(binding), submission = adminSubmission(binding)
  requireAdmin(c.me.owner && c.audience === "private" && !c.quest && c.project && submission?.ids.length === 1)
  const note = get("message", submission.ids[0]!)
  requireAdmin(note?.ownerOnly && note.by === c.me.id && verifiedOwnerNote(note.id, submission.project) &&
    originalAdminText(note) === note.text &&
    isDeepStrictEqual(call, policyCall(note.text)))
  const project = c.project.id
  // The accepted submission survives a transport retry. Neither a tool-call
  // id nor a freshly allocated connection can create a second draft.
  const requestId = sha(JSON.stringify(["god-policy", c.me.id, project, note.id]))
  const draft = call.name === "ichor_execute" && call.arguments.policyDraft
  const info = explain(c, "control.policy.inspect")
  requireAdmin(info)
  const prior = await managePolicy(binding, { action: "inspect", project, requestId })
  requireAdmin(prior.ok)
  const matching = (views: typeof prior.views) => draft && views.some(v => v.status === "draft" &&
    !v.review && !v.authorizedAt && isDeepStrictEqual(v.terms, { project, ...draft }))
  let views = prior.views
  if (draft && !matching(views)) {
    const reply = await managePolicy(binding, { action: "draft", project, requestId, terms: { project, ...draft } })
    requireAdmin(reply.ok && matching(reply.views))
    views = reply.views
  }
  const reason = draft ? "Inactive draft in Settings. Review the exact terms before authorizing."
    : views.length ? views.map(v => v.status + " · " + v.terms.actions.map(a =>
      a.id === "setting.god.models.fallback" ? "Ask me" : "Party → " + a.value).join(", ")).join("\n").slice(0, 2000)
    : "No standing policies in this workspace."
  return {
    text: JSON.stringify({ status: draft ? "draft" : "inspected", link: info.link,
      ...(!draft && { policies: views.map(({ status, terms, remaining, expiresAt }) => ({ status, terms, remaining, expiresAt })) }) }),
    result: { requestId, status: "preview", undo: false, reason, presentation: { kind: "answer", message: reason },
      items: [{ id: info.id, title: draft ? "Inactive policy draft" : info.title, scope: info.scope, status: "preview", reason,
        link: info.link, consequences: info.consequences, evidence: [], undo: false }] },
  }
}
