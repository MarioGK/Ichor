/**
 * End-to-end server test for arbitrary file uploads, safe serving, cached /view,
 * a member's files, legacy media safety, pdf.js allowlist, and page bundle/CSP invariants.
 * Runs against real src/main.ts via startIchor() with throwaway data and no browser.
 */
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { createConnection } from "node:net"
import { join } from "node:path"
import { deflateRawSync } from "node:zlib"
import { PDF_PATH, type Kind, type Readable } from "../../src/kinds.ts"
import type { Media } from "../../src/types.ts"
import { startIchor } from "../page-kit.ts"

const EXPECTED_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'"
const MEDIA_CSP = "default-src 'none'; img-src 'self'; media-src 'self'; sandbox"
const ORIGIN = "http://ichor.test"
const FIFTY_MB = 50 * 1024 * 1024

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function buildZip(entries: { name: string; data: Uint8Array }[]): Uint8Array {
  const enc = new TextEncoder()
  const locals: Uint8Array[] = []
  const cds: Uint8Array[] = []
  let offset = 0
  for (const e of entries) {
    const nameBytes = enc.encode(e.name)
    const comp = new Uint8Array(deflateRawSync(e.data))
    const crc = (Bun.hash.crc32(e.data) >>> 0)
    const local = new Uint8Array(30 + nameBytes.length)
    const lv = new DataView(local.buffer)
    lv.setUint32(0, 0x04034b50, true)
    lv.setUint16(4, 20, true)
    lv.setUint16(6, 0x0800, true)
    lv.setUint16(8, 8, true)
    lv.setUint32(14, crc, true)
    lv.setUint32(18, comp.length, true)
    lv.setUint32(22, e.data.length, true)
    lv.setUint16(26, nameBytes.length, true)
    local.set(nameBytes, 30)
    locals.push(local, comp)

    const cd = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, (3 << 8) | 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, 0x0800, true)
    cv.setUint16(10, 8, true)
    cv.setUint32(16, crc, true)
    cv.setUint32(20, comp.length, true)
    cv.setUint32(24, e.data.length, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(38, 0o100644 << 16, true)
    cv.setUint32(42, offset, true)
    cd.set(nameBytes, 46)
    cds.push(cd)

    offset += local.length + comp.length
  }
  const cdOffset = offset
  let cdSize = 0
  for (const p of cds) cdSize += p.length
  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, entries.length, true)
  ev.setUint16(10, entries.length, true)
  ev.setUint32(12, cdSize, true)
  ev.setUint32(16, cdOffset, true)

  const out = new Uint8Array(offset + cdSize + eocd.length)
  let pos = 0
  for (const p of [...locals, ...cds, eocd]) {
    out.set(p, pos)
    pos += p.length
  }
  return out
}

const cookieOf = (r: Response, name: string) =>
  r.headers.getSetCookie().find(c => c.startsWith(`${name}=`))?.split(";")[0] ?? ""

function connectLive(port: number, cookie: string) {
  const told: any[] = []
  const ws = new WebSocket(`ws://127.0.0.1:${port}/live`, { headers: { cookie, origin: ORIGIN } } as never)
  ws.onmessage = e => { told.push(JSON.parse(String(e.data))) }
  return {
    told,
    async until<T>(what: string, find: (m: any, all: any[]) => T, timeoutMs = 4_000): Promise<NonNullable<T>> {
      for (const end = Date.now() + timeoutMs; Date.now() < end; await Bun.sleep(10)) {
        for (const m of told) {
          const hit = find(m, told)
          if (hit) return hit as NonNullable<T>
        }
      }
      throw new Error(what)
    },
    order: (order: string, x: object) => ws.send(JSON.stringify({ order, ...x })),
    close: () => ws.close(),
  }
}

const enc = new TextEncoder()
const sampleDir = join(import.meta.dir, "samples", "files")
type SampleSpec = { file: string; kind: Kind; codeWord: string }
const manifest = JSON.parse(readFileSync(join(sampleDir, "files.json"), "utf8")) as SampleSpec[]

// Fake OAuth server so a guest can sign in through /join/<token> -> /auth/callback (just like deploy/smoke.ts)
let asked = new URLSearchParams()
let fakeOauthUrl = ""
let fakeStoreUrl = ""
const fakeOauth = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(r): Promise<Response> {
    const { pathname: path, search } = new URL(r.url)
    // Ichor uses one TerraScale origin for OAuth, documents and object storage.
    if (!path.startsWith("/oauth/")) return fetch(new Request(new URL(path + search, fakeStoreUrl), r))
    if (path === "/oauth/userinfo") {
      return Response.json({ sub: "guest-files-1", email: "guest@example.com", email_verified: true, name: "Guest" })
    }
    const form = new URLSearchParams(await r.text())
    if (
      path !== "/oauth/token"
      || createHash("sha256").update(form.get("code_verifier") ?? "").digest("base64url") !== asked.get("code_challenge")
    ) {
      return new Response(null, { status: 400 })
    }
    const claims = {
      iss: fakeOauthUrl,
      aud: "ichor",
      exp: Date.now() / 1000 + 60,
      sub: "guest-files-1",
      nonce: asked.get("nonce"),
    }
    return Response.json({
      access_token: "token",
      id_token: `x.${Buffer.from(JSON.stringify(claims)).toString("base64url")}.x`,
    })
  },
})
fakeOauthUrl = `http://127.0.0.1:${fakeOauth.port}`

