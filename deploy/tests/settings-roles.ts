/** Focused checks for per-workspace Settings search visibility and the member Routines gateway. */
import { tabs } from "../../src/web/settings/tabs.ts"
import { may, roleOf, seesTab, type Seen } from "../../src/web/settings/tab.ts"
import type { State } from "../../src/web/live.ts"
import type { Project } from "../../src/types.ts"

let passed = 0
const failures: string[] = []
function need(ok: unknown, what: string): asserts ok { if (!ok) throw new Error(what) }
function check(name: string, run: () => void) {
  try { run(); passed++ } catch (error) { failures.push(`${name}: ${(error as Error).message}`) }
}

const models = { god: "codex/god", leader: "codex/leader", party: "codex/party", judge: "codex/judge", helper: "codex/helper" }
function project(id: string, name: string, projectOwner?: boolean): Project {
  return { id, name, url: `https://example.invalid/${id}.git`, branch: "main", rule: "any", servers: [], push: "ask", models, ...(projectOwner === undefined ? {} : { projectOwner }) }
}
const alpha = project("alpha", "Alpha", false)
const middle = project("middle", "Middle", true)
const zebra = project("zebra", "Zebra", true)
const independent = project("independent", "Independent", false)
const projects = [alpha, middle, zebra, independent]
const live = { project: projects, speech: false } as unknown as State
const roleFrom = (role: "owner" | "member" | "guest") => roleOf({ me: { role } } as State)
const seen = (role: "owner" | "member" | "guest", p?: Project): Seen => ({ role: roleFrom(role), live, ...(p && { p }) })
const member = seen("member"), owner = seen("owner")
const search = await import("../../src/web/settings/find.ts")

check("project Owner search finds invite for a later owned workspace", () => {
  const hits = search.find(tabs, "invite", member, projects)
  need(hits.some(h => h.tab.place === "god" && h.tab.id === "people" && h.item?.id === "add"), "Project Owner search must include Let somebody in")
})

check("search places for invite include only owned workspaces", () => {
  const found = search.findPlaces(tabs, "invite", member, projects)
  const invite = found.find(x => x.hit.tab.place === "god" && x.hit.tab.id === "people" && x.hit.item?.id === "add")
  need(invite, "findPlaces must return the invite item")
  need(invite!.places.every(x => x.place === "god" && x.p && may("projectOwner", "member", x.p) && x.p.projectOwner), "Invite destinations must all be project-Owner workspaces")
  need(invite!.places.map(x => x.p?.id).join(",") === "middle,zebra", `Invite destinations must omit non-owned workspaces, got ${invite!.places.map(x => x.p?.id).join(",")}`)
})

check("project Owner with no owned workspace gets no invite result or button", () => {
  const unowned = [alpha, independent]
  need(!search.find(tabs, "invite", member, unowned).some(h => h.tab.id === "people" && h.item?.id === "add"), "A Member without an owned workspace must not find invite")
  const found = search.findPlaces(tabs, "invite", member, unowned)
  need(!found.some(x => x.hit.tab.id === "people" && x.hit.item?.id === "add"), "A Member without an owned workspace must get no invite place")
})

check("global owner keeps invite across every workspace", () => {
  const found = search.findPlaces(tabs, "invite", owner, projects)
  const invite = found.find(x => x.hit.tab.place === "god" && x.hit.tab.id === "people" && x.hit.item?.id === "add")
  need(invite, "Global owner search must include invite")
  need(invite!.places.map(x => x.p?.id).join(",") === "alpha,middle,zebra,independent", `Global owner invite places changed: ${invite!.places.map(x => x.p?.id).join(",")}`)
})

check("member-visible God settings still place in every workspace", () => {
  const found = search.findPlaces(tabs, "memory", member, projects)
  const memory = found.find(x => x.hit.tab.place === "god" && x.hit.tab.id === "memory")
  need(memory, "Member search must keep Memory")
  need(memory!.places.map(x => x.p?.id).join(",") === "alpha,middle,zebra,independent", `Member Memory places changed: ${memory!.places.map(x => x.p?.id).join(",")}`)
  const current = search.findPlaces(tabs, "invite", member, [middle]).find(x => x.hit.tab.id === "people" && x.hit.item?.id === "add")
  need(current?.places.length === 1 && current.places[0]?.place === "god" && current.places[0]?.p?.id === "middle", "Current workspace search must stay on its owned workspace")
})

