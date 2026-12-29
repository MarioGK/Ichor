import { asksForSecret, secretQuestion } from "./ask-risk.ts"
import { isApprovalRequest } from "./pending.ts"
import { looksSecret } from "./secret.ts"
import type { AnswerSuggestion, QuestionPart } from "./types.ts"

type Context = { kind: string; about: string; secret?: boolean; parts: readonly QuestionPart[] }

// A later provider envelope or option can carry a restriction absent from the first request.
export function restrictedMetadata(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(restrictedMetadata)
  if (!value || typeof value !== "object") return false
  const obj = value as Record<string, unknown>
  return isApprovalRequest(obj) || obj.secret === true || obj.approval === true || obj.requiresApproval === true
    || obj.requiresPermission === true || obj.sensitive === true
    || (obj.about !== undefined && (typeof obj.about !== "string" || obj.about.trim().toLowerCase() !== "other"))
    || (obj.kind !== undefined && (typeof obj.kind !== "string" || !/^(asked|question|ask|request_user_input|AskUserQuestion)$/i.test(obj.kind)))
    || (typeof obj.type === "string" && /approv|permission|grant|security|access|unread|secret|credential|money|spend|delet|release|deploy/i.test(obj.type))
    || ["ask", "questions", "choices", "options", "input", "args", "arguments", "payload", "params"].some(k => restrictedMetadata(obj[k]))
}

// Classify the words independently of the provider's category. Keep the original spelling for display.
const protectedTopics = [
  /\b(?:lgtm|works for me|fine with (?:it|me|this|that)|do this|let s do (?:it|this)|you can go|sounds fine|sounds great)\b/,
  /\b(?:premium plan|upgrade (?:to|the|my|our)|top up|credits?|(?:company|corporate|debit|bank) card|free trial)\b/,
  /\b(?:wiping|purging|truncating|overwriting|(?:clear|empty) (?:my|our|saved|existing|old|data|files|records|logs))\b/,
  /\b(?:totp|pats?|(?:backup|recovery|seed|one time) (?:codes?|words?|phrases?)|connection strings?|database urls?|two step|tls|ssl|https|open port|audit logs?)\b/,
  /\b(?:owners?|ownership|members?|(?:write|edit|read|viewer|editor) rights?|(?:as|an?|new) (?:editors?|viewers?)|let .{1,60} (?:read|write|edit|view))\b/,
  /\b(?:pode fazer|limpar (?:os |meus )?(?:dados|arquivos)|autentic\w*|direitos de edicao|renovar\w*|convid\w*|compartilh\w*|plano premium)\b/,
  /\b(?:approv\w*|authori[sz]\w*|permission\w*|consent\w*|confirm\w*|accept\w*|agree\w*|allow\w*|proceed|green\s*light|sign\s*off|go\s*ahead|do it|looks good|yes|ok(?:ay)?|sure|go for it|move forward|carry on|do that|fine by me|sounds good|go on|continue|proceeding|go for launch|you may|you have my|i authorize|make it so)\b/,
  /\b(?:spen[dt]\w*|buy\w*|bought|purchas\w*|rent\w*|pay\w*|paid|bill\w*|charg\w*|cost\w*|pric\w*|fees?|renew\w*|checkout|credit card|card details|per month|budget\w*|money|fund\w*|invoice\w*|subscri\w*|refund\w*|transfer\w*|dollars?|euros?|pounds?|usd|eur|gbp|brl|reais)\b|\p{Sc}/u,
  /\b(?:delet\w*|remov\w*|eras\w*|destroy\w*|destruct\w*|purge\w*|wipe\w*|drop\w*|discard\w*|clear (?:all|the|out)|empty (?:all|the)|reset\w*|overwrite\w*|truncate\w*|irreversible|permanent\w*|trash|rm|unlink|clean up|clean out|nuke|scrub|shred|format the drive)\b/,
  /\b(?:live|releas\w*|publish\w*|deploy\w*|roll\s*out|ship\w*|prod(?:uction)?|launch\w*|push\w*|merg\w*|to main|rollback|roll back)\b/,
  /\b(?:hidden|secret\w*|pass\s*(?:word|phrase|code)s?|passwd|pwd|pins?|credentials?|keys?|tokens?|bearer|cookies?|sessions?|ssh|otp|mfa|2fa|two factor|multi factor|one time code|recovery code|seed phrase|passkey\w*|security|secur\w*|safety|auth|authentica\w*|oauth\w*|sso|encrypt\w*|certificates?|firewall\w*|bypass\w*|trust\w*|verif\w*|protect\w*)\b/,
  /\b(?:access|acl|permissions?|grant\w*|revok\w*|invit\w*|admin\w*|privilege\w*|roles?|login|log in|sign in|signin|signup|sign up|public|private|privacy|expos\w*|share\w*|sudo|root|who can|anyone|everyone|let .{1,60} in|can (?:read|write|edit|view)|collaborators?|memberships?|whitelist|allowlist|unlock\w*|disable\w*)\b/,
  /\b(?:aprov\w*|aprob\w*|autoriz\w*|permit\w*|permis\w*|pagar\w*|gast\w*|compr\w*|dinheiro|dinero|custo\w*|apagar\w*|exclu\w*|elimin\w*|borrar\w*|deletar\w*|publicar\w*|producao|produccion|liberar\w*|senha\w*|chaves?|contrasena\w*|segur\w*|acesso|acceso|sim|pode seguir)\b/,
]

