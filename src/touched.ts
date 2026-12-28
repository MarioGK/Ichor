/**
 * Reads the real Git changes of a quest (from merge-base with origin/$MAIN to its commit) and decides
 * whether they touch payments, taxes, signing in or stored data, and whether they can be taken back.
 * Server only. Never stores source lines or secrets — only paths and Ichor's own fixed reasons.
 */
import { git } from "./git.ts"
import { hide } from "./secret.ts"
import { CALL_CHANGE_RES, CALL_DELETE_RES, CALL_UNSURE_RES, isRubyPath, RUBY_CHANGE_RES, RUBY_DELETE_RES, RUBY_UNSURE_RES, withoutAriaRole } from "./touched-calls.ts"
import type { Project, QuestNotice, TakeBackAnswer, TouchAnswer, TouchArea, TouchCheck } from "./types.ts"

export const TOUCH_AREAS: readonly TouchArea[] = ["payments", "taxes", "signin", "data"]

const MAX_FILES = 200
const MAX_FILE_DIFF_BYTES = 16_384
const MAX_TOTAL_DIFF_BYTES = 262_144
const MAX_GREP_FILES = 30
const MAX_GREP_HITS = 25
const MAX_PATHS_PER_AREA = 5
const MINIFIED_LINE_LEN = 1_500

export type ChangedFile = {
  path: string
  oldPath?: string
  status: string
  added?: string[]
  removed?: string[]
  binary?: boolean
  truncated?: boolean
  /** Repo-relative paths of files at that commit that reference this changed file (1-step check). */
  usedBy?: string[]
}

export type TouchInput = {
  commit: string
  files: readonly ChangedFile[]
  /** Why the reading is not complete (too many files, diff cut off, Git failed). */
  incomplete?: string
  at?: number
}

export type ReadTouchedResult =
  | { ok: true; notice: QuestNotice }
  | { ok: false; err: string }

// --- Fixed plain English reasons (never source lines, never secrets, never "safe") ---

const NO_REASON: Record<TouchArea, string> = {
  payments: "No payment changes found.",
  taxes: "No tax changes found.",
  signin: "No sign-in changes found.",
  data: "No stored data changes found.",
}

const YES_REASON: Record<TouchArea, string> = {
  payments: "Changes payment, pricing, checkout, invoice or refund code.",
  taxes: "Changes tax or VAT calculations or rules.",
  signin: "Changes sign-in, sessions, passwords, tokens, OAuth or access roles.",
  data: "Changes database schema, migrations or stored records.",
}

const DATA_DELETE_REASON = "Deletes or drops stored data or tables."

const DATA_UNSURE_REASON = "Calls a store, repository or database."

const USED_BY_REASON: Record<TouchArea, string> = {
  payments: "Changed a file used by payment code.",
  taxes: "Changed a file used by tax code.",
  signin: "Changed a file used by sign-in code.",
  data: "Changed a file used by stored data code.",
}

const GLOBAL_UNSURE_REASON = {
  deps: "Changed dependency or lock files.",
  config: "Changed settings or secret files.",
  deploy: "Changed container or deploy files.",
  binary: "Changed binary or minified code.",
  unknown: "Changed a file type Ichor does not recognize.",
  incomplete: "Could not read all changes completely.",
} as const

// --- File kind classification ---

const DOC_EXTS = new Set([
  "md", "mdx", "markdown", "txt", "rst", "adoc", "asciidoc", "org", "rtf", "tex", "pdf",
])

const DOC_NAMES = new Set([
  "readme", "license", "licence", "copying", "notice", "changelog", "changes",
  "history", "contributing", "code_of_conduct", "authors", "contributors",
  "security", "support", "todo", "roadmap", "patents",
])

const MEDIA_EXTS = new Set([
  "png", "jpg", "jpeg", "gif", "webp", "avif", "ico", "svg", "bmp", "tif", "tiff",
  "woff", "woff2", "ttf", "otf", "eot",
  "mp3", "wav", "ogg", "flac", "aac", "m4a",
  "mp4", "webm", "mov", "avi", "mkv",
])

const STYLE_EXTS = new Set([
  "css", "scss", "sass", "less", "styl", "pcss", "postcss",
])

const REPO_META_NAMES = new Set([
  ".gitignore", ".gitattributes", ".editorconfig", ".mailmap", ".gitkeep", ".keep",
])

const LOCK_OR_DEP_NAMES = new Set([
  "package.json", "package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml",
  "bun.lock", "bun.lockb", "cargo.toml", "cargo.lock", "go.mod", "go.sum", "go.work", "go.work.sum",
  "requirements.txt", "pipfile", "pipfile.lock", "pyproject.toml", "poetry.lock", "uv.lock",
  "gemfile", "gemfile.lock", "composer.json", "composer.lock", "pubspec.yaml", "pubspec.lock",
  "packages.lock.json", "gradle.lockfile", "build.gradle", "build.gradle.kts", "settings.gradle",
  "settings.gradle.kts", "pom.xml", "mix.exs", "mix.lock", "flake.nix", "flake.lock",
  "paket.lock", "podfile", "podfile.lock", "package.resolved", "package.swift", "deno.lock", "deno.json", "deno.jsonc",
])

const DEP_EXTS = new Set(["csproj", "fsproj", "vbproj", "gemspec", "podspec"])

const SECRET_EXTS = new Set(["pem", "key", "p12", "pfx", "jks", "keystore", "crt", "cer", "asc", "gpg"])

const DEPLOY_NAMES = new Set([
  "dockerfile", "containerfile", "procfile", "caddyfile", "makefile", "justfile", "rakefile",
  "fly.toml", "vercel.json", "netlify.toml", "render.yaml", "railway.json", "railway.toml",
  "wrangler.toml", "wrangler.json", "wrangler.jsonc", "firebase.json", "app.yaml",
  "cloudbuild.yaml", "buildspec.yml", "samconfig.toml", "serverless.yml", "serverless.yaml",
  "nginx.conf", "kustomization.yaml", "kustomization.yml", "chart.yaml", "helmfile.yaml",
  "docker-compose.yml", "docker-compose.yaml", "compose.yml", "compose.yaml",
])

const DEPLOY_EXTS = new Set(["tf", "tfvars", "hcl", "service", "socket", "timer", "dockerfile"])

const CONFIG_EXTS = new Set(["ini", "cfg", "conf", "properties", "toml", "yaml", "yml", "env"])

const DB_BINARY_EXTS = new Set(["db", "sqlite", "sqlite3", "mdb", "dump"])

const CODE_EXTS = new Set([
  "js", "jsx", "ts", "tsx", "mjs", "cjs", "mts", "cts",
  "html", "htm", "vue", "svelte", "astro", "ejs", "hbs", "handlebars", "pug", "njk", "twig", "erb", "jinja", "jinja2", "liquid", "xml", "xhtml", "webmanifest",
  "py", "pyi", "rb", "go", "rs", "java", "kt", "kts", "scala", "cs", "fs", "vb", "php",
  "c", "h", "cc", "cpp", "cxx", "hpp", "hh", "m", "mm", "swift", "dart",
  "ex", "exs", "erl", "hrl", "clj", "cljs", "hs", "ml", "mli", "lua", "pl", "pm", "r", "jl", "zig", "nim", "v", "sol", "blood",
  "sh", "bash", "zsh", "fish", "ps1", "bat", "cmd",
  "sql", "prisma", "graphql", "gql", "proto", "avro", "thrift",
  "json", "jsonc", "json5", "csv", "tsv",
])

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/^\/+/, "")
}

