/**
 * Catalogue for 48 subjects, 12 acts, 6 grounds, 4 states:
 *   - plain meaning, when to use, when not to, EN/PT/DE near words
 *   - honest avoided-pair list
 *   - compact Leader prompt (< 3,000 chars)
 *   - validateSigilChoice() and multilingual chooseFor(title, goal) fallback (returns "none" rather than guessing wrong)
 */
import {
  ACT_IDS,
  GROUND_IDS,
  STATE_IDS,
  SUBJECT_IDS,
  type ActId,
  type GroundId,
  type QuestState,
  type SubjectId,
} from "./quest.ts"
import { LEADER_SUBJECTS_B, SUBJECT_CATALOGUE_B } from "./subjects-b.ts"
import { ACT_CATALOGUE_B, AVOIDED_PAIRS_B, LEADER_ACTS_B } from "./acts-b.ts"

export interface PieceEntry<T extends string> {
  name: T
  meaning: string
  useWhen: string
  avoidWhen: string
  /** Plain near-words & short phrases in English, Portuguese, and German. */
  near: readonly string[]
}

export const SUBJECT_CATALOGUE: Record<SubjectId, PieceEntry<SubjectId>> = {
  // ── 16 Core Subjects ───────────────────────────────────────────────────────
  map: {
    name: "map",
    meaning: "A folded war-atlas for the Blood Atlas, page navigation, layout, and routes.",
    useWhen: "The quest shapes the Blood Atlas, start page, board layout, or overall navigation.",
    avoidWhen: "The quest is about one phone control (use slate) or a single text label (use scroll).",
    near: ["atlas", "blood atlas", "board", "layout", "navigation", "start page", "quest ui", "mapa", "navegacao", "pagina inicial", "karte", "startseite", "ubersicht"],
  },
  voice: {
    name: "voice",
    meaning: "A forged war-horn with sound waves for speech-to-text, dictation, microphones, and voice.",
    useWhen: "The quest touches speech-to-text, STT proxy, microphones, dictation, or voice input.",
    avoidWhen: "The quest is about silent push alerts (use bell) or short UI click tones (use chime).",
    near: ["speech", "speech to text", "stt", "dictate", "dictation", "microphone", "audio", "voz", "fala", "ditado", "microfone", "sprache", "diktat", "mikrofon", "stimme"],
  },
  key: {
    name: "key",
    meaning: "A gothic skeleton blood-key for login, API keys, tokens, secrets, and access permissions.",
    useWhen: "The quest changes sign-in, credentials, tokens, permissions, or unlocking access.",
    avoidWhen: "The quest is about private storage/encryption (use lock) or resetting the God (use crown).",
    near: ["auth", "login", "sign in", "secret", "token", "api key", "password", "access", "chave", "senha", "acesso", "login", "schlussel", "zugang", "passwort", "anmeldung"],
  },
  lens: {
    name: "lens",
    meaning: "A forged blood-glass oculus loupe for search, inspection, diagnostics, and debugging.",
    useWhen: "The quest builds search, inspection tools, debugging views, or diagnostic queries.",
    avoidWhen: "The quest is about reviewing quest history archives (use chronicle) or visual media (use eye).",
    near: ["search", "find", "inspect", "debug", "query", "diagnostic", "magnifier", "busca", "pesquisa", "procurar", "inspecionar", "suche", "suchen", "lupe", "prufen"],
  },
  scroll: {
    name: "scroll",
    meaning: "A wax-bound forged decree for text, prompts, wording, renaming, and copy.",
    useWhen: "The quest renames labels, shrinks prompts, edits copy, or formats text reports.",
    avoidWhen: "The quest is a checklist/to-do list (use tally) or long documentation (use book).",
    near: ["prompt", "rename", "wording", "copy", "text", "label", "report", "pergaminho", "texto", "renomear", "relatorio", "schriftrolle", "umbenennen", "bericht", "wortlaut"],
  },
  gate: {
    name: "gate",
    meaning: "Spiked gothic iron pillars and arch for portals, proxies, external links, and boundaries.",
    useWhen: "The quest removes external links, routes requests across a boundary, or redirects traffic.",
    avoidWhen: "The quest is an inbox for waiting questions (use tray) or an API bridge (use bridge).",
    near: ["link", "links", "redirect", "proxy", "portal", "external", "t3 code", "share into", "portao", "redirecionar", "atalho", "tor", "weiterleiten", "grenze", "schnittstelle"],
  },
  bell: {
    name: "bell",
    meaning: "A heavy horned war-bell for push notifications, alerts, reminders, and owner wake-ups.",
    useWhen: "The quest delivers push alerts, filters noisy notifications, or tunes urgency pings.",
    avoidWhen: "The quest is about voice dictation (use voice) or UI feedback tones (use chime).",
    near: ["notify", "notification", "notifications", "web push", "alert", "ping", "alarm", "sino", "notificacao", "notificacoes", "alerta", "glocke", "benachrichtigung", "benachrichtigungen", "alarm"],
  },
  mirror: {
    name: "mirror",
    meaning: "A horned obsidian scrying blood-glass for live state truth, diffs, sync, and page fidelity.",
    useWhen: "The quest guarantees nothing on the page is untrue, nothing is cut off, or diffs match reality.",
    avoidWhen: "The quest is about images/drawing (use canvas) or past history (use chronicle).",
    near: ["untrue", "truth", "cut off", "diff", "sync", "live state", "nothing gets lost", "espelho", "verdade", "sincronizar", "cortado", "spiegel", "wahrheit", "abgeschnitten", "abgleich"],
  },
  crown: {
    name: "crown",
    meaning: "A three-spire iron sovereign crown for the God, Leaders, authority, and resetting the God.",
    useWhen: "The quest changes the God itself, resets the God, or shapes Leader authority.",
    avoidWhen: "The quest is about a model picker control (use dial) or repo logos (use banner).",
    near: ["god", "gods", "reset god", "start fresh", "leader", "sovereign", "coroa", "deus", "deuses", "reiniciar", "lider", "krone", "gott", "gotter", "zurucksetzen"],
  },
  anvil: {
    name: "anvil",
    meaning: "A horned ritual forge-anvil for the core engine, builds, deploys, and live self-healing.",
    useWhen: "The quest improves the quest engine, going live safely, deploy rollbacks, or build pipelines.",
    avoidWhen: "The quest is about individual server host stats (use server) or test runners (use crucible).",
    near: ["engine", "goes live", "going live", "deploy", "self", "looks after itself", "bigorna", "motor", "publicar", "implantar", "amboss", "antrieb", "ausliefern", "livebetrieb"],
  },
  slate: {
    name: "slate",
    meaning: "A forged obsidian handheld scrying-slate for phones, mobile screens, touch, and buttons.",
    useWhen: "The quest targets mobile ergonomics, phone tests, viewport fit, Safari iOS, or touch buttons.",
    avoidWhen: "The quest reshapes the whole desktop Blood Atlas (use map).",
    near: ["phone", "mobile", "touch", "ios", "safari", "viewport", "button", "celular", "telefone", "movel", "tela", "botao", "handy", "mobil", "telefon", "bildschirm"],
  },
  eye: {
    name: "eye",
    meaning: "A razor winged heraldic eye for visibility, watching live work, and visual inspection.",
    useWhen: "The quest makes hidden work visible inside Ichor or improves visual clarity at a glance.",
    avoidWhen: "The quest is about drawing on images/videos (use canvas/film) or avatars (use mask).",
    near: ["visible", "visibility", "show everything", "glance", "watch", "visual", "olho", "mostrar", "visivel", "auge", "sichtbar", "zeigen", "ansicht"],
  },
  chain: {
    name: "chain",
    meaning: "Two heavy beveled shackle-links for quest ordering, dependencies, queues, and early merging.",
    useWhen: "The quest governs waiting order, branch dependencies, early merging, or overlapping files.",
    avoidWhen: "The quest is about single-quest retry rounds (use wheel).",
    near: ["wait for", "order", "dependency", "merge", "merging", "early merging", "overlap", "queue", "corrente", "ordem", "dependencia", "fila", "kette", "reihenfolge", "warteschlange", "zusammenfuhren"],
  },
  vault: {
    name: "vault",
    meaning: "A bound iron reliquary coffer for folders, git directories, storage, and persistence.",
    useWhen: "The quest creates or cleans folders, git storage, backups, or disk persistence.",
    avoidWhen: "The quest is about secrets/login keys (use key) or repository logos (use banner).",
    near: ["folder", "folders", "git folder", "directory", "storage", "backup", "save", "cofre", "pasta", "pastas", "armazenamento", "tresor", "ordner", "speicher", "verzeichnis"],
  },
  hourglass: {
    name: "hourglass",
    meaning: "A spiked iron sandglass for ETAs, schedules, timeouts, delays, and waiting durations.",
    useWhen: "The quest computes ETAs, tunes timeouts, schedules routines, or tracks elapsed time.",
    avoidWhen: "The quest is about making checks/trials faster (use blade/crucible + surge).",
    near: ["eta", "time", "timeout", "schedule", "routine", "duration", "ampulheta", "tempo", "prazo", "rotina", "sanduhr", "zeit", "frist", "zeitplan"],
  },
  blade: {
    name: "blade",
    meaning: "A forged double-edged trial sword for the Judge, helper checks, unit tests, and quality gates.",
    useWhen: "The quest improves the Judge, helper checks, automated tests, or strict pass/fail gates.",
    avoidWhen: "The quest is about empirical proof artifacts (use seal) or parallel sandboxes (use crucible).",
    near: ["judge", "helper check", "helper checks", "check", "checks", "test", "tests", "lamina", "espada", "juiz", "teste", "verificacao", "klinge", "richter", "prufung"],
  },

  // ── 13 Real-Quest Subjects ─────────────────────────────────────────────────
  server: {
    name: "server",
    meaning: "A three-tier armored monolith rack for servers, fleet nodes, CPU cores, and memory state.",
    useWhen: "The quest reports or manages server hosts, agents per server, cores, or free RAM.",
    avoidWhen: "The quest is about the software quest engine logic (use anvil).",
    near: ["server", "servers", "per server", "cores", "memory", "ram", "host", "node", "fleet", "servidor", "servidores", "memoria", "rechner", "knoten", "speicherplatz"],
  },
  mask: {
    name: "mask",
    meaning: "A forged gothic iron visor-mask for avatars, blood sigil portraits, and persona icons.",
    useWhen: "The quest creates, replaces, or styles avatars, portraits, or persona sigils.",
    avoidWhen: "The quest is about repository/workspace logos (use banner).",
    near: ["avatar", "avatars", "sigil", "sigils", "portrait", "persona", "mascara", "retrato", "maske", "profilbild"],
  },
  chronicle: {
    name: "chronicle",
    meaning: "Stepped triple forged annals for quest history, retrospectives, and learning from past runs.",
    useWhen: "The quest reviews quest history, mines past findings, or automates historical retrospectives.",
    avoidWhen: "The quest is a live to-do list (use tally) or documentation book (use book).",
    near: ["history", "own history", "retrospective", "changelog", "past", "archive", "cronica", "historico", "historia", "chronik", "verlauf", "ruckblick"],
  },
  banner: {
    name: "banner",
    meaning: "A swallowtail heraldic war-standard for repository logos, workspace icons, and brand marks.",
    useWhen: "The quest finds, displays, or styles repository logos, favicons, or workspace emblems.",
    avoidWhen: "The quest is about person/Leader avatars (use mask).",
    near: ["logo", "logos", "favicon", "brand", "emblem", "repo icon", "estandarte", "bandeira", "marca", "wappen", "fahne", "markenzeichen"],
  },
  wheel: {
    name: "wheel",
    meaning: "An eight-tooth forged iron gear-wheel for retry rounds, continuous loops, and iteration cycles.",
    useWhen: "The quest governs Judge rounds, retry cycles, or keeping an improving quest moving.",
    avoidWhen: "The quest is about dependencies between separate quests (use chain).",
    near: ["round", "rounds", "every round", "retry", "loop", "cycle", "iteration", "roda", "rodada", "rodadas", "ciclo", "rad", "runde", "runden", "schleife"],
  },
  quill: {
    name: "quill",
    meaning: "A razor forged steel-feather quill for questions, writing wishes, and agent-to-owner queries.",
    useWhen: "The quest routes questions from agents, improves composing wishes, or captures answers.",
    avoidWhen: "The quest is the unified waiting inbox itself (use tray) or chat replies (use thread).",
    near: ["question", "questions", "ask", "wish", "compose", "write", "pena", "pergunta", "perguntas", "escrever", "feder", "frage", "fragen", "schreiben"],
  },
  tray: {
    name: "tray",
    meaning: "A heavy beveled iron inbox-basin for an inbox holding everything waiting for the owner.",
    useWhen: "The quest builds or refines the owner's inbox, waiting triage queue, or incoming items.",
    avoidWhen: "The quest is about external links or proxies (use gate).",
    near: ["inbox", "waiting", "triage", "incoming", "answer all", "caixa de entrada", "bandeja", "posteingang", "eingang"],
  },
  canvas: {
    name: "canvas",
    meaning: "A framed forged easel-plate with brush-slash for pictures, image viewing, and drawing on media.",
    useWhen: "The quest handles images, pictures, annotating, or drawing on pictures and videos.",
    avoidWhen: "The quest is purely about video playback streams (use film) or avatars (use mask).",
    near: ["picture", "pictures", "image", "images", "drawing", "draw", "annotate", "media", "tela", "imagem", "imagens", "desenhar", "desenho", "bild", "bilder", "zeichnen", "leinwand"],
  },
  thread: {
    name: "thread",
    meaning: "Twin offset angular speech-shards for chat messages, replies, copying, and unread conversation state.",
    useWhen: "The quest improves chat UX: reply, copy, urgent Gods first, or unread since last visit.",
    avoidWhen: "The quest renames the Chats tab itself (use scroll) or builds a single waiting inbox (use tray).",
    near: ["reply", "copy", "unread", "last visit", "chat", "chats", "message", "messages", "conversa", "mensagem", "responder", "copiar", "nachricht", "antworten", "ungelesen"],
  },
  dial: {
    name: "dial",
    meaning: "A notched forged selector-wheel for model pickers, settings dials, and configuration selectors.",
    useWhen: "The quest adds or improves a model selector, strength dial, or option picker.",
    avoidWhen: "The quest resets the God (use crown) or changes theme colors (use prism).",
    near: ["model selector", "models from a list", "choose models", "selector", "picker", "settings", "dial", "seletor", "modelo", "modelos", "configuracao", "regler", "auswahl", "modell", "einstellung"],
  },
  crucible: {
    name: "crucible",
    meaning: "A heavy twin-horned smelting cauldron for parallel trials, isolated sandboxes, and CI runs.",
    useWhen: "The quest speeds up or isolates trials (`deploy/trial.ts`), sandboxes, or test workspaces.",
    avoidWhen: "The quest is about small inline helper checks (use blade).",
    near: ["trial", "trials", "quicker trials", "sandbox", "parallel", "isolated", "cadinho", "ensaio", "probelauf", "schmelztiegel", "testlauf"],
  },
  tally: {
    name: "tally",
    meaning: "A carved iron oath-tablet with notched bars for to-do lists, task checklists, and tracking steps.",
    useWhen: "The quest creates or refines a to-do list, task tracker, or checklist system.",
    avoidWhen: "The quest is about prose prompts or renaming words (use scroll).",
    near: ["to-do", "todo", "to do", "task system", "tasks", "checklist", "lista de tarefas", "tarefas", "aufgaben", "aufgabenliste", "checkliste"],
  },
  seal: {
    name: "seal",
    meaning: "A forged octagonal signet stamp with twin tails for empirical proof of work and verification seals.",
    useWhen: "The quest enforces proof of work, empirical evidence, signatures, or attestation.",
    avoidWhen: "The quest is about unit test runtime speed (use blade).",
    near: ["proof of work", "proof", "empirical", "evidence", "attestation", "signature", "selo", "prova", "evidencia", "siegel", "nachweis", "beweis"],
  },

  // ── 19 Additional Subjects (48 total across all 15 fields) ─────────────────
  grid: {
    name: "grid",
    meaning: "Four chamfered steel tiles for dashboards, tables, galleries, and multi-column layouts.",
    useWhen: "The quest builds or fixes grids, tables, card galleries, or column alignment.",
    avoidWhen: "The quest is the radial Blood Atlas graph (use map).",
    near: ["grid", "table", "dashboard", "columns", "gallery", "grade", "tabela", "painel", "raster", "tabelle"],
  },
  window: {
    name: "window",
    meaning: "A forged split browser pane for desktop web pages, modals, dialogs, and overlays.",
    useWhen: "The quest changes desktop page frames, modals, popovers, or browser tabs.",
    avoidWhen: "The quest is specifically about mobile phones (use slate).",
    near: ["window", "modal", "dialog", "browser", "overlay", "page", "janela", "pagina", "fenster", "dialogfeld"],
  },
  book: {
    name: "book",
    meaning: "A clasped iron codex for documentation, guides, handbooks, and reference manuals.",
    useWhen: "The quest writes or organizes docs, README guides, onboarding manuals, or specs.",
    avoidWhen: "The quest is a short prompt or label rename (use scroll).",
    near: ["docs", "documentation", "guide", "manual", "readme", "handbook", "livro", "guia", "documentacao", "buch", "anleitung", "handbuch"],
  },
  tag: {
    name: "tag",
    meaning: "A pierced angled shipping-plate for tags, categories, release versions, and metadata.",
    useWhen: "The quest adds tagging, version labels, release stamps, or metadata badges.",
    avoidWhen: "The quest renames main UI sections (use scroll).",
    near: ["tag", "tags", "category", "version", "release", "metadata", "etiqueta", "categoria", "versao", "schlagwort", "kategorie"],
  },
  chime: {
    name: "chime",
    meaning: "Three hanging forged iron tuning-bars for UI sound effects, feedback chimes, and haptics.",
    useWhen: "The quest adds or tunes game sound effects, clicks, chimes, or haptic feedback.",
    avoidWhen: "The quest is about speech-to-text (use voice) or push notifications (use bell).",
    near: ["effects", "sounds", "sound", "chime", "haptic", "feedback", "efeitos", "sons", "som", "klang", "effekte", "ton"],
  },
  prism: {
    name: "prism",
    meaning: "A faceted triangular crystal for themes, dark/light mode, color palettes, and contrast.",
    useWhen: "The quest changes dark/light themes, color tokens, contrast ratios, or visual palettes.",
    avoidWhen: "The quest is about drawing on user photos (use canvas).",
    near: ["theme", "dark mode", "light mode", "palette", "color", "contrast", "tema", "cor", "cores", "contraste", "farbschema", "kontrast"],
  },
  film: {
    name: "film",
    meaning: "A perforated iron cinema strip for video playback, recordings, replays, and motion.",
    useWhen: "The quest builds video players, screen recordings, replays, or animation timelines.",
    avoidWhen: "The quest is mainly static image drawing (use canvas).",
    near: ["video", "videos", "recording", "replay", "clip", "animation", "filme", "gravacao", "aufnahme", "wiedergabe"],
  },
  lock: {
    name: "lock",
    meaning: "A heavy gothic padlock for encryption, private rooms, guest blocks, and locked state.",
    useWhen: "The quest locks down private data, adds encryption, or restricts guest visibility.",
    avoidWhen: "The quest is about sign-in tokens or API keys (use key).",
    near: ["lock", "private", "privacy", "encrypt", "encryption", "guest", "cadeado", "privado", "criptografia", "schloss", "privat", "verschlusselung"],
  },
  wall: {
    name: "wall",
    meaning: "A crenellated citadel parapet for firewalls, sandboxes, rate limits, and hard boundaries.",
    useWhen: "The quest enforces rate limits, network walls, sandbox boundaries, or resource caps.",
    avoidWhen: "The quest is about routing external URLs (use gate).",
    near: ["firewall", "rate limit", "limit", "quota", "guardrail", "boundary", "muro", "parede", "limite", "mauer", "grenzwert", "schranke"],
  },
  beacon: {
    name: "beacon",
    meaning: "A flared watchtower brazier for health monitoring, uptime watches, and incident signals.",
    useWhen: "The quest monitors live health, detects outages, or surfaces incident status.",
    avoidWhen: "The quest is about user push notifications (use bell).",
    near: ["health", "uptime", "monitor", "status", "incident", "outage", "farol", "monitoramento", "saude", "leuchtfeuer", "uberwachung", "status"],
  },
  anchor: {
    name: "anchor",
    meaning: "A forged dreadnought anchor for rollbacks, pinned versions, and safe checkpoints.",
    useWhen: "The quest adds automatic rollback, version pinning, snapshots, or recovery checkpoints.",
    avoidWhen: "The quest is about general git folder storage (use vault).",
    near: ["rollback", "revert", "checkpoint", "pin", "snapshot", "stable", "ancora", "reverter", "estavel", "anker", "zuruckrollen", "sicherungspunkt"],
  },
  bolt: {
    name: "bolt",
    meaning: "A three-segment forged lightning shard for hotpaths, instant response, and raw speed.",
    useWhen: "The quest removes lag, cuts latency under 100 ms, or optimizes hot loops.",
    avoidWhen: "The quest speeds up a specific concrete subsystem (prefer that subsystem + surge).",
    near: ["instant", "latency", "hotpath", "fast", "performance", "raio", "instantaneo", "desempenho", "blitz", "leistung", "latenz"],
  },
  wing: {
    name: "wing",
    meaning: "A swept three-blade steel pinion for lightweight pages, fast boot, and lazy loading.",
    useWhen: "The quest trims bundle size, adds lazy loading, or speeds up cold start.",
    avoidWhen: "The quest is about raw compute throughput (use bolt).",
    near: ["lightweight", "lazy load", "startup", "boot", "bundle", "slim", "asa", "leve", "inicializacao", "flugel", "leicht", "startzeit"],
  },
  bridge: {
    name: "bridge",
    meaning: "An arched iron truss span for APIs, RPC tunnels, webhooks, and cross-service links.",
    useWhen: "The quest connects external APIs, webhooks, tunnels, or MCP server bridges.",
    avoidWhen: "The quest removes unwanted links from the UI (use gate + sever).",
    near: ["api", "webhook", "rpc", "tunnel", "mcp", "integration", "ponte", "integracao", "tunel", "brucke", "anbindung"],
  },
  dock: {
    name: "dock",
    meaning: "A fortified C-berth enclosing a hex slot for containers, worktrees, and dev environments.",
    useWhen: "The quest sets up containers, git worktrees, environment recipes, or local dev tooling.",
    avoidWhen: "The quest manages production server nodes (use server).",
    near: ["worktree", "container", "docker", "environment", "recipe", "dev setup", "doca", "ambiente", "container", "umgebung", "arbeitsbaum"],
  },
  scale: {
    name: "scale",
    meaning: "A forged balance beam with twin iron pans for fairness, comparisons, benchmarks, and trade-offs.",
    useWhen: "The quest compares options, balances fairness, or builds benchmark scorecards.",
    avoidWhen: "The quest is a strict pass/fail test (use blade).",
    near: ["fair", "compare", "benchmark", "balance", "ranking", "score", "balanca", "justo", "comparar", "waage", "vergleich", "fairness"],
  },
  hand: {
    name: "hand",
    meaning: "A geometric forged gauntlet palm for owner-required actions, approvals, and manual moves.",
    useWhen: "The quest shapes human-in-the-loop approvals, Go buttons, or one-tap owner controls.",
    avoidWhen: "The quest is a waiting inbox list (use tray).",
    near: ["approval", "approve", "manual", "one tap", "owner action", "go button", "mao", "aprovar", "manual", "hand", "freigabe", "bestatigen"],
  },
  coin: {
    name: "coin",
    meaning: "An octagonal forged medallion for billing, token costs, credits, pricing, and budgets.",
    useWhen: "The quest tracks API spend, credits, invoices, pricing, or cloud cost cleanup.",
    avoidWhen: "The quest is about CPU/RAM quotas (use server).",
    near: ["cost", "billing", "price", "pricing", "money", "credits", "budget", "spend", "moeda", "custo", "preco", "dinheiro", "munze", "kosten", "preis", "geld"],
  },
  heart: {
    name: "heart",
    meaning: "A sharp faceted gothic heart for vitality, personal health, habits, and human care.",
    useWhen: "The quest serves personal health, fitness, daily well-being, or core app vitality.",
    avoidWhen: "The quest is about server uptime monitoring (use beacon).",
    near: ["vitality", "fitness", "care", "wellness", "habit", "coracao", "saude", "bem-estar", "habito", "herz", "gesundheit", "pflege", "gewohnheit"],
  },
  ...SUBJECT_CATALOGUE_B,
}

