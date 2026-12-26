/**
 * Import lines at the head of a file never need an agent: what a file imports follows from what its text uses. Takes the joined text, with
 * the marks of Git when there are any, and the three versions, and gives it back with the head put right, or as it was when there is more
 * to it than that. Also without a mark: one side may have taken out an import that the other side has just begun to use.
 */
type Entry = { verb: "import" | "export"; from: string; kind: "named" | "star" | "default" | "bare"; text: string; name: string; type: boolean }

const LINE = /^(import|export) (type )?(?:(.+?) from )?"([^"]+)"$/
const MARK = /^(<{7} |\|{7} |={7}$|>{7} )/

function read(line: string): Entry[] | undefined {
  const m = LINE.exec(line)
  if (!m) return
  const verb = m[1] as Entry["verb"], all = !!m[2], from = m[4]!
  if (m[3] === undefined) return verb === "import" ? [{ verb, from, kind: "bare", text: "", name: "", type: false }] : undefined
  const parts = /^(?:([\w$]+)(?:, )?)?(?:\* as ([\w$]+)|\{ (.+) \})?$/.exec(m[3])
  if (!parts) return
  const out: Entry[] = []
  if (parts[1]) out.push({ verb, from, kind: "default", text: parts[1], name: parts[1], type: all })
  if (parts[2]) out.push({ verb, from, kind: "star", text: parts[2], name: parts[2], type: all })
  for (const one of parts[3]?.split(", ") ?? []) {
    const type = one.startsWith("type "), text = type ? one.slice(5) : one
    if (!/^[\w$]+( as [\w$]+)?$/.test(text)) return
    out.push({ verb, from, kind: "named", text, name: text.split(" as ").at(-1)!, type: all || type })
  }
  return out
}

/** Where the head begins and ends (lines), and what stands in it. Nothing when something else stands between the imports. */
function head(lines: string[]): { start: number; end: number; entries: Entry[] } | undefined {
  const start = lines.findIndex(l => LINE.test(l) || MARK.test(l))
  if (start < 0) return
  let end = start, open = false
  const entries: Entry[] = []
  for (let i = start; i < lines.length; i++) {
    const l = lines[i]!
    if (MARK.test(l)) { open = !l.startsWith(">"); if (!open) end = i + 1; continue }
    if (!l) continue
    const got = read(l)
    if (!got) break
    entries.push(...got)
    if (!open) end = i + 1
  }
  // A mark that opens in the head and closes in the code belongs to the code.
  return open || lines.slice(start, end).filter(l => l.startsWith("<<<<<<< ")).length !== lines.slice(start, end).filter(l => l.startsWith(">>>>>>> ")).length ? undefined : { start, end, entries }
}

const key = (e: Entry) => [e.verb, e.from, e.kind, e.text].join("\0")

function write(entries: Entry[]): string[] {
  const by = new Map<string, Entry[]>()
  for (const e of entries) { const k = [e.verb, e.from, e.kind === "star" || e.kind === "bare" ? e.kind : ""].join("\0"); by.set(k, [...(by.get(k) ?? []), e]) }
  return [...by.values()].map(list => {
    const { verb, from, kind, text } = list[0]!, type = list.every(e => e.type) ? "type " : ""
    if (kind === "bare") return `import "${from}"`
    if (kind === "star") return `${verb} ${type}* as ${text} from "${from}"`
    const first = list.find(e => e.kind === "default")?.text, named = list.filter(e => e.kind === "named").map(e => `${e.type && !type ? "type " : ""}${e.text}`)
    return `${verb} ${type}${[first, named.length ? `{ ${named.join(", ")} }` : ""].filter(Boolean).join(", ")} from "${from}"`
  })
}

export function settleHead(marked: string, base: string, ours: string, theirs: string): string {
  const lines = marked.split("\n"), here = head(lines)
  if (!here) return marked
  const [b, o, t] = [base, ours, theirs].map(v => new Map((head(v.split("\n"))?.entries ?? []).map(e => [key(e), e])))
  const body = lines.slice(here.end).join("\n"), uses = (n: string) => new RegExp(`(?<![\\w$]|(?<!\\.\\.)\\.)${n.replaceAll("$", "\\$")}(?![\\w$])`).test(body)
  const makes = (n: string) => new RegExp(`^(?:export )?(?:async )?(?:function|const|let|type|interface|class|enum) ${n.replaceAll("$", "\\$")}(?![\\w$])`, "m").test(body)
  const kept = new Map<string, Entry>(), names = new Set<string>()
  const keep = (k: string, e: Entry) => {
    if (kept.has(k) || (e.verb === "import" && e.name && (names.has(e.name) || !uses(e.name) || makes(e.name)))) return
    // Needed as a value on one side is needed as a value.
    kept.set(k, { ...e, type: [o!.get(k), t!.get(k)].filter(x => x !== undefined).every(x => x.type) && e.type })
    if (e.verb === "import") names.add(e.name)
  }
  // First what one side brought or both kept; then what one side took away although the joined text still uses it.
  for (const [k, e] of [...o!, ...t!]) if (o!.has(k) && t!.has(k) || !b!.has(k)) keep(k, e)
  for (const [k, e] of [...o!, ...t!]) if (e.verb === "import" && e.kind !== "bare") keep(k, e)
  const all = [...kept.values()], imports = write(all.filter(e => e.verb === "import")), exports = write(all.filter(e => e.verb === "export"))
  const same = (a: Entry[], b: Entry[]) => a.length === b.length && new Set([...a, ...b].map(e => `${key(e)} ${e.type}`)).size === a.length
  if (!lines.slice(here.start, here.end).some(l => MARK.test(l)) && same(here.entries, all)) return marked
  return [...lines.slice(0, here.start), ...imports, ...(imports.length && exports.length ? [""] : []), ...exports, ...lines.slice(here.end)].join("\n")
}
