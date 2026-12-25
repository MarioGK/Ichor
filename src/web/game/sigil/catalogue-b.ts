/** When to use which of the subjects in subjects-b.ts. Apart from the drawings, so that those load only when one shows. */
import type { SubjectForm } from "./subjects.ts"
import type { SubjectBId } from "./subjects-b.ts"

export interface SubjectBEntry {
  name: SubjectBId
  meaning: string
  useWhen: string
  avoidWhen: string
  near: readonly string[]
}

export const SUBJECT_CATALOGUE_B: Record<SubjectBId, SubjectBEntry> = {
  funnel: {
    name: "funnel",
    meaning: "A tapered wide-mouth iron hopper for filtering, intake triage, and narrowing noise.",
    useWhen: "The quest filters lists, narrows noisy streams, builds intake forms, or triages pipelines.",
    avoidWhen: "The quest shows an inbox basin (use tray) or enforces a hard rate limit (use wall).",
    near: ["funnel", "filter", "filtering", "intake", "narrow", "triage", "pipeline", "funil", "filtrar", "filtro", "triagem", "trichter", "filtern", "vorauswahl"],
  },
  rail: {
    name: "rail",
    meaning: "Parallel twin steel tracks on heavy sleepers for guardrails, strict workflows, and guided sequences.",
    useWhen: "The quest enforces guided step sequences, workflow guardrails, or fixed execution rails.",
    avoidWhen: "The quest shapes free-form navigation maps (use map) or hard firewalls (use wall).",
    near: ["rail", "rails", "guardrail", "guardrails", "track", "workflow", "guided", "trilho", "trilhos", "fluxo guiado", "schiene", "leitplanke", "arbeitsablauf"],
  },
  target: {
    name: "target",
    meaning: "Concentric pierced rings with cardinal fins for goals, done-means criteria, and KPIs.",
    useWhen: "The quest defines goals, success criteria, done-means checks, or measurable targets.",
    avoidWhen: "The quest is a diagnostic search tool (use lens) or an individual unit test (use blade).",
    near: ["target", "goal", "goals", "done means", "kpi", "objective", "milestone", "alvo", "meta", "metas", "objetivo", "ziel", "ziele", "vorgabe"],
  },
  plumb: {
    name: "plumb",
    meaning: "A hanging forged diamond plumb-bob for alignment, precision calibration, and strict layout checks.",
    useWhen: "The quest aligns layout grids, calibrates thresholds, or enforces pixel-level precision.",
    avoidWhen: "The quest compares two broad trade-offs (use scale) or builds a full grid (use grid).",
    near: ["plumb", "align", "alignment", "calibrate", "calibration", "precision", "prumo", "alinhar", "alinhamento", "calibrar", "lot", "ausrichten", "kalibrieren", "genauigkeit"],
  },
  lantern: {
    name: "lantern",
    meaning: "A caged forged hand-lamp for explainability, clear summaries, and illuminating hidden bugs.",
    useWhen: "The quest explains opaque behavior, summarizes logs clearly, or sheds light on root causes.",
    avoidWhen: "The quest is a production uptime monitor (use beacon) or raw search box (use lens).",
    near: ["lantern", "explain", "explainability", "illuminate", "clarify", "summary", "root cause", "lanterna", "explicar", "resumo", "esclarecer", "laterne", "erklaren", "zusammenfassung"],
  },
  oracle: {
    name: "oracle",
    meaning: "A faceted crystal sphere on an altar stand for predictions, estimates, suggestions, and smart routing.",
    useWhen: "The quest adds predictions, smart suggestions, effort estimates, or automatic routing.",
    avoidWhen: "The quest inspects verified live state truth (use mirror) or past history (use chronicle).",
    near: ["oracle", "predict", "prediction", "estimate", "suggest", "suggestion", "forecast", "oraculo", "prever", "estimativa", "sugestao", "orakel", "vorhersage", "schatzung", "vorschlag"],
  },
  ring: {
    name: "ring",
    meaning: "A heavy beveled signet band for membership, roles, user accounts, and profiles.",
    useWhen: "The quest manages memberships, user profiles, account settings, or team roles.",
    avoidWhen: "The quest changes login secrets/keys (use key) or visual avatars (use mask).",
    near: ["ring", "member", "membership", "role", "roles", "account", "profile", "anel", "membro", "conta", "perfil", "papel", "mitglied", "konto", "profil", "rolle"],
  },
  flag: {
    name: "flag",
    meaning: "A forked war-pennant on a lance for feature flags, ownership claims, and rollout toggles.",
    useWhen: "The quest adds feature flags, beta toggles, claim markers, or staged rollout switches.",
    avoidWhen: "The quest displays repository brand logos (use banner) or model selectors (use dial).",
    near: ["flag", "feature flag", "toggle", "rollout", "claim", "beta", "bandeira", "sinalizador", "alternar", "fahne", "schalter", "freischaltung"],
  },
  podium: {
    name: "podium",
    meaning: "A stepped three-tier stone-steel dais for leaderboards, Hero levels, and priority ranking.",
    useWhen: "The quest ranks heroes, builds leaderboards, sorts priority tiers, or tracks levels.",
    avoidWhen: "The quest compares two equal options fairly (use scale) or awards a single milestone (use trophy).",
    near: ["podium", "leaderboard", "rank", "ranking", "hero level", "levels", "priority", "podio", "classificacao", "nivel", "niveis", "prioridade", "rangliste", "stufe", "prioritat"],
  },
  badge: {
    name: "badge",
    meaning: "A peaked pentagonal chevron insignia for verified roles, permissions, and status badges.",
    useWhen: "The quest displays verified badges, role insignia, capability pills, or permission tiers.",
    avoidWhen: "The quest is a workspace brand logo (use banner) or user profile account (use ring).",
    near: ["badge", "insignia", "verified", "permission", "permissions", "status badge", "distintivo", "insignia", "permissao", "verificado", "abzeichen", "berechtigung", "status"],
  },
  purse: {
    name: "purse",
    meaning: "A cinched hexagonal iron-bound coin pouch for budgets, spending caps, and cost cleanup.",
    useWhen: "The quest sets budgets, enforces spend caps, trims cloud bills, or cleans up costly resources.",
    avoidWhen: "The quest generates itemized invoices (use receipt) or tracks banked reserves (use bar).",
    near: ["purse", "budget", "spending cap", "spend limit", "cost cleanup", "wallet", "bolsa", "orcamento", "limite de gasto", "beutel", "budget", "ausgabenlimit"],
  },
  receipt: {
    name: "receipt",
    meaning: "A sawtooth-edged forged invoice slip for receipts, usage breakdowns, and token cost reports.",
    useWhen: "The quest prints itemized invoices, token usage breakdowns, or billing statements.",
    avoidWhen: "The quest sets a budget cap (use purse) or writes legal terms (use deed).",
    near: ["receipt", "invoice", "statement", "usage report", "token breakdown", "bill", "recibo", "fatura", "extrato", "quittung", "rechnung", "beleg", "abrechnung"],
  },
  gem: {
    name: "gem",
    meaning: "A brilliant emerald-cut gemstone for high-value assets, rare rewards, and flagship polish.",
    useWhen: "The quest crafts premium assets, rare rewards, jewel-grade finishes, or high-value craft.",
    avoidWhen: "The quest tracks routine billing coins (use coin) or achievements trophies (use trophy).",
    near: ["gem", "jewel", "precious", "rare", "premium", "reward", "treasure", "gema", "joia", "raro", "recompensa", "edelstein", "juwel", "selten", "belohnung"],
  },
  deed: {
    name: "deed",
    meaning: "A ribbon-sealed charter sheet for terms, licenses, contracts, and formal billing rules.",
    useWhen: "The quest updates licenses, terms of service, contracts, SLAs, or formal agreements.",
    avoidWhen: "The quest renames short UI copy (use scroll) or writes technical docs (use book).",
    near: ["deed", "license", "contract", "terms", "charter", "agreement", "sla", "escritura", "licenca", "contrato", "termos", "urkunde", "lizenz", "vertrag", "bedingungen"],
  },
  bar: {
    name: "bar",
    meaning: "A stacked pyramid of three forged bullion ingots for reserves, savings, and cost reductions.",
    useWhen: "The quest saves money, builds resource reserves, optimizes infra spend, or banks credits.",
    avoidWhen: "The quest prints an invoice (use receipt) or sets a spend cap (use purse).",
    near: ["bullion", "ingot", "gold bar", "silver bar", "reserve", "reserves", "savings", "save money", "barra", "lingote", "reserva", "economia", "barren", "rucklage", "ersparnis"],
  },
  dice: {
    name: "dice",
    meaning: "An isometric beveled six-sided die for experiments, randomness, A/B tests, and game mechanics.",
    useWhen: "The quest adds game randomness, A/B experiments, dice rolls, or playful mechanics.",
    avoidWhen: "The quest runs deterministic CI trials (use crucible) or strict checks (use blade).",
    near: ["dice", "die", "random", "experiment", "ab test", "chance", "roll", "dado", "dados", "aleatorio", "experimento", "wurfel", "zufall", "experiment"],
  },
  pawn: {
    name: "pawn",
    meaning: "A classic faceted chess piece for strategy agents, tactical moves, and board units.",
    useWhen: "The quest shapes worker units, board pieces, tactical moves, or chess-like agent strategy.",
    avoidWhen: "The quest changes the sovereign God or Leader (use crown) or avatars (use mask).",
    near: ["pawn", "chess", "unit", "worker", "strategy", "tactic", "piece", "peao", "xadrez", "unidade", "estrategia", "bauer", "schach", "einheit", "strategie"],
  },
  trophy: {
    name: "trophy",
    meaning: "A two-handled forged chalice for achievements, shipped milestones, and the Hall of Trophies.",
    useWhen: "The quest celebrates shipped milestones, builds achievements, or updates the Hall of Trophies.",
    avoidWhen: "The quest ranks ongoing hero levels (use podium) or rare visual gems (use gem).",
    near: ["trophy", "trophies", "achievement", "award", "win", "victory", "hall of", "trofeu", "trofeus", "conquista", "vitoria", "pokal", "trophae", "erfolg", "sieg"],
  },
  owl: {
    name: "owl",
    meaning: "A horned geometric owl brow for learning from history, skills, and persistent memory.",
    useWhen: "The quest teaches skills, builds persistent agent memory, or learns lessons from past runs.",
    avoidWhen: "The quest only archives raw history logs (use chronicle) or draws user avatars (use mask).",
    near: ["owl", "learn", "learning", "skill", "skills", "memory", "wisdom", "knowledge", "coruja", "aprender", "aprendizado", "memoria", "habilidade", "eule", "lernen", "wissen", "gedachtnis"],
  },
  maze: {
    name: "maze",
    meaning: "Forged square labyrinth channels for complex problem-solving, puzzles, and deep exploration.",
    useWhen: "The quest solves tricky multi-branch problems, puzzles, search spaces, or pathfinding.",
    avoidWhen: "The quest shapes a top-level UI map (use map) or linear workflow rails (use rail).",
    near: ["maze", "labyrinth", "puzzle", "complex", "explore", "pathfinding", "labirinto", "quebra-cabeca", "explorar", "labyrinth", "ratsel", "erkunden"],
  },
  kite: {
    name: "kite",
    meaning: "A forged diamond glider with ribbon bow-tail for playful experiments and quick prototypes.",
    useWhen: "The quest builds quick prototypes, playful spikes, light demos, or exploratory drafts.",
    avoidWhen: "The quest ships hardened production infra (use anvil) or runs formal trials (use crucible).",
    near: ["kite", "prototype", "playground", "playful", "demo", "spike", "pipa", "prototipo", "rascunho", "drachen", "prototyp", "spielerei"],
  },
  harp: {
    name: "harp",
    meaning: "A triangular stringed forged frame for music, ambience, soundscapes, and creative craft.",
    useWhen: "The quest composes music, ambient audio, soundtracks, or creative harmony features.",
    avoidWhen: "The quest is short UI click feedback (use chime) or voice dictation (use voice).",
    near: ["harp", "music", "ambience", "melody", "soundtrack", "harmony", "creative", "harpa", "musica", "ambiente", "harmonia", "harfe", "musik", "klangwelt"],
  },
  deck: {
    name: "deck",
    meaning: "Three wide-fanned forged cards for collections, skill packs, prompt templates, and card decks.",
    useWhen: "The quest organizes skill packs, template collections, prompt libraries, or card decks.",
    avoidWhen: "The quest edits one single prompt (use scroll) or a documentation manual (use book).",
    near: ["deck", "cards", "pack", "packs", "template", "templates", "collection", "baralho", "pacote", "modelos", "colecao", "kartenspiel", "paket", "vorlagen", "sammlung"],
  },
  roof: {
    name: "roof",
    meaning: "A sharp gabled house peak with chimney for personal home projects, local setup, and shelter.",
    useWhen: "The quest serves home automation, local machine setup, household tasks, or personal shelter.",
    avoidWhen: "The quest manages remote cloud fleet servers (use server) or private locks (use lock).",
    near: ["roof", "home", "house", "local", "household", "shelter", "domestic", "telhado", "casa", "lar", "domestico", "dach", "zuhause", "haus", "haushalt"],
  },
  bed: {
    name: "bed",
    meaning: "A geometric forged bedstead for sleep, overnight autonomous runs, and rest schedules.",
    useWhen: "The quest schedules overnight autonomous work, sleep tracking, quiet hours, or rest routines.",
    avoidWhen: "The quest tunes short notification alerts (use bell) or fast timers (use hourglass).",
    near: ["bed", "sleep", "overnight", "rest", "night", "nap", "cama", "dormir", "sono", "descanso", "noite", "bett", "schlaf", "uber nacht", "ruhe"],
  },
  bowl: {
    name: "bowl",
    meaning: "A wide tapered forged vessel with resting ladle for food, cooking, groceries, and meals.",
    useWhen: "The quest tracks meals, recipes, groceries, nutrition, or cooking plans.",
    avoidWhen: "The quest runs code sandboxes/trials (use crucible) or manages hydration (use drop).",
    near: ["bowl", "food", "cook", "cooking", "meal", "meals", "groceries", "recipe", "tigela", "comida", "cozinhar", "refeicao", "receita", "mercado", "schussel", "essen", "kochen", "rezept", "einkauf"],
  },
  leaf: {
    name: "leaf",
    meaning: "An upright faceted blade-leaf for habits, steady growth, sustainability, and calm routines.",
    useWhen: "The quest builds daily habits, personal growth trackers, eco savings, or calm routines.",
    avoidWhen: "The quest tracks acute health emergencies (use heart) or medicine doses (use pill).",
    near: ["leaf", "habit", "habits", "growth", "routine", "calm", "nature", "green", "folha", "habito", "habitos", "rotina", "crescimento", "blatt", "gewohnheit", "wachstum", "routine"],
  },
  drop: {
    name: "drop",
    meaning: "A sharp faceted single drop for hydration, blood veins, liquids, and elemental life.",
    useWhen: "The quest tracks hydration, water intake, liquid flows, or blood-vein visuals.",
    avoidWhen: "The quest tracks full meals (use bowl) or medicine schedules (use pill).",
    near: ["drop", "water", "hydration", "drink", "liquid", "vein", "blood", "gota", "agua", "hidratacao", "liquido", "tropfen", "wasser", "flussigkeit"],
  },
  sun: {
    name: "sun",
    meaning: "An eight-ray sharp starburst for morning briefings, daily resets, daylight, and light mode.",
    useWhen: "The quest builds morning digests, daily resets, light-mode polish, or sunrise schedules.",
    avoidWhen: "The quest schedules overnight sleep runs (use bed) or general color tokens (use prism).",
    near: ["sun", "morning", "daily", "daylight", "briefing", "sunrise", "bright", "sol", "manha", "diario", "resumo diario", "sonne", "morgen", "taglich", "tageslicht"],
  },
  pill: {
    name: "pill",
    meaning: "A split angled medicine capsule for medicine, recovery, self-care, and stability remedies.",
    useWhen: "The quest tracks medication, recovery protocols, health remedies, or stability patches.",
    avoidWhen: "The quest fixes a broken code feature (prefer that feature + mend).",
    near: ["pill", "medicine", "medication", "dose", "recovery", "remedy", "self-care", "pilula", "remedio", "medicamento", "dose", "recuperacao", "pille", "medizin", "medikament", "erholung"],
  },
}

export const LEADER_SUBJECTS_B = [
  "Decisions & Roles: funnel(filter) rail(guardrails) target(goals) plumb(align) lantern(explain) oracle(predict) ring(member) flag(toggle) podium(rank) badge(perm)",
  "Value & Play: purse(budget) receipt(invoice) gem(rare) deed(license) bar(savings) dice(random) pawn(unit) trophy(win) owl(skills) maze(puzzle) kite(proto) harp(music) deck(packs)",
  "Life: roof(home/local) bed(sleep/night) bowl(food/meals) leaf(habits) drop(water/vein) sun(morning) pill(medicine)",
].join("\n")
