/** Shared by the server and the question card, including for older stored questions. */
import type { Question, QuestionPart } from "./types.ts"

export const SECRET_CHOICES = ["It is in the settings now", "Go on without it"] as const
export const SECRET_NOTICE = "Put keys and passwords in Ichor's settings, not in this conversation."

const foldLatin = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/\u0131/g, "i").replace(/[łŁ]/g, "l")

const NON_SECRET_KEY = /\b(?:primary|foreign|composite|sort|partition|cache|object|json|map|dict|shortcut|hot|arrow|enter|escape|tab|shift|ctrl|alt|meta|keyboard|unique|lookup|index|hash|group|react|query|storage|translation|i18n|locale|config|setting|option|column|row|field|property|attribute|entry|item|node|route|path|id|name|function|modifier|return|delete|backspace|space|command|windows|super)\s+keys?\b|\bkey[-_ ]?(?:value|binding|map|code|press|board|word|frame|pad|stroke|cap)s?\b|\b(?:max|context|input|output|prompt|completion|design|colou?r|style|css|theme|spacing|typography|font|ui)\s+tokens?\b|\btoken\s+(?:limit|count|budget|size|length|usage|cost|window|rate|bucket)\b|\b(?:map|location|push|bowling|gpio|header|sidebar|tab|board|safety|hair|rolling|cotter)\s+pins?\b|\b(?:clave|chave)\s+(?:primaria|foranea|estrangeira|composta|de\s+ordenacao|de\s+cache)\b|\bcle\s+(?:primaire|etrangere|composite|de\s+tri|de\s+cache)\b|\b(?:primar|fremd)schl(?:u|ue)ssel[ns]?\b|\b(?:palabra\s+clave|palavras?[- ]?chave)\b/gi

// Credential nouns used as modifiers for ordinary UI, policy, or design concepts (not requests for a secret's value).
const NON_SECRET_FEATURE = /\b(?:passwords?|passcodes?|passphrases?|api[-_ ]?keys?|secret[-_ ]?keys?|private[-_ ]?keys?|access[-_ ]?keys?|ssh[-_ ]?keys?|webhook[-_ ]?secrets?|client[-_ ]?secrets?|access[-_ ]?tokens?|refresh[-_ ]?tokens?|session[-_ ]?tokens?|auth[-_ ]?tokens?|oauth[-_ ]?tokens?|api[-_ ]?tokens?|session[-_ ]?cookies?|auth[-_ ]?cookies?|credentials?|login|sign[- ]?in|2fa|mfa|otp|totp|recovery[-_ ]?(?:codes?|phrases?)|backup[-_ ]?(?:codes?|phrases?)|seed[-_ ]?phrases?|verification[-_ ]?codes?)\s+(?:reset(?:\s+(?:link|email|flow|page|token|form|endpoint|url|timeout|expiry|expiration))?|link|email|expiry|expiration|lifetime|ttl|timeout|length|min(?:imum)?\s+length|max(?:imum)?\s+length|policy|policies|rules?|requirements?|strength(?:\s+meter)?|meter|validation|validator|error(?:\s+message)?|message|field|input|form|toggle|visibility|mask(?:ing)?|placeholder|label|icon|button|dialog|modal|screen|page|view|flow|onboarding|setup|settings?|config(?:uration)?|header(?:\s+name)?|prefix|format|scheme|algorithm|hash(?:ing)?|encryption|storage|rotation|interval|rate|limit|quota|attempts?|lockout|retry|retries|endpoint|route|middleware|guard|check|manager|hint|help(?:\s+text)?|wording)\b/gi

// Policy or implementation questions about what the app/team should do rather than asking the owner to supply a credential.
const POLICY_OPEN_RE = /^[¿¡\s]*(?:should\b|shall\b|do\s+we\s+(?:need\s+to|want\s+to|want)\b|would\s+you\s+like\s+(?:me|us|the\s+app|it|to)\b|(?:how|where|when)\s+(?:long\s+)?should\b|how\s+many\b|deberia[ns]?\b|debemos\b|devemos\b|deveriamos\b|faut[- ]il\b|devons[- ]nous\b|soll(?:en|te[ns]?)?\b)/i

