/**
 * Owner-only risk detection and fail-closed safety gate for automatic God settlement.
 * Pure functions (no store, no I/O): detects deletion, spending, credentials/access, and go-live
 * signals independently of agent labels, and requires a positive safe-preference proof before
 * automatic God answering is allowed.
 */
import { looksSecret } from "./secret.ts"
import type { Question, QuestionAbout, QuestionPart } from "./types.ts"

const foldLatin = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "")

const NON_SECRET_KEY = /\b(?:primary|foreign|composite|sort|partition|cache|object|json|map|dict|shortcut|hot|arrow|enter|escape|tab|shift|ctrl|alt|meta|keyboard)\s+key\b|\b(?:max|context|input|output|prompt|completion)\s+tokens?\b|\btoken\s+(?:limit|count|budget)\b|\b(?:clave|chave)\s+(?:primaria|foranea|estrangeira|composta|de\s+ordenacao|de\s+cache)\b|\bcle\s+(?:primaire|etrangere|composite|de\s+tri|de\s+cache)\b|\b(?:primar|fremd)schl(?:u|ue)ssel[ns]?\b|\b(?:palabra\s+clave|palavras?[- ]?chave)\b/gi

const SECRET_ASK_LATIN_RE = /\b(?:pass[-_ ]?codes?|pins?|api[-_ ]?keys?|secret[-_ ]?keys?|private[-_ ]?keys?|access[-_ ]?keys?|signing[-_ ]?keys?|encryption[-_ ]?keys?|ssh[-_ ]?keys?|master[-_ ]?keys?|client[-_ ]?secrets?|webhook[-_ ]?secrets?|app[-_ ]?secrets?|auth[-_ ]?secrets?|jwt[-_ ]?secrets?|passwords?|passphrases?|passwd|credentials?|access[-_ ]?tokens?|auth[-_ ]?tokens?|bearer[-_ ]?tokens?|api[-_ ]?tokens?|bot[-_ ]?tokens?|github[-_ ]?tokens?|refresh[-_ ]?tokens?|session[-_ ]?tokens?|oauth[-_ ]?tokens?|personal[-_ ]?access[-_ ]?tokens?|secret[-_ ]?tokens?|private[-_ ]?tokens?|contrasenas?|claves?\s+(?:de\s+api|api|privadas?|secretas?|de\s+acceso|ssh|maestras?|de\s+firma|de\s+cifrado)|credenciales?|frases?\s+(?:de\s+contrasena|secretas?)|tokens?\s+de\s+(?:acceso|acesso|api|autenticacion|autenticacao|sesion|sessao|actualizacion|atualizacao|oauth)|secretos?\s+(?:de\s+(?:api|cliente|webhook|app|aplicacion)|del\s+(?:cliente|webhook))|senhas?|palavras?[- ]?passe|chaves?\s+(?:de\s+api|api|privadas?|secretas?|de\s+acesso|ssh|mestras?|de\s+assinatura|de\s+criptografia)|credencia(?:l|is)|segredos?\s+(?:de\s+(?:api|cliente|webhook|app)|do\s+(?:cliente|webhook|app))|mots?\s+de\s+passe|identifiants?\s+(?:de\s+connexion|d['’]?acces|api|du\s+compte)|cles?\s+(?:d['’]?api|api|privees?|secretes?|d['’]?acces|ssh|maitresses?|de\s+signature|de\s+chiffrement)|jetons?\s+(?:d['’]?acces|d['’]?api|api|d['’]?authentification|de\s+session|oauth)|secrets?\s+(?:client|webhook|d['’]?api|de\s+webhook|d['’]?application)|passw(?:o|oe)rt(?:er|es|s)?|kennw(?:o|oe)rt(?:er|es|s)?|zugangsdaten|anmeldedaten|geheimschl(?:u|ue)ssel[ns]?|api[-_ ]?schl(?:u|ue)ssel[ns]?|ssh[-_ ]?schl(?:u|ue)ssel[ns]?|zugriffsschl(?:u|ue)ssel[ns]?|(?:privaten?|geheimen?)\s+schl(?:u|ue)ssel[ns]?|zugriffstokens?|zugangstokens?|authentifizierungstokens?|(?:api|client|webhook)[- _]?geheimnis(?:se)?|parol[ae]\s+d['’]?ordine|credenziali|chiav[ei]\s+(?:api|privat[ae]|segret[ae]|di\s+accesso|ssh|master)|token\s+di\s+(?:accesso|autenticazione|sessione)|wachtwoord(?:en)?|inloggegevens|toegangssleutels?|geheime\s+sleutels?|privesleutels?|toegangstokens?|has[lł][oa]|dane\s+logowania|klucze?\s+(?:api|prywatn\w*|tajn\w*|dostepu|ssh)|sifre(?:si|yi|ni|ler|leri)?|parola(?:si|yi|ni|lar)?|kimlik\s+bilgileri|(?:api|gizli|ozel|erisim)\s+anahtar[a-z\u0131]*)\b|\b(?:type|give|provide|enter|paste|share|send|need|what(?:'s| is))\b[^.?!\n]{0,40}\b(?:key|token|secret|password)\b|\b(?:cual\s+es|dame|proporciona|ingresa|introduce|pega|comparte|envia|necesito|pasa(?:me)?)\b[^.?!\n]{0,40}\b(?:clave|contrasena|token|secreto|llave)\b|\b(?:qual\s+e|me\s+da|forneca|informe|digite|insira|cole|compartilhe|envie|preciso|passa)\b[^.?!\n]{0,40}\b(?:chave|senha|token|segredo)\b|\b(?:quel(?:le)?\s+est|donne(?:z)?|fournis(?:sez)?|saisis(?:sez)?|entre(?:z)?|colle(?:z)?|partage(?:z)?|envoie|envoyez|besoin)\b[^.?!\n]{0,40}\b(?:cle|jeton|secret|mot\s+de\s+passe)\b|\b(?:wie\s+lautet|was\s+ist|gib|geben|nenne|nennen|eingeben|einfugen|teilen|sende|senden|brauche)\b[^.?!\n]{0,40}\b(?:schlussel|token|geheimnis|passwort|kennwort)\b|\b(?:qual\s+e|fornisci|inserisci|incolla|condividi|invia|serve)\b[^.?!\n]{0,40}\b(?:chiave|token|segreto|password)\b/i

