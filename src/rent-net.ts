/**
 * Rented machines in the owner's own network (Tailscale). At each start Ichor makes one key that works once, for a few minutes, only for
 * tag:agent37, and hands that to the machine. The login that makes such keys stays with Ichor. The machine runs Tailscale as an ordinary
 * program and keeps nothing of it: after a sleep it joins anew, and before a sleep and before it is deleted it leaves.
 * The work does not need the network: models and GitHub go through the relay, so a join that fails is only told.
 */
import { existsSync, readFileSync } from "node:fs"
import { dirname, join as path } from "node:path"
import * as a37 from "./agent37.ts"
import { get, save, secret } from "./store.ts"
import { waitUpTo } from "./wait-up-to.ts"

const API = process.env.TAILSCALE_URL ?? "https://api.tailscale.com/api/v2", TAG = "tag:agent37", VERSION = "1.106.6"
/** So long a key may wait until it is used. */
const KEY_S = 300
/** After a join that failed the next try comes so much later. Transient warm-up errors retry sooner. */
export const timing = { again: 10 * 60_000, warmUpAgain: 60_000 }
const isWarmUp = (why: string) => /\b503\b.*\btry_again\b|not on this host right now/i.test(why)

/** The login lies beside the other secrets, also where the program that starts Ichor does not know it yet. */
function login(name: "TAILSCALE_ID" | "TAILSCALE_SECRET") {
  const beside = process.env.AGENT37_KEY_FILE && path(dirname(process.env.AGENT37_KEY_FILE), name.toLowerCase())
  return secret(name) ?? (beside && existsSync(beside) ? readFileSync(beside, "utf8").trim() || undefined : undefined)
}
export const known = () => !!login("TAILSCALE_ID") && !!login("TAILSCALE_SECRET")
const clean = (x: string) => { let out = x.replace(/tskey-[\w-]+/g, "[hidden]"); for (const n of ["TAILSCALE_ID", "TAILSCALE_SECRET"] as const) { const v = login(n); if (v) out = out.replaceAll(v, "[hidden]") } return out }

async function ask(what: string, url: string, init: RequestInit) {
  const r = await fetch(`${API}${url}`, { ...init, signal: AbortSignal.timeout(15_000) }), body = await r.json().catch(() => ({})) as Record<string, any>
  if (!r.ok) throw new Error(`Tailscale gave no ${what} (${r.status}${body.message ? `, ${body.message}` : ""}).`)
  return body
}
/** A key for one start of one machine. */
async function key(name: string): Promise<string> {
  const t = await ask("access", "/oauth/token", { method: "POST", body: new URLSearchParams({ client_id: login("TAILSCALE_ID")!, client_secret: login("TAILSCALE_SECRET")!, scope: "auth_keys", tags: TAG }) })
  const k = await ask("key", "/tailnet/-/keys", {
    method: "POST", headers: { authorization: `Bearer ${t.access_token}`, "content-type": "application/json" },
    body: JSON.stringify({ capabilities: { devices: { create: { reusable: false, ephemeral: true, preauthorized: true, tags: [TAG] } } }, expirySeconds: KEY_S, description: `Ichor ${name}` }),
  })
  return String(k.key)
}

/** No server for SSH, no names and no routes of the network. What runs there reaches the network through 127.0.0.1:1055 (SOCKS5 and HTTP). */
const JOIN = `set -e
umask 077
k=$TS_KEY; unset TS_KEY; d=~/.ichor/net; mkdir -p "$d"
if command -v tailscaled >/dev/null; then b=$(dirname "$(command -v tailscaled)"); else
  b=$d/$TS_VERSION; [ -x "$b/tailscaled" ] || { mkdir -p "$b"; curl -fsSL --retry 3 -m 60 "https://pkgs.tailscale.com/stable/tailscale_\${TS_VERSION}_amd64.tgz" | tar xz -C "$b" --strip-components=1; }
fi
ln -sfn "$b" "$d/bin"
p=$(cat "$d/pid" 2>/dev/null || true); [ -z "$p" ] || [ "$(cat /proc/$p/comm 2>/dev/null)" != tailscaled ] || { kill "$p"; sleep 1; }
rm -f "$d/sock"
nohup setsid "$b/tailscaled" --tun=userspace-networking --state=mem: --socket="$d/sock" --port=0 --socks5-server=127.0.0.1:1055 --outbound-http-proxy-listen=127.0.0.1:1055 --no-logs-no-support >"$d/log" 2>&1 </dev/null &
echo $! > "$d/pid"
for i in $(seq 50); do [ -S "$d/sock" ] && break; sleep 0.2; done
trap 'rm -f "$d/key"' EXIT
printf %s "$k" > "$d/key"
"$b/tailscale" --socket="$d/sock" up --auth-key="file:$d/key" --hostname="$TS_NAME" --accept-dns=false --accept-routes=false --ssh=false --timeout=40s >/dev/null
"$b/tailscale" --socket="$d/sock" ip -4`
const LEAVE = `d=~/.ichor/net; [ -S "$d/sock" ] || exit 0
timeout 6 "$d/bin/tailscale" --socket="$d/sock" logout; kill "$(cat "$d/pid")" 2>/dev/null; rm -f "$d/sock" "$d/pid"`

const joining = new Set<string>()
const note = (id: string, instance: string, net: { ip?: string; why?: string; at: number } | undefined) => {
  const s = get("server", id)
  // It may be another machine by now, or asleep again.
  if (s?.rented?.instance === instance && s.rented.state !== "asleep") save("server", { ...s, rented: { ...s.rented, net } })
}
/** Joins, beside whatever else happens at the start. Never throws and is never waited for. */
export async function join(id: string) {
  const instance = get("server", id)?.rented?.instance
  if (!instance || !known() || joining.has(id)) return
  joining.add(id)
  try {
    const r = await a37.exec(instance, JOIN, { TS_KEY: await key(id), TS_NAME: id, TS_VERSION: VERSION }, "", 120_000), ip = /^100\.[\d.]+$/m.exec(r.out)?.[0]
    if (!r.ok || !ip) throw new Error(r.err || "Tailscale gave the machine no address.")
    note(id, instance, { ip, at: Date.now() })
  } catch (e) {
    const why = clean(e instanceof Error ? e.message : String(e)).slice(0, 300)
    const prev = get("server", id)?.rented?.net
    const warmUp = isWarmUp(why)
    if (warmUp && !(prev?.why && isWarmUp(prev.why))) console.warn("Agent 37:", id, "is warming up before joining the network.", why)
    else console.error("Agent 37:", id, "is not in the network.", why)
    note(id, instance, { why, at: Date.now() })
  } finally { joining.delete(id) }
}
/** For a machine that was awake before Ichor started, and again after a join that failed. */
export function look(now: number, awake: { id: string; rented: { net?: { ip?: string; why?: string; at: number } } }[]) {
  if (known()) for (const s of awake) {
    if (s.rented.net?.ip) continue
    const delay = s.rented.net?.why && isWarmUp(s.rented.net.why) ? timing.warmUpAgain : timing.again
    if (now - (s.rented.net?.at ?? 0) > delay) void join(s.id)
  }
}
/** Before it sleeps or is deleted. A machine that does not answer is taken out by Tailscale itself, because it is ephemeral. */
export async function leave(instance: string, ip: string | undefined) {
  if (ip) await waitUpTo(a37.exec(instance, LEAVE, {}, "", 10_000), 10_000).catch(() => {})
}