export const ACT_CATALOGUE: Record<ActId, PieceEntry<ActId>> = {
  forge: {
    name: "forge",
    meaning: "Make new: grows the missing part of the subject out of forged arterial red steel.",
    useWhen: "The quest creates a new feature, folder, inbox, selector, or capability from scratch.",
    avoidWhen: "The quest fixes broken behavior (use mend) or replaces an existing thing (use shift).",
    near: ["create", "build", "add", "new", "make", "choose", "want a", "needs to have", "criar", "novo", "construir", "adicionar", "escolher", "erstellen", "neu", "bauen", "hinzufugen", "wahlen"],
  },
  mend: {
    name: "mend",
    meaning: "Repair: welds a bold glowing crimson suture and iron clamp across the subject's real break.",
    useWhen: "The quest fixes bugs, broken media, truncation, stuck loops, or flaky repairs.",
    avoidWhen: "The quest deletes unwanted things (use sever) or only polishes working UI (use polish).",
    near: ["fix", "repair", "repairs", "heal", "broken", "does not stop", "that work", "not cut off", "consertar", "corrigir", "reparar", "reparieren", "beheben", "heilen"],
  },
  surge: {
    name: "surge",
    meaning: "Speed up: shears and bends the subject itself forward with arterial velocity streaks.",
    useWhen: "The quest makes trials, checks, merges, startups, or pages measurably faster.",
    avoidWhen: "The quest improves visual clarity without speed gain (use polish).",
    near: ["fast", "faster", "quicker", "speed", "accelerate", "optimize", "early merging", "rapido", "acelerar", "otimizar", "schnell", "schneller", "beschleunigen"],
  },
  ward: {
    name: "ward",
    meaning: "Protect: closes armored arterial steel tightly around the subject's contour.",
    useWhen: "The quest enforces invariants, safety tests, guarantees, proof, or self-protection.",
    avoidWhen: "The quest only displays status without enforcing safety (use seek).",
    near: ["protect", "guard", "safe", "promises", "nothing gets lost", "looks after", "has to pass", "proteger", "garantir", "seguro", "schutzen", "sichern", "sicherheit", "bestehen"],
  },
  bind: {
    name: "bind",
    meaning: "Connect: clamps arterial conduit bars onto the subject's flanks and wires it into the plate.",
    useWhen: "The quest connects proxies, redirects flows into one place, syncs, or shares into Ichor.",
    avoidWhen: "The quest cuts external links away (use sever).",
    near: ["connect", "link", "redirect", "through", "proxy", "reach", "share into", "comes to", "conectar", "ligar", "integrar", "redirecionar", "verbinden", "verknupfen", "weiterleiten"],
  },
  sever: {
    name: "sever",
    meaning: "Take away: slices diagonally through a dark furrow. Reads as 'off/cut' — use ONLY for taking away.",
    useWhen: "The quest strictly removes, cuts off, deletes, strips, or silences something unwanted.",
    avoidWhen: "The quest replaces something with a successor (use shift) or merely turns off a mode without removal.",
    near: ["no links", "remove", "cut away", "delete", "strip", "prune", "only when", "silence", "remover", "cortar", "excluir", "tirar", "entfernen", "abschneiden", "loschen", "streichen"],
  },
  seek: {
    name: "seek",
    meaning: "Find: locks crosshair needles or corner brackets onto the subject with a pierced heart diamond.",
    useWhen: "The quest shows live status, searches, reviews, discovers logos, or reports findings.",
    avoidWhen: "The quest modifies or guards the thing instead of surfacing it (use ward or mend).",
    near: ["show", "shows", "find", "search", "review", "reviews", "report", "inspect", "auto find", "mostrar", "buscar", "revisar", "relatorio", "zeigen", "finden", "suchen", "prufen"],
  },
  shift: {
    name: "shift",
    meaning: "Move or replace: offsets a ghosted steel echo behind the subject driven by an arterial step-wedge.",
    useWhen: "The quest replaces one thing with another, renames concepts, resets fresh, or promotes a start page.",
    avoidWhen: "The quest adds alongside without replacing (use forge) or deletes with nothing replacing it (use sever).",
    near: ["replace", "replace all", "rename", "instead of", "becomes", "reset", "starts fresh", "move", "swap", "substituir", "trocar", "renomear", "mudar", "ersetzen", "umbenennen", "wechseln", "verschieben"],
  },
  polish: {
    name: "polish",
    meaning: "Refine: hones a razor arterial whetstone bevel along the subject's lit upper-left edge.",
    useWhen: "The quest makes working UI, flows, messages, or media clearer, nicer, tidier, or easier to follow.",
    avoidWhen: "The quest fixes a hard crash/regression (use mend) or builds from scratch (use forge).",
    near: ["clearer", "nicer", "easier to follow", "easy to follow", "easier", "tidier", "clean", "refine", "better", "great", "polir", "melhorar", "mais claro", "mais facil", "verfeinern", "klarer", "einfacher", "sauberer"],
  },
  split: {
    name: "split",
    meaning: "Divide: drives a vertical arterial wedge through the subject, parting its two silver halves.",
    useWhen: "The quest splits monoliths, branches work, shards workloads, or separates concerns.",
    avoidWhen: "The quest removes one side completely (use sever).",
    near: ["split", "divide", "shard", "separate", "dividir", "separar", "teilen", "aufteilen", "trennen"],
  },
  merge: {
    name: "merge",
    meaning: "Unify: drives opposing left and right arterial anvil-wedges inward to fuse a single core seam.",
    useWhen: "The quest merges branches, combines duplicate views, deduplicates, or consolidates systems.",
    avoidWhen: "The quest links two independent services that remain separate (use bind).",
    near: ["merge", "combine", "unify", "consolidate", "deduplicate", "juntar", "unir", "mesclar", "zusammenfuhren", "vereinen"],
  },
  wake: {
    name: "wake",
    meaning: "Trigger: strikes a vertical arterial lightning-needle into the crown, igniting the core.",
    useWhen: "The quest adds automatic triggers, wake-ups, cron schedules, or event-driven activation.",
    avoidWhen: "The quest makes an existing loop run faster (use surge).",
    near: ["trigger", "automate", "wake", "launch", "kick off", "disparar", "automatizar", "acordar", "auslosen", "automatisieren", "wecken"],
  },
  ...ACT_CATALOGUE_B,
}

