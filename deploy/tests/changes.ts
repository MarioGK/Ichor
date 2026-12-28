/**
 * Tests src/git.ts (gitRead) and src/changes.ts (changesRoute) against a real local bare Git repository,
 * a real clone on a local own server, and a real builder worktree:
 * - gitRead: no lock/fetch/reset on existing clone, fetches once on missing clone/commit, never on rented server, max 3 concurrent reads, 20s timeout
 * - auth & isolation: 401 without session, identical 404 for guests and wrong ids/views/commits/marks/paths, 405 for non-GET, no-store everywhere
 * - all file states & kinds: added, changed, deleted, renamed+modified, mode-only, text, PNG/JPEG/WebP/GIF/AVIF images, SVG-as-text, >5MB image as binary, binary, submodule, hidden-by-name, hidden-by-private-key (old & new & polyglot), generated (lock, .min., dist, vendor, linguist-generated, @generated, DO NOT EDIT), test, large (>400 lines)
 * - valid unified patches with exact @@ counts, identical line scrubbing between /file and /text, hide() before 2000-char line cut, hidden secrets in filenames, @@ headings, and commit titles
 * - huge file (>20,000 lines & >1 MB) streamed in valid standalone parts within limits, whole=false, /text 413
 * - >1,000 files capped at 1,000 with total & more=true
 * - main-merge exclusion via merge-tree --write-tree, both before and after delivery
 * - post-delivery after deleting all quest/task branches AND deleting and re-cloning $HOME/ichor/git/<id>
 * - mark stability while branch advances
 * - pre-base delivered quests (with earlier delivery and without)
 * - open-<n> uncommitted worktree changes: tracked, untracked, ignored excluded, symlinks never followed out of worktree, no git add, refused after builder ends
 * - cache stays within 8 MB limit
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

if (!process.env.ICHOR_CHANGES_ISOLATED) {
  const iso = mkdtempSync("/tmp/ichor-changes-test-")
  try {
    const child = Bun.spawnSync([process.execPath, import.meta.path], {
      cwd: process.cwd(),
      stdout: "inherit",
      stderr: "inherit",
      env: {
        PATH: process.env.PATH!,
        HOME: iso,
        ICHOR_HOME: `${iso}/ichor`,
        T3CODE_HOME: `${iso}/t3`,
        ICHOR_CHANGES_ISOLATED: "1",
      },
    })
    process.exit(child.exitCode ?? 1)
  } finally {
    rmSync(iso, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  }
}

const tmp = process.env.HOME!
const origHome = process.env.HOME
const origIchorHome = process.env.ICHOR_HOME
const origT3Home = process.env.T3CODE_HOME

const sh = (cwd: string, cmd: string[], env: Record<string, string> = {}) => {
  const r = Bun.spawnSync(cmd, {
    cwd,
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.test",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.test",
      ...env,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  if (r.exitCode !== 0) {
    throw new Error(`Command failed (${cmd.join(" ")}): ${r.stderr.toString() || r.stdout.toString()}`)
  }
  return r.stdout.toString().trim()
}

/** Validates unified diff syntax and exact @@ hunk counts; returns parsed hunks and total body lines. */
function verifyPatch(patch: string, expectPath: string) {
  const lines = patch.endsWith("\n") ? patch.slice(0, -1).split("\n") : patch.split("\n")
  need(lines.length > 0 && lines[0]!.startsWith("diff --git "), `Patch missing git header: ${lines[0]}`)
  need(lines[0]!.includes(`b/${expectPath}`), `Patch header path mismatch: ${lines[0]} vs ${expectPath}`)
  need(lines.length <= 20_000, `Patch exceeded 20,000 lines: ${lines.length}`)
  need(Buffer.byteLength(patch) <= 1_024 * 1_024, `Patch exceeded 1 MB: ${Buffer.byteLength(patch)}`)

  const hunks: { oldStart: number; oldCount: number; newStart: number; newCount: number; heading: string; lines: string[] }[] = []
  let i = 0
  while (i < lines.length && !lines[i]!.startsWith("@@ ")) i++
  while (i < lines.length) {
    const m = /^@@ -(\d+),(\d+) \+(\d+),(\d+) @@(.*)$/.exec(lines[i]!)
    need(m, `Invalid hunk header at line ${i}: ${lines[i]}`)
    const oldStart = Number(m[1]), oldCount = Number(m[2]), newStart = Number(m[3]), newCount = Number(m[4]), heading = m[5]!
    i++
    let o = 0, n = 0
    const body: string[] = []
    while (i < lines.length && !lines[i]!.startsWith("@@ ")) {
      const l = lines[i]!
      const c = l[0]
      need(c === " " || c === "+" || c === "-" || c === "\\", `Invalid diff line prefix: ${l}`)
      if (c === " ") { o++; n++ }
      else if (c === "-") o++
      else if (c === "+") n++
      if (c !== "\\") need(l.length - 1 <= 2_000, `Diff line exceeded 2000 chars: ${l.length - 1}`)
      body.push(l)
      i++
    }
    need(o === oldCount, `Hunk oldCount mismatch: header=${oldCount}, actual=${o} (${lines[i - body.length - 1]})`)
    need(n === newCount, `Hunk newCount mismatch: header=${newCount}, actual=${n} (${lines[i - body.length - 1]})`)
    hunks.push({ oldStart, oldCount, newStart, newCount, heading, lines: body })
  }
  return { lines, hunks }
}

// Minimal valid image headers (real bytes sniffed by src/media.ts)
const PNG_1 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64")
const PNG_2 = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64")
const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0xff, 0xd9])
const GIF_BYTES = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x3b])
const WEBP_BYTES = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x10, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20, 0x00, 0x00])
const AVIF_BYTES = new Uint8Array([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x00, 0x00, 0x00, 0x00])

const fakeKey = (tail: string) => ["sk", "live", tail].join("_")
const ALL_SECRETS = [
  fakeKey("ChangeSecretBody12345678"),
  "SuperSecretPass99!",
  "BearerTokVal1234567890",
  fakeKey("HeadingSecret1234567890"),
  fakeKey("LongLineTailSecret123456"),
  fakeKey("FileNameSecret123456789"),
  fakeKey("CommitTitleSecret123456"),
  fakeKey("DotEnvSecret12345678901"),
  "MIIEowIBAAKCAQEASecretPrivKeyBody1",
  "MIIEowIBAAKCAQEASecretOldPrivKey2",
  "MIIEowIBAAKCAQEAPolyglotKeyBlock3",
  fakeKey("OpenTrackedSecret123456"),
  fakeKey("OpenUntrackedSecret1234"),
  "OUTSIDE_SYMLINK_TOP_SECRET_DATA",
]

const seenBodies: string[] = []
async function ask(
  changesRoute: typeof import("../../src/changes.ts").changesRoute,
  path: string,
  me: import("../../src/auth.ts").Me | undefined,
  method = "GET",
) {
  const url = new URL(`http://127.0.0.1:4100${path}`)
  const res = await changesRoute(new Request(url, { method }), url, me)
  const cc = res.headers.get("cache-control")
  const mayImmutable = res.status === 200 && (method === "GET" || method === "HEAD") && !path.includes("/views") && !path.includes("/open-")
  need(
    cc === "no-store" || (mayImmutable && cc === "private, max-age=31536000, immutable"),
    `Unexpected cache-control (${cc}) on ${method} ${path} (status ${res.status})`,
  )
  const ct = res.headers.get("content-type") ?? ""
  if (ct.includes("application/json")) {
    const text = await res.text()
    seenBodies.push(text)
    return { status: res.status, headers: res.headers, json: JSON.parse(text), text }
  }
  const bytes = new Uint8Array(await res.arrayBuffer())
  if (!ct.startsWith("image/")) seenBodies.push(Buffer.from(bytes).toString("utf8"))
  return { status: res.status, headers: res.headers, bytes }
}

