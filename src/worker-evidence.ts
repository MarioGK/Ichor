import type { Database } from "bun:sqlite"
import type { WorkerProjection } from "./t3-projection.ts"

/** Worker-only support for recovery probes. Never send local diagnostics or file contents back. */
export function workerEvidence({ fs, path }: WorkerProjection) {
  function check(ok: unknown) { if (!ok) throw Error() }
  function id(value: unknown): string {
    if (typeof value !== "string" || !value.trim()) throw Error()
    return value
  }
  function object(value: unknown): Record<string, unknown> {
    if (!value || typeof value !== "object" || Array.isArray(value)) throw Error()
    return value as Record<string, unknown>
  }
  function record(raw: unknown) {
    const text = id(raw), value = object(JSON.parse(text))
    // JSON.parse alone silently keeps the last of two contradictory keys.
    const stack: Set<string>[] = []
    for (const match of text.matchAll(/"(?:[^"\\]|\\.)*"(\s*:)?|[{}]/g)) {
      if (match[0] === "{") stack.push(new Set())
      else if (match[0] === "}") stack.pop()
      else if (match[1]) {
        const key = JSON.parse(match[0].slice(0, -match[1].length))
        const fields = stack.at(-1)!
        check(!fields.has(key))
        fields.add(key)
      }
    }
    return value
  }
  function one<T>(rows: T[]): T {
    if (rows.length !== 1) throw Error()
    return rows[0]!
  }
  function query(db: Database) {
    return <T extends unknown[] = unknown[]>(sql: string, ...args: (string | number)[]) =>
      db.query(sql).values(...args) as T[]
  }
  const sha = (text: string | Uint8Array) => new Bun.CryptoHasher("sha256").update(text).digest("hex")
  // Existing receipts use ASCII JSON arrays with a space following each separator.
  function receiptBytes(value: unknown): string {
    if (Array.isArray(value)) return "[" + value.map(receiptBytes).join(", ") + "]"
    check(value === null || typeof value === "string" || Number.isSafeInteger(value))
    return JSON.stringify(value).replace(/[\u007f-\uffff]/g, c => "\\u" + c.charCodeAt(0).toString(16).padStart(4, "0"))
  }
  function identity(file: string) {
    const stat = fs.statSync(file)
    check(Number.isSafeInteger(stat.dev) && Number.isSafeInteger(stat.ino))
    return [stat.dev, stat.ino]
  }
  function same(a: string, b: string) {
    const x = fs.statSync(a, { bigint: true }), y = fs.statSync(b, { bigint: true })
    return x.dev === y.dev && x.ino === y.ino
  }
  function absent(file: string) {
    check(fs.lstatSync(file, { throwIfNoEntry: false }) === undefined)
  }
  function entries(folder: string) {
    if (!fs.lstatSync(folder, { throwIfNoEntry: false })) return []
    check(fs.realpathSync(folder) === folder)
    return fs.readdirSync(folder).map(name => path.join(folder, name))
  }
  function command(args: string[], cwd = process.cwd(), timeout = 10_000) {
    const result = Bun.spawnSync(args, { cwd, stdout: "pipe", stderr: "pipe", timeout })
    check(result.success && !result.stderr.length)
    return new TextDecoder("utf-8", { fatal: true }).decode(result.stdout)
  }
  function noSubmission(conflict: (arg: string) => boolean) {
    check(fs.statSync("/proc/self/cmdline").isFile())
    for (const pid of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(pid)) continue
      try {
        if (fs.statSync("/proc/" + pid).uid !== process.getuid!()) continue
        const args = fs.readFileSync("/proc/" + pid + "/cmdline").toString().split("\0")
        check(!args.some(conflict))
      } catch (e) {
        if (!["ENOENT", "ESRCH"].includes((e as NodeJS.ErrnoException).code ?? "")) throw e
      }
    }
  }
  return { check, id, object, record, one, query, sha, receiptBytes, identity, same, absent, entries, command, noSubmission }
}
export type WorkerEvidence = ReturnType<typeof workerEvidence>
