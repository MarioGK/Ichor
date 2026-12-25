/** Web Push protocol: VAPID (RFC 8292), aes128gcm encryption (RFC 8291 & 8188), endpoint allowlist and HTTP send. */
import { createHash } from "node:crypto"

export type VapidKeys = { publicKey: string; privateKey: JsonWebKey }
export type Subscription = { endpoint: string; p256dh: string; auth: string }
export type Urgency = "very-low" | "low" | "normal" | "high"

const enc = new TextEncoder()
const KEY_INFO = enc.encode("WebPush: info\0")
const CEK_INFO = enc.encode("Content-Encoding: aes128gcm\0")
const NONCE_INFO = enc.encode("Content-Encoding: nonce\0")
const MAX_TTL_SEC = 12 * 3600

export const b64url = (bytes: Uint8Array | string) =>
  Buffer.from(typeof bytes === "string" ? enc.encode(bytes) : bytes).toString("base64url")

export function fromB64(s: string): Uint8Array | undefined {
  if (typeof s !== "string" || !s || !/^[A-Za-z0-9+/_-]+={0,2}$/.test(s)) return
  const std = s.replaceAll("-", "+").replaceAll("_", "/")
  const pad = std.length % 4 ? "=".repeat(4 - (std.length % 4)) : ""
  const out = new Uint8Array(Buffer.from(std + pad, "base64"))
  return out.length ? out : undefined
}

function concat(...parts: Uint8Array[]) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let at = 0
  for (const p of parts) { out.set(p, at); at += p.length }
  return out
}

/** The host of a push endpoint when it belongs to an allowed push service, else undefined. */
export function pushHost(endpoint: string): string | undefined {
  if (typeof endpoint !== "string" || !endpoint || endpoint.length > 2_000 || /[\x00-\x20\x7f\\]/.test(endpoint)) return
  let u: URL
  try { u = new URL(endpoint) } catch { return }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return
  // Reject explicit default ports (:443), credentials, or percent-encoded hostnames in the raw authority.
  const auth = endpoint.slice(8).split(/[/?#]/, 1)[0] ?? ""
  const host = u.hostname
  if (!auth || auth.toLowerCase() !== host) return
  if (host === "fcm.googleapis.com" || host === "jmt17.google.com" || host === "updates.push.services.mozilla.com" || host === "web.push.apple.com") return host
  if (/^[a-z0-9-]+\.push\.apple\.com$/.test(host)) return host
  if (/^[a-z0-9-]+\.notify\.windows\.com$/.test(host)) return host
}

/** Generates a new ECDSA P-256 VAPID key pair. */
export async function makeVapid(): Promise<VapidKeys> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"])
  const publicKey = b64url(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)))
  const privateKey = await crypto.subtle.exportKey("jwk", pair.privateKey)
  return { publicKey, privateKey }
}

const signingKeys = new Map<string, Promise<CryptoKey>>()
function importVapid(keys: VapidKeys): Promise<CryptoKey> {
  let k = signingKeys.get(keys.publicKey)
  if (!k) {
    k = crypto.subtle.importKey("jwk", keys.privateKey, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"])
    signingKeys.set(keys.publicKey, k)
  }
  return k
}

/** Signs a VAPID JWT (RFC 8292). `sub` is the https origin of Ichor or mailto:ichor@example.com. */
export async function vapidToken(keys: VapidKeys, endpoint: string, subject: string, ttlSeconds = MAX_TTL_SEC): Promise<string> {
  if (!pushHost(endpoint)) throw new Error("Refused push endpoint.")
  const aud = new URL(endpoint).origin
  const sub = subject.startsWith("https://") ? new URL(subject).origin : "mailto:ichor@example.com"
  const exp = Math.floor(Date.now() / 1000) + Math.min(MAX_TTL_SEC, Math.max(60, Math.floor(ttlSeconds)))
  const body = `${b64url(JSON.stringify({ typ: "JWT", alg: "ES256" }))}.${b64url(JSON.stringify({ aud, exp, sub }))}`
  const sig = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, await importVapid(keys), enc.encode(body))
  return `${body}.${b64url(new Uint8Array(sig))}`
}

