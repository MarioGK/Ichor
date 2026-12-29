/** Ship only the requested reader to a worker. No package installation, build or checkout configuration. */
export const workerBun = `
ichor_bun() {
  local bin
  for bin in "\${ICHOR_RT:-}" "$HOME/.bun/bin/bun" "$(type -P bun)" "$HOME/.local/share/mise/shims/bun"; do
    [ -n "$bin" ] && [ -x "$bin" ] || continue
    "$bin" --no-install --no-env-file --config=/dev/null "$@"
    return $?
  done
  return 127
}`

/** Worker-local T3 projections belong to T3 Code. Ichor never creates, migrates or writes them. */
export function projection() {
  const { Database } = require("bun:sqlite") as typeof import("bun:sqlite")
  const fs = require("node:fs") as typeof import("node:fs")
  const path = require("node:path") as typeof import("node:path")
  const env = process.env
  const home = path.resolve(env.T3CODE_HOME || path.join(env.HOME!, ".t3"))
  const data = path.join(home, "userdata"), file = path.join(data, "statev2.sqlite")
  const P = "orchestration_v2_projection_"
  function open(timeout = 1000) {
    const db = new Database(file, { readonly: true, create: false, strict: true })
    try {
      db.exec(`PRAGMA query_only=ON; PRAGMA busy_timeout=${timeout}; BEGIN`)
      return db
    } catch (error) {
      db.close()
      throw error
    }
  }
  function stamp(value: unknown) {
    if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,9})?(?:Z|[+-]\d\d:\d\d)$/.test(value)) throw Error()
    const day = value.slice(0, 10)
    const ms = Date.parse(value)
    if (value.startsWith("0000") || value.slice(11, 13) > "23" || !Number.isFinite(ms) ||
        new Date(day).toISOString().slice(0, 10) !== day) throw Error()
    return ms
  }
  return { env, fs, path, home, data, file, P, open, stamp }
}

export type WorkerProjection = ReturnType<typeof projection>

/** These functions travel as Bun's emitted JavaScript. Pass every dependency explicitly. */
export function workerCode(reader: (tools: WorkerProjection) => unknown, ...helpers: Function[]) {
  return [projection, ...helpers, `await (${reader})(projection())`].join("\n")
}

export function workerProbe(reader: (tools: WorkerProjection) => unknown, ...helpers: Function[]) {
  const source = workerCode(reader, ...helpers)
  return `${workerBun}
ichor_bun -e '${source.replaceAll("'", "'\\''")}' 2>/dev/null`
}
