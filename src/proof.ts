/** Pictures named by an agent as proof: checked on the server, fetched safely, and kept as private media. */
import { looksSecret } from "./leaders.ts"
import { keep, sniff } from "./media.ts"
import { run } from "./servers.ts"
import { get } from "./store.ts"
import type { Run } from "./types.ts"

const MOST_BYTES = 5 * 1024 * 1024
const KINDS = new Set(["image/png", "image/jpeg", "image/webp", "image/gif", "image/avif"])

export type Shot = { id: string; what: string }

type Kept = readonly { by: string; n?: number }[]
/** All pictures that one quest keeps, whatever happens. */
export const MOST_SHOTS = 32

/**
 * How many pictures of a task are kept: up to 3 while the builders have fewer than 5, later still 1.
 * Never 0 for a task without one: its picture can be the proof that it needs, and then it could never pass.
 */
export function taskRoom(shots: Kept, n: number): number {
  if (shots.some(s => s.by === "builder" && s.n === n)) return 0
  const built = shots.filter(s => s.by === "builder").length
  return Math.max(0, Math.min(Math.max(1, Math.min(3, 5 - built)), MOST_SHOTS - shots.length))
}

/** How many pictures of the Angel are kept in this round: up to 8 in all, and never fewer than 3. */
export const angelRoom = (shots: Kept): number => Math.max(0, Math.min(Math.max(3, 8 - shots.length), MOST_SHOTS - shots.length))

/** Reads one picture from a server after checking its real path, size and first bytes. */
const FETCH = `case "$FILE" in
  /*) ;;
  *) printf '\\n@no not an absolute path\\n'; exit 0 ;;
esac
real=$(realpath -e -- "$FILE" 2>/dev/null) || { printf '\\n@no file not found\\n'; exit 0; }
[ -f "$real" ] && [ -r "$real" ] || { printf '\\n@no not a readable file\\n'; exit 0; }
case "$real" in
  *$'\\n'*) printf '\\n@no bad path\\n'; exit 0 ;;
esac
ok=
for root in "$HOME/ichor" "\${T3CODE_HOME:-$HOME/.t3}/worktrees" "/tmp"; do
  r=$(realpath -e -- "$root" 2>/dev/null) || continue
  case "$real" in
    "$r"/*)
      rel=\${real#"$r"/}
      case "/$rel" in
        */.*) printf '\\n@no hidden\\n'; exit 0 ;;
      esac
      ok=1
      break
      ;;
  esac
done
[ -n "$ok" ] || { printf '\\n@no outside allowed folders\\n'; exit 0; }
size=$(wc -c < "$real" | tr -d '[:space:]')
[ -n "$size" ] && [ "$size" -gt 0 ] || { printf '\\n@no empty\\n'; exit 0; }
[ "$size" -le ${MOST_BYTES} ] || { printf '\\n@no too large (%s bytes)\\n' "$size"; exit 0; }
head=$(od -An -tx1 -N 12 -- "$real" | tr -d ' \\n\\r\\t')
case "$head" in
  89504e470d0a1a0a*|ffd8ff*|474946383761*|474946383961*|52494646????????57454250*|????????6674797061766966*) ;;
  *) printf '\\n@no not a picture\\n'; exit 0 ;;
esac
printf '\\n@real %s\\n@size %s\\n@begin\\n' "$real" "$size"
base64 < "$real" | tr -d '\\n\\r'
printf '\\n@end\\n'`

function caption(x: unknown): string {
  if (typeof x !== "string") return ""
  const kept = x.slice(0, 4_000).split(/\r?\n/).filter(l => !looksSecret(l)).join("\n").trim()
  return looksSecret(kept) ? "" : kept.slice(0, 200).trim()
}

function entry(x: unknown): { file: string; what: string } | undefined {
  if (typeof x === "string") return { file: x.trim(), what: "" }
  if (x && typeof x === "object" && typeof (x as { file?: unknown }).file === "string")
    return { file: (x as { file: string }).file.trim(), what: caption((x as { what?: unknown }).what) }
}

/** Takes pictures named by an agent over from the server of `from` into media. Never throws. */
export async function pictures(from: Run, project: string, wanted: unknown, most = 8): Promise<Shot[]> {
  const limit = Math.max(0, Math.floor(Number(most) || 0))
  if (!limit || !Array.isArray(wanted)) return []
  const s = get("server", from.server)
  if (!s) { console.warn(`Proof skipped: server ${from.server} is gone.`); return [] }
  const out: Shot[] = []
  const seenRaw = new Set<string>()
  const seenReal = new Set<string>()
  const cap = Math.min(wanted.length, Math.max(limit * 4, 32))
  for (let i = 0; i < cap && out.length < limit; i++) {
    try {
      const item = entry(wanted[i])
      if (!item || !item.file) { console.warn("Proof skipped: missing file path."); continue }
      if (!item.file.startsWith("/") || /[\0\r\n]/.test(item.file) || item.file.length > 4096) {
        console.warn("Proof skipped: invalid path:", item.file.slice(0, 120))
        continue
      }
      if (seenRaw.has(item.file)) continue
      seenRaw.add(item.file)
      const r = await run(s, FETCH, { FILE: item.file }, "", 60_000)
      const no = /^@no (.*)$/m.exec(r.out)?.[1]
      if (no) { console.warn(`Proof skipped (${item.file}): ${no}`); continue }
      if (!r.ok) { console.warn(`Proof skipped (${item.file}): ${r.err || "command failed"}`); continue }
      const real = /^@real (.*)$/m.exec(r.out)?.[1]
      const size = Number(/^@size (\d+)$/m.exec(r.out)?.[1])
      const begin = r.out.indexOf("\n@begin\n")
      const end = begin < 0 ? -1 : r.out.indexOf("\n@end\n", begin + 8)
      if (!real || !Number.isInteger(size) || size <= 0 || size > MOST_BYTES || begin < 0 || end < 0) {
        console.warn(`Proof skipped (${item.file}): incomplete answer from ${s.id}`)
        continue
      }
      if (seenReal.has(real)) continue
      const b64 = r.out.slice(begin + 8, end)
      if (!b64 || b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
        console.warn(`Proof skipped (${item.file}): broken base64 from ${s.id}`)
        continue
      }
      const data = Buffer.from(b64, "base64")
      if (data.byteLength !== size) {
        console.warn(`Proof skipped (${item.file}): got ${data.byteLength} of ${size} bytes`)
        continue
      }
      const type = sniff(data.subarray(0, 4096))
      if (!type || !KINDS.has(type)) {
        console.warn(`Proof skipped (${item.file}): refused type ${type ?? "unknown"}`)
        continue
      }
      seenReal.add(real)
      const name = real.slice(real.lastIndexOf("/") + 1) || "shot"
      const media = await keep(data, { name, by: "ichor", project })
      out.push({ id: media.id, what: item.what })
    } catch (e) {
      console.warn("Proof skipped:", e instanceof Error ? e.message : String(e))
    }
  }
  return out
}