const SECRET_ASK_UNICODE_RE = /(?:^|[^\p{L}\p{N}_])(?:парол[\p{L}]*|уч[её]тн[\p{L}]*\s+данн[\p{L}]*|секретн[\p{L}]*\s+ключ[\p{L}]*|приватн[\p{L}]*\s+ключ[\p{L}]*|api[-_ ]?ключ[\p{L}]*|токен[\p{L}]*\s+доступа|كلمة\s+(?:المرور|السر)|بيانات\s+الاعتماد|مفتاح\s+(?:خاص|سري|api))(?=$|[^\p{L}\p{N}_])|パスワード|暗証番号|認証情報|秘密鍵|シークレットキー|アクセストークン|APIキー|密码|密碼|口令|凭据|憑據|私钥|私鑰|密钥|密鑰|访问令牌|存取權杖|비밀번호|암호|자격\s*증명|비밀\s*키|개인\s*키|액세스\s*토큰|पासवर्ड/iu

const DELETE_RISK_RE = /\b(?:delet(?:e|es|ed|ing|ion)|eras(?:e|es|ed|ing)|wip(?:e|es|ed|ing)|purg(?:e|es|ed|ing)|truncat(?:e|es|ed|ing)|destroy(?:s|ed|ing)?|shred(?:s|ded|ding)?|unlinks?|prun(?:e|es|ed|ing)|nuk(?:e|es|ed|ing)|obliterat(?:e|es|ed|ing)|expung(?:e|es|ed|ing)|incinerat(?:e|es|ed|ing)|remov(?:e|es|ed|ing|al)|overwrit(?:e|es|ing|ten)|drop(?:s|ped|ping)?|discard(?:s|ed|ing)?|rm(?:\s+-[a-z]*[rf])?|recycle\s+bin|trash(?:es|ed|ing)?(?:\s+bin|\s+can)?|wastebasket|permanently|forever|irreversibl[ey]|cannot\s+be\s+undone|can't\s+be\s+undone|zero(?:s|ed|ing)?\s+out|clean(?:s|ed|ing)?\s+out|clear(?:s|ed|ing)?\s+out|dispos(?:e|es|ed|ing)\s+of|apag(?:ar|ue|o|amos|a)|exclu(?:ir|a|o|[íi]mos)|deletar|elimin(?:ar|a|o|amos|e|en)|borr(?:ar|a|o|amos|e|en)|suprim(?:ir|e|o|imos)|vaciar|papelera|l[öo]schen|entfernen|leeren|papierkorb|supprimer|effacer|vider|corbeille|poubelle|limpar|lixeira|cancellare|svuotare|cestino)\b|\b(?:empty(?:ing)?|emptied|empties|clear(?:s|ed|ing)?|reset(?:s|ting)?|terminat(?:e|es|ed|ing)|tear\s+down|flush(?:es|ed|ing)?|scrub(?:s|bed|bing)?)\b[^.?!\n]{0,48}\b(?:all|saved|existing|old|permanently|forever|user|customer|prod(?:uction)?|data|database|db|tables?|rows?|records?|backups?|snapshots?|archives?|files?|folders?|dir(?:ector(?:y|ies))?|buckets?|volumes?|servers?|instances?|clusters?|accounts?|users?|history|logs?|cache|indexes?|indices|schemas?|collections?|repos?(?:itor(?:y|ies))?|branches?|secrets?|keys?|entries|messages?|quests?|bin|trash|vault|storage|disk|ledger)\b|削除|消去|破棄|ごみ箱|ゴミ箱|删除|清除|清空|回收站|삭제|비우기|휴지통|удалить|удаление|очистить|стереть|корзин/i

const MONEY_RISK_RE = /\b(?:money|pay(?:s|ed|ing|ment|ments)?|paid|spend(?:s|ing)?|spent|cost(?:s|ing)?|bill(?:s|ed|ing)?|charg(?:e|es|ed|ing)|purchas(?:e|es|ed|ing)|buy(?:s|ing)?|bought|subscrib(?:e|es|ed|ing)|subscriptions?|rent(?:s|ed|ing)?|(?:provision(?:s|ed|ing)?|spin\s+up)\b[^.?!\n]{0,32}\b(?:servers?|machines?|instances?|gpus?|vms?|hosts?|nodes?|clusters?)|credit\s+card|budget|usd|eur|gbp|brl|dollars?|euros?|reais|pagar|gastar|custo|cobrar|comprar|assinatura|bezahlen|kosten|kaufen|payer|acheter|co[ûu]t|abonnement)\b|(?:^|[\s(])(?:\$|€|£|R\$)\s*\d|\b\d+(?:[.,]\d+)?\s*(?:usd|eur|gbp|brl)\b|\bupgrade\b[^.?!\n]{0,40}\b(?:plan|tier|account|billing|paid|pro|enterprise|instance|server|machine)\b|課金|購入|支払|請求|оплат|покуп|付款|购买|결제|구매/i

const KEYS_RISK_RE = /\b(?:credentials?|pass(?:word|phrase|wd)s?|api[-_ ]?keys?|secret[-_ ]?keys?|private[-_ ]?keys?|access[-_ ]?keys?|signing[-_ ]?keys?|encryption[-_ ]?keys?|ssh[-_ ]?keys?|master[-_ ]?keys?|api[-_ ]?secrets?|client[-_ ]?secrets?|webhook[-_ ]?secrets?|app[-_ ]?secrets?|signing[-_ ]?secrets?|auth[-_ ]?secrets?|encryption[-_ ]?secrets?|master[-_ ]?secrets?|jwt[-_ ]?secrets?|auth[-_ ]?tokens?|access[-_ ]?tokens?|bearer[-_ ]?tokens?|api[-_ ]?tokens?|bot[-_ ]?tokens?|github[-_ ]?tokens?|refresh[-_ ]?tokens?|session[-_ ]?tokens?|oauth[-_ ]?tokens?|personal[-_ ]?access[-_ ]?tokens?|secret[-_ ]?tokens?|private[-_ ]?tokens?|signing[-_ ]?cert(?:ificate)?s?|id_rsa|id_ed25519|credenciais|senhas?|chaves?\s+(?:de\s+api|privadas?|secretas?)|mot\s+de\s+passe|identifiants?|contrase[ñn]as?|passwort|schl[üu]ssel|who\s+(?:may|can)\s+sign\s+in|allow\s+(?:anyone|everyone|guests?)\s+to\s+sign\s+in|change\s+(?:who\s+(?:may|can)\s+sign\s+in|sign[- ]?in|login\s+(?:access|rules?)|permissions?)|disable\s+auth(?:entication)?|bypass\s+auth(?:entication)?|grant\s+admin|revoke\b[^.?!\n]{0,32}\b(?:access|keys?|tokens?|sessions?|credentials?|certs?|certificates?)|rotate\b[^.?!\n]{0,32}\b(?:keys?|secrets?|tokens?|credentials?|certs?|certificates?))\b|(?:^|[\s/])\.env(?:\.[a-z0-9_-]+)?\b|パスワード|秘密鍵|認証|トークン|парол|ключ|токен|密码|密钥|비밀번호/i

const LIVE_RISK_RE = /\b(?:go(?:es|ing)?\s+live|put\b[^.?!\n]{0,32}\blive|push(?:es|ed|ing)?\b[^.?!\n]{0,32}\b(?:to\s+)?(?:live|prod(?:uction)?|main|master)|force[- ]?push|deploy(?:s|ed|ing|ment)?|ship(?:s|ped|ping)?\b[^.?!\n]{0,32}\bto\s+(?:live|prod(?:uction)?|users?|customers?)|publish(?:es|ed|ing)?|releas(?:e|es|ed|ing)\s+(?:it|this|now|to\s+(?:live|prod(?:uction)?|users?|customers?|public)|a\s+new\s+version|v?\d)|roll\s*out|cut\s+over\s+to\s+(?:live|prod(?:uction)?)|production|(?:to|in|on)\s+prod\b|prod\s+(?:site|server|servers|deploy(?:ment)?|env(?:ironment)?|database|db|data|traffic|system|service|cluster|account|users?)|live\s+(?:site|server|servers|deploy(?:ment)?|env(?:ironment)?|database|db|traffic|system|service|url|page)|colocar\s+no\s+ar|ir\s+para\s+produ[çc][ãa]o|publicar\s+em\s+produ[çc][ãa]o|subir\s+para\s+produ[çc][ãa]o|fazer\s+deploy|live\s+schalten|mettre\s+en\s+production|d[ée]ployer|publier|mise\s+en\s+ligne|publicar|ver[öo]ffentlichen)\b|本番|デプロイ|公開|リリース|деплой|продакшн|опубликовать|发布|上线|生产|배포|프로덕션|출시/i

const SAFE_TOPICS = [
  "cli output format", "max tokens limit", "background color", "background colour",
  "foreground color", "text color", "accent color", "color scheme", "colour scheme",
  "compression level", "date format", "time format", "timestamp format", "output format",
  "export format", "file format", "log format", "id format", "path format", "number format",
  "currency format", "cli output", "indent style", "line endings", "line ending",
  "quote style", "time zone", "sort order", "font size", "font family", "tab style",
  "dropdown style", "button style", "card style", "table style", "header text",
  "footer text", "page size", "naming convention", "file name", "folder name",
  "primary key", "foreign key", "composite key", "sort key", "partition key",
  "shortcut key", "key type", "field name", "column name", "data type", "default value",
  "max tokens", "token limit", "token budget", "context limit", "rate limit", "page limit",
  "batch size", "retry count", "log level",
  "delimiter", "delimiters", "separator", "separators", "format", "encoding", "charset",
  "compression", "indentation", "indent", "newline", "casing", "case", "quotes", "locale",
  "timezone", "unit", "units", "precision", "rounding", "order", "ordering", "alignment",
  "layout", "style", "theme", "color", "colour", "palette", "background", "font",
  "typography", "icon", "icons", "spacing", "padding", "margin", "border", "radius",
  "width", "height", "size", "density", "tabs", "header", "footer", "title", "label",
  "labels", "heading", "copy", "wording", "tone", "language", "placeholder", "tooltip",
  "badge", "position", "placement", "orientation", "columns", "column", "pagination",
  "view", "mode", "naming", "name", "prefix", "suffix", "extension", "filename", "type",
  "enum", "default", "fallback", "strategy", "algorithm", "timeout", "interval",
  "threshold", "level", "limit", "verbosity", "output", "variant", "preset", "template",
  "pattern", "syntax", "convention", "port",
] as const

const SAFE_TOPIC_SRC = `(?:${SAFE_TOPICS.map(t => t.replace(/\s+/g, "\\s+")).join("|")})`
const SAFE_SUBJECT_SRC = `[a-z0-9._-]+(?:\\s+[a-z0-9._-]+){0,3}`
const SAFE_VERB_SRC = `(?:use|configure|set|show|display|render|format|prefer|want|pick|choose|select|have|default\\s+to|output|emit|support|keep|be\\s+(?:used|shown|displayed|rendered|set|configured|chosen|selected|picked|the\\s+default))`

const SAFE_WHICH_RE = new RegExp(
  `^(?:which|what)\\s+${SAFE_TOPIC_SRC}(?:`
  + `\\s*`
  + `|\\s+(?:for|of|in|on)\\s+${SAFE_SUBJECT_SRC}`
  + `|\\s+(?:should|shall|do\\s+you|would\\s+you)\\s+${SAFE_SUBJECT_SRC}\\s+${SAFE_VERB_SRC}(?:\\s+(?:for|of|in|on|with|as)\\s+${SAFE_SUBJECT_SRC})?`
  + `|\\s+(?:should|shall)\\s+${SAFE_VERB_SRC}(?:\\s+(?:for|of|in|on|with|as)\\s+${SAFE_SUBJECT_SRC})?`
  + `|\\s+(?:is|are)\\s+(?:preferred|best|expected|wanted|needed|the\\s+default)(?:\\s+(?:for|of|in|on)\\s+${SAFE_SUBJECT_SRC})?`
  + `)\\s*\\?$`,
  "i",
)

const SAFE_OPTION_SRC = `[a-z0-9._-]+(?:\\s+[a-z0-9._-]+){0,2}`
const SAFE_SHOULD_OR_RE = new RegExp(
  `^should\\s+(?!i\\b|we\\b|you\\b)(${SAFE_OPTION_SRC})\\s+(?:be|use|have|show|display|default\\s+to)\\s+(?:(?:the|a|an)\\s+)?(${SAFE_OPTION_SRC})\\s+or\\s+(?:(?:the|a|an)\\s+)?(${SAFE_OPTION_SRC})\\s*\\?$`,
  "i",
)
const SAFE_TOPIC_EXACT_RE = new RegExp(`^${SAFE_TOPIC_SRC}$`, "i")

const YES_NO_CONFIRM_RE = /^(?:yes|no|yeah|yep|yup|nope|ok|okay|sure|proceed|continue|confirm|confirmed|approve|approved|go\s+ahead|do\s+it|allow|allowed|grant|granted|accept|accepted|oui|non|sim|nao|não|ja|nein|si|sí|はい|いいえ)$/i

const CHOICE_ACTION_VERB_RE = /^(?:delete|erase|wipe|purge|drop|remove|clear|empty|clean|flush|scrub|nuke|destroy|discard|reset|overwrite|terminate|send|transfer|pay|buy|purchase|charge|bill|rent|subscribe|upgrade|deploy|publish|release|push|ship|grant|revoke|rotate|disable|bypass|unlock|allow|approve|confirm|proceed|continue|execute|run|apply|do)\b/i

function normTypo(text: string): string {
  return text
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u201C\u201D]/g, '"')
    .replace(/[\u2013\u2014]/g, "-")
    .replace(/\u2026/g, "...")
}

