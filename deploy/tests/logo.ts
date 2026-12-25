/**
 * Checks for repository logo discovery, content inspection, SVG safety, ranking, UNSURE rules,
 * real Git repositories (none, favicon only, several, badge only, symlink out, SVG with script,
 * too large file, non-candidate commit, owner choice preserved), HTTP serving/headers/auth/guest
 * isolation, POST /logo upload, WebSocket `logo` order, and Web Push + service worker icon wiring.
 */
import { createHash } from "node:crypto"
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { Database } from "bun:sqlite"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

// --- Minimal valid binary generators (no external dependencies) ---

function makePng(w: number, h: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(33)
  buf.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0)
  const dv = new DataView(buf.buffer)
  dv.setUint32(8, 13, false)
  buf.set([0x49, 0x48, 0x44, 0x52], 12) // IHDR
  dv.setUint32(16, w, false)
  dv.setUint32(20, h, false)
  buf[24] = 8 // bit depth
  buf[25] = 6 // RGBA
  return buf
}

function makeJpeg(w: number, h: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(15)
  buf.set([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08], 0)
  const dv = new DataView(buf.buffer)
  dv.setUint16(7, h, false)
  dv.setUint16(9, w, false)
  buf.set([0x03, 0xff, 0xd9], 11)
  return buf
}

function makeGif(w: number, h: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(14)
  buf.set(Buffer.from("GIF89a", "latin1"), 0)
  const dv = new DataView(buf.buffer)
  dv.setUint16(6, w, true)
  dv.setUint16(8, h, true)
  buf[13] = 0x3b
  return buf
}

function makeWebpVp8x(w: number, h: number): Uint8Array<ArrayBuffer> {
  const buf = new Uint8Array(30)
  buf.set(Buffer.from("RIFF", "latin1"), 0)
  new DataView(buf.buffer).setUint32(4, 22, true)
  buf.set(Buffer.from("WEBPVP8X", "latin1"), 8)
  new DataView(buf.buffer).setUint32(16, 10, true)
  const wm = w - 1, hm = h - 1
  buf[24] = wm & 0xff; buf[25] = (wm >> 8) & 0xff; buf[26] = (wm >> 16) & 0xff
  buf[27] = hm & 0xff; buf[28] = (hm >> 8) & 0xff; buf[29] = (hm >> 16) & 0xff
  return buf
}

function makeIco(entries: { w: number; h: number; png?: Uint8Array }[]): Uint8Array<ArrayBuffer> {
  const headerLen = 6 + entries.length * 16
  const payloads = entries.map(e => e.png ?? new Uint8Array(16).fill(1))
  const total = headerLen + payloads.reduce((a, b) => a + b.length, 0)
  const buf = new Uint8Array(total)
  const dv = new DataView(buf.buffer)
  dv.setUint16(0, 0, true)
  dv.setUint16(2, 1, true) // ICO
  dv.setUint16(4, entries.length, true)
  let off = headerLen
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!, p = payloads[i]!
    const d = 6 + i * 16
    buf[d] = e.w >= 256 ? 0 : e.w
    buf[d + 1] = e.h >= 256 ? 0 : e.h
    dv.setUint32(d + 8, p.length, true)
    dv.setUint32(d + 12, off, true)
    buf.set(p, off)
    off += p.length
  }
  return buf
}

const makeSvg = (w = 64, h = 64, body = `<circle cx="${w / 2}" cy="${h / 2}" r="${Math.min(w, h) / 3}" fill="#d41328"/>`) =>
  new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${w} ${h}" width="${w}" height="${h}">${body}</svg>`)

const sha256 = (b: Uint8Array) => createHash("sha256").update(b).digest("hex")

// --- Git fixture builder ---

function gitExec(cwd: string, args: string[]) {
  const p = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH!,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: cwd,
    },
  })
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${p.stderr.toString()}`)
}

type RepoFile = string | Uint8Array | { symlink: string }

function makeRepo(root: string, name: string, files: Record<string, RepoFile>) {
  const bare = join(root, `${name}.git`)
  const work = join(root, `${name}-work`)
  mkdirSync(bare, { recursive: true })
  mkdirSync(work, { recursive: true })
  gitExec(bare, ["init", "--bare", "-b", "main"])
  gitExec(work, ["init", "-b", "main"])
  gitExec(work, ["remote", "add", "origin", bare])
  commitFiles(work, files, "initial")
  return { bare, work, url: `file://${bare}` }
}

function commitFiles(work: string, files: Record<string, RepoFile>, msg: string) {
  for (const [rel, val] of Object.entries(files)) {
    const full = join(work, rel)
    mkdirSync(dirname(full), { recursive: true })
    if (typeof val === "object" && !(val instanceof Uint8Array) && "symlink" in val) {
      rmSync(full, { force: true })
      symlinkSync(val.symlink, full)
    } else {
      writeFileSync(full, val)
    }
  }
  gitExec(work, ["add", "-A"])
  gitExec(work, ["commit", "-q", "-m", msg])
  gitExec(work, ["push", "-q", "-u", "origin", "main"])
}

// --- Isolated environment before importing src/ ---

const tmp = mkdtempSync("/tmp/ichor-logo-test-")
const reposDir = join(tmp, "repos")
const unitHome = join(tmp, "unit")
const srvHome = join(tmp, "server")
mkdirSync(reposDir, { recursive: true })
mkdirSync(unitHome, { recursive: true })
mkdirSync(srvHome, { recursive: true })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = unitHome
process.env.HOME = unitHome
process.env.ICHOR_OWNER = "owner@example.com"
process.env.ICHOR_ORIGIN = "http://127.0.0.1:4100"

let code = 0
let app: ReturnType<typeof Bun.spawn> | undefined
let fakeTs: ReturnType<typeof Bun.serve> | undefined