const legacyTxtBytes = enc.encode("Legacy plain text note without kind.\n")
const legacySvgBytes = enc.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert("legacy-svg")</script><circle r="5"/></svg>')
const legacyHtmlBytes = enc.encode('<!doctype html><html><body><script>alert("legacy-html")</script></body></html>')

const ichor = await startIchor({
  beforeStart: (_, ts) => { fakeStoreUrl = ts.url },
  docs: [
    {
      kind: "project",
      id: "proj_files",
      doc: {
        id: "proj_files",
        name: "FilesTest",
        url: "https://example.invalid/files-test.git",
        branch: "main",
        rule: "any",
        servers: [],
        push: "ask",
        models: { god: "p/m", leader: "p/m", party: "p/m", judge: "p/m", helper: "p/m" },
      },
    },
    // Old media documents saved before `kind` existed, including ones claiming image/svg+xml and text/html
    {
      kind: "media",
      id: "legacy_txt",
      doc: {
        id: "legacy_txt",
        name: "old-note.txt",
        type: "text/plain",
        size: legacyTxtBytes.byteLength,
        by: "owner",
        at: Date.now() - 10_000,
        project: "proj_files",
      },
    },
    {
      kind: "media",
      id: "legacy_svg",
      doc: {
        id: "legacy_svg",
        name: "old-vector.svg",
        type: "image/svg+xml",
        size: legacySvgBytes.byteLength,
        by: "owner",
        at: Date.now() - 10_000,
        project: "proj_files",
      },
    },
    {
      kind: "media",
      id: "legacy_html",
      doc: {
        id: "legacy_html",
        name: "old-page.html",
        type: "text/html",
        size: legacyHtmlBytes.byteLength,
        by: "owner",
        at: Date.now() - 10_000,
        project: "proj_files",
      },
    },
  ],
  media: {
    legacy_txt: legacyTxtBytes,
    legacy_svg: legacySvgBytes,
    legacy_html: legacyHtmlBytes,
  },
  env: {
    ICHOR_ORIGIN: ORIGIN,
    ICHOR_OWNER: "owner@example.com",
    TS_URL: fakeOauthUrl,
    TS_OAUTH: JSON.stringify({ client_id: "ichor", client_secret: "secret" }),
  },
})

const stay = (path: string, init: RequestInit = {}) => fetch(ichor.url + path, { redirect: "manual", ...init })

async function postMedia(
  cookie: string,
  name: string,
  body: Uint8Array | BodyInit,
  opts: { project?: string; contentType?: string } = {},
): Promise<Response> {
  const qs = new URLSearchParams({ name })
  qs.set("project", opts.project ?? "proj_files")
  return fetch(`${ichor.url}/media?${qs.toString()}`, {
    method: "POST",
    body: body as BodyInit,
    headers: {
      cookie,
      origin: ORIGIN,
      ...(opts.contentType ? { "content-type": opts.contentType } : {}),
    },
  })
}

async function uploadOrFail(
  cookie: string,
  name: string,
  bytes: Uint8Array,
  opts: { project?: string; contentType?: string } = {},
): Promise<Media> {
  const res = await postMedia(cookie, name, bytes, opts)
  if (!res.ok) {
    const err = await res.json().catch(() => ({})) as { wrong?: string }
    throw new Error(`POST /media refused ${name} (status ${res.status}): ${err.wrong ?? res.statusText}`)
  }
  return await res.json() as Media
}