function splitWords(s: string): string[] {
  return s
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
}

function baseName(p: string): string {
  const norm = normalizePath(p)
  const idx = norm.lastIndexOf("/")
  return idx >= 0 ? norm.slice(idx + 1) : norm
}

function extOf(p: string): string {
  const b = baseName(p).toLowerCase()
  const dot = b.lastIndexOf(".")
  if (dot <= 0) return ""
  return b.slice(dot + 1)
}

function stemOf(p: string): string {
  const b = baseName(p).toLowerCase()
  const dot = b.lastIndexOf(".")
  return dot <= 0 ? b : b.slice(0, dot)
}

function isTestPath(p: string): boolean {
  const norm = normalizePath(p).toLowerCase()
  if (/(^|\/)(__tests__|__mocks__|__fixtures__|test|tests|spec|specs|e2e|cypress|playwright|fixtures|mocks)(\/|$)/.test(norm)) return true
  const b = baseName(norm)
  if (/\.(test|spec|e2e|cy|stories)\.[^./]+$/.test(b)) return true
  if (/_(test|spec)\.[^./]+$/.test(b)) return true
  if (/\.snap$/.test(b)) return true
  if (/^test_[^/]+\.py$/.test(b)) return true
  return false
}

function isDocPath(p: string): boolean {
  const ext = extOf(p)
  if (DOC_EXTS.has(ext)) return true
  const stem = stemOf(p)
  if (!ext && DOC_NAMES.has(stem)) return true
  return false
}

function isMediaPath(p: string): boolean {
  return MEDIA_EXTS.has(extOf(p))
}

function isStylePath(p: string): boolean {
  return STYLE_EXTS.has(extOf(p))
}

function isHarmlessPath(p: string): boolean {
  const b = baseName(p).toLowerCase()
  return isTestPath(p) || isDocPath(p) || isMediaPath(p) || isStylePath(p) || REPO_META_NAMES.has(b)
}

function isDepOrLockPath(p: string): boolean {
  const b = baseName(p).toLowerCase()
  if (LOCK_OR_DEP_NAMES.has(b)) return true
  if (/^requirements[-_.].*\.txt$/.test(b)) return true
  if (/\.lock$/.test(b) || /\.lockfile$/.test(b)) return true
  if (DEP_EXTS.has(extOf(p))) return true
  return false
}

function isDeployPath(p: string): boolean {
  const norm = normalizePath(p).toLowerCase()
  const b = baseName(norm)
  const ext = extOf(norm)
  if (DEPLOY_NAMES.has(b) || DEPLOY_EXTS.has(ext)) return true
  if (/^dockerfile\./.test(b) || /^docker-compose\..*\.ya?ml$/.test(b) || /^compose\..*\.ya?ml$/.test(b)) return true
  if (/(^|\/)(\.github\/workflows|\.gitlab-ci|infra|terraform|tofu|k8s|kubernetes|helm|ansible|deploy|deployment|ops|ci)(\/|$)/.test(norm)) return true
  return false
}

function isConfigOrSecretPath(p: string): boolean {
  const norm = normalizePath(p).toLowerCase()
  const b = baseName(norm)
  const ext = extOf(norm)
  if (SECRET_EXTS.has(ext)) return true
  if (b === ".env" || b.startsWith(".env.") || b.endsWith(".env")) return true
  if (b === ".npmrc" || b.startsWith(".yarnrc") || b === ".tool-versions" || b === ".nvmrc" || b === ".htaccess" || b === "web.config") return true
  if (CONFIG_EXTS.has(ext)) return true
  if (/(^|\/)(config|configs|settings|secrets?)(\/|$)/.test(norm)) return true
  if (/(^|[._-])(config|settings|secret|secrets|appsettings|env)([._-]|$)/.test(stemOf(norm))) return true
  return false
}

function isMinifiedPath(p: string): boolean {
  const b = baseName(p).toLowerCase()
  return /\.min\.(js|mjs|cjs|ts)$/.test(b) || /\.bundle\.(js|mjs|cjs)$/.test(b)
}

function isKnownCodePath(p: string): boolean {
  return CODE_EXTS.has(extOf(p))
}

function hasMinifiedLine(lines: readonly string[]): boolean {
  for (const line of lines) {
    if (line.length >= MINIFIED_LINE_LEN) {
      const spaces = (line.match(/\s/g) ?? []).length
      if (spaces / line.length < 0.08) return true
    }
  }
  return false
}

// --- Strong sign detection ---

const PAYMENT_PATH_WORDS = new Set([
  "payment", "payments", "payout", "payouts", "billing", "checkout",
  "stripe", "paypal", "braintree", "adyen", "paddle", "lemonsqueezy",
  "mercadopago", "mollie", "klarna", "razorpay", "chargebee", "recurly",
  "invoice", "invoices", "invoicing", "refund", "refunds",
  "subscription", "subscriptions", "pricing", "price", "prices",
])

const TAX_PATH_WORDS = new Set([
  "tax", "taxes", "taxation", "taxable", "salestax", "vat", "gst", "hst",
  "withholding", "avalara", "taxjar", "icms", "nfse", "nfe", "fiscal",
])

const SIGNIN_PATH_WORDS = new Set([
  "auth", "authn", "authz", "login", "logout", "signin", "signout", "signup",
  "session", "sessions", "password", "passwords", "passwd",
  "oauth", "oauth2", "oidc", "sso", "saml", "jwt", "rbac", "acl",
  "role", "roles", "permission", "permissions", "credential", "credentials",
  "mfa", "totp", "webauthn", "passkey", "passkeys", "csrf",
])

const NON_AUTH_TOKEN_PREFIX = new Set([
  "design", "color", "colour", "theme", "css", "style", "styles", "ui",
  "max", "min", "prompt", "input", "output", "context", "ast", "lex", "lexer", "syntax",
])

function hasAuthTokenWord(words: readonly string[]): boolean {
  for (let i = 0; i < words.length; i++) {
    const w = words[i]!
    if (w !== "token" && w !== "tokens") continue
    const prev = i > 0 ? words[i - 1]! : ""
    const next = i + 1 < words.length ? words[i + 1]! : ""
    if (NON_AUTH_TOKEN_PREFIX.has(prev) || NON_AUTH_TOKEN_PREFIX.has(next)) continue
    return true
  }
  return false
}

const DATA_PATH_STRONG_WORDS = new Set([
  "migration", "migrations", "migrate", "prisma", "drizzle", "alembic",
  "flyway", "liquibase", "knex", "typeorm", "sequelize", "database", "db",
  "sqlite", "postgres", "postgresql", "mysql", "mongodb",
])

const DATA_PATH_UNSURE_WORDS = new Set([
  "store", "stores", "storage", "repo", "repos", "repository", "repositories",
  "redis", "valkey", "firestore", "dynamodb", "supabase", "terrascale", "dbcontext", "datacontext",
])

function isDataUnsurePath(p: string): boolean {
  if (isHarmlessPath(p)) return false
  return splitWords(p).some(w => DATA_PATH_UNSURE_WORDS.has(w))
}

