/** Shared by the server and the question card, including for older stored questions. */
import type { Question, QuestionPart } from "./types.ts"

export const SECRET_CHOICES = ["It is in the settings now", "Go on without it"] as const
export const SECRET_NOTICE = "Put keys and passwords in Ichor's settings, not in this conversation."

const foldLatin = (text: string) => text.normalize("NFD").replace(/[\u0300-\u036f]/g, "")

const NON_SECRET_KEY = /\b(?:primary|foreign|composite|sort|partition|cache|object|json|map|dict|shortcut|hot|arrow|enter|escape|tab|shift|ctrl|alt|meta|keyboard|unique|lookup|index|hash|group|react|query|storage|translation|i18n|locale|config|setting|option|column|row|field|property|attribute|entry|item|node|route|path|id|name|function|modifier|return|delete|backspace|space|command|windows|super)\s+keys?\b|\bkey[-_ ]?(?:value|binding|map|code|press|board|word|frame|pad|stroke|cap)s?\b|\b(?:max|context|input|output|prompt|completion|design|colou?r|style|css|theme|spacing|typography|font|ui)\s+tokens?\b|\btoken\s+(?:limit|count|budget|size|length|usage|cost|window|rate|bucket)\b|\b(?:map|location|push|bowling|gpio|header|sidebar|tab|board|safety|hair|rolling|cotter)\s+pins?\b|\b(?:clave|chave)\s+(?:primaria|foranea|estrangeira|composta|de\s+ordenacao|de\s+cache)\b|\bcle\s+(?:primaire|etrangere|composite|de\s+tri|de\s+cache)\b|\b(?:primar|fremd)schl(?:u|ue)ssel[ns]?\b|\b(?:palabra\s+clave|palavras?[- ]?chave)\b/gi