export const GROUND_CATALOGUE: Record<GroundId, PieceEntry<GroundId>> = {
  tile: {
    name: "tile",
    meaning: "A compact chamfered square for small, surgical, single-task quests.",
    useWhen: "The quest is explicitly small (one focused task, few lines, tight scope).",
    avoidWhen: "The quest spans multiple subsystems or reshapes a core surface.",
    near: ["one small quest", "small quest", "keep it small", "one task", "few lines", "small", "tiny", "pequena", "simples", "klein", "kurz"],
  },
  hex: {
    name: "hex",
    meaning: "A pointy-top hexagon for system, engine, infrastructure, or multi-part quests.",
    useWhen: "The quest changes orchestration, servers, git storage, checks, or multi-part mechanics.",
    avoidWhen: "The quest is a tiny single-file tweak (use tile) or flagship visual identity (use crest).",
    near: ["engine", "system", "part of", "server", "git", "history", "workspace", "sistema", "motor", "servidor", "infrastruktur"],
  },
  shield: {
    name: "shield",
    meaning: "A forged heater shield for core user-facing features, safety guarantees, and daily UX.",
    useWhen: "The quest protects the owner's workflow, improves trust/clarity, or adds a core daily feature.",
    avoidWhen: "The quest is internal plumbing (use hex) or a narrow one-task tweak (use tile).",
    near: ["owner", "inbox", "notifications", "ux", "safety", "feature", "usuario", "recurso", "seguranca", "funktion", "sicherheit"],
  },
  crest: {
    name: "crest",
    meaning: "A sovereign winged citadel honour-crest for flagship, milestone, or identity-defining quests.",
    useWhen: "The quest transforms Ichor's visual identity, Blood Atlas start page, or core game experience.",
    avoidWhen: "The quest is routine maintenance or a narrow single-part fix.",
    near: ["blood atlas", "start page", "flagship", "milestone", "replace all", "quest ui", "identidade", "marco", "hauptseite", "meilenstein"],
  },
  diamond: {
    name: "diamond",
    meaning: "A Blood Atlas four-point lozenge for research spikes, audits, and investigative reviews.",
    useWhen: "The quest reviews history, investigates performance, audits behavior, or produces reports.",
    avoidWhen: "The quest ships permanent user-facing UI features (use shield or crest).",
    near: ["review", "audit", "investigate", "research", "spike", "report", "revisao", "auditoria", "pesquisa", "analyse", "untersuchung"],
  },
  arch: {
    name: "arch",
    meaning: "A forged gothic archway for shared rooms, spaces, multi-user features, and guest access.",
    useWhen: "The quest touches Rooms, shared workspaces, guests, or team collaboration.",
    avoidWhen: "The quest is single-owner private workflow (use shield).",
    near: ["room", "rooms", "shared", "guest", "team", "space", "sala", "salas", "equipe", "raum", "raume", "gemeinsam"],
  },
}

