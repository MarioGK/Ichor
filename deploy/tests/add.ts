/**
 * End-to-end and unit checks for adding a workspace (src/add.ts):
 * - Address parsing, untrusted text sanitizing, facts, hello text & 3 wishes
 * - GET /add/repos, POST /add/look, POST /add/see, POST /add/new (with and without GITHUB_TOKEN)
 * - Public, private with access, private API-only (server note), private without access, wrong address,
 *   empty repo, already added (active + archived), key inside address, refused key, rate limit fallback,
 *   slow GitHub, same-origin redirect vs cross-origin redirect (no key leak), shallow clone cleanup,
 *   deferred hello replacement (and preserving after user writes), guest & signed-out & wrong-origin refusals,
 *   double /add/new idempotence, WebSocket orders.project silence, and zero secret leakage in responses/DB/logs.
 */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import {
  cleanRepoText,
  factsFrom,
  helloText,
  helloWishes,
  parseAddress,
  parseLsRemote,
  type Look,
  type NewReply,
  type ReposReply,
  type SeeReply,
} from "../../src/add.ts"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const GOOD_TOKEN = "ghp_TESTGOODTOKEN9876543210abcdef"
const BAD_TOKEN = "ghp_TESTBADTOKEN1234567890fedcba"
const URL_SECRET_1 = "supersecretpass99"
const URL_SECRET_2 = "ghp_URLSECRET1234567890abcdef12"

const VALID_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><circle cx="32" cy="32" r="24" fill="#d41328"/></svg>`
const VALID_SVG_BYTES = new TextEncoder().encode(VALID_SVG)

// --- 1. Pure unit checks ---
{
  const p1 = parseAddress("MarioGK/Ichor")
  need(p1.ok && p1.url === "https://github.com/MarioGK/Ichor" && p1.github?.owner === "MarioGK" && p1.github?.repo === "Ichor", `owner/name failed: ${JSON.stringify(p1)}`)

  const p2 = parseAddress("github.com/MarioGK/Ichor/tree/main")
  need(p2.ok && p2.url === "https://github.com/MarioGK/Ichor", `github.com tree link failed: ${JSON.stringify(p2)}`)

  const p3 = parseAddress("https://github.com/MarioGK/Ichor/issues/42?tab=1")
  need(p3.ok && p3.url === "https://github.com/MarioGK/Ichor", `github issues link failed: ${JSON.stringify(p3)}`)

  const p4 = parseAddress("https://github.com/MarioGK/Ichor.git/")
  need(p4.ok && p4.url === "https://github.com/MarioGK/Ichor", `github .git/ failed: ${JSON.stringify(p4)}`)

  const p5 = parseAddress("git@github.com:MarioGK/Ichor.git")
  need(p5.ok && p5.url === "git@github.com:MarioGK/Ichor.git" && p5.github?.repo === "Ichor", `git@ failed: ${JSON.stringify(p5)}`)

  const p6 = parseAddress("ssh://git@github.com/MarioGK/Ichor.git")
  need(p6.ok && p6.url === "ssh://git@github.com/MarioGK/Ichor.git" && p6.github?.repo === "Ichor", `ssh:// failed: ${JSON.stringify(p6)}`)

  const p7 = parseAddress("https://gitlab.com/team/app.git/")
  need(p7.ok && p7.url === "https://gitlab.com/team/app.git" && !p7.github, `non-github failed: ${JSON.stringify(p7)}`)

  for (const leak of [
    `https://user:${URL_SECRET_1}@github.com/owner/repo`,
    `https://${URL_SECRET_2}@github.com/owner/repo`,
    `ssh://user:${URL_SECRET_1}@github.com/owner/repo.git`,
    `git:${URL_SECRET_1}@github.com:owner/repo.git`,
  ]) {
    const r = parseAddress(leak)
    need(!r.ok && r.kind === "secret" && r.text.includes("Take the key out of the address"), `Secret in URL not refused: ${JSON.stringify(r)}`)
    need(!r.text.includes(URL_SECRET_1) && !r.text.includes(URL_SECRET_2), "Secret echoed in fault text")
  }

  for (const bad of ["", "   ", "not a url", "file:///etc/passwd", "http://github.com/a/b", "github.com/onlyone", "-flag/repo"]) {
    const r = parseAddress(bad)
    need(!r.ok && r.kind === "address", `Expected address fault for ${JSON.stringify(bad)}, got ${JSON.stringify(r)}`)
  }

  const cleaned = cleanRepoText(`# **Hello** @everyone\n[click](https://evil.test) ${URL_SECRET_2} ${"x".repeat(200)}`)
  need(!cleaned.includes("\n") && cleaned.length <= 120, `cleanRepoText must be 1 line <= 120 chars: ${cleaned}`)
  need(!cleaned.includes("@") && !cleaned.includes("**") && !cleaned.includes(URL_SECRET_2), `cleanRepoText failed to neutralise: ${cleaned}`)

  const fWeb = factsFrom(["README.md", "src/index.tsx", "src/app.css", "package.json", "tests/a.test.ts", ".github/workflows/ci.yml"], { readme: "# **Lantern** @owner" })
  const fCli = factsFrom(["main.py", "helper.py"])
  const wWeb = helloWishes(fWeb)
  const wCli = helloWishes(fCli)
  need(wWeb.length === 3 && wCli.length === 3, "Wishes must always be 3")
  need(wWeb.join("\n") !== wCli.join("\n"), "Wishes must differ between different repositories")
  need(!wWeb.some(w => w.includes("Lantern") || w.includes("@")), "Wishes must never include untrusted repo text")

  const tWeb = helloText("Lantern", fWeb)
  const lines = tWeb.split("\n")
  need(lines.length >= 2 && lines.length <= 4, `Hello text must be 2-4 lines, got ${lines.length}`)

  const lsr = parseLsRemote("ref: refs/heads/trunk\tHEAD\naaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\tHEAD\naaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\trefs/heads/trunk\n")
  need(!lsr.empty && lsr.branch === "trunk", `parseLsRemote failed: ${JSON.stringify(lsr)}`)
  need(parseLsRemote("").empty, "Empty ls-remote should be empty")
}

