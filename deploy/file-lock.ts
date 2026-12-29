import { dlopen } from "bun:ffi"
import { closeSync, fstatSync, ftruncateSync, mkdirSync, openSync, readFileSync, statSync, writeSync } from "node:fs"
import { dirname } from "node:path"

const EXCLUSIVE_NOW = 2 | 4
let flock: ((fd: number, how: number) => number) | undefined

function load() {
  const names = process.platform === "darwin" ? ["libSystem.B.dylib"]
    : ["libc.so.6", `libc.musl-${process.arch === "arm64" ? "aarch64" : "x86_64"}.so.1`]
  for (const name of names) try {
    return dlopen(name, { flock: { args: ["i32", "i32"], returns: "i32" } }).symbols.flock
  } catch {}
  throw new Error(`This system (${process.platform}) offers no flock. Run compiles on Linux or macOS.`)
}

export type Lock = { free(): void }

export function tryLock(file: string, note = `process ${process.pid}`): Lock | undefined {
  flock ??= load()
  mkdirSync(dirname(file), { recursive: true })
  const fd = openSync(file, "a+")
  let mine = false
  try {
    if (flock(fd, EXCLUSIVE_NOW) !== 0 || statSync(file, { throwIfNoEntry: false })?.ino !== fstatSync(fd).ino) return
    ftruncateSync(fd)
    writeSync(fd, `${note}\n`)
    mine = true
  } finally { if (!mine) closeSync(fd) }
  let held = true
  return { free() { if (held) { held = false; closeSync(fd) } } }
}

export class Busy extends Error {}

export async function lock(file: string, note: string, patience: number, waiting?: () => void): Promise<Lock> {
  if (!Number.isFinite(patience) || patience < 0) throw new RangeError("Invalid compiler wait time")
  for (const began = Date.now(); ; await Bun.sleep(100)) {
    const got = tryLock(file, note)
    if (got) return got
    if (Date.now() - began >= patience) {
      let holder = ""
      try { holder = readFileSync(file, "utf8").trim() } catch {}
      throw new Busy(`${holder || "Another process"} still holds ${file} after ${Math.round((Date.now() - began) / 1000)} s.`)
    }
    waiting?.()
    waiting = undefined
  }
}
