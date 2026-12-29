/** Addresses in words: there and back for every route, equal and odd names, new names, old links, and where signing in may lead. */
import { readFileSync } from "node:fs"
import { ANSWERED, formerly, inner, isPage, plain, renamed, spaces, spoken, wayBack, within, words, type Numbered, type Space } from "../../src/address.ts"
import { fillRoute, folderHref, oldLink, parseRoute, routes } from "../../src/web/routes.ts"
import { agentHref, changesHref, parsePlace } from "../../src/web/places.ts"

function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
const same = (a: unknown, b: unknown, what: string) => need(JSON.stringify(a) === JSON.stringify(b), `${what}: ${JSON.stringify(a)} instead of ${JSON.stringify(b)}`)

const L = "0190000000010000000000aa", L2 = "0190000000020000000000bb", S = "0190000000030000000000cc", K = "0190000000040000000000dd", V = "0190000000050000000000ee"
// Canonical uppercase TerraScale ULIDs, beside legacy IDs and equal local numbers.
const U1 = "01ARZ3NDEKTSV4RRFFQ69G5FAV", U2 = "01BX5ZZKBKACTAV9WEVGEMMVRZ", U3 = "01CX5ZZKBKACTAV9WEVGEMMVRZ"
const gods: Space[] = [
  { id: L2, name: "Lantern" }, { id: L, name: "Lantern", was: ["room-1"] }, { id: S, name: "São João & Cia." }, { id: K, name: "灯台" }, { id: V, name: "Settings" },
]
const quests: (Numbered & { title: string })[] = [
  { id: "pier", n: 1, project: L, title: "Pier" },
  { id: "port", n: 1, project: S, title: "Port" },
  { id: "q83", n: 83, project: L, title: "Make deleting projects quick" },
  { id: "q84", n: 84, project: S, title: "Ação: põe o pão às 7h, já!" },
  { id: "q85", n: 85, project: L, title: "🔥" },
  { id: U1, n: 86, project: L, title: "Upper harbor" },
  { id: U2, n: 86, project: S, title: "Upper port" },
  { id: U3, n: 1, project: K, title: "Upper lantern" },
]
const there = (x: string) => words(x, gods, quests)
const back = (x: string) => inner(x, gods, quests).to

// --- Names ---
same([...spaces(gods)].sort(), [[L, "lantern"], [L2, "lantern-2"], [S, "sao-joao-cia"], [K, "workspace"], [V, "settings-2"]].sort(), "The names of the workspaces")
same(words(`w/${L}`, [{ id: L, name: "ETA" }], []), "/eta-2/chat", "A workspace cannot take the ETA reporting address")
same(plain("Größe, Łódź & Ærø's"), "grosse-lodz-aeros", "Odd letters")
const long = plain("Every address in the browser says in words where one is and which quest one looks at right now")
need(long.length <= 60 && !long.endsWith("-") && "every-address-in-the-browser-says-in-words-where-one-is-and-which-quest".startsWith(`${long}-`), `A long title is cut at a word: ${long}`)
same(plain("x".repeat(90)).length, 60, "One endless word")

