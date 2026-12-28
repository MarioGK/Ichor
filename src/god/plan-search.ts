/** Read-only search for planners and connected agents. No browser session,
 * credentials, arbitrary methods or callbacks. Only excerpts reach the answering turn. */
import * as v from "valibot"
import { guardedGet } from "../going.ts"
import { findAll, findFirst, parseXml, textContent } from "../readable/xml.ts"
import { hide, looksSecret } from "../secret.ts"
import { firecrawlSearch } from "./firecrawl.ts"
import type { PlanDraft } from "../plan-draft.ts"
import type { Project } from "../types.ts"

const request = v.strictObject({
  search: v.pipe(v.string(), v.trim(), v.minLength(3), v.maxLength(120)),
  pages: v.optional(v.pipe(v.array(v.pipe(v.string(), v.maxLength(450))), v.maxLength(2)), []),
})
export type Search = v.InferOutput<typeof request>
export type Reading = { url: string; excerpt: string }

export function readSearch(raw: string) {
  if (raw.length > 2000) return
  let value: unknown
  try { value = JSON.parse(raw) } catch { return }
  const parsed = v.safeParse(request, value)
  return parsed.success ? parsed.output : undefined
}

// A model may know a more precise reference than the index. Only try such hints on
// established documentation hosts or a host independently returned by the index.
const docs = new Set([
  "developer.mozilla.org", "www.rfc-editor.org", "datatracker.ietf.org", "www.w3.org", "html.spec.whatwg.org",
  "kubernetes.io", "docs.docker.com", "docs.github.com", "docs.aws.amazon.com", "cloud.google.com",
  "learn.microsoft.com", "developer.apple.com", "developer.android.com", "developer.chrome.com", "web.dev",
  "nodejs.org", "bun.sh", "bun.com", "react.dev", "www.typescriptlang.org", "docs.python.org", "go.dev",
  "doc.rust-lang.org", "dart.dev", "docs.flutter.dev", "www.postgresql.org", "www.sqlite.org", "redis.io",
])