const SECRET_ASK_LATIN_RE = /\b(?:pass[-_ ]?codes?|pin[-_ ]?(?:code|number)s?|(?:banking|bank|card|atm|debit|credit|sim|account|login|unlock|device|phone|security|wallet|vault|payment|user|admin|access|verification|auth(?:entication)?|2fa|mfa|4[- ]?digit|6[- ]?digit|numeric|secret|personal)\s+pins?|api[-_ ]?keys?|secret[-_ ]?keys?|private[-_ ]?keys?|access[-_ ]?keys?|signing[-_ ]?keys?|encryption[-_ ]?keys?|decryption[-_ ]?keys?|ssh[-_ ]?keys?|gpg[-_ ]?keys?|pgp[-_ ]?keys?|master[-_ ]?keys?|auth[-_ ]?keys?|license[-_ ]?keys?|service\s+account\s+keys?|client[-_ ]?secrets?|webhook[-_ ]?secrets?|app[-_ ]?secrets?|auth[-_ ]?secrets?|jwt[-_ ]?secrets?|passwords?|passphrases?|passwd|credentials?|access[-_ ]?tokens?|auth[-_ ]?tokens?|bearer[-_ ]?tokens?|api[-_ ]?tokens?|bot[-_ ]?tokens?|github[-_ ]?tokens?|refresh[-_ ]?tokens?|session[-_ ]?tokens?|oauth[-_ ]?tokens?|personal[-_ ]?access[-_ ]?tokens?|secret[-_ ]?tokens?|private[-_ ]?tokens?|(?:2fa|mfa|otp|totp|recovery|backup|verification|security)[-_ ]?codes?|session[-_ ]?cookies?|auth[-_ ]?cookies?|(?:stripe|openai|anthropic|claude|gemini|google|github|gitlab|bitbucket|aws|gcp|azure|cloudflare|vercel|netlify|supabase|firebase|twilio|sendgrid|resend|postmark|mailgun|slack|discord|telegram|linear|jira|notion|sentry|datadog|npm|pypi|docker|huggingface|deepseek|openrouter|paypal|shopify|okta|auth0|clerk|webhook|oauth|personal)\s+(?:(?:live|test|prod(?:uction)?|staging|sandbox|api|secret|private|access|public|signing|webhook|auth|oauth|bot|client|app|personal|fine[- ]?grained)\s+){0,2}(?:keys?|tokens?|secrets?|pats?)|contrasenas?|claves?\s+(?:de\s+api|api|privadas?|secretas?|de\s+acceso|ssh|maestras?|de\s+firma|de\s+cifrado)|credenciales?|frases?\s+(?:de\s+contrasena|secretas?)|tokens?\s+de\s+(?:acceso|acesso|api|autenticacion|autenticacao|sesion|sessao|actualizacion|atualizacao|oauth)|secretos?\s+(?:de\s+(?:api|cliente|webhook|app|aplicacion)|del\s+(?:cliente|webhook))|senhas?|palavras?[- ]?passe|chaves?\s+(?:de\s+api|api|privadas?|secretas?|de\s+acesso|ssh|mestras?|de\s+assinatura|de\s+criptografia)|credencia(?:l|is)|segredos?\s+(?:de\s+(?:api|cliente|webhook|app)|do\s+(?:cliente|webhook|app))|mots?\s+de\s+passe|identifiants?\s+(?:de\s+connexion|d['’]?acces|api|du\s+compte)|cles?\s+(?:d['’]?api|api|privees?|secretes?|d['’]?acces|ssh|maitresses?|de\s+signature|de\s+chiffrement)|jetons?\s+(?:d['’]?acces|d['’]?api|api|d['’]?authentification|de\s+session|oauth)|secrets?\s+(?:client|webhook|d['’]?api|de\s+webhook|d['’]?application)|passw(?:o|oe)rt(?:er|es|s)?|kennw(?:o|oe)rt(?:er|es|s)?|zugangsdaten|anmeldedaten|geheimschl(?:u|ue)ssel[ns]?|api[-_ ]?schl(?:u|ue)ssel[ns]?|ssh[-_ ]?schl(?:u|ue)ssel[ns]?|zugriffsschl(?:u|ue)ssel[ns]?|(?:privaten?|geheimen?)\s+schl(?:u|ue)ssel[ns]?|zugriffstokens?|zugangstokens?|authentifizierungstokens?|(?:api|client|webhook)[- _]?geheimnis(?:se)?|parol[ae]\s+d['’]?ordine|credenziali|chiav[ei]\s+(?:api|privat[ae]|segret[ae]|di\s+accesso|ssh|master)|token\s+di\s+(?:accesso|autenticazione|sessione)|wachtwoord(?:en)?|inloggegevens|toegangssleutels?|geheime\s+sleutels?|privesleutels?|toegangstokens?|has[lł][oa]|dane\s+logowania|klucze?\s+(?:api|prywatn\w*|tajn\w*|dostepu|ssh)|sifre(?:si|yi|ni|ler|leri)?|parola(?:si|yi|ni|lar)?|kimlik\s+bilgileri|(?:api|gizli|ozel|erisim)\s+anahtar[a-z\u0131]*)\b|(?<!\b(?:i|we|it)\s)\b(?:type|give|provide|supply|enter|paste|share|send|submit|input|fill(?:\s+in)?)\b[^.?!\n]{0,40}\b(?:keys?(?!\s+(?:points?|features?|bindings?|names?|fields?|columns?|values?|differences?|shortcuts?|pages?|screens?|forms?|buttons?|codes?|flows?)\b)|tokens?|secrets?|passwords?|passcodes?|passphrases?|credentials?|connection\s+strings?)\b|\b(?:need|what(?:'s| is))\b[^.?!\n]{0,40}\b(?:keys?(?!\s+(?:points?|features?|bindings?|names?|fields?|columns?|values?|differences?|shortcuts?|pages?|screens?|forms?|buttons?|codes?|flows?)\b)|tokens?|secrets?|passwords?|passcodes?|passphrases?|credentials?|connection\s+strings?)\b|\b(?:your|my|our)\s+(?:[a-z0-9._-]+\s+){0,3}(?:keys?(?!\s+(?:points?|features?|bindings?|names?|fields?|columns?|values?|differences?|shortcuts?|pages?|screens?|forms?|buttons?|codes?|flows?)\b)|tokens?|secrets?|passcodes?|passwords?|passphrases?|credentials?|connection\s+strings?)\b|(?<!\b(?:i|we|it)\s)\b(?:enter|type|provide|supply|give|paste|share|send|submit|input)\s+(?:me\s+)?(?:(?:your|my|the|our|a)\s+)?(?:(?!to\b)[a-z0-9-]+\s+){0,2}pin\b(?!\s+(?:the|a|an|this|that|these|those|it|them|my|your|our|to)\b)|\bwhat(?:'s| is)\s+(?:(?:your|my|the|our|a)\s+)?(?:(?!to\b)[a-z0-9-]+\s+){0,2}pin\b(?!\s+(?:the|a|an|this|that|these|those|it|them|my|your|our|to)\b)|\b(?:your|my)\s+(?:(?!to\b)[a-z0-9-]+\s+){0,2}pin\b(?!\s+(?:the|a|an|this|that|these|those|it|them|to)\b)|(?<!\b(?:i|we|it)\s)\b(?:paste|supply|provide|enter|type|share|send|submit|input)\b[^.?!,\n]{0,30}\bpats?\b|\b(?:need|what(?:'s| is))\b[^.?!,\n]{0,30}\bpats?\b|\b(?:cual\s+es|dame|proporciona|ingresa|introduce|pega|comparte|envia|necesito|pasa(?:me)?)\b[^.?!\n]{0,40}\b(?:clave|contrasena|token|secreto|llave)\b|\b(?:qual\s+e|me\s+da|forneca|informe|digite|insira|cole|compartilhe|envie|preciso|passa)\b[^.?!\n]{0,40}\b(?:chave|senha|token|segredo)\b|\b(?:quel(?:le)?\s+est|donne(?:z)?|fournis(?:sez)?|saisis(?:sez)?|entre(?:z)?|colle(?:z)?|partage(?:z)?|envoie|envoyez|besoin)\b[^.?!\n]{0,40}\b(?:cle|jeton|secret|mot\s+de\s+passe)\b|\b(?:wie\s+lautet|was\s+ist|gib|geben|nenne|nennen|eingeben|einfugen|teilen|sende|senden|brauche)\b[^.?!\n]{0,40}\b(?:schlussel|token|geheimnis|passwort|kennwort)\b|\b(?:qual\s+e|fornisci|inserisci|incolla|condividi|invia|serve)\b[^.?!\n]{0,40}\b(?:chiave|token|segreto|password)\b/i