/** Validates a browser's P-256 public key and 16-byte auth secret, returning normalized base64url strings. */
export async function validKeys(p256dh: string, auth: string): Promise<{ p256dh: string; auth: string } | undefined> {
  const pub = fromB64(p256dh), secret = fromB64(auth)
  if (!pub || pub.length !== 65 || pub[0] !== 4 || !secret || secret.length !== 16) return
  try {
    await crypto.subtle.importKey("raw", pub as BufferSource, { name: "ECDH", namedCurve: "P-256" }, false, [])
    return { p256dh: b64url(pub), auth: b64url(secret) }
  } catch { return }
}

async function hkdf(ikm: Uint8Array, salt: Uint8Array, info: Uint8Array, bytes: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", ikm as BufferSource, "HKDF", false, ["deriveBits"])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: salt as BufferSource, info: info as BufferSource }, key, bytes * 8))
}

/** Encrypts a payload with caller-supplied ephemeral key and salt (RFC 8291 & 8188). Exported for test vectors. */
export async function encryptWith(plaintext: Uint8Array, uaPublic: Uint8Array, authSecret: Uint8Array, asPair: CryptoKeyPair, salt: Uint8Array): Promise<Uint8Array> {
  const uaKey = await crypto.subtle.importKey("raw", uaPublic as BufferSource, { name: "ECDH", namedCurve: "P-256" }, false, [])
  const asPublic = new Uint8Array(await crypto.subtle.exportKey("raw", asPair.publicKey))
  const ecdh = new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: uaKey }, asPair.privateKey, 256))
  const ikm = await hkdf(ecdh, authSecret, concat(KEY_INFO, uaPublic, asPublic), 32)
  const cek = await hkdf(ikm, salt, CEK_INFO, 16)
  const nonce = await hkdf(ikm, salt, NONCE_INFO, 12)
  const padded = concat(plaintext, new Uint8Array([2]))
  const aes = await crypto.subtle.importKey("raw", cek as BufferSource, "AES-GCM", false, ["encrypt"])
  const cipher = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce as BufferSource, tagLength: 128 }, aes, padded as BufferSource))
  const rs = Math.max(4096, cipher.length)
  const header = new Uint8Array(86)
  header.set(salt, 0)
  new DataView(header.buffer).setUint32(16, rs, false)
  header[20] = asPublic.length
  header.set(asPublic, 21)
  return concat(header, cipher)
}

/** Encrypts a Web Push payload with aes128gcm (RFC 8291 & 8188). */
export async function encrypt(payload: string | Uint8Array, p256dh: string, auth: string): Promise<Uint8Array> {
  const uaPublic = fromB64(p256dh), authSecret = fromB64(auth)
  if (!uaPublic || uaPublic.length !== 65 || uaPublic[0] !== 4 || !authSecret || authSecret.length !== 16) throw new Error("Invalid push keys.")
  const asPair = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])
  const salt = crypto.getRandomValues(new Uint8Array(16))
  return encryptWith(typeof payload === "string" ? enc.encode(payload) : payload, uaPublic, authSecret, asPair, salt)
}

/** Topic header value: 32 base64url characters hashed from the notification tag. */
export const topic = (tag: string) => createHash("sha256").update(tag).digest("base64url").slice(0, 32)

/** Sends one encrypted Web Push message. Returns HTTP status, or 0 for no answer. Never follows redirects. */
export async function send(
  sub: Subscription,
  payload: string | Uint8Array,
  opts: { keys: VapidKeys; subject: string; tag: string; urgency?: Urgency; ttl?: number; fetch?: typeof fetch },
): Promise<number> {
  const host = pushHost(sub.endpoint)
  if (!host) throw new Error("Refused push endpoint.")
  const jwt = await vapidToken(opts.keys, sub.endpoint, opts.subject)
  const body = await encrypt(payload, sub.p256dh, sub.auth)
  const u = new URL(sub.endpoint)
  // In local smoke tests only, route already-validated push URLs to a loopback fake push server.
  const testBase = process.env.ICHOR_EMPTY && /^http:\/\/127\.0\.0\.1:\d+$/.test(process.env.ICHOR_PUSH_URL ?? "") ? process.env.ICHOR_PUSH_URL : ""
  const target = testBase ? `${testBase}/${host}${u.pathname}${u.search}` : sub.endpoint
  try {
    const r = await (opts.fetch ?? fetch)(target, {
      method: "POST",
      body: body as BodyInit,
      headers: {
        authorization: `vapid t=${jwt}, k=${opts.keys.publicKey}`,
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(opts.ttl ?? 86_400),
        urgency: opts.urgency ?? "normal",
        topic: topic(opts.tag),
      },
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    })
    return r.status
  } catch {
    return 0
  }
}