// Credential nouns across Latin-script languages; only trigger when paired with a request to supply or reveal their value.
const CRED_NOUN_LATIN = [
  String.raw`pass[-_ ]?codes?`,
  String.raw`passwords?`,
  String.raw`pass[-_ ]?phrases?`,
  String.raw`passwd`,
  String.raw`pwd`,
  String.raw`credentials?`,
  String.raw`pin[-_ ]?(?:code|number)s?`,
  String.raw`(?:banking|bank|card|atm|debit|credit|sim|account|login|unlock|device|phone|security|wallet|vault|payment|user|admin|access|verification|auth(?:entication)?|2fa|mfa|4[- ]?digit|6[- ]?digit|numeric|secret|personal)\s+pins?`,
  String.raw`(?:api|secret|private|access|signing|encryption|decryption|ssh|gpg|pgp|master|auth|license|recovery|backup|deploy|root|consumer|account|security|service\s+account)[-_ ]?keys?`,
  String.raw`(?:client|webhook|app|auth|jwt|api|signing|encryption|master)[-_ ]?secrets?`,
  String.raw`(?:access|auth|bearer|api|bot|github|refresh|session|oauth|personal[-_ ]?access|secret|private)[-_ ]?tokens?`,
  String.raw`(?:2fa|mfa|otp|totp|one[- ]?(?:time|use)|two[- ]?factor|recovery|backup|verification|security|authenticator(?:\s+app)?|authentication|auth|sms|access|unlock|confirmation|validation|six[- ]?digit|6[- ]?digit|8[- ]?digit|(?:sign|log)[- ]?in)[-_ ]?(?:pass)?codes?`,
  String.raw`(?:otp|totp)s?`,
  String.raw`(?:codes?|numbers?|digits?|tokens?)\s+(?:(?:(?:we|was|i)\s+)?(?:sent|texted|emailed)|you\s+(?:just\s+)?(?:received|got)|(?:from|in|on|shown\s+(?:in|by|on)|displayed\s+(?:in|by|on)|generated\s+by|out\s+of)\s+(?:(?:your|my|our|the|an?)\s+)?(?:[\w'.-]+\s+){0,2}(?:(?:authenticator|2fa|mfa|otp|totp|two[- ]?factor)(?:\s+app)?|phone|email|sms|authy|duo(?:\s+mobile)?|1password|bitwarden))`,
  String.raw`(?:(?:wallet|crypto|secret|backup|recovery|mnemonic)\s+){0,2}seed[-_ ]?(?:phrases?|words?)`,
  String.raw`(?:(?:secret|wallet|account|backup|master)\s+)?(?:recovery|backup|mnemonic|secret)[-_ ]?(?:phrases?|words?)`,
  String.raw`(?:12|15|18|21|24)[- ]?words?\s+(?:(?:secret|wallet|backup|recovery|seed|mnemonic)\s+){0,2}(?:phrases?|seeds?|mnemonics?|words?)`,
  String.raw`(?:wallet|crypto|hardware\s+wallet)\s+(?:seeds?|mnemonics?)`,
  String.raw`(?:session|auth)[-_ ]?(?:cookies?|id|key)s?`,
  String.raw`(?:bearer[-_ ]?(?:value|credential)|authorization[-_ ]?header)`,
  String.raw`(?:database|db|redis|postgres(?:ql)?|mysql|mongo(?:db)?)[-_ ]?(?:url|uri)`,
  String.raw`connection[-_ ]?strings?`,
  String.raw`signing[-_ ]?cert(?:ificate)?s?`,
  String.raw`id_rsa`,
  String.raw`id_ed25519`,
  String.raw`(?:log[- ]?in|sign[- ]?in)\s+(?:details?|info(?:rmation)?|creds?)`,
  String.raw`(?:stripe|openai|anthropic|claude|gemini|google|github|gitlab|bitbucket|aws|gcp|azure|cloudflare|vercel|netlify|supabase|firebase|twilio|sendgrid|resend|postmark|mailgun|slack|discord|telegram|linear|jira|notion|sentry|datadog|npm|pypi|docker|huggingface|deepseek|openrouter|paypal|shopify|okta|auth0|clerk|webhook|oauth|personal)\s+(?:(?:live|test|prod(?:uction)?|staging|sandbox|api|secret|private|access|public|signing|webhook|auth|oauth|bot|client|app|personal|fine[- ]?grained)\s+){0,2}(?:keys?|tokens?|secrets?|pats?)`,
  String.raw`keys?(?!\s+(?:points?|features?|bindings?|names?|fields?|columns?|values?|differences?|shortcuts?|pages?|screens?|forms?|buttons?|codes?|flows?)\b)`,
  String.raw`tokens?`,
  String.raw`secrets?`,
  String.raw`pin(?!\s+(?:the|a|an|this|that|these|those|it|them|my|your|our|to)\b)`,
  // Multilingual Latin credential nouns
  String.raw`contrasenas?`,
  String.raw`claves?(?:\s+(?:de\s+api|api|privadas?|secretas?|de\s+acceso|ssh|maestras?|de\s+firma|de\s+cifrado))?`,
  String.raw`llaves?`,
  String.raw`credenciales?`,
  String.raw`frases?\s+(?:de\s+contrasena|secretas?|semilla|semente|de\s+recupera(?:cion|cao)|mnemo(?:tecnicas?|nicas?)|di\s+recupero|seed)`,
  String.raw`(?:palavras?\s+de\s+recupera(?:cao|cion)|palabras?\s+de\s+recuperacion)`,
  String.raw`tokens?\s+de\s+(?:acceso|acesso|api|autenticacion|autenticacao|sesion|sessao|actualizacion|atualizacao|oauth)`,
  String.raw`secretos?(?:\s+(?:de\s+(?:api|cliente|webhook|app|aplicacion)|del\s+(?:cliente|webhook)))?`,
  String.raw`senhas?`,
  String.raw`palavras?[- ]?passe`,
  String.raw`chaves?(?:\s+(?:de\s+api|api|privadas?|secretas?|de\s+acceso|de\s+acesso|ssh|mestras?|de\s+assinatura|de\s+criptografia))?`,
  String.raw`credencia(?:l|is)`,
  String.raw`segredos?(?:\s+(?:de\s+(?:api|cliente|webhook|app)|do\s+(?:cliente|webhook|app)))?`,
  String.raw`mots?\s+de\s+passe`,
  String.raw`identifiants?(?:\s+(?:de\s+connexion|d['’]?acces|api|du\s+compte))?`,
  String.raw`cles?(?:\s+(?:d['’]?api|api|privees?|secretes?|d['’]?acces|ssh|maitresses?|de\s+signature|de\s+chiffrement))?`,
  String.raw`jetons?(?:\s+(?:d['’]?acces|d['’]?api|api|d['’]?authentification|de\s+session|oauth))?`,
  String.raw`phrases?\s+(?:de\s+recuperation|mnemoniques?|secretes?|seed)`,
  String.raw`passw(?:o|oe)rt(?:er|es|s)?`,
  String.raw`kennw(?:o|oe)rt(?:er|es|s)?`,
  String.raw`zugangsdaten`,
  String.raw`anmeldedaten`,
  String.raw`(?:geheim|api[-_ ]?|ssh[-_ ]?|zugriffs)?schl(?:u|ue)ssel[ns]?`,
  String.raw`(?:privaten?|geheimen?)\s+schl(?:u|ue)ssel[ns]?`,
  String.raw`(?:zugriffs|zugangs|authentifizierungs)tokens?`,
  String.raw`(?:api|client|webhook)[- _]?geheimnis(?:se)?`,
  String.raw`geheimnis(?:se)?`,
  String.raw`(?:wiederherstellungs|seed[- ]?)phrasen?`,
  String.raw`parol[ae]\s+d['’]?ordine`,
  String.raw`credenziali`,
  String.raw`chiav[ei](?:\s+(?:api|privat[ae]|segret[ae]|di\s+accesso|ssh|master))?`,
  String.raw`token\s+di\s+(?:accesso|autenticazione|sessione)`,
  String.raw`segreto`,
  String.raw`wachtwoord(?:en)?`,
  String.raw`inloggegevens`,
  String.raw`(?:toegangs|geheime\s+|prive)sleutels?`,
  String.raw`toegangstokens?`,
  String.raw`herstelzin(?:nen)?`,
  String.raw`has[lł][oa]`,
  String.raw`dane\s+logowania`,
  String.raw`klucze?\s+(?:api|prywatn\w*|tajn\w*|dostepu|ssh)`,
  String.raw`sifre(?:si|yi|ni|ler|leri)?`,
  String.raw`parola(?:si|yi|ni|lar)?`,
  String.raw`kimlik\s+bilgileri`,
  String.raw`(?:api|gizli|ozel|erisim)\s+anahtar[a-z\u0131]*`,
  String.raw`codigos?\s+(?:d(?:o|a|el|e\s+la|e\s+tu|e\s+su|o\s+seu|a\s+sua)\s+|de\s+)?(?:(?:aplicacion|app|aplicativo)\s+(?:de\s+)?)?(?:autentica(?:dor|cion|cao)|verificacion|verificacao|2fa|mfa|otp|totp)`,
  String.raw`codes?\s+(?:de\s+(?:l['’]?application\s+d['’]?)?authentification|d['’]?authentification|de\s+verification|de\s+l['’]?authentificateur)`,
  String.raw`(?:bestatigungs|verifizierungs)[- ]?codes?`,
  String.raw`codic[ei]\s+(?:dell['’]?autenticatore|di\s+verifica|dell['’]?app\s+di\s+autenticazione)`,
].join("|")