try {
  // Sign in as owner via /open/<key>
  const ownerCookie = cookieOf(await stay(`/open/${ichor.key}`), "ichor")
  need(ownerCookie, "Owner could not sign in with key.")
  const bearerHeaders = { authorization: `Bearer ${ichor.key}` }

  // ---------------------------------------------------------------------------
  // 1. FIRST CHECK (must fail cleanly on the old server which refuses docx, xlsx, zip, HTML, SVG)
  //    Upload every sample + HTML + SVG + shell script + spoofed/bad files and verify kind & odd.
  // ---------------------------------------------------------------------------
  type UploadedCase = {
    label: string
    name: string
    bytes: Uint8Array
    media: Media
    expectedKind: Kind
    expectOdd?: boolean
    expectInlineWithoutDownload: boolean
    expectedContentType: string
    codeWord?: string
    expectedSource?: string
    expectBadView?: boolean
  }

  const uploaded: UploadedCase[] = []

  // Every sample in deploy/tests/samples/files/files.json
  for (const s of manifest) {
    const bytes = new Uint8Array(readFileSync(join(sampleDir, s.file)))
    const media = await uploadOrFail(ownerCookie, s.file, bytes)
    need(media.kind === s.kind, `${s.file}: expected kind "${s.kind}", got "${media.kind}"`)
    need(!media.odd, `${s.file}: unexpected odd "${media.odd}"`)
    const isText = s.kind === "table" || s.kind === "code" || s.kind === "text"
    uploaded.push({
      label: s.file,
      name: s.file,
      bytes,
      media,
      expectedKind: s.kind,
      expectInlineWithoutDownload: isText,
      expectedContentType: isText
        ? "text/plain; charset=utf-8"
        : s.kind === "pdf"
          ? "application/pdf"
          : "application/octet-stream",
      codeWord: s.codeWord || undefined,
      expectBadView: s.file === "locked.pdf",
    })
  }

  // PNG picture (verifies pictures stay inline without ?download=1 and become attachment with ?download=1)
  const pngBytes = new Uint8Array(Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
    "base64",
  ))
  {
    const media = await uploadOrFail(ownerCookie, "dot.png", pngBytes, { contentType: "image/png" })
    need(media.kind === "picture" && media.type === "image/png" && !media.odd, `dot.png unexpected media: ${JSON.stringify(media)}`)
    uploaded.push({
      label: "dot.png",
      name: "dot.png",
      bytes: pngBytes,
      media,
      expectedKind: "picture",
      expectInlineWithoutDownload: true,
      expectedContentType: "image/png",
    })
  }

  // HTML with a script
  const htmlBytes = enc.encode('<!doctype html><html><body><script>alert("xss")</script><p>HTML-TOKEN-11</p></body></html>')
  {
    const media = await uploadOrFail(ownerCookie, "page.html", htmlBytes, { contentType: "text/html" })
    need(media.kind === "html" && media.type === "text/plain" && !media.odd, `page.html unexpected media: ${JSON.stringify(media)}`)
    uploaded.push({
      label: "page.html",
      name: "page.html",
      bytes: htmlBytes,
      media,
      expectedKind: "html",
      expectInlineWithoutDownload: true,
      expectedContentType: "text/plain; charset=utf-8",
      codeWord: "HTML-TOKEN-11",
    })
  }

  // SVG with a script
  const svgBytes = enc.encode('<svg xmlns="http://www.w3.org/2000/svg"><script>alert("svg-xss")</script><text>SVG-TOKEN-22</text></svg>')
  {
    const media = await uploadOrFail(ownerCookie, "vector.svg", svgBytes, { contentType: "image/svg+xml" })
    need(media.kind === "svg" && media.type === "text/plain" && !media.odd, `vector.svg unexpected media: ${JSON.stringify(media)}`)
    uploaded.push({
      label: "vector.svg",
      name: "vector.svg",
      bytes: svgBytes,
      media,
      expectedKind: "svg",
      expectInlineWithoutDownload: true,
      expectedContentType: "text/plain; charset=utf-8",
      codeWord: "SVG-TOKEN-22",
    })
  }

  // Both shebangs and script extensions keep the same safe download and range behavior.
  for (const [name, source] of [
    ["clean.py", "#!/usr/bin/env python3\nprint('<script>alert(1)</script>')\n"],
    ["release", "#!/bin/sh\n\techo release\n"],
    ["deploy.sh", "  echo deploy  \n"],
    ["install.bat", "@echo off\r\necho install\r\n"],
    ["check.cmd", "echo check\r\n"],
    ["read.ps1", "Write-Output 'check'\r\n"],
  ] as const) {
    const bytes = enc.encode(source)
    const media = await uploadOrFail(ownerCookie, name, bytes, { contentType: "application/x-sh" })
    need(media.kind === "program" && media.type === "text/plain" && !media.odd, `${name} unexpected media: ${JSON.stringify(media)}`)
    uploaded.push({
      label: name,
      name,
      bytes,
      media,
      expectedKind: "program",
      expectInlineWithoutDownload: true,
      expectedContentType: "text/plain; charset=utf-8",
      expectedSource: source,
    })
  }

  // MZ bytes named report.pdf
  const mzBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00, 0xff, 0xff, 0x00, 0x00])
  {
    const media = await uploadOrFail(ownerCookie, "report.pdf", mzBytes, { contentType: "application/pdf" })
    need(media.kind === "program" && media.type === "application/octet-stream" && Boolean(media.odd),
      `MZ as report.pdf unexpected media: ${JSON.stringify(media)}`)
    uploaded.push({
      label: "MZ as report.pdf",
      name: "report.pdf",
      bytes: mzBytes,
      media,
      expectedKind: "program",
      expectOdd: true,
      expectInlineWithoutDownload: false,
      expectedContentType: "application/octet-stream",
      expectBadView: true,
    })
  }

  // HTML named photo.png
  const htmlPngBytes = enc.encode('<html><head><title>x</title></head><body><script>alert(1)</script></body></html>')
  {
    const media = await uploadOrFail(ownerCookie, "photo.png", htmlPngBytes, { contentType: "image/png" })
    need(media.kind === "html" && media.type === "text/plain" && Boolean(media.odd),
      `HTML as photo.png unexpected media: ${JSON.stringify(media)}`)
    uploaded.push({
      label: "HTML as photo.png",
      name: "photo.png",
      bytes: htmlPngBytes,
      media,
      expectedKind: "html",
      expectOdd: true,
      expectInlineWithoutDownload: true,
      expectedContentType: "text/plain; charset=utf-8",
    })
  }

  // Old .doc OLE2 header
  const oldDocBytes = new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00])
  {
    const media = await uploadOrFail(ownerCookie, "legacy.doc", oldDocBytes, { contentType: "application/msword" })
    need(media.kind === "oldoffice" && media.type === "application/octet-stream" && !media.odd,
      `legacy.doc unexpected media: ${JSON.stringify(media)}`)
    uploaded.push({
      label: "legacy.doc",
      name: "legacy.doc",
      bytes: oldDocBytes,
      media,
      expectedKind: "oldoffice",
      expectInlineWithoutDownload: false,
      expectedContentType: "application/octet-stream",
      expectBadView: true,
    })
  }

  // Random bytes
  const randBytes = new Uint8Array(256)
  {
    let seed = 0x51a7beef
    for (let i = 0; i < randBytes.length; i++) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      randBytes[i] = (seed >>> 24) & 0xff
    }
    randBytes[0] = 0x99
    randBytes[1] = 0x00
    const media = await uploadOrFail(ownerCookie, "random.bin", randBytes)
    need(media.kind === "unknown" && media.type === "application/octet-stream" && !media.odd,
      `random.bin unexpected media: ${JSON.stringify(media)}`)
    uploaded.push({
      label: "random.bin",
      name: "random.bin",
      bytes: randBytes,
      media,
      expectedKind: "unknown",
      expectInlineWithoutDownload: false,
      expectedContentType: "application/octet-stream",
      expectBadView: true,
    })
  }

  // Zip with paths that lead outside (../escape.txt and /etc/passwd)
  const traversalZipBytes = buildZip([
    { name: "../escape.txt", data: enc.encode("outside") },
    { name: "/etc/passwd", data: enc.encode("root:x:0:0") },
  ])
  {
    const media = await uploadOrFail(ownerCookie, "traversal.zip", traversalZipBytes, { contentType: "application/zip" })
    need(media.kind === "zip" && media.type === "application/zip" && !media.odd,
      `traversal.zip unexpected media: ${JSON.stringify(media)}`)
    uploaded.push({
      label: "traversal.zip",
      name: "traversal.zip",
      bytes: traversalZipBytes,
      media,
      expectedKind: "zip",
      expectInlineWithoutDownload: false,
      expectedContentType: "application/octet-stream",
      expectBadView: true,
    })
  }

  // Zip bomb (25 MB of zeros compressed to ~25 KB -> exceeds 20 MB per-entry unpack limit)
  const zipBombBytes = buildZip([{ name: "bomb.txt", data: new Uint8Array(25 * 1024 * 1024) }])
  {
    const media = await uploadOrFail(ownerCookie, "bomb.zip", zipBombBytes, { contentType: "application/zip" })
    need(media.kind === "zip" && media.type === "application/zip" && !media.odd,
      `bomb.zip unexpected media: ${JSON.stringify(media)}`)
    uploaded.push({
      label: "bomb.zip",
      name: "bomb.zip",
      bytes: zipBombBytes,
      media,
      expectedKind: "zip",
      expectInlineWithoutDownload: false,
      expectedContentType: "application/octet-stream",
      expectBadView: true,
    })
  }

  // Docx cut in half
  const fullDocx = new Uint8Array(readFileSync(join(sampleDir, "brief.docx")))
  const cutDocxBytes = fullDocx.slice(0, Math.floor(fullDocx.length / 2))
  {
    const media = await uploadOrFail(ownerCookie, "cut.docx", cutDocxBytes)
    need(media.kind === "word" && !media.odd, `cut.docx unexpected media: ${JSON.stringify(media)}`)
    uploaded.push({
      label: "cut.docx",
      name: "cut.docx",
      bytes: cutDocxBytes,
      media,
      expectedKind: "word",
      expectInlineWithoutDownload: false,
      expectedContentType: "application/octet-stream",
      expectBadView: true,
    })
  }

  // Macro-enabled Word document (.docm with word/vbaProject.bin)
  const macroDocmBytes = buildZip([
    { name: "[Content_Types].xml", data: enc.encode("<Types/>") },
    { name: "word/document.xml", data: enc.encode('<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>MACRO-DOC-33</w:t></w:r></w:p></w:body></w:document>') },
    { name: "word/vbaProject.bin", data: new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 1, 2, 3, 4]) },
  ])
  {
    const media = await uploadOrFail(ownerCookie, "macro.docm", macroDocmBytes)
    need(media.kind === "word" && media.macros === true && !media.odd,
      `macro.docm unexpected media: ${JSON.stringify(media)}`)
    uploaded.push({
      label: "macro.docm",
      name: "macro.docm",
      bytes: macroDocmBytes,
      media,
      expectedKind: "word",
      expectInlineWithoutDownload: false,
      expectedContentType: "application/octet-stream",
      codeWord: "MACRO-DOC-33",
    })
  }

  // ---------------------------------------------------------------------------
  // 2. Empty file is refused, over 50 MB gives 413
  // ---------------------------------------------------------------------------
  {
    const emptyRes = await postMedia(ownerCookie, "empty.txt", new Uint8Array(0))
    const emptyErr = await emptyRes.json().catch(() => ({})) as { wrong?: string }
    need(emptyRes.status === 400 && emptyErr.wrong === "That file is empty.",
      `Empty file expected 400 "That file is empty.", got ${emptyRes.status} ${JSON.stringify(emptyErr)}`)

    const overRes = await postMedia(ownerCookie, "too-big.bin", new Uint8Array(FIFTY_MB + 1))
    need(overRes.status === 413, `Over 50 MB expected 413, got ${overRes.status}`)
  }

  // ---------------------------------------------------------------------------
  // 3. Headers with and without ?download=1, Range requests, exact bytes, and /api/media/<id>
  // ---------------------------------------------------------------------------
  for (const item of uploaded) {
    const id = item.media.id
    // Without ?download=1
    const r = await fetch(`${ichor.url}/media/${id}`, { headers: { cookie: ownerCookie } })
    need(r.status === 200, `${item.label}: GET /media/${id} returned ${r.status}`)
    const ct = r.headers.get("content-type") ?? ""
    const cd = r.headers.get("content-disposition") ?? ""
    need(ct === item.expectedContentType, `${item.label}: expected content-type "${item.expectedContentType}", got "${ct}"`)
    need(!/html|svg|javascript/i.test(ct), `${item.label}: unsafe content-type "${ct}"`)
    const wantDisp = item.expectInlineWithoutDownload ? "inline;" : "attachment;"
    need(cd.startsWith(wantDisp), `${item.label}: expected content-disposition "${wantDisp}...", got "${cd}"`)
    need(r.headers.get("x-content-type-options") === "nosniff", `${item.label}: missing nosniff`)
    need(r.headers.get("content-security-policy") === MEDIA_CSP, `${item.label}: wrong media CSP: ${r.headers.get("content-security-policy")}`)
    const gotBytes = new Uint8Array(await r.arrayBuffer())
    need(Buffer.from(gotBytes).equals(item.bytes), `${item.label}: downloaded bytes do not match uploaded bytes`)

    // With ?download=1 -> ALWAYS attachment, also for text and pictures
    const dl = await fetch(`${ichor.url}/media/${id}?download=1`, { headers: { cookie: ownerCookie } })
    need(dl.status === 200, `${item.label}: GET /media/${id}?download=1 returned ${dl.status}`)
    need((dl.headers.get("content-disposition") ?? "").startsWith("attachment;"),
      `${item.label}: ?download=1 must force attachment, got "${dl.headers.get("content-disposition")}"`)
    need(dl.headers.get("x-content-type-options") === "nosniff", `${item.label}: ?download=1 missing nosniff`)
    need(dl.headers.get("content-type") === item.expectedContentType,
      `${item.label}: ?download=1 changed content-type to "${dl.headers.get("content-type")}"`)
    const dlBytes = new Uint8Array(await dl.arrayBuffer())
    need(Buffer.from(dlBytes).equals(item.bytes), `${item.label}: ?download=1 bytes mismatch`)

    // Range request
    const end = Math.min(7, item.bytes.length - 1)
    const rangeRes = await fetch(`${ichor.url}/media/${id}`, {
      headers: { cookie: ownerCookie, range: `bytes=0-${end}` },
    })
    need(rangeRes.status === 206, `${item.label}: Range expected 206, got ${rangeRes.status}`)
    need(rangeRes.headers.get("content-range") === `bytes 0-${end}/${item.bytes.length}`,
      `${item.label}: bad content-range "${rangeRes.headers.get("content-range")}"`)
    const slice = new Uint8Array(await rangeRes.arrayBuffer())
    need(Buffer.from(slice).equals(item.bytes.subarray(0, end + 1)), `${item.label}: Range bytes mismatch`)
  }

  // GET /api/media/<id> follows the same rules (inline vs attachment, ?download=1, Range, nosniff)
  {
    const pngItem = uploaded.find(u => u.label === "dot.png")!
    const docxItem = uploaded.find(u => u.label === "brief.docx")!
    const apiPng = await fetch(`${ichor.url}/api/media/${pngItem.media.id}`, { headers: bearerHeaders })
    need(apiPng.status === 200 && apiPng.headers.get("content-type") === "image/png"
      && (apiPng.headers.get("content-disposition") ?? "").startsWith("inline;")
      && apiPng.headers.get("x-content-type-options") === "nosniff",
      "GET /api/media/<png> headers wrong.")
    const apiPngDl = await fetch(`${ichor.url}/api/media/${pngItem.media.id}?download=1`, { headers: bearerHeaders })
    need(apiPngDl.status === 200 && (apiPngDl.headers.get("content-disposition") ?? "").startsWith("attachment;"),
      "GET /api/media/<png>?download=1 did not force attachment.")
    const apiDocx = await fetch(`${ichor.url}/api/media/${docxItem.media.id}`, {
      headers: { ...bearerHeaders, range: "bytes=0-3" },
    })
    need(apiDocx.status === 206 && apiDocx.headers.get("content-type") === "application/octet-stream"
      && (apiDocx.headers.get("content-disposition") ?? "").startsWith("attachment;")
      && apiDocx.headers.get("x-content-type-options") === "nosniff",
      "GET /api/media/<docx> Range/headers wrong.")
  }

  // ---------------------------------------------------------------------------
  // 4. GET /media/<id>/view: code words for good samples, plain sentences for bad files,
  //    cache-control: no-store, while /health keeps answering quickly
  // ---------------------------------------------------------------------------
  {
    const healthTimes: number[] = []
    let polling = true
    const healthPoll = (async () => {
      while (polling) {
        const t0 = performance.now()
        const h = await fetch(`${ichor.url}/health`)
        const ms = performance.now() - t0
        need(h.ok, `/health failed during /view with status ${h.status}`)
        healthTimes.push(ms)
        await Bun.sleep(40)
      }
    })()

    try {
      for (const item of uploaded) {
        const vr = await fetch(`${ichor.url}/media/${item.media.id}/view`, { headers: { cookie: ownerCookie } })
        need(vr.status === 200, `${item.label}: GET /media/${item.media.id}/view returned ${vr.status}`)
        need((vr.headers.get("cache-control") ?? "").includes("no-store"),
          `${item.label}: /view missing no-store: ${vr.headers.get("cache-control")}`)
        need(vr.headers.get("x-content-type-options") === "nosniff", `${item.label}: /view missing nosniff`)
        const body = await vr.json() as Readable
        need(body.kind === item.expectedKind, `${item.label}: /view kind "${body.kind}" !== "${item.expectedKind}"`)

        if (item.codeWord) {
          need(body.text.includes(item.codeWord), `${item.label}: /view missing code word "${item.codeWord}"`)
        }
        if (item.expectedSource !== undefined) {
          need(body.text === item.expectedSource && body.missing.length === 0, `${item.label}: wrong source: ${JSON.stringify(body)}`)
        }
        if (item.expectBadView) {
          if (body.kind === "program") need(body.text === "", `${item.label}: binary source exposed`)
          need(Array.isArray(body.missing) && body.missing.length > 0 && body.missing.every(s => typeof s === "string" && s.trim().length > 0),
            `${item.label}: /view expected a plain sentence in missing, got ${JSON.stringify(body)}`)
          if (item.label === "traversal.zip") {
            need(body.entries?.every(e => Boolean(e.bad)), `traversal.zip: expected bad flags on entries: ${JSON.stringify(body.entries)}`)
          }
          if (item.label === "bomb.zip") {
            need(body.entries?.[0]?.bad && /size limit/i.test(body.entries[0].bad),
              `bomb.zip: expected size limit bad reason, got ${JSON.stringify(body)}`)
          }
        }
      }
    } finally {
      polling = false
      await healthPoll
    }
    const slowestHealth = Math.max(...healthTimes)
    need(healthTimes.length > 0 && slowestHealth < 1500, `Slow /health during /view: ${slowestHealth.toFixed(1)} ms`)
  }

  // Unauthenticated requests to /media/<id> and /media/<id>/view must return 401
  {
    const sampleId = uploaded[0]!.media.id
    need((await stay(`/media/${sampleId}`)).status === 401, "Unauthenticated GET /media/<id> must return 401.")
    need((await stay(`/media/${sampleId}/view`)).status === 401, "Unauthenticated GET /media/<id>/view must return 401.")
  }

  // ---------------------------------------------------------------------------
  // 5. A member gets the files of their God with kind and /view, and 404 for those of every other God
  // ---------------------------------------------------------------------------
  {
    const ownerWs = connectLive(ichor.port, ownerCookie)
    try {
      await ownerWs.until("Owner WS hello did not arrive.", m => m.docs)
      const make = async (name: string) => {
        ownerWs.order("project", { name, url: `https://example.invalid/${name.toLowerCase()}.git` })
        return await ownerWs.until(`${name} was not created.`, m => m.kind === "project" && m.doc?.name === name && m.doc)
      }
      const godA = await make("Alder"), godB = await make("Birch")
      ownerWs.order("people.add", { project: godA.id, email: "guest@example.com" })
      await ownerWs.until("Nobody was let in.", m => m.kind === "project" && m.doc?.id === godA.id && m.doc?.expected?.length === 1)

      // They sign in with that address, over a made-up TerraScale
      const start = await stay("/auth/login")
      const loginCookie = cookieOf(start, "ichor-login")
      asked = new URL(start.headers.get("location") ?? ichor.url).searchParams
      const back = await stay(`/auth/callback?code=1&state=${asked.get("state")}`, { headers: { cookie: loginCookie } })
      const guestCookie = cookieOf(back, "ichor")
      need(back.status === 303 && guestCookie, `Guest could not sign in (status ${back.status}).`)

      const guestWs = connectLive(ichor.port, guestCookie)
      try {
        await guestWs.until("Guest WS hello did not arrive.", m => m.docs)

        const briefSpec = manifest.find(s => s.file === "brief.docx")!
        const briefBytes = new Uint8Array(readFileSync(join(sampleDir, briefSpec.file)))
        const fileA = await uploadOrFail(ownerCookie, "brief.docx", briefBytes, { project: godA.id })
        const fileB = await uploadOrFail(ownerCookie, "secret.docx", briefBytes, { project: godB.id })

        // Guest WS receives God A's media doc WITH kind, never God B's
        const guestMediaA = await guestWs.until(
          "Guest did not receive God A media with kind.",
          m => m.kind === "media" && m.doc?.id === fileA.id && m.doc,
        )
        need(guestMediaA.kind === "word", `Guest media doc missing kind="word": ${JSON.stringify(guestMediaA)}`)
        need(!guestWs.told.some(m => m.kind === "media" && m.doc?.id === fileB.id), "Guest saw God B media over WS.")

        // Guest gets God A file and /view
        const gA = await fetch(`${ichor.url}/media/${fileA.id}`, { headers: { cookie: guestCookie } })
        need(gA.status === 200 && Buffer.from(new Uint8Array(await gA.arrayBuffer())).equals(briefBytes),
          `Guest could not read God A file (status ${gA.status}).`)
        const gAView = await fetch(`${ichor.url}/media/${fileA.id}/view`, { headers: { cookie: guestCookie } })
        need(gAView.status === 200 && (gAView.headers.get("cache-control") ?? "").includes("no-store"),
          `Guest could not read God A /view (status ${gAView.status}).`)
        const gABody = await gAView.json() as Readable
        need(gABody.kind === "word" && gABody.text.includes(briefSpec.codeWord),
          `Guest God A /view missing code word: ${JSON.stringify(gABody)}`)

        // A member of God A gets 404 for God B's file and /view, and for owner workspace file and /view
        need((await stay(`/media/${fileB.id}`, { headers: { cookie: guestCookie } })).status === 404,
          "Guest read file of another God.")
        need((await stay(`/media/${fileB.id}/view`, { headers: { cookie: guestCookie } })).status === 404,
          "Guest read /view of another God.")
        const ownerOnlyId = uploaded[0]!.media.id
        need((await stay(`/media/${ownerOnlyId}`, { headers: { cookie: guestCookie } })).status === 404,
          "Guest read owner workspace file.")
        need((await stay(`/media/${ownerOnlyId}/view`, { headers: { cookie: guestCookie } })).status === 404,
          "Guest read owner workspace /view.")

        // Verify /view rate limit (tooMany) kicks in after 30 guest requests
        let got429 = false
        for (let i = 0; i < 35; i++) {
          const r = await stay(`/media/${fileA.id}/view`, { headers: { cookie: guestCookie } })
          if (r.status === 429) { got429 = true; break }
        }
        need(got429, "GET /media/<id>/view did not enforce tooMany rate limit.")
      } finally {
        guestWs.close()
      }
    } finally {
      ownerWs.close()
    }
  }

  // ---------------------------------------------------------------------------
  // 6. Legacy documents without `kind` work, including ones claiming image/svg+xml & text/html
  // ---------------------------------------------------------------------------
  {
    // Legacy text/plain without kind
    const rTxt = await fetch(`${ichor.url}/media/legacy_txt`, { headers: { cookie: ownerCookie } })
    need(rTxt.status === 200 && rTxt.headers.get("content-type") === "text/plain; charset=utf-8"
      && (rTxt.headers.get("content-disposition") ?? "").startsWith("inline;")
      && rTxt.headers.get("x-content-type-options") === "nosniff",
      `Legacy text/plain failed: ${rTxt.status} ${rTxt.headers.get("content-type")}`)
    const vTxt = await fetch(`${ichor.url}/media/legacy_txt/view`, { headers: { cookie: ownerCookie } })
    const vTxtBody = await vTxt.json() as Readable
    need(vTxt.status === 200 && vTxtBody.kind === "text" && vTxtBody.text.includes("Legacy plain text note"),
      `Legacy text /view failed: ${JSON.stringify(vTxtBody)}`)

    // Legacy image/svg+xml without kind -> MUST come as attachment with application/octet-stream + nosniff
    const rSvg = await fetch(`${ichor.url}/media/legacy_svg`, { headers: { cookie: ownerCookie } })
    need(rSvg.status === 200
      && rSvg.headers.get("content-type") === "application/octet-stream"
      && (rSvg.headers.get("content-disposition") ?? "").startsWith("attachment;")
      && rSvg.headers.get("x-content-type-options") === "nosniff"
      && rSvg.headers.get("content-security-policy") === MEDIA_CSP,
      `Legacy image/svg+xml was NOT safely downgraded: type=${rSvg.headers.get("content-type")} disp=${rSvg.headers.get("content-disposition")}`)
    need(Buffer.from(new Uint8Array(await rSvg.arrayBuffer())).equals(legacySvgBytes), "Legacy SVG bytes mismatch.")
    const vSvg = await fetch(`${ichor.url}/media/legacy_svg/view`, { headers: { cookie: ownerCookie } })
    const vSvgBody = await vSvg.json() as Readable
    need(vSvg.status === 200 && vSvgBody.kind === "svg" && vSvgBody.text.includes("legacy-svg"),
      `Legacy SVG /view failed: ${JSON.stringify(vSvgBody)}`)

    // Legacy text/html without kind -> MUST come as attachment with application/octet-stream + nosniff
    const rHtml = await fetch(`${ichor.url}/media/legacy_html`, { headers: { cookie: ownerCookie } })
    need(rHtml.status === 200
      && rHtml.headers.get("content-type") === "application/octet-stream"
      && (rHtml.headers.get("content-disposition") ?? "").startsWith("attachment;")
      && rHtml.headers.get("x-content-type-options") === "nosniff",
      `Legacy text/html was NOT safely downgraded: type=${rHtml.headers.get("content-type")} disp=${rHtml.headers.get("content-disposition")}`)
  }

  // ---------------------------------------------------------------------------
  // 7. pdf.js endpoints: listed files answer with right headers; traversal / unlisted / wasm / quickjs / sandbox do not
  // ---------------------------------------------------------------------------
  {
    const listedJs = [
      `${PDF_PATH}pdf.min.mjs`,
      `${PDF_PATH}pdf.worker.min.mjs`,
      `${PDF_PATH}wasm/jbig2_nowasm_fallback.js`,
      `${PDF_PATH}wasm/openjpeg_nowasm_fallback.js`,
    ]
    for (const p of listedJs) {
      const r = await fetch(`${ichor.url}${p}`)
      need(r.status === 200, `Listed pdf.js script ${p} returned ${r.status}`)
      const ct = r.headers.get("content-type") ?? ""
      need(ct.startsWith("text/javascript"), `${p}: expected text/javascript, got "${ct}"`)
      need((r.headers.get("cache-control") ?? "").includes("immutable"), `${p}: missing immutable cache-control`)
      need(r.headers.get("x-content-type-options") === "nosniff", `${p}: missing nosniff`)
      need((await r.arrayBuffer()).byteLength > 1000, `${p}: body too small`)
    }

    const listedAssets = [
      `${PDF_PATH}cmaps/78-H.bcmap`,
      `${PDF_PATH}standard_fonts/LiberationSans-Regular.ttf`,
      `${PDF_PATH}standard_fonts/FoxitSerif.pfb`,
    ]
    for (const p of listedAssets) {
      const r = await fetch(`${ichor.url}${p}`)
      need(r.status === 200, `Listed pdf.js asset ${p} returned ${r.status}`)
      need((r.headers.get("cache-control") ?? "").includes("immutable"), `${p}: missing immutable cache-control`)
      need(r.headers.get("x-content-type-options") === "nosniff", `${p}: missing nosniff`)
      need((await r.arrayBuffer()).byteLength > 100, `${p}: body too small`)
    }

    const forbiddenPdfjs = [
      `${PDF_PATH}../package.json`,
      `${PDF_PATH}%2e%2e/package.json`,
      `${PDF_PATH}cmaps/%2e%2e/package.json`,
      `${PDF_PATH}cmaps/..%2fpackage.json`,
      `${PDF_PATH}wasm/jbig2.wasm`,
      `${PDF_PATH}wasm/openjpeg.wasm`,
      `${PDF_PATH}wasm/qcms_bg.wasm`,
      `${PDF_PATH}wasm/quickjs-eval.js`,
      `${PDF_PATH}wasm/quickjs-eval.wasm`,
      `${PDF_PATH}pdf.sandbox.min.mjs`,
      `${PDF_PATH}pdf.sandbox.mjs`,
      `${PDF_PATH}pdf.mjs`,
      `${PDF_PATH}not-on-the-list.js`,
    ]
    for (const p of forbiddenPdfjs) {
      const r = await stay(p)
      need(r.status === 404, `Forbidden pdf.js path ${p} returned ${r.status} instead of 404`)
    }

    // Raw TCP requests without client URL normalization for literal ".." and "%2e%2e"
    const rawStatus = (rawPath: string) => new Promise<number>((resolve, reject) => {
      const sock = createConnection({ host: "127.0.0.1", port: ichor.port }, () => {
        sock.write(`GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1:${ichor.port}\r\nConnection: close\r\n\r\n`)
      })
      let buf = ""
      sock.on("data", chunk => { buf += chunk.toString("latin1") })
      sock.on("error", reject)
      sock.on("end", () => {
        const m = buf.match(/^HTTP\/\d\.\d (\d{3})/)
        resolve(m ? Number(m[1]) : 0)
      })
    })
    for (const rawPath of [`${PDF_PATH}../package.json`, `${PDF_PATH}%2e%2e/package.json`, `${PDF_PATH}cmaps/../../package.json`]) {
      const st = await rawStatus(rawPath)
      need(st === 404, `Raw request ${rawPath} returned ${st} instead of 404`)
    }
  }

  // ---------------------------------------------------------------------------
  // 8. Page CSP equals the exact written policy, and page bundle contains no pdf.js
  // ---------------------------------------------------------------------------
  {
    const homeRes = await fetch(ichor.url)
    need(homeRes.status === 200, `GET / returned ${homeRes.status}`)
    const csp = homeRes.headers.get("content-security-policy")
    need(csp === EXPECTED_CSP, `Page CSP changed!\n  got:  ${csp}\n  want: ${EXPECTED_CSP}`)

    const html = await homeRes.text()
    const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map(m => m[1]!)
    need(scripts.length > 0, "GET / returned no script tags.")

    const visited = new Set<string>()
    const queue = [...scripts]
    let totalJsBytes = 0
    while (queue.length > 0) {
      const ref = queue.shift()!
      const resolved = new URL(ref, ichor.url).pathname
      if (visited.has(resolved) || resolved.startsWith(PDF_PATH)) continue
      visited.add(resolved)
      const jsRes = await fetch(ichor.url + resolved)
      need(jsRes.ok, `Could not fetch page bundle script ${resolved} (${jsRes.status})`)
      const code = await jsRes.text()
      totalJsBytes += Buffer.byteLength(code, "utf8")
      need(
        !/pdfjs-dist|pdfjsLib|PDFDocumentProxy|GlobalWorkerOptions|pdf\.worker\.min\.mjs|getDocument\(/.test(code),
        `Page bundle ${resolved} appears to include pdf.js!`,
      )
      for (const m of code.matchAll(/(?:import|from)\s*["'](\.?\/chunk-[^"']+\.js)["']/g)) {
        queue.push(new URL(m[1]!, new URL(resolved, ichor.url)).pathname)
      }
    }
    need(totalJsBytes > 1000, "Page bundle check read no script bytes.")
  }

  console.log(
    `All files server checks passed (${uploaded.length} uploaded cases, headers + ?download=1 + Range + /api/media, /view + /health, members + rate limit, legacy media, pdf.js allowlist, CSP + bundle check).`,
  )
} finally {
  await ichor.close()
  fakeOauth.stop(true)
}