// --- There and back, for every route in the table ---
const values = { workspace: L, quest: "q83", thread: "mcp:0a-1", turn: "1766600000000", file: "god/notes 1.md", entry: "ask/one two" }
for (const r of routes) {
  const at = r.name === "folder-file" ? folderHref(values.file).slice(1) : fillRoute(r.pattern, values)
  const said: string = there(at) ?? ""
  need(said.startsWith("/") && !said.includes("#") && !said.includes(L) && !said.includes("q83"), `${r.name} has no words: ${said}. A page that lies in no workspace goes into PAGES in src/address.ts.`)
  need(isPage(said), `${said} does not open the app`)
  const { raw: _, ...a } = parseRoute(back(said)), { raw: __, ...b } = parseRoute(at)
  same(a, r.name === "workspace-home" ? { ...b, name: "workspace-chat" } : b, `${r.name} through ${said}`)
}
for (const [at, said] of [
  [`w/${L}/setup/routines/policies?policy=draft-1`, "/lantern/settings/routines/policies?policy=draft-1"],
  ["", "/"], [`w/${L}/chat`, "/lantern/chat"], [`w/${L}/board`, "/lantern/board"], [`w/${L}/setup`, "/lantern/settings"], [`w/${L}/setup/models/god`, "/lantern/settings/models/god"],
  [`w/${L}/chat/0123456789abcdef01234567`, "/lantern/chat/0123456789abcdef01234567"], [`w/${L}/leaders/l1`, "/lantern/leaders/l1"], [`w/${L}/history/notes`, "/lantern/history/notes"],
  [`w/${L}/quest/q83`, "/lantern/83"], [`w/${L}/quest/q83/agents`, "/lantern/83/agents"], [`w/${L}/quest/q83/note/n1`, "/lantern/83/note/n1"],
  [`w/${L}/quest/q85`, "/lantern/85"], [`w/${S}/quest/q84`, "/sao-joao-cia/84"], [`w/${L}/quest/gone`, "/lantern/quest/gone"],
  ["settings/models", "/settings/models"], ["settings/effects", "/settings/effects"], ["servers", "/servers"], ["skills", "/skills"], ["menu", "/menu"],
] as const) { same(there(at), said, at); same(back(said), at, said) }
for (const [project, id] of [[L, "q83"], [L, U1], [S, U2], [K, U3]] as const) {
  for (const file of ["src/web/a b.tsx", "docs/100%?.md", "x/#1/ü.ts"]) {
    const at = changesHref({ at: "w", id: project }, id, "task:3", file, 12).slice(1), said = there(at)!
    need(!said.includes("%2F") && !said.includes("#"), `A file in an address: ${said}`)
    const parsed = parsePlace(back(said))
    same(parsed, parsePlace(at), said)
    need(parsed && parsed.kind === "changes" && parsed.questId === id, `A task changes link keeps the exact quest ID ${id}: ${said}`)
  }
}
same(parsePlace(back(there(agentHref({ at: "w", id: L }, "q83", "a/b c").slice(1))!)), { kind: "agent", scope: { at: "w", id: L }, questId: "q83", thread: "a/b c" }, "An agent with an odd name")

// Titles must never become part of copied links, including links into a file.
same(spoken("/lantern/83-an-older-title/changes/quest/a/b.ts?line=4", gods, quests), "/lantern/83/changes/quest/a/b.ts?line=4", "Old file link keeps the line")
same(spoken("/lantern/quest/q83/proof", gods, quests), "/lantern/83/proof", "Internal ID link")
same(words(`w/${L}/quest/q83`, gods, quests.map(q => ({ ...q, title: "Private new title" }))), "/lantern/83", "Renaming a quest leaves its URL unchanged")

// --- Only the number within the named workspace counts ---
for (const s of ["/lantern/83", "/lantern/83-", "/lantern/83-an-older-title", "/Lantern/83-make-del", "/lantern/83-make/"]) same(back(s), `w/${L}/quest/q83`, s)
for (const visible of [quests, [...quests].reverse()]) {
  for (const [slug, project, id] of [["lantern", L, "pier"], ["sao-joao-cia", S, "port"]] as const) {
    const to = `w/${project}/quest/${id}`
    for (const path of [`/${slug}/1`, `/${slug}/1-old`, `/${slug}/quest/${id}`]) {
      same(inner(path, gods, visible), { to, found: true }, path)
    }
    const file = to + "/changes/task%3A3/src%2Fa.ts?line=7"
    const canonical = spoken("/#" + file, gods, visible)
    same(canonical, `/${slug}/1/changes/task:3/src/a.ts?line=7`, file)
    same(inner(canonical, gods, visible), { to: file, found: true }, canonical)
  }
  for (const suffix of ["", "/proof", "/changes/quest/a.ts?line=2"]) {
    const path = "/lantern/84-x" + suffix
    same(inner(path, gods, visible), { to: `w/${L}/quest/84${suffix}`, found: false }, path)
    same(spoken(path, gods, visible), path, "No redirect to another workspace")
  }
}
same(spoken("/#r/room-1/quest/pier/proof", gods, quests), "/lantern/1/proof", "Old room Q1")
same(inner("/lantern/1", gods, quests.filter(q => q.project === S)), { to: `w/${L}/quest/1`, found: false }, "Local Q1 filtered out")
same(inner("/lantern/999-x", gods, quests), { to: `w/${L}/quest/999`, found: false }, "A quest that is not there")

