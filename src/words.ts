/** Fixed rules for dictated text and one-tap word-list offers. Pure, without imports except secret.ts, for page and server. */
import { looksSecret } from "./secret.ts"

export type Word = { word: string; heard: string[] }
export type Part = { text: string; lang?: string }

/** Lowercase, ASCII-folded (diacritics stripped), whitespace-collapsed key for comparisons. */
export function fold(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase().replace(/\s+/g, " ").trim()
}

const compact = (s: string) => fold(s).replace(/[^\p{L}\p{N}]/gu, "")

// High-frequency English and Portuguese words (folded) that must never be near-matched into a name
// or treated as distinctive names or typo-offers.
const COMMON = new Set([
  // English function & core words
  "the", "and", "for", "that", "this", "with", "from", "have", "has", "had", "not", "but", "are", "was", "were",
  "been", "being", "will", "would", "could", "should", "shall", "can", "may", "might", "must", "need", "needs",
  "want", "wants", "like", "just", "only", "also", "very", "much", "more", "most", "some", "many", "such", "into",
  "onto", "over", "under", "about", "after", "before", "between", "through", "during", "without", "within", "along",
  "across", "behind", "beyond", "around", "against", "toward", "towards", "until", "since", "while", "where", "when",
  "what", "which", "whose", "whom", "then", "than", "there", "their", "them", "they", "these", "those", "here",
  "your", "yours", "ours", "mine", "myself", "yourself", "himself", "herself", "itself", "because", "though",
  "although", "unless", "whether", "either", "neither", "every", "each", "both", "other", "others", "another",
  "same", "different", "first", "second", "third", "last", "next", "previous", "current", "again", "still", "always",
  "never", "often", "sometimes", "usually", "already", "almost", "enough", "quite", "really", "actually", "maybe",
  "perhaps", "please", "thanks", "thank", "sorry", "hello", "okay", "sure", "right", "wrong", "true", "false",
  "good", "better", "best", "great", "nice", "fine", "well", "better", "worse", "worst", "small", "large", "short",
  "long", "high", "low", "fast", "slow", "quick", "easy", "hard", "simple", "clean", "clear", "full", "empty",
  "open", "close", "closed", "free", "busy", "ready", "done", "real", "whole", "single", "double", "main", "local",
  "remote", "public", "private", "shared", "direct", "manual", "auto", "basic", "extra", "final", "fresh", "plain",
  "make", "makes", "made", "making", "take", "takes", "took", "taken", "taking", "give", "gives", "gave", "given",
  "keep", "keeps", "kept", "find", "finds", "found", "know", "knows", "knew", "known", "think", "thinks", "thought",
  "mean", "means", "meant", "tell", "tells", "told", "call", "calls", "called", "work", "works", "worked", "working",
  "look", "looks", "looked", "looking", "seem", "seems", "feel", "feels", "felt", "leave", "leaves", "left",
  "start", "starts", "started", "starting", "stop", "stops", "stopped", "begin", "begins", "began", "begun",
  "come", "comes", "came", "coming", "going", "went", "gone", "move", "moves", "moved", "moving", "turn", "turns",
  "show", "shows", "showed", "shown", "hide", "hides", "hidden", "send", "sends", "sent", "sending", "read", "reads",
  "write", "writes", "wrote", "written", "writing", "edit", "edits", "edited", "save", "saves", "saved", "load",
  "loads", "loaded", "copy", "copied", "paste", "check", "checks", "checked", "checking", "test", "tests", "tested",
  "testing", "build", "builds", "built", "building", "change", "changes", "changed", "changing", "update", "updates",
  "updated", "create", "creates", "created", "delete", "deletes", "deleted", "remove", "removes", "removed", "insert",
  "replace", "repair", "merge", "merged", "push", "pushed", "pull", "pulled", "commit", "branch", "deploy", "deployed",
  "release", "revert", "reset", "restart", "pause", "paused", "resume", "resumed", "cancel", "retry", "wait", "waits",
  "waiting", "allow", "allows", "allowed", "block", "blocked", "refuse", "accept", "reject", "approve", "confirm",
  "ignore", "remember", "forget", "search", "filter", "match", "matches", "count", "limit", "limits", "handle",
  "handles", "process", "render", "format", "parse", "encode", "decode", "record", "records", "recording", "listen",
  "speak", "speaking", "spoken", "answer", "answers", "reply", "replies", "question", "questions", "ask", "asks",
  "asked", "saying", "said", "talk", "talking", "help", "helps", "helper", "play", "using", "used", "uses", "user",
  "users", "owner", "guest", "guests", "person", "people", "member", "members", "group", "team", "admin", "client",
  "server", "servers", "service", "system", "machine", "device", "phone", "mobile", "desktop", "browser", "window",
  "screen", "button", "buttons", "field", "fields", "input", "output", "form", "page", "pages", "view", "views",
  "panel", "menu", "modal", "dialog", "banner", "header", "footer", "title", "titles", "label", "labels", "icon",
  "icons", "image", "images", "picture", "pictures", "video", "audio", "sound", "voice", "speech", "words", "word",
  "text", "texts", "line", "lines", "letter", "letters", "character", "characters", "string", "number", "numbers",
  "value", "values", "item", "items", "list", "lists", "table", "index", "entry", "entries", "piece", "pieces",
  "chunk", "chunks", "part", "parts", "file", "files", "folder", "path", "route", "routes", "link", "links",
  "address", "domain", "origin", "session", "cookie", "token", "tokens", "secret", "secrets", "password", "key",
  "keys", "account", "login", "logout", "signin", "signup", "invite", "room", "rooms", "chat", "chats", "message",
  "messages", "inbox", "thread", "threads", "board", "quest", "quests", "task", "tasks", "plan", "plans", "goal",
  "goals", "result", "results", "proof", "status", "state", "states", "event", "events", "error", "errors", "issue",
  "issues", "problem", "problems", "bug", "bugs", "feature", "features", "option", "options", "choice", "choices",
  "setting", "settings", "config", "default", "defaults", "rule", "rules", "model", "models", "prompt", "prompts",
  "proxy", "cache", "store", "storage", "memory", "history", "backup", "report", "metric", "metrics", "score",
  "level", "point", "points", "time", "times", "second", "seconds", "minute", "minutes", "hour", "hours", "today",
  "tomorrow", "yesterday", "morning", "evening", "night", "week", "month", "year", "date", "place", "world", "home",
  "house", "water", "money", "price", "cost", "order", "orders", "thing", "things", "something", "nothing",
  "anything", "everything", "someone", "anyone", "everyone", "nobody", "somewhere", "anywhere", "nowhere", "everywhere",
  "english", "portuguese", "language", "languages", "project", "projects", "workspace", "workspaces", "leader",
  "leaders", "tavern", "habit", "habits", "routine", "routines", "schedule", "queue", "worker", "workers", "agent",
  "agents", "script", "scripts", "source", "target", "version", "format", "length", "height", "width", "color",
  "colors", "style", "styles", "theme", "light", "dark", "black", "white", "green", "yellow", "orange", "purple",
  "silver", "gold", "blood", "silent", "silence", "noise", "pause", "pauses", "filler", "fillers", "accent", "accents",
  "capital", "capitals", "space", "spaces", "comma", "period", "question", "sentence", "sentences", "paragraph",
  "document", "documents", "database", "databases", "network", "connection", "request", "requests", "response",
  "responses", "header", "headers", "payload", "stream", "buffer", "socket", "webhook", "timeout", "retries",
  "missing", "invalid", "broken", "failed", "passed", "passing", "failing", "running", "stopped", "waiting", "pending",
  "active", "archived", "visible", "enabled", "disabled", "allowed", "blocked", "needed", "wanted", "expected",
  "actual", "better", "faster", "slower", "bigger", "smaller", "longer", "shorter", "newer", "older", "higher", "lower",
  "strong", "weak", "exact", "rough", "broad", "narrow", "common", "normal", "custom", "native", "modern", "simple",
  "complex", "special", "general", "natural", "manual", "random", "static", "global", "shared", "single", "middle",
  "center", "bottom", "inside", "outside", "above", "below", "front", "behind", "beside", "nearby", "almost", "nearly",
  "mostly", "simply", "clearly", "plainly", "quickly", "slowly", "directly", "exact", "exactly", "probably", "possibly",
  "certainly", "definitely", "usually", "normally", "recently", "finally", "already", "together", "instead", "however",
  "therefore", "otherwise", "meanwhile", "further", "rather", "pretty", "quite", "super", "ultra", "micro", "macro",
  "multi", "inter", "under", "counter", "recheck", "rewrite", "rebuild", "refactor", "cleanup", "improve", "upgrade",
  "support", "provide", "include", "contain", "require", "receive", "deliver", "collect", "connect", "protect",
  "prevent", "resolve", "restore", "release", "publish", "install", "prepare", "compare", "compute", "measure",
  "monitor", "trigger", "capture", "convert", "extract", "inspect", "validate", "verify", "explain", "describe",
  "suggest", "propose", "mention", "discuss", "review", "decide", "choose", "select", "switch", "toggle", "scroll",
  "submit", "upload", "download", "import", "export", "return", "throw", "catch", "follow", "finish", "complete",
  "continue", "proceed", "remain", "happen", "appear", "become", "belong", "depend", "expect", "prefer", "wonder",
  "notice", "realize", "believe", "imagine", "suppose", "consider", "mention", "correct", "correction", "dictate",
  "dictated", "dictation", "transcript", "transcribe", "microphone", "speaker", "recording", "recordings",
  "scale", "stage", "grade", "trade", "frame", "shape", "phase", "scope", "stack", "cloud", "graph", "chart",
  "block", "track", "train", "plant", "plate", "round", "ground", "bound", "pound", "mount", "mouse", "touch",
  "watch", "patch", "batch", "fetch", "click", "clock", "class", "crash", "draft", "grant", "print", "paint",
  "river", "earth", "sight", "fight", "tight", "eight", "seven", "three", "music", "magic", "logic", "topic",
  "focus", "bonus", "minus", "power", "paper", "layer", "metal", "vital", "equal", "story", "study", "party",
  "dirty", "early", "daily", "happy", "heavy", "quiet", "brown", "smart", "brief", "chief", "drive", "prime",
  "grace", "trace", "sense", "pulse", "serve", "curve", "forge", "force", "horse", "nurse", "cause", "ratio",
  "radio", "studio", "email", "photo", "sheet", "slide", "guide", "quote", "badge", "alert", "toast", "hover",
  "popup", "staff", "human", "robot", "woman", "child", "heart", "brain", "mouth", "hands", "chair", "floor",
  "hotel", "beach", "ocean", "stone", "flame", "storm", "spark", "dream", "truth", "peace", "trust", "pride",
  "usage", "array", "tuple", "float", "bytes", "shell", "debug", "specs", "hooks", "props", "fonts", "media",
  "ports", "hosts", "nodes", "peers", "roles", "steps", "hints", "flags", "marks", "slots", "gates", "locks",
  "pipes", "chars", "terms", "codes", "types", "kinds", "cards", "trees", "grids", "cells", "boxes", "pills",
  "chips", "rings", "waves", "water", "drank", "drink", "echo", "apple", "bread", "coffee", "sugar", "chair",
  "core", "eco", "eye", "eyes", "ico", "intel",

  // Portuguese function & core words (folded: accents stripped)
  "que", "nao", "com", "uma", "para", "por", "mais", "como", "mas", "foi", "sao", "tem", "seu", "sua", "seus", "suas",
  "dos", "das", "nos", "nas", "pelo", "pela", "pelos", "pelas", "isso", "isto", "esse", "essa", "esses", "essas",
  "este", "esta", "estes", "estas", "aquele", "aquela", "aquilo", "aqui", "ali", "onde", "quando", "porque", "quem",
  "qual", "quais", "quanto", "quanta", "quantos", "quantas", "muito", "muita", "muitos", "muitas", "pouco", "pouca",
  "poucos", "poucas", "todo", "toda", "todos", "todas", "tudo", "nada", "algo", "alguem", "ninguem", "cada", "outro",
  "outra", "outros", "outras", "mesmo", "mesma", "mesmos", "mesmas", "proprio", "propria", "tanto", "tanta", "tantos",
  "tantas", "certo", "certa", "certos", "certas", "algum", "alguma", "alguns", "algumas", "nenhum", "nenhuma",
  "tambem", "ainda", "sempre", "nunca", "jamais", "talvez", "agora", "hoje", "ontem", "amanha", "depois", "antes",
  "durante", "entre", "sobre", "contra", "desde", "entao", "assim", "apenas", "quase", "menos", "melhor", "pior",
  "maior", "menor", "grande", "grandes", "pequeno", "pequena", "novo", "nova", "novos", "novas", "velho", "velha",
  "bons", "boas", "ruim", "ruins", "facil", "dificil", "rapido", "rapida", "lento", "lenta", "claro", "clara",
  "escuro", "escura", "limpo", "limpa", "cheio", "cheia", "vazio", "vazia", "aberto", "aberta", "fechado", "fechada",
  "pronto", "pronta", "certo", "errado", "errada", "igual", "iguais", "simples", "normal", "comum", "geral", "final",
  "atual", "total", "unico", "unica", "livre", "ocupado", "junto", "junta", "perto", "longe", "dentro", "fora",
  "cima", "baixo", "frente", "atras", "lado", "meio", "fundo", "topo", "ponta", "voce", "voces", "eles", "elas",
  "deles", "delas", "dele", "dela", "comigo", "contigo", "consigo", "minha", "meus", "minhas", "nosso", "nossa",
  "nossos", "nossas", "estou", "estao", "estava", "estive", "esteja", "estar", "estando", "estado", "somos", "eram",
  "foram", "seria", "seja", "sejam", "sendo", "sido", "tenho", "tinha", "tinham", "teve", "tiver", "tenha", "tendo",
  "tido", "fazer", "faco", "fazia", "fez", "feito", "feita", "fazendo", "faca", "pode", "posso", "podem", "podia",
  "pode", "pude", "poder", "podendo", "quero", "quer", "querem", "queria", "quis", "querer", "preciso", "precisa",
  "precisam", "precisar", "devo", "deve", "devem", "devia", "dever", "vamos", "indo", "falar", "falo", "fala",
  "falou", "falando", "dizer", "digo", "diz", "disse", "dizendo", "dito", "saber", "sabe", "sabem", "sabia", "soube",
  "achar", "acho", "acha", "achou", "pensar", "penso", "pensa", "pensou", "olhar", "olho", "olha", "olhou", "vendo",
  "visto", "ouvir", "ouco", "ouve", "ouviu", "usar", "usando", "usado", "usada", "mudar", "muda", "mudou", "mudando",
  "mudado", "trocar", "troca", "trocou", "corrigir", "corrige", "corrigiu", "corrigido", "arrumar", "arruma",
  "arrumou", "consertar", "criar", "cria", "criou", "criado", "criada", "abrir", "abre", "abriu", "fechar", "fecha",
  "fechou", "mandar", "manda", "mandou", "mandando", "enviar", "envia", "enviou", "enviado", "mostrar", "mostra",
  "mostrou", "mostrando", "esconder", "salvar", "salva", "salvou", "salvo", "editar", "edita", "editou", "apagar",
  "apaga", "apagou", "remover", "remove", "removeu", "adicionar", "adiciona", "adicionou", "colocar", "coloca",
  "colocou", "botar", "tirar", "tira", "tirou", "deixar", "deixa", "deixou", "passar", "passa", "passou", "chegar",
  "chega", "chegou", "voltar", "volta", "voltou", "entrar", "entra", "entrou", "sair", "saiu", "saindo", "pegar",
  "pega", "pegou", "levar", "leva", "levou", "trazer", "traz", "trouxe", "ficar", "fica", "ficou", "ficando",
  "esperar", "espera", "esperou", "ajudar", "ajuda", "ajudou", "tentar", "tenta", "tentou", "testar", "testa",
  "testou", "testando", "rodar", "roda", "rodou", "rodando", "funcionar", "funciona", "funcionou", "funcionando",
  "parar", "para", "parou", "comecar", "comeca", "comecou", "terminar", "termina", "terminou", "acabar", "acaba",
  "acabou", "continuar", "continua", "parecer", "parece", "parecia", "acontecer", "acontece", "aconteceu", "lembrar",
  "lembra", "esquecer", "esquece", "guardar", "guarda", "guardou", "buscar", "busca", "buscou", "procurar", "procura",
  "encontrar", "encontra", "encontrou", "receber", "recebe", "recebeu", "entregar", "entrega", "entregou", "escolher",
  "escolhe", "decidir", "decide", "explicar", "explica", "perguntar", "pergunta", "responder", "responde", "respondeu",
  "obrigado", "obrigada", "desculpa", "desculpe", "favor", "porque", "embora", "enquanto", "portanto", "porem",
  "contudo", "todavia", "inclusive", "alias", "enfim", "entao", "senao", "apesar", "atraves", "conforme", "segundo",
  "segundos", "minuto", "minutos", "hora", "horas", "semana", "semanas", "meses", "anos", "tempo", "vezes", "coisa",
  "coisas", "pessoa", "pessoas", "gente", "mundo", "casa", "casas", "caso", "casos", "lugar", "lugares", "jeito",
  "forma", "formas", "parte", "partes", "ponto", "pontos", "numero", "numeros", "nome", "nomes", "texto", "textos",
  "palavra", "palavras", "frase", "frases", "linha", "linhas", "letra", "letras", "lista", "listas", "pagina",
  "paginas", "tela", "telas", "botao", "botoes", "campo", "campos", "imagem", "imagens", "foto", "fotos", "som",
  "sons", "voz", "vozes", "audio", "audios", "arquivo", "arquivos", "pasta", "pastas", "sala", "salas", "mensagem",
  "mensagens", "conversa", "conversas", "resposta", "respostas", "pergunta", "perguntas", "pedido", "pedidos",
  "tarefa", "tarefas", "projeto", "projetos", "trabalho", "sistema", "servico", "servidor", "servidores", "maquina",
  "maquinas", "celular", "telefone", "computador", "navegador", "usuario", "usuarios", "convidado", "dono", "conta",
  "senha", "chave", "chaves", "segredo", "erro", "erros", "problema", "problemas", "detalhe", "detalhes", "mudanca",
  "mudancas", "ajuste", "ajustes", "teste", "testes", "prova", "provas", "resultado", "resultados", "modelo",
  "modelos", "regra", "regras", "limite", "limites", "opcao", "opcoes", "escolha", "escolhas", "configuracao",
  "memoria", "historico", "busca", "filtro", "ordem", "fila", "estado", "status", "versao", "codigo", "dados",
  "banco", "rede", "conexao", "endereco", "link", "mercado", "caminho", "pausa", "pausas", "silencio", "ruido",
  "sotaque", "acento", "espaco", "virgula", "portugues", "ingles", "idioma", "lingua", "terra", "escala",
])

