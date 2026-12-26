/**
 * Did a change touch stored data or payments? Read from the changed lines and their paths only.
 * "no" means that everything was read and understood; every doubt is "unsure".
 */

export type UndoTouch = "yes" | "unsure" | "no"
/** One changed file. lines: the added and the removed lines, without + or -. cut: there was more than could be read. */
export type UndoFile = { path: string; old?: string; binary?: boolean; cut?: boolean; lines: string[] }

type Found = { data: UndoTouch; payments: UndoTouch }

const LONG = 1500

const words = (list: string) => new Set(list.split(" "))

/** Docs, styles, pictures, fonts, sound and video. */
const HARMLESS = words("md mdx txt rst css scss less png jpg jpeg gif webp svg ico bmp avif heic tif tiff woff woff2 ttf otf eot mp3 wav ogg m4a flac aac opus mp4 webm mov avi mkv")
const TEST_FOLDERS = words("test tests __tests__ spec fixtures")
/** Endings of code whose lines can be judged. Every other ending that is not harmless is unknown (also json, yaml, toml, ini, conf and lock). */
const CODE = words("ts tsx js jsx mjs cjs mts cts py rb go rs java kt kts swift c h cc cpp hpp cs php scala sh bash zsh fish ps1 lua ex exs erl clj dart vue svelte astro html htm pl r zig m mm blood")
const DATA_ENDINGS = words("sql prisma db sqlite sqlite3")
const DATA_PARTS = words("migration migrations migrate alembic flyway liquibase drizzle")
const STORE_PARTS = words("store stores storage repo repos repository repositories database databases db")
const DEPLOY_FOLDERS = words(".github .circleci deploy deployment docker k8s kubernetes helm infra terraform ansible")
const PAY = words("payment payments checkout checkouts billing invoice invoices refund refunds subscription subscriptions payout payouts price prices pricing stripe paypal adyen braintree paddle mollie klarna")

/** The parts of a name or path: cut at / . _ - and at capital letters, in small letters. */
const CAMEL = /(?<=[a-z0-9])(?=[A-Z])|(?<=[A-Z])(?=[A-Z][a-z])/
function parts(name: string): string[] {
  return name.split(/[\\/._\- ]+/).flatMap((p) => p.split(CAMEL)).filter(Boolean).map((p) => p.toLowerCase())
}

/** A payment word as a whole part of a name; PayPal and checkOut count, "reprice" and "check out" do not. */
function paying(text: string): boolean {
  for (const name of text.split(/[^A-Za-z0-9]+/)) {
    if (!name) continue
    if (PAY.has(name.toLowerCase())) return true
    const bits = name.split(CAMEL).map((p) => p.toLowerCase())
    for (let i = 0; i < bits.length; i++) {
      if (PAY.has(bits[i]!) || (i > 0 && PAY.has(bits[i - 1]! + bits[i]!))) return true
    }
  }
  return false
}

function nameOf(path: string) {
  const folders = path.split("/")
  const base = folders.pop() ?? ""
  const dot = base.lastIndexOf(".")
  return { folders: folders.map((f) => f.toLowerCase()), base: base.toLowerCase(), stem: (dot > 0 ? base.slice(0, dot) : base).toLowerCase(), ending: dot >= 0 ? base.slice(dot + 1).toLowerCase() : "" }
}

/** Package lists that look like plain text. */
const TEXT_PACKAGES = /^(?:(?:requirements|constraints)[\w.-]*|cmakelists|runtime)\.txt$/

function harmless(path: string): boolean {
  const { folders, base, ending } = nameOf(path)
  if (folders.some((f) => TEST_FOLDERS.has(f)) || /\.(test|spec)\./.test(base)) return true
  if (base === ".gitignore" || base === ".editorconfig") return true
  return HARMLESS.has(ending) && !TEXT_PACKAGES.test(base)
}

function judgePath(path: string, found: Found) {
  const { folders, stem, ending } = nameOf(path)
  const all = parts(path)
  if (DATA_ENDINGS.has(ending) || all.some((p) => DATA_PARTS.has(p)) || (stem === "schema" && CODE.has(ending))) raise(found, "data", "yes")
  else if (all.some((p) => STORE_PARTS.has(p))) raise(found, "data", "unsure")
  if (paying(path)) raise(found, "payments", "yes")
  // Settings, packages, containers, deploy files and unknown endings: what they do cannot be told from their lines.
  if ((!CODE.has(ending) && ending !== "sql" && ending !== "prisma") || folders.some((f) => DEPLOY_FOLDERS.has(f)) || parts(stem).some((p) => p === "deploy" || p === "docker")) doubt(found)
}

const RANK = { no: 0, unsure: 1, yes: 2 } as const
function raise(found: Found, key: keyof Found, to: UndoTouch) {
  if (RANK[to] > RANK[found[key]]) found[key] = to
}
function doubt(found: Found) {
  raise(found, "data", "unsure")
  raise(found, "payments", "unsure")
}

