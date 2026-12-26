/** An absent question ID is ambiguous. Only an explicit permission request or CLI refusal confirms approval. */
export function isApprovalRequest(entry: unknown): boolean {
  if (!entry || typeof entry !== "object") return false
  const { kind, type } = entry as { kind?: unknown; type?: unknown }
  return [kind, type].some(x => typeof x === "string" && /^(?:approval|permission|confirm|confirmation|tool[_-]?approval|request[_-]?approval)$/i.test(x.trim()))
}