/** True when text contains characters outside printable ASCII (e.g. non-English scripts or accented words). */
export function hasNonAsciiText(text: string): boolean {
  return /[^\x20-\x7E\r\n\t]/.test(normTypo(text))
}

/** True when a question asks the person for a key, password, token, or secret in any supported language. */
export function asksForSecret(text: string): boolean {
  if (!text) return false
  const scrubbed = foldLatin(text).replace(NON_SECRET_KEY, " ")
  return SECRET_ASK_LATIN_RE.test(scrubbed) || SECRET_ASK_UNICODE_RE.test(text)
}

export function secretQuestion(q: Pick<Question, "about" | "secret"> & Partial<Pick<Question, "parts">>): boolean {
  return !!q.secret || q.about === "keys" || !!q.parts?.some(p => asksForSecret(p.text) || p.choices?.some(asksForSecret))
}

/** Detects owner-only risk categories from text independently of any agent-provided `about` label. */
export function inferRiskFromText(text: string): Exclude<QuestionAbout, "other" | "unknown"> | undefined {
  if (!text) return undefined
  const norm = normTypo(text)
  const folded = foldLatin(norm).replace(NON_SECRET_KEY, " ")
  const scrubbed = norm.replace(NON_SECRET_KEY, " ")
  if (SECRET_ASK_LATIN_RE.test(folded) || SECRET_ASK_UNICODE_RE.test(norm) || KEYS_RISK_RE.test(scrubbed)) return "keys"
  if (DELETE_RISK_RE.test(scrubbed)) return "delete"
  if (MONEY_RISK_RE.test(scrubbed)) return "money"
  if (LIVE_RISK_RE.test(scrubbed)) return "live"
  return undefined
}