check("global settings hits stay outside workspaces", () => {
  const found = search.findPlaces(tabs, "loudness", member, projects)
  const look = found.find(x => x.hit.tab.place === "ichor" && x.hit.tab.id === "look")
  need(look, "Member search must keep global settings")
  need(look!.places.length === 1 && look!.places[0]?.place === "ichor" && !look!.places[0]?.p, "Global hit must not carry a workspace")
})

check("Routines and care is global-owner-only while its controls stay owner-only", () => {
  const routines = tabs.find(t => t.place === "god" && t.id === "routines")
  need(routines, "Routines and care tab must remain registered")
  need(seesTab(routines!, seen("owner", middle)), "Global owner must keep Routines and care")
  need(!seesTab(routines!, seen("member", middle)), "Project Owner must not see the member-only Routines and care gateway")
  need(!seesTab(routines!, seen("member", alpha)), "Member must not see the Routines and care gateway")
  need(!seesTab(routines!, seen("guest", middle)), "Guest must not see Routines and care")
  need(routines!.items.night?.who === "owner" && routines!.items.policies?.who === "owner", "Care and policies must stay owner-only")
  need(may(routines!.items.night?.who, "owner", middle) && !may(routines!.items.night?.who, "member", middle), "Care visibility must follow the owner role function")
})

check("member search no longer offers the dead-end routines tab", () => {
  for (const query of ["routines", "care"]) {
    const hits = search.find(tabs, query, seen("member", middle), projects)
    need(!hits.some(h => h.tab.place === "god" && h.tab.id === "routines"), `Member search "${query}" must not offer Routines and care`)
  }
  const ownerHits = search.find(tabs, "routines", seen("owner", middle), [middle])
  need(ownerHits.some(h => h.tab.place === "god" && h.tab.id === "routines"), "Global owner search must keep Routines and care")
  const night = search.find(tabs, "care at night", seen("owner", middle), [middle])
  need(night.some(h => h.tab.place === "god" && h.tab.id === "routines" && h.item?.id === "night"), "Global owner search must keep Care at night")
})

check("ranks once and applies each workspace predicate after a role change", () => {
  const people = tabs.find(t => t.place === "god" && t.id === "people")
  need(people, "workspace People tab")
  const isZebra = { ...people, shows: ({ p }: Seen) => p?.id === "zebra" }
  const hit = (list: Project[]) => search.findPlaces([isZebra], "invite", member, list).find(f => f.hit.item?.id === "add")
  need(hit([...projects, zebra])?.places.map(x => x.p?.id).join() === "zebra", "predicate or duplicate destination")
  need(!hit([...projects, { ...zebra, projectOwner: false }]), "stale workspace role won over revocation")
})

const { buildLocalEntries } = await import("../../src/web/game/search.tsx")
check("command palette routes owner shortcuts directly and keeps workspace rights separate", () => {
  for (const role of ["owner", "member", "guest"] as const) {
    const nav: string[] = []
    const state = { ...live, state: "open", me: { id: role, role }, quest: [], task: [], leader: [], server: [], message: [],
      user: [], tavern: [] } as unknown as State
    const find = (query: string) => buildLocalEntries({
      query, live: state, project: middle, searchAll: false, onNavigate: dest => nav.push(dest), onOrder: () => false,
    })
    for (const [query, id, dest] of [
      ["skills", "set:skills", "settings/skills"], ["schedules", "set:schedules", "settings/schedules"],
      ["rent", "set:rent", "servers"], ["routines", "set:ws:middle:routines", "w/middle/setup/routines"],
    ] as const) {
      const hit = find(query).find(x => x.id === id)
      need(!!hit === (role === "owner"), `${role} ${query} shortcut visibility`)
      if (!hit) continue
      hit.run()
      need(nav.at(-1) === dest, `${query} missed ${dest}`)
    }
    need(find("memory").some(x => x.id === "set:ws:middle:memory") === (role !== "guest"), `${role} workspace Memory`)
  }
})

if (failures.length) {
  console.error(failures.join("\n"))
  process.exit(1)
}
console.log(`settings-roles: ${passed} focused checks passed.`)