/** Strong area classification from a file path alone (ignoring docs/tests/styles/media). */
export function pathAreas(p: string): TouchArea[] {
  if (isHarmlessPath(p)) return []
  const norm = normalizePath(p).toLowerCase()
  const ext = extOf(norm)
  const words = splitWords(p)
  const out: TouchArea[] = []

  if (words.some(w => PAYMENT_PATH_WORDS.has(w))) out.push("payments")
  if (words.some(w => TAX_PATH_WORDS.has(w))) out.push("taxes")
  if (words.some(w => SIGNIN_PATH_WORDS.has(w)) || hasAuthTokenWord(words)) out.push("signin")
  if (
    ext === "sql" || ext === "prisma" || DB_BINARY_EXTS.has(ext)
    || words.some(w => DATA_PATH_STRONG_WORDS.has(w))
    || /(^|\/)schema\.(sql|prisma|ts|js|py|rb|go|rs)$/.test(norm)
  ) {
    out.push("data")
  }
  return out
}

const PAYMENT_LINE_RE = /\b(stripe|paypal|braintree|adyen|paddle|lemon_?squeezy|mercadopago|mollie|klarna|razorpay|chargebee|recurly|payment_?intents?|checkout\.sessions?|createCheckoutSession|payments?|payouts?|billing|checkout|invoices?|invoicing|refunds?|chargebacks?|subscriptions?|credit_?card|card_?number|unit_?price|unit_?amount|base_?price|total_?price|price_?id|price_?cents|amount_?cents|pricing|prices?|subtotal|discount_?amount|coupon_?code|billing_?cycle)\b/i

const TAX_LINE_RE = /\b(taxes?|taxable|taxation|tax_?rates?|tax_?id|tax_?code|tax_?amount|tax_?exempt|sales_?tax|value_?added_?tax|vat|vat_?rate|vat_?id|vat_?number|gst|gst_?rate|hst|withholding_?tax|avalara|taxjar|reverse_?charge|icms|nfse)\b/i

const SIGNIN_LINE_RE = /\b(login|log_?in|logout|log_?out|sign_?in|sign_?out|sign_?up|authenticate|authentication|authorize|authorization|oauth2?|oidc|openid|saml|sso|jwt|jsonwebtoken|jose|bcrypt|scrypt|argon2|pbkdf2|passwd|passwords?|passphrase|session_?id|session_?token|session_?cookie|express-session|iron-session|next-auth|lucia|clerk|auth0|cognito|okta|keycloak|set-cookie|httponly|samesite|rbac|acl|user_?roles?|has_?role|require_?role|is_?admin|permissions?|mfa|totp|2fa|webauthn|passkeys?|csrf_?token|access_?token|refresh_?token|id_?token|auth_?token|bearer_?token|api_?token|verify_?token|sign_?token|create_?session|destroy_?session|sessions?)\b/i

const DATA_RECEIVER = String.raw`(?:_?[dD][bB]|tx|trx|txn|_?[dD]atabase|_?[dD]atastore|_?[dD]bContext|_?[dD]ataContext|_?[eE]fContext|[dD]ataSource|[eE]ntityManager|[uU]nitOfWork|uow|[pP]risma|drizzle|knex|sequelize|mongoose|mongo|sqlite|postgres|mysql|dynamo(?:db)?|firestore|supabase|terrascale|redis|valkey|ioredis|memcached|kv|_?[sS]tore|_?[sS]torage|_?[rR]epo|_?[rR]epository|(?:(?!localStorage\b|sessionStorage\b)_?[a-zA-Z0-9]+(?:Db|DB|_db|Database|_database|DbContext|DataContext|_db_context|Store|_store|Storage|_storage|Repo|_repo|Repository|_repository|Dao|_dao|Collection|_collection|DbSet))|(?:redis|mongo|pg|sql|db|dynamo|firestore|supabase|prisma|drizzle|kv)[A-Z_]\w*)`
const CALL_ARGS = String.raw`\((?:[^()\r\n]|\([^()\r\n]*\))*\)`
const CHAIN_SEG = String.raw`(?:\.[A-Za-z_$]\w*(?:<[^<>\r\n]*>)?(?:${CALL_ARGS})?)`
const DATA_CHAIN = String.raw`(?:^|[^A-Za-z0-9_$])${DATA_RECEIVER}(?:<[^<>\r\n]*>)?(?:${CALL_ARGS})?${CHAIN_SEG}{0,3}`

const DATA_DELETE_METHODS = String.raw`(?:delete|Delete|deleteOne|DeleteOne|deleteMany|DeleteMany|deleteAll|DeleteAll|deleteById|DeleteById|deleteRange|DeleteRange|deleteAsync|DeleteAsync|deleteOneAsync|DeleteOneAsync|deleteManyAsync|DeleteManyAsync|deleteByIdAsync|DeleteByIdAsync|remove|Remove|removeOne|RemoveOne|removeMany|RemoveMany|removeRange|RemoveRange|removeById|RemoveById|removeAsync|RemoveAsync|destroy|Destroy|destroyAll|DestroyAll|purge|Purge|erase|Erase|truncate|Truncate|drop|Drop|del|Del|DEL|unlink|Unlink|UNLINK|hdel|HDEL|srem|SREM|zrem|ZREM|lrem|LREM|flushdb|flushDb|FLUSHDB|flushall|flushAll|FLUSHALL|clear|Clear|wipe|Wipe|findOneAndDelete|findByIdAndDelete|findOneAndRemove|findByIdAndRemove|deleteItem|DeleteItem|batchDelete|BatchDelete|executeDelete|ExecuteDelete|executeDeleteAsync|ExecuteDeleteAsync)`

const DATA_WRITE_METHODS = String.raw`(?:insert|Insert|insertOne|InsertOne|insertMany|InsertMany|insertInto|InsertInto|insertAsync|InsertAsync|create|Create|createOne|CreateOne|createMany|CreateMany|createAsync|CreateAsync|update|Update|updateOne|UpdateOne|updateMany|UpdateMany|updateRange|UpdateRange|updateAsync|UpdateAsync|upsert|Upsert|upsertOne|UpsertOne|upsertMany|UpsertMany|upsertAsync|UpsertAsync|patch|Patch|patchAsync|PatchAsync|replace|Replace|replaceOne|ReplaceOne|replaceAsync|ReplaceAsync|save|Save|saveOne|SaveOne|saveMany|SaveMany|saveAll|SaveAll|saveAsync|SaveAsync|saveChanges|SaveChanges|saveChangesAsync|SaveChangesAsync|persist|Persist|merge|Merge|put|Put|putItem|PutItem|putAsync|PutAsync|write|Write|writeAsync|WriteAsync|set|SET|setex|setEx|SETEX|psetex|PSETEX|setnx|setNx|SETNX|mset|mSet|MSET|msetnx|MSETNX|hset|hSet|HSET|hmset|HMSET|hsetnx|HSETNX|stringSet|StringSet|stringSetAsync|StringSetAsync|hashSet|HashSet|hashSetAsync|HashSetAsync|lpush|LPUSH|rpush|RPUSH|lset|LSET|sadd|SADD|zadd|ZADD|incr|INCR|incrby|INCRBY|decr|DECR|decrby|DECRBY|append|APPEND|expire|EXPIRE|pexpire|PEXPIRE|add|Add|addAsync|AddAsync|addRange|AddRange|addRangeAsync|AddRangeAsync|bulkWrite|BulkWrite|bulkInsert|BulkInsert|bulkUpdate|BulkUpdate|bulkCreate|BulkCreate|findOneAndUpdate|findByIdAndUpdate|findOneAndReplace|updateItem|UpdateItem|batchWrite|BatchWrite|executeUpdate|ExecuteUpdate|executeUpdateAsync|ExecuteUpdateAsync)`

