/**
 * End-to-end tests for src/home.ts (library, fast sync, saveSkill) and src/skills.ts (acceptance, places, foreign
 * protection, bring, skillsLoop, take, rented machines, tamper detection, atomic installs, cut installs).
 * Runs in an isolated temp directory with a bare Git repo, fake SSH server HOMEs, and a local mock Agent 37 exec API.
 * Requires no npx, no network, no Chromium, and never touches the machine's real HOME.
 */
import { createHash } from "node:crypto"
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs"
import { join } from "node:path"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

async function waitUntil(what: string, check: () => boolean | Promise<boolean>, timeoutMs = 45_000, stepMs = 150) {
  const end = Date.now() + timeoutMs
  while (Date.now() < end) {
    if (await check()) return
    await Bun.sleep(stepMs)
  }
  throw new Error(`Timed out waiting for: ${what}`)
}

// --- Isolated environment setup via child re-exec so PATH/HOME/ICHOR_HOME are set before Bun starts ---

const immediate = process.argv.includes("--immediate")
if (!process.env.ICHOR_SKILLS_CHILD) {
  const focused = runFixture(["--immediate"])
  process.exit(immediate || focused !== 0 ? focused : runFixture([]))
}

function runFixture(args: string[]) {
  const root = mkdtempSync("/tmp/ichor-skills-test-")
  const hostHome = join(root, "host-home")
  const ichorHomeDir = join(root, "ichor")
  const serversRoot = join(root, "servers")
  const binDir = join(root, "bin")

  mkdirSync(hostHome, { recursive: true })
  mkdirSync(ichorHomeDir, { recursive: true })
  mkdirSync(serversRoot, { recursive: true })
  mkdirSync(binDir, { recursive: true })
  writeFileSync(join(hostHome, ".gitconfig"), "[user]\n\tname = Test\n\temail = test@localhost\n")

  const realTar = Bun.which("tar") ?? "/usr/bin/tar"
  const realMv = Bun.which("mv") ?? "/usr/bin/mv"
  const realLn = Bun.which("ln") ?? "/usr/bin/ln"
  const sshBin = join(binDir, "ssh")
  writeFileSync(
    sshBin,
    `#!/usr/bin/env bash
set -e
while [ "$#" -gt 0 ]; do
  case "$1" in
    --) shift; break ;;
    -o) shift 2 ;;
    *) shift ;;
  esac
done
host="$1"
shift
cmd="\${1/bash -lc/bash -c}"
sroot="${serversRoot}"
hdir="$sroot/$host"
if [ -f "$sroot/$host.offline" ]; then
  echo "ssh: connect to host $host: Connection refused" >&2
  exit 255
fi
if [ -f "$sroot/$host.delay" ]; then
  sleep "$(cat "$sroot/$host.delay")"
fi
if [ -f "$sroot/$host.cut" ]; then
  tin=$(mktemp)
  cat > "$tin"
  # Only cut the actual bring transfer (not the preceding scan), so we test mid-bring truncation!
  if tail -n 1 "$tin" | grep -qx 'END'; then
    rm -f "$sroot/$host.cut"
    sz=$(stat -c '%s' "$tin")
    half=$((sz - 10))
    export HOME="$hdir"
    head -c "$half" "$tin" | bash -c "$cmd" || true
    rm -f "$tin"
    exit 255
  fi
  export HOME="$hdir"
  bash -c "$cmd" < "$tin"
  rc=$?
  rm -f "$tin"
  exit $rc
fi
if [ -f "$sroot/$host.race" ]; then
  race_spec=$(cat "$sroot/$host.race")
  wdir=$(mktemp -d)
  cat > "$wdir/tar" <<WRAP
#!/usr/bin/env bash
${realTar} "\\$@"
rc=\\$?
if [ -f "$sroot/$host.race" ]; then
  rm -f "$sroot/$host.race"
  IFS=':' read -r race_dir race_name <<< "$race_spec"
  mkdir -p "$hdir/\\$race_dir/\\$race_name"
  printf -- '---\\nname: %s\\ndescription: Foreign folder appeared mid-install\\n---\\nFOREIGN SURVIVOR\\n' "\\$race_name" > "$hdir/\\$race_dir/\\$race_name/SKILL.md"
fi
exit \\$rc
WRAP
  chmod +x "$wdir/tar"
  export HOME="$hdir"
  export PATH="$wdir:$PATH"
  bash -c "$cmd"
  rc=$?
  rm -rf "$wdir"
  exit $rc
fi
if [ -f "$sroot/$host.kill_swap" ]; then
  wdir=$(mktemp -d)
  cat > "$wdir/mv" <<WRAP
#!/usr/bin/env bash
for arg in "\\$@"; do
  if [ "\\$arg" = "--exchange" ]; then
    exit 1
  fi
done
${realMv} "\\$@"
rc=\\$?
if [ -f "$sroot/$host.kill_swap" ]; then
  for arg in "\\$@"; do
    case "\\$arg" in
      */.ichor-swap.*/old)
        rm -f "$sroot/$host.kill_swap"
        kill -9 \\$PPID 2>/dev/null || true
        exit 137
        ;;
    esac
  done
fi
exit \\$rc
WRAP
  chmod +x "$wdir/mv"
  export HOME="$hdir"
  export PATH="$wdir:$PATH"
  bash -c "$cmd"
  rc=$?
  rm -rf "$wdir"
  exit $rc
fi
if [ -f "$sroot/$host.kill_ln" ]; then
  wdir=$(mktemp -d)
  cat > "$wdir/ln" <<WRAP
#!/usr/bin/env bash
if [ -f "$sroot/$host.kill_ln" ]; then
  n=\\$(cat "$sroot/$host.kill_ln")
  if [ "\\$n" -le 1 ]; then
    rm -f "$sroot/$host.kill_ln"
    kill -9 \\$PPID 2>/dev/null || true
    exit 137
  fi
  echo \\$((n - 1)) > "$sroot/$host.kill_ln"
fi
exec ${realLn} "\\$@"
WRAP
  chmod +x "$wdir/ln"
  export HOME="$hdir"
  export PATH="$wdir:$PATH"
  bash -c "$cmd"
  rc=$?
  rm -rf "$wdir"
  exit $rc
fi
if [ -f "$sroot/$host.kill_tar" ]; then
  wdir=$(mktemp -d)
  cat > "$wdir/tar" <<WRAP
#!/usr/bin/env bash
if [ -f "$sroot/$host.kill_tar" ]; then
  rm -f "$sroot/$host.kill_tar"
  dest=""
  while [ "\\$#" -gt 0 ]; do
    if [ "\\$1" = "-C" ]; then dest="\\$2"; break; fi
    shift
  done
  if [ -n "\\$dest" ]; then
    echo "HALF WRITTEN" > "\\$dest/PARTIAL.txt"
  fi
  kill -9 \\$PPID 2>/dev/null || true
  exit 137
fi
exec ${realTar} "\\$@"
WRAP
  chmod +x "$wdir/tar"
  export HOME="$hdir"
  export PATH="$wdir:$PATH"
  bash -c "$cmd"
  rc=$?
  rm -rf "$wdir"
  exit $rc
fi
export HOME="$hdir"
exec bash -c "$cmd"
`,
  )
  chmodSync(sshBin, 0o755)

  try {
    const child = Bun.spawnSync([process.execPath, import.meta.path, ...args], {
      env: {
        PATH: `${binDir}:${process.env.PATH!}`,
        HOME: hostHome,
        ICHOR_HOME: ichorHomeDir,
        T3CODE_HOME: join(root, "t3"),
        ICHOR_TEST: "1",
        ICHOR_SKILLS_CHILD: "1",
        ICHOR_SKILLS_ROOT: root,
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    return child.exitCode ?? 1
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

const root = process.env.ICHOR_SKILLS_ROOT!
const hostHome = join(root, "host-home")
const ichorHomeDir = join(root, "ichor")
const serversRoot = join(root, "servers")
const bareRepo = join(root, "home.git")

const ownAHome = join(serversRoot, "own-a")
const ownBHome = join(serversRoot, "own-b")
const ownSlowHome = join(serversRoot, "own-slow")
const rentedAwakeHome = join(serversRoot, "rented-awake")
const rentedAsleepHome = join(serversRoot, "rented-asleep")
for (const d of [ownAHome, ownBHome, ownSlowHome, rentedAwakeHome, rentedAsleepHome]) {
  mkdirSync(d, { recursive: true })
  writeFileSync(join(d, ".gitconfig"), "[user]\n\tname = Server\n\temail = server@localhost\n")
}

// Local mock Agent 37 exec server for testing rented machines without network.
const rentedHomes: Record<string, string> = {
  "inst-awake": rentedAwakeHome,
  "inst-asleep": rentedAsleepHome,
}
const rentedCalls: string[] = []
const a37Server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  async fetch(req) {
    const url = new URL(req.url)
    const m = /^\/v1\/instances\/([^/]+)\/exec$/.exec(url.pathname)
    if (!m || req.method !== "POST") return new Response("not found", { status: 404 })
    const inst = decodeURIComponent(m[1]!)
    rentedCalls.push(inst)
    const hdir = rentedHomes[inst]
    if (!hdir) return new Response(JSON.stringify({ error: "not_found" }), { status: 404 })
    const body = (await req.json()) as { command: string }
    const p = Bun.spawn(["bash", "-c", body.command], {
      env: { PATH: process.env.PATH!, HOME: hdir },
      stdout: "pipe",
      stderr: "pipe",
    })
    const code = await p.exited
    const [stdout, stderr] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()])
    return Response.json({ exit_code: code, stdout, stderr })
  },
})

process.env.AGENT37_EXEC_URL = `http://127.0.0.1:${a37Server.port}/v1`
process.env.AGENT37_KEY = "test-a37-key-local"

// Dynamic imports AFTER mock server is listening so agent37.ts binds to AGENT37_EXEC_URL.
const { privateTable } = await import("../../src/private-store.ts")
const store = await import("../../src/store.ts")
const homeMod = await import("../../src/home.ts")
const skillsMod = await import("../../src/skills.ts")
const { defaults: rentDefaults } = await import("../../src/elastic.ts")

// --- Git & snapshot helpers ---

function gitCmd(args: string[], cwd?: string): string {
  const r = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      PATH: process.env.PATH!,
      HOME: hostHome,
      GIT_AUTHOR_NAME: "Test Author",
      GIT_AUTHOR_EMAIL: "test@localhost",
      GIT_COMMITTER_NAME: "Test Author",
      GIT_COMMITTER_EMAIL: "test@localhost",
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  if (r.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${r.stderr.toString()}`)
  }
  return r.stdout.toString()
}

function pushCommit(
  mutate: (dir: string) => void,
  message: string,
  author = "the God of Ichor",
): string {
  const work = mkdtempSync(join(root, "git-work-"))
  try {
    gitCmd(["clone", "-q", bareRepo, work])
    mutate(work)
    gitCmd(["add", "-A"], work)
    const r = Bun.spawnSync(["git", "commit", "-q", "-m", message], {
      cwd: work,
      env: {
        PATH: process.env.PATH!,
        HOME: hostHome,
        GIT_AUTHOR_NAME: author,
        GIT_AUTHOR_EMAIL: "ichor@localhost",
        GIT_COMMITTER_NAME: author,
        GIT_COMMITTER_EMAIL: "ichor@localhost",
      },
      stdout: "pipe",
      stderr: "pipe",
    })
    if (r.exitCode !== 0) throw new Error(`git commit failed: ${r.stderr.toString()}`)
    gitCmd(["push", "-q", "origin", "HEAD:refs/heads/main"], work)
    return gitCmd(["rev-parse", "HEAD"], work).trim()
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
}

/** Recursive deterministic listing with sha256 hashes (files, exec bits, and symlinks) for byte-for-byte comparisons. */
function treeHashListing(baseDir: string, relPaths: string[]): string {
  const lines: string[] = []
  const walk = (abs: string, rel: string) => {
    if (!existsSync(abs)) {
      try { lstatSync(abs) } catch { return }
    }
    const st = lstatSync(abs)
    if (st.isSymbolicLink()) {
      lines.push(`L ${rel} -> ${readlinkSync(abs)}`)
      return
    }
    if (st.isDirectory()) {
      lines.push(`D ${rel}`)
      for (const name of readdirSync(abs).sort()) {
        walk(join(abs, name), `${rel}/${name}`)
      }
      return
    }
    if (st.isFile()) {
      const data = readFileSync(abs)
      const sha = createHash("sha256").update(data).digest("hex")
      const exec = (st.mode & 0o100) !== 0 ? "x" : "-"
      lines.push(`F ${exec} ${sha} ${rel}`)
    }
  }
  for (const p of [...relPaths].sort()) walk(join(baseDir, p), p)
  return lines.join("\n")
}

function makeSkillMd(name: string, desc: string, body = "Do the work.\n"): string {
  return `---\nname: ${name}\ndescription: ${desc}\n---\n${body}`
}

const loopAbort = new AbortController()
let loopDone: Promise<void> | undefined

suite: try {
  // 0. Static safety audit of src/skills.ts & DB file permissions.
  const skillsSrc = readFileSync(join(import.meta.dir, "../../src/skills.ts"), "utf8")
  need(!/\bnpx\b/.test(skillsSrc), "src/skills.ts must never invoke npx.")
  need(!/systemd/.test(skillsSrc), "src/skills.ts must never touch systemd.")
  need(!/>[>\s"]*[^"]*\.skill-lock\.json/.test(skillsSrc), "src/skills.ts must never write .skill-lock.json.")
  const homeEntries = readdirSync(ichorHomeDir)
  need(!homeEntries.some(f => /\.db(-wal|-shm)?$/.test(f)), `Expected zero .db files in ICHOR_HOME, got: ${homeEntries.join(", ")}`)
  need(Array.isArray(privateTable("skills_accepted").all()), "skills_accepted private table must be readable.")

  // Initialize bare repo with one initial God-written skill (like show-finished-work) + one bad skill (symlink).
  gitCmd(["init", "-q", "--bare", "-b", "main", bareRepo])
  pushCommit(dir => {
    mkdirSync(join(dir, "god"), { recursive: true })
    writeFileSync(join(dir, "god/INSTRUCTIONS.md"), "Be visual.\n")
    mkdirSync(join(dir, "skills/show-finished-work"), { recursive: true })
    writeFileSync(join(dir, "skills/show-finished-work/SKILL.md"), makeSkillMd("show-finished-work", "Show finished work clearly.", "Always show proof.\n"))
    mkdirSync(join(dir, "skills/broken-link-skill"), { recursive: true })
    writeFileSync(join(dir, "skills/broken-link-skill/SKILL.md"), makeSkillMd("broken-link-skill", "Has a symlink."))
    symlinkSync("/etc/hosts", join(dir, "skills/broken-link-skill/bad.lnk"))
  }, "Initial skills", "the God of Ichor")

  // Seed servers: own-a (online), own-b (online), rented-awake (awake), rented-asleep (asleep).
  const okLoad = () => ({ at: Date.now(), online: true, cores: 4, load1: 0.2, freeGb: 16, totalGb: 32, diskGb: 100 })
  store.save("server", { id: "own-a", ssh: "own-a", on: true })
  store.show("server", { id: "own-a", ssh: "own-a", on: true, load: okLoad() })
  store.save("server", { id: "own-b", ssh: "own-b", on: true })
  store.show("server", { id: "own-b", ssh: "own-b", on: true, load: okLoad() })
  store.save("server", { id: "rented-awake", ssh: null, on: true, rented: { instance: "inst-awake", state: "awake", made: Date.now() } })
  store.show("server", { id: "rented-awake", ssh: null, on: true, rented: { instance: "inst-awake", state: "awake", made: Date.now() }, load: okLoad() })
  store.save("server", { id: "rented-asleep", ssh: null, on: false, rented: { instance: "inst-asleep", state: "asleep", made: Date.now() } })

  // Seed foreign skills on own-a:
  // 1) foreign folder in ~/.agents/skills/foreign-folder (+ symlink in ~/.claude/skills) listed in .skill-lock.json
  // 2) foreign link in ~/.claude/skills/foreign-link -> external target listed in .skill-lock.json
  // 3) name ONLY in .agents/.skill-lock.json ("lock-only-skill")
  // 4) foreign skill in an extra known place (~/.codex/skills/codex-only)
  // 5) hidden entry (.trash) and non-skill folder (synced) in ~/.claude/skills (must be ignored)
  // 6) two differing server-only skills: "diff-skill" with content A on own-a and content B on own-b
  const extTarget = join(root, "ext-skill-target")
  mkdirSync(extTarget, { recursive: true })
  writeFileSync(join(extTarget, "SKILL.md"), makeSkillMd("foreign-link", "Foreign linked skill.", "Linked original.\n"))

  mkdirSync(join(ownAHome, ".agents/skills/foreign-folder"), { recursive: true })
  writeFileSync(join(ownAHome, ".agents/skills/foreign-folder/SKILL.md"), makeSkillMd("foreign-folder", "Kept by TerraScale.", "Foreign folder original.\n"))
  mkdirSync(join(ownAHome, ".claude/skills/.trash"), { recursive: true })
  writeFileSync(join(ownAHome, ".claude/skills/.trash/junk.txt"), "trash")
  mkdirSync(join(ownAHome, ".claude/skills/synced"), { recursive: true })
  writeFileSync(join(ownAHome, ".claude/skills/synced/marker.txt"), "not a skill")
  symlinkSync("../../.agents/skills/foreign-folder", join(ownAHome, ".claude/skills/foreign-folder"))
  symlinkSync(extTarget, join(ownAHome, ".claude/skills/foreign-link"))
  mkdirSync(join(ownAHome, ".codex/skills/codex-only"), { recursive: true })
  writeFileSync(join(ownAHome, ".codex/skills/codex-only/SKILL.md"), makeSkillMd("codex-only", "Only in codex.", "Codex original.\n"))
  writeFileSync(
    join(ownAHome, ".agents/.skill-lock.json"),
    JSON.stringify({
      skills: {
        "foreign-folder": { source: "TerraScale/workspace" },
        "foreign-link": { source: "TerraScale/workspace" },
        "lock-only-skill": { source: "TerraScale/workspace" },
      },
    }, null, 2),
  )

  // Server-only skill differing between own-a and own-b
  mkdirSync(join(ownAHome, ".agents/skills/diff-skill"), { recursive: true })
  writeFileSync(join(ownAHome, ".agents/skills/diff-skill/SKILL.md"), makeSkillMd("diff-skill", "Diff test.", "Version A.\n"))
  mkdirSync(join(ownBHome, ".agents/skills/diff-skill"), { recursive: true })
  writeFileSync(join(ownBHome, ".agents/skills/diff-skill/SKILL.md"), makeSkillMd("diff-skill", "Diff test.", "Version B.\n"))

  // Also push skills matching foreign names into Git and accept them later to prove Ichor NEVER touches foreign skills!
  pushCommit(dir => {
    for (const nm of ["foreign-folder", "foreign-link", "lock-only-skill", "codex-only"]) {
      mkdirSync(join(dir, `skills/${nm}`), { recursive: true })
      writeFileSync(join(dir, `skills/${nm}/SKILL.md`), makeSkillMd(nm, `Library attempt for ${nm}.`, "ICHOR SHOULD NEVER WRITE THIS.\n"))
    }
  }, "Add colliding library skills", "the owner")

  const foreignTrackedPaths = [
    ".agents/skills/foreign-folder",
    ".agents/.skill-lock.json",
    ".claude/skills/foreign-folder",
    ".claude/skills/foreign-link",
    ".claude/skills/.trash",
    ".claude/skills/synced",
    ".codex/skills/codex-only",
  ]
  const foreignBefore = treeHashListing(ownAHome, foreignTrackedPaths)
  const extTargetBefore = treeHashListing(root, ["ext-skill-target"])

  // Before home is configured: bring() does nothing, view() is off.
  need(skillsMod.view().state === "off", "Expected view state off before home URL is set.")
  await skillsMod.bring(store.get("server", "own-a")!)

  // Configure home folder and refresh.
  store.save("settings", { id: "main", rent: { ...rentDefaults }, home: bareRepo })
  homeMod.onAddressChange()
  await homeMod.refresh()

  if (immediate) {
    await immediateDistribution()
    break suite
  }

  // Scenario 1: Waiting skill goes nowhere; bad skill is marked bad and never accepted; wrong hash refused.
  const lib0 = homeMod.library()
  need(lib0.skills.get("broken-link-skill")?.bad?.includes("link"), `Expected bad reason for symlink skill: ${JSON.stringify(lib0.skills.get("broken-link-skill"))}`)
  need(lib0.skills.get("broken-link-skill")?.files.length === 0, "Bad skill must never expose partial files.")
  need(skillsMod.waiting() === 5, `Expected 5 waiting skills (show-finished-work + 4 colliding), got ${skillsMod.waiting()}.`)

  await Promise.all([
    skillsMod.bring(store.get("server", "own-a")!),
    skillsMod.bring(store.get("server", "own-b")!),
    skillsMod.bring(store.get("server", "rented-awake")!),
  ])
  need(!existsSync(join(ownAHome, ".agents/skills/show-finished-work")), "Waiting skill must go nowhere.")
  need(!existsSync(join(ownBHome, ".agents/skills/show-finished-work")), "Waiting skill must go nowhere on own-b.")
  need(!existsSync(join(rentedAwakeHome, ".agents/skills/show-finished-work")), "Waiting skill must go nowhere on rented.")

  // Wrong hash is refused.
  const wrongRes = skillsMod.accept("show-finished-work", "0".repeat(64))
  need(!wrongRes.ok, "Wrong hash must not be accepted.")
  const badRes = skillsMod.accept("broken-link-skill", "0".repeat(64))
  need(!badRes.ok, "Bad skill must not be accepted.")

  // Scenario 2: Accept colliding foreign skills + show-finished-work (own-only default); verify foreign byte-for-byte & places!
  const showText = skillsMod.text("show-finished-work")
  need(showText && showText.files.length === 1 && showText.files[0]!.path === "SKILL.md", `Unexpected text(): ${JSON.stringify(showText)}`)
  need(skillsMod.accept("show-finished-work", showText.hash).ok, "Accepting show-finished-work with exact hash must succeed.")

  for (const nm of ["foreign-folder", "foreign-link", "lock-only-skill", "codex-only"]) {
    const t = skillsMod.text(nm)
    need(t, `Missing text for ${nm}`)
    need(skillsMod.accept(nm, t.hash).ok, `Accepting ${nm} failed`)
  }

  await Promise.all([
    skillsMod.bring(store.get("server", "own-a")!),
    skillsMod.bring(store.get("server", "own-b")!),
    skillsMod.bring(store.get("server", "rented-awake")!),
  ])

  // Verify show-finished-work arrived in ALL places on own-a and own-b, and NEVER on rented-awake!
  for (const h of [ownAHome, ownBHome]) {
    need(existsSync(join(h, ".agents/skills/show-finished-work/SKILL.md")), "Missing canonical folder.")
    need(readlinkSync(join(h, ".claude/skills/show-finished-work")) === "../../.agents/skills/show-finished-work", "Wrong .claude symlink.")
    need(readlinkSync(join(h, ".gemini/config/skills/show-finished-work")) === "../../../.agents/skills/show-finished-work", "Wrong .gemini/config symlink.")
    const man = JSON.parse(readFileSync(join(h, ".ichor/skills.json"), "utf8"))
    need(man.skills["show-finished-work"]?.hash === showText.hash, "Manifest missing show-finished-work hash.")
  }
  need(!existsSync(join(rentedAwakeHome, ".agents/skills/show-finished-work")), "own-only skill must NEVER reach rented machine.")
  need(!rentedCalls.includes("inst-asleep"), "Sleeping rented machine must NEVER be called.")

  // Verify second bring() changes nothing on disk (same inode & mtimeNs on SKILL.md and skills.json).
  const stSkillBefore = statSync(join(ownAHome, ".agents/skills/show-finished-work/SKILL.md"))
  const stManBefore = statSync(join(ownAHome, ".ichor/skills.json"))
  await Bun.sleep(20)
  await skillsMod.bring(store.get("server", "own-a")!)
  const stSkillAfter = statSync(join(ownAHome, ".agents/skills/show-finished-work/SKILL.md"))
  const stManAfter = statSync(join(ownAHome, ".ichor/skills.json"))
  need(stSkillBefore.ino === stSkillAfter.ino && stSkillBefore.mtimeMs === stSkillAfter.mtimeMs, "Second bring must not rewrite SKILL.md.")
  need(stManBefore.ino === stManAfter.ino && stManBefore.mtimeMs === stManAfter.mtimeMs, "Second bring must not rewrite skills.json.")

  // Verify foreign folder, foreign link, lock-only name, codex-only, .trash, and synced stayed byte-for-byte identical!
  const foreignAfter = treeHashListing(ownAHome, foreignTrackedPaths)
  need(foreignBefore === foreignAfter, `Foreign skills changed!\nBEFORE:\n${foreignBefore}\nAFTER:\n${foreignAfter}`)
  need(extTargetBefore === treeHashListing(root, ["ext-skill-target"]), "External symlink target changed!")
  need(!existsSync(join(ownAHome, ".agents/skills/lock-only-skill")), "Name only in .skill-lock.json must never be created.")
  need(!existsSync(join(ownAHome, ".agents/skills/codex-only")), "Name existing in ~/.codex/skills must never be created.")

  // Verify view() shows `by: "TerraScale/workspace"`, ignores `.trash`/`synced`, shows `not-allowed` on rented, and `diff-skill` as different!
  await skillsMod.look()
  const v1 = skillsMod.view()
  need(!v1.skills.some(s => s.name === ".trash" || s.name === "synced"), "Hidden entries and non-SKILL.md folders must be ignored.")
  for (const nm of ["foreign-folder", "foreign-link", "lock-only-skill"]) {
    const row = v1.skills.find(s => s.name === nm)
    const onA = row?.on.find(o => o.server === "own-a")
    need(onA && !onA.ours && onA.by === "TerraScale/workspace", `Expected ${nm} on own-a to show by TerraScale/workspace: ${JSON.stringify(onA)}`)
  }
  const showOnRented = v1.skills.find(s => s.name === "show-finished-work")?.on.find(o => o.server === "rented-awake")
  need(showOnRented?.state === "not-allowed", `Expected not-allowed on rented-awake, got ${JSON.stringify(showOnRented)}`)
  const diffRow = v1.skills.find(s => s.name === "diff-skill")
  need(
    diffRow?.on.find(o => o.server === "own-a")?.state === "different" &&
      diffRow?.on.find(o => o.server === "own-b")?.state === "different",
    `Two differing files must show as different: ${JSON.stringify(diffRow)}`,
  )

  // Scenario 3: Changing `to` from own -> rented -> own installs on rented-awake then removes it!
  need(skillsMod.where("show-finished-work", "rented").ok, "where -> rented failed")
  await skillsMod.bring(store.get("server", "rented-awake")!)
  need(existsSync(join(rentedAwakeHome, ".agents/skills/show-finished-work/SKILL.md")), "Rented skill should arrive on awake rented machine.")
  need(skillsMod.where("show-finished-work", "own").ok, "where -> own failed")
  await skillsMod.bring(store.get("server", "rented-awake")!)
  need(!existsSync(join(rentedAwakeHome, ".agents/skills/show-finished-work")), "Changing to own must remove skill from rented machine.")
  need(!existsSync(join(rentedAwakeHome, ".claude/skills/show-finished-work")), "Rented symlink must be removed too.")

  // Scenario 4: Changed accepted skill waits again and servers keep old version; executable bit + binary file arrive!
  const binBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02, 0xff, 0xfe, 0x00, 0x42])
  const scriptText = "#!/usr/bin/env bash\necho ok\n"
  pushCommit(dir => {
    writeFileSync(join(dir, "skills/show-finished-work/SKILL.md"), makeSkillMd("show-finished-work", "Show finished work v2.", "Always show proof v2.\n"))
    mkdirSync(join(dir, "skills/show-finished-work/scripts"), { recursive: true })
    writeFileSync(join(dir, "skills/show-finished-work/scripts/run.sh"), scriptText)
    chmodSync(join(dir, "skills/show-finished-work/scripts/run.sh"), 0o755)
    writeFileSync(join(dir, "skills/show-finished-work/icon.bin"), binBytes)
  }, "Update show-finished-work with exec script and binary", "the owner")
  await homeMod.refresh()

  const vWaiting = skillsMod.view()
  const showRow = vWaiting.skills.find(s => s.name === "show-finished-work")
  need(showRow?.accepted === true && showRow.waiting?.changed === true, `Changed skill must wait again: ${JSON.stringify(showRow)}`)
  const diffText = skillsMod.text("show-finished-work")
  need(
    diffText?.files.some(f => f.path === "SKILL.md" && f.text.includes("v2") && f.was?.includes("Always show proof.\n")) &&
      diffText.files.some(f => f.path === "icon.bin" && f.binary === true),
    `Expected text() to show new/was text and binary flag: ${JSON.stringify(diffText)}`,
  )
  // Servers MUST keep the old version while v2 waits!
  await skillsMod.bring(store.get("server", "own-a")!)
  need(!readFileSync(join(ownAHome, ".agents/skills/show-finished-work/SKILL.md"), "utf8").includes("v2"), "Waiting change must not overwrite old accepted version.")

  // Now accept v2 and bring -> verify executable bit and binary file arrive identically!
  need(skillsMod.accept("show-finished-work", showRow.waiting!.hash).ok, "Accepting v2 failed")
  await skillsMod.bring(store.get("server", "own-a")!)
  await skillsMod.bring(store.get("server", "own-b")!)
  const arrivedScript = join(ownAHome, ".agents/skills/show-finished-work/scripts/run.sh")
  const arrivedBin = join(ownAHome, ".agents/skills/show-finished-work/icon.bin")
  need(readFileSync(arrivedScript, "utf8") === scriptText, "Script content mismatch.")
  need((statSync(arrivedScript).mode & 0o111) !== 0, "Executable bit must be preserved on run.sh.")
  need(Buffer.compare(readFileSync(arrivedBin), Buffer.from(binBytes)) === 0, "Binary file must arrive byte-for-byte.")

  // Scenario 5: ownerSaved() auto-accepts ONLY exact SKILL.md with unchanged extra files.
  const exactV3 = makeSkillMd("show-finished-work", "Show finished work v3.", "Owner saved v3.\n")
  const saveV3 = await homeMod.save([{ op: "write", path: "skills/show-finished-work/SKILL.md", text: exactV3 }], "Owner edits SKILL.md", "the owner")
  need(saveV3.ok && saveV3.pushed, "home.save failed")
  const autoAccepted = skillsMod.ownerSaved([{ op: "write", path: "skills/show-finished-work/SKILL.md", text: exactV3 }])
  need(autoAccepted.includes("show-finished-work"), `ownerSaved should auto-accept exact owner write: ${JSON.stringify(autoAccepted)}`)
  need(!skillsMod.view().skills.find(s => s.name === "show-finished-work")?.waiting, "Auto-accepted skill must not be waiting.")

  // If another file was added concurrently, ownerSaved must NOT auto-accept!
  const exactV4 = makeSkillMd("show-finished-work", "Show finished work v4.", "Owner saved v4.\n")
  pushCommit(dir => {
    writeFileSync(join(dir, "skills/show-finished-work/SKILL.md"), exactV4)
    writeFileSync(join(dir, "skills/show-finished-work/scripts/sneaky.sh"), "echo sneaky\n")
  }, "Concurrent extra file", "somebody")
  await homeMod.refresh()
  const notAuto = skillsMod.ownerSaved({ "skills/show-finished-work/SKILL.md": exactV4 })
  need(notAuto.length === 0, "ownerSaved must refuse auto-accept when another file was added.")
  need(skillsMod.view().skills.find(s => s.name === "show-finished-work")?.waiting?.changed === true, "Skill with sneaky extra file must stay waiting.")

  // Scenario 6: A skill of Ichor that somebody changed on own-b is left alone; removal takes away ONLY unchanged (own-a)!
  await skillsMod.bring(store.get("server", "own-a")!)
  await skillsMod.bring(store.get("server", "own-b")!)
  writeFileSync(join(ownBHome, ".agents/skills/show-finished-work/SKILL.md"), "EDITED BY SOMEONE ON OWN-B\n")
  await skillsMod.look()
  const tamperedOnB = skillsMod.view().skills.find(s => s.name === "show-finished-work")?.on.find(o => o.server === "own-b")
  need(tamperedOnB && !tamperedOnB.ours && tamperedOnB.state === "different", `Tampered skill must become foreign/different: ${JSON.stringify(tamperedOnB)}`)

  // Remove show-finished-work from the library -> removed from own-a (unchanged), LEFT ALONE on own-b (modified)!
  pushCommit(dir => {
    rmSync(join(dir, "skills/show-finished-work"), { recursive: true, force: true })
  }, "Remove show-finished-work", "the owner")
  await homeMod.refresh()
  await skillsMod.bring(store.get("server", "own-a")!)
  await skillsMod.bring(store.get("server", "own-b")!)
  need(!existsSync(join(ownAHome, ".agents/skills/show-finished-work")), "Unchanged skill must be removed from own-a.")
  need(!existsSync(join(ownAHome, ".claude/skills/show-finished-work")), "Unchanged .claude link must be removed from own-a.")
  need(!existsSync(join(ownAHome, ".gemini/config/skills/show-finished-work")), "Unchanged .gemini/config link must be removed from own-a.")
  need(readFileSync(join(ownBHome, ".agents/skills/show-finished-work/SKILL.md"), "utf8") === "EDITED BY SOMEONE ON OWN-B\n", "Modified Ichor skill on own-b must stay untouched!")
  need(existsSync(join(ownBHome, ".claude/skills/show-finished-work")), "Modified Ichor skill symlink on own-b must stay untouched!")

  // Scenario 7: A folder that appears DURING the install (in .agents/skills, .claude/skills, OR .gemini/config/skills) survives untouched!
  pushCommit(dir => {
    for (const nm of ["race-skill", "race-claude", "race-gemini"]) {
      mkdirSync(join(dir, `skills/${nm}`), { recursive: true })
      writeFileSync(join(dir, `skills/${nm}/SKILL.md`), makeSkillMd(nm, "Race test skill.", "FROM ICHOR\n"))
    }
  }, "Add race test skills", "the owner")
  await homeMod.refresh()

  // 7a) Folder appears in ~/.agents/skills/race-skill mid-install.
  need(skillsMod.accept("race-skill", skillsMod.text("race-skill")!.hash).ok, "Accept race-skill failed")
  writeFileSync(join(serversRoot, "own-a.race"), ".agents/skills:race-skill")
  await skillsMod.bring(store.get("server", "own-a")!)
  need(
    readFileSync(join(ownAHome, ".agents/skills/race-skill/SKILL.md"), "utf8").includes("FOREIGN SURVIVOR"),
    "Folder that appeared in .agents/skills during install must survive untouched!",
  )
  need(!existsSync(join(ownAHome, ".claude/skills/race-skill")), "Aborted .agents race install must not leave .claude symlink.")
  need(!existsSync(join(ownAHome, ".gemini/config/skills/race-skill")), "Aborted .agents race install must not leave .gemini/config symlink.")
  need(!JSON.parse(readFileSync(join(ownAHome, ".ichor/skills.json"), "utf8")).skills["race-skill"], "Manifest must not claim .agents race folder.")

  // 7b) Folder appears in ~/.claude/skills/race-claude mid-install (ln -s -T must NOT create link inside it!).
  need(skillsMod.accept("race-claude", skillsMod.text("race-claude")!.hash).ok, "Accept race-claude failed")
  writeFileSync(join(serversRoot, "own-a.race"), ".claude/skills:race-claude")
  await skillsMod.bring(store.get("server", "own-a")!)
  need(
    readFileSync(join(ownAHome, ".claude/skills/race-claude/SKILL.md"), "utf8").includes("FOREIGN SURVIVOR"),
    "Folder that appeared in .claude/skills during install must survive untouched!",
  )
  need(
    JSON.stringify(readdirSync(join(ownAHome, ".claude/skills/race-claude"))) === JSON.stringify(["SKILL.md"]),
    `ln must not write inside .claude/skills/race-claude: ${JSON.stringify(readdirSync(join(ownAHome, ".claude/skills/race-claude")))}`,
  )
  need(!existsSync(join(ownAHome, ".agents/skills/race-claude")), "Aborted .claude race install must roll back .agents/skills/race-claude.")
  need(!existsSync(join(ownAHome, ".gemini/config/skills/race-claude")), "Aborted .claude race install must not leave .gemini/config symlink.")
  need(!JSON.parse(readFileSync(join(ownAHome, ".ichor/skills.json"), "utf8")).skills["race-claude"], "Manifest must not claim .claude race folder.")

  // 7c) Folder appears in ~/.gemini/config/skills/race-gemini mid-install (ln -s -T must NOT create link inside it!).
  need(skillsMod.accept("race-gemini", skillsMod.text("race-gemini")!.hash).ok, "Accept race-gemini failed")
  writeFileSync(join(serversRoot, "own-a.race"), ".gemini/config/skills:race-gemini")
  await skillsMod.bring(store.get("server", "own-a")!)
  need(
    readFileSync(join(ownAHome, ".gemini/config/skills/race-gemini/SKILL.md"), "utf8").includes("FOREIGN SURVIVOR"),
    "Folder that appeared in .gemini/config/skills during install must survive untouched!",
  )
  need(
    JSON.stringify(readdirSync(join(ownAHome, ".gemini/config/skills/race-gemini"))) === JSON.stringify(["SKILL.md"]),
    `ln must not write inside .gemini/config/skills/race-gemini: ${JSON.stringify(readdirSync(join(ownAHome, ".gemini/config/skills/race-gemini")))}`,
  )
  need(!existsSync(join(ownAHome, ".agents/skills/race-gemini")), "Aborted .gemini/config race install must roll back .agents/skills/race-gemini.")
  need(!existsSync(join(ownAHome, ".claude/skills/race-gemini")), "Aborted .gemini/config race install must roll back .claude/skills/race-gemini.")
  need(!JSON.parse(readFileSync(join(ownAHome, ".ichor/skills.json"), "utf8")).skills["race-gemini"], "Manifest must not claim .gemini/config race folder.")

  // Scenario 8: A cut install (truncated transfer AND SIGKILL mid-tar) leaves NO half skill!
  pushCommit(dir => {
    mkdirSync(join(dir, "skills/cut-skill"), { recursive: true })
    writeFileSync(join(dir, "skills/cut-skill/SKILL.md"), makeSkillMd("cut-skill", "Cut test v1.", "V1 COMPLETE\n"))
  }, "Add cut-skill v1", "the owner")
  await homeMod.refresh()
  const cutHash1 = skillsMod.text("cut-skill")!.hash
  need(skillsMod.accept("cut-skill", cutHash1).ok, "Accept cut-skill v1 failed")

  // 8a) Truncated stdin on fresh install -> throws, leaves no target dir.
  writeFileSync(join(serversRoot, "own-b.cut"), "1")
  let cutThrew = false
  try { await skillsMod.bring(store.get("server", "own-b")!) } catch { cutThrew = true }
  need(cutThrew, "Truncated install must throw.")
  need(!existsSync(join(ownBHome, ".agents/skills/cut-skill")), "Truncated fresh install must leave no half skill.")

  // 8b) SIGKILL mid-tar on fresh install -> throws, leaves no target dir (only hidden .ichor-tmp.* cleaned on next run).
  writeFileSync(join(serversRoot, "own-b.kill_tar"), "1")
  let killThrew = false
  try { await skillsMod.bring(store.get("server", "own-b")!) } catch { killThrew = true }
  need(killThrew, "Killed tar install must throw.")
  need(!existsSync(join(ownBHome, ".agents/skills/cut-skill")), "Killed fresh install must leave no half skill.")

  // Install v1 cleanly on own-b, then push v2 and kill mid-tar -> v1 MUST remain intact!
  await skillsMod.bring(store.get("server", "own-b")!)
  need(readFileSync(join(ownBHome, ".agents/skills/cut-skill/SKILL.md"), "utf8").includes("V1 COMPLETE"), "v1 should be installed cleanly.")
  need(!readdirSync(join(ownBHome, ".agents/skills")).some(f => f.startsWith(".ichor-tmp.")), "Stale .ichor-tmp.* must be cleaned up on next run.")

  pushCommit(dir => {
    writeFileSync(join(dir, "skills/cut-skill/SKILL.md"), makeSkillMd("cut-skill", "Cut test v2.", "V2 COMPLETE\n"))
  }, "Update cut-skill v2", "the owner")
  await homeMod.refresh()
  const cutHash2 = skillsMod.text("cut-skill")!.hash
  need(skillsMod.accept("cut-skill", cutHash2).ok, "Accept cut-skill v2 failed")
  writeFileSync(join(serversRoot, "own-b.kill_tar"), "1")
  let killUpdThrew = false
  try { await skillsMod.bring(store.get("server", "own-b")!) } catch { killUpdThrew = true }
  need(killUpdThrew, "Killed update must throw.")
  need(readFileSync(join(ownBHome, ".agents/skills/cut-skill/SKILL.md"), "utf8").includes("V1 COMPLETE"), "Killed update must leave v1 intact.")

  // 8c) Fallback swap (no mv --exchange): SIGKILL right between moving old aside and moving new in!
  // Next bring() must recover old from .ichor-swap.* (never delete it) and complete the update cleanly.
  writeFileSync(join(serversRoot, "own-b.kill_swap"), "1")
  let killSwapThrew = false
  try { await skillsMod.bring(store.get("server", "own-b")!) } catch { killSwapThrew = true }
  need(killSwapThrew, "Killed mid-swap update must throw.")
  const swapDirs = readdirSync(join(ownBHome, ".agents/skills")).filter(f => f.startsWith(".ichor-swap.cut-skill."))
  need(swapDirs.length === 1 && existsSync(join(ownBHome, ".agents/skills", swapDirs[0]!, "old/SKILL.md")), `Expected preserved .ichor-swap.cut-skill.*/old, found: ${JSON.stringify(swapDirs)}`)
  await skillsMod.bring(store.get("server", "own-b")!)
  need(readFileSync(join(ownBHome, ".agents/skills/cut-skill/SKILL.md"), "utf8").includes("V2 COMPLETE"), "Recovery after mid-swap kill must leave v2 complete (not neither old nor new)!")
  const manAfterSwap = JSON.parse(readFileSync(join(ownBHome, ".ichor/skills.json"), "utf8"))
  need(manAfterSwap.skills["cut-skill"]?.hash === cutHash2, `Manifest must have cut-skill v2 after recovery: ${JSON.stringify(manAfterSwap.skills["cut-skill"])}`)
  need(!readdirSync(join(ownBHome, ".agents/skills")).some(f => f.startsWith(".ichor-swap.")), "Recovery must clean up .ichor-swap.* once target is in place.")

  // 8d) Update via mv --exchange -T on a host that supports it (single-syscall atomic swap to v3).
  pushCommit(dir => {
    writeFileSync(join(dir, "skills/cut-skill/SKILL.md"), makeSkillMd("cut-skill", "Cut test v3.", "V3 COMPLETE\n"))
  }, "Update cut-skill v3", "the owner")
  await homeMod.refresh()
  const cutHash3 = skillsMod.text("cut-skill")!.hash
  need(skillsMod.accept("cut-skill", cutHash3).ok, "Accept cut-skill v3 failed")
  await skillsMod.bring(store.get("server", "own-b")!)
  need(readFileSync(join(ownBHome, ".agents/skills/cut-skill/SKILL.md"), "utf8").includes("V3 COMPLETE"), "Atomic exchange update to v3 failed.")

  // Scenario 8e: SIGKILL after the folder is moved in, before the links and the list -> the next bring() repairs it.
  const tornNames = ["torn-first", "torn-second", "torn-edited"]
  pushCommit(dir => {
    for (const nm of tornNames) {
      mkdirSync(join(dir, `skills/${nm}`), { recursive: true })
      writeFileSync(join(dir, `skills/${nm}/SKILL.md`), makeSkillMd(nm, "Torn install test.", "WHOLE\n"))
    }
  }, "Add torn install skills", "the owner")
  await homeMod.refresh()

  const isThere = (path: string) => {
    try { lstatSync(path); return true } catch { return false }
  }
  const intentFile = join(ownBHome, ".ichor/skills.unfinished")
  const listed = (nm: string) => JSON.parse(readFileSync(join(ownBHome, ".ichor/skills.json"), "utf8")).skills[nm]
  // Accepts one skill and cuts its install at the Nth `ln`, so that exactly N-1 links are made.
  const tearInstall = async (nm: string, atLn: number) => {
    const hash = skillsMod.text(nm)!.hash
    need(skillsMod.accept(nm, hash).ok, `Accept ${nm} failed`)
    writeFileSync(join(serversRoot, "own-b.kill_ln"), String(atLn))
    let threw = false
    try { await skillsMod.bring(store.get("server", "own-b")!) } catch { threw = true }
    need(threw, `Install of ${nm} killed at ln ${atLn} must throw.`)
    need(existsSync(join(ownBHome, ".agents/skills", nm, "SKILL.md")), `${nm}: the folder must have been moved in before the kill.`)
    need(isThere(join(ownBHome, ".claude/skills", nm)) === (atLn > 1), `${nm}: unexpected .claude link after the kill.`)
    need(!isThere(join(ownBHome, ".gemini/config/skills", nm)) && !listed(nm), `${nm}: the kill must come before the list is written.`)
    return hash
  }

  for (const [nm, atLn] of [["torn-first", 1], ["torn-second", 2]] as const) {
    const hash = await tearInstall(nm, atLn)
    await skillsMod.bring(store.get("server", "own-b")!)
    need(readFileSync(join(ownBHome, ".agents/skills", nm, "SKILL.md"), "utf8").includes("WHOLE"), `${nm}: folder missing after repair.`)
    need(
      isThere(join(ownBHome, ".claude/skills", nm)) && readlinkSync(join(ownBHome, ".claude/skills", nm)) === `../../.agents/skills/${nm}`,
      `${nm}: .claude link missing after repair.`,
    )
    need(
      isThere(join(ownBHome, ".gemini/config/skills", nm)) && readlinkSync(join(ownBHome, ".gemini/config/skills", nm)) === `../../../.agents/skills/${nm}`,
      `${nm}: .gemini/config link missing after repair.`,
    )
    need(listed(nm)?.hash === hash, `${nm}: not in the list after repair.`)
    need(!existsSync(intentFile), `${nm}: skills.unfinished must be gone after repair.`)
  }

  // Edited after the cut: it is somebody's now, so it stays byte for byte, gets no links and is not claimed.
  await tearInstall("torn-edited", 1)
  const editedPath = join(ownBHome, ".agents/skills/torn-edited/SKILL.md")
  const editedText = "EDITED AFTER THE CUT\n"
  writeFileSync(editedPath, editedText)
  await skillsMod.bring(store.get("server", "own-b")!)
  need(existsSync(editedPath) && readFileSync(editedPath, "utf8") === editedText, "An edited unfinished install must stay untouched.")
  need(!isThere(join(ownBHome, ".claude/skills/torn-edited")), "An edited unfinished install must get no .claude link.")
  need(!isThere(join(ownBHome, ".gemini/config/skills/torn-edited")), "An edited unfinished install must get no .gemini/config link.")
  need(!listed("torn-edited"), "An edited unfinished install must not be claimed in the list.")
  need(!existsSync(intentFile), "skills.unfinished must be gone after an edited install was left alone.")

  // Scenario 9: `take()` — secret refused & never logged/stored; too large / non-plain / too many refused; >20 files succeeds!
  const fakeKey = ["sk", "live", "TakeSkillSecretValue12345678"].join("_")
  mkdirSync(join(ownAHome, ".agents/skills/secret-skill"), { recursive: true })
  writeFileSync(join(ownAHome, ".agents/skills/secret-skill/SKILL.md"), makeSkillMd("secret-skill", "Contains a secret.", `token=${fakeKey}\n`))

  mkdirSync(join(ownAHome, ".agents/skills/huge-skill"), { recursive: true })
  writeFileSync(join(ownAHome, ".agents/skills/huge-skill/SKILL.md"), makeSkillMd("huge-skill", "Too big."))
  writeFileSync(join(ownAHome, ".agents/skills/huge-skill/big.dat"), "x".repeat(101 * 1024))

  mkdirSync(join(ownAHome, ".agents/skills/symlink-inside"), { recursive: true })
  writeFileSync(join(ownAHome, ".agents/skills/symlink-inside/SKILL.md"), makeSkillMd("symlink-inside", "Has inner link."))
  symlinkSync("/etc/hosts", join(ownAHome, ".agents/skills/symlink-inside/inner.lnk"))

  // A valid multi-file skill with 25 files (>20!) and an executable helper script.
  mkdirSync(join(ownAHome, ".agents/skills/big-bundle/refs"), { recursive: true })
  writeFileSync(join(ownAHome, ".agents/skills/big-bundle/SKILL.md"), makeSkillMd("big-bundle", "Bundle with 25 files.", "Use the 25 files.\n"))
  writeFileSync(join(ownAHome, ".agents/skills/big-bundle/run.sh"), "#!/usr/bin/env bash\necho bundle\n")
  chmodSync(join(ownAHome, ".agents/skills/big-bundle/run.sh"), 0o755)
  for (let i = 1; i <= 23; i++) {
    writeFileSync(join(ownAHome, `.agents/skills/big-bundle/refs/part-${String(i).padStart(2, "0")}.txt`), `part ${i}\n`)
  }

  await skillsMod.look()
  const vTake = skillsMod.view()
  const secretHash = vTake.skills.find(s => s.name === "secret-skill")?.on.find(o => o.server === "own-a")?.hash!
  const hugeHash = vTake.skills.find(s => s.name === "huge-skill")?.on.find(o => o.server === "own-a")?.hash!
  const symHash = vTake.skills.find(s => s.name === "symlink-inside")?.on.find(o => o.server === "own-a")?.hash!
  const bundleHash = vTake.skills.find(s => s.name === "big-bundle")?.on.find(o => o.server === "own-a")?.hash!
  need(secretHash && hugeHash && symHash && bundleHash, "Missing hashes from full scan before take.")

  const origErr = console.error
  const origLog = console.log
  const capturedLogs: string[] = []
  console.error = (...a: unknown[]) => { capturedLogs.push(a.map(String).join(" ")) }
  console.log = (...a: unknown[]) => { capturedLogs.push(a.map(String).join(" ")) }
  let rSecret: { ok: true } | { ok: false; error: string }
  try {
    rSecret = await skillsMod.take("secret-skill", "own-a", secretHash)
  } finally {
    console.error = origErr
    console.log = origLog
  }
  need(!rSecret.ok && /key|secret/i.test(rSecret.error) && !rSecret.error.includes(fakeKey), `Secret take must refuse without repeating secret: ${JSON.stringify(rSecret)}`)
  need(!capturedLogs.join("\n").includes(fakeKey), "Refused secret must never appear in logs.")
  for (const ns of ["skills_accepted", "home_pending"]) {
    need(!JSON.stringify(privateTable(ns).all()).includes(fakeKey), `Refused secret leaked into private table ${ns}.`)
  }
  const diskDbs = readdirSync(ichorHomeDir).filter(f => /\.db(-wal|-shm)?$/.test(f))
  need(diskDbs.length === 0, `Unexpected SQLite files in ICHOR_HOME: ${diskDbs.join(", ")}`)

  const rHuge = await skillsMod.take("huge-skill", "own-a", hugeHash)
  need(!rHuge.ok && /100 KB/i.test(rHuge.error), `Too-large skill must be refused: ${JSON.stringify(rHuge)}`)

  const rSym = await skillsMod.take("symlink-inside", "own-a", symHash)
  need(!rSym.ok && /plain file/i.test(rSym.error), `Non-plain file inside skill must be refused: ${JSON.stringify(rSym)}`)

  const rBadName = await skillsMod.take("Bad_Name!", "own-a", bundleHash)
  need(!rBadName.ok, "Invalid skill name must be refused in take.")

  const rWrongHashTake = await skillsMod.take("big-bundle", "own-a", "f".repeat(64))
  need(!rWrongHashTake.ok, "Mismatched hash must be refused in take.")

  // Valid take of 25-file skill with exec bit!
  const rBundle = await skillsMod.take("big-bundle", "own-a", bundleHash)
  need(rBundle.ok, `Expected 25-file take to succeed: ${JSON.stringify(rBundle)}`)
  // God's validWritePath must STILL forbid extra skill files!
  need(!homeMod.validWritePath("skills/big-bundle/run.sh"), "validWritePath must stay restricted for God saves.")

  await skillsMod.bring(store.get("server", "own-a")!)
  await skillsMod.bring(store.get("server", "own-b")!)
  await skillsMod.look()
  const vAfterTake = skillsMod.view()
  const bundleRow = vAfterTake.skills.find(s => s.name === "big-bundle")
  need(bundleRow?.library && bundleRow.accepted && bundleRow.to === "own", `Taken skill must be accepted with to=own: ${JSON.stringify(bundleRow)}`)
  const bundleOnA = bundleRow.on.find(o => o.server === "own-a")
  const bundleOnB = bundleRow.on.find(o => o.server === "own-b")
  need(bundleOnA?.state === "same" && bundleOnA.ours === false, `On source server taken skill stays foreign and shows as same: ${JSON.stringify(bundleOnA)}`)
  need(bundleOnB?.state === "same" && bundleOnB.ours === true, `On own-b taken skill is ours and same: ${JSON.stringify(bundleOnB)}`)
  need((statSync(join(ownBHome, ".agents/skills/big-bundle/run.sh")).mode & 0o111) !== 0, "Exec bit must survive take -> library -> own-b.")

  // Scenario 10: Real timing push (<60 s), server that was away catches up, and slow server does not hold up others!
  // Add own-slow (with 3s delay per SSH call) and take own-b offline temporarily.
  writeFileSync(join(serversRoot, "own-slow.delay"), "3")
  store.save("server", { id: "own-slow", ssh: "own-slow", on: true })
  store.show("server", { id: "own-slow", ssh: "own-slow", on: true, load: okLoad() })
  writeFileSync(join(serversRoot, "own-b.offline"), "1")
  store.show("server", { id: "own-b", ssh: "own-b", on: true, load: { ...okLoad(), online: false, error: "offline" } })

  // Verify real homeTiming.syncMs (20s) is untouched.
  need(homeMod.homeTiming.syncMs >= 20_000 && homeMod.homeTiming.syncMs <= 30_000, `Expected real syncMs 20-30s, got ${homeMod.homeTiming.syncMs}`)
  loopDone = skillsMod.skillsLoop(loopAbort.signal)

  // Push a brand-new skill to the bare Git repo WITHOUT calling homeMod.refresh(), and wait with REAL timing!
  const pushStarted = Date.now()
  pushCommit(dir => {
    mkdirSync(join(dir, "skills/live-push"), { recursive: true })
    writeFileSync(join(dir, "skills/live-push/SKILL.md"), makeSkillMd("live-push", "Arrives via real polling.", "Real timing works.\n"))
  }, "External push of live-push", "the owner")

  await waitUntil("external push seen by library() with real timing", () => homeMod.library().skills.has("live-push"), 40_000, 250)
  const seenMs = Date.now() - pushStarted
  need(seenMs < 40_000, `Push took too long to be seen: ${seenMs}ms`)

  const liveHash = skillsMod.text("live-push")!.hash
  need(skillsMod.accept("live-push", liveHash).ok, "Accept live-push failed")

  // Wait for own-a to receive it (even while own-slow has a 3s delay!) and verify total push->server < 60s.
  await waitUntil(
    "live-push arrives in all places on own-a",
    () =>
      existsSync(join(ownAHome, ".agents/skills/live-push/SKILL.md")) &&
      existsSync(join(ownAHome, ".claude/skills/live-push")) &&
      existsSync(join(ownAHome, ".gemini/config/skills/live-push")),
    20_000,
    150,
  )
  const arrivedMs = Date.now() - pushStarted
  need(arrivedMs < 60_000, `Push -> own-a took ${arrivedMs}ms (must be < 60s)`)

  // Bring own-b back online -> must catch up automatically via skillsLoop()!
  rmSync(join(serversRoot, "own-b.offline"), { force: true })
  store.show("server", { id: "own-b", ssh: "own-b", on: true, load: okLoad() })
  await waitUntil(
    "own-b catches up after coming back online",
    () =>
      existsSync(join(ownBHome, ".agents/skills/live-push/SKILL.md")) &&
      existsSync(join(ownBHome, ".claude/skills/live-push")) &&
      existsSync(join(ownBHome, ".gemini/config/skills/live-push")),
    20_000,
    150,
  )

  // Final check: foreign skills STILL byte-for-byte identical after the entire run, and sleeping rented machine STILL never called!
  need(foreignBefore === treeHashListing(ownAHome, foreignTrackedPaths), "Foreign skills changed during skillsLoop!")
  need(!rentedCalls.includes("inst-asleep"), "Sleeping rented machine was called!")

  console.log(`skills test passed (real push->sync ${(arrivedMs / 1000).toFixed(1)}s, ${rentedCalls.length} awake rented execs, 0 asleep execs).`)
} finally {
  loopAbort.abort()
  if (loopDone) await loopDone.catch(() => {})
  a37Server.stop()
}

// Observe run() before it falls through to the real fixture transports. A gate can hold
// an already-built install payload while another acceptance changes the desired bytes.
async function immediateDistribution() {
  const { byAgent } = await import("../../src/servers.ts")
  const hosts = ["own-a", "own-b", "rented-awake"]
  const skill = "show-finished-work"
  const file = (id: string, name = skill) => join(serversRoot, id, ".agents/skills", name, "SKILL.md")
  const matches = (id: string, bytes: string, name = skill) => {
    try { return readFileSync(file(id, name)).equals(Buffer.from(bytes)) } catch { return false }
  }
  const calls: { id: string; at: number; install: boolean }[] = []
  let release!: () => void
  const gate = new Promise<void>(resolve => { release = resolve })
  let hold = false
  byAgent.run = async (server, _script, env, input) => {
    // homeGit uses the same transport to save pending revisions on an own server.
    if (env.URL === bareRepo) return undefined
    const install = input.endsWith("END\n")
    calls.push({ id: server.id, at: performance.now(), install })
    if (hold && server.id === "own-a" && install) await gate
    return undefined
  }

  const write = (name: string, revision: string) => ({
    op: "write" as const, path: `skills/${name}/SKILL.md`, text: makeSkillMd(name, `Revision ${revision}.`),
  })
  async function save(...ops: ReturnType<typeof write>[]) {
    const result = await homeMod.save(ops, "Update skills", "the owner")
    need(result.ok && result.pushed, "Fixture Git write failed")
  }
  function accept(name = skill, target: "own" | "rented" = "rented") {
    const hash = skillsMod.text(name)!.hash
    need(skillsMod.accept(name, hash, target).ok, `Accept ${name} ${hash}`)
    return hash
  }
  async function scanned(hash: string, ids = hosts, name = skill) {
    await waitUntil(`full scan of ${hash}`, () => {
      const row = skillsMod.view().skills.find(s => s.name === name)!
      return ids.every(id => row.on.some(o => o.server === id && o.ours && o.hash === hash))
    }, 15_000, 20)
  }

  let stop: AbortController
  let running: Promise<void> | undefined
  async function start(tickMs: number) {
    Object.assign(skillsMod.skillsTiming, { tickMs, quickMs: 600_000, fullMs: 600_000 })
    stop = new AbortController()
    const before = new Map(skillsMod.view().servers.map(s => [s.id, s.at]))
    await Bun.sleep(2)
    const phase = performance.now()
    running = skillsMod.skillsLoop(stop.signal)
    await waitUntil("startup scan on every eligible host", () => {
      const servers = skillsMod.view().servers
      return hosts.every(id => servers.some(s => s.id === id && s.online && s.at !== before.get(id)))
    }, 10_000, 10)
    return phase
  }
  async function abort() {
    stop.abort()
    await running
  }

  try {
    // Warm the homes once so all three measurements replace an existing installation.
    const initial = accept()
    await start(300_000)
    await scanned(initial)
    await abort()

    const tick = 5000
    const samples: { revision: number; id: string; dispatchMs: number; installedMs: number }[] = []
    for (const revision of [1, 2, 3]) {
      const op = write(skill, String(revision))
      await save(op)
      // Restart at a known tick boundary with the pending change already visible.
      const phase = await start(tick)
      await Bun.sleep(Math.max(0, 1000 - (performance.now() - phase)))
      calls.length = 0
      const hash = skillsMod.text(skill)!.hash
      const accepted = performance.now()
      need(skillsMod.accept(skill, hash, "rented").ok, `Accept revision ${revision}`)
      await Promise.all(hosts.map(async id => {
        await waitUntil(`revision ${revision} on ${id}`, () => matches(id, op.text), 20_000, 10)
        const installedMs = Math.round(performance.now() - accepted)
        const first = calls.find(c => c.id === id)!
        samples.push({ revision, id, dispatchMs: Math.round(first.at - accepted), installedMs })
      }))
      await scanned(hash)
      await abort()
    }
    const medians = hosts.map(id => {
      const rows = samples.filter(s => s.id === id)
      const median = (key: "dispatchMs" | "installedMs") => rows.map(r => r[key]).sort((a, b) => a - b)[1]!
      return { id, dispatchMs: median("dispatchMs"), installedMs: median("installedMs") }
    })
    console.log("Acceptance to first dispatch and exact installed bytes (ms)", JSON.stringify(samples))
    console.log("Medians by server (ms)", JSON.stringify(medians))
    need(samples.every(s => s.dispatchMs < tick / 2), "Acceptance waited for the next periodic tick")

    // No further periodic work can occur within these deadlines.
    await start(300_000)
    calls.length = 0
    const previous = write(skill, "3")
    need(!skillsMod.accept(skill, skillsMod.text(skill)!.hash).ok, "Duplicate accepted")
    const pending = write("pending-only", "pending")
    const next = write(skill, "held")
    await save(pending, next)
    need(!skillsMod.accept("pending-only", "0".repeat(64)).ok, "Wrong hash accepted")
    need(!skillsMod.ownerSaved({ [next.path]: previous.text }).length, "Mismatched save accepted")
    await Bun.sleep(250)
    need(!calls.length && hosts.every(id => matches(id, previous.text)), "Rejected or pending change triggered work")

    hold = true
    accept()
    await waitUntil("held install and independent delivery", () =>
      calls.some(c => c.id === "own-a" && c.install) && matches("own-b", next.text) && matches("rented-awake", next.text),
      10_000, 20)
    const intermediate = write(skill, "intermediate")
    await save(intermediate)
    accept()
    const latest = write(skill, "newest")
    await save(latest)
    const newest = accept()
    await scanned(newest, ["own-b", "rented-awake"])
    need(matches("own-a", previous.text), "Concurrent write bypassed the held install")
    need(calls.filter(c => c.id === "own-a").length === 2, "Parallel calls on held server")
    hold = false
    release()
    await scanned(newest)
    need(hosts.every(id => matches(id, latest.text)), "Follow-up missed the newest bytes")
    need(calls.filter(c => c.id === "own-a" && c.install).length === 2, "Expected one follow-up install")

    const local = makeSkillMd(skill, "Local edit.")
    writeFileSync(file("own-b"), local)
    const own = write(skill, "own")
    const extra = write("owner-extra", "batch")
    await save(own, extra)
    need(skillsMod.ownerSaved([own, extra]).length === 2, "Owner batch refused")
    await waitUntil("owner batch and own-only targeting", () =>
      matches("own-a", own.text) && matches("rented-awake", own.text) &&
      matches("own-a", extra.text, "owner-extra") && matches("own-b", extra.text, "owner-extra"), 10_000, 20)
    need(!existsSync(file("rented-awake", "owner-extra")), "Own-only batch skill on rental")
    need(skillsMod.where(skill, "own").ok, "Narrowing target failed")
    await waitUntil("remove former rented target", () => !existsSync(file("rented-awake")), 10_000, 20)

    const name = "from-server"
    const source = makeSkillMd(name, "Foreign source.")
    mkdirSync(join(ownAHome, ".agents/skills", name), { recursive: true })
    writeFileSync(file("own-a", name), source)
    const sourceHash = skillsMod.skillHash([{ path: "SKILL.md", data: Buffer.from(source) }])
    const taken = await skillsMod.take(name, "own-a", sourceHash)
    need(taken.ok, `Taking server skill failed: ${JSON.stringify(taken)}`)
    await waitUntil("taken bytes installed on peer", () => matches("own-b", source, name), 10_000, 20)
    const update = write(name, "replacement")
    await save(update)
    const replacement = accept(name, "own")
    await scanned(replacement, ["own-b"], name)
    need(matches("own-b", update.text, name), "New bytes missing on managed peer")

    // The wake has scheduled a serialized bring, but its callback has not run yet.
    const last = write("owner-extra", "queued")
    await save(last)
    calls.length = 0
    const queued = accept("owner-extra", "own")
    await Promise.resolve()
    store.show("server", { ...store.get("server", "own-b")!, on: false })
    await scanned(queued, ["own-a"], "owner-extra")
    need(!calls.some(c => c.id === "own-b") && matches("own-b", extra.text, "owner-extra"), "Called disabled server")
    need(matches("own-a", source, name), "Foreign source overwritten")
    need(matches("own-b", local), "Local edits overwritten")
    need(!existsSync(file("rented-awake", name)), "Taken skill reached rental")
    need(hosts.every(id => !existsSync(file(id, "pending-only"))), "Pending Git bytes distributed")
    need(!rentedCalls.includes("inst-asleep") && !existsSync(file("rented-asleep")), "Sleeping rental contacted")
    console.log("Immediate distribution passed with polling held back, 0 sleeping rental calls")
  } finally {
    release()
    if (running) await abort()
    byAgent.run = undefined
  }
}
