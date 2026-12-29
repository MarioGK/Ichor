/**
 * The HTTP API of Agent 37: machines, the wallet, and commands on a machine. It decides nothing, see elastic.ts.
 * Every command through exec wakes a sleeping machine and so costs money, which is why a machine that Ichor put to
 * sleep is left alone here.
 */
import { gunzipSync, gzipSync } from "node:zlib"
import { hideKeys, keyOf } from "./rent-keys.ts"
import type { Ran } from "./servers.ts"
import { all } from "./store.ts"

const API = process.env.AGENT37_URL ?? "https://api.agent37.com/v1"
const SANDBOX = process.env.AGENT37_EXEC_URL ?? "https://sandbox.agent37.app/v1"

export type Instance = { id: string; status: string; name?: string | null; metadata?: Record<string, string> | null; type?: string; resources?: { cpu: number; memory: number; disk: number }; past_due?: boolean }
export type Billing = { balance_usd: number; past_due: boolean; /** GB of all machines that may be awake at once. */ memory_limit_gb?: number }
export type Usage = { instances: { id: string; total_micros: number }[] | null }

/** Which key a call uses, by its id: nothing means the shared one. */
export type KeyId = string | undefined

export class Refused extends Error {
  constructor(public status: number, public code: string, message: string) { super(message) }
}

/** What says "not now" and did nothing. A lost connection or a 502 may have done it, so only what is safe to repeat is. */
const later = (e: unknown) => !(e instanceof Refused) || e.status === 502 || e.status === 503 || e.status === 429 || e.code === "try_again"

/** Neither what Agent 37 answers nor what a failed fetch says may carry a key on. */
const once = <T>(url: string, init: RequestInit, ms: number, key: string): Promise<T> => ask<T>(url, init, ms).catch((e: unknown) => {
  const clean = (x: string) => hideKeys(x.replaceAll(key, "[hidden]"))
  if (e instanceof Refused) throw new Refused(e.status, clean(e.code), clean(e.message))
  throw new Error(clean(e instanceof Error ? e.message : String(e)))
})
const deleted = Symbol("DELETE completed")
async function ask<T>(url: string, init: RequestInit, ms: number): Promise<T> {
  // Without `timeout: false` Bun ends a connection on which nothing came for five minutes, such as a long command.
  const r = await fetch(url, { ...init, signal: AbortSignal.timeout(ms), timeout: false } as RequestInit)
  if (init.method === "DELETE" && r.status === 204) return deleted as T
  const body = await r.json().catch(() => ({})) as any
  // Accepted is not completed, even if the body echoes a target state.
  if (r.status === 202 && (init.method === "DELETE" || url.endsWith("/sleep"))) return {} as T
  if (r.ok) return body as T
  // Errors before the machine is reached are flat, `{ "error": "not_found" }`.
  const code = typeof body.error === "string" ? body.error : String(body.error?.code ?? r.status)
  throw new Refused(r.status, code, `Agent 37 refused (${r.status} ${code}): ${String(body.error?.message ?? "").slice(0, 300)}`)
}

async function retry<T>(tries: number, f: () => Promise<T>, recheck?: () => void): Promise<T> {
  for (let n = 1; ; n++) {
    recheck?.()
    try { return await f() } catch (e) {
      if (n >= tries || !later(e)) throw e
      await Bun.sleep(1_000 * n * n)
    }
  }
}

const lost = (id: KeyId) => id === undefined ? "The key of Agent 37 is missing (AGENT37_KEY)." : "The key that this machine was made with is gone."
const send = <T>(k: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}, tries = 4, ms = 90_000, recheck?: () => void) =>
  retry(tries, () => once<T>(`${API}${path}`, { method, headers: { authorization: `Bearer ${k}`, ...(body ? { "content-type": "application/json" } : {}), ...headers }, body: body ? JSON.stringify(body) : undefined }, ms, k), recheck)
async function call<T>(id: KeyId, method: string, path: string, body?: unknown, headers: Record<string, string> = {}, tries = 4, ms = 90_000, recheck?: () => void) {
  const k = keyOf(id)
  if (!k) throw new Error(lost(id))
  return send<T>(k, method, path, body, headers, tries, ms, recheck)
}
/** Whether Agent 37 knows this key: one look at the wallet, which costs and changes nothing. */
export const tryKey = (key: string) => send<Billing>(key, "GET", "/billing", undefined, {}, 1, 15_000)