export const STATE_CATALOGUE: Record<QuestState, PieceEntry<QuestState>> = {
  planned: {
    name: "planned",
    meaning: "Unlit pewter with a dashed rim: queued and not yet started.",
    useWhen: "The quest is planned or waiting to start.",
    avoidWhen: "Agents are actively building or judging it.",
    near: ["queued", "draft", "waiting", "planejada", "geplant"],
  },
  building: {
    name: "building",
    meaning: "Live silver and arterial red with contour-matched corner forge-ticks: actively being built.",
    useWhen: "A Leader or workers are building the quest right now.",
    avoidWhen: "The quest is with the Judge or already live.",
    near: ["active", "running", "working", "construindo", "in arbeit"],
  },
  judge: {
    name: "judge",
    meaning: "High-contrast silver trial rim with four inward arterial notches: under Judge review.",
    useWhen: "The Judge is reviewing or fighting the quest.",
    avoidWhen: "Work has not reached the Judge yet or has already shipped.",
    near: ["review", "trial", "duel", "juiz", "richter"],
  },
  live: {
    name: "live",
    meaning: "Bright silver on a crimson-lit plate with solid arterial seal: shipped and live.",
    useWhen: "The quest passed and is live on main.",
    avoidWhen: "The quest is still unmerged or failed.",
    near: ["shipped", "done", "deployed", "ao vivo", "live"],
  },
}