// --- Canonical uppercase IDs share local numbers with legacy IDs ---
for (const [project, slug, id, n] of [[L, "lantern", U1, 86], [S, "sao-joao-cia", U2, 86], [K, "workspace", U3, 1]] as const) {
  const inside = `w/${project}/quest/${id}`, said = `/${slug}/${n}`
  same(words(inside, gods, quests), said, `A canonical ID uses its local number: ${id}`)
  same(inner(said, gods, quests), { to: inside, found: true }, `A local number resolves to its canonical ID: ${id}`)
  same(inner(`/${slug}/quest/${id}`, gods, quests), { to: inside, found: true }, `A full ID link keeps its exact case: ${id}`)
  same(spoken(`/${slug}/quest/${id}`, gods, quests), said, `A full ID address: ${id}`)
  same(spoken(`/#w/${project}/quest/${id}`, gods, quests), said, `An old full-ID bookmark: ${id}`)
  const lower = id.toLowerCase()
  same(back(`/${slug}/quest/${lower}`), `w/${project}/quest/${lower}`, `Wrong-case ID is not converted: ${id}`)
  same(spoken(`/${slug}/quest/${lower}`, gods, quests), `/${slug}/quest/${lower}`, `Wrong-case ID stays unresolved: ${id}`)
}
same(inner("/lantern/86", gods, quests), { to: `w/${L}/quest/${U1}`, found: true }, "Lantern Q86 keeps its ULID beside Sao Joao Q86")
same(inner("/sao-joao-cia/86", gods, quests), { to: `w/${S}/quest/${U2}`, found: true }, "Sao Joao Q86 keeps its ULID beside Lantern Q86")
same(back(`/lantern/quest/${U2}`), `w/${L}/quest/${U2}`, "A link pairing Lantern with Sao Joao's ULID does not resolve")
same(spoken(`/lantern/quest/${U2}`, gods, quests), `/lantern/quest/${U2}`, "No cross-workspace fallback for a canonical ID")
same(spoken("/#r/room-1/quest/" + U1 + "/proof", gods, quests), "/lantern/86/proof", "Old room bookmark keeps the canonical ID")
same(back(spoken("/lantern/86-old-title/changes/quest/a/b.ts?line=4", gods, quests)), `w/${L}/quest/${U1}/changes/quest/a%2Fb.ts?line=4`, "Old numbered file link opens Lantern's canonical Q86")

