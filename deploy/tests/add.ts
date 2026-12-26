/**
 * End-to-end and unit checks for adding a workspace (src/add.ts):
 * - Address parsing, untrusted text sanitizing, facts, hello text & 3 wishes
 * - GET /add/repos, POST /add/look, POST /add/branch, POST /add/see, POST /add/new (with and without GITHUB_TOKEN)
 * - Public, private with access, private API-only (access warning), private without access, wrong address,
 *   empty repo, already added (active + archived), key inside address, refused key, rate limit fallback,
 *   slow GitHub, same-origin redirect vs cross-origin redirect (no key leak), shallow clone cleanup,
 *   deferred hello replacement (and preserving after user writes), guest & signed-out & wrong-origin refusals,
 *   double /add/new idempotence, WebSocket orders.project silence, and zero secret leakage in responses/DB/logs.
 */
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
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
import {
  BAD_TOKEN,
  GOOD_TOKEN,
  URL_SECRET_1,
  URL_SECRET_2,
  seedMakeBelieveRepos,
  startMakeBelieveGitHub,
} from "../make-believe.ts"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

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
  need(tWeb.includes("It has tests, a README and automatic checks."), tWeb)
  const tCli = helloText("Tiny", fCli)
  need(tCli.includes("There are no tests, README or automatic checks yet."), tCli)
  const tReadme = helloText("Docs", factsFrom(["README.md"]))
  need(tReadme.includes("I see 1 file.") && tReadme.includes("It has a README, with no tests or automatic checks yet."), tReadme)
  const tTest = helloText("Tests", factsFrom(["test.ts"]))
  need(tTest.includes("with no README or automatic checks yet."), tTest)
  const lines = tWeb.split("\n")
  need(lines.length >= 2 && lines.length <= 4, `Hello text must be 2-4 lines, got ${lines.length}`)

  // Root/standalone test files (e.g. sindresorhus/slugify's test.js, plus test.ts, tests.py, spec.js) must count as tests.
  for (const tf of ["test.js", "test.ts", "tests.py", "spec.js", "src/test.js"]) {
    const ft = factsFrom(["README.md", "index.js", "package.json", tf])
    need(ft.hasTests, `factsFrom must count ${tf} as tests`)
    const ht = helloText("slugify", ft)
    need(!ht.includes("no tests") && ht.includes("tests"), `helloText for ${tf} must not say no tests: ${ht}`)
    const hw = helloWishes(ft)
    need(!hw.some(w => w.includes("Add automated tests")), `helloWishes for ${tf} must not offer Add automated tests: ${JSON.stringify(hw)}`)
  }
  need(!factsFrom(["README.md", "index.js", "test.txt", "test.md"]).hasTests, "Non-code test.txt/test.md must not count as tests")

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

seedMakeBelieveRepos(tmp, reposDir, otherDir)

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