/** True when `s` looks like an ordinary English or Portuguese word (including simple inflections). */
export function isCommonWord(s: string): boolean {
  const f = fold(s).replace(/^['’]+|['’]+$/g, "")
  if (!f) return true
  if (f.length <= 2) return true
  if (COMMON.has(f)) return true
  // Simple English / Portuguese plural & verb inflections of common words.
  if (f.length >= 5 && f.endsWith("s") && COMMON.has(f.slice(0, -1))) return true
  if (f.length >= 6 && f.endsWith("es") && COMMON.has(f.slice(0, -2))) return true
  if (f.length >= 6 && f.endsWith("ed") && (COMMON.has(f.slice(0, -2)) || COMMON.has(f.slice(0, -1)))) return true
  if (f.length >= 7 && f.endsWith("ing") && (COMMON.has(f.slice(0, -3)) || COMMON.has(`${f.slice(0, -3)}e`))) return true
  if (f.length >= 6 && f.endsWith("ly") && COMMON.has(f.slice(0, -2))) return true
  return false
}

/** True when a word is distinctive enough for near-matching or quest-title extraction. */
export function isDistinctive(word: string): boolean {
  const trimmed = word.trim()
  if (!trimmed || looksSecret(trimmed)) return false
  const letters = compact(trimmed)
  if (letters.length < 3 || /^\d+$/.test(letters)) return false
  // CamelCase / PascalCase with internal capital (e.g. TerraScale, OpenTofu, WebSocket) or all-caps acronym (e.g. STT, PWA)
  const hasInternalCap = /[a-z][A-Z]/.test(trimmed) || /[A-Z]{2,}[a-z]/.test(trimmed)
  if (hasInternalCap) return true
  if (/^[A-Z]{2,8}$/.test(trimmed) && !COMMON.has(trimmed.toLowerCase())) return true
  if (isCommonWord(trimmed)) return false
  // Multi-word phrase: distinctive if at least one token is non-common
  const tokens = fold(trimmed).split(/[\s_-]+/).filter(Boolean)
  if (tokens.length > 1) return tokens.some(t => t.length >= 3 && !isCommonWord(t))
  return true
}

