#!/usr/bin/env bun
/**
 * Tries the relay of the rented machines: `bun deploy/relay-test.ts`. Ichor runs in this process with an empty home, the
 * model proxy is make-believe, and GitHub is `git http-backend` over bare repositories here. The real Git does the rest.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { randomBytes } from "node:crypto"
import { gzipSync } from "node:zlib"
import { freePort } from "./side.ts"

const root = mkdtempSync("/tmp/ichor-relay-"), port = freePort(), origin = `http://127.0.0.1:${port}`
const MODEL_KEY = "model-key-0123456789abcdef", GITHUB_TOKEN = "github-token-0123456789abcdef"
let passed = 0
const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what); passed++ }
const until = async (what: string, ok: () => unknown) => { for (const end = Date.now() + 3_000; !ok(); await Bun.sleep(10)) if (Date.now() > end) throw new Error(what); passed++ }

// --- The make-believe model proxy ---

type Seen = { path: string; query: string; headers: Headers; got: number; cancelled: boolean; let?: () => void }
const seen: Seen[] = []
const models = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 0, maxRequestBodySize: 1e9,
  async fetch(r) {
    const u = new URL(r.url), x: Seen = { path: u.pathname, query: u.search, headers: r.headers, got: 0, cancelled: false }
    seen.push(x)
    r.signal.addEventListener("abort", () => { x.cancelled = true })
    const mode = r.headers.get("anthropic-beta")
    if (r.body) { const reader = r.body.getReader(); for (;;) { const c = await reader.read().catch(() => ({ done: true, value: undefined })); if (c.done) break; x.got += c.value!.length } }
    // A first part, and the rest only when the test says so.
    if (mode === "hold") return new Response(new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode("first\n")); x.let = () => { c.enqueue(new TextEncoder().encode("last\n")); c.close() } },
      cancel() { x.cancelled = true },
    }), { headers: { "content-type": "text/event-stream" } })
    // An answer that names the key, cut in the middle of it.
    if (mode === "leak") return new Response(new ReadableStream({
      async start(c) {
        for (const part of [`bad key ${MODEL_KEY.slice(0, 7)}`, `${MODEL_KEY.slice(7)} and ${MODEL_KEY}; ${MODEL_KEY.slice(0, 5)}`]) { c.enqueue(new TextEncoder().encode(part)); await Bun.sleep(20) }
        c.close()
      },
    }), { status: 400, headers: { "x-request-id": MODEL_KEY, "set-cookie": "a=b" } })
    if (mode === "refuse") return new Response(`no such key: ${MODEL_KEY}`, { status: 401 })
    return Response.json({ ok: true }, { headers: { "set-cookie": "a=b", "request-id": "r1", server: "proxy" } })
  },
})

// --- The make-believe GitHub ---

const asked: { method: string; path: string; encoding: string | null; protocol: string | null; length: string | null; auth: string | null; cookie: string | null }[] = []
const github = Bun.serve({
  hostname: "127.0.0.1", port: 0, idleTimeout: 0, maxRequestBodySize: 1e9,
  async fetch(r) {
    const u = new URL(r.url)
    asked.push({ method: r.method, path: u.pathname, encoding: r.headers.get("content-encoding"), protocol: r.headers.get("git-protocol"), length: r.headers.get("content-length"), auth: r.headers.get("authorization"), cookie: r.headers.get("cookie") })
    if (r.headers.get("authorization") !== `Basic ${btoa(`x-access-token:${GITHUB_TOKEN}`)}`) return new Response("Who are you?", { status: 401 })
    const body = Buffer.from(await r.arrayBuffer())
    const p = Bun.spawn(["git", "http-backend"], {
      stdin: body, stdout: "pipe", stderr: "inherit",
      env: {
        PATH: process.env.PATH!, GIT_PROJECT_ROOT: `${root}/github`, GIT_HTTP_EXPORT_ALL: "1", PATH_INFO: u.pathname, QUERY_STRING: u.search.slice(1), REQUEST_METHOD: r.method,
        CONTENT_TYPE: r.headers.get("content-type") ?? "", CONTENT_LENGTH: `${body.length}`,
        ...(r.headers.has("content-encoding") && { HTTP_CONTENT_ENCODING: r.headers.get("content-encoding")! }),
        ...(r.headers.has("git-protocol") && { GIT_PROTOCOL: r.headers.get("git-protocol")! }),
      },
    })
    const out = Buffer.from(await new Response(p.stdout).arrayBuffer()), at = out.indexOf("\r\n\r\n")
    const headers = new Headers(out.subarray(0, at).toString().split("\r\n").map(l => l.split(": ") as [string, string]))
    return new Response(out.subarray(at + 4), { status: Number(headers.get("status")?.split(" ")[0] ?? 200), headers })
  },
})

// --- Ichor itself ---

for (const name of Object.keys(process.env)) if (/^(ICHOR_|TS_|MODEL_|GITHUB_|AGENT37|SPEECH)/.test(name)) delete process.env[name]
Object.assign(process.env, {
  ICHOR_HOME: `${root}/home`, ICHOR_PORT: `${port}`, ICHOR_HOST: "127.0.0.1", ICHOR_ORIGIN: origin, ICHOR_EMPTY: "1",
  ICHOR_GITHUB_URL: `http://127.0.0.1:${github.port}`, MODEL_URL: `http://127.0.0.1:${models.port}/v1/`, MODEL_KEY, GITHUB_TOKEN,
})
const { get, save } = await import("../src/store.ts")
const relay = await import("../src/relay.ts")
await import("../src/main.ts")

const rent = { on: true, most: 2, day_usd: 1, month_usd: 10, cpu: 4, memory_gb: 8, disk_gb: 20, idle_min: 10, delete_days: 3 }
const settings = (on = true, halted?: boolean) => save("settings", { id: "main", rent: { ...rent, on }, rent_state: { at: 0, day_usd: 0, month_usd: 0, halted } })
/** The workspace that the machine was made for. A machine never reaches the repository of another one. */
let worksFor = ""
const machine = (state: "awake" | "asleep" | "making" = "awake", id = "a37-test") => save("server", { id, ssh: null, on: true, rented: { instance: `i-${id}`, state, made: 0, project: worksFor } })
const project = (name: string, rule: "any" | "only" | "but" = "any", servers: string[] = [], url = `https://github.com/Owner/${name}`) =>
  save("project", { id: name, name, url, branch: "main", rule, servers, push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
settings()
machine()
let token = relay.issue("i-a37-test")

// --- The models ---

const ask = (path: string, init: RequestInit & { duplex?: string } = {}, as = token) => fetch(`${origin}/relay/model${path}`, { ...init, headers: { authorization: `Bearer ${as}`, ...init.headers as object } })
const post = (headers: Record<string, string> = {}, body: BodyInit = "{}") => ask("/v1/messages", { method: "POST", body, headers })

{
  const r = await ask("/v1/messages?beta=true&key=mine&auth_token=mine", { method: "POST", body: "12345", headers: { cookie: "ichor=abc", "x-forwarded-for": "1.2.3.4", "x-forwarded-host": "h", "x-goog-api-key": token, "x-secret": "s", "anthropic-version": "2023-06-01", "content-type": "application/json" } })
  const s = seen.at(-1)!
  need(r.status === 200 && s.path === "/v1/messages" && s.got === 5, "A request does not arrive.")
  need(s.headers.get("authorization") === `Bearer ${MODEL_KEY}` && s.query === "?beta=true", "The key is not put in, or a key of the query goes on.")
  need(!["cookie", "x-forwarded-for", "x-forwarded-host", "x-goog-api-key", "x-secret", "x-api-key"].some(h => s.headers.has(h)) && !JSON.stringify([...s.headers]).includes(token), "A header of the caller goes on.")
  need(s.headers.get("anthropic-version") === "2023-06-01", "A header that the proxy needs is lost.")
  need(!r.headers.has("set-cookie") && r.headers.get("request-id") === "r1" && !r.headers.has("server"), "A header of the proxy comes back that should not.")
  await ask("/v1/models", { headers: { authorization: "", "x-api-key": token } }, "")
  need(seen.at(-1)!.headers.get("x-api-key") === MODEL_KEY && !seen.at(-1)!.headers.get("authorization"), "A key as x-api-key is not put in.")
  for (const [path, method] of [["/v1/messages/count_tokens", "POST"], ["/v1/responses", "POST"], ["/v1/chat/completions", "POST"]] as const) need((await ask(path, { method, body: "{}" })).status === 200, `${path} does not work.`)
  const before = seen.length
  for (const [path, method] of [["/v1/messages", "GET"], ["/v1/models", "POST"], ["/v1/files", "GET"], ["/v0/management/config", "GET"], ["/v1/messages/../../v0/management", "POST"], ["/v1/%2e%2e/v0", "GET"], ["/v1/responses/compact", "POST"]] as const)
    need((await ask(path, { method })).status === 404, `${method} ${path} is let through.`)
  need(seen.length === before, "A forbidden path reached the proxy.")
}
{
  const leak = await post({ "anthropic-beta": "leak" }), text = await leak.text()
  need(leak.status === 400 && !text.includes(MODEL_KEY) && text === `bad key [hidden] and [hidden]; ${MODEL_KEY.slice(0, 5)}`, `The key comes back: ${text}`)
  need(!leak.headers.has("x-request-id") && !leak.headers.has("set-cookie"), "The key comes back in a header.")
  const refused = await post({ "anthropic-beta": "refuse" })
  need(refused.status === 502 && !(await refused.text()).includes(MODEL_KEY), "A refusal of Ichor's key comes back as it is.")
}
{
  // Both directions without buffering.
  let send!: ReadableStreamDefaultController<Uint8Array>
  const body = new ReadableStream<Uint8Array>({ start(c) { send = c; c.enqueue(new Uint8Array(100)) } })
  const answer = ask("/v1/messages", { method: "POST", body, duplex: "half", headers: { "anthropic-beta": "hold" } })
  const at = seen.length
  await until("The body does not arrive while it is being sent.", () => seen[at]?.got === 100)
  send.enqueue(new Uint8Array(50))
  await until("The next part does not arrive.", () => seen[at]?.got === 150)
  send.close()
  const reader = (await answer).body!.getReader()
  need(new TextDecoder().decode((await reader.read()).value) === "first\n", "The answer does not arrive while it is being made.")
  seen[at]!.let!()
  need(new TextDecoder().decode((await reader.read()).value) === "last\n" && (await reader.read()).done, "The end of the answer is lost.")
}
/** A request whose answer has begun and has not ended. */
async function holding(as = token, signal?: AbortSignal) {
  const at = seen.length, r = await ask("/v1/messages", { method: "POST", body: "{}", headers: { "anthropic-beta": "hold" }, signal }, as)
  if (r.status !== 200) return { status: r.status, at: undefined, rest: async () => "" }
  const reader = r.body!.getReader()
  await reader.read()
  return { status: 200, at: seen[at]!, rest: async () => { try { for (;;) if ((await reader.read()).done) return "whole" } catch { return "cut" } } }
}
{
  const gone = new AbortController(), h = await holding(token, gone.signal)
  gone.abort()
  await until("The proxy does not hear that the machine went away.", () => h.at!.cancelled)

  for (const [what, off, on] of [
    ["sleeping", () => machine("asleep"), () => machine()],
    ["renting off", () => settings(false), () => settings()],
    ["stopped", () => settings(true, true), () => settings()],
  ] as const) {
    const run = await holding()
    off()
    relay.sweep()
    need(await run.rest() === "cut", `A request goes on although ${what}.`)
    await until(`The proxy does not hear the cut (${what}).`, () => run.at!.cancelled)
    need((await post()).status === 401, `The token is good although ${what}.`)
    on()
  }
  need((await post()).status === 200, "The token is not good again.")
  machine("making")
  need((await post()).status === 200, "A machine that is being set up cannot use its token.")
  machine()

  const before = await holding(), old = token
  token = relay.issue("i-a37-test")
  need(await before.rest() === "cut" && (await post({}, "{}")).status === 200 && (await ask("/v1/models", {}, old)).status === 401, "The token before is still good after a new one.")
  relay.revoke("i-a37-test")
  need((await post()).status === 401, "A revoked token is good.")
  need((await ask("/v1/models", {}, relay.issue("i-a37-test", "machine", -1))).status === 401, "An ended token is good.")
  relay.keep("i-a37-test")
  need((await post()).status === 401, "An ended token came to life again.")
  need((await ask("/v1/models", {}, relay.issue("i-a37-test", "park", 60_000))).status === 401, "A pass for saving work asks a model.")
  need((await ask("/v1/models", {}, relay.issue("i-nobody"))).status === 401, "A token of a machine that is gone is good.")
  token = relay.issue("i-a37-test")
}
{
  // Sixteen at a time.
  const runs = []
  for (let i = 0; i < 16; i++) runs.push(await holding())
  need(runs.every(r => r.status === 200) && (await post()).status === 429, "More than 16 requests run at a time.")
  runs.forEach(r => r.at!.let!())
  for (const r of runs) await r.rest()
  need((await post()).status === 200, "Finished requests still count.")
}
{
  const at = seen.length
  need((await post({}, new Uint8Array(64 * 1024 * 1024 + 1))).status === 413 && seen.length === at, "A body that is too large is taken.")
  let n = 0
  const endless = new ReadableStream<Uint8Array>({ pull(c) { if (++n > 70) c.close(); else c.enqueue(new Uint8Array(1024 * 1024)) } })
  const r = await ask("/v1/messages", { method: "POST", body: endless, duplex: "half" }).catch(() => undefined)
  need(!r || r.status === 413, "A body without a length that is too large is taken.")
  need((seen[at]?.got ?? 0) <= 64 * 1024 * 1024, "More than 64 MB reached the proxy.")
}

// --- The repositories ---

/** A machine's Git, set up as the setup of a rented machine does it. */
function gitOf(home: string, as: string) {
  mkdirSync(home, { recursive: true })
  writeFileSync(`${home}/.git-credentials`, `http://ichor:${as}@127.0.0.1:${port}\n`)
  writeFileSync(`${home}/.gitconfig`, `[credential "${origin}"]\n\thelper = store\n[url "${origin}/relay/git/"]\n\tinsteadOf = https://github.com/\n\tinsteadOf = git@github.com:\n[user]\n\tname = m\n\temail = m@localhost\n[init]\n\tdefaultBranch = main\n`)
  return async (...args: string[]) => {
    const p = Bun.spawn(["git", ...args], { cwd: home, stdout: "pipe", stderr: "pipe", env: { PATH: process.env.PATH!, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" } })
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
    return { ok: await p.exited === 0, out: out.trim(), err }
  }
}
const own = gitOf(`${root}/owner`, "none")
async function must(run: ReturnType<typeof own>) { const r = await run; if (!r.ok) throw new Error(r.err); return r.out }
const bare = (name: string) => `${root}/github/owner/${name}.git`

for (const format of ["sha1", "sha256"]) {
  const name = `repo-${format}`, work = `${root}/machine-${format}/w`, git = gitOf(`${root}/machine-${format}`, token)
  await must(own("init", "-q", "--bare", `--object-format=${format}`, bare(name)))
  await must(own("-C", bare(name), "config", "http.receivepack", "true"))
  const seed = `${root}/owner/${name}`
  await must(own("init", "-q", `--object-format=${format}`, seed))
  writeFileSync(`${seed}/a`, "one\n")
  await must(own("-C", seed, "add", "a"))
  await must(own("-C", seed, "commit", "-qm", "one"))
  await must(own("-C", seed, "push", "-q", bare(name), "main"))
  project(name)
  worksFor = name; machine()

  asked.length = 0
  const cloned = await git("clone", "-q", `https://github.com/owner/${name}`, work)
  need(cloned.ok, `Clone (${format}): ${cloned.err}`)
  need(await must(git("-C", work, "rev-parse", "--show-object-format")) === format && asked.some(a => a.protocol === "version=2" && a.path.endsWith("git-upload-pack")), `Protocol v2 is not used (${format}).`)

  // Many new branches make a request that Git packs with gzip.
  const head = await must(own("-C", seed, "rev-parse", "HEAD"))
  const made = await Promise.all(Array.from({ length: 40 }, (_, i) => must(own("-C", seed, "commit-tree", `${head}^{tree}`, "-p", head, "-m", `b${i}`))))
  await must(own("-C", seed, "push", "-q", bare(name), ...made.map((c, i) => `${c}:refs/heads/b${i}`)))
  asked.length = 0
  const fetched = await git("-C", work, "fetch", "-q", "origin")
  need(fetched.ok && await must(git("-C", work, "rev-parse", "origin/b39")), `Fetch (${format}): ${fetched.err}`)
  need(asked.some(a => a.encoding === "gzip"), `No request was packed with gzip (${format}).`)

  // A push of more than a megabyte goes in chunks, after a probe with a flush alone.
  writeFileSync(`${work}/big`, randomBytes(3 * 1024 * 1024))
  await must(git("-C", work, "add", "big"))
  await must(git("-C", work, "commit", "-qm", "big"))
  asked.length = 0
  const pushed = await git("-C", work, "push", "-q", "-u", "origin", "HEAD:ichor/q1-1-abc")
  need(pushed.ok, `Push (${format}): ${pushed.err}`)
  const commit = await must(git("-C", work, "rev-parse", "HEAD"))
  need(await must(own("-C", bare(name), "rev-parse", "refs/heads/ichor/q1-1-abc")) === commit, `The push did not arrive (${format}).`)
  need(asked.filter(a => a.method === "POST").length >= 1 && asked.some(a => a.method === "POST" && a.length === null), `The push did not go in chunks (${format}).`)
  need((await git("-C", work, "push", "-q", "origin", "HEAD:refs/ichor/parked/thread-1")).ok, `Parking is refused (${format}).`)
  need((await git("-C", work, "push", "-q", "origin", ":ichor/q1-1-abc")).ok, `A branch of its own cannot be deleted (${format}).`)

  const before = await must(own("-C", bare(name), "show-ref"))
  for (const refs of [["HEAD:main"], ["HEAD:refs/heads/ichorx"], ["HEAD:refs/heads/x/ichor/a"], ["HEAD:refs/tags/ichor/v1"], ["HEAD:refs/ichor/other/x"], [":refs/heads/b1"], ["HEAD:ichor/fine", "HEAD:main"]]) {
    asked.length = 0
    const r = await git("-C", work, "push", "origin", ...refs)
    need(!r.ok && r.err.includes("A rented machine may push only to branches that begin with ichor/."), `${refs} (${format}) is not refused with a sentence: ${r.err}`)
    need(!asked.some(a => a.method === "POST"), `${refs} reached GitHub.`)
  }
  need(await must(own("-C", bare(name), "show-ref")) === before, `A refused push changed something (${format}).`)

  // The pass for saving work: only parked refs, and also when the machine's own token is refused.
  settings(true, true)
  const pass = relay.issue("i-a37-test", "park", 60_000)
  const helper = `!f() { [ "$1" != get ] || printf "username=ichor\\npassword=%s\\n" "${pass}"; }; f`
  const park = (ref: string) => git("-C", work, "-c", `credential.${origin}.helper=`, "-c", `credential.${origin}.helper=${helper}`, "push", "-q", "-f", "origin", `HEAD:${ref}`)
  const parked = await park("refs/ichor/parked/thread-2")
  need(parked.ok, `Saving work fails while all is stopped: ${parked.err}`)
  need(!(await park("refs/heads/ichor/q2")).ok, "The pass pushes a branch.")
  need(!(await git("-C", work, "-c", `credential.${origin}.helper=`, "-c", `credential.${origin}.helper=${helper}`, "fetch", "origin")).ok, "The pass reads.")
  need(!(await git("-C", work, "fetch", "origin")).ok, "Git works while all is stopped.")
  settings()
  need((await git("-C", work, "fetch", "origin")).ok, "Git lost the stored password after a refusal.")
  relay.revoke("i-a37-test", "park")
}

{
  const git = gitOf(`${root}/machine-other`, token)
  await must(own("init", "-q", "--bare", bare("secret")))
  asked.length = 0
  const r = await git("ls-remote", "https://github.com/owner/secret")
  need(!r.ok && r.err.includes("This machine may not use owner/secret.") && !asked.length, `A repository of no workspace is served: ${r.err}`)
  worksFor = "secret"; machine()
  for (const [rule, servers, may] of [["only", ["gamma"], false], ["but", ["a37-test"], false], ["only", ["a37-test"], true], ["but", ["gamma"], true]] as const) {
    project("secret", rule, [...servers], "git@github.com:owner/secret.git")
    need((await git("ls-remote", "git@github.com:owner/secret")).ok === may, `The rule "${rule} ${servers}" is not kept.`)
  }
  asked.length = 0
  const others = await git("ls-remote", "https://github.com/owner/repo-sha1")
  need(!others.ok && others.err.includes("This machine may not use owner/repo-sha1.") && !asked.length, `The repository of another workspace is served: ${others.err}`)
  worksFor = "elsewhere"; machine()
  project("elsewhere", "any", [], "https://gitlab.com/owner/elsewhere")
  need(!(await git("ls-remote", "https://github.com/owner/elsewhere")).ok, "A repository of another host counts for GitHub.")
}

// --- Pushes that Git itself would not send ---

{
  worksFor = "repo-sha1"; machine()
  const url = `${origin}/relay/git/owner/repo-sha1.git/git-receive-pack`
  const pkt = (s: string) => (Buffer.byteLength(s) + 4).toString(16).padStart(4, "0") + s
  const [a, b] = ["0".repeat(40), "1".repeat(40)]
  const send = (body: string | Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}) => fetch(url, { method: "POST", body, headers: { authorization: `Basic ${btoa(`x:${token}`)}`, cookie: "ichor=abc", "content-type": "application/x-git-receive-pack-request", ...headers } })
  const command = (ref: string, caps = "") => pkt(`${a} ${b} ${ref}${caps ? `\0${caps}` : ""}\n`)
  asked.length = 0
  const main = command("refs/heads/main") + "0000"
  need((await send(main)).status === 403, "A push to main without report-status gets no 403.")
  need((await send(gzipSync(main), { "content-encoding": "gzip" })).status === 403, "A push to main in gzip gets through.")
  const told = await (await send(gzipSync(command("refs/heads/main", " report-status side-band-64k") + "0000PACK"), { "content-encoding": "gzip" })).text()
  need(told.includes("ng refs/heads/main Ichor:"), "A refusal in gzip does not say why.")
  need((await send(command("refs/heads/ichor/a") + command("refs/heads/main") + "0000")).status === 403, "A second command is not looked at.")
  for (const ref of ["refs/heads/ichor/../main", "refs/heads/ichor/", "refs/heads/ichor//x", "refs/heads/ichor/x.lock", "refs/heads/ichor/x y", "refs/heads/ichor/x\nrefs/heads/main", "HEAD"])
    need([400, 403].includes((await send(command(ref) + "0000")).status), `The ref ${JSON.stringify(ref)} is taken.`)
  for (const body of [pkt("push-cert\0 report-status\n") + "0000", "0000junk", "00", "zzzz", "0001", pkt("nonsense") + "0000", command("refs/heads/ichor/a"), ""])
    need((await send(body)).status === 400, `${JSON.stringify(body)} is taken.`)
  need((await send(main, { "content-encoding": "br" })).status === 415, "An unknown packing is taken.")
  need((await send("not gzip", { "content-encoding": "gzip" })).status === 400, "Broken gzip is taken.")
  need(!asked.length, "Something of a refused push reached GitHub.")
  need((await send("0000")).status === 200 && !asked.length, "The probe of Git is refused.")
  // A push that stops in the middle of its commands does not wait for ever once the token ends.
  const stalled = fetch(url, { method: "POST", body: new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode("00")) } }), duplex: "half", headers: { authorization: `Basic ${btoa(`x:${token}`)}` } } as RequestInit)
  await Bun.sleep(200)
  settings(true, true)
  relay.sweep()
  const over = await Promise.race([stalled.then(r => r.status), Bun.sleep(3_000).then(() => 0)])
  settings()
  need(over === 400 && !asked.length, `A push that stands still is not ended (${over}).`)
  await send(gzipSync(command("refs/heads/ichor/gz") + "0000"), { "content-encoding": "gzip" })
  need(asked.length === 1 && asked[0]!.encoding === null && asked[0]!.cookie === null && asked[0]!.auth === `Basic ${btoa(`x-access-token:${GITHUB_TOKEN}`)}`, "What goes on is not what was checked, or a header of the caller goes on.")

  const smart = `${origin}/relay/git/owner/repo-sha1.git/info/refs`, as = { headers: { authorization: `Basic ${btoa(`x:${token}`)}` } }
  need((await fetch(smart, as)).status === 404 && (await fetch(`${origin}/relay/git/owner/repo-sha1.git/HEAD`, as)).status === 404 && (await fetch(`${smart}?service=git-upload-archive`, as)).status === 404, "More than the three of smart HTTP is served.")
  const ask = await fetch(`${smart}?service=git-upload-pack`)
  need(ask.status === 401 && ask.headers.get("www-authenticate") === 'Basic realm="Ichor"', "Git is not asked for its password.")
}

// --- Guessing ---

{
  const codes: number[] = []
  for (let i = 0; i < 25; i++) codes.push((await ask("/v1/models", {}, "wrong")).status)
  need(codes[0] === 401 && codes.at(-1) === 429, "Wrong tokens have no limit.")
  need((await post()).status === 200, "The limit for wrong tokens stops a right one.")
}

need(get("server", "a37-test"), "")
console.log(`The relay of the rented machines works: ${passed} checks.`)
rmSync(root, { recursive: true, force: true })
process.exit(0)