export interface AvoidedPair {
  subject: SubjectId
  act: ActId
  kind: "semantic-double" | "geometry-tight"
  reason: string
  prefer: string
}

export const AVOIDED_PAIRS: readonly AvoidedPair[] = [
  {
    subject: "lens",
    act: "seek",
    kind: "semantic-double",
    reason: "Both lens and seek mean 'search/inspect'. Visually crisp, semantically redundant.",
    prefer: "Use the concrete thing searched + seek (e.g. chronicle+seek, server+seek), or lens+forge/surge when building search itself.",
  },
  {
    subject: "chain",
    act: "bind",
    kind: "semantic-double",
    reason: "Both chain and bind mean 'link together'.",
    prefer: "Use the concrete things connected + bind (e.g. gate+bind, voice+bind), or chain+ward/surge/merge.",
  },
  {
    subject: "blade",
    act: "sever",
    kind: "semantic-double",
    reason: "A sword slashed by a blade doubles cutting and reads as 'tests disabled'.",
    prefer: "Use the thing being removed + sever (gate+sever, bell+sever), or blade+ward/surge.",
  },
  {
    subject: "hourglass",
    act: "surge",
    kind: "semantic-double",
    reason: "Speeding up time itself is vague when a concrete subsystem is sped up.",
    prefer: "Use the concrete target + surge (blade+surge, crucible+surge, chain+surge).",
  },
  {
    subject: "eye",
    act: "seek",
    kind: "geometry-tight",
    reason: "The seek heart-pip replaces the eye's vertical slit; tighter in 20 px monochrome.",
    prefer: "Use eye+polish/ward or target+seek.",
  },
  {
    subject: "bolt",
    act: "surge",
    kind: "semantic-double",
    reason: "Both bolt and surge mean 'speed up'.",
    prefer: "Use the concrete target + surge, or bolt+forge/mend.",
  },
  ...AVOIDED_PAIRS_B,
]