const CRED_ATOM = String.raw`(?:\b(?:${CRED_NOUN_LATIN})\b|(?<=^|[\s/])\.env(?:\.[a-z0-9_-]+)?\b)`

const SUPPLY_VERB = [
  String.raw`(?<!\b(?:i|we|it|to|users?|customers?|clients?|people|they|someone|anyone)\s)\b(?:enter|type|write|tell\s+(?:me|us)|copy|drop|put|show\s+(?:me|us)|paste|send|share|give|provide|supply|submit|input|fill\s+in|reply\s+with|respond\s+with|hand\s+over)\b`,
  String.raw`(?:^[¿¡\s]*|\b(?:i|we|i['’]ll|we['’]ll)\s+(?:still\s+)?)need(?!\s+to\b)\b`,
  String.raw`\b(?:dame|proporciona|ingresa|introduce|pega|comparte|envia|necesito|pasa(?:me)?|me\s+da|forneca|informe|digite|insira|cole|compartilhe|envie|preciso|passa|donne(?:z)?|fournis(?:sez)?|saisis(?:sez)?|entre(?:z)?|colle(?:z)?|partage(?:z)?|envoie|envoyez|besoin\s+d['’e]|gib|geben|nenne|nennen|eingeben|einfugen|teilen|sende|senden|brauche|fornisci|inserisci|incolla|condividi|invia|serve|geef|voer|plak|deel|stuur|podaj|wpisz|wklej|udostepnij|wyslij|gir(?:in)?|ver(?:in)?|paylas(?:in)?|gonder(?:in)?)\b`,
].join("|")