/** Archive orders cannot follow redirects or replay a write on a reused connection.
 * Only a named, positive 404 can establish absence. Never surface provider bodies. */
async function archiveCall(k: KeyId, method: "GET" | "DELETE", id?: string) {
  const key = keyOf(k)
  if (!key) throw new Error(lost(k))
  const url = API + "/instances" + (id ? "/" + encodeURIComponent(id) : "")
  const res = await fetch(url, { method, redirect: "error", keepalive: false, signal: AbortSignal.timeout(15_000),
    headers: { authorization: "Bearer " + key, "cache-control": "no-cache" } })
  if (method === "DELETE" && res.status === 204) return deleted
  const body = await res.json() as Instance & { data?: Instance[]; error?: string | { code?: string } }
  if (res.status === 200 && body && typeof body === "object" && !Array.isArray(body)) return body
  if (method === "GET" && id && res.status === 404 && (body?.error === "not_found" ||
      typeof body?.error === "object" && body.error?.code === "not_found")) return null
  throw new Error("Agent 37 did not confirm this archive request.")
}
export async function archiveList(k: KeyId) {
  const reply = await archiveCall(k, "GET")
  if (!reply || reply === deleted || !Array.isArray(reply.data)) throw new Error("Missing inventory.")
  return reply.data
}
export async function archiveRead(k: KeyId, id: string) {
  const reply = await archiveCall(k, "GET", id)
  if (reply === deleted) throw new Error("Invalid machine.")
  return reply
}
export async function archiveRemove(k: KeyId, id: string) {
  if (!id) throw new Error("Choose one machine.")
  const reply = await archiveCall(k, "DELETE", id)
  return reply === deleted || (reply?.id === id && reply.status === "deleted")
}
export const list = async (k: KeyId) => (await call<{ data: Instance[] }>(k, "GET", "/instances")).data
export const billing = (k: KeyId, interactive = false) => call<Billing>(k, "GET", "/billing", undefined, {}, interactive ? 1 : undefined, interactive ? 15_000 : undefined)
export const usage = (k: KeyId, from: string, to = from) => call<Usage>(k, "GET", `/usage?from=${from}&to=${to}`)
/** The same `once` within a day makes the same machine, so a lost answer never makes a second one. */
export const create = (k: KeyId, body: object, once: string, recheck?: () => void) => call<Instance>(k, "POST", "/instances", body, { "idempotency-key": once }, 4, 180_000, recheck)
/** Right after it fell asleep a machine still writes down its memory, for tens of seconds when it is large. */
const PATIENT = 7
/** Every answer to this start was a refusal, so the machine sleeps on as before. */
export class NotStarted extends Error {
  constructor(public reason: unknown) { super(reason instanceof Error ? reason.message : String(reason)) }
}
export async function start(k: KeyId, id: string, recheck?: () => void) {
  // A lost reply or a server error can hide an accepted start. One of them makes the whole request uncertain.
  let unsure = false
  try {
    return await retry(PATIENT, () => call<Instance>(k, "POST", `/instances/${encodeURIComponent(id)}/start`, undefined, {}, 1, 180_000).catch(e => {
      if (!(e instanceof Refused) || (e.status >= 500 && e.code !== "try_again")) unsure = true
      throw e
    }), recheck)
  } catch (e) { throw unsure ? e : new NotStarted(e) }
}
export async function sleep(k: KeyId, id: string) {
  try {
    const reply = await call<Instance>(k, "POST", `/instances/${encodeURIComponent(id)}/sleep`)
    return reply?.id === id && (reply.status === "sleeping" || reply.status === "stopped")
  } catch (e) {
    // Cleanup can proceed without saved memory. Require positive inventory
    // confirmation before counting it as evidence of sleep.
    if (!(e instanceof Refused && e.code === "memory_not_saved")) throw e
    return false
  }
}
/** "missing" is a 404 for exactly this machine. Every other reply that is no completed deletion is "unsure". */
export async function removal(k: KeyId, id: string, attempts = PATIENT): Promise<"deleted" | "missing" | "unsure"> {
  try {
    const reply = await call<Instance | typeof deleted>(k, "DELETE", `/instances/${encodeURIComponent(id)}`, undefined, {}, attempts)
    return reply === deleted || (reply?.id === id && reply.status === "deleted") ? "deleted" : "unsure"
  } catch (e) {
    if (!(e instanceof Refused && e.status === 404)) throw e
    return "missing" // Already absent is sufficient for cleanup only.
  }
}
/** A shortened fleet list is not enough to confirm an interrupted removal. A read can never wake the worker. */
export async function missingInstance(k: KeyId, id: string) {
  try { await call<Instance>(k, "GET", `/instances/${encodeURIComponent(id)}`, undefined, {}, 1, 10_000) }
  catch (e) { return e instanceof Refused && e.status === 404 && e.code === "not_found" }
  return false
}
export const remove = async (k: KeyId, id: string) => await removal(k, id) === "deleted"

