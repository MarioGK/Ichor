/** Run the provisioning script actually sent on start. All executables that could touch the fleet are local doubles. */
import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "ichor-handoff-"))
Object.assign(process.env, { ICHOR_TEST: "1", ICHOR_HOME: join(dir, "ichor"), AGENT37_KEY: "fixture", AGENT37_URL: "http://fixture.invalid/v1", ICHOR_RENT_IMAGE: "test-tools" })
const { SETUP } = await import("../../src/elastic.ts")
const { pins, npmTools } = await import("../../src/rent-image.ts")
const read = (file: string) => readFileSync(file, "utf8")
const token = () => crypto.randomUUID().replaceAll("-", "") + "test_123456"
const tools = ["t3", "claude", "codex", "opencode", "bun"]
const versions = tools.map(name => pins()[name.toUpperCase()]!)
const mark = `ichor-tools-v1 ${versions.join(" ")}\n`
const origin = "https://ichor.example.test"
const script = (file: string, body: string) => writeFileSync(file, `#!/bin/bash\nset -eu\n${body}\n`, { mode: 0o755 })

function worker(name: string, manifest = mark) {
  const home = join(dir, name), bin = join(home, "bin"), file = (path: string) => join(home, path)
  mkdirSync(bin, { recursive: true })
  if (manifest) writeFileSync(file("image"), manifest)
  const events = () => existsSync(file("events")) ? read(file("events")).trim().split("\n") : []
  const count = (name: string) => events().filter(e => e === name).length
  const program = (name: string, version: string) => script(join(bin, name), `
case "$1" in
  --version) echo probe >> "$HOME/events"; echo "${name} ${version}";;
  -e) [ "${name}" = "bun" ]; exec "${process.execPath}" "$@";;
  serve) echo start >> "$HOME/events"; [ ! -e "$HOME/down" ] && touch "$HOME/up";;
  thread) [ ! -e "$HOME/bad-project" ];;
  project) exit 1;;
  *) exit 7;;
esac`)
  tools.forEach((t, i) => program(t, versions[i]!))
  script(join(bin, "curl"), `
case "$*" in
  *127.0.0.1*) if [ -f "$HOME/up" ]; then printf 200; else printf 000; fi; exit;;
esac
echo models >> "$HOME/events"
out=
while [ "$#" -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift;;
    -H) if [ "$2" = "@-" ]; then read -r header; [ "$header" = "Authorization: Bearer $(cat "$HOME/expected")" ] || exit 4
        else echo argv-leak >> "$HOME/events"; fi; shift;;
  esac
  shift
done
if [ -e "$HOME/invalid" ]; then echo '{"data":[{}]}' > "$out"
elif [ -e "$HOME/bad-project" ]; then echo '{"data":[{"id":"gemini-new"}]}' > "$out"
else echo '{"data":[{"id":"gemini-neon"},{"id":"opencode-go/deepseek-v4.1-flash"}]}' > "$out"; fi
printf 200
[ ! -e "$HOME/partial" ]`)
  script(join(bin, "pkill"), `[ -e "$HOME/up" ] && [ ! -e "$HOME/stuck" ] || exit 1
rm "$HOME/up"; echo stop >> "$HOME/events"`)
  script(join(bin, "pgrep"), `[ -e "$HOME/up" ]`)
  script(join(bin, "npm"), `
if [ -n "\${ICHOR_MODEL_KEY:-}\${ANTHROPIC_AUTH_TOKEN:-}" ]; then echo npm-leak >> "$HOME/events"; fi
if [ "$1" = prefix ]; then echo "$HOME/.npm-global"; exit; fi
echo install >> "$HOME/events"
echo "$*" > "$HOME/args"
mv "$HOME/codex-new" "$HOME/bin/codex"`)
  const run = (key: string, protocol = "1", beforeActivation?: () => void) => {
    const challenge = crypto.randomUUID()
    const start = performance.now()
    const call = (phase: "probe" | "activate", digest = "") => {
      const script = SETUP.replaceAll("/opt/ichor-tools", file("image"))
      const p = Bun.spawnSync(["bash", "-c", existsSync(file("down")) ? script.replace("SECONDS + 90", "SECONDS + 1") : script], {
        cwd: home, env: { HOME: home, PATH: `${bin}:/usr/bin:/bin`, ICHOR_SETUP_VERSION: protocol,
          ICHOR_SETUP_PHASE: phase, ICHOR_SETUP_CHALLENGE: challenge, ICHOR_SETUP_DIGEST: digest,
          // The previous login profile can still set these. The newly supplied input must win.
          ANTHROPIC_BASE_URL: origin + "/relay/model", ICHOR_MODEL_KEY: "expired", ANTHROPIC_AUTH_TOKEN: "expired",
          ...(phase === "activate" && { ICHOR_ORIGIN: origin }) },
        stdin: Buffer.from(phase === "activate" ? key + "\n" : ""), stdout: "pipe", stderr: "pipe", timeout: 10_000,
      })
      const out = p.stdout.toString().trim(), err = p.stderr.toString().trim()
      assert.ok(!out.includes(key) && !err.includes(key), "Private machine credential reached setup output.")
      return { code: p.exitCode, out, err, ms: Math.round(performance.now() - start) }
    }
    const checked = call("probe")
    if (checked.code !== 0) return checked
    const [, nonce, kind, how, digest] = /^@ichor-tools 1 ([0-9a-f-]{36}) (\w+) (\w+) ([a-f0-9]{64})$/.exec(checked.out) ?? []
    assert.equal(nonce, challenge, "Missing challenge in tools receipt.")
    beforeActivation?.()
    writeFileSync(file("expected"), key, { mode: 0o600 })
    const done = call("activate", digest)
    if (done.code !== 0) return done
    assert.equal(done.out, `@ichor-setup 1 ${nonce} ${digest}`)
    return { ...done, out: `${kind} ${how}` }
  }
  return { run, file, count, events, program }
}