const DATA_CHANGE_LINE_RE = /\b(CREATE\s+TABLE|ALTER\s+TABLE|CREATE\s+(?:UNIQUE\s+)?INDEX|ADD\s+COLUMN|RENAME\s+TABLE|RENAME\s+COLUMN|MODIFY\s+COLUMN|ALTER\s+COLUMN|CREATE\s+TYPE|ALTER\s+TYPE|CREATE\s+SCHEMA|CREATE\s+TRIGGER|INSERT\s+INTO|UPDATE\s+[`"\[\w.$]+\s+SET\b|UPSERT|REPLACE\s+INTO|MERGE\s+INTO|createTable|alterTable|addColumn|renameColumn|changeColumn|addIndex|createIndex|defineTable|defineCollection|pgTable|mysqlTable|sqliteTable|createSchema|op\.create_table|op\.add_column|op\.alter_column|migrations\.CreateModel|migrations\.AddField|migrations\.AlterField|migrations\.RunSQL|migrations\.RunPython|bulkWrite|updateMany|updateOne|findOneAndUpdate|findByIdAndUpdate|replaceOne|insertMany|insertOne|insertInto|updateTable|backfill|rewriteRecords?|migrateData|knex\.schema|queryInterface\.(?:createTable|addColumn|changeColumn|renameColumn|bulkInsert|bulkUpdate)|db\.(?:run|exec)\s*\(|sql\.exec\s*\()/i

const DATA_DELETE_SQL_RE = /\b(DROP\s+(?:TABLE|COLUMN|SCHEMA|DATABASE|INDEX|VIEW|MATERIALIZED\s+VIEW|COLLECTION|TRIGGER|TYPE|CONSTRAINT)\b|TRUNCATE\s+TABLE\b|DELETE\s+(?:LOW_PRIORITY\s+|QUICK\s+|IGNORE\s+)?FROM\b|ALTER\s+TABLE\s+\S+\s+DROP\b)/i

const DATA_DELETE_SQL_UPPER_RE = /\b(?:TRUNCATE\s+(?:ONLY\s+)?[`"\[\w.$]+|DELETE\s+[`"\[\w.]+\s+FROM\b)/

const DATA_DELETE_METHOD_RE = /\b(dropTable|dropColumn|removeColumn|dropSchema|dropCollection|dropDatabase|truncateTable|migrations\.DeleteModel|migrations\.RemoveField|op\.drop_table|op\.drop_column|Schema\.drop(?:IfExists)?|queryInterface\.(?:dropTable|removeColumn)|deleteFrom|deleteOne|deleteMany|deleteAll|deleteById|deleteByIds|deleteWhere|delete_by_id|delete_many|delete_all|destroyAll|destroy_all|bulkDelete|bulkDestroy|softDelete|nativeDelete|newDelete|executeDelete(?:Async)?|findOneAndDelete|findByIdAndDelete|findOneAndRemove|findByIdAndRemove|removeMany|removeAll|removeRange|deleteDoc|purgeAll|wipeData|deleteRecords?|purgeRecords?|eraseRecords?|deleteOrders?|removeOrders?|purgeOrders?)\b/i

const DATA_DELETE_RECEIVER_RE = /\b(?:(?!localStorage\b|sessionStorage\b)[a-zA-Z_]\w*(?:Db|Database|Store|Storage|Repo|Repository|Dao|Collection|Table|Model|Prisma|Drizzle|Knex|Supabase|Firestore|Mongo|Mongoose|Sqlite|Dynamo|DbContext|DataContext|Tx|Trx|Txn)|db|database|tx|trx|txn|sql|knex|prisma|drizzle|orm|store|storage|collection|coll|col|table|repo|repository|dao|entityManager|em|queryBuilder|qb|supabase|firestore|mongo|mongoose|sqlite|pg|pool|conn|connection|cursor|session|diesel|dbClient|docClient|sqlClient|pgClient|mongoClient|terrascale|orders)\s*(?:\([^)]*\))?\s*(?:\.|::|->)\s*(?:[a-zA-Z_]\w*(?:\([^)]*\))?\s*(?:\.|::|->)\s*){0,2}(?:delete|del|remove|destroy|purge|truncate|wipe|drop|erase)\s*\(/i

const DATA_DELETE_CHAIN_RE = /(?:\.|::|->)\s*(?:where|andWhere|orWhere|filter|filter_by|from|eq|neq|in|match|table|all)\s*\([^)]*\)\s*(?:\.|->)\s*(?:delete|del|delete_all|destroy|destroy_all|remove)\s*\(/i

const DATA_DELETE_MODEL_RE = /\b(?!Map\b|Set\b|WeakMap\b|WeakSet\b|Reflect\b|Object\b|Array\b|Headers\b|FormData\b|URLSearchParams\b|Caches\b|Cache\b|Document\b|Element\b|Node\b|Window\b|Console\b)[A-Z][A-Za-z0-9_]*(?:\.|::)(?:delete|destroy|del|delete_all|destroy_all)\s*\(/

const DATA_DELETE_BARE_DEL_RE = /(?<![.\w])del\s*\(\s*["'`]/

const DATA_DELETE_RES: readonly RegExp[] = [
  ...CALL_DELETE_RES,
  DATA_DELETE_SQL_RE,
  DATA_DELETE_SQL_UPPER_RE,
  DATA_DELETE_METHOD_RE,
  DATA_DELETE_RECEIVER_RE,
  DATA_DELETE_CHAIN_RE,
  DATA_DELETE_MODEL_RE,
  DATA_DELETE_BARE_DEL_RE,
  /\b(?:ExecuteDelete(?:Async)?|RemoveRange|BulkDelete(?:Async)?|DeleteById(?:Async)?|FindOneAndDelete|FindByIdAndDelete|FindOneAndRemove|FindByIdAndRemove)\s*\(/i,
  new RegExp(String.raw`${DATA_CHAIN}\.${DATA_DELETE_METHODS}(?:<[^<>\r\n]*>)?\s*\(`),
  new RegExp(String.raw`\.collection\s*${CALL_ARGS}${CHAIN_SEG}{0,2}\.(?:delete|deleteOne|deleteMany|remove|removeOne|removeMany|drop|truncate|purge|destroy|del)\s*\(`, "i"),
  /\.objects\b[^\r\n;]*\.delete\s*\(/,
  /(?:^|[^.\w$])remove(?:<[^<>\r\n]*>)?\s*\(\s*["'`][a-z_][a-z0-9_-]*["'`]\s*,/,
]

function matchesDataDelete(text: string, ruby = false): boolean {
  return DATA_DELETE_RES.some(re => re.test(text)) || (ruby && RUBY_DELETE_RES.some(re => re.test(text)))
}

const DATA_CHANGE_RES: readonly RegExp[] = [
  ...CALL_CHANGE_RES,
  DATA_CHANGE_LINE_RE,
  /\b(?:SaveChanges(?:Async)?|ExecuteUpdate(?:Async)?|AddRange(?:Async)?|UpdateRange|BulkInsert(?:Async)?|BulkUpdate(?:Async)?|BulkMerge(?:Async)?|SaveOrUpdate(?:Async)?|SaveAndFlush)\s*\(/i,
  /\bsession\s*\.\s*(?:add|add_all|merge|commit)\s*\(/i,
  /\bknex\s*\([^)]*\)\s*(?:\.\s*[a-zA-Z_]\w*\s*\([^)]*\)\s*)*\.\s*(?:insert|update)\s*\(/i,
  new RegExp(String.raw`${DATA_CHAIN}\.${DATA_WRITE_METHODS}(?:<[^<>\r\n]*>)?\s*\(`),
  new RegExp(String.raw`\.collection\s*${CALL_ARGS}${CHAIN_SEG}{0,2}\.(?:insert|insertOne|insertMany|create|createOne|createMany|update|updateOne|updateMany|upsert|patch|replace|replaceOne|save|put|set|add|write|bulkWrite)\s*\(`, "i"),
  /\.objects\b[^\r\n;]*\.(?:create|update|bulk_create|bulk_update|get_or_create|update_or_create)\s*\(/,
  /(?:^|[^.\w$])(?:save(?:<[^<>\r\n]*>)?\s*\(\s*["'`][a-z_][a-z0-9_-]*["'`]\s*,|savePeople\s*\()/,
]

const DATA_UNSURE_RES: readonly RegExp[] = [
  ...CALL_UNSURE_RES,
  new RegExp(String.raw`${DATA_CHAIN}\.[A-Za-z_$]\w*(?:<[^<>\r\n]*>)?\s*\(`),
  /\.collection\s*\(/,
  /\.objects\s*\./,
  /(?:^|[^.\w$])(?:knex|drizzle)\s*\(/,
  /(?:^|[^.\w$])(?:sql|db)\s*`/,
  /\b(?:pool|conn|connection|cursor|stmt|statement|session)\s*\.\s*(?:query|execute|executemany|exec|run|all|get|prepare)\s*\(/i,
  /\bnew\s+(?:Database|PrismaClient|Pool|MongoClient|Redis|SupabaseClient|DynamoDBClient|DataSource)\s*\(/,
  /(?:^|[^.\w$])[a-z]\w*(?:Store|Storage|Repo|Repository|Database|Db)\s*\(/,
]

const FS_DELETE_CALL_RE = /(?:^|[^.\w$])(?:(?:fs(?:\.promises)?|fsp|File|Directory|os|shutil)\s*\.\s*)?(?:rmSync|rmdirSync|unlinkSync|rmtree|RemoveAll)\s*\(|(?:\b(?:fs(?:\.promises)?|fsp)\s*\.\s*(?:rm|rmdir|unlink)|\b(?:File|Directory)\s*\.\s*Delete|\bos\s*\.\s*(?:remove|unlink|rmdir)|Bun\.file\s*\([^()\r\n]*\)\s*\.\s*delete)\s*\(/
const FS_WRITE_CALL_RE = /\b(?:writeFileSync|appendFileSync|renameSync)\s*\(|\b(?:fs(?:\.promises)?|fsp)\s*\.\s*(?:writeFile|appendFile|rename)\s*\(|Bun\.write\s*\(/
const DATA_PATH_HINT_RE = /\b(?:data|store|storage|db|database|sqlite|sqlite3|state|records?|persist(?:ed|ence)?|uploads?|vault|ledger|backups?|ichor)(?:[_-]?(?:dir|folder|path|file|root|home|store|data))?\b|\.(?:db|sqlite|sqlite3|mdb|jsonl?|ndjson)\b/i
const DATA_PATH_CAMEL_RE = /[a-z0-9_](?:Data|Store|Storage|Db|Database|Sqlite)(?:Dir|Folder|Path|File|Root|Home)?\b/
const CANVAS_SAVE_RECEIVERS = new Set(["ctx", "context", "canvas", "c2d", "graphics", "g"])

function hasDataPathHint(line: string): boolean {
  return DATA_PATH_HINT_RE.test(line) || DATA_PATH_CAMEL_RE.test(line)
}

function hasModelSaveCall(line: string): boolean {
  for (const m of line.matchAll(/(\b[A-Za-z_]\w*|\))\s*\.\s*save\s*\(/g)) {
    if (!CANVAS_SAVE_RECEIVERS.has(m[1]!.toLowerCase())) return true
  }
  return false
}

type LineMatch = { areas: TouchArea[]; unsureAreas: TouchArea[]; deletesData: boolean }

function lineMatchesAreas(line: string, isDataPath: boolean, ruby: boolean): LineMatch {
  const areas: TouchArea[] = []
  const unsureAreas: TouchArea[] = []
  const words = splitWords(line)

  if (PAYMENT_LINE_RE.test(line) || words.some(w => PAYMENT_PATH_WORDS.has(w))) {
    areas.push("payments")
  }
  if (TAX_LINE_RE.test(line) || words.some(w => TAX_PATH_WORDS.has(w))) {
    areas.push("taxes")
  }
  if (SIGNIN_LINE_RE.test(line) || splitWords(withoutAriaRole(line)).some(w => SIGNIN_PATH_WORDS.has(w)) || hasAuthTokenWord(words)) {
    areas.push("signin")
  }
  const deletesData =
    matchesDataDelete(line, ruby)
    || (FS_DELETE_CALL_RE.test(line) && (isDataPath || hasDataPathHint(line)))
  const writesData =
    !deletesData && (
      DATA_CHANGE_RES.some(re => re.test(line))
      || (ruby && RUBY_CHANGE_RES.some(re => re.test(line)))
      || hasModelSaveCall(line)
      || (FS_WRITE_CALL_RE.test(line) && (isDataPath || hasDataPathHint(line)))
    )
  if (deletesData || writesData) {
    areas.push("data")
  } else if (DATA_UNSURE_RES.some(re => re.test(line)) || (ruby && RUBY_UNSURE_RES.some(re => re.test(line)))) {
    unsureAreas.push("data")
  }
  return { areas, unsureAreas, deletesData }
}

function scanLines(
  lines: readonly string[],
  isDataPath: boolean,
  ruby: boolean,
  onHit: (hit: LineMatch) => void,
) {
  let chain = ""
  for (const line of lines) {
    onHit(lineMatchesAreas(line, isDataPath, ruby))
    const trimmed = line.trim()
    if (trimmed.startsWith(".") && chain && !/[;{}]$/.test(chain) && chain.length < 400) {
      chain += trimmed
      onHit(lineMatchesAreas(chain, isDataPath, ruby))
    } else {
      chain = trimmed.slice(0, 400)
    }
  }
}

function isSchemaFile(p: string): boolean {
  const norm = normalizePath(p).toLowerCase()
  const ext = extOf(norm)
  return ext === "prisma" || /(^|\/)schema\.sql$/.test(norm)
}

function looksLikeSchemaFieldLine(line: string): boolean {
  const t = line.trim()
  if (!t || t.startsWith("//") || t.startsWith("--") || t.startsWith("/*") || t.startsWith("*") || t.startsWith("}") || t.startsWith(")")) return false
  return /^[a-zA-Z_][a-zA-Z0-9_]*\s+[A-Za-z]/.test(t)
}

// --- Pure analysis ---

function addPath(list: string[], path: string) {
  const clean = hide(path).slice(0, 200)
  if (clean && !list.includes(clean) && list.length < MAX_PATHS_PER_AREA) list.push(clean)
}

/** Creates an all-unsure notice when reading from Git failed or was unusable. */
export function unsureNotice(commit: string, incomplete: string, at = Date.now()): QuestNotice {
  const areas = {} as Record<TouchArea, TouchCheck>
  for (const k of TOUCH_AREAS) {
    areas[k] = { state: "unsure", reason: GLOBAL_UNSURE_REASON.incomplete }
  }
  return {
    commit,
    at,
    areas,
    takeBack: { state: "unsure", reason: "Ichor is not sure whether stored data or payments are changed." },
    incomplete,
  }
}

/**
 * Pure classifier over changed files (path, oldPath, status, added/removed lines, binary, truncated, usedBy).
 * Never returns `no` when the reading is incomplete, and never stores source lines or secrets.
 */
export function analyzeChanges(input: TouchInput): QuestNotice {
  const at = input.at ?? Date.now()
  const yesFiles: Record<TouchArea, string[]> = { payments: [], taxes: [], signin: [], data: [] }
  const unsureFiles: Record<TouchArea, string[]> = { payments: [], taxes: [], signin: [], data: [] }
  const unsureReason: Partial<Record<TouchArea, string>> = {}
  let dataDeleted = false
  let incomplete = input.incomplete?.trim() || undefined

  const markYes = (area: TouchArea, path: string) => {
    addPath(yesFiles[area], path)
  }
  const markUnsure = (area: TouchArea, reason: string, path?: string) => {
    if (!unsureReason[area]) unsureReason[area] = reason
    if (path) addPath(unsureFiles[area], path)
  }
  const markAllUnsure = (reason: string, path?: string) => {
    for (const k of TOUCH_AREAS) markUnsure(k, reason, path)
  }

  for (const file of input.files) {
    const path = file.path
    const oldPath = file.oldPath
    const added = file.added ?? []
    const removed = file.removed ?? []
    const allLines = [...added, ...removed]

    if (file.truncated) {
      incomplete ??= "The diff was too large to read completely."
      markAllUnsure(GLOBAL_UNSURE_REASON.incomplete, path)
    }

    // Harmless categories alone (documents, tests, pictures/media, pure styles, repo meta) never trigger yes or unsure.
    const bothHarmless = isHarmlessPath(path) && (!oldPath || isHarmlessPath(oldPath))
    if (bothHarmless) continue

    // Check database binary files directly (e.g. .sqlite, .db).
    if (DB_BINARY_EXTS.has(extOf(path)) || (oldPath && DB_BINARY_EXTS.has(extOf(oldPath)))) {
      markYes("data", path)
      if (file.status === "D") dataDeleted = true
      continue
    }

    // Binary non-media file -> binary code -> unsure.
    if (file.binary) {
      markAllUnsure(GLOBAL_UNSURE_REASON.binary, path)
      continue
    }

    // Minified code -> unsure (still check paths for strong signs).
    const minified = isMinifiedPath(path) || hasMinifiedLine(allLines)
    if (minified) {
      markAllUnsure(GLOBAL_UNSURE_REASON.binary, path)
    }

    // Dependency / lock, deploy / container, settings / secrets -> weak signs (unsure).
    const isDep = isDepOrLockPath(path) || (!!oldPath && isDepOrLockPath(oldPath))
    const isDeploy = isDeployPath(path) || (!!oldPath && isDeployPath(oldPath))
    const isCfg = isConfigOrSecretPath(path) || (!!oldPath && isConfigOrSecretPath(oldPath))
    if (isDep) markAllUnsure(GLOBAL_UNSURE_REASON.deps, path)
    else if (isDeploy) markAllUnsure(GLOBAL_UNSURE_REASON.deploy, path)
    else if (isCfg) markAllUnsure(GLOBAL_UNSURE_REASON.config, path)
    else if (!isKnownCodePath(path) && (!oldPath || !isKnownCodePath(oldPath))) {
      markAllUnsure(GLOBAL_UNSURE_REASON.unknown, path)
    }

    // Strong path signs (on both new path and old path for renames).
    let isDataPath = false
    for (const candidate of oldPath ? [path, oldPath] : [path]) {
      const areasForPath = pathAreas(candidate)
      for (const area of areasForPath) markYes(area, path)
      if (areasForPath.includes("data")) isDataPath = true
      if (isDataUnsurePath(candidate)) {
        isDataPath = true
        markUnsure("data", DATA_UNSURE_REASON, path)
      }
    }

    // Strong line signs (added and removed, plus multi-line SQL/ORM chains).
    if (!isDep) {
      scanLines(added, isDataPath, isRubyPath(path), hit => {
        for (const area of hit.areas) markYes(area, path)
        for (const area of hit.unsureAreas) markUnsure(area, DATA_UNSURE_REASON, path)
        if (hit.deletesData) dataDeleted = true
      })
      if (added.length > 1) {
        const addedBlock = added.join("\n")
        if (matchesDataDelete(addedBlock)) {
          markYes("data", path)
          dataDeleted = true
        } else if (DATA_CHANGE_LINE_RE.test(addedBlock)) {
          markYes("data", path)
        }
      }
      scanLines(removed, isDataPath, isRubyPath(path), hit => {
        for (const area of hit.areas) markYes(area, path)
        for (const area of hit.unsureAreas) markUnsure(area, DATA_UNSURE_REASON, path)
      })
      for (const line of removed) {
        // Deleting a column/field definition from a schema file drops stored data when applied.
        if (isSchemaFile(path) && looksLikeSchemaFieldLine(line)) {
          markYes("data", path)
          const fieldName = line.trim().split(/\s+/)[0]
          const stillPresent = fieldName && added.some(a => a.trim().startsWith(`${fieldName} `) || a.trim().startsWith(`${fieldName}\t`))
          if (!stillPresent) dataDeleted = true
        }
      }
      if (removed.length > 1) {
        const removedBlock = removed.join("\n")
        if (matchesDataDelete(removedBlock) || DATA_CHANGE_LINE_RE.test(removedBlock)) {
          markYes("data", path)
        }
      }
    }

    // 1-step reverse dependency check: changed file used by a payment, tax, sign-in or data file.
    if (file.usedBy?.length) {
      for (const caller of file.usedBy) {
        if (!caller || isHarmlessPath(caller)) continue
        for (const area of pathAreas(caller)) {
          markUnsure(area, USED_BY_REASON[area], path)
        }
        if (isDataUnsurePath(caller)) {
          markUnsure("data", USED_BY_REASON.data, path)
        }
      }
    }
  }

  // Incomplete reading may NEVER give `no`.
  if (incomplete) {
    markAllUnsure(GLOBAL_UNSURE_REASON.incomplete)
  }

  const areas = {} as Record<TouchArea, TouchCheck>
  for (const k of TOUCH_AREAS) {
    if (yesFiles[k].length > 0) {
      const reason = k === "data" && dataDeleted ? DATA_DELETE_REASON : YES_REASON[k]
      areas[k] = { state: "yes", reason, files: yesFiles[k] }
    } else if (unsureReason[k]) {
      areas[k] = {
        state: "unsure",
        reason: unsureReason[k]!,
        ...(unsureFiles[k].length > 0 && { files: unsureFiles[k] }),
      }
    } else {
      areas[k] = { state: "no", reason: NO_REASON[k] }
    }
  }

  const takeBack = decideTakeBack(areas, dataDeleted, Boolean(incomplete))
  return {
    commit: input.commit,
    at,
    areas,
    takeBack,
    ...(incomplete && { incomplete }),
  }
}

function decideTakeBack(
  areas: Record<TouchArea, TouchCheck>,
  dataDeleted: boolean,
  incomplete: boolean,
): { state: TakeBackAnswer; reason: string } {
  if (dataDeleted) {
    return { state: "no", reason: "Stored data is deleted or dropped and does not come back." }
  }
  if (incomplete || areas.data.state === "unsure" || areas.payments.state === "unsure") {
    return { state: "unsure", reason: "Ichor is not sure whether stored data or payments are changed." }
  }
  if (areas.data.state === "yes" && areas.payments.state === "yes") {
    return { state: "partly", reason: "Changed stored data does not come back, and payments already made stay." }
  }
  if (areas.data.state === "yes") {
    return { state: "partly", reason: "Changed stored data does not come back." }
  }
  if (areas.payments.state === "yes") {
    return { state: "partly", reason: "Payments already made stay." }
  }
  return { state: "yes", reason: "No stored data or payments are touched." }
}

// --- Git reader (bounded output, safe path quoting) ---

const GIT_READ_SCRIPT = `
git cat-file -e "$COMMIT^{commit}" 2>/dev/null || git fetch -q origin "$COMMIT" 2>/dev/null || true
if ! target=$(git rev-parse -q --verify "$COMMIT^{commit}" 2>/dev/null); then
  echo "@err commit not found"
  exit 0
fi
if ! base=$(git merge-base "origin/$MAIN" "$target" 2>/dev/null); then
  echo "@err merge-base failed"
  exit 0
fi
if ! base_tree=$(git rev-parse -q --verify "$base^{tree}" 2>/dev/null) || ! commit_tree=$(git rev-parse -q --verify "$target^{tree}" 2>/dev/null); then
  echo "@err tree not found"
  exit 0
fi
if [ "$target" = "$base" ]; then
  echo "@same_base"
elif [ "$base_tree" != "$commit_tree" ]; then
  echo "@trees_differ"
fi

b64() { printf '%s' "$1" | base64 | tr -d '\\r\\n'; }

tmpn=$(mktemp)
tmpf=$(mktemp)
tmpd=$(mktemp)
tmpg=$(mktemp)
trap 'rm -f "$tmpn" "$tmpf" "$tmpd" "$tmpd.cut" "$tmpg"' EXIT

# 1. Numstat (NUL-delimited) to detect binary files cleanly.
set +e
git diff --no-textconv -M --numstat -z "$base" "$target" 2>/dev/null | head -c 262145 > "$tmpn"
g_rc=\${PIPESTATUS[0]}
h_rc=\${PIPESTATUS[1]}
set -e
nsz=$(wc -c < "$tmpn" | tr -d '[:space:]')
if [ "$h_rc" -ne 0 ] || { [ "$nsz" -le 262144 ] && [ "$g_rc" -ne 0 ]; }; then
  echo "@err numstat failed"
  exit 0
fi
if [ "$nsz" -gt 262144 ]; then
  echo "@cut numstat"
else
  printf '@numstat %s\\n' "$(base64 < "$tmpn" | tr -d '\\r\\n')"
fi

# 2. Name-status (NUL-delimited) with explicit exit-code check and bounded file count.
set +e
git diff -M --name-status -z "$base" "$target" 2>/dev/null | head -c 262145 > "$tmpf"
g_rc=\${PIPESTATUS[0]}
h_rc=\${PIPESTATUS[1]}
set -e
fsz=$(wc -c < "$tmpf" | tr -d '[:space:]')
if [ "$h_rc" -ne 0 ] || { [ "$fsz" -le 262144 ] && [ "$g_rc" -ne 0 ]; }; then
  echo "@err name-status failed"
  exit 0
fi
if [ "$fsz" -gt 262144 ]; then
  echo "@cut files"
fi
statuses=()
paths=()
oldpaths=()
count=0
while IFS= read -r -d '' st; do
  case "$st" in
    R*|C*)
      IFS= read -r -d '' op || break
      IFS= read -r -d '' np || break
      ;;
    *)
      op=""
      IFS= read -r -d '' np || break
      ;;
  esac
  count=$((count + 1))
  if [ "$count" -le "$MAX_FILES" ]; then
    statuses+=("\${st:0:1}")
    paths+=("$np")
    oldpaths+=("$op")
  else
    echo "@cut files"
    break
  fi
done < "$tmpf"
if [ "$count" -eq 0 ] && [ "$target" != "$base" ]; then
  echo "@err empty diff"
  exit 0
fi

# 3. Per-file bounded diff + bounded 1-step git grep for callers.
total_diff=0
grepped=0
for i in "\${!paths[@]}"; do
  st="\${statuses[$i]}"
  np="\${paths[$i]}"
  op="\${oldpaths[$i]}"
  trunc=0
  if [ "$total_diff" -ge "$MAX_TOTAL_DIFF" ]; then
    : > "$tmpd"
    sz=0
    trunc=1
    echo "@cut diff"
  else
    if [ -n "$op" ]; then
      diff_paths=("$op" "$np")
    else
      diff_paths=("$np")
    fi
    set +e
    git -c core.quotePath=false --literal-pathspecs diff --no-textconv -M --no-ext-diff -U0 --no-color "$base" "$target" -- "\${diff_paths[@]}" 2>/dev/null | head -c "$((MAX_FILE_DIFF + 1))" > "$tmpd"
    g_rc=\${PIPESTATUS[0]}
    h_rc=\${PIPESTATUS[1]}
    set -e
    sz=$(wc -c < "$tmpd" | tr -d '[:space:]')
    if [ "$h_rc" -ne 0 ] || { [ "$sz" -le "$MAX_FILE_DIFF" ] && [ "$g_rc" -ne 0 ]; }; then
      echo "@err diff failed"
      exit 0
    fi
    if [ "$sz" -gt "$MAX_FILE_DIFF" ]; then
      trunc=1
      head -c "$MAX_FILE_DIFF" "$tmpd" > "$tmpd.cut" && mv "$tmpd.cut" "$tmpd"
      sz=$MAX_FILE_DIFF
    fi
    if [ $((total_diff + sz)) -gt "$MAX_TOTAL_DIFF" ]; then
      rem=$((MAX_TOTAL_DIFF - total_diff))
      [ "$rem" -lt 0 ] && rem=0
      trunc=1
      echo "@cut diff"
      if [ "$rem" -gt 0 ]; then
        head -c "$rem" "$tmpd" > "$tmpd.cut" && mv "$tmpd.cut" "$tmpd"
        sz=$rem
      else
        : > "$tmpd"
        sz=0
      fi
    fi
    total_diff=$((total_diff + sz))
  fi
  printf '@f %s %s %s %s %s\\n' "$i" "$st" "$trunc" "$(b64 "$np")" "$(b64 "$op")"
  if [ "$sz" -gt 0 ]; then
    printf '@d %s %s\\n' "$i" "$(base64 < "$tmpd" | tr -d '\\r\\n')"
  fi

  # 1-step grep for non-trivial code filenames (skip harmless extensions & newlines).
  if [ "$grepped" -lt "$MAX_GREP_FILES" ]; then
    case "$np" in
      *$'\\n'*|*$'\\r'*) ;;
      *.md|*.mdx|*.txt|*.rst|*.css|*.scss|*.sass|*.less|*.png|*.jpg|*.jpeg|*.gif|*.webp|*.svg|*.ico|*.woff|*.woff2|*.lock|*.lockb) ;;
      *)
        bn="\${np##*/}"
        stem="\${bn%.*}"
        [ -z "$stem" ] && stem="$bn"
        needle="$stem"
        low=$(printf '%s' "$stem" | tr '[:upper:]' '[:lower:]')
        case "$low" in
          index|__init__|mod|main|app|util|utils|helper|helpers|common|shared|types|type|const|constants|lib)
            if [ "$np" != "$bn" ]; then
              dir="\${np%/*}"
              parent="\${dir##*/}"
              plow=$(printf '%s' "$parent" | tr '[:upper:]' '[:lower:]')
              case "$plow" in
                src|lib|app|pkg|internal|"")
                  ;;
                *)
                  if [ "$low" = "index" ] || [ "$low" = "__init__" ] || [ "$low" = "mod" ]; then
                    needle="$parent"
                  else
                    needle="$parent/$stem"
                  fi
                  ;;
              esac
            fi
            ;;
        esac
        if [ \${#needle} -ge 3 ]; then
          grepped=$((grepped + 1))
          set +e
          git grep -l -z -F -- "$needle" "$target" 2>/dev/null | head -c 65537 > "$tmpg"
          gg_rc=\${PIPESTATUS[0]}
          gh_rc=\${PIPESTATUS[1]}
          set -e
          gsz=$(wc -c < "$tmpg" | tr -d '[:space:]')
          if [ "$gh_rc" -ne 0 ] || { [ "$gsz" -le 65536 ] && [ "$gg_rc" -gt 1 ]; }; then
            echo "@cut grep"
          elif [ "$gsz" -gt 0 ]; then
            hits=0
            while IFS= read -r -d '' hit; do
              clean_hit="\${hit#"$target:"}"
              [ "$clean_hit" = "$np" ] && continue
              printf '@u %s %s\\n' "$i" "$(b64 "$clean_hit")"
              hits=$((hits + 1))
              [ "$hits" -ge "$MAX_GREP_HITS" ] && break
            done < "$tmpg"
          fi
        fi
        ;;
    esac
  fi
done
echo "@done"
`

function parseNumstatBinary(buf: Buffer): Set<string> {
  const bins = new Set<string>()
  const parts = buf.toString("utf8").split("\0")
  let i = 0
  while (i < parts.length) {
    const rec = parts[i++]!
    if (!rec) continue
    const tab1 = rec.indexOf("\t")
    if (tab1 < 0) continue
    const tab2 = rec.indexOf("\t", tab1 + 1)
    if (tab2 < 0) continue
    const add = rec.slice(0, tab1)
    const del = rec.slice(tab1 + 1, tab2)
    let path = rec.slice(tab2 + 1)
    if (!path) {
      // Rename/copy record in --numstat -z: <add>\t<del>\t\0<old>\0<new>\0
      i++ // skip old
      path = parts[i++] ?? ""
    }
    if (add === "-" && del === "-" && path) bins.add(path)
  }
  return bins
}

function parseDiffChunk(text: string): { added: string[]; removed: string[]; binary: boolean } {
  const added: string[] = []
  const removed: string[] = []
  let binary = false
  for (const line of text.split(/\r?\n/)) {
    if ((line.startsWith("Binary files ") || line.startsWith("Files ")) && line.endsWith(" differ")) {
      binary = true
      continue
    }
    if (line === "GIT binary patch") {
      binary = true
      continue
    }
    if (/^(?:new file|deleted file|old|new) mode (?:120000|160000)$/.test(line)) {
      binary = true
      continue
    }
    if (line.startsWith("+++ ") || line.startsWith("--- ") || line.startsWith("diff --git ") || line.startsWith("@@ ")) continue
    if (line.startsWith("+")) added.push(line.slice(1))
    else if (line.startsWith("-")) removed.push(line.slice(1))
  }
  return { added, removed, binary }
}

/** Reads the real changes of `commit` from `origin/$MAIN`'s merge base via `git()` and classifies them. */
export async function readTouched(p: Project, commit: string, repo?: string): Promise<ReadTouchedResult> {
  if (!/^[0-9a-f]{7,64}$/i.test(commit)) return { ok: false, err: "Invalid commit." }
  const r = await git(p, GIT_READ_SCRIPT, {
    COMMIT: commit,
    MAX_FILES: String(MAX_FILES),
    MAX_FILE_DIFF: String(MAX_FILE_DIFF_BYTES),
    MAX_TOTAL_DIFF: String(MAX_TOTAL_DIFF_BYTES),
    MAX_GREP_FILES: String(MAX_GREP_FILES),
    MAX_GREP_HITS: String(MAX_GREP_HITS),
  }, false, repo)
  if (!r.ready) return { ok: false, err: hide(r.err || "Git is not ready.").slice(0, 200) }
  const errLine = /^@err (.*)$/m.exec(r.out)?.[1]?.trim()
  if (errLine) return { ok: false, err: hide(errLine).slice(0, 200) }
  if (!r.ok || !/^@done$/m.test(r.out)) return { ok: false, err: hide(r.err || "Git failed to read changes.").slice(0, 200) }

  let incomplete: string | undefined
  let sameBase = false
  let treesDiffer = false
  let binaryPaths = new Set<string>()
  const byIdx = new Map<number, ChangedFile>()

  for (const line of r.out.split("\n")) {
    if (line === "@same_base") {
      sameBase = true
      incomplete ??= "Could not compare this commit against the live branch."
      continue
    }
    if (line === "@trees_differ") {
      treesDiffer = true
      continue
    }
    if (line.startsWith("@cut ")) {
      const why = line.slice(5).trim()
      if (why === "files" || why === "numstat") incomplete ??= "Too many files changed to read completely."
      else if (why === "unreadable") incomplete ??= "Could not read all changes from Git."
      else if (why === "grep") incomplete ??= "Could not check which files use the changed code."
      else incomplete ??= "The diff was too large to read completely."
      continue
    }
    if (line.startsWith("@numstat ")) {
      const b64 = line.slice(9).trim()
      if (b64) binaryPaths = parseNumstatBinary(Buffer.from(b64, "base64"))
      continue
    }
    if (line.startsWith("@f ")) {
      const parts = line.split(" ")
      const idx = Number(parts[1])
      const status = parts[2] || "M"
      const trunc = parts[3] === "1"
      const path = parts[4] ? Buffer.from(parts[4], "base64").toString("utf8") : ""
      const oldPath = parts[5] ? Buffer.from(parts[5], "base64").toString("utf8") : ""
      if (!Number.isInteger(idx) || !path) continue
      byIdx.set(idx, {
        path,
        ...(oldPath && { oldPath }),
        status,
        binary: binaryPaths.has(path),
        ...(trunc && { truncated: true }),
      })
      continue
    }
    if (line.startsWith("@d ")) {
      const sp = line.indexOf(" ", 3)
      if (sp < 0) continue
      const idx = Number(line.slice(3, sp))
      const file = byIdx.get(idx)
      if (!file) continue
      const diffText = Buffer.from(line.slice(sp + 1).trim(), "base64").toString("utf8")
      const parsed = parseDiffChunk(diffText)
      file.added = parsed.added
      file.removed = parsed.removed
      if (parsed.binary) file.binary = true
      continue
    }
    if (line.startsWith("@u ")) {
      const sp = line.indexOf(" ", 3)
      if (sp < 0) continue
      const idx = Number(line.slice(3, sp))
      const file = byIdx.get(idx)
      if (!file) continue
      const caller = Buffer.from(line.slice(sp + 1).trim(), "base64").toString("utf8")
      if (!caller) continue
      file.usedBy ??= []
      if (!file.usedBy.includes(caller)) file.usedBy.push(caller)
    }
  }

  const files = [...byIdx.entries()].sort((a, b) => a[0] - b[0]).map(([, f]) => f)
  if (files.length === 0 && !sameBase) {
    return { ok: false, err: "No changed files could be read for this commit." }
  }
  if (treesDiffer && files.length === 0) {
    incomplete ??= "Could not read all changed files from Git."
  }
  for (const f of files) {
    if (f.status === "T" || f.status === "U" || f.status === "X") {
      f.binary = true
    } else if (!f.binary && !f.truncated && f.added === undefined && f.removed === undefined) {
      f.truncated = true
      incomplete ??= "Could not read all changes from Git."
    }
  }
  return { ok: true, notice: analyzeChanges({ commit, files, incomplete }) }
}
