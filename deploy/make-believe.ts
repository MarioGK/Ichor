/** Shared make-believe GitHub API/raw servers and local bare Git repos for add-workspace tests. */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { freePort } from "./side.ts"

export const GOOD_TOKEN = "ghp_TESTGOODTOKEN9876543210abcdef"
export const BAD_TOKEN = "ghp_TESTBADTOKEN1234567890fedcba"
export const URL_SECRET_1 = "supersecretpass99"
export const URL_SECRET_2 = "ghp_URLSECRET1234567890abcdef12"

export const VALID_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="64" height="64"><circle cx="32" cy="32" r="24" fill="#d41328"/></svg>`
export const VALID_SVG_BYTES = new TextEncoder().encode(VALID_SVG)
export const LANTERN_README = `# **Lantern Web** @everyone [link](https://evil.example) ${URL_SECRET_2}\n\nA friendly web app.\n`

export type MockUserRepo = {
  full_name: string
  private: boolean
  pushed_at: string
  description?: string
}

function gitSync(tmp: string, cwd: string, args: string[]) {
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

export function makeBareRepo(tmp: string, base: string, rel: string, branch: string, files: Record<string, string | Uint8Array>) {
  const bare = join(base, rel)
  mkdirSync(dirname(bare), { recursive: true })
  if (!Object.keys(files).length) {
    gitSync(tmp, base, ["init", "--bare", "-b", branch, bare])
    return
  }
  const work = mkdtempSync(join(tmp, "work-"))
  gitSync(tmp, work, ["init", "-b", branch])
  for (const [path, content] of Object.entries(files)) {
    const full = join(work, path)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  gitSync(tmp, work, ["add", "."])
  gitSync(tmp, work, ["commit", "-m", "initial"])
  gitSync(tmp, base, ["clone", "--bare", work, bare])
  rmSync(work, { recursive: true, force: true })
}

export function seedMakeBelieveRepos(tmp: string, reposDir: string, otherDir: string) {
  mkdirSync(reposDir, { recursive: true })
  mkdirSync(otherDir, { recursive: true })
  writeFileSync(
    join(tmp, ".gitconfig"),
    `[url "file://${reposDir}/"]\n\tinsteadOf = https://github.com/\n[url "file://${otherDir}/"]\n\tinsteadOf = https://git.example.test/\n`,
  )

  makeBareRepo(tmp, reposDir, "owner/lantern-web", "main", {
    "README.md": LANTERN_README,
    "logo.svg": VALID_SVG,
    "src/index.tsx": "export const app = 1\n",
    "src/app.css": "body { color: #111; }\n",
    "package.json": '{"name":"lantern-web"}\n',
    "tests/app.test.ts": "console.log('ok')\n",
    ".github/workflows/ci.yml": "name: ci\n",
  })
  makeBareRepo(tmp, reposDir, "owner/tiny-cli", "trunk", {
    "main.py": "print('hi')\n",
    "util.py": "x = 1\n",
  })
  makeBareRepo(tmp, reposDir, "owner/secret-app", "main", {
    "README.md": "# Secret App\n",
    "logo.svg": VALID_SVG,
    "src/main.go": "package main\n",
    "go.mod": "module example.com/secret\n",
  })
  gitSync(tmp, join(reposDir, "owner/secret-app"), ["branch", "release/main"])
  gitSync(tmp, join(reposDir, "owner/secret-app"), ["tag", "tag-only"])
  makeBareRepo(tmp, reposDir, "owner/blank-repo", "main", {})
  makeBareRepo(tmp, reposDir, "owner/rate-limited", "develop", {
    "README.md": "# Rate Limited App\n",
    "logo.svg": VALID_SVG,
    "src/app.ts": "export const x = 1\n",
  })
  makeBareRepo(tmp, reposDir, "owner/rate-limited-2", "develop", {
    "README.md": "# Rate Limited Two\n",
    "src/app.ts": "export const x = 2\n",
  })
  makeBareRepo(tmp, otherDir, "team/box", "main", {
    "README.md": "# Team Box\n",
    "main.rs": "fn main() {}\n",
    "Cargo.toml": '[package]\nname = "box"\n',
  })
}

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

const DEFAULT_USER_REPOS: MockUserRepo[] = [
  { full_name: "owner/existing-active", private: false, pushed_at: "2026-12-20T10:00:00Z", description: "Active one" },
  { full_name: "owner/secret-app", private: true, pushed_at: "2026-12-24T12:00:00Z", description: "Private repo" },
  { full_name: "owner/lantern-web", private: false, pushed_at: "2026-12-22T09:00:00Z", description: "Web app" },
]

export function startMakeBelieveGitHub(opts: { extraRepos?: MockUserRepo[] } = {}) {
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

  const rawFiles: Record<string, string | Uint8Array<ArrayBuffer>> = {
    "/owner/lantern-web/main/README.md": LANTERN_README,
    "/owner/lantern-web/main/logo.svg": VALID_SVG_BYTES,
    "/owner/slow-see/main/README.md": "# Slow See\n",
    "/owner/slow-see/main/logo.svg": VALID_SVG_BYTES,
    "/owner/tiny-cli/trunk/main.py": "print('hi')\n",
    "/owner/blank-repo/main/README.md": "# Blank Repo\n\nNow with a README.\n",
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
      if (r.headers.get("authorization")) return new Response("leaked auth to raw", { status: 500 })
      const hit = rawFiles[p]
      if (hit === undefined) return new Response("not found", { status: 404 })
      return new Response(hit)
    },
  })

  const userRepos = [...DEFAULT_USER_REPOS, ...(opts.extraRepos ?? [])]
  const apiPort = freePort()
  const apiUrl = `http://127.0.0.1:${apiPort}`
  const apiCalls: { path: string; hasAuth: boolean }[] = []
  let blankReady = false
  let lockedAccessible = false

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
        const per = Number(u.searchParams.get("per_page") ?? "100")
        const start = (page - 1) * per
        return Response.json(userRepos.slice(start, start + per))
      }

      if (u.pathname === "/repos/owner/slow-repo") {
        await new Promise<void>(resolve => {
          const t = setTimeout(resolve, 15_000)
          t.unref?.()
          r.signal.addEventListener("abort", () => { clearTimeout(t); resolve() }, { once: true })
        })
        return Response.json({ name: "slow-repo", full_name: "owner/slow-repo", default_branch: "main", private: false, size: 10 })
      }
      if (u.pathname === "/repos/owner/slow-ok") {
        await new Promise<void>(resolve => {
          const t = setTimeout(resolve, 450)
          t.unref?.()
          r.signal.addEventListener("abort", () => { clearTimeout(t); resolve() }, { once: true })
        })
        return Response.json({
          name: "slow-ok",
          full_name: "owner/slow-ok",
          default_branch: "main",
          private: false,
          size: 12,
          description: "Slow but reachable repo",
        })
      }
      if (u.pathname === "/repos/owner/slow-ok/git/trees/main") {
        return Response.json({
          sha: "tree-slow-ok",
          tree: [
            { path: "README.md", mode: "100644", type: "blob", sha: SHA_SEC_README, size: 13 },
            { path: "test.js", mode: "100644", type: "blob", sha: SHA_TEST, size: 18 },
          ],
        })
      }
      if (u.pathname === "/repos/owner/slow-see/branches") return Response.json([{ name: "main" }])
      if (decodeURIComponent(u.pathname) === "/repos/owner/slow-see/branches/feature/demo") {
        return Response.json({ name: "feature/demo" })
      }
      if (u.pathname === "/repos/owner/slow-see/branches/main") return Response.json({ name: "main" })
      if (u.pathname === "/repos/owner/slow-see") {
        return Response.json({
          name: "slow-see",
          full_name: "owner/slow-see",
          default_branch: "main",
          private: false,
          size: 14,
          description: "Fast look, slow tree",
        })
      }
      if (u.pathname === "/repos/owner/slow-see/git/trees/main") {
        await new Promise<void>(resolve => {
          const t = setTimeout(resolve, 800)
          t.unref?.()
          r.signal.addEventListener("abort", () => { clearTimeout(t); resolve() }, { once: true })
        })
        return Response.json({
          sha: "tree-slow-see",
          tree: [
            { path: "README.md", mode: "100644", type: "blob", sha: SHA_SEC_README, size: 13 },
            { path: "logo.svg", mode: "100644", type: "blob", sha: SHA_LOGO, size: VALID_SVG_BYTES.byteLength },
            { path: "index.ts", mode: "100644", type: "blob", sha: SHA_TSX, size: 20 },
          ],
        })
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
      if (/^\/repos\/owner\/secret-api-(only|late)\/git\/trees\//.test(u.pathname)) {
        return Response.json({ message: "Files unavailable" }, { status: 403 })
      }
      if (u.pathname === "/repos/owner/secret-api-only" || u.pathname === "/repos/owner/secret-api-late") {
        if (!authed) return Response.json({ message: "Not Found" }, { status: 404 })
        return Response.json({
          name: u.pathname.split("/").at(-1),
          full_name: u.pathname.slice("/repos/".length),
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
          size: blankReady ? 4 : 0,
        })
      }
      if (u.pathname === "/repos/owner/blank-repo/branches") {
        return Response.json(blankReady ? [{ name: "main" }] : [])
      }
      if (u.pathname === "/repos/owner/blank-repo/git/trees/main") {
        if (!blankReady) return Response.json({ message: "Git Repository is empty." }, { status: 409 })
        return Response.json({
          sha: "tree-blank",
          tree: [
            { path: "README.md", mode: "100644", type: "blob", sha: SHA_SEC_README, size: 32 },
          ],
        })
      }
      if (u.pathname === "/repos/owner/secret-locked") {
        if (!lockedAccessible) return Response.json({ message: "Not Found" }, { status: 404 })
        return Response.json({
          name: "secret-locked",
          full_name: "owner/secret-locked",
          default_branch: "main",
          private: authed,
          size: 10,
          description: "Accessible after granting access",
          ...(authed ? { permissions: { push: true, pull: true } } : {}),
        })
      }
      if (u.pathname === "/repos/owner/secret-locked/git/trees/main") {
        if (!lockedAccessible) return Response.json({ message: "Not Found" }, { status: 404 })
        return Response.json({
          sha: "tree-locked",
          tree: [
            { path: "README.md", mode: "100644", type: "blob", sha: SHA_SEC_README, size: 13 },
          ],
        })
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

  return {
    apiUrl,
    rawUrl,
    evilUrl,
    apiCalls,
    rawCalls,
    evilHits,
    setBlankReady(ready: boolean) {
      blankReady = ready
    },
    setLockedAccessible(accessible: boolean) {
      lockedAccessible = accessible
    },
    stop() {
      apiServer.stop(true)
      rawServer.stop(true)
      evilServer.stop(true)
    },
  }
}