export type Build = { id: string; status: "created" | "building" | "ingesting" | "succeeded" | "failed"; error?: { code: string; message: string } | null; template?: { name: string; revision: number } | null }
/** Builds an image there from a packed folder with a Dockerfile, and gives the id of the build. It costs nothing. */
export async function build(k: KeyId, name: string, packed: Uint8Array, description: string): Promise<string> {
  const b = await call<{ id: string; upload_url: string }>(k, "POST", "/template-builds", { name, size_bytes: packed.byteLength, description })
  // The address is a key by itself: it is told to nobody, also not in an error.
  const put = await fetch(b.upload_url, { method: "PUT", body: packed as BodyInit, signal: AbortSignal.timeout(120_000) }).catch(() => undefined)
  if (!put?.ok) throw new Error(`Agent 37 did not take the parts of the image (${put?.status ?? "no answer"}).`)
  await call(k, "POST", `/template-builds/${encodeURIComponent(b.id)}/start`)
  return b.id
}
export const buildState = (k: KeyId, id: string) => call<Build>(k, "GET", `/template-builds/${encodeURIComponent(id)}`)

/** Sleeping machines that somebody asked something of. elastic.ts wakes them when the limits allow it. */
export const wanted = new Set<string>()

/** One command. The `name` makes a resend give the same run instead of a second one. */
async function command(id: KeyId, instance: string, text: string, ms: number, user?: "root", recheck?: () => void) {
  const k = keyOf(id)
  if (!k) throw new Error(lost(id))
  const body = JSON.stringify({ command: text, name: crypto.randomUUID(), ...(user && { user }) })
  const reply = await retry(5, () => once<{ exit_code: number; stdout: string; stderr: string }>(`${SANDBOX}/instances/${encodeURIComponent(instance)}/exec`, { method: "POST", headers: { "x-agent37-key": k, "content-type": "application/json" }, body }, ms, k), recheck)
  // Validate after transport retries. An ambiguous acknowledgement cannot safely rerun a command.
  if (!Number.isSafeInteger(reply?.exit_code) || typeof reply?.stdout !== "string" || typeof reply?.stderr !== "string")
    throw new Error("Agent 37 returned an incomplete command result.")
  return reply
}

