/**
 * The image of rented machines is built by itself, with the versions of our own server, from the recipe and lists of packages only. It is used
 * after a machine from it has passed the test, at most one is built a day, and one that fails changes nothing. Against a made-up Agent 37.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
if (!process.env.RENT_IMAGE) {
  const dir = mkdtempSync("/tmp/ichor-rent-image-"), home = join(dir, "home"), bin = join(dir, "bin")
  mkdirSync(home); mkdirSync(bin)
  const p = Bun.spawn([process.execPath, import.meta.path], { stdout: "inherit", stderr: "inherit", env: { PATH: process.env.PATH!, HOME: home, ICHOR_HOME: join(dir, "ichor"), T3CODE_HOME: join(dir, "t3"), ICHOR_TEST: "1", RENT_IMAGE: dir } })
  const c = await p.exited
  rmSync(dir, { recursive: true, force: true })
  process.exit(c)
}
const dir = process.env.RENT_IMAGE, home = process.env.HOME!
const packs: Buffer[] = []
let revision = 0, state = "succeeded", code = 0
const away = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(r) {
  const u = new URL(r.url)
  if (u.pathname === "/put") { packs.push(Buffer.from(await r.arrayBuffer())); return new Response("") }
  if (r.method === "POST" && u.pathname === "/v1/template-builds") return Response.json({ id: `tb_${++revision}`, upload_url: `${u.origin}/put` })
  if (r.method === "POST") return Response.json({ status: "building" })
  return Response.json({ id: u.pathname.split("/").at(-1), status: state, error: state === "failed" ? { code: "build_failed", message: "a step failed" } : null, template: state === "succeeded" ? { name: "ichor-tools", revision } : null })
} })
Object.assign(process.env, { AGENT37_KEY: "k", AGENT37_URL: `http://127.0.0.1:${away.port}/v1` })
const quiet = console.error
try {
  const { save, get } = await import("../../src/store.ts"), image = await import("../../src/rent-image.ts")
  // A project with code, a list of packages and something that must stay at home.
  const repo = join(home, "ichor/projects/p"); mkdirSync(join(repo, "src"), { recursive: true })
  for (const [f, t] of [["package.json", `{"name":"made-up"}`], ["src/secret-idea.ts", "export {}"], [".env", "TOKEN=never"], ["app.csproj", "<Project/>"]] as const) writeFileSync(join(repo, f), t)
  const git = (...a: string[]) => { const r = Bun.spawnSync(["git", "-c", "user.name=T", "-c", "user.email=t@localhost", ...a], { cwd: repo, stderr: "pipe" }); if (r.exitCode) throw new Error(r.stderr.toString()) }
  git("init", "-q"); git("add", "-A", "-f"); git("commit", "-qm", "one"); git("update-ref", "refs/remotes/origin/main", "HEAD")
  // The server has a newer Codex than the recipe.
  mkdirSync(join(home, "bin")); writeFileSync(join(home, "bin/codex"), "#!/bin/sh\necho codex-cli 9.8.7"); chmodSync(join(home, "bin/codex"), 0o755)
  writeFileSync(join(home, ".profile"), `PATH="${home}/bin:$PATH"\n`); writeFileSync(join(home, ".bash_profile"), `PATH="${home}/bin:$PATH"\n`)
  save("settings", { id: "main", rent: { on: true, day_usd: 1, month_usd: 1, cpu: 4, memory_gb: 8, disk_gb: 20, idle_min: 1, delete_days: 1 } })
  save("project", { id: "p", name: "P", url: "https://example.test/p", branch: "main", rule: "any", servers: [], push: "ask", models: { god: "", leader: "", party: "", judge: "", helper: "" } })
  save("server", { id: "own", ssh: null, on: true, load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 16, totalGb: 32 } })

  const core = ["T3 Code", "Claude Code", "OpenCode", "Codex", "Git", "Node", "Bun", "Browser (Chromium)", "Browser (WebKit)", "Picture of a page", "Font", "CLIProxy"]
  const good = [...Array.from({ length: 34 }, (_, i) => ({ name: core[i] ?? `Tool ${i}`, version: "1.0" })), { name: "Agent: Codex", version: "5 s" }]
  let answer = good, tried: string[] = []
  const trial = async (_: string | undefined, t: string) => { tried.push(t); return answer }
  const now = () => image.imageOf(undefined)
  let clock = Date.now()
  const step = async (ms: number, done: () => unknown, what: string) => { clock += ms; image.imageTick(clock, [undefined], trial); for (const end = Date.now() + 60_000; !done();) { if (Date.now() > end) throw new Error(`${what}: ${JSON.stringify(now()).slice(0, 400)}`); await Bun.sleep(20); /* A look before this one may still run. */ image.imageTick(clock, [undefined], trial) } await Bun.sleep(30) }
  need(image.template(undefined) === "agent37-base", "Without an image it starts from nothing else.")
  // Right after a start of Ichor its servers are not measured. That puts nothing off for long.
  const own = get("server", "own")!; save("server", { ...own, load: undefined }); image.imageTick(clock, [undefined], trial); await Bun.sleep(100)
  need(!now().building, "It is built without a server."); save("server", own); clock += image.timing.pollMs
  await step(0, () => now().building, "It is not built")
  const list = join(dir, "x"); mkdirSync(list); writeFileSync(join(list, "p.tgz"), packs[0]!); Bun.spawnSync(["tar", "xzf", "p.tgz"], { cwd: list })
  const files = Bun.spawnSync(["find", ".", "-type", "f"], { cwd: list }).stdout.toString().trim().split("\n").sort()
  need(files.join() === "./Dockerfile,./p.tgz,./seed/p/app.csproj,./seed/p/package.json", `More than the recipe and the lists of packages goes out: ${files.join()}`)
  const recipe = await Bun.file(join(list, "Dockerfile")).text()
  need(recipe.includes("CODEX=9.8.7") && recipe.includes("BUN=1."), "The recipe has not the versions of our server.")
  need(image.template(undefined) === "agent37-base", "It is used before it was tested.")
  await step(image.timing.pollMs, () => now().use, "It is not taken after its test")
  need(image.template(undefined) === "ichor-tools@1" && now().tools?.length === 35 && tried.join() === "ichor-tools@1", `Not the tested one: ${JSON.stringify(now()).slice(0, 300)}`)

  // Nothing has changed: no second one, whenever it looks. After a day the one in use is tested again.
  await step(25 * 60 * 60_000, () => tried.length === 2, "It is not tested each day")
  await step(25 * 60 * 60_000, () => tried.length === 3, "It is not tested each day")
  await step(image.timing.lookMs, () => true, ""); await Bun.sleep(2_500)
  need(revision === 1, "It is built again although nothing has changed.")
  // Codex is newer. The new image fails its test: the old one stays, and the same one is not built again.
  writeFileSync(join(home, "bin/codex"), "#!/bin/sh\necho codex-cli 9.9.0"); answer = good.map((t, i) => i === 13 ? { ...t, why: "does not run" } : t) as typeof good
  await step(image.timing.lookMs, () => now().building, "A newer tool makes no new image")
  await step(image.timing.pollMs, () => now().bad, "A failed test is not told")
  need(image.template(undefined) === "ichor-tools@1" && /Tool 13 does not run/.test(now().bad!.why), "An image that failed is used.")
  const passes = image.passes
  for (const name of core) need(!passes(good.filter(t => t.name !== name)), `Missing ${name} passed the golden image test.`)
  need(passes([...good, { name: "Agent: Neon (OpenCode)", why: "away" }] as typeof good) && !passes(good.map(t => t.name === "Agent: Codex" ? { ...t, why: "no answer" } : t) as typeof good) && !passes(good.slice(0, 34)) && !passes([]), "An agent that is away for a while stops the image, or none at all does not.")
  need(image.readTools("Git\t2.47\tok\nCodex\t\tdoes not run\nnoise\n").map(t => `${t.name}/${t.version}/${t.why}`).join() === "Git/2.47/undefined,Codex/undefined/does not run", "The answers of the test are read wrongly.")
  // A changed test is run on the image in use; failing it stops trusting that image.
  {
    const saved = get("settings", "main")!.rent_images
    writeFileSync(join(home, "bin/codex"), "#!/bin/sh\necho codex-cli 9.8.7")
    const stale = { ...now(), recipe: "older-test", tried: clock - image.timing.recipeMs - 1 }
    save("settings", { ...get("settings", "main")!, rent_images: { ...saved, shared: stale } })
    answer = good.map(t => t.name === "Agent: Codex" ? { ...t, why: "no answer" } : t) as typeof good
    const before = tried.length
    await step(image.timing.recipeMs, () => tried.length > before && now().bad && !now().use, "A changed test did not check the image in use")
    need(/Agent: Codex no answer/.test(now().bad!.why) && image.template(undefined) === "agent37-base", "An image that failed its changed test stayed in use.")
    answer = good
    save("settings", { ...get("settings", "main")!, rent_images: saved })
  }
  // The daily test: a failed Claude is tried again the same day and keeps the image. A silent test changes nothing. A tool
  // that is broken twice ends the trust.
  {
    const saved = get("settings", "main")!.rent_images, use = "ichor-tools@7"
    const daily = async (ms: number, tools: typeof good, runs: number) => {
      answer = tools
      const before = tried.length
      clock += ms; image.imageTick(clock, [undefined], trial); await Bun.sleep(60)
      need(tried.length === before + runs, `The daily test ran ${tried.length - before} times and not ${runs}.`)
    }
    writeFileSync(join(home, "bin/codex"), "#!/bin/sh\necho codex-cli 9.8.7")
    const reset = () => save("settings", { ...get("settings", "main")!, rent_images: { shared: { ...now(), use, mark: "same", bad: undefined, building: undefined, tools: good, tested: clock, tried: clock + 90 * 86_400_000 } } })
    const claude = [...good, { name: "Agent: Claude Code", why: "No verified answer (exit 1)" }] as typeof good
    const cut = good.map(t => t.name === "Git" ? { ...t, why: "does not run" } : t) as typeof good
    reset()
    await daily(image.timing.dayMs + 1, claude, 1)
    need(now().use === use && now().tools!.some(t => t.name === "Agent: Claude Code" && t.why), "A failed Claude trial ended the image or was not told.")
    await daily(image.timing.lookMs, claude, 0)
    await daily(image.timing.againMs, [...good, { name: "Agent: Claude Code", version: "9 s" }] as typeof good, 1)
    need(now().tools!.every(t => !t.why), "A failed Claude trial stayed for a day after Claude answered.")
    const last = now().tools
    await daily(image.timing.dayMs + 1, [], 1)
    need(JSON.stringify(now().tools) === JSON.stringify(last) && now().use === use, "A silent test replaced the last result.")
    await daily(image.timing.lookMs + image.timing.restMs, cut, 1)
    need(now().use === use, "One broken tool ended the image without a second look.")
    await daily(image.timing.againMs + image.timing.lookMs, cut, 1)
    need(!now().use && /Git does not run/.test(now().bad?.why ?? "") && image.template(undefined) === "agent37-base", "An image with a tool that is broken twice stayed in use.")
    answer = good
    save("settings", { ...get("settings", "main")!, rent_images: saved })
    console.log("Daily image test: failed Claude tried again after 3 h, silence kept the last result, a tool broken twice ended the image.")
  }
  const { onRented, rentedCan } = await import("../../src/rent-models.ts")
  need(rentedCan("codex/gpt-6.3-astra:medium") && rentedCan("claudeAgent/claude-opus-5-6:high") && !rentedCan("antigravity/another"), "A rented machine is not offered what it can do.")
  need(onRented("antigravity/gemini-4-neon:max") === "opencode/cliproxy/gemini-4-neon-xhigh" && onRented("antigravity/gemini-4-neon") === "opencode/cliproxy/gemini-4-neon", "Neon has another name there.")
  // A provider outage must not permanently disqualify a revision, or keep ordering new trials.
  {
    const saved = get("settings", "main")!.rent_images, active = now(), candidate = `ichor-tools@${revision}`
    const set = (shared: typeof active) => save("settings", { ...get("settings", "main")!, rent_images: { shared } })
    const start = async (reason: string) => {
      const building = { id: "tb_relay", mark: "new-tools", at: clock }
      set({ ...active, tried: clock, tested: clock, building, bad: undefined })
      answer = good.map(t => t.name === "Agent: Codex" ? { ...t, why: `No verified answer (${reason})` } : t) as typeof good
      await step(image.timing.pollMs, () => now().bad && !now().building, "No result for " + reason)
      need(image.template(undefined) === active.use, reason + " replaced a verified image")
    }
    await start("HTTP 429, retry in 66833 s")
    need(now().bad?.retry?.use === candidate && now().bad?.retry?.after === clock + 66_833_000, "Lost the revision or the provider cooldown.")
    set({ ...now(), tested: clock - image.timing.dayMs - 1 })
    const before = tried.length
    await step(66_832_999, () => true, "")
    need(tried.length === before, "A daily check ordered a paid trial during a candidate cooldown.")
    answer = good
    await step(1, () => now().use === candidate, "The exact image was not tried after cooldown")
    need(tried.length === before + 1 && tried.at(-1) === candidate && !now().bad, "Wrong image or repeat after success.")
    answer = good.map(t => t.name === "Agent: Codex" ? { ...t, why: "No verified answer (HTTP 429, retry in 66833 s)" } : t) as typeof good
    await step(image.timing.dayMs + 1, () => tried.length > before + 1, "Missing daily trial")
    await step(image.timing.againMs + 1, () => true, "")
    need(tried.length === before + 2, "An earlier daily check ignored Retry-After.")
    console.log("Candidate and daily image checks both honored the 66833 s provider delay.")
    for (const message of ["The machine could not reach the model relay (HTTP 429).", "The machine could not reach the model relay (HTTP 502).", "It took too long."]) {
      const building = { id: "tb_setup", mark: "setup", at: clock }
      set({ ...active, tried: clock, tested: clock, building, bad: undefined })
      let attempts = 0
      const unavailable = async () => { attempts++; throw new Error(message) }
      clock += image.timing.pollMs
      image.imageTick(clock, [undefined], unavailable)
      for (const end = Date.now() + 2_000; !attempts && Date.now() < end;) await Bun.sleep(10)
      await Bun.sleep(10)
      clock += image.timing.restMs + image.timing.pollMs
      image.imageTick(clock, [undefined], unavailable)
      await Bun.sleep(50)
      need(attempts === 1 && now().bad?.retry?.use === candidate && !now().building, "Setup failure scheduled a fresh rental in two minutes.")
      clock += image.timing.againMs
      image.imageTick(clock, [undefined], unavailable)
      await Bun.sleep(50)
      need(attempts === 2 && !now().bad?.retry && now().use === active.use, "Repeated setup failure restarted the trial loop.")
    }
    console.log("Catalog 429, 502 and setup timeout each allowed one delayed retry and preserved the verified image.")
    set({ ...active, tested: clock - image.timing.dayMs - 1, tried: clock, bad: undefined })
    let rejected = 0
    const auth = async () => { rejected++; throw new Error("The machine could not reach the model relay (HTTP 403).") }
    for (const ms of [image.timing.lookMs, image.timing.againMs + 1]) {
      clock += ms
      image.imageTick(clock, [undefined], auth)
      await Bun.sleep(30)
    }
    need(rejected === 1 && now().use === active.use && Bun.deepEquals(now().tools, active.tools), "Setup refusal replaced the last tool results or started another paid attempt.")
    console.log("Daily setup 403 preserved prior results and prevented another trial after three hours.")
    for (const reason of ["timeout", "HTTP 502"]) {
      await start(reason)
      const count = tried.length
      await step(image.timing.againMs, () => !now().bad?.retry, "The one repeat was not consumed")
      await step(image.timing.againMs, () => true, "")
      need(now().use === active.use && now().bad && tried.length === count + 1, reason + " ordered more than one repeat or displaced the last good image.")
    }
    for (const reason of ["wrong answer.txt", "exit 1", "HTTP 403"]) {
      await start(reason)
      need(!now().bad?.retry, "Paid retry scheduled despite " + reason)
    }
    await start("HTTP 503")
    const ready = now()
    const foreign = { ...ready, bad: { ...ready.bad!, retry: { use: "foreign@10", after: clock } } }
    set(foreign)
    const count = tried.length
    await step(image.timing.pollMs, () => !now().bad?.retry, "Foreign revision was retained for a trial")
    need(tried.length === count, "Foreign revision was tried.")
    set(ready)
    const { privateTable } = await import("../../src/private-store.ts")
    const blocked = privateTable<{ until: number }>("rental_model_cooldowns")
    blocked.set("codex/gpt-6.3-astra", { until: clock + 6 * image.timing.againMs })
    await step(image.timing.againMs, () => true, "")
    need(tried.length === count && now().bad?.retry, "A known shared cooldown failed to block the trial.")
    blocked.del("codex/gpt-6.3-astra")
    // Another controller replaces the selected image before the answer arrives.
    image.imageTick(clock + 1, [undefined], async () => { set({ ...active, use: "ichor-tools@999" }); return good })
    await Bun.sleep(50)
    need(now().use === "ichor-tools@999", "A stale retry replaced a newer decision.")
    const mark = active.bad!.mark
    writeFileSync(join(home, "bin/codex"), "#!/bin/sh\necho codex-cli 9.9.0")
    set({ ...active, tried: clock - image.timing.recipeMs, tested: clock, recipe: "older-test", bad: {
      at: clock - image.timing.againMs, mark, why: "Its test failed: Agent: Claude Code No verified answer (exit 124), Agent: Codex No verified answer (exit 1)",
    } })
    const builds = revision
    await step(image.timing.recipeMs + 1, () => now().building, "A fixed test was blocked by an old failure on the same package list")
    need(revision === builds + 1 && now().building?.mark === mark, "Changed test did not rebuild the same old candidate.")
    answer = good
    save("settings", { ...get("settings", "main")!, rent_images: saved })
    console.log("Image trial retried the exact revision once, honored 66833 s and shared cooldowns, rejected stale or foreign results and revisited a legacy blockage.")
  }
  // Repeated identical memory-limit errors log once per state change and back off 15 minutes instead of 2 minutes.
  const logged: string[] = []
  console.error = (...x: unknown[]) => { logged.push(x.join(" ")) }
  const memMsg = "Agent 37 lets this account have 40 GB of memory awake at once. 40 GB are awake already, and one more machine needs 8 GB."
  let memTries = 0
  const memTrial = async () => { memTries++; throw new Error(memMsg) }
  // Force a daily test of the current image to trigger trial().
  const sMain = get("settings", "main")!
  save("settings", { ...sMain, rent_images: { shared: { ...now(), tested: clock - 25 * 60 * 60_000, building: { id: "tb_mem", mark: "m", at: clock } } } })
  state = "succeeded"
  const memStart = clock + image.timing.pollMs * 2
  clock = memStart
  image.imageTick(clock, [undefined], memTrial)
  for (const end = Date.now() + 5_000; memTries < 1 && Date.now() < end;) await Bun.sleep(10)
  await Bun.sleep(30)
  need(memTries === 1 && logged.length === 1 && logged[0]!.includes("40 GB are awake already"), `Expected 1 memory-limit error log: tries=${memTries} logs=${JSON.stringify(logged)}`)
  // After restMs (2 min), must NOT retry yet because limitRestMs is 15 min.
  clock += image.timing.restMs + image.timing.pollMs
  image.imageTick(clock, [undefined], memTrial)
  await Bun.sleep(40)
  need(memTries === 1, `Retried memory-limit error before limitRestMs: memTries=${memTries}`)
  // After limitRestMs (15 min), it retries, and identical message does NOT log again.
  clock = memStart + image.timing.limitRestMs + image.timing.pollMs
  image.imageTick(clock, [undefined], memTrial)
  for (const end = Date.now() + 5_000; memTries < 2 && Date.now() < end;) await Bun.sleep(10)
  await Bun.sleep(30)
  need(memTries === 2 && logged.length === 1, `Expected deduplicated memory-limit error: tries=${memTries} logs=${JSON.stringify(logged)}`)
  console.error = quiet
  console.log("Image of rented machines: built with our versions, only lists of packages go out, used after its test, the last good one stays, memory-limit errors deduplicated.")
} catch (e) { quiet(e); code = 1 } finally { away.stop(true) }
process.exit(code)