const SUBJECT_SET = new Set<string>(SUBJECT_IDS)
const ACT_SET = new Set<string>(ACT_IDS)
const GROUND_SET = new Set<string>(GROUND_IDS)
const STATE_SET = new Set<string>(STATE_IDS)

export function isSubject(value: string): value is SubjectId { return SUBJECT_SET.has(value) }
export function isAct(value: string): value is ActId { return ACT_SET.has(value) }
export function isGround(value: string): value is GroundId { return GROUND_SET.has(value) }
export function isState(value: string): value is QuestState { return STATE_SET.has(value) }

function fold(text: string): string {
  return text
    .toLowerCase()
    .replace(/ß/g, "ss")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9\s-]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
}

function findNearest<T extends string>(input: string, catalogue: Record<T, PieceEntry<T>>): T | undefined {
  const q = fold(input)
  if (!q) return undefined
  const keys = Object.keys(catalogue) as T[]
  for (const key of keys) {
    if (catalogue[key].near.some(n => fold(n) === q)) return key
  }
  for (const key of keys) {
    if (catalogue[key].near.some(n => { const f = fold(n); return f.includes(q) || q.includes(f) })) return key
  }
  return undefined
}

export type SigilValidation =
  | { ok: true; subject: SubjectId; act: ActId; ground: GroundId; warning?: AvoidedPair }
  | { ok: false; errors: string[]; suggestions: Partial<{ subject: SubjectId; act: ActId; ground: GroundId }> }

