/**
 * Pure task difficulty and risk assessment: parsing, sensitive-change protection,
 * fast-lane pre-launch assessment, and shared rubric text for planning prompts and Teach trials.
 * No store, no git, no servers.
 */
import { hide } from "./secret.ts"
import { forbiddenPathReason, ICHOR_ENGINE_PATHS, normalizePath, pathWords, SMALL_MAX_FILES } from "./small.ts"
import type { Task } from "./types.ts"

export type TaskAssessment = { hard: number; risk: "low" | "high"; riskWhy: string }
export type TaskModelSource = "owner" | "rule" | "automatic"
export type TaskAssessInput = { title: string; brief: string; files?: string[]; role?: string }

export const RISK_WHY_MAX = 240

/** Compact task difficulty and risk rubric shared by planning prompts and Teach trials. */
export const ASSESSMENT_GUIDE =
  `Task fields "hard":1-5 (separate from quest "hard"), "risk":"low"|"high", "riskWhy":"short reason <=240 chars" (required, nonblank). ` +
  `Difficulty: 1-2 clear everyday work (lookups, wording, clear small changes, simple tests), 3 intermediate, 4-5 hard. ` +
  `Risk is independent of difficulty: changes to engine control, persistence, security, sign-in, or money are "high" risk even if short; read-only lookups or wording/docs about a subject without changing behavior can be "low" risk.`

const EXTRA_ENGINE_PATHS: ReadonlySet<string> = new Set([
  "src/task-assessment.ts",
  "src/task-dispatch.ts",
  "src/task-routing.ts",
  "src/task-routing-match.ts",
  "src/teach.ts",
  "src/teach-try.ts",
  "src/taught.ts",
  "src/model-sets.ts",
  "src/model-list.ts",
  "src/model-attempts.ts",
  "src/model-history.ts",
  "src/model-savings.ts",
  "src/deepseek.ts",
  "src/lane.ts",
  "src/undo.ts",
  "src/undo-data.ts",
  "src/touched.ts",
  "src/touched-calls.ts",
  "src/orders.ts",
  "src/asked.ts",
])

const EXTRA_SENSITIVE_WORDS: ReadonlySet<string> = new Set([
  "rbac", "acl", "jwt", "crypto", "cipher", "encrypt", "decrypt", "hmac",
  "csrf", "cors", "csp", "sso", "oidc", "saml", "passkey", "webauthn", "mfa", "totp",
  "cookie", "cookies", "stripe", "paddle", "refund", "subscription", "ledger",
  "tax", "taxes", "budget", "spend", "quota",
  "sqlite", "postgres", "prisma", "drizzle", "backup", "restore", "persist", "persistence",
  "orchestrator", "scheduler", "dispatcher", "security", "sandbox", "firewall", "webhook",
])

const NON_DOC_TEXT_NAMES = /^(?:requirements|constraints|agents|claude|instructions|skill)(?:[._-].*)?\./i
const INFRA_PATH_PREFIX = /(?:^|\/)(?:infra|infrastructure|terraform|tofu|k8s|kubernetes|helm|ansible|systemd|\.github)\//i