const SQL = [
  /\b(?:create|alter|drop)\s+(?:(?:or\s+replace|unique|temp|temporary)\s+)?(?:table|index|column|database|schema|trigger|sequence)\b/i,
  /\b(?:CREATE|ALTER|DROP)\s+(?:OR\s+REPLACE\s+)?(?:MATERIALIZED\s+)?(?:VIEW|TYPE|FUNCTION)\b/,
  /\b(?:add|drop|rename)\s+column\b/i,
  /\b(?:insert(?:\s+or\s+\w+)?|replace|merge)\s+into\b/i,
  /\bupdate\s+[\w."'`\[\]${}]+\s+set\b/i,
  /\bdelete\s+from\b/i,
  // "truncate" alone is also a style class and a text helper, so small letters need more beside them.
  /\bTRUNCATE\b/,
  /\btruncate\s+table\b/i,
  /\btruncate\s+\w+\s*(?:;|cascade\b|restart\b)/i,
]
const WRITING_CALLS = /\b(?:createTable|alterTable|renameTable|dropTable|addColumn|renameColumn|removeColumn|dropColumn|createIndex|dropIndex|insertOne|insertMany|updateOne|updateMany|replaceOne|deleteOne|deleteMany|bulkWrite|bulkCreate|bulkInsert|findOneAndUpdate|findOneAndReplace|findOneAndDelete|findByIdAndUpdate|findByIdAndDelete)\s*[(<]/
/** Pieces of a longer SQL statement, a quoted "truncate x" (SQL or a style), and files that are written or removed. */
const MAYBE = [/\b(?:WHERE|VALUES)\b/, /["'`]\s*truncate\s+\w/i, /\b(?:writeFile|writeFileSync|appendFile|appendFileSync|unlink|unlinkSync|rmSync)\s*\(|\bBun\.write\s*\(/]
/** A write whose receiver stands on a line that did not change. */
const DANGLING = /^\s*\??\.\s*(?:insert|create|update|upsert|save|put|set|delete|remove)\s*(?:<[^<>()]{0,100}>)?\s*\(/

const VERBS = words("insert create update upsert save put set delete remove")
const STORES = words("db tx prisma knex database repo repository store collection redis supabase firestore mongo")
const isStore = (name: string) => STORES.has(name.toLowerCase()) || /(?:Db|DB|_db|Store|_store|Repo|_repo|Repository|Collection)$/.test(name)
const CANVAS = /^(?:ctx|context|canvas|g)$|(?:Ctx|Context|Canvas)$/

/** Where each opening bracket closes; brackets in a quoted text on one line do not count. */
function brackets(text: string): Map<number, number> {
  const match = new Map<number, number>()
  const open: number[] = []
  const unclosed: Record<string, number> = {}
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!
    if (c === "(" || c === "[") open.push(i)
    else if (c === ")" || c === "]") {
      const from = open.pop()
      if (from !== undefined) match.set(from, i)
    } else if ((c === '"' || c === "'" || c === "`") && i >= (unclosed[c] ?? 0)) {
      let j = i + 1
      while (j < text.length && text[j] !== c && text[j] !== "\n") j += text[j] === "\\" ? 2 : 1
      if (text[j] === c) i = j
      else unclosed[c] = j
    }
  }
  return match
}

/** Calls on something named like a store: a writing one is "yes", any other one "unsure". */
function judgeCalls(text: string, found: Found) {
  const match = brackets(text)
  const seen = new Set<number>()
  const space = /\s*/y
  const member = /(?:!)?\s*\??\.\s*(?=[A-Za-z_$#])|\?\.(?=[([])/y
  const word = /[#A-Za-z_$][\w$]*/y
  const generic = /\s*<[\w$\s,.\[\]|{}:;]{0,100}>(?=\s*\()/y
  const saving = /\s*\??\.\s*(?:save|destroy)\s*\(/y
  const past = (pattern: RegExp, at: number) => {
    pattern.lastIndex = at
    return pattern.test(text) ? pattern.lastIndex : at
  }
  for (const hit of text.matchAll(/[A-Za-z_$][\w$]*/g)) {
    const name = hit[0]
    let at = hit.index! + name.length
    if (!isStore(name)) {
      if (!CANVAS.test(name) && past(saving, at) !== at) raise(found, "data", "unsure")
      continue
    }
    // Follow the chain: db.users.insert(…), knex("users").insert(…), db.collection("a").doc(id).set(…).
    let method = ""
    while (!seen.has(at)) {
      seen.add(at)
      at = past(generic, at)
      at = past(space, at)
      const c = text[at]
      if (c === "(" || c === "[") {
        if (c === "(" && method) raise(found, "data", VERBS.has(method) ? "yes" : "unsure")
        method = ""
        const end = match.get(at)
        if (end === undefined) break
        at = end + 1
        continue
      }
      if (c === "`" && method) raise(found, "data", "unsure")
      const next = past(member, at)
      if (next === at) break
      word.lastIndex = next
      const got = word.exec(text)
      method = got ? got[0] : ""
      at = got ? word.lastIndex : next
    }
  }
}

function judgeLines(lines: readonly string[], found: Found) {
  for (const line of lines) {
    if (line.length > LONG) doubt(found)
    if (DANGLING.test(line)) raise(found, "data", "unsure")
    if (paying(line)) raise(found, "payments", "yes")
  }
  // Read as one text, so that a statement or a chain over several lines is still seen.
  const text = lines.join("\n")
  if (SQL.some((p) => p.test(text)) || WRITING_CALLS.test(text)) raise(found, "data", "yes")
  if (MAYBE.some((p) => p.test(text))) raise(found, "data", "unsure")
  judgeCalls(text, found)
}

export function undoTouches(files: readonly UndoFile[], whole: boolean): { data: UndoTouch; payments: UndoTouch } {
  const found: Found = { data: "no", payments: "no" }
  if (!whole || files.length === 0) doubt(found)
  for (const file of files) {
    // Partly read is never "no", whatever the file is.
    if (file.cut) doubt(found)
    const names = (file.old === undefined ? [file.path] : [file.path, file.old]).filter((n) => !harmless(n))
    if (names.length === 0) continue
    if (file.binary) doubt(found)
    for (const name of names) judgePath(name, found)
    judgeLines(file.lines, found)
  }
  return found
}
