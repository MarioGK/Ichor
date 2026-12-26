// Exercise the public bring path across process restarts. Only the transport
// and the interruption points are simulated. Git, tar, links and renames are real.
import assert from "node:assert/strict"
import {
  lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, renameSync,
  rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs"
import { join } from "node:path"

const root = process.env.INTERRUPTION_ROOT ?? mkdtempSync("/tmp/ichor-interruption-")
const remote = join(root, "remote")
const bin = join(root, "bin")
const repo = join(root, "library.git")
const log = join(root, "wire")
const cut = join(root, "cut")
const text = (p: string) => readFileSync(p, "utf8")
const bytes = (name: string, v: number) => `---\nname: ${name}\ndescription: Version ${v}.\n---\nExact body ${v}.\n`

if (!process.env.INTERRUPTION_ROOT) {
  try {
    for (const dir of [remote, bin, join(root, "home"), join(root, "ichor")]) mkdirSync(dir)
    const gitConfig = "[user]\n name = Test\n email = test@localhost\n"
    for (const dir of [remote, join(root, "home")]) writeFileSync(join(dir, ".gitconfig"), gitConfig)
    writeFileSync(log, "")
    const shim = (name: string, body: string) =>
      writeFileSync(join(bin, name), "#!/usr/bin/env bash\nset -e\n" + body, { mode: 0o755 })
    shim("ssh", `
export HOME="${remote}"
cmd="\${!#}"
cmd="\${cmd/bash -lc/bash -c}"
input=$(mktemp "${root}/input.XXXXXX")
cat > "$input"
if [[ "$cmd" =~ head[[:space:]]-c[[:space:]]([0-9]+) ]]; then
  offset=$((BASH_REMATCH[1]+1))
  tail -c +"$offset" "$input" | awk '/^(INSTALL|REMOVE) / {print $1,$2,$3}; /^RECOVER / {print $1,$2,$3,$4}' >> "${log}"
  if [ "$(cat "${cut}" 2>/dev/null)" = truncate ] && tail -c +"$offset" "$input" | grep -q '^INSTALL '; then
    rm "${cut}"
    head -c -12 "$input" | bash -c "$cmd"
    exit 0
  fi
fi
exec bash -c "$cmd" < "$input"
`)
    shim("mv", `
[ "$1" != --exchange ] || exit 1
dest="\${!#}"
"${Bun.which("mv")!}" "$@"
if [ "$dest" = "$HOME/.agents/skills/subject" ]; then
  tail -n 1 "$dest/SKILL.md" >> "${root}/published"
fi
[ -f "${cut}" ] || exit 0
case "$(cat "${cut}"):$dest" in
  ready:*/.ichor/skills.unfinished) grep -q ' ready$' "$dest" || exit 0 ;;
  moved:*) [ "$(dirname "$dest")" = "$HOME/.agents/skills" ] || exit 0 ;;
  gap:*/.ichor-swap.*/old|manifest:*/.ichor/skills.json) ;;
  *) exit 0 ;;
esac
rm "${cut}"
kill -KILL "$PPID"
`)
    for (const phase of ["fresh", "restart"]) {
      const child = Bun.spawnSync([process.execPath, import.meta.path, phase], {
        env: {
          HOME: join(root, "home"), ICHOR_HOME: join(root, "ichor"), ICHOR_TEST: "1",
          T3CODE_HOME: join(root, "t3"), PATH: `${bin}:${process.env.PATH}`, INTERRUPTION_ROOT: root,
        },
        stdout: "inherit", stderr: "inherit",
      })
      assert.equal(child.exitCode, 0, phase)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
  process.exit(0)
}

const store = await import("../../src/store.ts")
const home = await import("../../src/home.ts")
const skills = await import("../../src/skills.ts")
const { defaults } = await import("../../src/elastic.ts")
const host = { id: "receiver", ssh: "receiver", on: true }
const fresh = process.argv[2] === "fresh"
if (fresh) {
  const work = join(root, "work")
  mkdirSync(join(work, "skills/other"), { recursive: true })
  writeFileSync(join(work, "skills/other/SKILL.md"), bytes("other", 1))
  for (const args of [["init", "-b", "main"], ["add", "."], ["commit", "-m", "Seed"], ["clone", "--bare", ".", repo]]) {
    const result = Bun.spawnSync(["git", ...args], { cwd: work })
    assert.equal(result.exitCode, 0, result.stderr.toString())
  }
}
// The fixture runs without TerraScale. Reload the exact accepted records, including
// their original commits, while leaving the receiver and library on disk.
const { privateTable } = await import("../../src/private-store.ts")
const accepted = privateTable("skills_accepted")
const savedState = join(root, "before-restart")
if (!fresh) {
  for (const [name, row] of JSON.parse(text(savedState)).accepted) accepted.set(name, row)
}
store.save("server", host)
store.save("settings", { id: "main", rent: { ...defaults }, home: repo })
store.show("server", { ...host, load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
home.onAddressChange()
await home.refresh()
const bring = () => skills.bring(store.get("server", host.id)!)
const dir = (name: string) => join(remote, ".agents/skills", name)
const file = (name: string) => join(dir(name), "SKILL.md")
const claude = (name: string) => join(remote, ".claude/skills", name)
const gemini = (name: string) => join(remote, ".gemini/config/skills", name)
const pending = join(remote, ".ichor/skills.unfinished")
const manifest = join(remote, ".ichor/skills.json")
const records = () => JSON.parse(text(manifest)).skills
const payloads = () => text(log).split("\n").filter(line => line.startsWith("INSTALL "))
const ino = (path: string) => statSync(path).ino
const absent = (path: string) => assert.equal(lstatSync(path, { throwIfNoEntry: false }), undefined, path)
const hash = (name: string, v: number) => skills.skillHash([{ path: "SKILL.md", data: Buffer.from(bytes(name, v)) }])

async function accept(name: string, v: number) {
  const saved = await home.save([{ op: "write", path: `skills/${name}/SKILL.md`, text: bytes(name, v) }], "Revision", "the owner")
  assert(saved.ok && saved.pushed, JSON.stringify(saved))
  assert(skills.accept(name, hash(name, v)).ok, `accept ${name} v${v}`)
  return home.library().commit
}

async function interrupt(point: string) {
  writeFileSync(cut, point)
  await assert.rejects(bring())
  absent(cut)
}

function check(name: string, version: number) {
  assert.equal(text(file(name)), bytes(name, version))
  assert.equal(readlinkSync(claude(name)), `../../.agents/skills/${name}`)
  assert.equal(readlinkSync(gemini(name)), `../../../.agents/skills/${name}`)
  assert.equal(records()[name]?.hash, hash(name, version))
}

if (fresh) {
  assert(skills.accept("other", hash("other", 1)).ok)
  await bring()
  check("other", 1)
  const commit = await accept("subject", 1)
  await interrupt("truncate")
  absent(dir("subject"))
  absent(pending)
  await interrupt("moved")
  assert.equal(text(file("subject")), bytes("subject", 1))
  absent(claude("subject"))
  assert(!records().subject)
  writeFileSync(savedState, JSON.stringify({
    accepted: accepted.entries(), commit, inode: ino(dir("subject")), other: records().other, count: payloads().length,
  }))
} else {
  const initial = JSON.parse(text(savedState))
  async function recover(label: string, count: number) {
    const start = performance.now()
    await bring()
    const elapsed = performance.now() - start
    absent(pending)
    assert.deepEqual(records().other, initial.other)
    check("other", 1)
    assert.equal(payloads().length, count, text(log))
    console.log(`${label} recovered in ${elapsed.toFixed(1)} ms, ${count} total archives including truncation`)
  }
  await recover("fresh after restart", initial.count)
  check("subject", 1)
  assert.equal(ino(dir("subject")), initial.inode)
  assert.equal(records().subject.commit, initial.commit)

  for (const [v, point] of [[2, "ready"], [3, "gap"], [4, "moved"], [5, "manifest"]] as const) {
    const commit = await accept("subject", v)
    const count = payloads().length + 1
    await interrupt(point)
    const stage = dir(text(pending).split(" ")[5]!)
    const complete = v <= 3 ? join(stage, "dir") : dir("subject")
    const inode = ino(complete)
    assert.equal(text(join(complete, "SKILL.md")), bytes("subject", v))
    if (point === "ready") check("subject", v - 1)
    if (point === "gap") {
      absent(dir("subject"))
      await interrupt("moved") // Kill recovery itself immediately after restoring the old directory.
      check("subject", v - 1)
    }
    if (point === "moved") assert.equal(records().subject.hash, hash("subject", v - 1))
    if (point === "manifest") check("subject", v)
    const manifestInode = ino(manifest)
    await recover(point, count)
    check("subject", v)
    assert.equal(records().subject.commit, commit)
    assert.equal(ino(dir("subject")), inode)
    if (point === "manifest") assert.equal(ino(manifest), manifestInode)
    await bring()
    assert.equal(payloads().length, count)
    assert.equal(ino(dir("subject")), inode)
  }

  await accept("subject", 6)
  await interrupt("ready")
  const count = payloads().length
  await accept("subject", 7)
  await accept("subject", 8)
  writeFileSync(join(root, "published"), "")
  await recover("superseded staging", count + 1)
  assert.equal(text(join(root, "published")), "Exact body 8.\n")
  assert.equal(payloads().at(-1), `INSTALL subject ${hash("subject", 8)}`)
  check("subject", 8)

  await accept("subject", 9)
  await interrupt("moved")
  const removed = await home.save([{ op: "remove", path: "skills/subject/SKILL.md" }], "Withdraw", "the owner")
  assert(removed.ok && removed.pushed)
  await recover("withdrawn", count + 2)
  for (const path of [dir("subject"), claude("subject"), gemini("subject")]) absent(path)
  assert(!records().subject)

  await accept("local", 1)
  await bring()
  await accept("local", 2)
  await interrupt("moved")
  writeFileSync(file("local"), "Changed after swap\n")
  await recover("edited update", payloads().length)
  assert(!records().local)
  assert.equal(text(file("local")), "Changed after swap\n")
  assert.equal(readlinkSync(claude("local")), "../../.agents/skills/local")

  for (const name of ["edited", "replaced", "conflict", "locked", "legacy"]) {
    await accept(name, 1)
    await interrupt("moved")
    if (name === "edited") writeFileSync(file(name), "Local edit\n")
    if (name === "replaced") {
      renameSync(dir(name), join(root, "displaced"))
      mkdirSync(dir(name))
      writeFileSync(file(name), bytes(name, 1))
    }
    if (name === "conflict") symlinkSync("elsewhere", claude(name))
    const lock = join(remote, ".agents/.skill-lock.json")
    const lockText = JSON.stringify({ skills: { locked: { source: "elsewhere" } } })
    if (name === "locked") writeFileSync(lock, lockText)
    if (name === "legacy") writeFileSync(pending, `${name} ${hash(name, 1)}\n`)
    const inode = ino(dir(name))
    const before = payloads().length
    await recover(name, before)
    await bring()
    assert.equal(payloads().length, before)
    assert.equal(ino(dir(name)), inode)
    if (name === "legacy") {
      check(name, 1)
    } else {
      assert(!records()[name])
      assert.equal(text(file(name)), name === "edited" ? "Local edit\n" : bytes(name, 1))
      absent(gemini(name))
      if (name === "conflict") assert.equal(readlinkSync(claude(name)), "elsewhere")
      else absent(claude(name))
      if (name === "locked") assert.equal(text(lock), lockText)
    }
  }
  assert(text(log).includes("RECOVER subject - -"))
  console.log("Interrupted brings preserved owned bytes, foreign entries and unrelated manifest records.")
}