// --- A new name ---
{
  const old = gods.find(p => p.id === L)!, fresh: Space = { ...old, name: "Beacon", ...renamed(old, "Beacon", gods, 0x0190_0000_0009) }
  const now = gods.map(p => p.id === L ? fresh : p)
  same([spaces(now).get(L), spaces(now).get(L2)], ["beacon", "lantern-2"], "A new name changes no other address")
  for (const s of ["/lantern/board", "/beacon/board"]) same(inner(s, now, quests).to, `w/${L}/board`, s)
  same(spoken("/lantern/1-old/proof", now, quests), "/beacon/1/proof", "Former name keeps its own Q1")
  same(inner("/lantern/84", now, quests), { to: `w/${L}/quest/84`, found: false }, "Former name cannot borrow a number")
  const later = [...now, { id: "0190000000100000000000ff", name: "Lantern" }]
  same(inner("/lantern", later, quests).to, `w/${L}/chat`, "A later one does not take the old address away")
  const third = [...now, { id: "0190000000100000000000ff", name: "Beacon" }]
  same(spaces(third).get(L), "beacon", "Who had the name first keeps it")
  same(spaces(now.map(p => p.id === L ? { ...p, name: "Lantern", ...renamed(p, "Lantern", now) } : p)).get(L), "lantern", "Back to the first name")
  same(renamed(old, "LANTERN!", gods), {}, "The same words")
  // Somebody who sees only one of two learns nothing of the other one, and the owner's link still works.
  const one = [{ ...gods[0]!, names: formerly(["harbor-2"]) }]
  same([spaces(one).get(L2), inner("/lantern-2/chat", one, []).to, inner("/harbor-2", one, []).to, one[0]!.names], ["lantern", `w/${L2}/chat`, `w/${L2}/chat`, ["harbor"]], "One of two")
}

// --- What is not there and what one may not see are the same ---
const guest = gods.filter(p => p.id === S)
for (const s of ["lantern", "never-was"]) {
  same(inner(`/${s}`, guest, []), { to: `w/${s}`, found: false }, s)
  same(inner(`/${s}/1`, guest, quests.filter(q => q.project === S)), { to: `w/${s}/quest/1`, found: false }, s)
  same(inner(`/${s}/83-x`, guest, quests.filter(q => q.project === S)), { to: `w/${s}/quest/83`, found: false }, s)
}
same(words(`w/${L}`, guest, []), undefined, "No words for a workspace that is not seen")

// --- Links from before ---
for (const [was, said] of [
  [`/#w/${L}`, "/lantern/chat"], [`#w/${L}/quest/q83/agent/th1`, "/lantern/83/agent/th1"], [`/#w/${L}/quest/q83/changes/quest/a%2Fb.ts?line=4`, "/lantern/83/changes/quest/a/b.ts?line=4"],
  [`/#w/${S}/quest/${U2}`, "/sao-joao-cia/86"], [`/#w/${K}/quest/${U3}/proof`, "/workspace/1/proof"], [`/#r/room-1/quest/${U1}`, "/lantern/86"],
  ["/#r/room-1", "/lantern/chat"], ["/#r/room-1/quest/q83", "/lantern/83"], ["/#menu", "/menu"], ["/#", "/"], ["/", "/"], ["/#settings/github", "/settings/github"],
  [`/#w/gone/chat`, "/#w/gone/chat"], ["/lantern/83", "/lantern/83"],
] as const) same(spoken(was, gods, quests), said, was)
need(oldLink("#r/room-1/board", gods) === `w/${L}/board` && within("/#r/room-1/board", gods, quests).to === "r/room-1/board", "A room from before")

for (const view of ["%6dap", "%61tlas", "%63itadel", "%63ity/key/port"]) {
  const address = `/#w/${L}/${view}/?old=1`
  same(within(address, gods, quests), { to: `w/${L}/chat`, found: true }, address)
  same(spoken(address, gods, quests), "/lantern/chat", address)
}
for (const alias of ["/lantern/quests", "/lantern/quests/", "/Lantern/Quests", `/#w/${L}/quests`, `/#w/${L}/%71uests/`]) {
  same(within(alias, gods, quests), { to: `w/${L}/board`, found: true }, alias)
  same(spoken(alias, gods, quests), "/lantern/board", alias)
}
same(words(`w/${L}/quests`, gods, quests), "/lantern/board", "w/ID/quests becomes /slug/board")
for (const bogus of ["/lantern/quests/bogus", `/#w/${L}/quests/bogus`, `/#w/${L}/%2571uests`, `/#w/${L}/quests%2Fextra`]) {
  same(parseRoute(within(bogus, gods, quests).to).matched, false, `Extra or double-encoded quests path stays unmatched: ${bogus}`)
}
for (const hidden of ["/lantern/quests", "/never-was/quests"]) {
  same(inner(hidden, guest, []), { to: `w/${hidden.split("/")[1]}/quests`, found: false }, hidden)
  same(spoken(hidden, guest, []), hidden, `Hidden or missing workspace quests alias stays unresolved: ${hidden}`)
}
const city = `#w/${L}/c%69ty/key%2Fone/%70ier`
same(within(city, gods, quests), { to: `w/${L}/quest/pier`, found: true }, city)
same(spoken(city, gods, quests), "/lantern/1", city)
same(spoken(city, guest, quests), city, "The workspace must be visible")
for (const view of ["%2563ity/key/pier", "city%2Fkey/pier", "%ZZ/key/pier"]) {
  const path = `w/${L}/${view}`
  same(within("#" + path, gods, quests).to, path, "A view is one segment decoded once")
}