/** Extracts distinctive names and technical terms from a title (such as an open quest title). */
export function distinctiveNames(title: string): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  const matches = title.match(/[\p{L}\p{N}][\p{L}\p{N}_.-]{1,40}/gu) ?? []
  for (const raw of matches) {
    const clean = raw.replace(/^[._-]+|[._-]+$/g, "")
    if (!clean || clean.length < 3 || clean.length > 40) continue
    if (/^\d[\d._-]*$/.test(clean)) continue
    if (looksSecret(clean)) continue
    const f = fold(clean)
    if (seen.has(f)) continue
    // Skip ordinary words unless they have internal capitals or are an unknown uppercase acronym
    const hasInternalCap = /[a-z][A-Z]/.test(clean) || /[A-Z]{2,}[a-z]/.test(clean)
    const isAcronym = /^[A-Z]{2,6}$/.test(clean) && !COMMON.has(f)
    if (!hasInternalCap && !isAcronym) {
      if (isCommonWord(clean)) continue
      // Keep capitalized non-common words (skip plain lowercase words unless hyphenated/dotted technical names or >= 6 non-common)
      if (!/^[A-ZÀ-Ý]/.test(clean) && !/[.-]/.test(clean)) continue
    }
    seen.add(f)
    out.push(clean)
  }
  return out
}