const SUPPLY_ASK_RE = new RegExp(String.raw`(?:${SUPPLY_VERB})[^.?!\n]{0,45}${CRED_ATOM}`, "i")

const VALUE_ASK_RE = new RegExp([
  String.raw`\b(?:what(?:['’]s|\s+is|\s+are)|cual(?:es)?\s+(?:es|son)|qua(?:l\s+e|is\s+sao)|quel(?:le)?s?\s+(?:est|sont)|wie\s+lautet|was\s+(?:ist|sind)|qual\s+e|quali\s+sono|wat\s+(?:is|zijn)|jaki(?:e|a)?\s+(?:jest|sa))\b[^.?!\n]{0,45}${CRED_ATOM}`,
  String.raw`${CRED_ATOM}[^.?!\n]{0,20}\bnedir\b`,
  String.raw`\bwhat\s+(?:code|digits?|number)\s+(?:does|is)\s+(?:(?:your|my|our|the|an?)\s+)?(?:[\w'.-]+\s+){0,2}(?:authenticator|2fa|mfa|otp|totp|two[- ]?factor)(?:\s+app)?\s+(?:show|display|give|generate)\b`,
  String.raw`\bwhat\s+do\s+you\s+(?:log|sign)\s+in\s+with\b`,
].join("|"), "i")