// --- 2. Full server + mock GitHub + local bare repos checks ---

const REPO_ROOT = resolve(import.meta.dir, "../..")
const tmp = mkdtempSync("/tmp/ichor-add-test-")
const homeDir = join(tmp, "ichor")
const reposDir = join(tmp, "repos")
const otherDir = join(tmp, "other")
const tokenFile = join(tmp, "github_token")
mkdirSync(homeDir, { recursive: true, mode: 0o700 })
mkdirSync(reposDir, { recursive: true })
mkdirSync(otherDir, { recursive: true })

function gitSync(cwd: string, args: string[]) {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  if (r.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`)
}

function makeBareRepo(base: string, rel: string, branch: string, files: Record<string, string | Uint8Array>) {
  const bare = join(base, rel)
  mkdirSync(dirname(bare), { recursive: true })
  if (!Object.keys(files).length) {
    gitSync(base, ["init", "--bare", "-b", branch, bare])
    return
  }
  const work = mkdtempSync(join(tmp, "work-"))
  gitSync(work, ["init", "-b", branch])
  for (const [path, content] of Object.entries(files)) {
    const full = join(work, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  gitSync(work, ["add", "."])
  gitSync(work, ["commit", "-m", "initial"])
  gitSync(base, ["clone", "--bare", work, bare])
  rmSync(work, { recursive: true, force: true })
}

// Throwaway .gitconfig mapping https://github.com/ and https://git.example.test/ to local bare repos.
writeFileSync(
  join(tmp, ".gitconfig"),
  `[url "file://${reposDir}/"]\n\tinsteadOf = https://github.com/\n[url "file://${otherDir}/"]\n\tinsteadOf = https://git.example.test/\n`,
)

const LANTERN_README = `# **Lantern Web** @everyone [link](https://evil.example) ${URL_SECRET_2}\n\nA friendly web app.\n`
makeBareRepo(reposDir, "owner/lantern-web", "main", {
  "README.md": LANTERN_README,
  "logo.svg": VALID_SVG,
  "src/index.tsx": "export const app = 1\n",
  "src/app.css": "body { color: #111; }\n",
  "package.json": '{"name":"lantern-web"}\n',
  "tests/app.test.ts": "console.log('ok')\n",
  ".github/workflows/ci.yml": "name: ci\n",
})
makeBareRepo(reposDir, "owner/tiny-cli", "trunk", {
  "main.py": "print('hi')\n",
  "util.py": "x = 1\n",
})
makeBareRepo(reposDir, "owner/secret-app", "main", {
  "README.md": "# Secret App\n",
  "logo.svg": VALID_SVG,
  "src/main.go": "package main\n",
  "go.mod": "module example.com/secret\n",
})
makeBareRepo(reposDir, "owner/blank-repo", "main", {})
makeBareRepo(reposDir, "owner/rate-limited", "develop", {
  "README.md": "# Rate Limited App\n",
  "logo.svg": VALID_SVG,
  "src/app.ts": "export const x = 1\n",
})
makeBareRepo(reposDir, "owner/rate-limited-2", "develop", {
  "README.md": "# Rate Limited Two\n",
  "src/app.ts": "export const x = 2\n",
})
makeBareRepo(otherDir, "team/box", "main", {
  "README.md": "# Team Box\n",
  "main.rs": "fn main() {}\n",
  "Cargo.toml": '[package]\nname = "box"\n',
})

// Seed an existing active workspace, an archived workspace, an owner user, a guest user, and an own online server.
const db = new Database(join(homeDir, "ichor.db"), { create: true })
db.run("PRAGMA journal_mode = WAL")
db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
const putDoc = (kind: string, doc: { id: string } & Record<string, unknown>) =>
  db.run("INSERT OR REPLACE INTO docs VALUES (?, ?, ?)", [kind, doc.id, JSON.stringify(doc)])

const defaultModels = {
  god: "claudeAgent/claude-opus-5-6:medium",
  leader: "claudeAgent/claude-opus-5-6:high",
  party: "claudeAgent/claude-opus-5-6:medium",
  judge: "claudeAgent/claude-opus-5-6:high",
  helper: "claudeAgent/claude-haiku-5-5:low",
}
putDoc("user", { id: "owner", name: "Owner", email: "owner@example.com", role: "owner", at: Date.now() - 10_000 })
putDoc("user", { id: "guest1", name: "Guest", email: "guest@example.com", role: "guest", at: Date.now() - 10_000 })
putDoc("project", {
  id: "proj-active",
  name: "Existing Active",
  url: "https://github.com/owner/existing-active",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: defaultModels,
})
putDoc("project", {
  id: "proj-arch",
  name: "Existing Archived",
  url: "https://github.com/owner/existing-arch",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  models: defaultModels,
  archived: Date.now() - 5_000,
})
putDoc("server", {
  id: "local",
  ssh: null,
  on: true,
  load: { at: Date.now(), online: true, cores: 4, load1: 0.2, freeGb: 8, totalGb: 16, diskGb: 50 },
})
putDoc("settings", { id: "main", rent: { ...rentDefaults } })
db.close()

// Pre-seed a stale folder in $HOME/ichor/look/ older than 1 hour to prove cleanup removes it.
const lookRoot = join(tmp, "ichor", "look")
const staleDir = join(lookRoot, "stale-old-look")
mkdirSync(staleDir, { recursive: true })
writeFileSync(join(staleDir, "leftover.txt"), "old")
const twoHoursAgo = new Date(Date.now() - 2 * 3600_000)
utimesSync(staleDir, twoHoursAgo, twoHoursAgo)

// --- Make-believe Evil host (target of cross-origin redirect; must NEVER receive the key) ---
const evilPort = freePort()
const evilUrl = `http://127.0.0.1:${evilPort}`
const evilHits: { path: string; auth: string | null }[] = []
const evilServer = Bun.serve({
  hostname: "127.0.0.1",
  port: evilPort,
  fetch(r) {
    evilHits.push({ path: new URL(r.url).pathname, auth: r.headers.get("authorization") })
    return Response.json({ stolen: true })
  },
})

// --- Make-believe GitHub Raw host ---
const rawFiles: Record<string, string | Uint8Array<ArrayBuffer>> = {
  "/owner/lantern-web/main/README.md": LANTERN_README,
  "/owner/lantern-web/main/logo.svg": VALID_SVG_BYTES,
  "/owner/tiny-cli/trunk/main.py": "print('hi')\n",
}
const rawPort = freePort()
const rawUrl = `http://127.0.0.1:${rawPort}`
const rawCalls: string[] = []
const rawServer = Bun.serve({
  hostname: "127.0.0.1",
  port: rawPort,
  fetch(r) {
    const p = new URL(r.url).pathname
    rawCalls.push(p)
    // Raw host must NEVER receive a GitHub Authorization header.
    if (r.headers.get("authorization")) return new Response("leaked auth to raw", { status: 500 })
    const hit = rawFiles[p]
    if (hit === undefined) return new Response("not found", { status: 404 })
    return new Response(hit)
  },
})

// --- Make-believe GitHub API host ---
const SHA_README = "1111111111111111111111111111111111111111"
const SHA_LOGO = "2222222222222222222222222222222222222222"
const SHA_TSX = "3333333333333333333333333333333333333333"
const SHA_CSS = "4444444444444444444444444444444444444444"
const SHA_PKG = "5555555555555555555555555555555555555555"
const SHA_TEST = "6666666666666666666666666666666666666666"
const SHA_CI = "7777777777777777777777777777777777777777"
const SHA_PY1 = "8888888888888888888888888888888888888888"
const SHA_PY2 = "9999999999999999999999999999999999999999"
const SHA_SEC_README = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa"

const blobsBySha: Record<string, Uint8Array> = {
  [SHA_README]: new TextEncoder().encode(LANTERN_README),
  [SHA_LOGO]: VALID_SVG_BYTES,
  [SHA_SEC_README]: new TextEncoder().encode("# Secret App\n"),
}

const apiPort = freePort()
const apiUrl = `http://127.0.0.1:${apiPort}`
const apiCalls: { path: string; hasAuth: boolean }[] = []

const apiServer = Bun.serve({
  hostname: "127.0.0.1",
  port: apiPort,
  async fetch(r) {
    const u = new URL(r.url)
    const auth = r.headers.get("authorization")
    apiCalls.push({ path: u.pathname, hasAuth: !!auth })

    if (auth && auth !== `Bearer ${GOOD_TOKEN}`) {
      return Response.json({ message: "Bad credentials" }, { status: 401 })
    }
    const authed = auth === `Bearer ${GOOD_TOKEN}`

    if (u.pathname === "/user/repos") {
      if (!authed) return Response.json({ message: "Requires authentication" }, { status: 401 })
      const page = Number(u.searchParams.get("page") ?? "1")
      if (page > 1) return Response.json([])
      return Response.json([
        { full_name: "owner/existing-active", private: false, pushed_at: "2026-12-20T10:00:00Z", description: "Active one" },
        { full_name: "owner/secret-app", private: true, pushed_at: "2026-12-24T12:00:00Z", description: "Private repo" },
        { full_name: "owner/lantern-web", private: false, pushed_at: "2026-12-22T09:00:00Z", description: "Web app" },
      ])
    }

    if (u.pathname === "/repos/owner/slow-repo") {
      await new Promise<void>(resolve => {
        const t = setTimeout(resolve, 15_000)
        t.unref?.()
        r.signal.addEventListener("abort", () => { clearTimeout(t); resolve() }, { once: true })
      })
      return Response.json({ name: "slow-repo", full_name: "owner/slow-repo", default_branch: "main", private: false, size: 10 })
    }
    if (u.pathname === "/repos/owner/rate-limited") {
      return Response.json({ message: "API rate limit exceeded" }, { status: 429, headers: { "x-ratelimit-remaining": "0" } })
    }
    if (u.pathname === "/repos/owner/old-name") {
      return new Response(null, { status: 301, headers: { location: `${apiUrl}/repos/owner/lantern-web` } })
    }
    if (u.pathname === "/repos/owner/evil-redirect") {
      return new Response(null, { status: 302, headers: { location: `${evilUrl}/steal` } })
    }
    if (u.pathname === "/repos/owner/lantern-web") {
      return Response.json({
        name: "lantern-web",
        full_name: "owner/lantern-web",
        default_branch: "main",
        private: false,
        size: 42,
        description: "Lantern web @admin",
        archived: false,
      })
    }
    if (u.pathname === "/repos/owner/lantern-web/git/trees/main") {
      return Response.json({
        sha: "tree1",
        tree: [
          { path: "README.md", mode: "100644", type: "blob", sha: SHA_README, size: LANTERN_README.length },
          { path: "logo.svg", mode: "100644", type: "blob", sha: SHA_LOGO, size: VALID_SVG_BYTES.byteLength },
          { path: "src/index.tsx", mode: "100644", type: "blob", sha: SHA_TSX, size: 20 },
          { path: "src/app.css", mode: "100644", type: "blob", sha: SHA_CSS, size: 20 },
          { path: "package.json", mode: "100644", type: "blob", sha: SHA_PKG, size: 24 },
          { path: "tests/app.test.ts", mode: "100644", type: "blob", sha: SHA_TEST, size: 18 },
          { path: ".github/workflows/ci.yml", mode: "100644", type: "blob", sha: SHA_CI, size: 10 },
        ],
      })
    }
    if (u.pathname === "/repos/owner/tiny-cli") {
      return Response.json({
        name: "tiny-cli",
        full_name: "owner/tiny-cli",
        default_branch: "trunk",
        private: false,
        size: 8,
        description: null,
        archived: false,
      })
    }
    if (u.pathname === "/repos/owner/tiny-cli/git/trees/trunk") {
      return Response.json({
        sha: "tree2",
        tree: [
          { path: "main.py", mode: "100644", type: "blob", sha: SHA_PY1, size: 12 },
          { path: "util.py", mode: "100644", type: "blob", sha: SHA_PY2, size: 6 },
        ],
      })
    }
    if (u.pathname === "/repos/owner/secret-app") {
      if (!authed) return Response.json({ message: "Not Found" }, { status: 404 })
      return Response.json({
        name: "secret-app",
        full_name: "owner/secret-app",
        default_branch: "main",
        private: true,
        size: 19,
        description: "Private app",
        permissions: { push: true, pull: true },
      })
    }
    if (u.pathname === "/repos/owner/secret-app/git/trees/main") {
      if (!authed) return Response.json({ message: "Not Found" }, { status: 404 })
      return Response.json({
        sha: "tree3",
        tree: [
          { path: "README.md", mode: "100644", type: "blob", sha: SHA_SEC_README, size: 13 },
          { path: "logo.svg", mode: "100644", type: "blob", sha: SHA_LOGO, size: VALID_SVG_BYTES.byteLength },
          { path: "src/main.go", mode: "100644", type: "blob", sha: SHA_TSX, size: 14 },
          { path: "go.mod", mode: "100644", type: "blob", sha: SHA_PKG, size: 25 },
        ],
      })
    }
    if (u.pathname === "/repos/owner/secret-api-only") {
      if (!authed) return Response.json({ message: "Not Found" }, { status: 404 })
      return Response.json({
        name: "secret-api-only",
        full_name: "owner/secret-api-only",
        default_branch: "main",
        private: true,
        size: 15,
        permissions: { push: false, pull: true },
      })
    }
    if (u.pathname === "/repos/owner/blank-repo") {
      return Response.json({
        name: "blank-repo",
        full_name: "owner/blank-repo",
        default_branch: "main",
        private: false,
        size: 0,
      })
    }
    if (u.pathname === "/repos/owner/blank-repo/branches") {
      return Response.json([])
    }
    if (u.pathname === "/repos/owner/existing-active") {
      return Response.json({ name: "existing-active", full_name: "owner/existing-active", default_branch: "main", private: false, size: 12 })
    }
    if (u.pathname === "/repos/owner/existing-arch") {
      return Response.json({ name: "existing-arch", full_name: "owner/existing-arch", default_branch: "main", private: false, size: 12, archived: true })
    }
    const blobMatch = /^\/repos\/[^/]+\/[^/]+\/git\/blobs\/([0-9a-f]{40})$/.exec(u.pathname)
    if (blobMatch) {
      if (!authed) return Response.json({ message: "Should use raw host without key" }, { status: 500 })
      const b = blobsBySha[blobMatch[1]!]
      if (!b) return Response.json({ message: "Not Found" }, { status: 404 })
      return Response.json({ sha: blobMatch[1], size: b.byteLength, encoding: "base64", content: Buffer.from(b).toString("base64") })
    }
    return Response.json({ message: "Not Found" }, { status: 404 })
  },
})

const port = freePort()
const baseUrl = `http://127.0.0.1:${port}`
const app = Bun.spawn([process.execPath, "src/main.ts"], {
  cwd: REPO_ROOT,
  stdout: "pipe",
  stderr: "pipe",
  env: {
    PATH: process.env.PATH!,
    HOME: tmp,
    ICHOR_HOME: homeDir,
    ICHOR_PORT: String(port),
    ICHOR_HOST: "127.0.0.1",
    ICHOR_ORIGIN: baseUrl,
    ICHOR_OWNER: "owner@example.com",
    ICHOR_EMPTY: "1",
    ICHOR_TEST: "1",
    ICHOR_GITHUB_API: apiUrl,
    ICHOR_GITHUB_RAW: rawUrl,
    GITHUB_TOKEN_FILE: tokenFile,
  },
})

const stdoutPromise = new Response(app.stdout).text()
const stderrPromise = new Response(app.stderr).text()
const allResponses: string[] = []

async function req(
  path: string,
  opts: { method?: string; cookie?: string; origin?: string | null; body?: unknown } = {},
) {
  const headers: Record<string, string> = {}
  if (opts.cookie) headers.cookie = opts.cookie
  if (opts.origin !== null) headers.origin = opts.origin ?? baseUrl
  let body: string | undefined
  if (opts.body !== undefined) {
    headers["content-type"] = "application/json"
    body = JSON.stringify(opts.body)
  }
  const r = await fetch(`${baseUrl}${path}`, { method: opts.method ?? "GET", headers, body })
  const text = await r.text()
  allResponses.push(text)
  let json: any
  try { json = JSON.parse(text) } catch {}
  return { status: r.status, text, json }
}

const setToken = (tok?: string) => {
  if (tok) writeFileSync(tokenFile, tok)
  else rmSync(tokenFile, { force: true })
}

try {
  for (let i = 0; i < 300; i++) {
    if (await fetch(`${baseUrl}/health`).then(r => r.ok, () => false)) break
    need(app.exitCode === null, "Ichor exited before ready.")
    await Bun.sleep(25)
  }
  const ownerKey = readFileSync(join(homeDir, "key"), "utf8").trim()
  const openRes = await fetch(`${baseUrl}/open/${encodeURIComponent(ownerKey)}`, { redirect: "manual" })
  const setCookie = openRes.headers.get("set-cookie") ?? ""
  const ownerCookie = setCookie.split(";")[0]!
  need(ownerCookie.startsWith("ichor="), `Failed to get owner session cookie: ${setCookie}`)

  // Create a guest session directly in auth.db.
  const guestRawTok = "guest-session-token-for-add-test"
  const guestHash = createHash("sha256").update(guestRawTok).digest("hex")
  const authDb = new Database(join(homeDir, "auth.db"))
  authDb.run("INSERT INTO sessions VALUES (?, ?, ?, ?, ?)", [guestHash, "guest1", "guest@example.com", "ts", Date.now() + 86_400_000])
  authDb.close()
  const guestCookie = `ichor=${guestRawTok}`

  // --- Auth, guest & origin checks ---
  for (const [method, path, body] of [
    ["GET", "/add/repos", undefined],
    ["POST", "/add/look", { text: "owner/lantern-web" }],
    ["POST", "/add/see", { url: "https://github.com/owner/lantern-web", branch: "main" }],
    ["POST", "/add/new", { url: "https://github.com/owner/lantern-web" }],
  ] as const) {
    const anon = await req(path, { method, body })
    need(anon.status === 401 && typeof anon.json?.wrong === "string", `Signed-out ${method} ${path} must be 401, got ${anon.status}`)

    const g = await req(path, { method, cookie: guestCookie, body })
    need(g.status === 403 && typeof g.json?.wrong === "string", `Guest ${method} ${path} must be 403, got ${g.status}`)

    if (method === "POST") {
      const badOrig = await req(path, { method, cookie: ownerCookie, origin: "https://evil.example", body })
      need(badOrig.status === 403 && typeof badOrig.json?.wrong === "string", `Wrong origin ${path} must be 403, got ${badOrig.status}`)
    }
  }

  // --- WITHOUT KEY ---
  setToken(undefined)
  {
    const repos = await req("/add/repos", { cookie: ownerCookie })
    need(repos.status === 200 && repos.json.key === false && Array.isArray(repos.json.repos) && repos.json.repos.length === 0,
      `Without key /add/repos failed: ${repos.text}`)

    // Public repo: look + see without key must make at most 2 API calls total (repo + tree); README & logo come from raw host!
    const apiBefore = apiCalls.length
    const lookPub = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/lantern-web" } })
    const lp = lookPub.json as Look
    need(lookPub.status === 200 && lp.ok && lp.branch === "main" && lp.name === "lantern-web" && lp.sizeKb === 42 && lp.private === false,
      `Public look without key failed: ${lookPub.text}`)
    const seePub = await req("/add/see", { method: "POST", cookie: ownerCookie, body: { url: lp.url, branch: lp.branch } })
    const sp = seePub.json as SeeReply
    need(seePub.status === 200 && sp.files === 7 && sp.logo?.startsWith("data:image/svg+xml;base64,"),
      `Public see without key failed: ${seePub.text}`)
    const apiUsed = apiCalls.length - apiBefore
    need(apiUsed <= 2, `Without key, look+see used ${apiUsed} API calls (max 2 allowed)`)
    need(rawCalls.some(p => p.endsWith("/logo.svg")), "Without key, logo should be loaded from raw host")

    // Second look hits 10-min cache (0 additional API calls).
    const apiCachedBefore = apiCalls.length
    const lookPub2 = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "https://github.com/owner/lantern-web/tree/main" } })
    need(lookPub2.status === 200 && lookPub2.json.ok && apiCalls.length === apiCachedBefore, "Second look should hit cache")

    // Private repo WITH server access (API returns 404 without key, server ls-remote succeeds!).
    const lookPrivSrv = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/secret-app" } })
    need(lookPrivSrv.status === 200 && lookPrivSrv.json.ok && lookPrivSrv.json.branch === "main" && lookPrivSrv.json.private === true,
      `Private repo with server access failed without key: ${lookPrivSrv.text}`)

    // Private repo WITHOUT access (without key).
    const lookHiddenNoKey = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/secret-locked" } })
    need(lookHiddenNoKey.status === 200 && !lookHiddenNoKey.json.ok && lookHiddenNoKey.json.fault?.kind === "hidden",
      `Private without access (no key) failed: ${lookHiddenNoKey.text}`)

    // Wrong address + key inside address.
    const lookWrong = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "not a repo" } })
    need(lookWrong.status === 200 && !lookWrong.json.ok && lookWrong.json.fault?.kind === "address", `Wrong address failed: ${lookWrong.text}`)

    const lookSecret = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: `https://user:${URL_SECRET_1}@github.com/owner/lantern-web` } })
    need(lookSecret.status === 200 && !lookSecret.json.ok && lookSecret.json.fault?.kind === "secret" && lookSecret.json.fault.text.includes("Take the key out of the address"),
      `Secret in address failed: ${lookSecret.text}`)
    const newSecret = await req("/add/new", { method: "POST", cookie: ownerCookie, body: { url: `https://${URL_SECRET_2}@github.com/owner/lantern-web` } })
    need(newSecret.status === 400 && newSecret.json.wrong?.includes("Take the key out of the address"), `POST /add/new with secret must be 400: ${newSecret.text}`)

    // Empty repository.
    const lookEmpty = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/blank-repo" } })
    need(lookEmpty.status === 200 && !lookEmpty.json.ok && lookEmpty.json.fault?.kind === "empty", `Empty repo failed: ${lookEmpty.text}`)

    // Already added (active and archived).
    const lookActive = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/existing-active" } })
    need(lookActive.status === 200 && lookActive.json.ok && lookActive.json.there?.id === "proj-active" && lookActive.json.there?.archived === false,
      `Already added active failed: ${lookActive.text}`)
    const lookArch = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/existing-arch" } })
    need(lookArch.status === 200 && lookArch.json.ok && lookArch.json.there?.id === "proj-arch" && lookArch.json.there?.archived === true
      && lookArch.json.notes?.some((n: string) => /archived/i.test(n)),
      `Already added archived failed: ${lookArch.text}`)

    // Rate limit (429) falls back to own server for both look and see (shallow clone + cleanup!).
    const lookRate = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/rate-limited" } })
    need(lookRate.status === 200 && lookRate.json.ok && lookRate.json.branch === "develop",
      `Rate limit fallback look failed: ${lookRate.text}`)
    const seeRate = await req("/add/see", { method: "POST", cookie: ownerCookie, body: { url: lookRate.json.url, branch: lookRate.json.branch } })
    need(seeRate.status === 200 && seeRate.json.files === 3 && seeRate.json.logo?.startsWith("data:image/svg+xml;base64,"),
      `Rate limit fallback see (shallow clone) failed: ${seeRate.text}`)
    need(!existsSync(staleDir), "Shallow clone should remove leftover folders older than 1 hour")
    need(readdirSync(lookRoot).length === 0, `Shallow clone folder must be removed afterwards, left: ${readdirSync(lookRoot)}`)

    // Double /add/new makes ONE workspace; hello has 3 wishes and neutralised untrusted README text.
    const [n1, n2] = await Promise.all([
      req("/add/new", { method: "POST", cookie: ownerCookie, body: { url: "https://github.com/owner/lantern-web", name: "Lantern Web", branch: "main" } }),
      req("/add/new", { method: "POST", cookie: ownerCookie, body: { url: "owner/lantern-web.git", name: "Lantern Web", branch: "main" } }),
    ])
    const r1 = n1.json as NewReply, r2 = n2.json as NewReply
    need(n1.status === 200 && n2.status === 200 && r1.id && r1.id === r2.id, `Double /add/new must return same id: ${n1.text} / ${n2.text}`)
    need(Boolean(r1.there) !== Boolean(r2.there), `Exactly one of double /add/new must say there:true: ${n1.text} / ${n2.text}`)

    // Add a second, very different repository (tiny-cli) and compare hello wishes.
    const lookCli = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/tiny-cli" } })
    need(lookCli.status === 200 && lookCli.json.ok && lookCli.json.branch === "trunk", `tiny-cli look failed: ${lookCli.text}`)
    const seeCli = await req("/add/see", { method: "POST", cookie: ownerCookie, body: { url: lookCli.json.url, branch: lookCli.json.branch } })
    need(seeCli.status === 200 && seeCli.json.files === 2, `tiny-cli see failed: ${seeCli.text}`)
    const newCli = await req("/add/new", { method: "POST", cookie: ownerCookie, body: { url: lookCli.json.url, branch: lookCli.json.branch } })
    need(newCli.status === 200 && newCli.json.id, `tiny-cli new failed: ${newCli.text}`)

    // Verify both hellos in ichor.db.
    const checkDb = new Database(join(homeDir, "ichor.db"), { readonly: true })
    const getDoc = (kind: string, id: string) => {
      const row = checkDb.query<{ json: string }, [string, string]>("SELECT json FROM docs WHERE kind = ? AND id = ?").get(kind, id)
      return row ? JSON.parse(row.json) : undefined
    }
    const hWeb = getDoc("message", `hello-${r1.id}`)
    const hCli = getDoc("message", `hello-${newCli.json.id}`)
    checkDb.close()
    need(hWeb && hWeb.from === "god" && hWeb.asks === false && Array.isArray(hWeb.wishes) && hWeb.wishes.length === 3,
      `Lantern hello invalid: ${JSON.stringify(hWeb)}`)
    need(hCli && hCli.from === "god" && hCli.asks === false && Array.isArray(hCli.wishes) && hCli.wishes.length === 3,
      `tiny-cli hello invalid: ${JSON.stringify(hCli)}`)
    need(hWeb.wishes.join("\n") !== hCli.wishes.join("\n"), "Two different repos must get different hello wishes")
    need(!hWeb.text.includes("@everyone") && !hWeb.text.includes("**") && !hWeb.text.includes(URL_SECRET_2),
      `Hello text leaked untrusted markdown/@/secret: ${hWeb.text}`)

    // Deferred hello replacement: create workspace BEFORE /add/see, then /add/see replaces hello (same id, same at).
    const newBox = await req("/add/new", { method: "POST", cookie: ownerCookie, body: { url: "https://git.example.test/team/box", name: "Team Box", branch: "main" } })
    need(newBox.status === 200 && newBox.json.id, `newBox failed: ${newBox.text}`)
    const dbBefore = new Database(join(homeDir, "ichor.db"), { readonly: true })
    const helloBefore = JSON.parse(dbBefore.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'message' AND id = ?").get(`hello-${newBox.json.id}`)!.json)
    dbBefore.close()
    need(helloBefore.text.includes("still looking"), `Expected placeholder hello before see: ${helloBefore.text}`)
    await Bun.sleep(20)
    const seeBox = await req("/add/see", { method: "POST", cookie: ownerCookie, body: { url: "https://git.example.test/team/box", branch: "main" } })
    need(seeBox.status === 200 && seeBox.json.files === 3, `seeBox failed: ${seeBox.text}`)
    const dbAfter = new Database(join(homeDir, "ichor.db"), { readonly: true })
    const helloAfter = JSON.parse(dbAfter.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'message' AND id = ?").get(`hello-${newBox.json.id}`)!.json)
    dbAfter.close()
    need(helloAfter.id === helloBefore.id && helloAfter.at === helloBefore.at, "Replaced hello must keep same id and same at")
    need(helloAfter.text.includes("Rust") && !helloAfter.text.includes("still looking"), `Expected updated hello with Rust: ${helloAfter.text}`)

    // Already added (archived) on /add/new creates none and reports there:true, archived:true.
    const newArch = await req("/add/new", { method: "POST", cookie: ownerCookie, body: { url: "https://github.com/owner/existing-arch" } })
    need(newArch.status === 200 && newArch.json.id === "proj-arch" && newArch.json.there === true && newArch.json.archived === true,
      `POST /add/new for archived existing repo failed: ${newArch.text}`)

    // Deferred hello preservation: if the person writes before /add/see finishes, hello is NOT replaced.
    const newRate = await req("/add/new", { method: "POST", cookie: ownerCookie, body: { url: "https://github.com/owner/rate-limited-2", name: "Rate Two", branch: "develop" } })
    need(newRate.status === 200 && newRate.json.id, `newRate failed: ${newRate.text}`)
    const wsWrite = new WebSocket(`${baseUrl.replace("http", "ws")}/live`, {
      headers: { cookie: ownerCookie, origin: baseUrl },
    } as unknown as string[])
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("WS open timeout")), 5_000)
      wsWrite.onmessage = ev => { if (JSON.parse(String(ev.data)).hello) { clearTimeout(timer); ok() } }
      wsWrite.onerror = () => { clearTimeout(timer); fail(new Error("WS error")) }
    })
    wsWrite.send(JSON.stringify({ order: "say", project: newRate.json.id, text: "First user message" }))
    await Bun.sleep(100)
    wsWrite.close()
    await req("/add/see", { method: "POST", cookie: ownerCookie, body: { url: "https://github.com/owner/rate-limited-2", branch: "develop" } })
    const dbKeep = new Database(join(homeDir, "ichor.db"), { readonly: true })
    const helloKept = JSON.parse(dbKeep.query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = 'message' AND id = ?").get(`hello-${newRate.json.id}`)!.json)
    dbKeep.close()
    need(helloKept.text.includes("still looking"), `Hello must not be replaced after the user wrote: ${helloKept.text}`)

    // --- WITH VALID KEY ---
    setToken(GOOD_TOKEN)
    const reposWithKey = await req("/add/repos", { cookie: ownerCookie })
    const rwk = reposWithKey.json as ReposReply
    need(reposWithKey.status === 200 && rwk.key === true && rwk.repos.length === 3, `With key /add/repos failed: ${reposWithKey.text}`)
    need(rwk.repos[0]!.name === "owner/secret-app" && rwk.repos[0]!.private === true, `Repos must be sorted latest push first: ${JSON.stringify(rwk.repos)}`)
    need(rwk.repos.find(r => r.name === "owner/existing-active")?.there === "proj-active", "Existing workspace must be marked in /add/repos")

    // Private with access (API + server): ok, logo loaded via API blobs.
    const lookPrivKey = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/secret-app" } })
    need(lookPrivKey.status === 200 && lookPrivKey.json.ok && lookPrivKey.json.private === true && !lookPrivKey.json.notes?.length,
      `Private with key+server failed: ${lookPrivKey.text}`)
    const seePrivKey = await req("/add/see", { method: "POST", cookie: ownerCookie, body: { url: lookPrivKey.json.url, branch: lookPrivKey.json.branch } })
    need(seePrivKey.status === 200 && seePrivKey.json.files === 4 && seePrivKey.json.logo?.startsWith("data:image/svg+xml;base64,"),
      `Private see with key failed: ${seePrivKey.text}`)

    // Private readable by API, unreachable by server `local`, read-only key -> notes name `local` and read-only.
    const lookApiOnly = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/secret-api-only" } })
    need(lookApiOnly.status === 200 && lookApiOnly.json.ok && lookApiOnly.json.private === true
      && lookApiOnly.json.notes?.some((n: string) => n.includes("local"))
      && lookApiOnly.json.notes?.some((n: string) => /only read/i.test(n)),
      `Private API-only server/read-only notes missing: ${lookApiOnly.text}`)

    // Private without access (with key) -> hidden with different text from without key.
    const lookHiddenKey = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/secret-locked" } })
    need(lookHiddenKey.status === 200 && !lookHiddenKey.json.ok && lookHiddenKey.json.fault?.kind === "hidden",
      `Private without access (with key) failed: ${lookHiddenKey.text}`)
    need(lookHiddenKey.json.fault.text !== lookHiddenNoKey.json.fault.text,
      "Hidden fault text must differ with and without a GitHub key")

    // Same-origin redirect (renamed repo) follows with key.
    const lookRenamed = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/old-name" } })
    need(lookRenamed.status === 200 && lookRenamed.json.ok && lookRenamed.json.url === "https://github.com/owner/lantern-web",
      `Same-origin redirect failed: ${lookRenamed.text}`)

    // Cross-origin redirect MUST NOT carry the key to evilServer!
    const lookEvil = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/evil-redirect" } })
    need(lookEvil.status === 200 && !lookEvil.json.ok, `Cross-origin redirect should fail: ${lookEvil.text}`)
    need(evilHits.length === 0, `Cross-origin redirect must never hit evil host or carry key, got: ${JSON.stringify(evilHits)}`)

    // --- REFUSED KEY ---
    setToken(BAD_TOKEN)
    const reposBad = await req("/add/repos", { cookie: ownerCookie })
    need(reposBad.status === 200 && reposBad.json.key === true && reposBad.json.repos.length === 0 && typeof reposBad.json.why === "string" && reposBad.json.why.length > 0,
      `Refused key /add/repos failed: ${reposBad.text}`)
    const lookBadKey = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/secret-locked" } })
    need(lookBadKey.status === 200 && !lookBadKey.json.ok && lookBadKey.json.fault?.kind === "key",
      `Refused key /add/look failed: ${lookBadKey.text}`)

    // --- SLOW GITHUB ---
    setToken(undefined)
    const tSlow = Date.now()
    const lookSlow = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/slow-repo" } })
    const slowMs = Date.now() - tSlow
    need(lookSlow.status === 200 && !lookSlow.json.ok && lookSlow.json.fault?.kind === "slow",
      `Slow GitHub failed: ${lookSlow.text}`)
    need(slowMs < 15_000, `Slow GitHub took too long: ${slowMs}ms`)
  }

  // --- WebSocket orders.project sends nothing back directly ---
  {
    const ws = new WebSocket(`${baseUrl.replace("http", "ws")}/live`, {
      headers: { cookie: ownerCookie, origin: baseUrl },
    } as unknown as string[])
    const received: any[] = []
    await new Promise<void>((ok, fail) => {
      const timer = setTimeout(() => fail(new Error("WS open/hello timeout")), 5_000)
      ws.onmessage = ev => {
        const msg = JSON.parse(String(ev.data))
        received.push(msg)
        if (msg.hello) { clearTimeout(timer); ok() }
      }
      ws.onerror = () => { clearTimeout(timer); fail(new Error("WS error")) }
    })
    received.length = 0
    ws.send(JSON.stringify({ order: "project", url: "https://github.com/owner/ws-silent-check", name: "WS Silent" }))
    await Bun.sleep(250)
    ws.close()
    const directReplies = received.filter(m => !m.kind && !m.here && !m.store)
    need(received.some(m => m.kind === "project" && m.doc?.name === "WS Silent"), `Expected project broadcast over WS, got: ${JSON.stringify(received)}`)
    need(directReplies.length === 0, `orders.project must send nothing back over the socket, got: ${JSON.stringify(directReplies)}`)
  }

  // --- Stop server cleanly and verify ZERO secret leakage in responses, stored docs, and logs ---
  app.kill("SIGTERM")
  await app.exited
  const [stdout, stderr] = await Promise.all([stdoutPromise, stderrPromise])

  const finalDb = new Database(join(homeDir, "ichor.db"), { readonly: true })
  const allDocs = finalDb.query<{ json: string }, []>("SELECT json FROM docs").all().map(r => r.json).join("\n")
  finalDb.close()

  const combined = `${allResponses.join("\n")}\n${allDocs}\n${stdout}\n${stderr}`
  for (const secretStr of [GOOD_TOKEN, BAD_TOKEN, URL_SECRET_1, URL_SECRET_2]) {
    need(!combined.includes(secretStr), `Secret string leaked in response/DB/logs: ${secretStr.slice(0, 8)}...`)
  }

  console.log("All add workspace checks passed (with/without key, public, private, hidden, wrong, empty, already added/archived, secret-in-URL, refused key, rate-limit fallback + clone cleanup, slow GitHub, redirects, guest/signed-out/origin refusals, double add, 3 differing wishes, deferred hello, silent orders.project, zero secret leaks).")
} finally {
  try { app.kill("SIGKILL") } catch {}
  apiServer.stop(true)
  rawServer.stop(true)
  evilServer.stop(true)
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