// --- Edit distance and phonetic similarity ---

/** Damerau-Levenshtein (optimal string alignment) distance. */
function editDistance(a: string, b: string): number {
  const m = a.length, n = b.length
  if (m === 0) return n
  if (n === 0) return m
  if (a === b) return 0
  let prev2 = new Array<number>(n + 1).fill(0)
  let prev = Array.from({ length: n + 1 }, (_, j) => j)
  let curr = new Array<number>(n + 1).fill(0)
  for (let i = 1; i <= m; i++) {
    curr[0] = i
    const ai = a.charCodeAt(i - 1)
    for (let j = 1; j <= n; j++) {
      const bj = b.charCodeAt(j - 1)
      const cost = ai === bj ? 0 : 1
      let best = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost)
      if (i > 1 && j > 1 && ai === b.charCodeAt(j - 2) && a.charCodeAt(i - 2) === bj) {
        best = Math.min(best, prev2[j - 2]! + 1)
      }
      curr[j] = best
    }
    const tmp = prev2
    prev2 = prev
    prev = curr
    curr = tmp
  }
  return prev[n]!
}

/** Coarse English+Portuguese phonetic skeleton for similarity checks. */
function phonetic(s: string): string {
  let x = compact(s)
  if (!x) return ""
  x = x
    .replace(/ph/g, "f")
    .replace(/qu/g, "k")
    .replace(/ck/g, "k")
    .replace(/ch|sh|tch/g, "x")
    .replace(/lh/g, "l")
    .replace(/nh/g, "n")
    .replace(/c(?=[ei])/g, "s")
    .replace(/c/g, "k")
    .replace(/g(?=[ei])/g, "j")
    .replace(/z/g, "s")
    .replace(/w/g, "v")
    .replace(/y/g, "i")
    .replace(/(?!^)h/g, "")
    .replace(/(.)\1+/g, "$1")
  return x
}

/** Splits CamelCase and separators into folded words: "TerraScale" -> ["terra", "scale"]. */
function splitName(word: string): string[] {
  const spaced = word
    .replace(/([\p{Ll}\d])([\p{Lu}])/gu, "$1 $2")
    .replace(/([\p{Lu}]+)([\p{Lu}][\p{Ll}])/gu, "$1 $2")
    .replace(/[_-]+/g, " ")
  return fold(spaced).split(/\s+/).filter(Boolean)
}

// --- Language cues for the Portuguese "um" trap ---

const EN_CUES = new Set([
  "the", "and", "so", "that", "this", "with", "for", "is", "are", "was", "were", "we", "you", "they", "it",
  "have", "has", "had", "but", "just", "like", "well", "okay", "need", "want", "make", "fix", "add", "please",
  "can", "could", "should", "would", "will", "think", "mean", "about", "from", "into", "your", "our", "their",
  "not", "don't", "can't", "won't", "let's", "it's", "that's", "what", "when", "where", "why", "how", "also",
  "then", "now", "here", "there", "check", "update", "deploy", "build", "run", "test", "change", "please",
  "going", "doing", "working", "trying", "looking", "getting", "putting", "taking", "using", "because",
])

const PT_CUES = new Set([
  "de", "do", "da", "dos", "das", "que", "nao", "para", "pra", "pro", "com", "uma", "uns", "umas", "por",
  "mais", "como", "mas", "isso", "isto", "aqui", "ali", "voce", "voces", "eu", "ele", "ela", "eles", "elas",
  "sao", "esta", "estao", "estou", "estava", "tem", "ter", "tenho", "tinha", "fazer", "faz", "fez", "feito",
  "preciso", "precisa", "quero", "quer", "pode", "posso", "vai", "vamos", "vou", "muito", "agora", "tambem",
  "entao", "porque", "quando", "onde", "quem", "qual", "novo", "nova", "bom", "boa", "dia", "vez", "pouco",
  "coisa", "coisas", "jeito", "tudo", "nada", "pelo", "pela", "num", "numa", "dum", "duma", "no", "na", "nos",
  "nas", "ao", "aos", "meu", "minha", "seu", "sua", "nosso", "nossa", "esse", "essa", "este", "sem", "ate",
  "depois", "antes", "ainda", "sempre", "nunca", "hoje", "ontem", "amanha", "aqui", "teste", "servidor", "pagina",
  "botao", "arquivo", "mensagem", "problema", "erro", "corrigir", "mudar", "colocar", "tirar", "mandar", "olhar",
  "achar", "acho", "quero", "dizer", "digo", "pera", "espera", "dois", "tres", "quatro", "cinco",
])

const PT_BEFORE_UM = new Set([
  "de", "com", "para", "pra", "em", "por", "sem", "sobre", "ate", "como", "e", "era", "foi", "seja",
  "tem", "tinha", "teve", "tenho", "ter", "faz", "fazer", "fez", "faco", "quero", "quer", "preciso",
  "precisa", "cria", "criar", "criou", "abre", "abrir", "manda", "mandar", "envia", "enviar", "adiciona",
  "adicionar", "coloca", "colocar", "bota", "botar", "pega", "pegar", "usa", "usar", "roda", "rodar",
  "so", "mais", "menos", "apenas", "cada", "nem", "ou", "tipo", "uns",
])

function normLang(lang?: string): "en" | "pt" | "" {
  if (!lang) return ""
  const l = lang.trim().toLowerCase()
  if (l === "en" || l.startsWith("en-") || l === "english") return "en"
  if (l === "pt" || l.startsWith("pt-") || l === "portuguese") return "pt"
  return ""
}

// --- Tokenization ---

type Tok = { kind: "word"; raw: string; folded: string; pos: number } | { kind: "sep"; raw: string; pos: number }

