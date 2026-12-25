/**
 * A made-up GitHub for tests: making an app from a manifest, installations, tokens for one repository, and real Git over
 * HTTP. It checks what GitHub checks: the signature of the app, which repositories a token is for, and what it may do.
 */
import { createHmac, createVerify, generateKeyPairSync, randomBytes } from "node:crypto"

type Installed = { id: number; account: string; repos: string[] | "all"; off?: boolean; rights?: "read" | "write" }
type Minted = { token: string; repos: string[]; rights: Record<string, string>; until: number }

const ids = new Map<string, number>()
export const idOf = (login: string) => { const l = login.toLowerCase(); if (!ids.has(l)) ids.set(l, 1000 + ids.size); return ids.get(l)! }

export function fakeGithub(root = "/nowhere") {
  const pair = generateKeyPairSync("rsa", { modulusLength: 2048, publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs1", format: "pem" } })
  const g = {
    /** What the test sets. */
    app: undefined as { id: number; client_id: string; slug: string; name: string } | undefined,
    pem: pair.privateKey, hook: "hook-secret-0123456789", owner: "Owner",
    installed: [] as Installed[], asked: [] as string[],
    repos: [] as { full: string; private: boolean; pushed: string }[],
    codes: new Map<string, string>(),
    lifeMs: 3_600_000,
    /** "down" answers with 503, "silent" not at all. */
    mode: "" as "" | "down" | "silent",
    /** What was asked, and which tokens were made. */
    seen: [] as { method: string; path: string; auth: string }[],
    minted: [] as Minted[],
    form: undefined as { manifest: any; state: string } | undefined,
    url: "",
  }
  const sign = (body: string, key = g.hook) => `sha256=${createHmac("sha256", key).update(body).digest("hex")}`
  /** The owner taps "Create GitHub App": the address that the browser is sent back to. */
  const create = () => {
    const code = randomBytes(10).toString("hex"), m = g.form!.manifest
    g.codes.set(code, m.name)
    return `${m.redirect_url}?code=${code}&state=${encodeURIComponent(g.form!.state)}`
  }
  const no = (status: number, message: string) => Response.json({ message }, { status })
  const account = (login: string) => ({ login, id: idOf(login), type: "Organization" })
  const shown = (i: Installed) => ({ id: i.id, account: account(i.account), html_url: `${g.url}/organizations/${i.account}/settings/installations/${i.id}`, repository_selection: i.repos === "all" ? "all" : "selected", suspended_at: i.off ? new Date().toISOString() : null, permissions: { contents: i.rights ?? "write", metadata: "read" } })
  const has = (i: Installed, full: string) => i.account.toLowerCase() === full.split("/")[0]!.toLowerCase() && (i.repos === "all" ? g.repos.some(r => r.full.toLowerCase() === full.toLowerCase()) : i.repos.some(r => r.toLowerCase() === full.toLowerCase()))
  const repo = (r: (typeof g.repos)[number]) => ({ id: idOf(r.full), full_name: r.full, name: r.full.split("/")[1], private: r.private, pushed_at: r.pushed, description: null, default_branch: "main", size: 10 })

  function isApp(auth: string) {
    if (!g.app) return false
    const [head = "", body = "", sig = ""] = auth.replace(/^Bearer /, "").split(".")
    if (!createVerify("RSA-SHA256").update(`${head}.${body}`).verify(pair.publicKey, sig, "base64url")) return false
    const c = JSON.parse(Buffer.from(body, "base64url").toString()), now = Date.now() / 1000
    return c.iss === g.app.client_id && c.iat <= now && c.exp > now && c.exp - now <= 600
  }
  const tokenOf = (auth: string) => g.minted.find(m => auth === `Bearer ${m.token}` && m.until > Date.now())

  async function git(r: Request, u: URL, auth: string) {
    const [, full = "", what = ""] = /^\/([^/]+\/[^/]+?)\.git\/(.+)$/.exec(u.pathname) ?? []
    const word = Buffer.from(auth.replace(/^Basic /, ""), "base64").toString().split(":")[1]
    const m = g.minted.find(m => m.token === word && m.until > Date.now())
    if (!m) return new Response("Who are you?", { status: 401 })
    const writes = what === "git-receive-pack" || u.searchParams.get("service") === "git-receive-pack"
    if (!m.repos.includes(full.toLowerCase())) return new Response("Not found.", { status: 404 })
    if (writes && m.rights.contents !== "write") return new Response("Read only.", { status: 403 })
    const body = Buffer.from(await r.arrayBuffer())
    const p = Bun.spawn(["git", "http-backend"], {
      stdin: body, stdout: "pipe", stderr: "inherit",
      env: {
        PATH: process.env.PATH!, GIT_PROJECT_ROOT: root, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: `/${full.toLowerCase()}.git/${what}`, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: r.method,
        CONTENT_TYPE: r.headers.get("content-type") ?? "", CONTENT_LENGTH: `${body.length}`, REMOTE_USER: "x",
        ...(r.headers.has("content-encoding") && { HTTP_CONTENT_ENCODING: r.headers.get("content-encoding")! }),
        ...(r.headers.has("git-protocol") && { GIT_PROTOCOL: r.headers.get("git-protocol")! }),
      },
    })
    const out = Buffer.from(await new Response(p.stdout).arrayBuffer()), at = out.indexOf("\r\n\r\n")
    const headers = new Headers(out.subarray(0, at).toString().split("\r\n").map(l => l.split(": ") as [string, string]))
    return new Response(out.subarray(at + 4), { status: Number(headers.get("status")?.split(" ")[0] ?? 200), headers })
  }

  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0, idleTimeout: 60, maxRequestBodySize: 1e9,
    async fetch(r) {
      const u = new URL(r.url), path = u.pathname, auth = r.headers.get("authorization") ?? "", post = r.method === "POST"
      g.seen.push({ method: r.method, path, auth })
      if (g.mode === "silent") return new Promise<Response>(() => {})
      if (g.mode === "down") return no(503, "Down.")
      if (path.includes(".git/")) return git(r, u, auth)
      // The page that shows the app filled in.
      if (path === "/settings/apps/new" && post) {
        const f = await r.formData()
        g.form = { manifest: JSON.parse(String(f.get("manifest"))), state: u.searchParams.get("state") ?? "" }
        return new Response(`<!doctype html><meta name="viewport" content="width=device-width"><h1>Create GitHub App</h1><p id="name"></p><a id="create" href="${create().replace(/&/g, "&amp;")}">Create GitHub App</a>`, { headers: { "content-type": "text/html" } })
      }
      const made = /^\/app-manifests\/([\w-]+)\/conversions$/.exec(path)
      if (made && post) {
        const name = g.codes.get(made[1]!)
        if (!name) return no(404, "Not Found")
        g.codes.delete(made[1]!)
        const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-")
        g.app = { id: 77, client_id: "Iv23liTest", slug, name }
        return Response.json({ ...g.app, owner: account(g.owner), pem: g.pem, webhook_secret: g.hook, client_secret: "client-secret-never-kept" }, { status: 201 })
      }
      if (path.startsWith("/apps/")) return path === `/apps/${g.app?.slug}` ? Response.json(g.app) : no(404, "Not Found")
      const user = /^\/users\/([\w-]+)$/.exec(path)
      if (user) return g.repos.some(x => x.full.toLowerCase().startsWith(`${user[1]!.toLowerCase()}/`)) ? Response.json(account(user[1]!)) : no(404, "Not Found")

      const minted = tokenOf(auth)
      if (path === "/installation/repositories") {
        if (!minted) return no(401, "Bad credentials")
        const list = g.repos.filter(x => minted.repos.includes(x.full.toLowerCase())), page = Number(u.searchParams.get("page") ?? 1)
        return Response.json({ total_count: list.length, repositories: list.slice((page - 1) * 100, page * 100).map(repo) })
      }
      if (path.startsWith("/repos/") && auth && !minted && !isApp(auth)) return no(401, "Bad credentials")
      const one = /^\/repos\/([^/]+\/[^/]+)$/.exec(path)
      if (one) {
        const x = g.repos.find(x => x.full.toLowerCase() === one[1]!.toLowerCase())
        return x && (!x.private || minted?.repos.includes(x.full.toLowerCase())) ? Response.json(repo(x)) : no(404, "Not Found")
      }
      if (!isApp(auth)) return no(401, "A JSON web token could not be decoded")
      if (path === "/app") return Response.json({ ...g.app, owner: account(g.owner) })
      if (path === "/app/installations") return Response.json(g.installed.map(shown))
      if (path === "/app/installation-requests") return Response.json(g.asked.map((a, n) => ({ id: n, account: account(a), requester: account("somebody") })))
      const at = /^\/repos\/([^/]+\/[^/]+)\/installation$/.exec(path)
      if (at) { const i = g.installed.find(i => has(i, at[1]!)); return i ? Response.json(shown(i)) : no(404, "Not Found") }
      const mint = /^\/app\/installations\/(\d+)\/access_tokens$/.exec(path)
      if (mint && post) {
        const i = g.installed.find(i => i.id === Number(mint[1]))
        if (!i) return no(404, "Not Found")
        if (i.off) return no(403, "This installation has been suspended")
        const x = await r.json() as { repositories?: string[]; permissions?: Record<string, string> }
        const repos = (x.repositories?.map(n => `${i.account}/${n}`) ?? g.repos.map(r => r.full).filter(f => has(i, f))).map(f => f.toLowerCase())
        const rights = x.permissions ?? { contents: "write", metadata: "read" }
        if (!repos.every(f => has(i, f)) || (rights.contents === "write" && i.rights === "read")) return no(422, "Not granted")
        const m = { token: `ghs_77_eyJ${randomBytes(12).toString("hex")}.eyJ${randomBytes(12).toString("hex")}.${randomBytes(12).toString("hex")}`, repos, rights, until: Date.now() + g.lifeMs }
        g.minted.push(m)
        return Response.json({ token: m.token, expires_at: new Date(m.until).toISOString(), permissions: rights }, { status: 201 })
      }
      return no(404, "Not Found")
    },
  })
  g.url = `http://127.0.0.1:${server.port}`
  return Object.assign(g, { sign, create, stop: () => { void server.stop(true) } })
}