const normalize = (s: string) => s.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")
function pageURL(raw: string) {
  if (!/^https:\/\/[a-z\d.-]+\.[a-z]{2,}(?:\/[\w./~-]*)?(?:#[\w.-]*)?$/i.test(raw) || looksSecret(raw)) return
  const u = URL.parse(raw)
  if (!u || /\.(internal|local|localhost|test|invalid)$/i.test(u.hostname)) return
  u.hash = ""
  return u.href
}

function links(body: string, terms: string[]) {
  const results = new Set<string>()
  for (const item of findAll(parseXml(body), "item").slice(0, 10)) {
    // The feed sometimes returns unrelated trending pages. Skip those before fetching.
    const summary = textContent(item).toLowerCase()
    if (!terms.some(term => summary.includes(term))) continue
    const link = findFirst(item, "link")
    const url = link && pageURL(textContent(link).trim())
    if (url) results.add(url)
  }
  return results
}

// Search the actual body, including the end of long reference manuals. Rank short
// overlapping windows by distinct terms so repeated navigation labels cannot win.
function passages(body: string, html: boolean, terms: string[]) {
  if (html) {
    const stripped = new HTMLRewriter()
    for (const tag of ["head", "script", "style", "nav", "footer", "svg", "noscript", "template"])
      stripped.on(tag, { element: el => { el.remove() } })
    body = stripped.transform(body).replace(/<[^>]{0,2048}>/g, " ")
      .replace(/&(?:nbsp|amp|quot|lt|gt|#39);/g, s => ({ "&nbsp;": " ", "&amp;": "&", "&quot;": '"', "&lt;": "<", "&gt;": ">", "&#39;": "'" })[s]!)
  }
  const clean = body.replace(/[\s\x00-\x1f]+/g, " ").trim()
  const hits = []
  for (let start = 0; start < clean.length; start += 600) {
    const part = clean.slice(start, start + 1000).toLowerCase()
    const score = terms.reduce((n, term) => n + (part.includes(term) ? 1 : 0), 0)
    if (score >= Math.min(terms.length, 2)) hits.push({ start, score })
  }
  hits.sort((a, b) => b.score - a.score)
  const best = hits[0]
  if (!best) return
  const second = hits.find(h => Math.abs(h.start - best.start) >= 1000)
  return [best, second].flatMap(h => h ? [hide(clean.slice(h.start, h.start + 1000))] : []).join("\n…\n")
}

// Keep identifying details from supplied material out of both the query and URL hints.
// The browser never controls the HTTP request or supplies additional headers.
export function protectedTerms(d: PlanDraft, context: string) {
  const terms = new Set<string>()
  const words = (s: string) => s.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []
  const user = d.turns.map(t => t.text).join("\n")
  const spoken = new Set(words(user))
  for (const word of words(context)) {
    if (word.length >= 5 && !spoken.has(word) && !spoken.has(word + "s")) terms.add(word)
  }
  for (const m of user.matchAll(/(?:private note|confidential|secret|password|api key|nota privada|senha)\b[^.?!\n]{0,200}|\S{1,64}@\S{1,255}|`[^`\n]+`/gi)) {
    for (const word of words(m[0])) terms.add(word)
  }
  return terms
}

export async function searchPublic({ search, pages }: Search, projects: Pick<Project, "id" | "name">[],
  { get = guardedGet, blocked = new Set<string>(), firecrawlOnly = false }:
  { get?: typeof guardedGet; blocked?: Set<string>; firecrawlOnly?: boolean } = {}): Promise<Reading[]> {
  const names = projects.flatMap(p => [p.name, p.id]).map(normalize).filter(Boolean)
  const sensitive = (s: string) => {
    const key = normalize(s)
    const words = new Set(s.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu))
    return looksSecret(s) || names.some(name => name.length < 5 ? words.has(name) : key.includes(name))
      || [...words].some(word => blocked.has(word))
  }
  // Check the original before splitting method names like wait_for into public keywords.
  if (sensitive(search) || /\S{35}/.test(search)) return []
  const query = search.replace(/(?<=[a-z])_(?=[a-z])/g, " ")
  if (!/^[\p{L}\p{N} .+-]+$/u.test(query) || /\d{7}|\b(?:password|secret|credential|bearer|token|private|hidden|api key|access key)\b/i.test(query)
      || query.split(/\s+/).length > 15) return []
  const terms = [...new Set(search.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu))]
  if (!terms.length) return []
  const tried = new Set<string>()
  const read = async (url: string) => {
    tried.add(url)
    const page = await get(url, { accept: "text/html, text/plain", maxBytes: 1_500_000, timeoutMs: 6000 })
    if ("why" in page || page.status !== 200 || !pageURL(page.url) || !/^text\/(html|plain)\b/i.test(page.type)) return
    const excerpt = passages(page.body, /^text\/html\b/i.test(page.type), terms)
    if (excerpt) return { url: page.url, excerpt }
  }
  async function readBatch(urls: Set<string>) {
    const results = await Promise.allSettled([...urls].slice(0, 4).map(read))
    return results.flatMap(r => r.status === "fulfilled" && r.value ? [r.value] : [])
  }
  // Workers call Firecrawl explicitly after trying their own search tools.
  if (!firecrawlOnly) {
    let found = new Set<string>()
    try {
      const index = await get("https://www.bing.com/search?format=rss&q=" + encodeURIComponent(query),
        { accept: "application/rss+xml", maxBytes: 128_000, timeoutMs: 4500 })
      if (!("why" in index) && index.status === 200) found = links(index.body, terms)
    } catch { /* Verified documentation can still be read during an index outage. */ }
    const hosts = new Set([...found].map(url => new URL(url).hostname))
    const targets = new Set<string>()
    for (const hint of pages) {
      const url = pageURL(hint)
      if (!url || sensitive(url)) continue
      const { hostname } = new URL(url)
      if (docs.has(hostname) || hosts.has(hostname)) targets.add(url)
    }
    for (const url of found) if (!sensitive(url)) targets.add(url)
    const primary = await readBatch(targets)
    if (primary.length) return primary
  }

  // An empty feed, unreadable results and irrelevant pages all need a different index.
  // Ignore search snippets and apply the same restrictions to every new candidate.
  const alternatives = new Set<string>()
  for (const candidate of await firecrawlSearch(query)) {
    const url = pageURL(candidate)
    if (url && !tried.has(url) && !sensitive(url)) alternatives.add(url)
  }
  return readBatch(alternatives)
}