const WORD_RE = /[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu

function tokenize(text: string): Tok[] {
  const toks: Tok[] = []
  let last = 0
  for (const m of text.matchAll(WORD_RE)) {
    const pos = m.index!
    if (pos > last) toks.push({ kind: "sep", raw: text.slice(last, pos), pos: last })
    toks.push({ kind: "word", raw: m[0], folded: fold(m[0]), pos })
    last = pos + m[0].length
  }
  if (last < text.length) toks.push({ kind: "sep", raw: text.slice(last), pos: last })
  return toks
}

const ALWAYS_FILLER = /^(?:uh+m*|umm+|hm+|humm+|erm+|ahn+)$/i
const TILDE_HA_FILLER = /^(?:h[ãÃâÂ]+|[ãÃâÂ]+h+|[ãÃ]h[ãÃ])$/
const MULTI_E_ACUTE = /^[éÉêÊ]{2,}$/

function isFiller(tok: Tok, partLang: "en" | "pt" | "", toks: Tok[], idx: number, partIsEnglish: boolean): boolean {
  if (tok.kind !== "word") return false
  const raw = tok.raw
  const f = tok.folded
  // Never strip a single "é" (Portuguese "is"), "há" ("there is"), or single "a"/"e".
  if (raw === "é" || raw === "É" || f === "e" || f === "a") return false
  if (MULTI_E_ACUTE.test(raw) || TILDE_HA_FILLER.test(raw)) return true
  if (ALWAYS_FILLER.test(raw)) return true
  // "er": filler unless all-caps "ER" in the middle of a sentence (e.g. "the ER")
  if (f === "er") {
    if (raw === "ER") return false
    return true
  }
  // "hum": Portuguese hesitation filler; never strip English noun/verb ("hum a tune")
  if (f === "hum") {
    const prevWord = nearestWord(toks, idx, -1)
    const nextWord = nearestWord(toks, idx, 1)
    const prevSep = idx > 0 && toks[idx - 1]!.kind === "sep" ? toks[idx - 1]!.raw : ""
    const nextSep = idx + 1 < toks.length && toks[idx + 1]!.kind === "sep" ? toks[idx + 1]!.raw : ""
    const hasPauseBefore = /[,;…—-]|(?:\.\.\.)|[.!?\n]/.test(prevSep) || !prevWord
    const hasPauseAfter = /[,;…—-]|(?:\.\.\.)|[.!?\n]/.test(nextSep) || !nextWord
    if (partLang === "pt") return true
    if (hasPauseBefore && hasPauseAfter && !!(prevWord || nextWord)) return true
    return false
  }
  // "um" trap: Portuguese article/number "a/one" vs English hesitation filler!
  if (f === "um") {
    // Explicit English part -> strip "um" (unless clearly inside a Portuguese phrase with "de um", "com um", etc.)
    const prevWord = nearestWord(toks, idx, -1)
    const nextWord = nearestWord(toks, idx, 1)
    const prevSep = idx > 0 && toks[idx - 1]!.kind === "sep" ? toks[idx - 1]!.raw : ""
    const nextSep = idx + 1 < toks.length && toks[idx + 1]!.kind === "sep" ? toks[idx + 1]!.raw : ""
    const hasCommaBefore = /[,;…—-]|(?:\.\.\.)/.test(prevSep) || !prevWord
    const hasCommaAfter = /[,;…—-]|(?:\.\.\.)/.test(nextSep) || !nextWord
    const standaloneBetweenCommas = hasCommaBefore && hasCommaAfter && !!(prevWord || nextWord)

    // Never strip "um" if immediately preceded by a Portuguese preposition/verb without a comma (e.g. "de um", "faz um")
    if (prevWord && !hasCommaBefore && PT_BEFORE_UM.has(prevWord.folded) && !EN_CUES.has(prevWord.folded)) return false

    if (partLang === "en") return true
    if (partLang === "pt") {
      // In Portuguese, ONLY strip "um" if it clearly stands alone between commas surrounded by English words!
      if (!standaloneBetweenCommas) return false
      const prevEn = prevWord ? EN_CUES.has(prevWord.folded) && !PT_CUES.has(prevWord.folded) : false
      const nextEn = nextWord ? EN_CUES.has(nextWord.folded) && !PT_CUES.has(nextWord.folded) : false
      const prevPt = prevWord ? PT_CUES.has(prevWord.folded) : false
      const nextPt = nextWord ? PT_CUES.has(nextWord.folded) : false
      return (prevEn || nextEn) && !prevPt && !nextPt
    }
    // No explicit lang on this part:
    if (partIsEnglish) return true
    if (standaloneBetweenCommas) {
      const prevEn = prevWord ? EN_CUES.has(prevWord.folded) && !PT_CUES.has(prevWord.folded) : false
      const nextEn = nextWord ? EN_CUES.has(nextWord.folded) && !PT_CUES.has(nextWord.folded) : false
      const prevPt = prevWord ? PT_CUES.has(prevWord.folded) : false
      const nextPt = nextWord ? PT_CUES.has(nextWord.folded) : false
      if ((prevEn || nextEn) && !prevPt && !nextPt) return true
    }
    return false
  }
  return false
}

function nearestWord(toks: Tok[], from: number, dir: -1 | 1): Extract<Tok, { kind: "word" }> | undefined {
  for (let i = from + dir; i >= 0 && i < toks.length; i += dir) {
    const t = toks[i]!
    if (t.kind === "word") return t
  }
}

function detectEnglishPart(toks: Tok[]): boolean {
  let en = 0, pt = 0
  for (const t of toks) {
    if (t.kind !== "word") continue
    if (t.folded === "um") continue
    // Accented Portuguese letters (ã, õ, ç, ê, ô, á, é, í, ó, ú) are strong PT evidence
    if (/[ãõçêôáéíóúà]/i.test(t.raw)) pt += 2
    const isEn = EN_CUES.has(t.folded)
    const isPt = PT_CUES.has(t.folded)
    if (isEn && !isPt) en++
    else if (isPt && !isEn) pt++
  }
  return en > 0 && pt === 0
}

/** Removes fillers from a single part while keeping surrounding punctuation sane. */
function stripFillers(text: string, lang?: string): string {
  const toks = tokenize(text)
  if (!toks.length) return ""
  const partLang = normLang(lang)
  const partIsEnglish = partLang === "en" || (!partLang && detectEnglishPart(toks))

  const remove = new Set<number>()
  for (let i = 0; i < toks.length; i++) {
    if (isFiller(toks[i]!, partLang, toks, i, partIsEnglish)) remove.add(i)
  }
  if (!remove.size) return text

  // Rebuild string, repairing punctuation adjacent to removed fillers.
  const out: string[] = []
  let i = 0
  while (i < toks.length) {
    if (!remove.has(i)) {
      out.push(toks[i]!.raw)
      i++
      continue
    }
    // Consume consecutive fillers separated only by spaces/commas/ellipses
    const start = i
    while (i < toks.length) {
      if (remove.has(i)) { i++; continue }
      if (toks[i]!.kind === "sep" && /^[\s,;…—.-]*$/.test(toks[i]!.raw) && i + 1 < toks.length && remove.has(i + 1)) {
        i++
        continue
      }
      break
    }
    const prev = out.length ? out[out.length - 1]! : ""
    const next = i < toks.length && toks[i]!.kind === "sep" ? toks[i]!.raw : ""
    const atStart = start === 0 || (out.length === 1 && !/\S/.test(prev)) || /[.!?\n]\s*$/.test(prev)
    const beforeEndPunct = /^\s*[.!?;:]/.test(next)

    if (atStart) {
      // Drop leading comma / ellipsis / dash right after the removed filler
      if (i < toks.length && toks[i]!.kind === "sep") {
        const cleaned = next.replace(/^[\s,;—-]+|^\s*\.{3}\s*/g, "")
        if (cleaned) out.push(cleaned)
        i++
      }
    } else if (beforeEndPunct) {
      // Drop stray comma before a removed trailing filler (e.g. "fix it, uh." -> "fix it.")
      if (out.length) out[out.length - 1] = prev.replace(/,\s*$/, "")
    } else {
      // Filler in the middle of a sentence
      const prevHasComma = /,\s*$/.test(prev)
      const nextHasComma = /^\s*,/.test(next)
      if (prevHasComma && nextHasComma) {
        // Collapse ", um," -> ","
        if (i < toks.length && toks[i]!.kind === "sep") {
          const rest = next.replace(/^\s*,\s*/, " ")
          out[out.length - 1] = prev.replace(/,\s*$/, ",")
          out.push(rest)
          i++
        }
      } else if (prevHasComma && !nextHasComma) {
        // "so, um we" -> "so, we"
        if (i < toks.length && toks[i]!.kind === "sep") {
          out.push(next.replace(/^\s+/, " "))
          i++
        }
      } else if (!prevHasComma && nextHasComma) {
        // "so um, we" -> "so, we" (strip trailing space before next comma)
        if (out.length) out[out.length - 1] = prev.replace(/\s+$/, "")
      } else {
        // Space on both sides -> collapse to one space
        if (i < toks.length && toks[i]!.kind === "sep") {
          if (out.length && /\s$/.test(out[out.length - 1]!)) {
            const rest = next.replace(/^\s+/, "")
            if (rest) out.push(rest)
            i++
          }
        }
      }
    }
  }
  return out.join("")
}

// --- Vocabulary replacement ---

const CONTRACTIONS = new Set(["it's", "that's", "what's", "who's", "there's", "here's", "let's", "he's", "she's", "where's", "when's", "how's", "it’s", "that’s", "what’s", "who’s", "there’s", "here’s", "let’s", "he’s", "she’s"])

type PhraseRule = { tokens: string[]; word: string; explicit: boolean }
type NearTarget = { word: string; compact: string; phonetic: string }

function compileRules(words: Word[]) {
  const phrases: PhraseRule[] = []
  const single = new Map<string, { word: string; explicit: boolean }>()
  const near: NearTarget[] = []
  const seenPhrase = new Set<string>()
  const seenNear = new Set<string>()

  const addPhrase = (raw: string, word: string, explicit: boolean) => {
    const f = fold(raw)
    if (!f) return
    const tokens = f.split(/[\s-]+/).filter(Boolean)
    if (!tokens.length) return
    if (tokens.length === 1) {
      const k = tokens[0]!
      const prev = single.get(k)
      // Explicit "heard" or earlier entry wins over non-explicit
      if (!prev || (!prev.explicit && explicit)) single.set(k, { word, explicit })
    } else {
      const key = tokens.join(" ")
      if (!seenPhrase.has(key)) {
        seenPhrase.add(key)
        phrases.push({ tokens, word, explicit })
      }
    }
  }

  for (const entry of words) {
    const word = entry.word?.trim()
    if (!word || looksSecret(word)) continue
    const explicit = (entry.heard?.length ?? 0) > 0
    // Explicit "heard as" entries always apply
    for (const h of entry.heard ?? []) {
      const ht = h.trim()
      if (!ht || looksSecret(ht)) continue
      addPhrase(ht, word, true)
      // Also allow joined form of multi-word heard entry if distinctive
      const c = compact(ht)
      if (ht.includes(" ") && c.length >= 6 && !isCommonWord(c)) addPhrase(c, word, true)
    }
    // Canonical word itself: normalize capitalization/accents if distinctive or explicit
    const wf = fold(word)
    const wc = compact(word)
    if (explicit || isDistinctive(word)) {
      addPhrase(word, word, explicit)
      // CamelCase split (e.g. "TerraScale" -> "terra scale") and space-joined (e.g. "Open Tofu" -> "opentofu")
      const split = splitName(word)
      if (split.length >= 2) {
        const joined = split.join("")
        if (joined.length >= 6 && !isCommonWord(joined)) addPhrase(joined, word, false)
        // Only auto-split if not purely ordinary same-language words unless explicit or CamelCase
        if (/[a-z][A-Z]/.test(word)) {
          const key = split.join(" ")
          if (!seenPhrase.has(key)) {
            seenPhrase.add(key)
            phrases.push({ tokens: split, word, explicit: false })
          }
        }
      }
    }
    // Careful near-match target: distinctive name with >= 6 letters, not a common word
    if (wc.length >= 6 && !isCommonWord(word) && !isCommonWord(wc) && !seenNear.has(wc)) {
      // For multi-word targets, near-match only if it's CamelCase or single-token or explicit
      if (!wf.includes(" ") || explicit) {
        seenNear.add(wc)
        near.push({ word, compact: wc, phonetic: phonetic(wc) })
      }
    }
  }

  // Longer multi-word phrases first so "terra scale" beats single words
  phrases.sort((a, b) => b.tokens.length - a.tokens.length || Number(b.explicit) - Number(a.explicit))
  return { phrases, single, near }
}

function nearMatch(inputFolded: string, inputRaw: string, targets: NearTarget[]): string | undefined {
  if (!targets.length) return
  if (inputRaw.includes("'") || inputRaw.includes("’")) return
  const c = compact(inputFolded)
  if (c.length < 6 || /^\d+$/.test(c)) return
  if (isCommonWord(inputFolded) || isCommonWord(c)) return
  const ph = phonetic(c)

  let best: NearTarget | undefined
  let bestDist = Infinity
  let tie = false

  for (const t of targets) {
    const maxLen = Math.max(c.length, t.compact.length)
    const minLen = Math.min(c.length, t.compact.length)
    if (maxLen - minLen > 2) continue
    const d = editDistance(c, t.compact)
    const maxAllowed = t.compact.length >= 9 ? 2 : 1
    if (d === 0 || d > maxAllowed) continue
    // Must share first letter OR have very close phonetic skeleton
    const sameStart = c[0] === t.compact[0]
    const phDist = editDistance(ph, t.phonetic)
    const sim = 1 - d / maxLen
    if (sim < 0.78) continue
    if (!sameStart && phDist > 1) continue
    if (d === 2 && phDist > 1) continue

    if (d < bestDist) {
      best = t
      bestDist = d
      tie = false
    } else if (d === bestDist) {
      tie = true
    }
  }
  return tie ? undefined : best?.word
}

function replaceWords(text: string, words: Word[]): string {
  if (!words.length || !text) return text
  const { phrases, single, near } = compileRules(words)
  const toks = tokenize(text)
  if (!toks.length) return text

  // Collect indices of word tokens for multi-word phrase matching
  const wordIdx: number[] = []
  for (let i = 0; i < toks.length; i++) if (toks[i]!.kind === "word") wordIdx.push(i)

  const out: string[] = []
  let wi = 0
  let ti = 0

  while (ti < toks.length) {
    const tok = toks[ti]!
    if (tok.kind === "sep") {
      out.push(tok.raw)
      ti++
      continue
    }

    // 1. Try multi-word phrase matches starting at word index `wi`
    let matchedPhrase: { len: number; word: string; suffix: string } | undefined
    for (const rule of phrases) {
      if (wi + rule.tokens.length > wordIdx.length) continue
      let ok = true
      let suffix = ""
      for (let k = 0; k < rule.tokens.length; k++) {
        const curIdx = wordIdx[wi + k]!
        if (k > 0) {
          // Separator between phrase tokens must only be spaces or a single hyphen (no sentence punctuation)
          const sepIdx = wordIdx[wi + k - 1]! + 1
          if (sepIdx !== curIdx - 1) { ok = false; break }
          const sep = toks[sepIdx]!.raw
          if (!/^(?:\s+|-)$/.test(sep)) { ok = false; break }
        }
        const wt = toks[curIdx]! as Extract<Tok, { kind: "word" }>
        if (wt.folded === rule.tokens[k]) continue
        if (k === rule.tokens.length - 1 && !CONTRACTIONS.has(wt.folded)) {
          const poss = wt.raw.match(/^(.+?)(['’]s)$/i)
          if (poss && fold(poss[1]!) === rule.tokens[k]) {
            suffix = poss[2]!
            continue
          }
        }
        ok = false
        break
      }
      if (ok) {
        matchedPhrase = { len: rule.tokens.length, word: rule.word, suffix }
        break
      }
    }

    if (matchedPhrase) {
      out.push(matchedPhrase.word + matchedPhrase.suffix)
      const endTi = wordIdx[wi + matchedPhrase.len - 1]!
      wi += matchedPhrase.len
      ti = endTi + 1
      continue
    }

    // 2. Try 2-word joined near-match for distinctive >= 7 letter names (e.g. "tera scale" -> "TerraScale")
    if (wi + 1 < wordIdx.length && near.length) {
      const nextIdx = wordIdx[wi + 1]!
      const sepIdx = ti + 1
      if (sepIdx === nextIdx - 1 && /^\s+$/.test(toks[sepIdx]!.raw)) {
        const w1 = tok
        const w2 = toks[nextIdx]! as Extract<Tok, { kind: "word" }>
        const joined = `${w1.folded}${w2.folded}`
        if (joined.length >= 7 && (!isCommonWord(w1.folded) || !isCommonWord(w2.folded))) {
          const hit = nearMatch(joined, joined, near)
          if (hit && editDistance(joined, compact(hit)) <= 1) {
            out.push(hit)
            wi += 2
            ti = nextIdx + 1
            continue
          }
        }
      }
    }

    // 3. Try single-word exact / possessive match
    let replaced: string | undefined
    const exact = single.get(tok.folded)
    if (exact) {
      replaced = exact.word
    } else if (!CONTRACTIONS.has(tok.folded)) {
      const poss = tok.raw.match(/^(.+?)(['’]s)$/i)
      if (poss) {
        const baseFold = fold(poss[1]!)
        const hit = single.get(baseFold)
        if (hit) replaced = hit.word + poss[2]!
        else {
          const nm = nearMatch(baseFold, poss[1]!, near)
          if (nm) replaced = nm + poss[2]!
        }
      }
    }

    // 4. Careful single-word near-match (only distinctive names >= 6 letters, never common EN/PT words)
    if (!replaced) {
      replaced = nearMatch(tok.folded, tok.raw, near)
    }

    out.push(replaced ?? tok.raw)
    wi++
    ti++
  }

  return out.join("")
}

// --- Protection of file names, links, paths and code ---

const MASK_OPEN = "\uE100"
const MASK_CLOSE = "\uE101"
const FILE_EXT = "ts|tsx|js|jsx|mjs|cjs|mts|cts|json|jsonc|jsonl|yaml|yml|toml|ini|cfg|conf|env|lock|md|mdx|txt|csv|tsv|xml|html|htm|css|scss|sass|less|svg|ico|png|jpg|jpeg|gif|webp|avif|heic|bmp|pdf|doc|docx|xls|xlsx|ppt|pptx|wav|mp3|ogg|opus|flac|m4a|aac|mp4|webm|mov|mkv|avi|zip|tar|gz|tgz|bz2|xz|7z|rar|sh|bash|zsh|fish|ps1|bat|cmd|py|rb|go|rs|java|kt|kts|swift|dart|c|h|cc|cpp|hpp|cs|php|lua|sql|db|sqlite|wasm|proto|graphql|gql|tf|tfvars|hcl|vue|svelte|astro|blood|ex|exs|erl|clj|scala|zig|nim|jl|dockerfile|makefile|gitignore|log|bak|tmp|pem|crt|key|pub|diff|patch|map"

const PROTECTED_RE = new RegExp(
  [
    // Fenced or inline code
    "```[\\s\\S]*?```",
    "`[^`\\n]+`",
    // Full URLs and www links
    "\\b(?:https?|ftp|ssh|ws|wss):\\/\\/[^\\s<>()[\\]\"'`]+",
    "\\bwww\\.[^\\s<>()[\\]\"'`]+",
    // Git SSH URLs and email addresses
    "\\b[\\w.+-]+@[\\w-]+(?:\\.[\\w-]+)+(?::[\\w./-]+)?",
    // Rooted, relative, or multi-segment file paths
    "(?:(?<=^|[\\s([{\"'`]))(?:\\.{1,2}|~)?\\/[\\w./-]+",
    "\\b[\\w.-]+(?:\\/[\\w.-]+){2,}",
    `\\b[\\w.-]+\\/[\\w.-]+\\.(?:${FILE_EXT})\\b`,
    // Dotfiles and file names with common extensions
    "(?:(?<=^|[\\s([{\"'`]))\\.[a-z][a-z0-9._-]*\\b",
    `\\b[\\w-]+(?:\\.[\\w-]+)*\\.(?:${FILE_EXT})\\b`,
    // Function calls, snake_case identifiers, dotted code chains, and CLI flags
    "\\b[A-Za-z_$][\\w$]*(?:\\.[A-Za-z_$][\\w$]*)*\\([^)\\n]*\\)",
    "\\b[A-Za-z_]\\w*_\\w+\\b",
    "\\b[a-z_][\\w$]*\\.[a-z_][\\w$]*\\.[A-Za-z_][\\w$]*\\b",
    "(?:(?<=^|[\\s([{\"'`]))--[a-z][a-z0-9-]*\\b",
  ].join("|"),
  "gi",
)

function encodeMaskIndex(n: number): string {
  const hex = n.toString(16)
  let out = MASK_OPEN
  for (let i = 0; i < hex.length; i++) out += String.fromCharCode(0xE110 + parseInt(hex[i]!, 16))
  return out + MASK_CLOSE
}

function decodeMaskIndex(encoded: string): number {
  let n = 0
  for (let i = 0; i < encoded.length; i++) n = n * 16 + (encoded.charCodeAt(i) - 0xE110)
  return n
}

function splitTrailingPunct(raw: string): [string, string] {
  if (raw.startsWith("`")) return [raw, ""]
  let core = raw
  let trail = ""
  while (core.length > 1) {
    const last = core[core.length - 1]!
    if (last === "." || last === "," || last === ";" || last === ":" || last === "!" || last === "?") {
      trail = last + trail
      core = core.slice(0, -1)
    } else if (last === ")" && !core.includes("(")) {
      trail = last + trail
      core = core.slice(0, -1)
    } else {
      break
    }
  }
  return [core, trail]
}

function maskProtected(text: string, saved: string[]): string {
  if (!text || text.includes(MASK_OPEN)) return text
  return text.replace(PROTECTED_RE, match => {
    const [core, trail] = splitTrailingPunct(match)
    if (!core) return match
    // Avoid swallowing mashed sentences like "Done.Go" or "Ready.Less" (TitleCase after a period) as filenames.
    if (!/[/:`@(_]/.test(core) && !core.startsWith(".") && !core.startsWith("--")) {
      const dot = core.lastIndexOf(".")
      if (dot > 0 && /^[A-Z][a-z]+$/.test(core.slice(dot + 1))) return match
    }
    const idx = saved.length
    saved.push(core)
    return encodeMaskIndex(idx) + trail
  })
}

function unmaskProtected(text: string, saved: string[]): string {
  if (!saved.length || !text.includes(MASK_OPEN)) return text
  return text.replace(/\uE100([\uE110-\uE11F]+)\uE101/g, (m, digits: string) => {
    const idx = decodeMaskIndex(digits)
    return idx >= 0 && idx < saved.length ? saved[idx]! : m
  })
}

// --- Punctuation, spaces and capitalization tidying ---

function tidy(text: string, words: Word[]): string {
  let s = text
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .trim()
  if (!s) return ""

  // Preserve intentional "..." ellipses with a placeholder while collapsing accidental double punctuation
  const ELLIPSIS = "\uE000"
  s = s.replace(/\.{3,}/g, ELLIPSIS)
  // Remove spaces before punctuation and ellipses
  s = s.replace(/ +([,.;:!?\uE000])/g, "$1")
  // Collapse double / mixed punctuation
  s = s.replace(/,{2,}/g, ",")
  s = s.replace(/\.{2,}/g, ".")
  s = s.replace(/!{2,}/g, "!")
  s = s.replace(/\?{2,}/g, "?")
  s = s.replace(/,\s*([.!?;:])/g, "$1")
  s = s.replace(/([.!?])\s*,/g, "$1")
  // Leading stray punctuation
  s = s.replace(/^[,;:]+\s*/, "")
  // Ensure single space after comma/semicolon/sentence punctuation when followed by a letter or masked token
  s = s.replace(/([,;:!?])([\p{L}\uE100])/gu, "$1 $2")
  s = s.replace(/([a-zà-ÿ0-9\uE101])\.([\p{Lu}])/gu, "$1. $2")
  s = s.replaceAll(ELLIPSIS, "...")
  s = s.replace(/[ \t]{2,}/g, " ").trim()
  if (!s) return ""

  // Vocabulary words whose canonical spelling intentionally starts lowercase (e.g. "iPhone", "eBay", "macOS")
  const keepLower = new Set(words.map(w => w.word.trim()).filter(w => /^[a-z]/.test(w) && /[A-Z]/.test(w)))

  // Capitalize first letter of text and after sentence-ending punctuation (. ! ? or newline)
  s = s.replace(/(^|(?:[.!?]|\n)\s+)([\p{L}][\p{L}\p{N}_'-]*)/gu, (m, pre: string, word: string) => {
    if (keepLower.has(word)) return m
    // Don't touch URLs or camelCase code identifiers
    if (/^(?:https?|ftp|ssh|git|www)$/i.test(word) || /^[a-z]+[A-Z]/.test(word)) return m
    const first = word[0]!
    const upper = first.toLocaleUpperCase()
    return first === upper ? m : pre + upper + word.slice(1)
  })

  return s
}

/** Applies fixed deterministic rules to dictated parts: fillers out, vocabulary replacements, tidied spaces/punctuation/capitals. */
export function right(parts: Part[], words: Word[]): string {
  if (!Array.isArray(parts) || !parts.length) return ""
  const saved: string[] = []
  const cleanedParts: string[] = []
  for (const part of parts) {
    if (!part || typeof part.text !== "string") continue
    const masked = maskProtected(part.text, saved)
    const stripped = stripFillers(masked, part.lang).trim()
    if (stripped) cleanedParts.push(stripped)
  }
  if (!cleanedParts.length) return ""
  const joined = cleanedParts.join(" ")
  const replaced = replaceWords(joined, words)
  return unmaskProtected(tidy(replaced, words), saved)
}

// --- One-tap word-list offer ---

function extractWords(text: string): string[] {
  return (text.match(WORD_RE) ?? []).filter(Boolean)
}

function isNumericToken(s: string): boolean {
  return /^[\d.,:_/-]+$/.test(s)
}

/**
 * When a person changed 1 to 3 words by hand into something that sounds or is spelled alike and is not known yet,
 * returns `{ heard, word }` to offer adding to the word list; otherwise `undefined`.
 */
export function offer(dictated: string, edited: string, words: Word[]): { heard: string; word: string } | undefined {
  if (!dictated || !edited) return
  if (looksSecret(dictated) || looksSecret(edited)) return

  const a = extractWords(dictated)
  const b = extractWords(edited)
  if (!a.length || !b.length) return

  // Longest common exact prefix & suffix
  let pre = 0
  while (pre < a.length && pre < b.length && a[pre] === b[pre]) pre++
  let suf = 0
  while (suf < a.length - pre && suf < b.length - pre && a[a.length - 1 - suf] === b[b.length - 1 - suf]) suf++

  const heardToks = a.slice(pre, a.length - suf)
  const wordToks = b.slice(pre, b.length - suf)
  // Must be a 1..3 word replacement on both sides
  if (heardToks.length < 1 || heardToks.length > 3 || wordToks.length < 1 || wordToks.length > 3) return

  // Guard against two separate edits far apart hiding an unchanged middle word
  if (heardToks.length === 3 && wordToks.length === 3 && heardToks[1] === wordToks[1]) return

  const heard = heardToks.join(" ").trim()
  const word = wordToks.join(" ").trim()
  if (!heard || !word || heard === word) return
  if (heard.length < 2 || word.length < 2 || heard.length > 60 || word.length > 60) return
  if (looksSecret(heard) || looksSecret(word)) return
  if (heardToks.every(isNumericToken) || wordToks.every(isNumericToken)) return

  // Reject if already known in `words`
  const wf = fold(word)
  const hf = fold(heard)
  for (const w of words) {
    if (fold(w.word) !== wf) continue
    if (w.word === word && wf === hf) return
    if (w.heard.some(h => fold(h) === hf)) return
  }

  // Reject plain typing mistakes / capitalization / inflection tweaks of ordinary common words
  const hasDistinctiveCasing = /[a-z][A-Z]/.test(word) || /[A-Z]{2,}[a-z]/.test(word) || (/^[A-Z]{2,6}$/.test(word) && !COMMON.has(wf))
  if (!hasDistinctiveCasing && wordToks.every(t => isCommonWord(t))) {
    // Allow only if capitalized proper-name-like (not at sentence start!) AND not a common word — which `every(isCommonWord)` already excluded.
    return
  }

  // Must sound or be spelled alike
  const hc = compact(heard)
  const wc = compact(word)
  if (!hc || !wc) return
  if (hc === wc) {
    // Same letters: only offer if casing/spacing/accents changed into a distinctive form (e.g. "terra scale" -> "TerraScale")
    if (heardToks.length !== wordToks.length || hasDistinctiveCasing || !isCommonWord(word)) return { heard, word }
    return
  }

  const maxLen = Math.max(hc.length, wc.length)
  const spellDist = editDistance(hc, wc)
  const spellSim = 1 - spellDist / maxLen

  const hp = phonetic(heard)
  const wp = phonetic(word)
  const maxPh = Math.max(hp.length, wp.length, 1)
  const phDist = editDistance(hp, wp)
  const phSim = 1 - phDist / maxPh

  const alike = spellSim >= 0.5 || phSim >= 0.6 || (spellSim >= 0.42 && phSim >= 0.5)
  if (!alike) return

  return { heard, word }
}