try {
  const samples = []
  for (let i = 1; i <= 3; ++i) {
    const w = worker("warm" + i), key = token()
    const cold = w.run(key), hot = w.run(key), rotated = w.run(token())
    console.log(`Run ${i}: first ${cold.ms} ms, unchanged ${hot.ms} ms, rotated ${rotated.ms} ms. Events: ${w.events().join(", ")}`)
    samples.push({ w, cold, hot, rotated })
  }
  for (const { w, cold, hot, rotated } of samples) {
    assert.equal(cold.code, 0, cold.err)
    assert.equal(cold.out, "image checked")
    assert.equal(hot.out, "image cached")
    assert.equal(rotated.out, hot.out)
    assert.equal(w.count("probe"), 5)
    assert.equal(w.count("install"), 0)
    assert.equal(w.count("models"), 3)
    assert.equal(w.count("start"), 2)
    assert.equal(w.count("stop"), 1)
    assert.equal(w.count("argv-leak"), 0)
    assert.equal(w.count("npm-leak"), 0)
    const latest = read(w.file("expected"))
    for (const f of [".ichor/env", ".git-credentials"]) {
      assert.ok(read(w.file(f)).includes(latest), "Latest credential missing.")
      assert.equal(statSync(w.file(f)).mode & 0o777, 0o600)
    }
    for (const f of [".ichor/tools-v1", ".codex/config.toml", ".config/opencode/opencode.json", ".t3/userdata/settings.json"]) {
      assert.ok(!read(w.file(f)).includes(latest), `Credential reached ${f}`)
    }
  }
  {
    const w = samples[1]!.w, key = read(w.file("expected")), config = w.file(".gitconfig")
    const written = () => statSync(config, { bigint: true }).ctimeNs
    const unchanged = written()
    assert.equal(w.run(key).code, 0)
    assert.equal(written(), unchanged, "A warm start rewrote a correct Git configuration.")
    const known = read(config)
    writeFileSync(config, known.replace("https://github.com/", "https://wrong.invalid/") + "\n[credential]\n\thelper = stale\n")
    assert.equal(w.run(key).code, 0)
    assert(!read(config).includes("stale") && !read(config).includes("wrong.invalid"))
    assert(read(config).includes("https://github.com/"))
    const before = [".ichor/env", ".git-credentials", ".ichor/models.json", ".codex/config.toml"]
    const previous = before.map(p => read(w.file(p)))
    const target = w.file(".config/opencode/opencode.json")
    renameSync(target, target + ".kept")
    mkdirSync(target)
    assert.equal(w.run(token()).code, 3, "A directory in place of a file was accepted.")
    assert(!existsSync(w.file("up")), "T3 was still serving with an unpublished credential.")
    before.forEach((p, i) => assert.ok(read(w.file(p)) === previous[i], "Failed publication changed " + p))
    rmSync(target, { recursive: true })
    renameSync(target + ".kept", target)
    assert.equal(w.run(token()).code, 0)
    console.log("Warm Git config left untouched, drift repaired. Invalid publication preserved the prior credentials and settings.")
  }
  const old = worker("old", ""), key = token()
  assert.equal(old.run(key).out, "legacy checked")
  assert.equal(old.run(key).out, "legacy cached")
  assert.equal(old.count("install"), 0)
  writeFileSync(old.file(".ichor/installing"), "")
  assert.equal(old.run(key).out, "legacy checked")
  assert.ok(!existsSync(old.file(".ichor/installing")))
  writeFileSync(old.file("image"), "ichor-tools-v9 $(touch SHOULD_NOT_RUN)\n")
  assert.equal(old.run(key).out, "legacy checked")
  assert.ok(!existsSync(old.file("SHOULD_NOT_RUN")))
  assert.equal(old.count("probe"), 15)
  const plain = worker("plain", "")
  renameSync(plain.file("bin/codex"), plain.file("codex-new"))
  assert.equal(plain.run(key).out, "installed checked")
  assert.ok(read(plain.file("args")).includes(npmTools()))
  assert.equal(plain.count("npm-leak"), 0)
  assert.equal(plain.count("install"), 1)
  console.log("Legacy images, stale install markers, unknown manifests and cold installation passed.")
  const down = worker("down")
  writeFileSync(down.file("down"), "")
  assert.equal(down.run(token()).code, 5, "T3 startup did not respect its deadline.")
  assert.ok(!existsSync(down.file(".ichor/env")))
  assert.ok(!existsSync(down.file(".ichor/tools-v1")))
  console.log("T3 that never started hit the shortened test deadline without publishing a credential or cache.")
  const w = samples[0]!.w
  const saved = [".ichor/env", ".git-credentials", ".ichor/models.json", ".config/opencode/opencode.json", ".codex/config.toml", ".ichor/tools-v1"]
  const previous = saved.map(path => read(w.file(path)))
  const preserved = () => saved.forEach((path, i) => assert.ok(read(w.file(path)) === previous[i], `${path} changed during a failed handoff.`))
  for (const bad of ["partial", "invalid", "bad-project", "stuck"]) {
    writeFileSync(w.file(bad), "")
    const r = w.run(bad === "bad-project" ? previous[0]!.match(/ICHOR_MODEL_KEY=(\S+)/)![1]! : token())
    assert.notEqual(r.code, 0, bad)
    preserved()
    rmSync(w.file(bad))
  }
  writeFileSync(w.file(".t3/userdata/settings.json"), "{bad")
  assert.equal(w.run(token()).code, 3)
  preserved()
  assert.equal(read(w.file(".t3/userdata/settings.json")), "{bad")
  writeFileSync(w.file(".t3/userdata/settings.json"), "{}")
  assert.notEqual(w.run(token(), "2").code, 0)
  assert.notEqual(w.run("bad input").code, 0)
  preserved()
  const reads = w.count("models")
  const swapped = w.run(token(), "1", () => w.program("codex", "9.9.9"))
  assert.equal(swapped.code, 4, "Tool changed between the public probe and activation.")
  assert.equal(w.count("models"), reads, "Relay called after tool drift.")
  const drift = w.run(token())
  assert.notEqual(drift.code, 0, "The cached executable changed version but passed.")
  preserved()
  console.log("Partial HTTP 200, malformed models, invalid settings, failed project, protocol and tool drift rejected.")
  const recipe = read(join(import.meta.dir, "../rent/Dockerfile"))
  assert.ok(recipe.includes("ichor-tools-v1"), "The image does not declare its handoff format.")
  assert.ok(!/ANTHROPIC_AUTH_TOKEN|ICHOR_MODEL_KEY|ICHOR_CODE/.test(recipe), "A credential is baked into the recipe.")
  assert.ok(!SETUP.includes("@NPM_TOOLS@"))
  assert.ok(!SETUP.includes('Authorization: Bearer $ICHOR_MODEL_KEY"'), "The model token is in curl argv.")
  assert.throws(() => npmTools("1.5.0\ninvalid"), /invalid Agent 37 tool versions/)
  const image = await import("../../src/rent-image.ts")
  const { save } = await import("../../src/store.ts")
  const { defaults } = await import("../../src/rent-money.ts")
  const original = globalThis.fetch
  let launches = 0, now = Date.now()
  try {
    for (const template of [null, { name: "other", revision: 1 }, { name: "test-tools", revision: 0 }]) {
      now += image.timing.longMs * 2
      const building = { id: "build", mark: "new", at: now - image.timing.longMs - 1 }
      save("settings", { id: "main", rent: defaults, rent_images: { shared: { use: "test-tools@1", mark: "good", building } } })
      globalThis.fetch = (async (url: string | Request | URL) => {
        assert.equal(String(url), "http://fixture.invalid/v1/template-builds/build")
        return Response.json({ id: "build", status: "succeeded", template })
      }) as typeof fetch
      image.imageTick(now, [undefined], async () => { launches++; return [] })
      const end = Date.now() + 2_000
      while (image.imageOf(undefined).building && Date.now() < end) await Bun.sleep(10)
      assert.equal(image.imageOf(undefined).building, undefined)
      assert.equal(image.imageOf(undefined).bad?.mark, "new")
      assert.equal(image.template(undefined), "test-tools@1")
    }
  } finally { globalThis.fetch = original }
  assert.equal(launches, 0)
  console.log("Missing, foreign and invalid build revisions expired without a trial or loss of the verified image.")
  console.log("Agent 37 handoff passed without provider access.")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