export function validateSigilChoice(choice: { subject: string; act: string; ground: string }): SigilValidation {
  const errors: string[] = []
  const suggestions: Partial<{ subject: SubjectId; act: ActId; ground: GroundId }> = {}

  if (!isSubject(choice.subject)) {
    const near = findNearest(choice.subject, SUBJECT_CATALOGUE)
    if (near) suggestions.subject = near
    errors.push(`Unknown subject "${choice.subject}"${near ? ` (did you mean "${near}"?)` : ""}`)
  }
  if (!isAct(choice.act)) {
    const near = findNearest(choice.act, ACT_CATALOGUE)
    if (near) suggestions.act = near
    errors.push(`Unknown act "${choice.act}"${near ? ` (did you mean "${near}"?)` : ""}`)
  }
  if (!isGround(choice.ground)) {
    const near = findNearest(choice.ground, GROUND_CATALOGUE)
    if (near) suggestions.ground = near
    errors.push(`Unknown ground "${choice.ground}"${near ? ` (did you mean "${near}"?)` : ""}`)
  }

  if (errors.length) return { ok: false, errors, suggestions }

  const subject = choice.subject as SubjectId
  const act = choice.act as ActId
  const ground = choice.ground as GroundId
  const warning = AVOIDED_PAIRS.find(p => p.subject === subject && p.act === act)
  return warning ? { ok: true, subject, act, ground, warning } : { ok: true, subject, act, ground }
}

export interface AutoChoice {
  subject: SubjectId
  act: ActId
  ground: GroundId
  score: number
  matched: { subject: string[]; act: string[]; ground: string[] }
}

function hasTerm(haystack: string, padded: string, term: string): boolean {
  if (!term) return false
  if (term.includes(" ")) return haystack.includes(term)
  return padded.includes(` ${term} `)
}

function scoreCatalogue<T extends string>(
  titleFold: string,
  goalFold: string,
  catalogue: Record<T, PieceEntry<T>>,
): { id: T; score: number; terms: string[] }[] {
  const titlePad = ` ${titleFold} `
  const goalPad = ` ${goalFold} `
  const results: { id: T; score: number; terms: string[] }[] = []

  for (const id of Object.keys(catalogue) as T[]) {
    const entry = catalogue[id]
    let score = 0
    const terms: string[] = []
    const seen = new Set<string>()

    // Deduplicate singular/plural roots while always keeping the highest score per root (so title beats goal).
    const rootOf = (w: string) => w.split(" ").map(p => p.replace(/(ies|es|s)$/, "")).join(" ")
    const bestByRoot = new Map<string, { pts: number; label: string }>()
    const record = (term: string, pts: number, label: string) => {
      const root = rootOf(term)
      const prev = bestByRoot.get(root)
      if (!prev || pts > prev.pts) bestByRoot.set(root, { pts, label })
    }

    const idTerm = fold(id)
    if (idTerm.length >= 3 && idTerm !== "bar") {
      if (hasTerm(titleFold, titlePad, idTerm)) record(idTerm, 5.5, id)
      else if (hasTerm(goalFold, goalPad, idTerm)) record(idTerm, 2, id)
    }

    for (const raw of entry.near) {
      const t = fold(raw)
      if (!t) continue
      const isPhrase = t.includes(" ")
      if (hasTerm(titleFold, titlePad, t)) record(t, isPhrase ? 7 : 4.5, raw)
      else if (hasTerm(goalFold, goalPad, t)) record(t, isPhrase ? 2.5 : 1.5, raw)
    }

    for (const { pts, label } of bestByRoot.values()) {
      score += pts
      terms.push(label)
    }

    if (score > 0) results.push({ id, score, terms })
  }

  results.sort((a, b) => b.score - a.score)
  return results
}

