/**
 * The programs of a rented machine are installed by one setup at a time, from an empty folder, up to three times. On 25 December 2026 a new
 * version of Ichor began a second setup while the first one still ran on the machine: both wrote into one folder and npm found no file.
 * The real script runs here with a made-up npm that behaves like that.
 */
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const dir = mkdtempSync("/tmp/ichor-rent-setup-")
Object.assign(process.env, { ICHOR_HOME: join(dir, "ichor"), ICHOR_TEST: "1" })
let code = 0
try {
  const { SETUP } = await import("../../src/elastic.ts")
  const from = SETUP.indexOf("exec 9>"), upTo = SETUP.indexOf("{ echo 'export PATH"), a = SETUP.indexOf("have() {"), b = SETUP.indexOf("# The one of npm is called bun.exe")
  need(from > 0 && upTo > from && a > upTo && b > a, "The parts of the setup are not found.")
  const part = `set -e\nmkdir -p ~/.ichor\n${SETUP.slice(from, upTo)}${SETUP.slice(a, b).replace("sleep $((n * 2))", "sleep 0.05")}\necho ready`
  const NPM = `#!/usr/bin/env bash
[ "$1" = prefix ] && { echo "$HOME/.npm-global"; exit; }
echo "$@" >> "$HOME/ran"; m=$HOME/.npm-global/lib/node_modules
broken() { echo "npm error code ENOENT"; echo "npm error syscall spawn sh"; echo "npm error path $m/@anthropic-ai/claude-code"; echo "npm error A complete log of this run can be found in: x"; exit 254; }
[ ! -e "$m" ] || broken
mkdir -p "$m"; echo $$ > "$m/of"; sleep 0.4; [ "$(cat "$m/of")" = $$ ] || broken
n=$(cat "$HOME/fail" 2>/dev/null || echo 0); [ "$n" -le 0 ] || { echo $((n - 1)) > "$HOME/fail"; broken; }
for t in t3 claude codex opencode bun; do printf '#!/bin/sh\\n' > "$HOME/bin/$t"; chmod +x "$HOME/bin/$t"; done`
  // Where the usual programs are, by themselves, so that a real t3 or bun of this server does not count.
  const tools = join(dir, "tools"); mkdirSync(tools)
  for (const t of ["bash", "sh", "flock", "mkdir", "rm", "cat", "sleep", "grep", "head", "wc", "chmod", "env"]) { const at = Bun.which(t); if (at) Bun.spawnSync(["ln", "-s", at, join(tools, t)]) }
  const machine = (name: string, fail = 0) => {
    const home = join(dir, name); mkdirSync(join(home, "bin"), { recursive: true })
    writeFileSync(join(home, "bin", "npm"), NPM); chmodSync(join(home, "bin", "npm"), 0o755); writeFileSync(join(home, "fail"), `${fail}`)
    return { home, times: () => existsSync(join(home, "ran")) ? readFileSync(join(home, "ran"), "utf8").trim().split("\n").length : 0,
      run: async () => { const p = Bun.spawn(["bash", "-c", part], { env: { HOME: home, PATH: `${home}/bin:${tools}` }, stdout: "pipe", stderr: "pipe" }); const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]); return { code: await p.exited, out, err } } }
  }

  const two = machine("two"), both = await Promise.all([two.run(), two.run()])
  need(both.every(x => x.code === 0 && x.out.includes("ready")), `Two setups at once disturb each other: ${JSON.stringify(both)}`)
  need(two.times() === 1, `The second one installs again: ${two.times()}`)
  // One was cut off half-way: what it left is not taken for ready, and is no trouble.
  const cut = machine("cut"); mkdirSync(join(cut.home, ".npm-global/lib/node_modules/half"), { recursive: true }); mkdirSync(join(cut.home, ".ichor")); writeFileSync(join(cut.home, ".ichor/installing"), "")
  need((await cut.run()).code === 0 && !existsSync(join(cut.home, ".ichor/installing")), "Half an install stops the next one.")
  const slow = machine("twice", 2), third = await slow.run()
  need(third.code === 0 && slow.times() === 3, `The third try does not count: ${JSON.stringify(third)}`)
  const never = machine("never", 9), end = await never.run()
  need(end.code === 4 && never.times() === 3 && end.err.trim() === "@tools", `It does not give up after three: ${JSON.stringify(end)}`)
  need(/npm error path .*claude-code/.test(end.out) && !end.out.includes("complete log"), `The log does not say which file was missing: ${end.out}`)
  need(/t3@\d\S+ @anthropic-ai\/claude-code@\d\S+ @openai\/codex@\d\S+ opencode-ai@\d\S+ bun@\d/.test(readFileSync(join(never.home, "ran"), "utf8")), "The versions are not fixed.")
  console.log("Setup of a rented machine: one at a time, from an empty folder, three tries, fixed versions.")
} catch (e) { console.error(e); code = 1 } finally { rmSync(dir, { recursive: true, force: true }) }
process.exit(code)