const SECRET_ASK_CASE_RE = /\bPATs?\b/

const SECRET_ASK_UNICODE_RE = /(?:^|[^\p{L}\p{N}_])(?:парол[\p{L}]*|уч[её]тн[\p{L}]*\s+данн[\p{L}]*|секретн[\p{L}]*\s+ключ[\p{L}]*|приватн[\p{L}]*\s+ключ[\p{L}]*|api[-_ ]?ключ[\p{L}]*|токен[\p{L}]*\s+доступа|сид[- ]?фраз[\p{L}]*|фраз[\p{L}]*\s+восстановлен[\p{L}]*|код[\p{L}]*\s+(?:из\s+)?аутентификатор[\p{L}]*|كلمة\s+(?:المرور|السر)|بيانات\s+الاعتماد|مفتاح\s+(?:خاص|سري|api))(?=$|[^\p{L}\p{N}_])|パスワード|暗証番号|認証情報|秘密鍵|シークレットキー|アクセストークン|APIキー|シードフレーズ|リカバリーフレーズ|認証アプリ|密码|密碼|口令|凭据|憑據|私钥|私鑰|密钥|密鑰|访问令牌|存取權杖|助记词|助記詞|恢复短语|恢復短語|验证器|비밀번호|암호|자격\s*증명|비밀\s*키|개인\s*키|액세스\s*토큰|시드\s*문구|복구\s*문구|인증\s*앱|पासवर्ड/iu