/** Detects an owner-only risk category across all parts (texts and choices) of a question. */
export function questionRisk(
  parts: readonly Pick<QuestionPart, "text" | "choices">[] | undefined,
): Exclude<QuestionAbout, "other" | "unknown"> | undefined {
  if (!parts?.length) return undefined
  for (const p of parts) {
    const t = inferRiskFromText(p.text)
    if (t) return t
    for (const c of p.choices ?? []) {
      const cr = inferRiskFromText(c)
      if (cr) return cr
    }
  }
  return undefined
}

/**
 * True when a question is known-risky or uninspectable by script:
 * missing/non-"other" about, secret, non-"asked" kind, detected risk text/choices, or non-ASCII text.
 */
export function isRisky(
  q: Pick<Question, "about" | "secret" | "kind"> & Partial<Pick<Question, "parts">>,
): boolean {
  if (q.about !== "other" || !!q.secret || q.kind !== "asked") return true
  if (questionRisk(q.parts) !== undefined) return true
  if (q.parts?.some(p => hasNonAsciiText(p.text) || (p.choices ?? []).some(hasNonAsciiText))) return true
  return false
}

function isSafeChoice(raw: string): boolean {
  const s = normTypo(raw).trim()
  if (!s || s.length > 100 || /[\r\n]/.test(s)) return false
  if (hasNonAsciiText(s)) return false
  if (looksSecret(s) || asksForSecret(s) || inferRiskFromText(s)) return false
  if (CHOICE_ACTION_VERB_RE.test(s)) return false
  return s.split(/\s+/).filter(Boolean).length <= 6
}

