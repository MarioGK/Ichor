/** Path classification, cooperative yielding, and secret scrubbing before text reaches a browser. */

import { hide } from "../secret.ts"
import { CUT_MARK, MAX_LINE_CHARS } from "./types.ts"

const PRIVATE_KEY_RE = /-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: [A-Z ]{0,20})?-*/

// --- Cooperative yielding so large diffs never starve other work ---

let lastYield = 0
export async function maybeYield() {
  const now = performance.now()
  if (now - lastYield >= 8) {
    await new Promise<void>(r => setTimeout(r, 0))
    lastYield = performance.now()
  }
}

// --- Secret hiding, path rules, generated & test detection ---

export const baseName = (p: string) => {
  const i = p.lastIndexOf("/")
  return i >= 0 ? p.slice(i + 1) : p
}

/** Files whose name marks them as holding keys or credentials: never sent as patch, text, or image. */
export function isSecretPath(path: string): boolean {
  const name = baseName(path).toLowerCase()
  if (name === ".env") return true
  if (name.startsWith(".env.")) {
    const rest = name.slice(5)
    if (rest === "example" || rest === "sample" || rest === "template") return false
    if (/\.(example|sample|template)$/.test(rest)) return false
    return true
  }
  if (/\.(pem|key|p12|pfx)$/.test(name)) return true
  if (name === "id_rsa" || name === "id_ed25519") return true
  if (name === ".netrc" || name === "credentials.json") return true
  return false
}

const LOCK_FILES = new Set([
  "package-lock.json", "yarn.lock", "pnpm-lock.yaml", "bun.lock", "bun.lockb",
  "cargo.lock", "gemfile.lock", "poetry.lock", "composer.lock", "podfile.lock",
  "pipfile.lock", "flake.lock", "mix.lock", "pubspec.lock", "go.sum", "uv.lock",
  "npm-shrinkwrap.json", "packages.lock.json",
])

export function isGeneratedPath(path: string): boolean {
  const parts = path.toLowerCase().split("/")
  for (let i = 0; i < parts.length - 1; i++) {
    if (parts[i] === "dist" || parts[i] === "vendor") return true
  }
  const name = parts[parts.length - 1] ?? ""
  if (LOCK_FILES.has(name) || name.endsWith(".lock")) return true
  if (/\.min\.[^.]+$/.test(name)) return true
  return false
}

const TEST_DIRS = new Set(["test", "tests", "__tests__", "spec", "specs", "__mocks__", "__snapshots__", "testdata"])
const TEST_PARTS = [".test.", ".spec.", "_test.", "_tests.", "_spec.", ".snap"]

export function isTestPath(path: string): boolean {
  const parts = path.toLowerCase().split("/")
  for (let i = 0; i < parts.length - 1; i++) {
    if (TEST_DIRS.has(parts[i]!)) return true
  }
  const name = parts[parts.length - 1] ?? ""
  return TEST_PARTS.some(t => name.includes(t)) || name.startsWith("test_")
}

/** Hides secrets on a single line BEFORE cutting it to MAX_LINE_CHARS, so patch and whole text always match. */
export function scrubLine(line: string): string {
  let s = hide(line)
  if (s.length > MAX_LINE_CHARS) {
    let end = MAX_LINE_CHARS - CUT_MARK.length
    if (end > 0 && s.charCodeAt(end - 1) >= 0xd800 && s.charCodeAt(end - 1) <= 0xdbff) end--
    s = s.slice(0, end) + CUT_MARK
  }
  return s
}

export async function scrubText(raw: string): Promise<string> {
  const lines = raw.split("\n")
  const out = new Array<string>(lines.length)
  for (let i = 0; i < lines.length; i++) {
    if ((i & 255) === 0) await maybeYield()
    out[i] = scrubLine(lines[i]!)
  }
  return out.join("\n")
}

export const scrubPath = (raw: string) => hide(raw).replace(/[\x00-\x1f\x7f]/g, " ")

export function hasPrivateKey(text: string): boolean {
  return PRIVATE_KEY_RE.test(text)
}

export function bytesHavePrivateKey(bytes: Uint8Array): boolean {
  // Fast ASCII scan so polyglot images carrying a PEM private key block are refused too.
  const latin = Buffer.from(bytes).toString("latin1")
  return PRIVATE_KEY_RE.test(latin)
}