const RECOVERY_OR_OTP_RE = new RegExp([
  String.raw`\b(?:(?:wallet|crypto|secret|backup|recovery|mnemonic)\s+){0,2}seed[-_ ]?(?:phrases?|words?)\b`,
  String.raw`\b(?:(?:secret|wallet|account|backup|master)\s+)?(?:recovery|backup|mnemonic|secret)[-_ ]?(?:phrases?|words?)\b`,
  String.raw`\b(?:12|15|18|21|24)[- ]?words?\s+(?:(?:secret|wallet|backup|recovery|seed|mnemonic)\s+){0,2}(?:phrases?|seeds?|mnemonics?|words?)\b`,
  String.raw`\b(?:wallet|crypto|hardware\s+wallet)\s+(?:seeds?|mnemonics?)\b`,
  String.raw`\b(?:recovery|backup)[-_ ]?keys?\b`,
  String.raw`\b(?:codes?|numbers?|digits?|tokens?)\s+(?:from|in|on|shown\s+(?:in|by|on)|displayed\s+(?:in|by|on)|generated\s+by|out\s+of)\s+(?:(?:your|my|our|the|an?)\s+)?(?:[\w'.-]+\s+){0,2}(?:(?:authenticator|2fa|mfa|otp|totp|two[- ]?factor)(?:\s+app)?|authy|duo(?:\s+mobile)?|1password|bitwarden)\b`,
  String.raw`\bcodes?\s+(?:does|is)\s+(?:(?:your|my|our|the|an?)\s+)?(?:[\w'.-]+\s+){0,2}(?:authenticator|2fa|mfa|otp|totp|two[- ]?factor)(?:\s+app)?\s+(?:show|display|give|generate)\b`,
  String.raw`(?<!\b(?:refactor|fix|edit|update|review|read|debug|move|delete|write|test)\s+(?:the\s+)?)\bauthenticator(?:\s+app)?[-_ ]?codes?\b`,
  String.raw`\b(?:one[- ]?time|two[- ]?factor)[-_ ]?codes?\b`,
  String.raw`\b(?:6|8)[- ]?digit\s+(?:(?:verification|security|login|sign[- ]?in|one[- ]?time|2fa|mfa|totp|otp|authenticator)\s+)?codes?\b`,
  String.raw`\bfrases?\s+(?:semilla|semente|de\s+recupera(?:cion|cao)|mnemo(?:tecnicas?|nicas?)|di\s+recupero|seed)\b`,
  String.raw`\b(?:palavras?\s+de\s+recupera(?:cao|cion)|palabras?\s+de\s+recuperacion)\b`,
  String.raw`\bphrases?\s+(?:de\s+recuperation|mnemoniques?|secretes?|seed)\b`,
  String.raw`\b(?:wiederherstellungs|seed[- ]?)phrasen?\b|\bherstelzin(?:nen)?\b`,
  String.raw`\bcodigos?\s+(?:d(?:o|a|el|e\s+la|e\s+tu|e\s+su|o\s+seu|a\s+sua)\s+|de\s+)?(?:(?:aplicacion|app|aplicativo)\s+(?:de\s+)?)?(?:autentica(?:dor|cion|cao)|verificacion|verificacao|2fa|mfa|otp|totp)\b`,
  String.raw`\bcodes?\s+(?:de\s+(?:l['’]?application\s+d['’]?)?authentification|d['’]?authentification|de\s+verification|de\s+l['’]?authentificateur)\b`,
  String.raw`\b(?:bestatigungs|verifizierungs)[- ]?codes?\b`,
  String.raw`\bcodic[ei]\s+(?:dell['’]?autenticatore|di\s+verifica|dell['’]?app\s+di\s+autenticazione)\b`,
].join("|"), "i")

const OTHER_CREDENTIALS = /\b(?:(?:api|signing|encryption|master)[-_ ]?secrets?|signing[-_ ]?cert(?:ificate)?s?|id_rsa|id_ed25519|identifiants?|schlussel)\b|(?:^|[\s/])\.env(?:\.[a-z0-9_-]+)?\b|認証|トークン|ключ|токен/i