// Case-sensitive PAT requests (avoids lowercase English "pat" while catching "Your PAT?" / "Paste your PAT").
const PAT_WORD_RE = /\bPATs?\b/
const PAT_REQUEST_RE = new RegExp([
  String.raw`(?:${SUPPLY_VERB}|\bwhat(?:['’]s|\s+is|\s+are)\b)[^.?!\n]{0,35}\bPATs?\b`,
  String.raw`^(?:(?:your|my)\s+(?:[\w'.-]+\s+){0,2}PATs?\s*[:?!]?|(?:please\s+)?(?:(?:your|my|our|the|a)\s+)?(?:[\w'.-]+\s+){0,2}PATs?(?:\s+(?:please|here)\s*[:?!]?|\s*[:?]))$`,
].join("|"), "i")

const NON_PROMPT_START = /^[¿¡\s]*(?:should|shall|would|could|can|do|does|did|will|may|might|what|where|when|why|how|which|who|whether|if|require|use|add|enable|disable|support|allow|keep|store|save|hash|encrypt|decrypt|rotate|refresh|expire|validate|verify|check|generate|create|make|build|read|load|fetch|get|set|mask|hide|show|prompt|ask|enforce|skip|omit|remove|delete|block|reject|prefer|pick|choose|accept|handle|return|include|expect|send|write|refactor|fix|edit|update|review|debug|move|test|pin|seed)\b/i

// Remove only the policy phrase. A request for a credential elsewhere still wins.
const CREDENTIAL_POLICY = new RegExp([
  String.raw`\b(?:passwords?|api[-_ ]?keys?)[- ](?:polic(?:y|ies)|requirements?|length|complexity|rotation|expiry|expiration|lifetime|duration|ttl)\b`,
  String.raw`\bpassword[- ]reset(?:[- ](?:links?|tokens?|codes?))?[- ](?:expire|remain valid|stay valid|be valid|expiry|expiration|lifetime|duration|timeout|ttl|validity)\b`,
  String.raw`\b(?:passwords?|api[-_ ]?keys?) (?:expire|rotate|be rotated|remain valid|stay valid|be valid)\b`,
  String.raw`\b(?:how long )?(?:should|can|do|does) (?:an? |the )?(?:password[- ]reset(?:[- ](?:links?|tokens?|codes?))?|passwords?|api[-_ ]?keys?) last\b`,
  String.raw`\b(?:should (?:we|i)|do we|to) rotate (?:the )?api[-_ ]?keys?\b`,
].join("|"), "gi")
const ELLIPTICAL_ASK_RE = new RegExp(
  String.raw`^[¿¡\s]*(?:please\s+)?(?:(?:your|my|our|the|an?)\s+)?(?:[\w'.-]+\s+){0,3}?${CRED_ATOM}(?:\s+(?:please|here|now|for\s+(?:the\s+)?[\w'.-]+|from\s+(?:(?:your|my|our|the|an?)\s+)?(?:[\w'.-]+\s+){0,2}[\w'.-]+|of\s+(?:the\s+)?[\w'.-]+))?\s*[:?!.]?$`,
  "i",
)