const gh = startMakeBelieveGitHub()
const { apiUrl, rawUrl, apiCalls, rawCalls, evilHits } = gh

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
  const startDeadline = Date.now() + 60_000
  const keyPath = join(homeDir, "key")
  let ready = false
  while (Date.now() < startDeadline) {
    if (await fetch(`${baseUrl}/health`).then(r => r.ok, () => false) && existsSync(keyPath)) {
      ready = true
      break
    }
    need(app.exitCode === null, `Ichor exited before ready (code ${app.exitCode}).`)
    await Bun.sleep(50)
  }
  need(ready, `Ichor did not start within 60 s (${baseUrl}/health).`)
  const ownerKey = readFileSync(keyPath, "utf8").trim()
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
    ["POST", "/add/branch", { url: "owner/lantern-web", branch: "main" }],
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

    const checkBranch = (url: string, branch: string) => req("/add/branch", { method: "POST", cookie: ownerCookie, body: { url, branch } })
    for (const [url, branch, exists] of [
      ["owner/slow-see", "feature/demo", true],
      ["owner/slow-see", "nope", false],
      ["owner/secret-app", "release/main", true],
      ["owner/secret-app", "release", false],
      ["owner/secret-app", "tag-only", false],
      ["https://git.example.test/team/box", "main", true],
    ] as const) {
      const r = await checkBranch(url, branch)
      need(r.status === 200 && r.json.exists === exists, `Branch ${url} ${branch}: ${r.text}`)
    }
    for (const [url, branch] of [["owner/slow-see", "../main"], ["owner/slow-see", "-bad"], ["file:///tmp/repo", "main"]] as const) {
      const r = await checkBranch(url, branch)
      need(r.status === 400 && r.json.wrong, `Invalid branch request: ${r.text}`)
    }
    const unknown = await checkBranch("owner/secret-locked", "main")
    need(unknown.status === 503 && unknown.json.wrong && unknown.json.exists === undefined, `Hidden branch: ${unknown.text}`)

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

    // Empty repository -> owner adds a README -> looking again immediately sees it (not cached for 10 min).
    const lookEmpty = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/blank-repo" } })
    need(lookEmpty.status === 200 && !lookEmpty.json.ok && lookEmpty.json.fault?.kind === "empty", `Empty repo failed: ${lookEmpty.text}`)
    gh.setBlankReady(true)
    const lookEmptyAgain = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/blank-repo" } })
    need(lookEmptyAgain.status === 200 && lookEmptyAgain.json.ok && lookEmptyAgain.json.branch === "main" && lookEmptyAgain.json.sizeKb === 4,
      `Empty repo must become reachable immediately on look again after adding README: ${lookEmptyAgain.text}`)
    gh.setBlankReady(false)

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
    // A failed attempt under another spelling must not displace successful facts.
    const stale = await req("/add/see", { method: "POST", cookie: ownerCookie, body: { url: "OWNER/TINY-CLI", branch: "trunk" } })
    need(stale.status === 200 && stale.text === "{}", stale.text)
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
    need(hWeb && hWeb.from === "god" && hWeb.asks === false && Array.isArray(hWeb.wishes) && hWeb.wishes.length === 3,
      `Lantern hello invalid: ${JSON.stringify(hWeb)}`)
    need(hCli?.text.includes("There are no tests, README or automatic checks yet.") && hCli.from === "god" && hCli.asks === false && Array.isArray(hCli.wishes) && hCli.wishes.length === 3,
      `tiny-cli hello invalid: ${JSON.stringify(hCli)}`)
    need(hWeb.wishes.join("\n") !== hCli.wishes.join("\n"), "Two different repos must get different hello wishes")
    need(!hWeb.text.includes("@everyone") && !hWeb.text.includes("**") && !hWeb.text.includes(URL_SECRET_2),
      `Hello text leaked untrusted markdown/@/secret: ${hWeb.text}`)

    // Deferred hello replacement: create workspace BEFORE /add/see, then /add/see replaces hello (same id, same at).
    await req("/add/see", { method: "POST", cookie: ownerCookie, body: { url: "https://git.example.test/team/box", branch: "other" } })
    const newBox = await req("/add/new", { method: "POST", cookie: ownerCookie, body: { url: "https://git.example.test/team/box", name: "Team Box", branch: "main" } })
    need(newBox.status === 200 && newBox.json.id, `newBox failed: ${newBox.text}`)
    const helloBefore = getDoc("message", `hello-${newBox.json.id}`)
    need(helloBefore.text.includes("still looking"), `Expected placeholder hello before see: ${helloBefore.text}`)
    await Bun.sleep(20)
    const seeBox = await req("/add/see", { method: "POST", cookie: ownerCookie, body: { url: "https://git.example.test/team/box", branch: "main" } })
    need(seeBox.status === 200 && seeBox.json.files === 3, `seeBox failed: ${seeBox.text}`)
    const helloAfter = getDoc("message", `hello-${newBox.json.id}`)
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
    const failed = await req("/add/see", { method: "POST", cookie: ownerCookie, body: { url: "OWNER/RATE-LIMITED-2", branch: "develop" } })
    need(failed.status === 200 && failed.text === "{}", failed.text)
    need(getDoc("message", `hello-${newRate.json.id}`).text.includes("still looking"), "Failure replaced a conversation")
    const retry = await req("/add/see", { method: "POST", cookie: ownerCookie, body: { url: "owner/rate-limited-2", branch: "develop" } })
    need(retry.status === 200 && retry.json.files === 2, retry.text)
    const helloKept = getDoc("message", `hello-${newRate.json.id}`)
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
    need(lookPrivKey.status === 200 && lookPrivKey.json.ok && lookPrivKey.json.private === true && !lookPrivKey.json.accessWarning && !lookPrivKey.json.notes?.length,
      `Private with key+server failed: ${lookPrivKey.text}`)
    const seePrivKey = await req("/add/see", { method: "POST", cookie: ownerCookie, body: { url: lookPrivKey.json.url, branch: lookPrivKey.json.branch } })
    need(seePrivKey.status === 200 && seePrivKey.json.files === 4 && seePrivKey.json.logo?.startsWith("data:image/svg+xml;base64,"),
      `Private see with key failed: ${seePrivKey.text}`)

    // Private readable by API, unreachable by server `local`, read-only key -> one warning and a separate read-only note.
    const lookApiOnly = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/secret-api-only" } })
    need(lookApiOnly.status === 200 && lookApiOnly.json.ok && lookApiOnly.json.private === true
      && lookApiOnly.json.accessWarning === "GitHub shows this private repository, but server local cannot reach it yet."
      && lookApiOnly.json.notes?.length === 1
      && lookApiOnly.json.notes?.some((n: string) => /only read/i.test(n)),
      `Private API-only server/read-only notes missing: ${lookApiOnly.text}`)

    for (const early of [true, false]) {
      const url = early ? "owner/secret-api-only" : "owner/secret-api-late"
      const inspect = async () => {
        const r = await req("/add/see", { method: "POST", cookie: ownerCookie, body: { url, branch: "main" } })
        need(r.status === 200 && r.text === "{}", `Unreadable files: ${r.text}`)
      }
      if (early) await inspect()
      const made = await req("/add/new", { method: "POST", cookie: ownerCookie, body: { url: url + ".git", name: "Private", branch: "main" } })
      need(made.status === 200 && made.json.id, made.text)
      const readHello = () => getDoc("message", `hello-${made.json.id}`)
      const before = readHello()
      if (!early) {
        need(before.text.includes("still looking"), before.text)
        await inspect()
      }
      const after = readHello()
      need(after.id === before.id && after.at === before.at, "Failure changed the greeting identity or time")
      need(after.text.startsWith("I am the God of Private.") && !after.text.includes("still looking")
        && after.text.endsWith("I could not read the repository files. Pick a wish below or write your own."), after.text)
      need(JSON.stringify(after.wishes) === JSON.stringify(helloWishes()), "Failure must keep general wishes")
    }
    checkDb.close()

    // Private without access (with key) -> hidden with different text from without key,
    // then owner gives access -> looking again immediately sees it (404 not cached for 10 min).
    const lookHiddenKey = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/secret-locked" } })
    need(lookHiddenKey.status === 200 && !lookHiddenKey.json.ok && lookHiddenKey.json.fault?.kind === "hidden",
      `Private without access (with key) failed: ${lookHiddenKey.text}`)
    need(lookHiddenKey.json.fault.text !== lookHiddenNoKey.json.fault.text,
      "Hidden fault text must differ with and without a GitHub key")
    gh.setLockedAccessible(true)
    const lookUnlocked = await req("/add/look", { method: "POST", cookie: ownerCookie, body: { text: "owner/secret-locked" } })
    need(lookUnlocked.status === 200 && lookUnlocked.json.ok && lookUnlocked.json.private === true,
      `Locked repo must become reachable immediately on look again after granting access: ${lookUnlocked.text}`)
    gh.setLockedAccessible(false)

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
  gh.stop()
  rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