try {
  const logo = await import("../../src/logo.ts")
  const media = await import("../../src/media.ts")
  const store = await import("../../src/store.ts")
  const rooms = await import("../../src/rooms.ts")
  const push = await import("../../src/push.ts")
  type Project = import("../../src/types.ts").Project

  // =========================================================================
  // 1. Pure content inspection & SVG safety
  // =========================================================================

  const png256 = makePng(256, 256)
  const png16 = makePng(16, 16)
  const pngTooSmall = makePng(15, 15)
  const pngTooLarge = makePng(4097, 256)
  const jpg128 = makeJpeg(128, 128)
  const gif64 = makeGif(64, 64)
  const webp192 = makeWebpVp8x(192, 192)
  const ico32 = makeIco([{ w: 32, h: 32 }])
  const icoMulti = makeIco([{ w: 16, h: 16 }, { w: 256, h: 256, png: png256 }])
  const svg64 = makeSvg(64, 64)
  const ichorIconSvg = new Uint8Array(readFileSync(join(import.meta.dir, "../../src/web/brand/icon.svg")))

  need(logo.inspect(png256)?.type === "image/png" && logo.inspect(png256)?.w === 256, "PNG 256 failed.")
  need(logo.inspect(png16)?.w === 16, "PNG 16 failed.")
  need(!logo.inspect(pngTooSmall), "PNG 15x15 must be refused.")
  need(!logo.inspect(pngTooLarge), "PNG 4097x256 must be refused.")
  need(logo.inspect(jpg128)?.type === "image/jpeg" && logo.inspect(jpg128)?.w === 128, "JPEG 128 failed.")
  need(logo.inspect(gif64)?.type === "image/gif" && logo.inspect(gif64)?.w === 64, "GIF 64 failed.")
  need(logo.inspect(webp192)?.type === "image/webp" && logo.inspect(webp192)?.w === 192, "WebP 192 failed.")
  need(logo.inspect(ico32)?.type === "image/x-icon" && logo.inspect(ico32)?.w === 32, "ICO 32 failed.")
  need(logo.inspect(icoMulti)?.type === "image/x-icon" && logo.inspect(icoMulti)?.w === 256, "ICO multi failed.")
  need(logo.inspect(svg64)?.type === "image/svg+xml" && logo.inspect(svg64)?.w === 64, "SVG 64 failed.")
  need(logo.inspect(ichorIconSvg)?.type === "image/svg+xml" && logo.inspect(ichorIconSvg)?.w === 512, "Ichor icon.svg failed.")

  // SVG with internal fragment url(#g), inline style, data:image/png, and standard public DOCTYPE (no internal subset) must pass.
  const richSafeSvg = new TextEncoder().encode(
    `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">
<!-- comment -->
<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 128 128">
  <defs><linearGradient id="g"><stop offset="0%" stop-color="#f00"/></linearGradient></defs>
  <style>.a { fill: url(#g); }</style>
  <rect class="a" width="128" height="128"/>
  <use xlink:href="#g"/>
  <image href="data:image/png;base64,iVBORw0KGgo=" width="32" height="32"/>
</svg>`,
  )
  need(logo.inspect(richSafeSvg)?.type === "image/svg+xml", "Safe SVG with #grad, style and data:image/png was refused.")

  // media.ts sniff() must STILL refuse SVG for ordinary uploads.
  need(media.sniff(svg64) === undefined, "media.ts sniff() must keep refusing SVG.")

  // Refused content: empty, >1MB, HTML, Git LFS pointer, invalid UTF-8, and every dangerous SVG vector.
  need(!logo.inspect(new Uint8Array(0)), "Empty file must be refused.")
  const over1Mb = new Uint8Array(logo.MAX_FILE + 1)
  over1Mb.set(png256, 0)
  need(!logo.inspect(over1Mb), "File over 1 MB must be refused.")
  need(!logo.inspect(new TextEncoder().encode("<!doctype html><html><body>hi</body></html>")), "HTML must be refused.")
  need(!logo.inspect(new TextEncoder().encode("version https://git-lfs.github.com/spec/v1\noid sha256:0000\nsize 1234\n")), "LFS pointer must be refused.")
  need(!logo.inspect(new Uint8Array([0x3c, 0x73, 0x76, 0x67, 0xff, 0xfe, 0x3e])), "Invalid UTF-8 SVG must be refused.")

  const badSvgs = [
    `<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>`,
    `<svg xmlns="http://www.w3.org/2000/svg"><svg:script>alert(1)</svg:script></svg>`,
    `<svg xmlns="http://www.w3.org/2000/svg"><foreignObject><div>hi</div></foreignObject></svg>`,
    `<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><circle r="10"/></svg>`,
    `<svg xmlns="http://www.w3.org/2000/svg"><rect width="32" height="32" onClick="x()"/></svg>`,
    `<!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><svg>&xxe;</svg>`,
    `<!ENTITY a "b"><svg></svg>`,
    `<svg><a href="javascript:alert(1)"><rect width="32" height="32"/></a></svg>`,
    `<svg><a href="&#106;avascript:alert(1)"><rect width="32" height="32"/></a></svg>`,
    `<svg><image href="https://evil.test/track.png" width="32" height="32"/></svg>`,
    `<svg><image xlink:href="//evil.test/track.png" width="32" height="32"/></svg>`,
    `<svg><use href="other.svg#icon"/></svg>`,
    `<svg><image href="data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=" width="32" height="32"/></svg>`,
    `<svg><style>@import url("https://evil.test/a.css");</style><rect width="32" height="32"/></svg>`,
    `<svg><style>@\\69mport "a.css";</style><rect width="32" height="32"/></svg>`,
    `<svg><style>.x{fill:url(https://evil.test/g.svg#a)}</style><rect width="32" height="32"/></svg>`,
    `<svg><rect style="background:url(http://evil.test/a.png)" width="32" height="32"/></svg>`,
    `<?xml-stylesheet type="text/css" href="https://evil.test/a.css"?><svg><rect width="32" height="32"/></svg>`,
    `<svg><animate attributeName="href" to="javascript:alert(1)"/></svg>`,
  ]
  for (const s of badSvgs) {
    need(!logo.inspect(new TextEncoder().encode(s)), `Dangerous SVG was not refused: ${s}`)
  }

  // =========================================================================
  // 2. Pure candidates() & choice() rules
  // =========================================================================

  const fakeSha = (n: number) => n.toString(16).padStart(40, "a")
  const entry = (path: string, n: number, size = 1000, mode: "100644" | "100755" = "100644") => ({ mode, sha: fakeSha(n), size, path })

  // Non-logo names and excluded directories must not match.
  const noiseTree = [
    entry("logo-github.svg", 1),
    entry("brand/google.svg", 2),
    entry("node_modules/pkg/logo.svg", 3),
    entry("vendor/lib/logo.svg", 4),
    entry("tests/fixtures/logo.svg", 5),
    entry("dist/logo.svg", 6),
    entry("src/components/icon.svg", 7),
  ]
  need(logo.candidates(noiseTree, { repo: "acme" }).length === 0, "Noise/excluded files should yield 0 candidates.")

  // Repo name alone and with logo/icon must match.
  const repoNamed = logo.candidates([entry("assets/acme-logo.svg", 1), entry("public/acme.png", 2)], { repo: "acme" })
  need(repoNamed.length === 2 && repoNamed[0]!.path === "assets/acme-logo.svg", `Repo-named candidates failed: ${JSON.stringify(repoNamed)}`)

  // UNSURE: README-only screenshot (1280x720, not nearly square, not named like a logo).
  const ssEntries = [entry("README.md", 1, 100), entry("docs/screenshot.png", 2, 5000)]
  const ssCands = logo.candidates(ssEntries, { repo: "demo-app", texts: { "README.md": "# Demo\n![App preview](docs/screenshot.png)\n" } })
  need(ssCands.length === 1 && ssCands[0]!.path === "docs/screenshot.png", "README screenshot should be in candidates.")
  const ssChoice = logo.choice([{ cand: ssCands[0]!, file: { id: "1".repeat(64), type: "image/png", size: 5000, w: 1280, h: 720, path: "docs/screenshot.png" } }], { repo: "demo-app" })
  need(!ssChoice.found && ssChoice.list.length === 1, "README screenshot must be UNSURE (no found, still in list).")

  // UNSURE: Framework default (vite.svg referenced from index.html).
  const viteEntries = [entry("index.html", 1, 200), entry("public/vite.svg", 2, 800)]
  const viteCands = logo.candidates(viteEntries, { repo: "my-site", texts: { "index.html": `<link rel="icon" href="/vite.svg">` } })
  need(viteCands.length === 1, "index.html /vite.svg should resolve to public/vite.svg.")
  const viteChoice = logo.choice([{ cand: viteCands[0]!, file: { id: "2".repeat(64), type: "image/svg+xml", size: 800, w: 32, h: 32, path: "public/vite.svg" } }], { repo: "my-site" })
  need(!viteChoice.found && viteChoice.list.length === 1, "vite.svg must be UNSURE for a non-vite repo.")
  // If the repo itself IS named "vite", vite.svg is confident.
  const viteOwnChoice = logo.choice([{ cand: viteCands[0]!, file: { id: "2".repeat(64), type: "image/svg+xml", size: 800, w: 32, h: 32, path: "public/vite.svg" } }], { repo: "vite" })
  need(viteOwnChoice.found?.path === "public/vite.svg", "vite.svg should be confident when repo is named vite.")

  // UNSURE: Monorepo with different pictures of same rank in several packages and nothing at root/usual place.
  const monoEntries = [entry("apps/admin/public/logo.svg", 1), entry("apps/store/public/logo.svg", 2)]
  const monoCands = logo.candidates(monoEntries, { repo: "shop" })
  const monoTie = logo.choice([
    { cand: monoCands[0]!, file: { id: "a".repeat(64), type: "image/svg+xml", size: 500, w: 64, h: 64, path: monoCands[0]!.path } },
    { cand: monoCands[1]!, file: { id: "b".repeat(64), type: "image/svg+xml", size: 500, w: 64, h: 64, path: monoCands[1]!.path } },
  ], { repo: "shop" })
  need(!monoTie.found && monoTie.list.length === 2, "Ambiguous monorepo packages must be UNSURE.")
  // Same bytes in both packages -> NOT ambiguous -> confident.
  const monoSame = logo.choice([
    { cand: monoCands[0]!, file: { id: "a".repeat(64), type: "image/svg+xml", size: 500, w: 64, h: 64, path: monoCands[0]!.path } },
    { cand: monoCands[1]!, file: { id: "a".repeat(64), type: "image/svg+xml", size: 500, w: 64, h: 64, path: monoCands[1]!.path } },
  ], { repo: "shop" })
  need(monoSame.found?.id === "a".repeat(64) && monoSame.list.length === 1, "Identical monorepo logos should deduplicate and be confident.")

  // Ranking: neutral before -light/-dark, root/public before deeper, >4:1 dropped, max 12 in list.
  const rankCands = logo.candidates([
    entry("docs/images/logo.svg", 1),
    entry("public/logo-dark.svg", 2),
    entry("public/logo.svg", 3),
    entry("public/banner.png", 4),
  ], { repo: "ranktest", texts: {} })
  const rankChoice = logo.choice([
    { cand: rankCands.find(c => c.path === "docs/images/logo.svg")!, file: { id: "1".repeat(64), type: "image/svg+xml", size: 300, w: 64, h: 64, path: "docs/images/logo.svg" } },
    { cand: rankCands.find(c => c.path === "public/logo-dark.svg")!, file: { id: "2".repeat(64), type: "image/svg+xml", size: 300, w: 64, h: 64, path: "public/logo-dark.svg" } },
    { cand: rankCands.find(c => c.path === "public/logo.svg")!, file: { id: "3".repeat(64), type: "image/svg+xml", size: 300, w: 64, h: 64, path: "public/logo.svg" } },
  ], { repo: "ranktest" })
  need(rankChoice.found?.path === "public/logo.svg", `Expected public/logo.svg to beat -dark and docs/images, got ${rankChoice.found?.path}`)
  need(rankChoice.list.map(f => f.path).join(",") === "public/logo.svg,public/logo-dark.svg,docs/images/logo.svg", `Wrong rank order: ${rankChoice.list.map(f => f.path)}`)

  // =========================================================================
  // 3. End-to-end scan() on real Git repositories (via src/quests.ts git())
  // =========================================================================

  store.save("server", { id: "local", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 50 } })
  const makeProject = (id: string, name: string, url: string): Project =>
    store.save("project", {
      id, name, url, branch: "main", rule: "any", servers: [], push: "ask",
      models: { god: "c/m", leader: "c/m", party: "c/m", judge: "c/m", helper: "c/m" },
    })

  // 3a. None (no images)
  const rNone = makeRepo(reposDir, "none", { "src/index.ts": "export const x = 1\n", "README.md": "# None\nJust text.\n" })
  const pNone = makeProject("p-none", "none", rNone.url)
  const lNone = await logo.scan(pNone)
  need(lNone && lNone.pick === "auto" && !lNone.found && !lNone.show && !lNone.list?.length && !!lNone.mark, `Repo 'none' failed: ${JSON.stringify(lNone)}`)

  // 3b. Only a favicon
  const rFav = makeRepo(reposDir, "only-favicon", { "favicon.ico": ico32, "src/app.ts": "export {}\n" })
  const pFav = makeProject("p-fav", "only-favicon", rFav.url)
  const lFav = await logo.scan(pFav)
  need(lFav?.found?.path === "favicon.ico" && lFav.show?.id === sha256(ico32) && lFav.show?.type === "image/x-icon" && !lFav.icon, `Repo 'only-favicon' failed: ${JSON.stringify(lFav)}`)

  // 3c. Several candidates (SVG + light SVG + PNGs + ICO + wide SVG)
  const wideSvg = makeSvg(320, 100)
  const png512 = makePng(512, 512)
  const png192 = makePng(192, 192)
  const svgNeutral = makeSvg(64, 64, `<rect width="64" height="64" fill="#111"/>`)
  const svgLight = makeSvg(64, 64, `<rect width="64" height="64" fill="#eee"/>`)
  const rMany = makeRepo(reposDir, "several", {
    "public/logo.svg": svgNeutral,
    "public/logo-light.svg": svgLight,
    "public/icon-512.png": png512,
    "public/icon-192.png": png192,
    "favicon.ico": ico32,
    "assets/brand.svg": wideSvg,
    "src/app.ts": "export const v = 1\n",
  })
  const pMany = makeProject("p-many", "several", rMany.url)
  const lMany = await logo.scan(pMany)
  need(lMany?.found?.path === "public/logo.svg" && lMany.show?.id === sha256(svgNeutral), `Repo 'several' picked wrong show: ${JSON.stringify(lMany)}`)
  need(lMany.icon?.path === "public/icon-512.png" && lMany.icon.id === sha256(png512), `Repo 'several' picked wrong notify icon: ${JSON.stringify(lMany.icon)}`)
  need((lMany.list?.length ?? 0) === 6 && lMany.list![0]!.path === "public/logo.svg", `Repo 'several' list wrong: ${JSON.stringify(lMany.list)}`)

  // 3d. Non-candidate commit leaves project document completely unchanged!
  let projWrites = 0
  const offWatch = store.listen(c => { if (c.kind === "project" && "doc" in c && c.doc.id === pMany.id) projWrites++ })
  const beforeCommitDoc = JSON.stringify(store.get("project", pMany.id))
  commitFiles(rMany.work, { "src/app.ts": "export const v = 2\n" }, "touch non-candidate")
  await logo.scan(store.get("project", pMany.id)!)
  offWatch()
  need(projWrites === 0 && JSON.stringify(store.get("project", pMany.id)) === beforeCommitDoc, "Commit touching no candidate file changed the project document.")

  // 3e. Owner choice ("file", "own", "none") is NEVER replaced when a candidate file changes!
  const chosenFileId = lMany.list!.find(f => f.path === "public/icon-192.png")!.id
  store.save("project", { ...store.get("project", pMany.id)!, logo: logo.chooseLogo(store.get("project", pMany.id)!.logo, "file", chosenFileId) })
  const svgV2 = makeSvg(64, 64, `<rect width="64" height="64" fill="#d41328"/>`)
  commitFiles(rMany.work, { "public/logo.svg": svgV2 }, "update logo.svg")
  const afterCandChange = await logo.scan(store.get("project", pMany.id)!)
  need(afterCandChange?.pick === "file" && afterCandChange.show?.id === chosenFileId, `Owner 'file' choice was overwritten: ${JSON.stringify(afterCandChange)}`)
  need(afterCandChange.found?.id === sha256(svgV2), "New found logo was not updated alongside preserved owner choice.")

  // Also verify pick="own" and pick="none" survive candidate changes.
  const ownStub = { id: sha256(jpg128), type: "image/jpeg", size: jpg128.byteLength, w: 128, h: 128 }
  store.save("project", { ...store.get("project", pMany.id)!, logo: { ...afterCandChange, pick: "own", own: ownStub, show: ownStub, icon: undefined } })
  const svgV3 = makeSvg(64, 64, `<rect width="64" height="64" fill="#00aaff"/>`)
  commitFiles(rMany.work, { "public/logo.svg": svgV3 }, "update logo.svg again")
  const afterOwnChange = await logo.scan(store.get("project", pMany.id)!)
  need(afterOwnChange?.pick === "own" && afterOwnChange.show?.id === ownStub.id && afterOwnChange.found?.id === sha256(svgV3), "Owner 'own' choice was overwritten.")

  store.save("project", { ...store.get("project", pMany.id)!, logo: logo.chooseLogo(afterOwnChange, "none") })
  const svgV4 = makeSvg(64, 64, `<rect width="64" height="64" fill="#22cc44"/>`)
  commitFiles(rMany.work, { "public/logo.svg": svgV4 }, "update logo.svg third time")
  const afterNoneChange = await logo.scan(store.get("project", pMany.id)!)
  need(afterNoneChange?.pick === "none" && !afterNoneChange.show && afterNoneChange.found?.id === sha256(svgV4), "Owner 'none' choice was overwritten.")

  // 3f. Badge only (external shields.io + local badge file) -> nothing found
  const rBadge = makeRepo(reposDir, "badge-only", {
    "README.md": `# App\n[![Build](https://img.shields.io/badge/build-ok-green)](https://ci.example)\n![CI](badges/ci-badge.svg)\n`,
    "badges/ci-badge.svg": makeSvg(120, 20),
  })
  const pBadge = makeProject("p-badge", "badge-only", rBadge.url)
  const lBadge = await logo.scan(pBadge)
  need(!lBadge?.found && !lBadge?.show && !lBadge?.list?.length, `Repo 'badge-only' should find nothing: ${JSON.stringify(lBadge)}`)

  // 3g. Symlink out of the clone -> dropped, never followed!
  const secretSvg = join(tmp, "outside-secret.svg")
  writeFileSync(secretSvg, makeSvg(64, 64, `<text>SECRET</text>`))
  const rSym = makeRepo(reposDir, "symlink-out", {
    "logo.svg": { symlink: secretSvg },
    "public/icon.svg": { symlink: "/etc/passwd" },
    "README.md": "# Sym\n![Logo](logo.svg)\n",
  })
  const pSym = makeProject("p-sym", "symlink-out", rSym.url)
  const lSym = await logo.scan(pSym)
  need(!lSym?.found && !lSym?.show && !lSym?.list?.length, `Repo 'symlink-out' must drop symlinks: ${JSON.stringify(lSym)}`)

  // 3h. SVG with a script -> refused (neither used nor offered), next valid candidate is picked!
  const rScript = makeRepo(reposDir, "svg-script", {
    "logo.svg": `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><script>alert(1)</script><circle r="20"/></svg>`,
    "public/icon.png": png256,
  })
  const pScript = makeProject("p-script", "svg-script", rScript.url)
  const lScript = await logo.scan(pScript)
  need(lScript?.found?.path === "public/icon.png" && lScript.list?.length === 1, `Repo 'svg-script' should skip script SVG and pick icon.png: ${JSON.stringify(lScript)}`)

  // 3i. Too large file (> 1 MB) -> skipped (neither used nor offered), next valid candidate is picked!
  const bigPng = new Uint8Array(logo.MAX_FILE + 2048)
  bigPng.set(png512, 0)
  const rBig = makeRepo(reposDir, "too-large", {
    "logo.png": bigPng,
    "public/favicon.png": makePng(64, 64),
  })
  const pBig = makeProject("p-big", "too-large", rBig.url)
  const lBig = await logo.scan(pBig)
  need(lBig?.found?.path === "public/favicon.png" && lBig.list?.length === 1, `Repo 'too-large' should skip >1MB file and pick favicon.png: ${JSON.stringify(lBig)}`)

  // 3j. Ichor-like layout (src/web/brand/icon.svg + index.html + app.webmanifest + README HTML img)
  const rIchor = makeRepo(reposDir, "ichor-like", {
    "README.md": `<p align="center"><img src="src/web/brand/icon.svg" alt="" width="96"></p>\n# Ichor\n`,
    "src/web/index.html": `<link rel="icon" type="image/svg+xml" href="./brand/icon.svg"><link rel="manifest" href="./app.webmanifest">`,
    "src/web/app.webmanifest": JSON.stringify({ icons: [{ src: "./brand/app-512.png", sizes: "512x512" }] }),
    "src/web/brand/icon.svg": ichorIconSvg,
    "src/web/brand/app-512.png": png512,
  })
  const pIchor = makeProject("p-ichor", "ichor-like", rIchor.url)
  const lIchor = await logo.scan(pIchor)
  need(lIchor?.found?.path === "src/web/brand/icon.svg" && lIchor.icon?.path === "src/web/brand/app-512.png", `Ichor-like repo failed: ${JSON.stringify(lIchor)}`)

  // =========================================================================
  // 4. Push buildPayload() + Service Worker icon checks
  // =========================================================================

  const ownerMe = { id: "owner", owner: true, session: "s-owner" }
  const guestMe = { id: "guest-1", owner: false, session: "s-guest" }
  const room = store.save("room", { id: "r-1", name: "Hall", owner: "owner", members: ["owner", "guest-1"], gods: [pIchor.id], at: Date.now() })
  const qIchor = store.save("quest", { id: "q-ichor", n: 1, project: pIchor.id, room: room.id, title: "Logo quest", goal: "g", state: "delivered", built: "Done", round: 1, at: Date.now() })
  const qScript = store.save("quest", { id: "q-script", n: 2, project: pScript.id, title: "PNG quest", goal: "g", state: "delivered", built: "Done", round: 1, at: Date.now() })
  const qFav = store.save("quest", { id: "q-fav", n: 3, project: pFav.id, title: "ICO quest", goal: "g", state: "delivered", built: "Done", round: 1, at: Date.now() })

  const paySvg = push.buildPayload(ownerMe, "delivered", { ref: "quest", id: qIchor.id, state: "delivered" })
  need(paySvg?.payload.icon === `/logo/${pIchor.id}/${lIchor!.icon!.id}`, `SVG project push should use raster icon, got ${paySvg?.payload.icon}`)
  const payGuest = push.buildPayload(guestMe, "delivered", { ref: "quest", id: qIchor.id, state: "delivered" })
  need(payGuest?.payload.icon === `/logo/${pIchor.id}/${lIchor!.icon!.id}`, `Guest in room should get workspace icon, got ${payGuest?.payload.icon}`)
  const payPng = push.buildPayload(ownerMe, "delivered", { ref: "quest", id: qScript.id, state: "delivered" })
  need(payPng?.payload.icon === `/logo/${pScript.id}/${lScript!.show!.id}`, `PNG project push should use show directly, got ${payPng?.payload.icon}`)
  const payIco = push.buildPayload(ownerMe, "delivered", { ref: "quest", id: qFav.id, state: "delivered" })
  need(payIco?.payload.icon === undefined, `ICO-only project push should omit icon, got ${payIco?.payload.icon}`)

  // Guest filtering in rooms.guest(): strips path, list, found, own, commit, mark; hides other projects.
  const guestScope = rooms.scope(guestMe)
  const seenIchor = rooms.guest(guestScope, "project", store.get("project", pIchor.id)!) as Project | undefined
  need(seenIchor?.logo?.show?.id === lIchor!.show!.id && seenIchor.logo.show.path === undefined, "Guest project logo must show id without path.")
  need(seenIchor?.logo?.icon?.id === lIchor!.icon!.id && seenIchor.logo.icon.path === undefined, "Guest project icon must show id without path.")
  need(!seenIchor?.logo?.list && !seenIchor?.logo?.found && !seenIchor?.logo?.own && !seenIchor?.logo?.commit && !seenIchor?.logo?.mark, "Guest project logo leaked private fields.")
  need(rooms.guest(guestScope, "project", store.get("project", pScript.id)!) === undefined, "Guest saw workspace outside their rooms.")

  // Verify sw.js push handler accepts valid /logo/<project>/<sha> and rejects external/invalid icon URLs.
  const swSource = readFileSync(join(import.meta.dir, "../../src/web/sw.js"), "utf8")
  const listeners = new Map<string, (e: any) => void>()
  const shownNotes: { title: string; opts: any }[] = []
  const swRunner = new Function(
    "addEventListener", "skipWaiting", "caches", "clients", "registration", "navigator", "location",
    swSource,
  )
  swRunner(
    (type: string, fn: (e: any) => void) => listeners.set(type, fn),
    async () => {},
    { keys: async () => [], delete: async () => {}, open: async () => ({ put: async () => {} }) },
    { claim: async () => {}, matchAll: async () => [], openWindow: async () => {} },
    { showNotification: async (title: string, opts: any) => { shownNotes.push({ title, opts }) } },
    {},
    { origin: "http://127.0.0.1:4100" },
  )
  const onPush = listeners.get("push")!
  const dispatchPush = async (payload: unknown) => {
    let p: Promise<unknown> = Promise.resolve()
    onPush({ data: { json: () => payload }, waitUntil: (x: Promise<unknown>) => { p = x } })
    await p
  }
  const validIconUrl = `/logo/${pIchor.id}/${lIchor!.icon!.id}`
  await dispatchPush({ title: "A", body: "B", icon: validIconUrl, url: "/" })
  await dispatchPush({ title: "C", body: "D", icon: "https://evil.test/x.png", url: "/" })
  await dispatchPush({ title: "E", body: "F", url: "/" })
  need(shownNotes[0]?.opts.icon === validIconUrl, `sw.js did not use valid logo icon: ${shownNotes[0]?.opts.icon}`)
  need(shownNotes[1]?.opts.icon === "/app-192.png", `sw.js allowed external icon URL: ${shownNotes[1]?.opts.icon}`)
  need(shownNotes[2]?.opts.icon === "/app-192.png", `sw.js did not fall back to /app-192.png: ${shownNotes[2]?.opts.icon}`)

  // =========================================================================
  // 5. Live src/main.ts HTTP & WebSocket tests
  // =========================================================================

  let asked = new URLSearchParams()
  fakeTs = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(r): Promise<Response> {
      const path = new URL(r.url).pathname
      if (path === "/oauth/userinfo") return Response.json({ sub: "guest-1", email: "guest@example.com", email_verified: true, name: "Guest" })
      const form = new URLSearchParams(await r.text())
      if (path !== "/oauth/token" || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")) return new Response(null, { status: 400 })
      const claims = { iss: `http://127.0.0.1:${fakeTs!.port}`, aud: "ichor", exp: Date.now() / 1000 + 60, sub: "guest-1", nonce: asked.get("nonce") }
      return Response.json({ access_token: "token", id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x` })
    },
  })

  // Seed srvHome with two workspaces + stored logo bytes before starting src/main.ts.
  const srvPort = 20_000 + Math.floor(Math.random() * 20_000)
  const srvUrl = `http://127.0.0.1:${srvPort}`
  mkdirSync(`${srvHome}/logos`, { recursive: true })
  const pubSvgId = sha256(svgNeutral)
  const pubPngId = sha256(png512)
  const pubAltId = sha256(png192)
  const privSvgId = sha256(svgV2)
  writeFileSync(`${srvHome}/logos/${pubSvgId}`, svgNeutral)
  writeFileSync(`${srvHome}/logos/${pubPngId}`, png512)
  writeFileSync(`${srvHome}/logos/${pubAltId}`, png192)
  writeFileSync(`${srvHome}/logos/${privSvgId}`, svgV2)

  const sDb = new Database(`${srvHome}/ichor.db`, { create: true })
  sDb.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
  sDb.run("CREATE TABLE IF NOT EXISTS outbox (kind TEXT, id TEXT, json TEXT, rev INTEGER, PRIMARY KEY (kind, id))")
  const pubProj: Project = {
    id: "ws-shared", name: "Shared", url: "https://example.invalid/shared.git", branch: "main",
    rule: "any", servers: [], push: "ask",
    models: { god: "c/m", leader: "c/m", party: "c/m", judge: "c/m", helper: "c/m" },
    logo: {
      pick: "auto",
      show: { id: pubSvgId, type: "image/svg+xml", size: svgNeutral.byteLength, w: 64, h: 64, path: "public/logo.svg" },
      icon: { id: pubPngId, type: "image/png", size: png512.byteLength, w: 512, h: 512, path: "public/icon-512.png" },
      found: { id: pubSvgId, type: "image/svg+xml", size: svgNeutral.byteLength, w: 64, h: 64, path: "public/logo.svg" },
      list: [
        { id: pubSvgId, type: "image/svg+xml", size: svgNeutral.byteLength, w: 64, h: 64, path: "public/logo.svg" },
        { id: pubPngId, type: "image/png", size: png512.byteLength, w: 512, h: 512, path: "public/icon-512.png" },
        { id: pubAltId, type: "image/png", size: png192.byteLength, w: 192, h: 192, path: "public/icon-192.png" },
      ],
      mark: "m1", commit: "a".repeat(40), at: Date.now(),
    },
  }
  const privProj: Project = {
    id: "ws-private", name: "Private", url: "https://example.invalid/private.git", branch: "main",
    rule: "any", servers: [], push: "ask",
    models: { god: "c/m", leader: "c/m", party: "c/m", judge: "c/m", helper: "c/m" },
    logo: {
      pick: "auto",
      show: { id: privSvgId, type: "image/svg+xml", size: svgV2.byteLength, w: 64, h: 64, path: "logo.svg" },
      found: { id: privSvgId, type: "image/svg+xml", size: svgV2.byteLength, w: 64, h: 64, path: "logo.svg" },
      list: [{ id: privSvgId, type: "image/svg+xml", size: svgV2.byteLength, w: 64, h: 64, path: "logo.svg" }],
      mark: "m2", commit: "b".repeat(40), at: Date.now(),
    },
  }
  sDb.run("INSERT INTO docs VALUES ('project', ?, ?)", [pubProj.id, JSON.stringify(pubProj)])
  sDb.run("INSERT INTO docs VALUES ('project', ?, ?)", [privProj.id, JSON.stringify(privProj)])
  sDb.close()

  app = Bun.spawn([process.execPath, "src/main.ts"], {
    cwd: join(import.meta.dir, "../.."),
    stdout: "inherit",
    stderr: "inherit",
    env: {
      PATH: process.env.PATH!,
      HOME: srvHome,
      ICHOR_HOME: srvHome,
      ICHOR_PORT: `${srvPort}`,
      ICHOR_HOST: "127.0.0.1",
      ICHOR_ORIGIN: srvUrl,
      ICHOR_OWNER: "owner@example.com",
      ICHOR_EMPTY: "1",
      TS_URL: `http://127.0.0.1:${fakeTs.port}`,
      TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
    },
  })
  for (let i = 0; ; i++) {
    if (await fetch(`${srvUrl}/health`).then(r => r.ok, () => false)) break
    need(i < 200 && app.exitCode === null, "Ichor did not start.")
    await Bun.sleep(20)
  }

  const cookieOf = (r: Response, name: string) => r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""
  const live = (cookie: string) => {
    const told: any[] = []
    const ws = new WebSocket(`ws://127.0.0.1:${srvPort}/live`, { headers: { cookie, origin: srvUrl } } as never)
    ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
    return {
      told,
      async until<T>(what: string, find: (m: any, all: any[]) => T): Promise<NonNullable<T>> {
        for (const end = Date.now() + 2_000; Date.now() < end; await Bun.sleep(5)) {
          for (const m of told) { const x = find(m, told); if (x) return x as NonNullable<T> }
        }
        throw new Error(what)
      },
      order: (order: string, x: object) => ws.send(JSON.stringify({ order, ...x })),
      close: () => ws.close(),
    }
  }

  const key = readFileSync(`${srvHome}/key`, "utf8").trim()
  const ownerCookie = cookieOf(await fetch(`${srvUrl}/open/${key}`, { redirect: "manual" }), "ichor")
  need(ownerCookie, "Owner sign-in failed.")

  const ownerWs = live(ownerCookie)
  await ownerWs.until("Owner did not get docs.", m => m.docs)

  // Invite a guest to a room that contains ONLY ws-shared (not ws-private).
  ownerWs.order("room", { name: "Shared Hall", gods: [pubProj.id] })
  const createdRoom = await ownerWs.until("Room not created.", m => m.kind === "room" && m.doc)
  ownerWs.order("room.invite", { id: createdRoom.id })
  const inv = await ownerWs.until("Invite not created.", m => m.invite)
  const start = await fetch(`${srvUrl}${new URL(inv.url).pathname}`, { redirect: "manual" })
  const loginCookie = cookieOf(start, "ichor-login")
  asked = new URL(start.headers.get("location") ?? srvUrl).searchParams
  const cb = await fetch(`${srvUrl}/auth/callback?code=1&state=${asked.get("state")}`, { headers: { cookie: loginCookie }, redirect: "manual" })
  const guestCookie = cookieOf(cb, "ichor")
  need(cb.status === 303 && guestCookie, "Guest sign-in failed.")

  // Unauthenticated -> 401
  need((await fetch(`${srvUrl}/logo/${pubProj.id}/${pubSvgId}`)).status === 401, "GET /logo without session must be 401.")

  // Owner GET /logo -> 200 with strict CSP, nosniff, exact bytes
  const gotSvg = await fetch(`${srvUrl}/logo/${pubProj.id}/${pubSvgId}`, { headers: { cookie: ownerCookie } })
  need(gotSvg.status === 200, `Owner GET /logo failed: ${gotSvg.status}`)
  need(gotSvg.headers.get("content-type") === "image/svg+xml", `Wrong content-type: ${gotSvg.headers.get("content-type")}`)
  need(gotSvg.headers.get("x-content-type-options") === "nosniff", "Missing nosniff header.")
  const csp = gotSvg.headers.get("content-security-policy") ?? ""
  need(csp.includes("default-src 'none'") && csp.includes("sandbox") && !csp.includes("script-src") && !csp.includes("'self'"), `Weak CSP on /logo: ${csp}`)
  need(Buffer.from(await gotSvg.arrayBuffer()).equals(Buffer.from(svgNeutral)), "Logo bytes mismatch.")

  // Guest GET /logo:
  // - 404 for private workspace
  need((await fetch(`${srvUrl}/logo/${privProj.id}/${privSvgId}`, { headers: { cookie: guestCookie } })).status === 404, "Guest must get 404 for unseen workspace logo.")
  // - 200 for visible workspace's show and icon
  need((await fetch(`${srvUrl}/logo/${pubProj.id}/${pubSvgId}`, { headers: { cookie: guestCookie } })).status === 200, "Guest must get 200 for visible workspace show logo.")
  need((await fetch(`${srvUrl}/logo/${pubProj.id}/${pubPngId}`, { headers: { cookie: guestCookie } })).status === 200, "Guest must get 200 for visible workspace icon logo.")
  // - 404 for unshown candidate in list
  need((await fetch(`${srvUrl}/logo/${pubProj.id}/${pubAltId}`, { headers: { cookie: guestCookie } })).status === 404, "Guest must get 404 for unshown candidate in list.")

  // POST /logo/<project> checks
  need((await fetch(`${srvUrl}/logo/${pubProj.id}`, { method: "POST", body: png256, headers: { origin: srvUrl } })).status === 401, "POST /logo without session must be 401.")
  need((await fetch(`${srvUrl}/logo/${pubProj.id}`, { method: "POST", body: png256, headers: { cookie: ownerCookie } })).status === 403, "POST /logo without origin must be 403.")
  need((await fetch(`${srvUrl}/logo/${pubProj.id}`, { method: "POST", body: png256, headers: { cookie: guestCookie, origin: srvUrl } })).status === 403, "Guest POST /logo must be 403.")
  need((await fetch(`${srvUrl}/logo/${pubProj.id}`, { method: "POST", body: `<svg><script>alert(1)</script></svg>`, headers: { cookie: ownerCookie, origin: srvUrl } })).status === 400, "POST /logo with script SVG must be 400.")
  need((await fetch(`${srvUrl}/logo/${pubProj.id}`, { method: "POST", body: over1Mb, headers: { cookie: ownerCookie, origin: srvUrl } })).status === 413, "POST /logo over 1 MB must be 413.")

  const upOwn = await fetch(`${srvUrl}/logo/${pubProj.id}`, { method: "POST", body: jpg128, headers: { cookie: ownerCookie, origin: srvUrl } })
  need(upOwn.status === 200, `Owner POST /logo failed: ${upOwn.status}`)
  const ownFile = await upOwn.json() as { id: string; type: string; size: number; w?: number; h?: number; path?: string }
  need(ownFile.id === sha256(jpg128) && ownFile.type === "image/jpeg" && ownFile.w === 128 && ownFile.h === 128 && ownFile.path === undefined, `Bad own LogoFile: ${JSON.stringify(ownFile)}`)
  await ownerWs.until("Project did not update to pick=own.", m => m.kind === "project" && m.doc?.id === pubProj.id && m.doc?.logo?.pick === "own" && m.doc?.logo?.show?.id === ownFile.id)
  const gotOwn = await fetch(`${srvUrl}/logo/${pubProj.id}/${ownFile.id}`, { headers: { cookie: ownerCookie } })
  need(gotOwn.status === 200 && Buffer.from(await gotOwn.arrayBuffer()).equals(Buffer.from(jpg128)), "Uploaded own logo did not serve back.")

  // WebSocket `logo` order checks: guest refused, owner switches file / none / own / auto.
  const guestWs = live(guestCookie)
  const guestHello = await guestWs.until("Guest did not get hello.", m => m.docs && m)
  const guestShared = guestHello.docs.project.find((p: any) => p.id === pubProj.id)
  need(guestShared?.logo?.show?.id === ownFile.id && !guestShared.logo.list && !guestShared.logo.own, "Guest docs.project has wrong logo shape.")
  need(!guestHello.docs.project.some((p: any) => p.id === privProj.id), "Guest saw private workspace in docs.")

  guestWs.order("logo", { project: pubProj.id, pick: "none" })
  await guestWs.until("Guest was allowed to change logo.", m => m.wrong === "Only the owner can do that.")

  ownerWs.order("logo", { project: pubProj.id, pick: "file", file: "f".repeat(64) })
  await ownerWs.until("Invalid file id was accepted.", m => m.wrong === "That logo is not in the list.")

  ownerWs.order("logo", { project: pubProj.id, pick: "file", file: pubAltId })
  await ownerWs.until("pick=file did not apply.", m => m.kind === "project" && m.doc?.id === pubProj.id && m.doc?.logo?.pick === "file" && m.doc?.logo?.show?.id === pubAltId)

  ownerWs.order("logo", { project: pubProj.id, pick: "none" })
  await ownerWs.until("pick=none did not apply.", m => m.kind === "project" && m.doc?.id === pubProj.id && m.doc?.logo?.pick === "none" && !m.doc?.logo?.show)

  ownerWs.order("logo", { project: pubProj.id, pick: "own" })
  await ownerWs.until("pick=own did not restore own.", m => m.kind === "project" && m.doc?.id === pubProj.id && m.doc?.logo?.pick === "own" && m.doc?.logo?.show?.id === ownFile.id)

  ownerWs.order("logo", { project: pubProj.id, pick: "auto" })
  await ownerWs.until("pick=auto did not restore found.", m => m.kind === "project" && m.doc?.id === pubProj.id && m.doc?.logo?.pick === "auto" && m.doc?.logo?.show?.id === pubSvgId)

  ownerWs.close()
  guestWs.close()

  console.log("All logo checks passed (content/SVG safety, ranking, UNSURE, 8 Git repos, non-candidate skip, owner pick, HTTP/CSP/auth/guests, push & sw.js).")
} catch (e) {
  console.error(e instanceof Error ? e.stack ?? e.message : e)
  code = 1
}

if (app) { app.kill(); await app.exited }
fakeTs?.stop(true)
rmSync(tmp, { recursive: true, force: true })
process.exit(code)