/**
 * Fallback chooser when a Leader did not name a sigil.
 * Matches English, Portuguese, and German words in the catalogue, avoids semantic doubles,
 * and returns "none" rather than guessing wrong when signal is too weak.
 */
export function chooseFor(title: string, goal = ""): AutoChoice | "none" {
  const tFold = fold(title)
  // Cap goal scan to the primary wish/opening (~450 chars) so trailing cross-references to other quests don't hijack the match
  const gFold = fold(goal.slice(0, 450))
  if (!tFold && !gFold) return "none"

  const subScores = scoreCatalogue(tFold, gFold, SUBJECT_CATALOGUE)
  const actScores = scoreCatalogue(tFold, gFold, ACT_CATALOGUE)
  const gndScores = scoreCatalogue(tFold, gFold, GROUND_CATALOGUE)

  const bestSub = subScores[0]
  // Require real subject signal (>= 3 points: e.g. 1 title match or 2 goal matches) — otherwise honestly say "none"
  if (!bestSub || bestSub.score < 3) return "none"

  const bestAct = actScores[0]
  if (!bestAct || bestAct.score < 1.5) return "none"

  // Pick the highest-scoring non-doubled (subject, act) pair
  let subject = bestSub.id
  let subTerms = bestSub.terms
  let act = bestAct.id
  let actTerms = bestAct.terms

  const isDoubled = (s: SubjectId, a: ActId) =>
    AVOIDED_PAIRS.some(p => p.subject === s && p.act === a && p.kind === "semantic-double")

  if (isDoubled(subject, act)) {
    const altAct = actScores.find(a => !isDoubled(subject, a.id) && a.score >= 1.5)
    const altSub = subScores.find(s => !isDoubled(s.id, act) && s.score >= 3)
    if (altAct && (!altSub || altAct.score >= altSub.score * 0.5)) {
      act = altAct.id
      actTerms = altAct.terms
    } else if (altSub) {
      subject = altSub.id
      subTerms = altSub.terms
    }
  }

  // Ground: strong explicit cue wins (e.g., "one small quest" -> tile, "Blood Atlas" -> crest), else infer cleanly by domain
  let ground: GroundId = "shield"
  let groundTerms: string[] = []
  const topGnd = gndScores[0]
  if (topGnd && topGnd.score >= 2.5) {
    ground = topGnd.id
    groundTerms = topGnd.terms
  } else if (subject === "anvil" || subject === "server" || subject === "chain" || subject === "vault" || subject === "crucible" || subject === "dock") {
    ground = "hex"
  } else if (subject === "chronicle" || subject === "lens" || subject === "scale") {
    ground = "diamond"
  }

  return {
    subject,
    act,
    ground,
    score: Math.round((bestSub.score + bestAct.score) * 10) / 10,
    matched: { subject: subTerms, act: actTerms, ground: groundTerms },
  }
}

/**
 * Compact prompt form for a Leader (LLM) to pick a quest's sigil.
 * Covers all 48 subjects, 12 acts, and 6 grounds well under the 3,000-character limit.
 */
export const LEADER_CATALOGUE = [
  "QUEST SIGIL = subject + act + ground (exact names). State is drawn by Ichor.",
  "",
  `SUBJECTS (${SUBJECT_IDS.length}):`,
  "Pages: map(atlas/board) slate(phone/touch) grid(table) window(modal/page)",
  "Words: scroll(prompt/rename/copy) quill(questions/wish) book(docs) tag(version) tally(todo/tasks) chronicle(history) thread(chat/reply)",
  "Sound: voice(stt/speech) bell(notify/push) chime(sfx/haptic)",
  "Visual: eye(show/visibility) mirror(truth/diff/sync) canvas(pictures/draw) mask(avatar/sigil) banner(repo logo) prism(theme) film(video)",
  "Safety: key(auth/secret) blade(judge/tests/checks) seal(proof of work) lock(privacy) wall(limits/sandbox) beacon(uptime/health)",
  "Time & Speed: hourglass(eta/schedule) chain(order/merge) wheel(rounds/retry) anchor(rollback) bolt(hotpath) wing(light/boot)",
  "Data & Ops: vault(folder/git dir) anvil(engine/deploy) server(host/ram/cores) crucible(trials/sandbox) bridge(api/mcp) dock(worktree/env)",
  "Flow & Search: gate(links/proxy/boundary) tray(inbox) lens(search/debug) dial(model picker/settings) scale(fair/compare)",
  "People, Value & Life: crown(god/leader/reset) hand(owner move) coin(cost/billing) heart(health/habits)",
  LEADER_SUBJECTS_B,
  "",
  `ACTS (${ACT_IDS.length}):`,
  "forge(make new) mend(fix/repair) surge(speed up) ward(protect/guarantee) bind(connect/redirect) sever(TAKE AWAY ONLY: remove/cut/silence)",
  "seek(find/show/review) shift(replace/rename/reset/promote) polish(refine/clearer/nicer) split(divide) merge(unify) wake(trigger/automate)",
  LEADER_ACTS_B,
  "",
  "GROUNDS (6):",
  "tile(small single-task) hex(system/engine) shield(core user feature/safety) crest(flagship/identity) diamond(review/research) arch(shared/rooms)",
  "",
  "RULES: Use sever ONLY for taking away. Avoid semantic doubles (lens+seek, chain+bind, blade+sever, hourglass+surge, bolt+surge). Return JSON {subject,act,ground}.",
].join("\n")