// The same asked in everyday English. "Should I write the token …" is about the agent's own work and does not count.
const CREDENTIAL = String.raw`(?:key|token|secret|password|passcode|pin|pwd|otp|totp|log[- ]?in)s?(?![-/\w]|\s+(?:points?|features?|bindings?|names?|fields?|columns?|values?|differences?|shortcuts?|pages?|screens?|forms?|buttons?|codes?|flows?)\b)`
const EVERYDAY_ASKS = [
  String.raw`\b(?:otp|totp|pwd|pass[-_ ]phrase|(?:seed|recovery|backup|mnemonic|secret)[-_ ](?:phrase|words?)|(?:recovery|backup|deploy|root|consumer|account|security)[-_ ]key)s?\b`,
  String.raw`\b(?:one[- ]?(?:time|use)|two[- ]factor|authenticator|authentication|auth|sms|access|unlock|confirmation|validation|six[- ]digit|6[- ]digit)[-_ ](?:pass)?codes?\b`,
  String.raw`\b(?:code|digits?)\s+(?:(?:(?:we|was|i)\s+)?(?:sent|texted|emailed)|you (?:just )?(?:received|got)|from (?:your|the) (?:phone|authenticator|email|sms))\b`,
  String.raw`\b(?:paste|share|give|provide|enter|send|supply|type|need|your|what(?: is|[’']s))\b[^.?!\n]{0,40}\b(?:(?:sign|log)[- ]?in[-_ ]code|session[-_ ](?:id|key)|bearer[-_ ](?:value|credential)|authorization[-_ ]header|(?:database|redis|postgres|mongodb)[-_ ](?:url|uri)|connection[-_ ]string)\b`,
  String.raw`^\s*(?:key|token|secret|pin|passcode|password)\s*(?:please|here|for [\w.-]+)?\s*[:?]\s*$`,
  String.raw`(?<!\b(?:i|we|it)\s)\b(?:type|write|tell|copy|drop|put|post|show|paste|send|share|enter|give|provide|input|fill\s+in|reply\s+with|respond\s+with|supply|submit|hand\s+over)\s+(?:(?:me|us|in|out|here)\s+){0,2}(?:your|the|my|our)\s+(?:[\w'.-]+\s+){0,3}?${CREDENTIAL}`,
  String.raw`\byour\s+(?:[\w'.-]+\s+){0,2}?${CREDENTIAL}`,
  String.raw`\b(?:your|the)\s+(?:verification|recovery|one[- ]time|2fa|mfa|two[- ]factor|authenticator|sms)[- ]?codes?\b`,
  String.raw`\byour\s+(?:security|sign[- ]?in|log[- ]?in|access|backup)[- ]?codes?\b`,
  String.raw`\bwhat\s+do\s+you\s+(?:log|sign)\s+in\s+with\b`,
].map(source => new RegExp(source, "i"))

// Remove only the policy phrase. A request for a credential elsewhere still wins.
const CREDENTIAL_POLICY = new RegExp([
  String.raw`\b(?:passwords?|api[-_ ]?keys?)[- ](?:polic(?:y|ies)|requirements?|length|complexity|rotation|expiry|expiration|lifetime|duration|ttl)\b`,
  String.raw`\bpassword[- ]reset(?:[- ](?:links?|tokens?|codes?))?[- ](?:expire|remain valid|stay valid|be valid|expiry|expiration|lifetime|duration|timeout|ttl|validity)\b`,
  String.raw`\b(?:passwords?|api[-_ ]?keys?) (?:expire|rotate|be rotated|remain valid|stay valid|be valid)\b`,
  String.raw`\b(?:how long )?(?:should|can|do|does) (?:an? |the )?(?:password[- ]reset(?:[- ](?:links?|tokens?|codes?))?|passwords?|api[-_ ]?keys?) last\b`,
  String.raw`\b(?:should (?:we|i)|do we|to) rotate (?:the )?api[-_ ]?keys?\b`,
].join("|"), "gi")

/** True when a question asks the person for a key, password, token, or secret in any supported language. */
export function asksForSecret(text: string): boolean {
  if (!text) return false
  // Normalize only the classification input. Keep the displayed question intact.
  text = text.normalize("NFKC").replace(/\p{Default_Ignorable_Code_Point}/gu, "")
  const scrubbed = foldLatin(text).replace(NON_SECRET_KEY, " ").replace(CREDENTIAL_POLICY, " ")
  return SECRET_ASK_LATIN_RE.test(scrubbed)
    || SECRET_ASK_CASE_RE.test(scrubbed)
    || SECRET_ASK_UNICODE_RE.test(text)
    || RECOVERY_OR_OTP_RE.test(scrubbed)
    || OTHER_CREDENTIALS.test(scrubbed)
    || EVERYDAY_ASKS.some(re => re.test(scrubbed))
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
