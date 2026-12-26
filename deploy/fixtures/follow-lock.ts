import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

type Dependencies = Record<string, string>
type Metadata = { dependencies?: Dependencies; optionalDependencies?: Dependencies; peerDependencies?: Dependencies }
type Entry = [string, Metadata, string] | [string, string, Metadata, string]

const root = join(import.meta.dir, "../..")
const manifest = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { dependencies: Dependencies }
const source = Bun.JSONC.parse(readFileSync(join(root, "bun.lock"), "utf8")) as {
  lockfileVersion: number
  configVersion: number
  workspaces: { "": { dependencies: Dependencies } }
  packages: Record<string, Entry>
}

// Quest 36 uses one resolution per name. Keep whole tuples, including platform restrictions and integrity.
function closure(names: string[]) {
  const packages: Record<string, Entry> = {}
  const pending = new Set(names)
  for (const name of pending) {
    const entry = source.packages[name]
    if (!entry) throw new Error(`Missing ${name} in bun.lock`)
    packages[name] = entry
    const meta = entry.length === 3 ? entry[1] : entry[2]
    for (const deps of [meta.dependencies, meta.optionalDependencies, meta.peerDependencies]) {
      for (const child of Object.keys(deps ?? {})) pending.add(child)
    }
  }
  return packages
}

export function writeFollowLock(dir: string, state: "before" | "after") {
  const names = ["@terrascale/sdk", "react", "react-dom"]
  if (state === "after") names.push("pdfjs-dist")
  const dependencies: Dependencies = {}
  for (const name of names) {
    const spec = manifest.dependencies[name]
    if (!spec || source.workspaces[""].dependencies[name] !== spec) throw new Error(`Unmatched dependency: ${name}`)
    dependencies[name] = spec
  }
  const packages = closure(names)
  if (state === "after" && (dependencies["pdfjs-dist"] !== "6.4.299" || packages["pdfjs-dist"]![0] !== "pdfjs-dist@6.4.299")) {
    throw new Error("Quest 36 requires pdfjs-dist pinned to 6.4.299")
  }
  if (state === "before") {
    const sdk = dependencies["@terrascale/sdk"]!
    mkdirSync(dirname(join(dir, sdk)), { recursive: true })
    copyFileSync(join(root, sdk), join(dir, sdk))
  }
  const name = "ichor-fixture"
  const scripts = { check: "bun deploy/push.ts && bun deploy/tests/kinds.ts" }
  const pkg = { name, private: true, type: "module", scripts, dependencies }
  const { lockfileVersion, configVersion } = source
  const lock = { lockfileVersion, configVersion, workspaces: { "": { name, dependencies } }, packages }
  writeFileSync(join(dir, "package.json"), JSON.stringify(pkg, null, 2) + "\n")
  writeFileSync(join(dir, "bun.lock"), JSON.stringify(lock, null, 2) + "\n")
}
