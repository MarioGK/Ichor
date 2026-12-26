/** Gzipped transcript storage (TerraScale bucket or local folder, never as a doc kind or media). */
import { mkdirSync } from "node:fs"
import { open, rename, rm } from "node:fs/promises"
import { automationPaused, home, terrascale } from "../store.ts"
import { TRANSCRIPT_ID_RE, type StoredTranscript } from "./types.ts"

const dir = `${home}/transcripts`
mkdirSync(dir, { recursive: true, mode: 0o700 })
// TerraScale takes no "-" in the name of a bucket.
const BUCKET = "ichor_transcripts"

let madeBucket: Promise<void> | undefined
function bucket() {
  madeBucket ??= terrascale!.files().createBucket(BUCKET).then(r => {
    if (!r.ok && r.error.status !== 409) throw new Error(`TerraScale Files does not give a bucket: ${r.error.code}`)
  }).catch(e => { madeBucket = undefined; throw e })
  return madeBucket.then(() => terrascale!.files().bucket(BUCKET))
}

export async function writeTranscriptFile(id: string, data: StoredTranscript): Promise<void> {
  if (!TRANSCRIPT_ID_RE.test(id)) throw new Error("Invalid transcript id.")
  const gz = Bun.gzipSync(Buffer.from(JSON.stringify(data), "utf8"))
  if (terrascale) {
    const put = await (await bucket()).put(id, gz, { contentType: "application/gzip" })
    if (!put.ok) throw new Error(`TerraScale Files took no transcript: ${put.error.code}`)
    return
  }
  const dest = `${dir}/${id}`
  const part = `${dir}/${id}.${process.pid}.${Math.random().toString(36).slice(2)}.part`
  try {
    const f = await open(part, "w", 0o600)
    try {
      for (let at = 0; at < gz.byteLength;) at += (await f.write(gz, at)).bytesWritten
    } finally { await f.close() }
    await rename(part, dest)
  } finally { await rm(part, { force: true }) }
}

export async function readTranscriptFile(id: string | undefined): Promise<StoredTranscript | undefined> {
  if (!id || !TRANSCRIPT_ID_RE.test(id)) return
  let bytes: Uint8Array<ArrayBuffer> | undefined
  if (terrascale) {
    // A paused page may read a saved object, but opening it must never provision storage.
    const saved = automationPaused ? terrascale.files().bucket(BUCKET) : await bucket()
    const r = await saved.get(id, {}).catch(() => undefined)
    if (r?.ok && r.data.body) {
      bytes = new Uint8Array(await new Response(r.data.body).arrayBuffer())
    }
  }
  if (!bytes) {
    const file = Bun.file(`${dir}/${id}`)
    if (await file.exists()) bytes = new Uint8Array(await file.arrayBuffer())
  }
  if (!bytes) return
  try {
    const json = new TextDecoder().decode(Bun.gunzipSync(bytes))
    const parsed = JSON.parse(json) as StoredTranscript
    if (parsed && Array.isArray(parsed.messages)) return parsed
  } catch (e) {
    console.warn(`Transcript ${id} could not be read:`, e instanceof Error ? e.message : e)
  }
}

export async function deleteTranscriptFile(id: string | undefined): Promise<void> {
  if (!id || !TRANSCRIPT_ID_RE.test(id)) return
  if (terrascale) {
    await (await bucket()).delete(id).catch(() => {})
  }
  await rm(`${dir}/${id}`, { force: true }).catch(() => {})
}