// --- What the server answers itself ---
const main = readFileSync(`${import.meta.dir}/../../src/main.ts`, "utf8"), sw = readFileSync(`${import.meta.dir}/../../src/web/sw.js`, "utf8")
const routesBlock = /routes:\s*\{([\s\S]*?)\n\s*\},\n\s*fetch:/.exec(main)?.[1] ?? ""
const firsts = new Set([
  ...routesBlock.matchAll(/^\s*"\/([\w-]+)(?:\/|")/gm),
  ...main.matchAll(/first === "([\w-]+)"/g),
  ...main.matchAll(/path === "\/([\w-]+)/g),
].map(m => m[1]!))
need(firsts.size > 10, "The paths in src/main.ts were not found")
for (const f of firsts) need(ANSWERED.includes(f), `src/main.ts answers /${f}, so it belongs into ANSWERED in src/address.ts and in src/web/sw.js`)
need(sw.includes(`const ANSWERED = [${ANSWERED.map(a => `"${a}"`).join(", ")}]`), "src/web/sw.js has another list than src/address.ts")
const inWorker = new Function("ANSWERED", `${/function isPage[\s\S]*?\n}/.exec(sw)![0]}; return isPage`)(ANSWERED) as typeof isPage
for (const p of ["/quota", "/quota/login", "/", "/lantern/83-x", "/media/x", "/about", "/sw.js", "/settings/models", "/eta/seen", "/ETA/seen", "/eta-2", "//eta/seen", "eta/seen"]) same(inWorker(p), isPage(p), `${p} in the service worker`)
need(!isPage("/eta/seen") && wayBack("/eta/seen") === "/" && isPage("/eta-2"), "Sign-in cannot return to the ETA endpoint")
need(!isPage("/release-goal/q83") && !inWorker("/release-goal/q83"), "Release goal requests must bypass the app shell")
need(isPage("/quota") && !isPage("/quota/login"), "The page of the quota and what it asks for")
for (const p of ["/chunk-1a.js", "/app.webmanifest", "/media/x", "/auth/login", "/live", "/open/x", "/relay/a/b", "//evil.example"]) need(!isPage(p), `${p} is no page`)
for (const p of ["/lantern", "/folder/a/b.md", "/lantern/83-x/changes/quest/src/app.js", "/settings"]) need(isPage(p), `${p} is a page`)

// --- Nobody is sent away ---
for (const to of ["//evil.example", "/\\evil.example", "https://evil.example", "/.//evil.example", "/a/..//evil.example", "javascript:alert(1)", "/\tx", "/auth/logout", "/media/x", "", null, `/${"x".repeat(2_000)}`]) same(wayBack(to), "/", `${to}`)
for (const to of ["/lantern/83-x?line=3", `/#w/${L}/chat`, "/settings/models"]) same(wayBack(to), to, to)

console.log(`Addresses in words: ${routes.length} routes there and back, names, new names, legacy and canonical IDs, old links and signing in.`)