const UNICODE_CRED_SRC = String.raw`(?<=^|[^\p{L}\p{N}_])(?:парол[\p{L}]*|уч[её]тн[\p{L}]*\s+данн[\p{L}]*|секретн[\p{L}]*\s+ключ[\p{L}]*|приватн[\p{L}]*\s+ключ[\p{L}]*|api[-_ ]?ключ[\p{L}]*|токен[\p{L}]*\s+доступа|сид[- ]?фраз[\p{L}]*|фраз[\p{L}]*\s+восстановлен[\p{L}]*|код[\p{L}]*\s+(?:из\s+)?аутентификатор[\p{L}]*|كلمة\s+(?:المرور|السر)|بيانات\s+الاعتماد|مفتاح\s+(?:خاص|سري|api))(?=$|[^\p{L}\p{N}_])|パスワード|暗証番号|認証情報|秘密鍵|シークレットキー|アクセストークン|APIキー|シードフレーズ|リカバリーフレーズ|認証アプリ|トークン|密码|密碼|口令|凭据|憑據|私钥|私鑰|密钥|密鑰|访问令牌|存取權杖|助记词|助記詞|恢复短语|恢復短語|验证器|비밀번호|암호|자격\s*증명|비밀\s*키|개인\s*키|액세스\s*토큰|시드\s*문구|복구\s*문구|인증\s*앱|पासवर्ड`
const UNICODE_CRED_RE = new RegExp(UNICODE_CRED_SRC, "iu")
const UNICODE_ASK_RE = /(?:како[йяе]|какие|введ|укаж|дай|пришл|подел|встав|нужен|нужна|нужны|скажите|сообщ|は何ですか|を教え|を入力|を共有|を送|が必要|是什么|是什麼|是多少|请提供|請提供|请输入|請輸入|请发|請發|请分享|請分享|告诉我|告訴我|粘贴|粘貼|무엇인가요|뭔가요|알려|입력|보내|공유|붙여넣|제공|ما\s+(?:هي|هو)|أدخل|ادخل|أرسل|ارسل|شارك|أعط|اعط|اكتب|क्या\s+है|दर्ज|बताएं|बताएँ|भेजें|दें)/iu
const UNICODE_BARE_RE = new RegExp(
  String.raw`^(?:(?:мой|моя|ваш|ваша|私の|あなたの|我的|你的|您的|내|제)\s*)?(?:${UNICODE_CRED_SRC})\s*[?？:：]$`,
  "iu",
)

function clauseAsksForSecret(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return false
  const scrubbed = foldLatin(trimmed)
    .replace(NON_SECRET_KEY, " ")
    .replace(CREDENTIAL_POLICY, " ")
    // A reset link or code carries a token. Keep it visible to the request checks.
    .replace(/\bpassword[- ]reset[- ](?:tokens?|links?|codes?|urls?)\b/gi, "token")
    .replace(NON_SECRET_FEATURE, " ").trim()
  if (!scrubbed) return false
  if (SUPPLY_ASK_RE.test(scrubbed) || VALUE_ASK_RE.test(scrubbed)) return true
  if (PAT_WORD_RE.test(scrubbed) && PAT_REQUEST_RE.test(scrubbed)) return true
  if (
    !POLICY_OPEN_RE.test(scrubbed) && !NON_PROMPT_START.test(scrubbed)
    && (/[?:]$/.test(scrubbed) || /^[¿¡\s]*(?:your|my)\b/i.test(scrubbed) || /\b(?:please|here)\b/i.test(scrubbed))
    && ELLIPTICAL_ASK_RE.test(scrubbed)
  ) return true
  if (UNICODE_CRED_RE.test(trimmed) && (UNICODE_ASK_RE.test(trimmed) || UNICODE_BARE_RE.test(trimmed))) return true
  return false
}

/** True when a question asks the person to supply a key, password, token, or secret in any supported language. */
export function asksForSecret(text: string): boolean {
  if (!text) return false
  // Normalize only the classification input. Keep the displayed question intact.
  const normalized = text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "")
  for (const clause of normalized.split(/(?<=[.?!？。])\s+|[;\n]+/)) {
    if (clauseAsksForSecret(clause)) return true
  }
  return false
}

function flagged(item: { secret?: boolean; about?: string }): boolean {
  return item.secret === true || (typeof item.about === "string" && item.about.trim().toLowerCase() === "keys")
}

export function secretQuestion(q: Pick<Question, "about" | "secret"> & Partial<Pick<Question, "parts">>): boolean {
  return flagged(q) || !!q.parts?.some(p =>
    flagged(p as QuestionPart & { secret?: boolean; about?: string }) || asksForSecret(p.text) || p.choices?.some(asksForSecret))
}

export function settingsParts(parts: QuestionPart[]): QuestionPart[] {
  return parts.map((p, i) => ({ text: p.text, choices: i === parts.length - 1 ? [...SECRET_CHOICES] : [] }))
}
