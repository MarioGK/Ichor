/**
 * A rented machine joins the owner's network with a key of its own for each start: used once, for minutes, for its tag alone. The login that
 * makes the keys never reaches the machine, a page or a message, and a join that fails is only told. Against a made-up Tailscale and Agent 37.
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join as path } from "node:path"

const need = (ok: unknown, what: string) => { if (!ok) throw new Error(what) }
const ID = "kMadeUpClient", SECRET = "tskey-client-kMadeUp-verysecret", KEY = "tskey-auth-kOnce-alsosecret"
const asked: { path: string; body: string }[] = [], ran: string[] = []
let refuse = false, broken = false, warmUp = false
const away = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(r) {
  const u = new URL(r.url), body = await r.text()
  if (u.pathname.endsWith("/exec")) {
    const command = String(JSON.parse(body).command), script = Buffer.from(command.match(/printf %s '([^']+)' \| base64 -d > \$d\/s/)?.[1] ?? "", "base64").toString()
    ran.push(command + script)
    if (warmUp) return Response.json({ exit_code: 1, stdout: "", stderr: "Agent 37 refused (503 try_again): Instance is not on this host right now." })
    return Response.json(broken ? { exit_code: 1, stdout: "", stderr: `invalid key ${KEY}` } : { exit_code: 0, stdout: "100.101.102.103\n", stderr: "" })
  }
  asked.push({ path: u.pathname, body })
  if (refuse) return Response.json({ message: `the client ${ID} may not` }, { status: 403 })
  return Response.json(u.pathname.endsWith("/token") ? { access_token: "short" } : { id: "k1", key: KEY })
} })
const dir = mkdtempSync("/tmp/ichor-rent-net-"), at = `http://127.0.0.1:${away.port}`
// The login lies beside the key of Agent 37, as on beta.
for (const [name, text] of [["agent37", "k"], ["tailscale_id", ID], ["tailscale_secret", `${SECRET}\n`]] as const) writeFileSync(path(dir, name), text)
Object.assign(process.env, { ICHOR_HOME: path(dir, "ichor"), ICHOR_TEST: "1", AGENT37_KEY_FILE: path(dir, "agent37"), AGENT37_EXEC_URL: `${at}/x`, TAILSCALE_URL: `${at}/ts` })
let code = 0
const said: string[] = [], warned: string[] = [], error = console.error, warn = console.warn
try {
  const { save, get } = await import("../../src/store.ts"), net = await import("../../src/rent-net.ts")
  console.error = (...x: unknown[]) => { said.push(x.join(" ")) }
  console.warn = (...x: unknown[]) => { warned.push(x.join(" ")) }
  const machine = (id: string, state: "making" | "awake" | "asleep" = "making") => save("server", { id, ssh: null, on: false, rented: { instance: `i-${id}`, state, made: 1 } })
  const now = (id: string) => get("server", id)!.rented!.net
  machine("a37-one"); await net.join("a37-one")
  need(now("a37-one")?.ip === "100.101.102.103", `It is not told that it is in the network: ${JSON.stringify(now("a37-one"))}`)
  const token = new URLSearchParams(asked[0]!.body), key = JSON.parse(asked[1]!.body), what = key.capabilities.devices.create
  need(token.get("scope") === "auth_keys" && token.get("tags") === "tag:agent37", `The access may do more than make keys: ${token.get("scope")}`)
  need(!what.reusable && what.ephemeral && what.preauthorized && what.tags.join() === "tag:agent37" && key.expirySeconds <= 600, `The key is not one for a single start: ${asked[1]!.body}`)
  need(ran[0]!.includes(KEY) && !ran.join().includes(SECRET) && !ran.join().includes(ID), "The login itself went to the machine.")
  need(ran[0]!.includes("--ssh=false") && ran[0]!.includes("--state=mem:") && !/--auth-key="?tskey/.test(ran[0]!), "It opens SSH, keeps its place on the disk, or shows the key in the list of programs.")

  // It fails: the machine stays as it is, the page says why, and no part of a login is told.
  refuse = true; machine("a37-two"); await net.join("a37-two")
  need(/403/.test(now("a37-two")?.why ?? "") && get("server", "a37-two")!.rented!.state === "making", `The reason is missing: ${JSON.stringify(now("a37-two"))}`)
  refuse = false; broken = true; machine("a37-three"); await net.join("a37-three")
  need(now("a37-three")?.why?.includes("[hidden]"), `The reason is missing: ${JSON.stringify(now("a37-three"))}`)
  need(![...said, JSON.stringify([now("a37-two"), now("a37-three")])].join().match(/tskey-|kMadeUp/), "A key or the login is told.")
  // Tried again, but not at once.
  broken = false; const before = ran.length, three = () => [get("server", "a37-three")!] as { id: string; rented: { net?: { at: number } } }[]
  net.look(Date.now(), three()); await Bun.sleep(50); need(ran.length === before, "It is tried again and again.")
  net.look(Date.now() + net.timing.again + 1, three()); for (const end = Date.now() + 5_000; !now("a37-three")?.ip && Date.now() < end;) await Bun.sleep(20)
  need(now("a37-three")?.ip, "It is never tried again.")
  // It fell asleep while it joined: then it is in no network.
  const j = (machine("a37-four"), net.join("a37-four")); machine("a37-four", "asleep"); await j
  need(!now("a37-four"), "A sleeping machine is said to be in the network.")
  machine("a37-one", "awake"); await net.leave("i-a37-one", "100.101.102.103"); need(ran.at(-1)!.includes("logout"), "It does not leave the network.")
  // 503 try_again ("not on this host right now") warns on first occurrence and retries in 60s instead of 10m.
  warmUp = true; const errorsBefore = said.length
  machine("a37-warm", "awake"); await net.join("a37-warm")
  need(warned.length === 1 && said.length === errorsBefore, `Expected console.warn on first 503 try_again: warns=${warned.length} errors=${said.length - errorsBefore}`)
  warmUp = false
  const warmRuns = ran.length, warmOne = () => [get("server", "a37-warm")!] as { id: string; rented: { net?: { why?: string; at: number } } }[]
  net.look(Date.now() + net.timing.warmUpAgain - 1_000, warmOne()); await Bun.sleep(40)
  need(ran.length === warmRuns, "Warm-up retried too early.")
  net.look(Date.now() + net.timing.warmUpAgain + 1, warmOne())
  for (const end = Date.now() + 5_000; !now("a37-warm")?.ip && Date.now() < end;) await Bun.sleep(20)
  need(now("a37-warm")?.ip === "100.101.102.103", "Warm-up did not retry after 60s.")
  // Second consecutive warm-up error logs console.error.
  warmUp = true; machine("a37-warm2", "awake"); await net.join("a37-warm2"); await net.join("a37-warm2")
  need(warned.length === 2 && said.length === errorsBefore + 1, `Expected warn then error on repeated 503 try_again: warns=${warned.length} errors=${said.length - errorsBefore}`)
  console.log("Rented machines in the network: one key for each start, the login stays here, failure is only told, and 503 try_again warms up in 60s.")
} catch (e) { error(e); code = 1 } finally { console.warn = warn; away.stop(true); rmSync(dir, { recursive: true, force: true }) }
process.exit(code)