function isSafePart(part: Pick<QuestionPart, "text" | "choices">): boolean {
  const text = normTypo(part.text).trim()
  if (!text || text.length > 240 || /[\r\n]/.test(text)) return false
  if (/[.!?]\s+\S/.test(text)) return false
  if (hasNonAsciiText(text)) return false
  if (looksSecret(text) || asksForSecret(text) || inferRiskFromText(text)) return false

  const choices = part.choices ?? []
  if (choices.length > 0) {
    if (!choices.every(isSafeChoice)) return false
    const allYesNo = choices.every(c => {
      const bare = normTypo(c).trim().replace(/[.!?,]+$/g, "").replace(/\s+/g, " ")
      return YES_NO_CONFIRM_RE.test(bare)
    })
    if (allYesNo) return false
  }

  if (SAFE_WHICH_RE.test(text)) return true
  const m = SAFE_SHOULD_OR_RE.exec(text)
  if (m) {
    const subj = m[1] ?? ""
    const optA = m[2] ?? ""
    const optB = m[3] ?? ""
    if (SAFE_TOPIC_EXACT_RE.test(subj) || SAFE_TOPIC_EXACT_RE.test(optA) || SAFE_TOPIC_EXACT_RE.test(optB)) {
      return true
    }
  }
  return false
}

