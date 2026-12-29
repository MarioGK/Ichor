/** What a change can break, measured by the files and lines that it really touches. Decides only, never what is safe to skip. */
export type Changed = { path: string; lines: number; repo?: string }
export type Risk = { area: string; name: string; files: string[]; weight: number }

type Area = { area: string; name: string; times: number; path: RegExp; how: string }
/** How to try each area. A check that only reads the diff proves nothing. */
export const AREAS: readonly Area[] = [
  { area: "access", name: "access and secrets", times: 5, path: /(?:^|[/_.-])(?:auth|login|signin|session|access|rights?|permissions?|roles?|members?|secrets?|keys?|tokens?|crypt\w*|csrf|cors)(?=[/_.-]|$)/i,
    how: "Try it as somebody without the right, with an expired and a foreign identity, and look for secrets in output and logs." },
  { area: "data", name: "saved data", times: 5, path: /(?:^|[/_.-])(?:store|storage|db|database|schema|migrations?|models?|repository|cache|sql)(?=[/_.-]|$)|\.sql$/i,
    how: "Read data saved by the old version, save twice, and stop halfway through a write. Nothing may be lost or doubled." },
  { area: "money", name: "money", times: 5, path: /(?:^|[/_.-])(?:billing|payments?|invoices?|wallet|price|pricing|rent|budget|quota)(?=[/_.-]|$)/i,
    how: "Try zero, the limit, one above it and a repeated request. Nothing may be paid twice or without a limit." },
  { area: "faults", name: "faults and timing", times: 3, path: /(?:^|[/_.-])(?:engine|workers?|queues?|jobs?|schedul\w*|sync|retry|servers?|socket|stream|fetch|git|lock|tick|turn|land)(?=[/_.-]|$)/i,
    how: "Inject faults: a lost reply, a timeout, a restart in the middle, the same event twice and two at once. It must recover once and without a false success." },
  { area: "release", name: "build and release", times: 4, path: /(?:^|\/)(?:Dockerfile|docker-compose[^/]*|package\.json|[^/]*\.lockb?|[^/]*-lock\.\w+|tsconfig[^/]*|Makefile|Caddyfile)$|(?:^|\/)(?:\.github|infra|terraform|k8s)\/|(?:^|\/)(?:scripts|deploy)\/(?:ship|deploy|release|start[s]?|ichor|build|verify)\.(?:[cm]?[jt]s|sh|bash|ps1|py)$|\.(?:tf|ya?ml|toml)$/i,
    how: "Check that a clean start, an update of what runs now and the way back still work with this configuration." },
  { area: "page", name: "the page", times: 1.5, path: /\.(?:tsx|jsx|css|scss|html|vue|svelte)$/i,
    how: "Open the changed place at 360 and 390 px with touch and at 1440 px. Measure overflow and tap targets, and try long text, nothing and very much." },
  { area: "tests", name: "the tests", times: 1, path: /(?:^|\/)(?:tests?|trials?|specs?|__tests__)\/|\.(?:test|spec)\.\w+$|_test\.\w+$/i,
    how: "Show that the changed tests can fail: undo one line of the change in a scratch copy and see them turn red. A test made weaker to hide a fault is a blocker." },
  { area: "code", name: "neighbouring code", times: 1, path: /\.(?:[cm]?[jt]s|py|go|rs|rb|php|java|kt|swift|dart|cs|c|cc|cpp|h|sh|blood)$/i,
    how: "Find who else uses what was changed and try one of them. Try the edges of every changed input: empty, wrong, very large." },
]
export const howTo = (areas: readonly string[]) => AREAS.filter(a => areas.includes(a.area)).map(a => a.how)

/** From here on an area gets a look of its own. About eight changed lines where access or saved data is at stake, forty elsewhere. */
export const WORTH = 40
const DOCS = /\.(?:md|mdx|txt|rst|adoc)$|^docs?\//i
const MADE = /(?:^|\/)(?:dist|build|vendor|node_modules|generated)\/|\.(?:min\.\w+|generated\.\w+|snap|map|lockb?)$/i

/** The most dangerous area of a file. A test about access is still a test: the file that it tests counts for access. */
export function areaOf(path: string): string | undefined {
  const at = (area: string) => AREAS.find(a => a.area === area)!
  if (DOCS.test(path) || (MADE.test(path) && !at("release").path.test(path))) return
  if (at("tests").path.test(path)) return "tests"
  if (at("release").path.test(path)) return "release"
  return AREAS.find(a => a.path.test(path))?.area
}

/** Each file counts once, for the most dangerous area that it belongs to. What is worth no look of its own is named to the Angel. */
export function risks(changed: readonly Changed[]): { worth: Risk[]; rest: Risk[] } {
  const by = new Map<string, Risk>()
  for (const f of changed) {
    const area = areaOf(f.path), a = AREAS.find(x => x.area === area)
    if (!a) continue
    const r = by.get(a.area) ?? { area: a.area, name: a.name, files: [], weight: 0 }
    r.files.push(f.repo ? `[${f.repo}] ${f.path}` : f.path)
    // One huge generated-looking file must not push every other check aside.
    r.weight += Math.min(400, Math.max(1, f.lines)) * a.times
    by.set(a.area, r)
  }
  const all = [...by.values()].map(r => ({ ...r, weight: Math.round(r.weight) })).sort((a, b) => b.weight - a.weight)
  return { worth: all.filter(r => r.weight >= WORTH), rest: all.filter(r => r.weight < WORTH) }
}

/** `git diff --numstat -z`. A binary file has no lines and still counts. */
export function readNumstat(raw: string, repo?: string): Changed[] {
  return raw.split("\0").flatMap(row => {
    const m = /^\s*(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(row)
    if (!m) return []
    const lines = m[1] === "-" ? 20 : Number(m[1]) + Number(m[2])
    return [{ path: m[3]!, lines, ...(repo && { repo }) }]
  })
}