/** Agent 37 cuts what a command says above 512 KB. More than this is left in a file there and fetched in parts. */
const SAID = 380_000
/** Something that only the root of the machine may do, such as installing what a browser needs. */
export const asRoot = (k: KeyId, instance: string, script: string, ms = 300_000) => command(k, instance, `timeout -k 5 ${Math.ceil(ms / 1000)} bash -c ${`'${script.replaceAll("'", `'\\''`)}'`}`, ms + 15_000, "root")

/** Like `run` of an own server: a login shell, the variables as env, and `input` on standard input. */
export async function exec(instance: string, script: string, env: Record<string, string> = {}, input = "", ms = 60_000, recheck?: () => void): Promise<Ran> {
  const rented = all("server").find(s => s.rented?.instance === instance)?.rented, at = rented?.state
  if (!rented) return { ok: false, out: "", err: "Ichor does not know this machine." }
  if (at === "asleep" || at === "leaving") {
    if (at === "asleep") wanted.add(instance)
    return { ok: false, out: "", err: "This rented machine sleeps." }
  }
  const quote = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
  const base64 = (s: string) => Buffer.from(s).toString("base64")
  const exports = Object.entries(env).map(([k, v]) => `export ${k}=${quote(v)}`).join("\n")
  try {
    // Linux refuses one argument above 128 KB, so a long input arrives in parts before the script runs.
    const file = `/tmp/ichor-${crypto.randomUUID()}`
    let data = base64(input)
    // Keep large text input in one request when possible.
    const packed = data.length > 60_000 && data.length <= 24_000_000 ? gzipSync(input, { level: 1 }).toString("base64") : undefined
    const zipped = !!packed && packed.length < data.length
    if (zipped) data = packed!
    const decode = zipped ? "base64 -d | gzip -dc" : "base64 -d"
    const parts = data.length > 60_000
    for (let i = 0; parts && i < data.length; i += 60_000) {
      const r = await command(rented.key, instance, `umask 077; printf %s ${data.slice(i, i + 60_000)} >> ${file}`, ms, undefined, recheck)
      if (r.exit_code !== 0) return { ok: false, out: "", err: r.stderr.slice(-500) }
    }
    if (parts) data = ""
    const seconds = Math.ceil(ms / 1000), mark = `@long-${crypto.randomUUID()}`
    const r = await command(rented.key, instance, `umask 077; d=$(mktemp -d /tmp/ichor-XXXXXXXXXX) || exit 1; ${parts ? `${decode} < ${file} > $d/i; ok=$?; rm -f ${file}; test "$ok" = 0` : `printf %s '${data}' | ${decode} > $d/i`} || { rm -rf $d; exit 1; }; printf %s '${base64(`${exports}\n${script}`)}' | base64 -d > $d/s; timeout -k 5 ${seconds} bash -l $d/s < $d/i > $d/o; c=$?; n=$(wc -c < $d/o); if [ "$n" -le ${SAID} ]; then cat $d/o; rm -rf $d; elif [ "$n" -le 16777216 ] && gzip -1c $d/o > $d/z && [ "$(wc -c < $d/z)" -le ${SAID} ]; then echo "${mark} $n gzip"; base64 -w0 $d/z; rm -rf $d; else echo "${mark} $n $d/o"; fi; exit $c`, ms + 15_000, undefined, recheck)
    const header = r.stdout.startsWith(mark) ? r.stdout.split("\n", 1)[0]! : ""
    if (header.endsWith(" gzip")) {
      const length = Number(header.split(" ")[1])
      const bytes = gunzipSync(Buffer.from(r.stdout.slice(header.length + 1), "base64"), { maxOutputLength: 16_777_216 })
      if (bytes.length !== length) throw new Error("Incomplete compressed command output.")
      r.stdout = bytes.toString()
    }
    const long = header && !header.endsWith(" gzip") ? header.trim().split(" ") : undefined
    let out = r.stdout
    if (long) {
      const [, size, path] = long, bytes = Number(size)
      if (!Number.isSafeInteger(bytes) || bytes <= 0 || !path || !/^\/tmp\/ichor-[a-zA-Z0-9]{10}\/o$/.test(path)) {
        return { ok: false, out: "", err: "Invalid download details." }
      }
      const parts: Buffer[] = []
      let next = 0, failed = false
      // Finish outstanding reads before removing the file, even if a sibling failed.
      const read = async () => {
        while (!failed && next < bytes) {
          const at = next
          next += SAID
          try {
            const x = await command(rented.key, instance, `tail -c +${at + 1} ${path} | head -c ${SAID} | base64 | tr -d '\\n'`, 60_000)
            const part = Buffer.from(x.stdout, "base64")
            if (x.exit_code !== 0 || part.length !== Math.min(SAID, bytes - at)) throw new Error("Incomplete command output.")
            parts[at / SAID] = part
          } catch (e) { failed = true; throw e }
        }
      }
      const results = await Promise.allSettled([read(), read(), read()])
      void command(rented.key, instance, `rm -rf "$(dirname ${path})"`, 30_000).catch(() => {})
      const error = results.find(r => r.status === "rejected")
      if (error) throw error.reason
      out = Buffer.concat(parts).toString()
    }
    return { ok: r.exit_code === 0, out, err: r.exit_code === 124 || r.exit_code === 137 ? "It took too long." : r.stderr.trim().split("\n").slice(-4).join("\n") }
  } catch (e) {
    return { ok: false, out: "", err: e instanceof Error ? e.message : String(e) }
  }
}