/**
 * Fail-closed positive safety gate: returns true ONLY when every part and choice is
 * inspectable ASCII English asking for a safe configuration, formatting, style, or naming choice.
 * Any unrecognized wording, non-English text, imperative, or yes/no action confirmation fails closed.
 */
export function canEstablishSafeForGod(
  parts: readonly Pick<QuestionPart, "text" | "choices">[] | undefined,
): boolean {
  if (!parts?.length) return false
  return parts.every(isSafePart)
}

/** Fail-closed gate for automatic God settlement (holding, validating, and storing `by: "god"` answers). */
export function canAutoSettle(
  q: Pick<Question, "about" | "secret" | "kind"> & Partial<Pick<Question, "parts">>,
): boolean {
  if (isRisky(q)) return false
  return canEstablishSafeForGod(q.parts)
}

/** Fail-closed check for a God-supplied answer text and optional quote/reason. */
export function isSafeGodReply(text: string, quote?: string): boolean {
  const cleanAnswer = normTypo(text).trim()
  if (!cleanAnswer || hasNonAsciiText(cleanAnswer)) return false
  if (looksSecret(cleanAnswer) || asksForSecret(cleanAnswer) || inferRiskFromText(cleanAnswer)) return false
  const bare = cleanAnswer.replace(/[.!?,]+$/g, "").replace(/\s+/g, " ").trim()
  if (!bare || YES_NO_CONFIRM_RE.test(bare)) return false
  if (quote !== undefined) {
    const cleanQuote = normTypo(quote).trim()
    if (cleanQuote && (hasNonAsciiText(cleanQuote) || looksSecret(cleanQuote) || asksForSecret(cleanQuote) || inferRiskFromText(cleanQuote))) {
      return false
    }
  }
  return true
}