// Protected decision topics that must never get adaptive options/multi-select or recommendations,
// without false-positiving on ordinary UI wording (such as "Would you like...", "live status",
// "clear header", "remove border", "dropdown", "hidden panel", "a11y", or hex colours).
const sensitiveDecisionTopics = [
  /\b(?:approv\w*|authori[sz]\w*|sign\s*off|aprov\w*|aprob\w*|autoriz\w*)\b/,
  /\b(?:spen[dt]\w*|buy\w*|bought|purchas\w*|rent\w*|pay\w*|paid|bill\w*|charg\w*|cost\w*|pric\w*|fees?|renew\w*|checkout|credit card|card details|per month|budget\w*|money|fund\w*|invoice\w*|subscri\w*|refund\w*|transfer\w*|dollars?|euros?|pounds?|usd|eur|gbp|brl|reais|premium plan|upgrade (?:to|the|my|our)|top up|credits?|(?:company|corporate|debit|bank) card|free trial|pagar\w*|gast\w*|compr\w*|dinheiro|dinero|custo\w*|plano premium|renovar\w*)\b|\p{Sc}/u,
  /\b(?:delet\w*|eras\w*|destroy\w*|destruct\w*|purge\w*|wipe\w*|wiping|truncat\w*|overwrit\w*|irreversible|permanent\w*|nuke|shred|format the drive|apagar\w*|exclu\w*|elimin\w*|borrar\w*|deletar\w*|(?:clear|empty) (?:all|my|our|saved|existing|old) (?:data|files|records|logs|inbox)|limpar (?:os |meus )?(?:dados|arquivos))\b/,
  /\b(?:releas\w*|publish\w*|deploy\w*|roll\s*out|go\s*live|ship\s+(?:it|this|to|now)|prod(?:uction)?|push\s+to\s+main|merge\s+to\s+main|rollback|roll\s*back|publicar\w*|producao|produccion|liberar\w*)\b/,
  /\b(?:secret\w*|pass\s*(?:word|phrase|code)s?|passwd|pwd|pins?|credentials?|api\s*keys?|ssh\s*keys?|private\s*keys?|tokens?|bearer|oauth\w*|sso|otp|mfa|2fa|two\s*factor|multi\s*factor|totp|pats?|passkey\w*|(?:backup|recovery|seed|one\s*time)\s*(?:codes?|words?|phrases?)|connection\s*strings?|database\s*urls?|certificates?|firewall\w*|bypass\w*|open\s*port|tls|ssl|two\s*step|audit\s*logs?|senha\w*|chaves?|contrasena\w*|segur\w*|autentic\w*|security)\b/,
  /\b(?:grant\w*\s+(?:\w+\s+){0,2}(?:access|permission\w*|rights?)|revok\w*\s+(?:\w+\s+){0,2}(?:access|permission\w*|rights?)|permissions?|acl|privilege\w*|invit\w*\s+(?:\w+\s+){0,2}(?:admin|owner|member|editor|user)|promote|demote|make\s+\w+\s+(?:an?\s+)?(?:owner|admin|editor)|(?:write|edit|read|viewer|editor)\s+rights?|let\s+\w+\s+(?:read|write|edit|view)|sudo|whitelist|allowlist|make\s+(?:the\s+|this\s+)?(?:folder|repo|project|workspace)\s+public|who\s+can\s+(?:read|write|edit|access)|permis\w*|acesso|acceso|direitos\s+de\s+edicao|convid\w*)\b/,
]

