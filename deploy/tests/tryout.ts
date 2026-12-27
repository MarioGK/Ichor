/**
 * Tests for src/tryout.ts without network or a real server:
 * - broken() and already() across every browser/plain/look mix
 * - isOwn() origin & ICHOR_RELEASES matching
 * - refusing private/non-https addresses and other-origin look.path values
 * - real headless Chromium against a made-up local page: fine, script error, empty page,
 *   missing words, failed own script, signed-out page, signed-in Ichor layout, retries, and clean teardown
 */
import { mkdtempSync, readdirSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import {
  already,
  broken,
  isOwn,
  resolveLookUrl,
  runBrowserLocally,
  trying,
  tryPage,
  type Tried,
  type TryCheck,
} from "../../src/tryout.ts"
import type { Project } from "../../src/types.ts"
import { freePort } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function sameList(a: string[], b: string[], label: string) {
  need(a.length === b.length && a.every((v, i) => v === b[i]), `${label}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)
}

const mkProject = (live?: string): Project => ({
  id: "p1",
  name: "Demo",
  url: "https://github.com/example/demo",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  ...(live !== undefined ? { live } : {}),
  models: {
    god: "claudeAgent/claude-opus-5-6:medium",
    leader: "claudeAgent/claude-opus-5-6:high",
    party: "claudeAgent/claude-opus-5-6:medium",
    judge: "claudeAgent/claude-opus-5-6:high",
    helper: "claudeAgent/claude-haiku-5-5:low",
  },
})

const mkTried = (how: "browser" | "plain", checks: TryCheck[], at = 1_000): Tried => ({ at, how, checks })
const chk = (what: TryCheck["what"], ok: boolean, saw = `${what} ${ok ? "ok" : "bad"}`): TryCheck => ({ what, ok, saw });

// --- 1. broken() and already() across every mix ---

{
  // No before snapshot
  const fineNow = mkTried("browser", [chk("page", true), chk("signin", true), chk("chat", true), chk("board", true)])
  sameList(broken(fineNow), [], "fine with no before -> broken")
  sameList(already(fineNow), [], "fine with no before -> already")

  const badNow = mkTried("browser", [chk("page", false, "page err"), chk("look", false, "missing words")])
  sameList(broken(badNow), ["page err", "missing words"], "bad with no before -> broken")
  sameList(already(badNow), [], "bad with no before -> already")

  // browser vs browser
  const bFine = mkTried("browser", [chk("page", true), chk("signin", true), chk("chat", true), chk("board", true)])
  const bChatBad = mkTried("browser", [chk("page", true), chk("signin", true), chk("chat", false, "chat gone"), chk("board", true)])
  const bChatAndBoardBad = mkTried("browser", [chk("page", true), chk("signin", true), chk("chat", false, "chat gone"), chk("board", false, "board gone")])
  sameList(broken(bFine, bFine), [], "browser fine->fine broken")
  sameList(already(bFine, bFine), [], "browser fine->fine already")
  sameList(broken(bChatBad, bFine), ["chat gone"], "browser fine->bad broken")
  sameList(already(bChatBad, bFine), [], "browser fine->bad already")
  sameList(broken(bChatBad, bChatBad), [], "browser bad->bad broken")
  sameList(already(bChatBad, bChatBad), ["chat gone"], "browser bad->bad already")
  sameList(broken(bChatAndBoardBad, bChatBad), ["board gone"], "browser mixed split -> broken")
  sameList(already(bChatAndBoardBad, bChatBad), ["chat gone"], "browser mixed split -> already")
  sameList(broken(bFine, bChatBad), [], "browser bad->fixed broken")
  sameList(already(bFine, bChatBad), [], "browser bad->fixed already")

  // Missing check in before counts as not failed before (except browser page vs plain before)
  const bOnlyPage = mkTried("browser", [chk("page", true)])
  sameList(broken(bChatBad, bOnlyPage), ["chat gone"], "missing chat in browser before -> broken")
  sameList(already(bChatBad, bOnlyPage), [], "missing chat in browser before -> already")

  // Check failed in before but absent in now is ignored
  sameList(broken(bOnlyPage, bChatBad), [], "absent in now ignored -> broken")
  sameList(already(bOnlyPage, bChatBad), [], "absent in now ignored -> already")

  // plain vs plain
  const pFine = mkTried("plain", [chk("page", true)])
  const pBad = mkTried("plain", [chk("page", false, "http 500")])
  sameList(broken(pBad, pFine), ["http 500"], "plain fine->bad broken")
  sameList(already(pBad, pFine), [], "plain fine->bad already")
  sameList(broken(pBad, pBad), [], "plain bad->bad broken")
  sameList(already(pBad, pBad), ["http 500"], "plain bad->bad already")

  // plain before vs browser now: page error must NOT blame the quest -> treated as already
  const bPageBad = mkTried("browser", [chk("page", false, "The page stays empty: 'x is not a function'.")])
  sameList(broken(bPageBad, pFine), [], "plain before -> browser page bad must not blame quest")
  sameList(already(bPageBad, pFine), ["The page stays empty: 'x is not a function'."], "plain before -> browser page bad is already")
  sameList(broken(bPageBad, pBad), [], "plain bad -> browser page bad broken")
  sameList(already(bPageBad, pBad), ["The page stays empty: 'x is not a function'."], "plain bad -> browser page bad already")
  const pEmpty = mkTried("plain", [])
  sameList(broken(bPageBad, pEmpty), [], "plain empty before -> browser page bad not broken")
  sameList(already(bPageBad, pEmpty), ["The page stays empty: 'x is not a function'."], "plain empty before -> browser page bad is already")

  // plain before vs browser now: signin/chat/board/look missing before still count as broken
  const bSigninLookBad = mkTried("browser", [
    chk("page", true),
    chk("signin", false, "asked to sign in"),
    chk("look", false, "words missing"),
  ])
  sameList(broken(bSigninLookBad, pFine), ["asked to sign in", "words missing"], "plain before -> browser signin/look bad are broken")
  sameList(already(bSigninLookBad, pFine), [], "plain before -> browser signin/look bad not already")

  // browser before vs plain now
  sameList(broken(pBad, bFine), ["http 500"], "browser fine -> plain bad is broken")
  sameList(already(pBad, bFine), [], "browser fine -> plain bad not already")
  sameList(broken(pBad, bPageBad), [], "browser bad -> plain bad not broken")
  sameList(already(pBad, bPageBad), ["http 500"], "browser bad -> plain bad is already")
  sameList(broken(pFine, bChatBad), [], "browser chat bad -> plain fine ignores missing chat")
  sameList(already(pFine, bChatBad), [], "browser chat bad -> plain fine already empty")

  // look mixes: look failing now is ALWAYS broken, never already, regardless of before.look
  const lookOk = mkTried("browser", [chk("page", true), chk("look", true, "found")])
  const lookBad = mkTried("browser", [chk("page", true), chk("look", false, "missing feature")])
  sameList(broken(lookBad, bFine), ["missing feature"], "look missing in before -> broken")
  sameList(already(lookBad, bFine), [], "look missing in before -> not already")
  sameList(broken(lookBad, lookOk), ["missing feature"], "look ok in before, missing now -> broken")
  sameList(already(lookBad, lookOk), [], "look ok in before, missing now -> not already")
  sameList(broken(lookBad, lookBad), ["missing feature"], "look failed in before, missing now -> still broken (not already)")
  sameList(already(lookBad, lookBad), [], "look failed in before, missing now -> never already")
  sameList(broken(lookOk, lookOk), [], "look already there in before and ok now -> broken empty")
  sameList(already(lookOk, lookOk), [], "look already there in before and ok now -> already empty")
  sameList(broken(lookOk, lookBad), [], "look failed before and ok now -> broken empty")
  sameList(already(lookOk, lookBad), [], "look failed before and ok now -> already empty")
}

// --- 3. isOwn() ---

{
  const prevOrigin = process.env.ICHOR_ORIGIN
  const prevRel = process.env.ICHOR_RELEASES
  try {
    process.env.ICHOR_ORIGIN = "https://ichor.example.com"
    process.env.ICHOR_RELEASES = "/tmp/releases"
    need(isOwn(mkProject("https://ichor.example.com/health")), "same origin + ICHOR_RELEASES -> true")
    need(isOwn(mkProject("https://ichor.example.com:443/")), "default port matches -> true")
    need(!isOwn(mkProject("https://other.example.com/health")), "different host -> false")
    need(!isOwn(mkProject("https://ichor.example.com:8443/health")), "different port -> false")
    need(!isOwn(mkProject("http://ichor.example.com/health")), "different scheme -> false")
    need(!isOwn(mkProject(undefined)), "missing p.live -> false")
    need(!isOwn(mkProject("not a url")), "invalid p.live -> false")

    delete process.env.ICHOR_RELEASES
    need(!isOwn(mkProject("https://ichor.example.com/health")), "missing ICHOR_RELEASES -> false")

    process.env.ICHOR_RELEASES = "/tmp/releases"
    delete process.env.ICHOR_ORIGIN
    need(!isOwn(mkProject("https://ichor.example.com/health")), "missing ICHOR_ORIGIN -> false")
  } finally {
    if (prevOrigin === undefined) delete process.env.ICHOR_ORIGIN
    else process.env.ICHOR_ORIGIN = prevOrigin
    if (prevRel === undefined) delete process.env.ICHOR_RELEASES
    else process.env.ICHOR_RELEASES = prevRel
  }
}

// --- 4. Refusing private addresses, non-https, and other origins (no network) ---

{
  const badLives = [
    undefined,
    "",
    "http://example.com/health",
    "https://localhost/health",
    "https://sub.localhost/health",
    "https://127.0.0.1/health",
    "https://10.0.0.1/health",
    "https://172.16.0.1/health",
    "https://192.168.1.5/health",
    "https://169.254.169.254/latest",
    "https://[::1]/health",
    "https://app.local/health",
    "https://app.internal/health",
    "https://user:pass@example.com/health",
  ]
  for (const live of badLives) {
    const res = await tryPage(mkProject(live), {})
    need(res.checks.length === 1 && res.checks[0]!.what === "page" && !res.checks[0]!.ok, `Expected refusal for live=${live}`)
    need(res.checks[0]!.saw.length > 0 && res.checks[0]!.saw.length <= 200, `Bad saw length for live=${live}`)
  }

  const badLookPaths = [
    "https://evil.com/page",
    "//evil.com/page",
    "http://app.example.com/page",
    "https://app.example.com:8443/page",
    "javascript:alert(1)",
    "data:text/html,hi",
    "https://user:pass@app.example.com/page",
    "\\evil.com",
  ]
  for (const path of badLookPaths) {
    const res = await tryPage(mkProject("https://app.example.com/health"), { look: { path, words: "hello" } })
    need(res.checks.length === 1 && res.checks[0]!.what === "look" && !res.checks[0]!.ok, `Expected refusal for look.path=${path}`)
    need(res.checks[0]!.saw.length > 0 && res.checks[0]!.saw.length <= 200, `Bad saw length for look.path=${path}`)
  }

  // Valid same-origin look.path values
  for (const [path, expected] of [
    [undefined, "https://app.example.com/"],
    ["", "https://app.example.com/"],
    ["/", "https://app.example.com/"],
    ["/settings", "https://app.example.com/settings"],
    ["#w/p1/board", "https://app.example.com/#w/p1/board"],
    ["/w/p1?a=1#frag", "https://app.example.com/w/p1?a=1#frag"],
    ["https://app.example.com/ok#top", "https://app.example.com/ok#top"],
  ] as const) {
    const r = resolveLookUrl("https://app.example.com", path)
    need("url" in r && r.url === expected, `resolveLookUrl(${String(path)}) expected ${expected}, got ${JSON.stringify(r)}`)
  }

  // `trying` exports are present and replaceable
  need(trying.page === tryPage && trying.own === isOwn && typeof trying.failed === "function", "trying object must expose page, own, failed")
}

// --- 4b. Right after a start no server is measured yet: the look waits for that ---
{
  const { save, show } = await import("../../src/store.ts"), { measured } = await import("../../src/tryout.ts"), p = mkProject("https://app.example.com/health")
  const late = save("server", { id: "late", ssh: null, on: true })
  let over = false
  const look = measured(p, 20_000).then(() => { over = true })
  await Bun.sleep(600)
  need(!over, "The look did not wait for the servers.")
  show("server", { ...late, load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 8, totalGb: 16 } })
  await Promise.race([look, Bun.sleep(3_000)])
  need(over, "The look must go on once a server is measured.")
}

// --- 5. Real headless Chromium against a made-up local page ---

const port = freePort()
let mode:
  | "fine"
  | "script-error-empty"
  | "script-error-visible"
  | "empty"
  | "missing-asset"
  | "missing-words"
  | "signed-out"
  | "signed-in"
  | "flaky" = "fine"
let flakyHits = 0
let sawCookieHeader = ""

const server = Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch(req) {
    const u = new URL(req.url)
    if (u.pathname === "/good.css") {
      return new Response("body { font-family: sans-serif; color: #eee; background: #111; }", { headers: { "content-type": "text/css" } })
    }
    if (u.pathname === "/good.js") {
      return new Response('console.warn("harmless warning"); window.__ok = true;', { headers: { "content-type": "application/javascript" } })
    }
    if (u.pathname === "/missing.js") {
      return new Response("not found", { status: 404, headers: { "content-type": "text/plain" } })
    }
    if (u.pathname === "/feature") {
      return new Response(
        '<!doctype html><html><body><main><h1>Old Feature Page</h1><p>Nothing new yet.</p></main></body></html>',
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }

    if (mode === "flaky") {
      flakyHits++
      if (flakyHits === 1) return new Response("starting up", { status: 503, headers: { "content-type": "text/plain" } })
      return new Response(
        '<!doctype html><html><body><h1>Recovered After Restart</h1></body></html>',
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }

    if (mode === "fine") {
      return new Response(
        `<!doctype html><html><head><link rel="stylesheet" href="/good.css"></head><body>
          <main><h1>Welcome   to   Ichor Live</h1><p>Everything is running.</p></main>
          <script src="/good.js"></script>
          <script src="http://127.0.0.1:1/blocked-tracker.js"></script>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }

    if (mode === "script-error-empty") {
      return new Response(
        `<!doctype html><html><body><div id="app"></div><script>const x = 42; x();</script></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }

    if (mode === "script-error-visible") {
      return new Response(
        `<!doctype html><html><body><main><h1>Visible Page</h1></main><script>throw new Error("boom with sk-proj-1234567890abcdefghijklmnop");</script></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }

    if (mode === "empty") {
      return new Response(
        `<!doctype html><html><body><div style="display:none">hidden text</div><div id="app"></div></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }

    if (mode === "missing-asset") {
      return new Response(
        `<!doctype html><html><body><h1>App Shell</h1><script src="/missing.js"></script></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }

    if (mode === "missing-words") {
      return new Response(
        `<!doctype html><html><body><h1>Main Page</h1></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }

    if (mode === "signed-out") {
      return new Response(
        `<!doctype html><html><body><div class="gate"><h1>ICHOR</h1><p>Only you and the people you invite get in here.</p><a class="button go" href="/auth/login">Sign in with TerraScale</a></div></body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }

    if (mode === "signed-in") {
      sawCookieHeader = req.headers.get("cookie") ?? ""
      const authed = sawCookieHeader.includes("ichor=valid-session-token-xyz123")
      if (!authed) {
        return new Response(
          `<!doctype html><html><body><div class="gate"><h1>ICHOR</h1><a class="button go" href="/auth/login">Sign in with TerraScale</a></div></body></html>`,
          { headers: { "content-type": "text/html; charset=utf-8" } },
        )
      }
      return new Response(
        `<!doctype html><html><head><style>
          .app { display: block; width: 390px; }
          .chatpane { display: flex; flex-direction: column; }
          aside { display: none; }
          .app[data-view="board"] .chatpane { display: none; }
          .app[data-view="board"] aside { display: flex; flex-direction: column; }
          .app[data-view="settings"] .chatpane, .app[data-view="settings"] aside { display: none; }
          .settings { display: none; }
          .app[data-view="settings"] .settings { display: block; }
          .chat { min-height: 120px; }
          textarea { width: 300px; height: 44px; }
        </style></head><body>
          <div class="app" data-page="chat" data-view="chat">
            <main class="chatpane">
              <div class="chat" role="log" aria-label="Messages"><p>Hello from God</p></div>
              <form class="say"><textarea aria-label="Message" placeholder="Write to Demo"></textarea></form>
            </main>
            <aside aria-label="Quest board">
              <div class="panel"><div class="board-quests"><article class="quest">Quest 1</article></div></div>
            </aside>
            <section class="settings"><h2>New   Live   Setting</h2></section>
            <footer class="tabbar">
              <button type="button" id="t-gods">Gods</button>
              <button type="button" id="t-god">God</button>
              <button type="button" id="t-quests">Quests<b class="count">2</b></button>
            </footer>
          </div>
          <script>
            const app = document.querySelector(".app");
            const applyHash = () => {
              if (location.hash === "#settings") app.dataset.view = "settings";
              else if (location.hash.endsWith("/board")) app.dataset.view = "board";
              else app.dataset.view = "chat";
            };
            document.getElementById("t-quests").addEventListener("click", () => { location.hash = "#w/p1/board"; });
            addEventListener("hashchange", applyHash);
            applyHash();
          </script>
        </body></html>`,
        { headers: { "content-type": "text/html; charset=utf-8" } },
      )
    }

    return new Response("not found", { status: 404 })
  },
})

const baseUrl = `http://127.0.0.1:${port}`
const fast = { publicOnly: false, totalMs: 15_000, retryMs: 800, retries: 2, lookWaitMs: 600 }

// Other live-page tests run Chromium at the same time. Give this test a
// private profile parent even when launched directly from a shared /tmp.
const { byAgent } = await import("../../src/servers.ts")
const previousRunner = byAgent.run
const profiles = mkdtempSync(join(tmpdir(), "try-"))
byAgent.run = async (_, __, env) => {
  env.TMPDIR = profiles
  return undefined // Fall through to the real local browser worker.
}
try {
  // 5a. Fine page (+ look with case & whitespace collapsing, ignoring console.warn & other-origin failure)
  mode = "fine"
  const fineRes = await runBrowserLocally({
    ...fast,
    url: `${baseUrl}/health`,
    look: { path: "/", words: "welcome to ichor live" },
  })
  if (!fineRes.ok && fineRes.noChrome) {
    console.log("Chromium not installed; skipping browser checks in deploy/tests/tryout.ts.")
  } else {
    need(fineRes.ok, `fine page failed to run: ${!fineRes.ok ? fineRes.why : ""}`)
    const pageC = fineRes.tried.checks.find(c => c.what === "page")
    const lookC = fineRes.tried.checks.find(c => c.what === "look")
    need(pageC?.ok === true, `fine page should pass: ${JSON.stringify(fineRes.tried)}`)
    need(lookC?.ok === true, `fine look should pass: ${JSON.stringify(fineRes.tried)}`)
    console.log(`browser fine: ${pageC.saw} | ${lookC.saw}`)

    // 5b. Script error leaving page empty
    mode = "script-error-empty"
    const errEmpty = await runBrowserLocally({ ...fast, url: baseUrl })
    need(errEmpty.ok, `script-error-empty run failed: ${!errEmpty.ok ? errEmpty.why : ""}`)
    const errEmptyPage = errEmpty.tried.checks.find(c => c.what === "page")
    need(errEmptyPage && !errEmptyPage.ok, "script-error-empty must fail page check")
    need(/empty/i.test(errEmptyPage.saw) && /not a function/i.test(errEmptyPage.saw), `unexpected script-error-empty saw: ${errEmptyPage.saw}`)
    console.log(`browser script error (empty): ${errEmptyPage.saw}`)

    // 5c. Script error on visible page + secret hiding in saw
    mode = "script-error-visible"
    const errVis = await runBrowserLocally({ ...fast, url: baseUrl })
    need(errVis.ok, `script-error-visible run failed: ${!errVis.ok ? errVis.why : ""}`)
    const errVisPage = errVis.tried.checks.find(c => c.what === "page")
    need(errVisPage && !errVisPage.ok, "script-error-visible must fail page check")
    need(errVisPage.saw.includes("(hidden)") && !errVisPage.saw.includes("sk-proj-1234567890"), `secret leaked in saw: ${errVisPage.saw}`)
    console.log(`browser script error (visible): ${errVisPage.saw}`)

    // 5d. Empty page (no script error)
    mode = "empty"
    const emptyRes = await runBrowserLocally({ ...fast, url: baseUrl })
    need(emptyRes.ok, `empty run failed: ${!emptyRes.ok ? emptyRes.why : ""}`)
    const emptyPage = emptyRes.tried.checks.find(c => c.what === "page")
    need(emptyPage && !emptyPage.ok && /empty/i.test(emptyPage.saw), `unexpected empty saw: ${JSON.stringify(emptyPage)}`)
    console.log(`browser empty page: ${emptyPage.saw}`)

    // 5e. Failed own script
    mode = "missing-asset"
    const assetRes = await runBrowserLocally({ ...fast, url: baseUrl })
    need(assetRes.ok, `missing-asset run failed: ${!assetRes.ok ? assetRes.why : ""}`)
    const assetPage = assetRes.tried.checks.find(c => c.what === "page")
    need(assetPage && !assetPage.ok && assetPage.saw.includes("/missing.js") && assetPage.saw.includes("404"), `unexpected missing-asset saw: ${JSON.stringify(assetPage)}`)
    console.log(`browser failed own script: ${assetPage.saw}`)

    // 5f. Missing words on look.path
    mode = "missing-words"
    const missRes = await runBrowserLocally({
      ...fast,
      url: baseUrl,
      look: { path: "/feature", words: "Brand New Citadel" },
    })
    need(missRes.ok, `missing-words run failed: ${!missRes.ok ? missRes.why : ""}`)
    const missPage = missRes.tried.checks.find(c => c.what === "page")
    const missLook = missRes.tried.checks.find(c => c.what === "look")
    need(missPage?.ok === true, `missing-words page should pass: ${JSON.stringify(missPage)}`)
    need(missLook && !missLook.ok && missLook.saw.includes("Brand New Citadel"), `unexpected missing-words saw: ${JSON.stringify(missLook)}`)
    console.log(`browser missing words: ${missLook.saw}`)

    // 5g. Signed-out page when cookie is given
    mode = "signed-out"
    const secretCookie = "ichor=super-secret-session-cookie-98765"
    const outRes = await runBrowserLocally({ ...fast, url: baseUrl, cookie: secretCookie })
    need(outRes.ok, `signed-out run failed: ${!outRes.ok ? outRes.why : ""}`)
    const outPage = outRes.tried.checks.find(c => c.what === "page")
    const outSignin = outRes.tried.checks.find(c => c.what === "signin")
    need(outPage?.ok === true, `signed-out page should pass: ${JSON.stringify(outPage)}`)
    need(outSignin && !outSignin.ok && /sign in/i.test(outSignin.saw), `unexpected signed-out saw: ${JSON.stringify(outSignin)}`)
    need(outRes.tried.checks.every(c => !c.saw.includes("super-secret-session-cookie-98765")), "cookie must never appear in saw")
    console.log(`browser signed-out: ${outSignin.saw}`)

    // 5h. Signed-in Ichor-like page (page + signin + chat + board + look on #hash)
    mode = "signed-in"
    sawCookieHeader = ""
    const inRes = await runBrowserLocally({
      ...fast,
      url: baseUrl,
      cookie: "ichor=valid-session-token-xyz123; Path=/; HttpOnly",
      look: { path: "#settings", words: "new live setting" },
    })
    need(inRes.ok, `signed-in run failed: ${!inRes.ok ? inRes.why : ""}`)
    need(sawCookieHeader.includes("ichor=valid-session-token-xyz123"), `server did not receive cookie: ${sawCookieHeader}`)
    for (const what of ["page", "signin", "chat", "board", "look"] as const) {
      const c = inRes.tried.checks.find(x => x.what === what)
      need(c?.ok === true, `signed-in check ${what} should pass: ${JSON.stringify(inRes.tried.checks)}`)
    }
    console.log("browser signed-in: page, signin, chat, board, look all passed")

    // 5i. Retry recovery: first load returns 503, second load succeeds
    mode = "flaky"
    flakyHits = 0
    const retryRes = await runBrowserLocally({ ...fast, url: baseUrl })
    need(retryRes.ok, `flaky run failed: ${!retryRes.ok ? retryRes.why : ""}`)
    const retryPage = retryRes.tried.checks.find(c => c.what === "page")
    need(retryPage?.ok === true && flakyHits >= 2, `retry should recover after 503 (hits=${flakyHits}): ${JSON.stringify(retryPage)}`)
    console.log(`browser retry recovery: passed on attempt ${flakyHits}`)
  }

  const leakedProfiles = readdirSync(profiles).filter(n => n.startsWith("ichor-tryout-"))
  need(!leakedProfiles.length, `Browser temp profiles left behind: ${leakedProfiles.join(", ")}`)
  const ps = Bun.spawnSync(["ps", "-eo", "pid,args"], { stdout: "pipe", stderr: "pipe" })
  if (ps.exitCode === 0) {
    const prefix = `--user-data-dir=${join(profiles, "ichor-tryout-")}`
    const orphans = ps.stdout.toString().split("\n").filter(line => line.includes(prefix))
    need(!orphans.length, `Browser processes left behind:\n${orphans.join("\n")}`)
  }
} finally {
  server.stop(true)
  if (previousRunner) byAgent.run = previousRunner
  else delete byAgent.run
  rmSync(profiles, { recursive: true, force: true })
}

console.log("All tryout checks passed.")