let code = 0
try {
  const { git, gitRead } = await import("../../src/git.ts")
  const { changesCacheStats, changesRoute, clearChangesCache, isSecretPath } = await import("../../src/changes.ts")
  const { save } = await import("../../src/store.ts")
  type Me = import("../../src/auth.ts").Me
  type Project = import("../../src/types.ts").Project
  type Quest = import("../../src/types.ts").Quest & { base?: string }
  type Task = import("../../src/types.ts").Task & { base?: string }

  // Unit sanity for isSecretPath
  for (const p of [".env", "sub/.env", ".env.local", ".env.production", "a.pem", "b.key", "c.p12", "d.pfx", ".ssh/id_rsa", "id_ed25519", ".netrc", "dir/credentials.json"]) {
    need(isSecretPath(p), `Expected secret path: ${p}`)
  }
  for (const p of [".env.example", ".env.sample", ".env.template", ".env.local.example", "src/env.ts", "id_rsa.pub"]) {
    need(!isSecretPath(p), `Unexpected secret path: ${p}`)
  }

  const owner: Me = { id: "owner", owner: true, session: "s-owner" }
  const guest: Me = { id: "u-guest", owner: false, session: "s-guest" }

  const models: Project["models"] = {
    god: "claudeAgent/claude-opus-5-6:medium",
    leader: "claudeAgent/claude-opus-5-6:high",
    party: "claudeAgent/claude-opus-5-6:medium",
    judge: "claudeAgent/claude-opus-5-6:high",
    helper: "claudeAgent/claude-haiku-5-5:low",
  }

  // --- Set up a real bare repository and authoring clone ---
  const bare = `${tmp}/bare.git`
  const work = `${tmp}/author`
  mkdirSync(bare, { recursive: true })
  mkdirSync(work, { recursive: true })
  sh(bare, ["git", "init", "--bare", "-b", "main"])
  sh(work, ["git", "init", "-b", "main"])
  sh(work, ["git", "remote", "add", "origin", bare])

  // Initial commit M0 on main
  mkdirSync(`${work}/src`, { recursive: true })
  mkdirSync(`${work}/scripts`, { recursive: true })
  mkdirSync(`${work}/assets`, { recursive: true })
  mkdirSync(`${work}/docs`, { recursive: true })
  writeFileSync(`${work}/.gitignore`, "ignored.log\n")
  writeFileSync(`${work}/.gitattributes`, "src/schema.gen.ts linguist-generated=true\n")
  writeFileSync(
    `${work}/src/app.ts`,
    [
      `export function connect_${ALL_SECRETS[3]}() {`,
      "  const line1 = 'alpha'",
      "  const line2 = 'beta'",
      "  const line3 = 'gamma'",
      "  const line4 = 'delta'",
      "  const line5 = 'epsilon'",
      "  return line1 + line2 + line3 + line4 + line5",
      "}",
      "",
    ].join("\n"),
  )
  writeFileSync(`${work}/src/old.ts`, "export const obsolete = 1\nexport const gone = 2\n")
  writeFileSync(
    `${work}/src/before.ts`,
    Array.from({ length: 12 }, (_, i) => `export const keep_${i} = ${i}`).join("\n") + "\n",
  )
  writeFileSync(`${work}/scripts/run.sh`, "#!/bin/sh\necho ok\n")
  writeFileSync(`${work}/assets/logo.png`, PNG_1)
  writeFileSync(`${work}/docs/removed-key.txt`, `-----BEGIN OPENSSH PRIVATE KEY-----\n${ALL_SECRETS[9]}\n-----END OPENSSH PRIVATE KEY-----\n`)
  sh(work, ["git", "add", "."])
  sh(work, ["git", "commit", "-m", "Initial commit"])
  const M0 = sh(work, ["git", "rev-parse", "HEAD"])
  sh(work, ["git", "push", "-u", "origin", "main"])

  // Register local own server + project
  save("server", {
    id: "local",
    ssh: null,
    on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 },
  })
  const project: Project = save("project", {
    id: "proj-changes",
    name: "ChangesRepo",
    url: bare,
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
  })

  // --- 1. Test gitRead() directly ---
  // 1a. Clone does not exist yet -> gitRead fetches once via git() and succeeds.
  const r1 = await gitRead(project, "git rev-parse HEAD", {}, { need: [M0] })
  need(r1.ok && r1.ready && r1.out.trim() === M0, `gitRead initial fetch failed: ${JSON.stringify(r1)}`)
  const cloneDir = `${tmp}/ichor/git/${project.id}`
  need(existsSync(`${cloneDir}/.git`), "Clone directory was not created.")

  // 1b. Subsequent gitRead does NOT reset/clean or fetch.
  writeFileSync(`${cloneDir}/untouched.marker`, "keep-me\n")
  const r2 = await gitRead(project, "cat untouched.marker", {}, { need: [M0] })
  need(r2.ok && r2.ready && r2.out === "keep-me\n", `gitRead touched clone or trimmed output: ${JSON.stringify(r2)}`)
  need(existsSync(`${cloneDir}/untouched.marker`), "gitRead cleaned the clone.")

  // 1c. Max 3 concurrent reads per project (6 concurrent reads never exceed 3 active).
  const concDir = `${tmp}/conc`
  mkdirSync(concDir, { recursive: true })
  const concScript = `
f="$CONC_DIR/run_$$_$RANDOM"
touch "$f"
cnt=$(ls -1 "$CONC_DIR" | wc -l)
echo "$cnt"
sleep 0.12
rm -f "$f"
`
  const concRes = await Promise.all(
    Array.from({ length: 6 }, () => gitRead(project, concScript, { CONC_DIR: concDir })),
  )
  need(concRes.every(x => x.ok && x.ready), `Concurrent gitRead failed: ${JSON.stringify(concRes)}`)
  const peak = Math.max(...concRes.map(x => Number(x.out.trim()) || 0))
  need(peak >= 2 && peak <= 3, `Expected concurrency peak 2..3, got ${peak}`)

  // 1d. Timeout enforcement.
  const timed = await gitRead(project, "sleep 4", {}, { ms: 1_000 })
  need(!timed.ok && /took too long/i.test(timed.err), `Expected timeout error, got: ${JSON.stringify(timed)}`)

  // 1e. Never runs on a rented server.
  save("server", {
    id: "rented-1",
    ssh: null,
    on: true,
    rented: { instance: "inst-1", state: "awake", made: Date.now() },
    load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 16, totalGb: 32, diskGb: 100 },
  })
  const rentedOnlyProject: Project = save("project", {
    id: "proj-rented",
    name: "RentedOnly",
    url: bare,
    branch: "main",
    rule: "only",
    servers: ["rented-1"],
    push: "ask",
    models,
  })
  const rentedRead = await gitRead(rentedOnlyProject, "git rev-parse HEAD")
  need(!rentedRead.ok && !rentedRead.ready, `gitRead must never run on a rented server: ${JSON.stringify(rentedRead)}`)

  // --- 2. Build rich quest branches & commits in the bare repo ---
  // Quest 1 starts at M0.
  sh(work, ["git", "checkout", "-b", "ichor/q1", M0])

  // Task 1: adds/modifies/deletes/renames/mode/images/svg/binary/submodule/secrets/generated/test/large/huge
  sh(work, ["git", "checkout", "-b", "ichor/q1-1-abc", M0])
  // Modified file with secrets, @@ heading secret, and 3,000-char line with secret at end!
  writeFileSync(
    `${work}/src/app.ts`,
    [
      `export function connect_${ALL_SECRETS[3]}() {`,
      "  const line1 = 'alpha'",
      "  const line2 = 'beta'",
      "  const line3 = 'gamma'",
      `  const key = "${ALL_SECRETS[0]}"`,
      `  const auth = "Bearer ${ALL_SECRETS[2]}"`,
      `  const pwd = "password=${ALL_SECRETS[1]}"`,
      `  const long = "${"word ".repeat(397)}${ALL_SECRETS[4]}${" tail".repeat(30)}"`,
      "  return line1 + line2 + line3 + key + auth + pwd + long",
      "}",
      "",
    ].join("\n"),
  )
  // Added text file + literal pathspec bracket filename
  writeFileSync(`${work}/src/feature.ts`, "export const hello = 'world'\nexport const answer = 42\n")
  mkdirSync(`${work}/src/[id]`, { recursive: true })
  writeFileSync(`${work}/src/[id]/page.tsx`, "export default function Page() { return null }\n")
  // Deleted file
  rmSync(`${work}/src/old.ts`)
  // Renamed + modified file
  sh(work, ["git", "mv", "src/before.ts", "src/after.ts"])
  writeFileSync(
    `${work}/src/after.ts`,
    Array.from({ length: 12 }, (_, i) => i === 5 ? "export const keep_5 = 555" : `export const keep_${i} = ${i}`).join("\n") + "\n",
  )
  // Mode-only change
  chmodSync(`${work}/scripts/run.sh`, 0o755)
  // Filename with secret
  writeFileSync(`${work}/src/notes-${ALL_SECRETS[5]}.txt`, "hello safe body\n")
  // Images: modified PNG, added JPEG/GIF/WebP/AVIF, SVG-as-text, oversized >5MB PNG
  writeFileSync(`${work}/assets/logo.png`, PNG_2)
  writeFileSync(`${work}/assets/photo.bin`, JPEG_BYTES) // JPEG with .bin ext -> still sniffed as image!
  writeFileSync(`${work}/assets/anim.gif`, GIF_BYTES)
  writeFileSync(`${work}/assets/pic.webp`, WEBP_BYTES)
  writeFileSync(`${work}/assets/pic.avif`, AVIF_BYTES)
  writeFileSync(`${work}/assets/icon.svg`, '<svg xmlns="http://www.w3.org/2000/svg"><circle r="5"/></svg>\n')
  const bigPng = Buffer.alloc(5 * 1024 * 1024 + 64)
  PNG_1.copy(bigPng, 0)
  writeFileSync(`${work}/assets/oversized.png`, bigPng)
  // Binary non-image
  writeFileSync(`${work}/assets/data.bin`, new Uint8Array([0x00, 0x01, 0x02, 0x03, 0x7f, 0x80, 0xff]))
  // Secret files by name
  mkdirSync(`${work}/certs`, { recursive: true })
  writeFileSync(`${work}/.env`, `API_KEY=${ALL_SECRETS[7]}\n`)
  writeFileSync(`${work}/.env.local`, `API_KEY=${ALL_SECRETS[7]}\n`)
  writeFileSync(`${work}/.env.example`, `API_KEY=${ALL_SECRETS[7]}\n`)
  writeFileSync(`${work}/certs/server.pem`, "CERT DATA\n")
  writeFileSync(`${work}/certs/tls.key`, "KEY DATA\n")
  writeFileSync(`${work}/certs/id_ed25519`, "SSH KEY\n")
  writeFileSync(`${work}/.netrc`, "machine example password foo\n")
  writeFileSync(`${work}/credentials.json`, `{"secret":"${ALL_SECRETS[7]}"}\n`)
  // Secret files by private key block: new side, old side (cleared), polyglot PNG
  writeFileSync(`${work}/docs/notes.txt`, `some text\n-----BEGIN RSA PRIVATE KEY-----\n${ALL_SECRETS[8]}\n-----END RSA PRIVATE KEY-----\n`)
  writeFileSync(`${work}/docs/removed-key.txt`, "cleaned up\n")
  writeFileSync(`${work}/assets/poly.png`, Buffer.concat([PNG_1, Buffer.from(`\n-----BEGIN EC PRIVATE KEY-----\n${ALL_SECRETS[10]}\n-----END EC PRIVATE KEY-----\n`)]))
  // Generated files
  mkdirSync(`${work}/dist`, { recursive: true })
  mkdirSync(`${work}/vendor`, { recursive: true })
  writeFileSync(`${work}/package-lock.json`, '{"lockfileVersion":3}\n')
  writeFileSync(`${work}/src/bundle.min.js`, "var a=1;\n")
  writeFileSync(`${work}/dist/out.js`, "console.log(1)\n")
  writeFileSync(`${work}/vendor/dep.js`, "export const dep = 1\n")
  writeFileSync(`${work}/src/schema.gen.ts`, "export type X = number\n")
  writeFileSync(`${work}/src/proto.ts`, "// @generated by protoc\nexport const p = 1\n")
  writeFileSync(`${work}/src/abi.ts`, "/* DO NOT EDIT */\nexport const a = 2\n")
  // Test files
  mkdirSync(`${work}/tests`, { recursive: true })
  writeFileSync(`${work}/src/app.test.ts`, "export const t = true\n")
  writeFileSync(`${work}/tests/unit.ts`, "export const u = true\n")
  // Large file (> 400 lines, < 1 MB)
  writeFileSync(`${work}/src/large.ts`, Array.from({ length: 450 }, (_, i) => `export const v${i} = ${i}`).join("\n") + "\n")
  // Huge file (25,000 lines, ~1.5 MB -> > 20,000 lines AND > 1 MB!)
  writeFileSync(
    `${work}/src/huge.txt`,
    Array.from({ length: 25_000 }, (_, i) => `line_${String(i + 1).padStart(5, "0")}_${"abcdefghij".repeat(5)}`).join("\n") + "\n",
  )

  sh(work, ["git", "add", "."])
  // Add a real git submodule entry (mode 160000) without needing a second repo
  sh(work, ["git", "update-index", "--add", "--cacheinfo", `160000,${M0},sub/mod`])
  sh(work, ["git", "commit", "-m", `Implement feature with ${ALL_SECRETS[6]}`])
  const T1_COMMIT = sh(work, ["git", "rev-parse", "HEAD"])
  sh(work, ["git", "push", "origin", "ichor/q1-1-abc"])

  // Merge Task 1 into ichor/q1 (just like mergeAndFinish)
  sh(work, ["git", "checkout", "ichor/q1"])
  sh(work, ["git", "merge", "--no-ff", "-m", "Quest 1: Core changes", T1_COMMIT])
  const Q1_AFTER_T1 = sh(work, ["git", "rev-parse", "HEAD"])
  sh(work, ["git", "push", "origin", "ichor/q1"])

  // Meanwhile, main advances to M1 with unrelated work `main_only.ts`
  sh(work, ["git", "checkout", "main"])
  writeFileSync(`${work}/src/main_only.ts`, "export const fromMain = true\n")
  sh(work, ["git", "add", "src/main_only.ts"])
  sh(work, ["git", "commit", "-m", "Unrelated main commit"])
  const M1 = sh(work, ["git", "rev-parse", "HEAD"])
  sh(work, ["git", "push", "origin", "main"])

  // Task 2 starts from Q1_AFTER_T1, adds `task2.ts`, AND merges `origin/main` (M1) into its branch!
  sh(work, ["git", "checkout", "-b", "ichor/q1-2-def", Q1_AFTER_T1])
  writeFileSync(`${work}/src/task2.ts`, "export const fromTask2 = 2\n")
  sh(work, ["git", "add", "src/task2.ts"])
  sh(work, ["git", "commit", "-m", "Task 2 own work"])
  const T2_OWN = sh(work, ["git", "rev-parse", "HEAD"])
  sh(work, ["git", "merge", "--no-edit", "origin/main"])
  const T2_COMMIT = sh(work, ["git", "rev-parse", "HEAD"])
  sh(work, ["git", "push", "origin", "ichor/q1-2-def"])

  // Merge Task 2 into ichor/q1 (before delivery)
  sh(work, ["git", "checkout", "ichor/q1"])
  sh(work, ["git", "merge", "--no-ff", "-m", "Quest 1: Task 2", T2_COMMIT])
  const Q1_HEAD_BEFORE_EXTRA = sh(work, ["git", "rev-parse", "HEAD"])
  sh(work, ["git", "push", "origin", "ichor/q1"])

  // Save Quest 1 and Tasks 1 & 2 (working state first, before delivery)
  const q1: Quest = save("quest", {
    id: "q-1",
    n: 1,
    project: project.id,
    title: "All diff kinds",
    goal: "Test everything",
    state: "working",
    round: 1,
    at: Date.now() - 10_000,
    base: M0,
  } as Quest) as Quest
  const t1: Task = save("task", {
    id: "q-1-1",
    quest: q1.id,
    n: 1,
    title: "Core changes",
    brief: "Build core",
    after: [],
    state: "done",
    tries: 1,
    base: M0,
    commit: T1_COMMIT,
    run: { server: "local", thread: "th-1", link: "", model: models.party, branch: "ichor/q1-1-abc", started: Date.now() - 9_000, ended: Date.now() - 5_000 },
  } as Task) as Task
  const t2: Task = save("task", {
    id: "q-1-2",
    quest: q1.id,
    n: 2,
    title: "Second task with main merge",
    brief: "Build second",
    after: [1],
    state: "done",
    tries: 1,
    base: Q1_AFTER_T1,
    commit: T2_COMMIT,
    run: { server: "local", thread: "th-2", link: "", model: models.party, branch: "ichor/q1-2-def", started: Date.now() - 4_000, ended: Date.now() - 1_000 },
  } as Task) as Task

  // --- 3. Auth, method, guest & wrong-ID checks ---
  need((await ask(changesRoute, `/changes/${q1.id}/views`, undefined)).status === 401, "No session must get 401.")
  need((await ask(changesRoute, `/changes/${q1.id}/quest`, undefined)).status === 401, "No session on /quest must get 401.")
  need((await ask(changesRoute, `/changes/${q1.id}/views`, owner, "POST")).status === 405, "POST must get 405.")
  need((await ask(changesRoute, `/changes/${q1.id}/views`, owner, "HEAD")).status === 405, "HEAD must get 405.")

  const wrongIdRes = await ask(changesRoute, "/changes/does-not-exist/views", owner)
  const guestViewsRes = await ask(changesRoute, `/changes/${q1.id}/views`, guest)
  const guestQuestRes = await ask(changesRoute, `/changes/${q1.id}/quest`, guest)
  need(wrongIdRes.status === 404 && guestViewsRes.status === 404 && guestQuestRes.status === 404, "Guest and wrong id must get 404.")
  need(guestViewsRes.text === wrongIdRes.text && guestQuestRes.text === wrongIdRes.text, "Guest and wrong id must get the exact same 404.")

  // --- 4. /views check ---
  const viewsRes = await ask(changesRoute, `/changes/${q1.id}/views`, owner)
  need(viewsRes.status === 200, `/views failed: ${viewsRes.text}`)
  const viewsData = viewsRes.json as import("../../src/changes.ts").ChangesViews
  need(viewsData.views.some(v => v.id === "quest"), "Missing quest view.")
  need(viewsData.views.some(v => v.id === "task-1"), "Missing task-1 view.")
  need(viewsData.views.some(v => v.id === "task-2"), "Missing task-2 view.")
  need(!viewsData.views.some(v => v.id.startsWith("open-")), "Finished tasks must not have open view.")
  need(viewsData.commits.some(c => c.sha === T1_COMMIT && c.task === 1 && c.title.includes("(hidden)")), `Missing/unscrubbed T1 commit: ${JSON.stringify(viewsData.commits)}`)
  need(viewsData.commits.some(c => c.sha === T2_OWN && c.task === 2), "Missing T2_OWN commit.")
  need(!viewsData.commits.some(c => c.sha === M1), "Unrelated main commit M1 must not be in quest commits.")

  // Asking for M1 (a real commit in the repo, outside this quest!) MUST be refused with 404!
  const wrongCommitRes = await ask(changesRoute, `/changes/${q1.id}/commit-${M1}`, owner)
  need(wrongCommitRes.status === 404 && wrongCommitRes.text === wrongIdRes.text, `Commit outside quest must get 404: ${wrongCommitRes.status}`)

  // --- 5. Main-merge exclusion BEFORE delivery (task-2 & quest) ---
  const t2Res = await ask(changesRoute, `/changes/${q1.id}/task-2`, owner)
  need(t2Res.status === 200, `task-2 summary failed: ${t2Res.text}`)
  const t2Sum = t2Res.json as import("../../src/changes.ts").ChangesSummary
  need(t2Sum.files.length === 1 && t2Sum.files[0]!.path === "src/task2.ts", `task-2 should show ONLY src/task2.ts, got: ${JSON.stringify(t2Sum.files.map(f => f.path))}`)

  const qBeforeRes = await ask(changesRoute, `/changes/${q1.id}/quest`, owner)
  need(qBeforeRes.status === 200, `quest summary failed: ${qBeforeRes.text}`)
  const qSum = qBeforeRes.json as import("../../src/changes.ts").ChangesSummary
  need(!qSum.files.some(f => f.path === "src/main_only.ts"), "Quest view must not show unrelated main_only.ts.")

  // Verify clone .git/objects was NOT modified by merge-tree!
  const objsBefore = sh(cloneDir, ["find", ".git/objects", "-type", "f"]).split("\n").filter(Boolean).length
  clearChangesCache()
  need((await ask(changesRoute, `/changes/${q1.id}/task-2`, owner)).status === 200, "task-2 uncached failed.")
  const objsAfter = sh(cloneDir, ["find", ".git/objects", "-type", "f"]).split("\n").filter(Boolean).length
  need(objsBefore === objsAfter, `gitRead/merge-tree wrote into clone .git/objects (${objsBefore} -> ${objsAfter})`)

  // --- 6. Verify every file classification, patch, whole text, image, secret hiding & huge file parts ---
  const t1Res = await ask(changesRoute, `/changes/${q1.id}/task-1`, owner)
  need(t1Res.status === 200, `task-1 summary failed: ${t1Res.text}`)
  const t1Sum = t1Res.json as import("../../src/changes.ts").ChangesSummary
  const byPath = new Map(t1Sum.files.map(f => [f.path, f]))

  const checkFile = (p: string, exp: Partial<import("../../src/changes.ts").ChangeFile>) => {
    const f = byPath.get(p)
    need(f, `Missing file in summary: ${p}`)
    for (const [k, v] of Object.entries(exp)) {
      need((f as any)[k] === v, `File ${p}.${k}: expected ${JSON.stringify(v)}, got ${JSON.stringify((f as any)[k])}`)
    }
    return f
  }

  checkFile("src/feature.ts", { state: "added", kind: "text", added: 2, removed: 0 })
  checkFile("src/[id]/page.tsx", { state: "added", kind: "text", added: 1, removed: 0 })
  checkFile("src/app.ts", { state: "changed", kind: "text" })
  checkFile("src/old.ts", { state: "deleted", kind: "text", added: 0, removed: 2 })
  checkFile("src/after.ts", { state: "renamed", old: "src/before.ts", kind: "text", added: 1, removed: 1 })
  checkFile("scripts/run.sh", { state: "mode", kind: "text", added: 0, removed: 0 })
  checkFile("src/notes-(hidden).txt", { state: "added", kind: "text", added: 1, removed: 0 })
  checkFile("assets/logo.png", { state: "changed", kind: "image" })
  checkFile("assets/photo.bin", { state: "added", kind: "image" })
  checkFile("assets/anim.gif", { state: "added", kind: "image" })
  checkFile("assets/pic.webp", { state: "added", kind: "image" })
  checkFile("assets/pic.avif", { state: "added", kind: "image" })
  checkFile("assets/icon.svg", { state: "added", kind: "text" })
  checkFile("assets/oversized.png", { state: "added", kind: "binary" })
  checkFile("assets/data.bin", { state: "added", kind: "binary" })
  checkFile("sub/mod", { state: "added", kind: "submodule" })
  for (const hp of [".env", ".env.local", "certs/server.pem", "certs/tls.key", "certs/id_ed25519", ".netrc", "credentials.json", "docs/notes.txt", "docs/removed-key.txt", "assets/poly.png"]) {
    checkFile(hp, { kind: "hidden", added: 0, removed: 0 })
  }
  checkFile(".env.example", { kind: "text", added: 1, removed: 0 })
  for (const gp of ["package-lock.json", "src/bundle.min.js", "dist/out.js", "vendor/dep.js", "src/schema.gen.ts", "src/proto.ts", "src/abi.ts"]) {
    checkFile(gp, { kind: "text", generated: true })
  }
  checkFile("src/app.test.ts", { kind: "text", test: true })
  checkFile("tests/unit.ts", { kind: "text", test: true })
  checkFile("src/large.ts", { kind: "text", large: true, added: 450 })
  checkFile("src/huge.txt", { kind: "text", large: true, added: 25_000 })

  const m1 = encodeURIComponent(t1Sum.mark)

  // 6a. Cross-view mark & bad path & guest refusals
  need((await ask(changesRoute, `/changes/${q1.id}/quest/file?mark=${m1}&path=src/app.ts`, owner)).status === 404, "Mark from task-1 accepted on quest!")
  need((await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}tamper&path=src/app.ts`, owner)).status === 404, "Tampered mark accepted!")
  need((await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=../etc/passwd`, owner)).status === 404, "Traversal path accepted!")
  need((await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=src/*.ts`, owner)).status === 404, "Glob path accepted!")
  need((await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=src/app.ts`, guest)).status === 404, "Guest got /file!")
  need((await ask(changesRoute, `/changes/${q1.id}/task-1/text?mark=${m1}&path=src/app.ts`, guest)).status === 404, "Guest got /text!")
  need((await ask(changesRoute, `/changes/${q1.id}/task-1/image?mark=${m1}&path=assets/logo.png&side=new`, guest)).status === 404, "Guest got /image!")

  // 6b. Hidden files NEVER sent as patch, text, or image
  for (const hp of [".env", "certs/server.pem", "docs/notes.txt", "docs/removed-key.txt", "assets/poly.png"]) {
    const ep = encodeURIComponent(hp)
    need((await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=${ep}`, owner)).status === 404, `Hidden file sent as /file: ${hp}`)
    need((await ask(changesRoute, `/changes/${q1.id}/task-1/text?mark=${m1}&path=${ep}`, owner)).status === 404, `Hidden file sent as /text: ${hp}`)
    need((await ask(changesRoute, `/changes/${q1.id}/task-1/image?mark=${m1}&path=${ep}&side=new`, owner)).status === 404, `Hidden file sent as /image: ${hp}`)
  }

  // 6c. src/app.ts: verify patch validity, secret hiding (including @@ heading and long line BEFORE cut), AND exact patch == whole text match!
  const appFileRes = await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=src/app.ts`, owner)
  need(appFileRes.status === 200, `src/app.ts /file failed: ${appFileRes.text}`)
  const appFile = appFileRes.json as import("../../src/changes.ts").ChangeFilePatch
  need(appFile.whole === true && !appFile.next, "src/app.ts should have whole=true and no next.")
  const appParsed = verifyPatch(appFile.patch, "src/app.ts")
  need(appParsed.hunks.length === 1 && appParsed.hunks[0]!.heading.includes("(hidden)"), `@@ heading not hidden: ${appParsed.hunks[0]?.heading}`)
  need(appFile.patch.includes(" … (cut)"), "Long line missing cut sign.")

  const appTextRes = await ask(changesRoute, `/changes/${q1.id}/task-1/text?mark=${m1}&path=src/app.ts`, owner)
  need(appTextRes.status === 200, `src/app.ts /text failed: ${appTextRes.text}`)
  const appText = appTextRes.json as import("../../src/changes.ts").ChangeFileText
  need(appText.old !== null && appText.new !== null, "src/app.ts /text missing sides.")
  const oldLines = appText.old.split("\n"), newLines = appText.new.split("\n")
  // Check EVERY context/removed/added line in the patch matches the exact corresponding line in /text!
  let oIdx = appParsed.hunks[0]!.oldStart - 1
  let nIdx = appParsed.hunks[0]!.newStart - 1
  for (const dl of appParsed.hunks[0]!.lines) {
    const sign = dl[0], content = dl.slice(1)
    if (sign === " ") {
      need(oldLines[oIdx] === content && newLines[nIdx] === content, `Context line mismatch at old=${oIdx + 1}/new=${nIdx + 1}`)
      oIdx++; nIdx++
    } else if (sign === "-") {
      need(oldLines[oIdx] === content, `Removed line mismatch at old=${oIdx + 1}`)
      oIdx++
    } else if (sign === "+") {
      need(newLines[nIdx] === content, `Added line mismatch at new=${nIdx + 1}`)
      nIdx++
    }
  }

  // 6d. Renamed, deleted, mode-only, secret-named, .env.example, SVG, binary, submodule
  const bracketPatch = (await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=${encodeURIComponent("src/[id]/page.tsx")}`, owner)).json as import("../../src/changes.ts").ChangeFilePatch
  verifyPatch(bracketPatch.patch, "src/[id]/page.tsx")

  const renPatch = (await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=src/after.ts`, owner)).json as import("../../src/changes.ts").ChangeFilePatch
  verifyPatch(renPatch.patch, "src/after.ts")
  need(renPatch.patch.includes("rename from src/before.ts") && renPatch.patch.includes("rename to src/after.ts"), `Rename header missing: ${renPatch.patch}`)

  const delPatch = (await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=src/old.ts`, owner)).json as import("../../src/changes.ts").ChangeFilePatch
  verifyPatch(delPatch.patch, "src/old.ts")
  const delText = (await ask(changesRoute, `/changes/${q1.id}/task-1/text?mark=${m1}&path=src/old.ts`, owner)).json as import("../../src/changes.ts").ChangeFileText
  need(delText.old !== null && delText.new === null, "Deleted file /text should have old!=null and new===null.")

  const modePatch = (await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=scripts/run.sh`, owner)).json as import("../../src/changes.ts").ChangeFilePatch
  verifyPatch(modePatch.patch, "scripts/run.sh")
  need(modePatch.patch.includes("old mode 100644") && modePatch.patch.includes("new mode 100755"), `Mode patch missing mode lines: ${modePatch.patch}`)

  const secNamePatch = (await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=${encodeURIComponent("src/notes-(hidden).txt")}`, owner)).json as import("../../src/changes.ts").ChangeFilePatch
  verifyPatch(secNamePatch.patch, "src/notes-(hidden).txt")

  const envExRes = await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=.env.example`, owner)
  need(envExRes.status === 200 && (envExRes.json as any).patch.includes("+API_KEY=(hidden)"), ".env.example should be readable with secrets hidden.")

  const svgRes = await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=assets/icon.svg`, owner)
  need(svgRes.status === 200 && (svgRes.json as any).whole === true, "SVG should be text.")
  need((await ask(changesRoute, `/changes/${q1.id}/task-1/image?mark=${m1}&path=assets/icon.svg&side=new`, owner)).status === 404, "SVG must never be served as image.")

  const binRes = await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=assets/data.bin`, owner)
  need(binRes.status === 200 && (binRes.json as any).whole === false, "Binary /file should have whole=false.")
  need((await ask(changesRoute, `/changes/${q1.id}/task-1/text?mark=${m1}&path=assets/data.bin`, owner)).status === 404, "Binary /text must be 404.")
  need((await ask(changesRoute, `/changes/${q1.id}/task-1/image?mark=${m1}&path=assets/oversized.png&side=new`, owner)).status === 404, "Oversized >5MB image must be refused.")

  const subRes = await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=sub/mod`, owner)
  need(subRes.status === 200 && (subRes.json as any).whole === false && (subRes.json as any).patch.includes("Subproject commit"), "Submodule patch invalid.")

  // 6e. Images before & after with safe headers
  const imgOld = await ask(changesRoute, `/changes/${q1.id}/task-1/image?mark=${m1}&path=assets/logo.png&side=old`, owner)
  const imgNew = await ask(changesRoute, `/changes/${q1.id}/task-1/image?mark=${m1}&path=assets/logo.png&side=new`, owner)
  need(imgOld.status === 200 && Buffer.from(imgOld.bytes!).equals(PNG_1), "Old PNG bytes mismatch.")
  need(imgNew.status === 200 && Buffer.from(imgNew.bytes!).equals(PNG_2), "New PNG bytes mismatch.")
  need(imgNew.headers.get("content-type") === "image/png", "PNG content-type wrong.")
  need(imgNew.headers.get("x-content-type-options") === "nosniff", "Image missing nosniff.")
  need((imgNew.headers.get("content-security-policy") ?? "").includes("sandbox"), "Image missing sandbox CSP.")
  need((imgNew.headers.get("content-disposition") ?? "").startsWith("inline;"), "Image missing inline content-disposition.")

  const jpgRes = await ask(changesRoute, `/changes/${q1.id}/task-1/image?mark=${m1}&path=assets/photo.bin&side=new`, owner)
  need(jpgRes.status === 200 && jpgRes.headers.get("content-type") === "image/jpeg", "JPEG sniffed by bytes failed.")
  need((await ask(changesRoute, `/changes/${q1.id}/task-1/image?mark=${m1}&path=assets/photo.bin&side=old`, owner)).status === 404, "Added image old side must be 404.")
  need((await ask(changesRoute, `/changes/${q1.id}/task-1/image?mark=${m1}&path=assets/anim.gif&side=new`, owner)).headers.get("content-type") === "image/gif", "GIF failed.")
  need((await ask(changesRoute, `/changes/${q1.id}/task-1/image?mark=${m1}&path=assets/pic.webp&side=new`, owner)).headers.get("content-type") === "image/webp", "WebP failed.")
  need((await ask(changesRoute, `/changes/${q1.id}/task-1/image?mark=${m1}&path=assets/pic.avif&side=new`, owner)).headers.get("content-type") === "image/avif", "AVIF failed.")

  // 6f. Huge file (25,000 lines, ~1.5 MB): whole=false, /text 413, streamed in valid standalone parts!
  need((await ask(changesRoute, `/changes/${q1.id}/task-1/text?mark=${m1}&path=src/huge.txt`, owner)).status === 413, "Huge >1MB /text must return 413.")
  let part: string | undefined
  let partsCount = 0
  let nextExpectedLine = 1
  for (;;) {
    const qPart = part ? `&part=${encodeURIComponent(part)}` : ""
    const res = await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${m1}&path=src/huge.txt${qPart}`, owner)
    need(res.status === 200, `Huge file part ${partsCount} failed: ${res.status}`)
    const data = res.json as import("../../src/changes.ts").ChangeFilePatch
    need(data.whole === false, "Huge file must have whole=false.")
    const parsed = verifyPatch(data.patch, "src/huge.txt")
    need(parsed.hunks.length === 1, `Expected 1 hunk per huge part, got ${parsed.hunks.length}`)
    const h = parsed.hunks[0]!
    need(h.newStart === nextExpectedLine, `Huge part ${partsCount} discontinuity: expected line ${nextExpectedLine}, got ${h.newStart}`)
    for (const l of h.lines) {
      need(l.startsWith(`+line_${String(nextExpectedLine).padStart(5, "0")}_`), `Unexpected huge line at ${nextExpectedLine}: ${l.slice(0, 30)}`)
      nextExpectedLine++
    }
    partsCount++
    if (!data.next) break
    part = data.next
    need(partsCount < 20, "Too many parts — possible infinite loop.")
  }
  need(partsCount >= 2, `Expected >= 2 parts for huge file, got ${partsCount}`)
  need(nextExpectedLine === 25_001, `Huge file parts did not cover all 25,000 lines: stopped at ${nextExpectedLine - 1}`)

  // 6g. Single commit view (both full SHA and short SHA)
  const commitRes = await ask(changesRoute, `/changes/${q1.id}/commit-${T2_OWN.slice(0, 10)}`, owner)
  need(commitRes.status === 200, `Short commit SHA view failed: ${commitRes.text}`)
  const commitSum = commitRes.json as import("../../src/changes.ts").ChangesSummary
  need(commitSum.files.length === 1 && commitSum.files[0]!.path === "src/task2.ts", `Commit view wrong files: ${JSON.stringify(commitSum.files)}`)

  // --- 7. Mark stability while branch moves on ---
  const movingMark = qSum.mark
  sh(work, ["git", "checkout", "ichor/q1"])
  writeFileSync(`${work}/src/later.ts`, "export const later = true\n")
  sh(work, ["git", "add", "src/later.ts"])
  sh(work, ["git", "commit", "-m", "Later commit on quest branch"])
  const Q1_AFTER_EXTRA = sh(work, ["git", "rev-parse", "HEAD"])
  sh(work, ["git", "push", "origin", "ichor/q1"])
  await git(project, "")
  // Using old mark still works for src/task2.ts and does NOT include src/later.ts
  need((await ask(changesRoute, `/changes/${q1.id}/quest/file?mark=${encodeURIComponent(movingMark)}&path=src/task2.ts`, owner)).status === 200, "Old mark stopped working after branch moved.")
  need((await ask(changesRoute, `/changes/${q1.id}/quest/file?mark=${encodeURIComponent(movingMark)}&path=src/later.ts`, owner)).status === 404, "Old mark unexpectedly saw newer file.")
  // Fetching fresh quest view sees src/later.ts with a new mark
  const qFresh = (await ask(changesRoute, `/changes/${q1.id}/quest`, owner)).json as import("../../src/changes.ts").ChangesSummary
  need(qFresh.mark !== movingMark && qFresh.files.some(f => f.path === "src/later.ts"), "Fresh quest view did not pick up moved branch.")

  // --- 8. Delivery: push to main, DELETE ALL quest/task branches, DELETE clone, re-clone from scratch! ---
  sh(work, ["git", "checkout", "ichor/q1"])
  sh(work, ["git", "push", "origin", `${Q1_AFTER_EXTRA}:refs/heads/main`])
  sh(work, ["git", "push", "origin", ":ichor/q1", ":ichor/q1-1-abc", ":ichor/q1-2-def"])
  save("quest", { ...q1, state: "delivered", commit: Q1_AFTER_EXTRA, ended: Date.now() } as Quest)

  // Wipe local clone AND in-memory cache completely!
  rmSync(cloneDir, { recursive: true, force: true })
  clearChangesCache()
  need(!existsSync(cloneDir), "Clone dir was not deleted.")

  // Everything must still work from base and commit alone after fresh re-clone!
  const afterViews = (await ask(changesRoute, `/changes/${q1.id}/views`, owner)).json as import("../../src/changes.ts").ChangesViews
  need(afterViews.commits.some(c => c.sha === T1_COMMIT) && afterViews.commits.some(c => c.sha === T2_OWN), "Post-delivery /views lost commits.")

  const afterQuest = (await ask(changesRoute, `/changes/${q1.id}/quest`, owner)).json as import("../../src/changes.ts").ChangesSummary
  need(afterQuest.files.some(f => f.path === "src/feature.ts") && afterQuest.files.some(f => f.path === "src/task2.ts") && afterQuest.files.some(f => f.path === "src/later.ts"), "Post-delivery quest view missing files.")
  need(!afterQuest.files.some(f => f.path === "src/main_only.ts"), "Post-delivery quest view leaked main_only.ts.")

  const afterT2 = (await ask(changesRoute, `/changes/${q1.id}/task-2`, owner)).json as import("../../src/changes.ts").ChangesSummary
  need(afterT2.files.length === 1 && afterT2.files[0]!.path === "src/task2.ts", `Post-delivery task-2 should show ONLY src/task2.ts, got: ${JSON.stringify(afterT2.files.map(f => f.path))}`)

  const afterT1 = (await ask(changesRoute, `/changes/${q1.id}/task-1`, owner)).json as import("../../src/changes.ts").ChangesSummary
  const afterPatch = (await ask(changesRoute, `/changes/${q1.id}/task-1/file?mark=${encodeURIComponent(afterT1.mark)}&path=src/app.ts`, owner)).json as import("../../src/changes.ts").ChangeFilePatch
  verifyPatch(afterPatch.patch, "src/app.ts")

  // --- 9. Old delivered quests without Quest.base ---
  const oldFirst = save("quest", {
    id: "q-old-1",
    n: 90,
    project: project.id,
    title: "Oldest delivered quest",
    goal: "Pre-base first",
    state: "delivered",
    round: 1,
    at: 1_000,
    ended: 2_000,
    commit: M0,
  } as Quest)
  const oldFirstSum = (await ask(changesRoute, `/changes/${oldFirst.id}/quest`, owner)).json as import("../../src/changes.ts").ChangesSummary
  need(oldFirstSum.files.length === 0 && !!oldFirstSum.note && /older/i.test(oldFirstSum.note), `Expected plain note for oldest pre-base quest: ${JSON.stringify(oldFirstSum)}`)

  const oldSecond = save("quest", {
    id: "q-old-2",
    n: 91,
    project: project.id,
    title: "Second delivered quest without base",
    goal: "Pre-base second",
    state: "delivered",
    round: 1,
    at: 3_000,
    ended: 4_000,
    commit: M1,
  } as Quest)
  const oldSecondSum = (await ask(changesRoute, `/changes/${oldSecond.id}/quest`, owner)).json as import("../../src/changes.ts").ChangesSummary
  need(oldSecondSum.files.length === 1 && oldSecondSum.files[0]!.path === "src/main_only.ts", `Expected M0..M1 diff for oldSecond: ${JSON.stringify(oldSecondSum.files)}`)
  need(!!oldSecondSum.note && /main branch in between/i.test(oldSecondSum.note), `Expected pre-base caveat note: ${oldSecondSum.note}`)

  // --- 10. 1,000-file cap with total and more=true ---
  sh(work, ["git", "checkout", "-b", "ichor/q2", Q1_AFTER_EXTRA])
  mkdirSync(`${work}/many`, { recursive: true })
  for (let i = 0; i < 1_050; i++) writeFileSync(`${work}/many/f${String(i).padStart(4, "0")}.txt`, `n=${i}\n`)
  sh(work, ["git", "add", "many"])
  sh(work, ["git", "commit", "-m", "Add 1050 files"])
  const MANY_HEAD = sh(work, ["git", "rev-parse", "HEAD"])
  sh(work, ["git", "push", "origin", "ichor/q2"])
  const qMany = save("quest", {
    id: "q-many",
    n: 2,
    project: project.id,
    title: "Many files",
    goal: "Over 1000 files",
    state: "working",
    round: 1,
    at: Date.now(),
    base: Q1_AFTER_EXTRA,
    commit: MANY_HEAD,
  } as Quest)
  const manySum = (await ask(changesRoute, `/changes/${qMany.id}/quest`, owner)).json as import("../../src/changes.ts").ChangesSummary
  need(manySum.total === 1_050 && manySum.files.length === 1_000 && manySum.more === true, `1000-file cap failed: total=${manySum.total}, len=${manySum.files.length}, more=${manySum.more}`)

  // --- 11. Uncommitted builder worktree (`open-<n>`) ---
  const projDir = `${tmp}/ichor/projects/${project.id}`
  const wtRoot = `${tmp}/t3/worktrees`
  const wtDir = `${wtRoot}/q3-open-wt`
  const outsideDir = `${tmp}/outside`
  mkdirSync(`${tmp}/ichor/projects`, { recursive: true })
  mkdirSync(wtRoot, { recursive: true })
  mkdirSync(outsideDir, { recursive: true })
  writeFileSync(`${outsideDir}/secret.txt`, `${ALL_SECRETS[13]}\n`)
  sh(tmp, ["git", "clone", "-q", bare, projDir])
  const openBranch = "ichor/q3-1-live"
  sh(projDir, ["git", "worktree", "add", "-b", openBranch, wtDir, "origin/main"])

  // Tracked modification (with secret), untracked text (with secret), untracked PNG, untracked .env.local, ignored file, escaping symlinks!
  writeFileSync(`${wtDir}/src/feature.ts`, `export const hello = 'changed'\nexport const key = "${ALL_SECRETS[11]}"\n`)
  writeFileSync(`${wtDir}/src/brand_new.ts`, `export const fresh = "${ALL_SECRETS[12]}"\nexport const ok = true\n`)
  writeFileSync(`${wtDir}/assets/new_untracked.png`, PNG_1)
  writeFileSync(`${wtDir}/.env.local`, `SECRET=${ALL_SECRETS[7]}\n`)
  writeFileSync(`${wtDir}/ignored.log`, "should be ignored\n")
  symlinkSync(`${outsideDir}/secret.txt`, `${wtDir}/escape_link.txt`)
  symlinkSync(outsideDir, `${wtDir}/escape_dir`)

  const indexBefore = readFileSync(`${projDir}/.git/worktrees/q3-open-wt/index`)
  const qOpen = save("quest", {
    id: "q-open",
    n: 3,
    project: project.id,
    title: "Live builder",
    goal: "Uncommitted work",
    state: "working",
    round: 1,
    at: Date.now(),
    base: Q1_AFTER_EXTRA,
  } as Quest)
  const tOpen = save("task", {
    id: "q-open-1",
    quest: qOpen.id,
    n: 1,
    title: "Builder live",
    brief: "Work in progress",
    after: [],
    state: "running",
    tries: 1,
    base: Q1_AFTER_EXTRA,
    run: { server: "local", thread: "th-open", link: "", model: models.party, branch: openBranch, started: Date.now() },
  } as Task)

  const openViews = (await ask(changesRoute, `/changes/${qOpen.id}/views`, owner)).json as import("../../src/changes.ts").ChangesViews
  need(openViews.views.some(v => v.id === "open-1" && /not committed/i.test(v.title)), `Missing open-1 in views: ${JSON.stringify(openViews.views)}`)

  const openRes = await ask(changesRoute, `/changes/${qOpen.id}/open-1`, owner)
  need(openRes.status === 200, `open-1 failed: ${openRes.text}`)
  const openSum = openRes.json as import("../../src/changes.ts").ChangesSummary
  need(openSum.open === true, "open-1 must set open=true.")
  const openByPath = new Map(openSum.files.map(f => [f.path, f]))
  need(openByPath.get("src/feature.ts")?.state === "changed", "Tracked change missing in open-1.")
  need(openByPath.get("src/brand_new.ts")?.state === "added" && openByPath.get("src/brand_new.ts")?.added === 2, "Untracked text file missing in open-1.")
  need(openByPath.get("assets/new_untracked.png")?.kind === "image", "Untracked PNG missing in open-1.")
  need(openByPath.get(".env.local")?.kind === "hidden", "Untracked .env.local must be hidden.")
  need(!openByPath.has("ignored.log"), "Ignored file must not appear in open-1.")
  need(!openByPath.has("escape_dir/secret.txt"), "Symlink directory escape must not be followed.")

  const om = encodeURIComponent(openSum.mark)
  const openTrackedPatch = (await ask(changesRoute, `/changes/${qOpen.id}/open-1/file?mark=${om}&path=src/feature.ts`, owner)).json as import("../../src/changes.ts").ChangeFilePatch
  verifyPatch(openTrackedPatch.patch, "src/feature.ts")
  need(openTrackedPatch.patch.includes("(hidden)"), "Tracked open-1 secret not hidden.")

  const openUntrackedPatch = (await ask(changesRoute, `/changes/${qOpen.id}/open-1/file?mark=${om}&path=src/brand_new.ts`, owner)).json as import("../../src/changes.ts").ChangeFilePatch
  verifyPatch(openUntrackedPatch.patch, "src/brand_new.ts")
  need(openUntrackedPatch.patch.includes("+export const fresh = \"(hidden)\""), "Untracked open-1 secret not hidden.")

  const openUntrackedText = (await ask(changesRoute, `/changes/${qOpen.id}/open-1/text?mark=${om}&path=src/brand_new.ts`, owner)).json as import("../../src/changes.ts").ChangeFileText
  need(openUntrackedText.old === null && openUntrackedText.new === 'export const fresh = "(hidden)"\nexport const ok = true\n', `Untracked /text wrong: ${JSON.stringify(openUntrackedText)}`)

  const openImg = await ask(changesRoute, `/changes/${qOpen.id}/open-1/image?mark=${om}&path=assets/new_untracked.png&side=new`, owner)
  need(openImg.status === 200 && Buffer.from(openImg.bytes!).equals(PNG_1), "Untracked open-1 PNG failed.")
  need((await ask(changesRoute, `/changes/${qOpen.id}/open-1/file?mark=${om}&path=.env.local`, owner)).status === 404, "Untracked .env.local was served!")

  // Symlink pointing outside worktree: if listed, only symlink target is shown (NEVER the target file's contents!), and /image refuses it.
  if (openByPath.has("escape_link.txt")) {
    const symFile = await ask(changesRoute, `/changes/${qOpen.id}/open-1/file?mark=${om}&path=escape_link.txt`, owner)
    const symText = await ask(changesRoute, `/changes/${qOpen.id}/open-1/text?mark=${om}&path=escape_link.txt`, owner)
    need(!JSON.stringify(symFile).includes(ALL_SECRETS[13]!) && !JSON.stringify(symText).includes(ALL_SECRETS[13]!), "Symlink followed outside worktree!")
  }

  // Index was never touched (no git add)
  const indexAfter = readFileSync(`${projDir}/.git/worktrees/q3-open-wt/index`)
  need(indexBefore.equals(indexAfter), "open-1 modified the worktree's git index!")

  // Worktree outside T3CODE_HOME/worktrees must NEVER be read
  const badWtDir = `${tmp}/rogue-wt`
  const badBranch = "ichor/q3-2-rogue"
  sh(projDir, ["git", "worktree", "add", "-b", badBranch, badWtDir, "origin/main"])
  writeFileSync(`${badWtDir}/rogue.txt`, "should never be read\n")
  save("task", {
    id: "q-open-2",
    quest: qOpen.id,
    n: 2,
    title: "Rogue worktree",
    brief: "Outside t3 worktrees",
    after: [],
    state: "running",
    tries: 1,
    base: Q1_AFTER_EXTRA,
    run: { server: "local", thread: "th-rogue", link: "", model: models.party, branch: badBranch, started: Date.now() },
  } as Task)
  const rogueSum = (await ask(changesRoute, `/changes/${qOpen.id}/open-2`, owner)).json as import("../../src/changes.ts").ChangesSummary
  need(rogueSum.files.length === 0, `Worktree outside T3 worktrees folder was read: ${JSON.stringify(rogueSum.files)}`)

  // Once builder finishes, open-1 is refused with 404
  save("task", { ...tOpen, state: "done", run: { ...tOpen.run!, ended: Date.now() } } as Task)
  need((await ask(changesRoute, `/changes/${qOpen.id}/open-1`, owner)).status === 404, "Finished task still served open-1.")
  need((await ask(changesRoute, `/changes/${qOpen.id}/open-1/file?mark=${om}&path=src/feature.ts`, owner)).status === 404, "Finished task still served open-1 /file.")

  // --- 11b. 3-arg gitRead auto-fetches once on missing commit + working task with pushed branch (no Task.commit yet) ---
  const liveBranch = "ichor/q3-3-pushed"
  sh(work, ["git", "checkout", "-b", liveBranch, Q1_AFTER_EXTRA])
  writeFileSync(`${work}/src/pushed_wip.ts`, "export const wip = 1\n")
  sh(work, ["git", "add", "src/pushed_wip.ts"])
  sh(work, ["git", "commit", "-m", "WIP pushed commit"])
  const WIP_SHA = sh(work, ["git", "rev-parse", "HEAD"])
  sh(work, ["git", "push", "origin", liveBranch])
  // 3-arg gitRead without opts.need automatically fetches once when commit is missing in clone!
  const autoFetchRes = await gitRead(project, `git show -s --format=%H "$SHA"`, { SHA: WIP_SHA })
  need(autoFetchRes.ok && autoFetchRes.ready && autoFetchRes.out.trim() === WIP_SHA, `3-arg gitRead did not fetch missing commit: ${JSON.stringify(autoFetchRes)}`)
  save("task", {
    id: "q-open-3",
    quest: qOpen.id,
    n: 3,
    title: "Pushed branch task",
    brief: "In progress with pushed branch",
    after: [],
    state: "running",
    tries: 1,
    base: Q1_AFTER_EXTRA,
    run: { server: "local", thread: "th-wip", link: "", model: models.party, branch: liveBranch, started: Date.now() },
  } as Task)
  const wipSum = (await ask(changesRoute, `/changes/${qOpen.id}/task-3`, owner)).json as import("../../src/changes.ts").ChangesSummary
  need(wipSum.files.length === 1 && wipSum.files[0]!.path === "src/pushed_wip.ts", `Working task pushed branch failed: ${JSON.stringify(wipSum.files)}`)

  // --- 11c. Per-user rate limit brake (429) ---
  const rateOwner: Me = { id: "owner-rate-test", owner: true, session: "s-rate" }
  let hit429 = false
  for (let i = 0; i < 310; i++) {
    const r = await ask(changesRoute, `/changes/${q1.id}/views`, rateOwner)
    if (r.status === 429) { hit429 = true; break }
  }
  need(hit429, "Per-user rate limit did not trigger 429.")

  // --- 12. Global secret leak sweep across EVERY response ever produced ---
  const combined = seenBodies.join("\n")
  for (const s of ALL_SECRETS) {
    need(!combined.includes(s), `SECRET LEAKED in an API response: ${s}`)
  }

  // --- 13. Cache stays within 8 MB ---
  const stats = changesCacheStats()
  need(stats.bytes <= 8 * 1024 * 1024, `Cache exceeded 8 MB: ${stats.bytes}`)

  console.log(`Changes tests passed (${seenBodies.length} responses checked, 0 secret leaks, cache ${stats.bytes} bytes).`)
} catch (e) {
  console.error(e instanceof Error ? e.stack ?? e.message : e)
  code = 1
}
process.exit(code)