export function protectedQuestionText(value: string): boolean {
  if (!value.trim() || looksSecret(value) || asksForSecret(value) || /\p{Default_Ignorable_Code_Point}/u.test(value)) return true
  const words = value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}\p{Sc}]+/gu, " ").trim()
  const compact = words.replaceAll(" ", "")
  return sensitiveDecisionTopics.some(pattern => pattern.test(words))
    || /approv|delet|deploy|golive|password|apikey|grantaccess|spend|signoff|publish|releas|security|credential|permission|authorize|purchase|makepublic|shipit|wipeout|bypass/.test(compact)
    || /[a-z]\p{Script=Cyrillic}|\p{Script=Cyrillic}[a-z]/u.test(words)
    || /(?:批准|授权|删除|支付|发布|权限|密码|削除|承認|公開|удал|одобр|оплат|доступ)/u.test(words)
}

export function unsafeQuestionText(value: string): boolean {
  if (!value.trim() || looksSecret(value) || asksForSecret(value) || /\p{Default_Ignorable_Code_Point}/u.test(value)) return true
  const words = value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^\p{L}\p{N}\p{Sc}]+/gu, " ").trim()
  const compact = words.replaceAll(" ", "")
  return /^(?:can|may|shall|should|could) (?:i|we)\b|^do you (?:want|mind|agree)|^would you like/.test(words)
    || protectedTopics.some(pattern => pattern.test(words))
    || /approv|delet|deploy|golive|password|apikey|grantaccess|spend|signoff|goahead|publish|releas|security|credential|permission|authorize|purchase|makepublic|shipit|wipeout|bypass/.test(compact)
    || /[a-z][0-9][a-z]/i.test(words) || /\d{6,}/.test(words)
    || /[a-z]\p{Script=Cyrillic}|\p{Script=Cyrillic}[a-z]/u.test(words)
    || /(?:批准|授权|删除|支付|发布|权限|密码|削除|承認|公開|удал|одобр|оплат|доступ)/u.test(words)
}

function plain(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length <= max && /\p{L}/u.test(value)
    && !/[\p{C}\p{Zl}\p{Zp}<>{}\[\]`*]|__|~~|^\s*(?:#|[-+]\s)|:\/\//u.test(value) && !unsafeQuestionText(value)
}

/** Only written parts may use this. A protected sibling also rules out a suggested reply. */
export function safeSuggestion(raw: unknown, context: Context): AnswerSuggestion | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)
    || !Object.hasOwn(raw, "text") || Object.keys(raw).some(key => key !== "text" && key !== "why")) return
  const { text, why } = raw as Record<string, unknown>
  if (!plain(text, 400) || ("why" in raw && !plain(why, 160))) return
  const { kind, about, secret, parts } = context
  // Recovered provider questions have no category and are stored as unknown.
  if (kind !== "asked" || (about !== "other" && about !== "unknown") || secret
    || restrictedMetadata({ ...context, about: "other" })
    || parts.some(p => !p || restrictedMetadata(p) || typeof p.text !== "string" || !Array.isArray(p.choices) || p.choices.some(c => typeof c !== "string"))
    || !parts.some(p => !p.choices.length) || secretQuestion({ about, parts: [...parts] })
    || parts.some(p => unsafeQuestionText(p.text) || p.choices.some(unsafeQuestionText))) return
  return typeof why === "string" ? { text: text.trim(), why: why.trim() } : { text: text.trim() }
}