const PATH_WITH_SLASH = /(?:^|[\s"'`(\[{,])((?:\.?\/)?(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+(?:\.[A-Za-z0-9_-]+)?)/g
const KNOWN_PATH_ROOTS = /^(?:src|deploy|docs|doc|infra|db|migrations|api|server|app|lib|pkg|scripts|config|k8s|terraform|tofu|prisma|drizzle|\.github|\.circleci|\.buildkite)\//i
const BARE_SENSITIVE_FILE = /\b(package\.json|bun\.lockb?|package-lock\.json|yarn\.lock|pnpm-lock\.ya?ml|dockerfile(?:\.[a-z0-9_-]+)?|docker-compose(?:\.[a-z0-9_-]+)?\.ya?ml|\.env(?:\.[a-z0-9_-]+)?|quests\.ts|auth\.ts|store\.ts|schema\.ts|models\.ts|prompts\.ts|god\.ts|main\.ts|access\.ts|rights\.ts|member\.ts|secret\.ts|task-assessment\.ts|task-dispatch\.ts|task-routing\.ts|task-routing-match\.ts)\b/gi

const READ_ONLY_CUE = /\b(?:read[- ]only|do not edit|don't edit|without editing|edit nothing|no code changes?|no file changes?|look up|lookup|find where|explain how|inspect|audit only|report only|answer (?:how|why|whether|what))\b/i
const NEGATED_EDIT = /\b(?:do not|don't|never|without|no)\s+(?:code\s+|file\s+)?(?:edit(?:ing|s)?|chang(?:e|es|ing)|modif(?:y|ying)|updat(?:e|ing)|touch(?:ing)?)\b|\bedit nothing\b/gi
const MUTATION_VERB = /\b(?:fix|change|modify|update|edit|add|remove|delete|erase|destroy|purge|wipe|grant|give|let|allow|promote|make|drop|refactor|implement|rewrite|patch|tweak|adjust|bypass|skip|disable|enable|migrate|enforce|charge|bill|deploy|rename|reword|set|lower|raise|increase|decrease|relax|loosen|copy|clone|double|halve)\b/i

const WORDING_CUE = /\b(?:typo|typos|spelling|misspell\w*|wording|reword\w*|phrasing|copy(?:write|writing|[- ]?only|[- ]?edit|[- ]?tweak|[- ]?fix)|(?:ui|ux|help|button|link|page|error|empty[- ]?state|welcome|onboarding|marketing|modal|dialog|banner|tooltip|label)\s+copy|label|labels|heading|headings|title text|button text|link text|tooltip|tooltips|placeholder|placeholders|caption|captions|microcopy|faq|readme|docs|documentation|changelog|text only|wording only|strings? only|message text|error message|empty state text|translate|translation|glossary|clarify)\b/i
const STRONG_BEHAVIOR_ACTION = /\b(?:bypass|skip|disable|enable|relax|loosen|enforce|migrate|drop|purge|wipe|truncate|delete|remove|rotate|encrypt|decrypt|charge|refund|deploy|rollout|grant|revoke|deny|block|redact\w*|allow (?:guests?|members?|users?|anyone))\b/i
const BEHAVIOR_CUE = /\b(?:logic|behavior|behaviour|flow|validation|validate|verify|verification|enforce|enforcement|guard|bypass|skip|disable|enable|relax|loosen|timeout|ttl|expir(?:e|y|ation|ed)|hash|encrypt|decrypt|hmac|jwt|sign(?:ing)?(?![- ]in\b)|rotate|rotation|refresh|redirect|callback|endpoint|handler|middleware|webhook|query|queries|database|databases|production|staging|clone|dump|export|import|replicate|sync|seed|transfer|overwrite|schema|migration|migrate|table|column|index|drop|purge|wipe|truncate|delete|remove|cleanup|rollback|backup|restore|calculate|calculation|rounding|price|prices|pricing|subscription|subscriptions|double|halve|discount|fee|fees|charge|refund|cap|budget|spend|rate[- ]limit|dispatch|orchestrat\w*|schedul\w*|fallback|routing|state machine|merge|deploy|rollout|release|pipeline|workflow|permission|grant|revoke|deny|block|redact\w*|sandbox|firewall|lockfile|dependency|dependencies|upgrade|downgrade|bug|crash|race|deadlock|retry|retries|allow (?:guests?|members?|users?|anyone)|who may sign in|check(?:s|ing)?|rule(?:s)?|policy|policies|header(?:s)?|cookie(?:s)?|token(?:s)?)\b/i

const OP_WORD = "(?!(?:to|for|from|about|how|why|where|when|explain\\w*|describ\\w*|document\\w*|mention\\w*)\\b)[a-z0-9'_-]+"
const OP_GAP = `(?:[ \\t]+${OP_WORD}){0,3}[ \\t]+`
const NOT_WORDING_MODIFIER = "(?![ \\t]+(?:text|wording|copy|label|labels|heading|headings|title|button|link|tooltip|tooltips|placeholder|placeholders|caption|captions|docs?|documentation|readme|faq|help|guide|message|messages|prompt)\\b)"

const SENSITIVE_OPERATIONS: readonly { label: string; pattern: RegExp }[] = [
  {
    label: "destructive deletion",
    pattern: /\b(?:delete|erase|destroy|wipe|purge|truncate|drop|remove|clear)\b[^.\n]{0,80}\b(?:all|everything|projects?|workspaces?|repositories|repos?|files?|documents?|records?|data|backups?|databases?|tables?|rows?|quests?|tasks?)\b/i,
  },
  {
    label: "access grant",
    pattern: /\b(?:(?:let|allow|enable)\s+(?:(?:all|every|any)\s+)?(?:users?|members?|visitors?|guests?|anyone|everyone)\s+(?:to\s+)?(?:view|read|see|edit|write|modify|access|download|upload|manage|delete)|(?:give|grant)\b[^.\n]{0,60}\b(?:access|permissions?|rights))\b/i,
  },
  {
    label: "privilege change",
    pattern: /\b(?:(?:make|promote|assign|grant|give|set|add|elevate)\b[^.\n]{0,60}\b(?:admins?|administrators?|owners?|superusers?|privileges?|roles?)|(?:(?:all|every|any) (?:users?|members?)|anyone|everyone|visitors?|guests?|anonymous users?|the public)\s+(?:can|may|will be able to)\s+(?:now\s+)?(?:view|read|see|edit|write|modify|access|download|upload|manage|delete))\b/i,
  },
  {
    label: "account deletion",
    pattern: new RegExp(
      `\\b(?:delete|remove|erase|destroy|purge|wipe|drop|close|deactivate|disable)${OP_GAP}(?:accounts?|users?)\\b${NOT_WORDING_MODIFIER}`,
      "i",
    ),
  },
  {
    label: "resource visibility",
    pattern: /\b(?:private\b[^.\n]{0,60}\bpublic|(?:publish|expose|share)\b[^.\n]{0,40}\bprivate|(?:make|set|change|switch)\b[^.\n]{0,40}\b(?:visibility|public|private)|(?:let|allow|grant|enable|give)\b[^.\n]{0,40}\b(?:anonymous|unauthenticated|signed[- ]out|guests?|anyone|everyone|public))\b/i,
  },
  {
    label: "persistence/storage",
    pattern: new RegExp(
      `\\b(?:copy|clone|replicate|sync|dump|export|import|seed|migrate|move|transfer|overwrite|replace|reset|truncate|wipe|purge|drop|delete|remove|clear|modify|alter|change|update|edit|rename|restore|back[- ]?up)${OP_GAP}(?:database|databases|db|sqlite|postgres|schema|migrations?|tables?|columns?|indexes?|records?|rows?|store|storage|backups?|saved[- ]?documents?|production[- ]?data|user[- ]?data)\\b${NOT_WORDING_MODIFIER}`,
      "i",
    ),
  },
  {
    label: "money/billing",
    pattern: new RegExp(
      `\\b(?:double|halve|triple|multiply|divide|raise|lower|increase|decrease|change|update|modify|set|adjust|cut|bump|reduce|cap|uncap|waive|discount|charge|bill|refund|credit|debit|transfer|send|withdraw|payout|pay|skip|bypass|disable|enable|enforce|calculate|recalculate|round|remove|delete)${OP_GAP}(?:price|prices|pricing|fee|fees|cost|costs|charge|charges|discount|discounts|subscription|subscriptions|billing|invoice|invoices|payment|payments|checkout|budget|budgets|spend|spending|(?:spend(?:ing)?|daily|monthly|budget|cost|billing|rent(?:al)?)[- ]?(?:cap|caps|limit|limits)|rate[- ]?limits?|quota|quotas|credit|credits|balance|wallet|ledger|tax|taxes|refund|refunds)\\b${NOT_WORDING_MODIFIER}`,
      "i",
    ),
  },
  {
    label: "sign-in/security",
    pattern: new RegExp(
      `\\b(?:bypass|skip|disable|enable|relax|loosen|weaken|tighten|enforce|change|update|modify|set|adjust|extend|shorten|rotate|revoke|grant|deny|block|allow|expose|leak|copy|export|share|clear|delete|remove|reset|hash|encrypt|decrypt|verify|validate)${OP_GAP}(?:sign[- ]?in|sign[- ]?out|sign[- ]?up|log[- ]?in|auth(?:entication|orization)?|oauth|oidc|saml|sso|passkey|mfa|2fa|two[- ]factor|totp|passwords?|sessions?|cookies?|(?:access|auth|refresh|session|csrf|oauth|api|bearer|sign[- ]?in|id)[- ]?tokens?|secrets?|api[- ]?keys?|credentials?|private[- ]?keys?|signing[- ]?keys?|permissions?|rights|access|roles?|rbac|acl|allowlist|csrf|cors|csp|firewall|sandbox|guests?|members?)\\b${NOT_WORDING_MODIFIER}`,
      "i",
    ),
  },
  {
    label: "engine control",
    pattern: new RegExp(
      `\\b(?:change|update|modify|rewrite|refactor|replace|bypass|skip|disable|enable|switch|override|alter|adjust|tweak|fix|remove|delete|deploy|rollout|release)${OP_GAP}(?:fallback|routing|dispatch(?:er|ing)?|scheduler|orchestrat(?:or|ion)|quest[- ]?engine|ichor[- ]?engine|state[- ]?machine|fast[- ]?lane|merge[- ]?logic|join[- ]?logic|proving[- ]?runner|proof[- ]?runner|ci[- ]?workflow|github[- ]?actions|deployment|rollout|release[- ]?pipeline|terraform|tofu|kubernetes|dockerfile|systemd|infrastructure)\\b${NOT_WORDING_MODIFIER}`,
      "i",
    ),
  },
]

const SENSITIVE_DOMAINS: readonly { label: string; pattern: RegExp }[] = [
  {
    label: "sign-in/authentication",
    pattern: /\b(?:sign[- ]?in|sign[- ]?out|sign[- ]?up|log[- ]?in|log[- ]?out|auth(?:enticat\w*|oriz\w*)?|oauth|oidc|saml|sso|passkey|webauthn|mfa|2fa|two[- ]factor|totp|passwords?|session(?:s| handling| expiry| timeout| token| cookie)?|who may sign in)\b/i,
  },
  {
    label: "security/access",
    pattern: /\b(?:security|permissions?|access control|project visibility|private (?:projects?|resources?|files?|documents?|repos?|repositories)|anonymous (?:access|visitors?|users?)|account deletion|rbac|acl|rights|allowlist|(?:guest|member|owner) (?:access|permissions?|visibility|rights|only)|(?:allow|grant|deny|block) (?:guests?|members?|users?|anyone)|member (?:filter\w*|redact\w*)|secrets?|api[- ]?keys?|credentials?|access tokens?|auth tokens?|refresh tokens?|jwt|encrypt\w*|decrypt\w*|crypto\w*|hmac|signing key|csp|cors|csrf|sandbox|firewall|rate[- ]?limit\w*|private key|key rotation)\b/i,
  },
  {
    label: "persistence/storage",
    pattern: /\b(?:persist(?:ence|ing)?|storage|database|sqlite|postgres|prisma|drizzle|schema|migrations?|migrate data|sql\b|store\.ts|saved documents?|data model|backup|restore|purge|wipe|truncate|delete (?:data|records?|rows?|users?|quests?|tasks?|files?|tables?|documents?)|drop (?:table|column|index))\b/i,
  },
  {
    label: "money/billing",
    pattern: /\b(?:money|payments?|billing|invoices?|checkout|pricing|price calculation|charges?|refunds?|subscriptions?|wallets?|credits?|ledger|tax(?:es)?|spend(?:ing)? (?:cap|limit|budget)|daily spend|monthly spend|budget|rent(?:ed|ing|al)? (?:machines?|servers?|cost|money|limit|spend|caps?)|stripe|paddle)\b/i,
  },
  {
    label: "engine control",
    pattern: /\b(?:engine control|quest engine|ichor engine|state machine|orchestrat(?:or|ion)|task dispatch(?:er|ing)?|dispatch(?:er)? (?:logic|order|loop)|model routing|model selection|routing policy|fallback (?:logic|routing|policy)|limit (?:handling|tracking|fallback logic)|merge (?:engine|logic)|join (?:engine|logic)|fast[- ]lane (?:guard|check|policy|rules?)|proving runner|proof runner|ci workflow|github actions|deploy(?:ment|ing)?|rollout|release pipeline|terraform|tofu|kubernetes|dockerfile|docker-compose|systemd|infrastructure)\b/i,
  },
]

function boundReason(text: string): string {
  const cleaned = hide(text).replace(/\s+/g, " ").trim()
  if (cleaned.length <= RISK_WHY_MAX) return cleaned
  return cleaned.slice(0, RISK_WHY_MAX).trimEnd()
}

/** Parses an explicit task assessment, accepting only integer hard 1-5, low/high risk and a nonblank <=240-char reason. */
export function assessmentOf(raw: unknown): TaskAssessment | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const rec = raw as Record<string, unknown>
  if (typeof rec.hard !== "number" || !Number.isInteger(rec.hard) || rec.hard < 1 || rec.hard > 5) return undefined
  if (rec.risk !== "low" && rec.risk !== "high") return undefined
  if (typeof rec.riskWhy !== "string") return undefined
  const riskWhy = boundReason(rec.riskWhy)
  if (!riskWhy) return undefined
  return { hard: rec.hard, risk: rec.risk, riskWhy }
}

/** Formats an earlier valid task assessment for replan context, omitting missing or malformed ones. */
export function formatAssessment(t: Pick<Task, "hard" | "risk" | "riskWhy">): string {
  const a = assessmentOf(t)
  return a ? ` [hard ${a.hard}/5, ${a.risk} risk: ${a.riskWhy}]` : ""
}

function isDocPath(normPath: string): boolean {
  const lower = normPath.toLowerCase()
  const base = lower.split("/").pop() ?? ""
  if (!base || base.startsWith(".env") || INFRA_PATH_PREFIX.test(lower)) return false
  if (NON_DOC_TEXT_NAMES.test(base)) return false
  return /\.(?:md|mdx|rst|txt)$/i.test(base)
}

function sensitiveFileReason(rawPath: string): string | undefined {
  const norm = normalizePath(rawPath)
  if (!norm || isDocPath(norm)) return undefined
  const lower = norm.toLowerCase()
  const base = lower.split("/").pop() ?? ""
  const forbidden = forbiddenPathReason(norm)
  if (forbidden) return forbidden
  if (!lower.includes("/") && (ICHOR_ENGINE_PATHS.has(`src/${base}`) || EXTRA_ENGINE_PATHS.has(`src/${base}`))) return `Touches engine control file (${norm}).`
  if (lower.startsWith("src/orders/")) return `Touches API order handler (${norm}).`
  if (EXTRA_ENGINE_PATHS.has(lower)) return `Touches engine control file (${norm}).`
  for (const w of pathWords(norm)) {
    const hit = EXTRA_SENSITIVE_WORDS.has(w) || (w.length > 3 && w.endsWith("s") && EXTRA_SENSITIVE_WORDS.has(w.slice(0, -1)))
    if (hit) return `Touches sensitive area "${w}" (${norm}).`
  }
  return undefined
}

function extractMentionedPaths(text: string): string[] {
  const stripped = text.replace(/https?:\/\/\S+/gi, " ")
  const found = new Set<string>()
  for (const m of stripped.matchAll(PATH_WITH_SLASH)) {
    const raw = (m[1] ?? "").replace(/[.,;:!?)'"`\]}]+$/, "")
    const norm = normalizePath(raw)
    if (!norm) continue
    if (/\.[a-z0-9]{1,8}$/i.test(norm) || KNOWN_PATH_ROOTS.test(norm)) found.add(norm)
  }
  for (const m of stripped.matchAll(BARE_SENSITIVE_FILE)) {
    const norm = normalizePath(m[1] ?? "")
    if (norm) found.add(norm)
  }
  return [...found]
}

function isReadOnlyTask(task: TaskAssessInput, text: string): boolean {
  if (task.role === "scout") return true
  if (task.files?.some(f => !isDocPath(normalizePath(f)))) return false
  return READ_ONLY_CUE.test(text) && !MUTATION_VERB.test(text.replace(NEGATED_EDIT, " "))
}

function isWordingOnly(text: string): boolean {
  if (!WORDING_CUE.test(text)) return false
  // Ignore subject nouns only where they qualify displayed text. Keep any other action visible.
  const actions = text.replace(/\b(?:verification|subscriptions?|refunds?|databases?|payments?|tokens?|permissions?|prices?|pricing|billing|charges?)\s+(?=(?:help |button |error )?(?:messages?|labels?|text|copy|wording|captions?|tooltips?)\b)/gi, "")
  return !BEHAVIOR_CUE.test(actions)
}

function isDescriptiveMention(text: string, path: string): boolean {
  const escaped = path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  return new RegExp(`\\b(?:about|describing|explaining|documenting|mentions?|references?)\\b[^.\\n]{0,40}${escaped}`, "i").test(text)
}

function stripSafePaths(text: string, mentioned: readonly string[]): string {
  let out = text
  for (const p of mentioned) {
    if (!sensitiveFileReason(p)) out = out.replaceAll(p, " ; ")
  }
  return out
}

function sensitiveChangeReason(task: TaskAssessInput, text: string, small?: boolean): string | undefined {
  const files = (task.files ?? []).map(normalizePath).filter(Boolean)
  if (small && files.length > SMALL_MAX_FILES) {
    return `Changes ${files.length} files, exceeding fast-lane limit of ${SMALL_MAX_FILES}.`
  }
  for (const f of files) {
    const why = sensitiveFileReason(f)
    if (why) return why
  }

  const allDeclaredAreDocs = files.length > 0 && files.every(isDocPath)
  const mentioned = extractMentionedPaths(text)
  // Ignore formatting and displayed actions, keeping separate deletion instructions intact.
  const actions = text
    .replace(/\bremove (?:all )?(?:unused imports?|trailing (?:spaces?|whitespace))(?=$|[.,!;\n]| (?:from|in|across)\b)/gi, "format")
    .replace(/\b((?:typos?|spelling|wording) (?:in|on|of) (?:the )?)["'“]?(?:delete|remove|erase|clear) (?:all )?[\w-]+["'”]? (?=button\b|label\b)/gi, "$1")
  const wording = isWordingOnly(actions)

  for (const p of mentioned) {
    const why = sensitiveFileReason(p)
    if (!why) continue
    if ((allDeclaredAreDocs || wording) && isDescriptiveMention(text, p)) continue
    return why
  }

  const intentText = stripSafePaths(actions, mentioned)
  const opDomains = SENSITIVE_OPERATIONS.filter(d => d.pattern.test(intentText)).map(d => d.label)
  if (opDomains.length) return `Performs a sensitive ${opDomains.join(" and ")} operation; sensitive changes are high risk even alongside wording edits.`

  if (allDeclaredAreDocs && !STRONG_BEHAVIOR_ACTION.test(text)) return undefined
  if (wording) return undefined

  const domains = SENSITIVE_DOMAINS.filter(d => d.pattern.test(intentText)).map(d => d.label)
  if (domains.length) return `Changes ${domains.join(" and ")} behavior; sensitive changes are high risk even when short.`
  return undefined
}

/**
 * Resolves a lasting TaskAssessment from raw model output and task evidence.
 * Protects sensitive changes even if understated, distinguishes read-only lookups and wording-only edits,
 * gives genuinely small fast-lane tasks a reasoned low assessment, and never silently certifies missing/malformed
 * assessments as low risk.
 */
export function assessTask(raw: unknown, task: TaskAssessInput, small?: boolean): TaskAssessment {
  const parsed = assessmentOf(raw)
  const text = `${task.title ?? ""}\n${task.brief ?? ""}`
  const readOnly = isReadOnlyTask(task, text)

  if (!readOnly) {
    const sensitive = sensitiveChangeReason(task, text, small)
    if (sensitive) {
      return {
        hard: parsed ? parsed.hard : 3,
        risk: "high",
        riskWhy: parsed?.risk === "high" ? parsed.riskWhy : boundReason(sensitive),
      }
    }
  }

  if (parsed) return parsed
  if (readOnly) {
    return {
      hard: 1,
      risk: "low",
      riskWhy: "Read-only lookup makes no code or data changes.",
    }
  }
  if (small) {
    return {
      hard: 1,
      risk: "low",
      riskWhy: "Fast-lane small change with no sensitive files or risky behavior detected.",
    }
  }
  return {
    hard: 3,
    risk: "high",
    riskWhy: "Missing or invalid task assessment; cannot treat unassessed change as low risk.",
  }
}
