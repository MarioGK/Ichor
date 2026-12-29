/** Checks that agent-only server cards say one clear thing and Who joined sits beside its arrow. */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults as rentDefaults } from "../../src/elastic.ts"
import type { OwnUse } from "../../src/own-use.ts"
import type { Project, Server } from "../../src/types.ts"
import { Servers } from "../../src/web/game/servers.tsx"
import type { State } from "../../src/web/live.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const NOW = Date.parse("2026-12-25T18:00:00Z")
const NOT_CONNECTED_ERROR = "The Ichor agent there is not connected."
const SSH_ERROR = "ssh: connect to host north: Connection refused"
const CONNECTED_ERROR = "Disk check failed."

function makeServersFixture(servers: Server[], now = NOW): State {
  const models = { god: "c/o", leader: "c/o", party: "c/s", judge: "c/o", helper: "c/h" }
  const proj: Project = {
    id: "p-ichor",
    name: "Ichor",
    url: "https://example.invalid/ichor.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models,
  }
  const owner = { id: "u-owner", name: "Owner", email: "owner@example.invalid", role: "owner" as const, at: now - 10_000_000 }
  return {
    state: "open",
    seen: true,
    wrong: "",
    note: "",
    me: owner,
    store: { kind: "sqlite", ok: true },
    home: { state: "ok", pending: 0, failed: [] },
    skillsWaiting: 0,
    speech: false,
    here: {},
    update: false,
    first: {},
    version: "test",
    hellos: 1,
    project: [proj],
    room: [],
    quest: [],
    task: [],
    schedule: [],
    leader: [],
    tavern: [],
    user: [owner],
    message: [],
    media: [],
    server: servers,
    routine: [],
    habit: [],
    todo: [],
    settings: [{ id: "main", rent: { ...rentDefaults }, home: "git@example.invalid:owner/ichor-home.git" }],
  }
}

function cardFor(html: string, id: string): string {
  const articles = html.match(/<article\b[^>]*>[\s\S]*?<\/article>/g) ?? []
  const card = articles.find(a => a.includes(`<span>${id}</span></h3>`))
  need(card, `Could not find <article> card for server "${id}"`)
  return card
}

const countOf = (html: string, re: RegExp) => (html.match(re) ?? []).length

const servers: Server[] = [
  {
    id: "revoked",
    ssh: "revoked.invalid",
    on: true,
    load: { at: NOW - 60_000, online: false, cores: 8, load1: 0, freeGb: 0, totalGb: 32, error: NOT_CONNECTED_ERROR },
    agent: { joined: 0, only: true },
  },
  {
    id: "away-keyed",
    ssh: "away-keyed.invalid",
    on: true,
    load: { at: NOW - 60_000, online: false, cores: 8, load1: 0, freeGb: 0, totalGb: 32, error: NOT_CONNECTED_ERROR },
    agent: { joined: NOW - 72_000_000, connected: false, seen: NOW - 900_000, only: true },
  },
  {
    id: "connected-err",
    ssh: "connected-err.invalid",
    on: true,
    load: { at: NOW - 10_000, online: true, cores: 8, load1: 1.0, freeGb: 16, totalGb: 32, error: CONNECTED_ERROR },
    agent: { joined: NOW - 86_400_000, connected: true, seen: NOW - 5_000, only: true },
  },
  {
    id: "north",
    ssh: "ops@north",
    on: true,
    load: { at: NOW - 60_000, online: false, cores: 8, load1: 0, freeGb: 0, totalGb: 32, error: SSH_ERROR },
  },
]

{
  const owned = servers[0]!
  const rental: Server = { id: "a37-example", ssh: null, on: true, rented: { instance: "example", state: "awake", made: NOW } }
  const cards = (rows: Server[]) => renderToStaticMarkup(createElement(Servers, { live: makeServersFixture(rows), tasks: [], now: NOW }))
  const mixed = cards([rental, owned])
  const line = 'class="sv-machine-divider"'
  need(mixed.includes(line) && mixed.indexOf(cardFor(mixed, owned.id)) < mixed.indexOf(line) && mixed.indexOf(line) < mixed.indexOf(cardFor(mixed, rental.id)), "Missing divider between owned and rented machines")
  for (const rows of [[rental], [owned], []]) need(!cards(rows).includes(line), "Only divide two visible groups")
}
const html = renderToStaticMarkup(createElement(Servers, { live: makeServersFixture(servers), tasks: [], now: NOW }))

{
  const online = servers.find(s => s.id === "connected-err")!
  const live = makeServersFixture([
    { ...online, id: "a-paused", on: false },
    { ...online, id: "b-idle" },
    { ...online, id: "z-busy", other: 1 },
  ])
  const page = renderToStaticMarkup(createElement(Servers, { live, tasks: [], now: NOW }))
  const order = ["z-busy", "b-idle", "a-paused"].map(id => page.indexOf(cardFor(page, id)))
  need(order[0]! < order[1]! && order[1]! < order[2]!, "Show busy machines first, paused ones last")
  need(!cardFor(page, "a-paused").includes('data-kind="main"'), "Paused machines should have quiet controls")
}

{
  const summary = (page: string) => page.match(/<p class="sv-line">([\s\S]*?)<\/p>/)?.[1]?.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ") ?? ""
  const idle = summary(html)
  need(idle.includes("1 agent connected") && idle.includes("0 active threads"), `Expected separate connection and thread counts, got ${idle}`)
  const live = makeServersFixture(servers)
  live.project[0]!.god = { server: "connected-err", thread: "reply", link: "reply", model: "c/o", started: NOW - 1_000 }
  const render = () => summary(renderToStaticMarkup(createElement(Servers, { live, tasks: [], now: NOW })))
  need(render().includes("1 active thread ") && render().includes("1 agent connected"), "A running God counts as a thread")
  live.me = { ...live.me!, role: "member" }
  need(!render().includes("connected"), "Members do not receive machine agent state")
}

{
  const card = cardFor(html, "north")
  need(!card.includes("Install the agent") && !card.includes("Pair again"), "SSH servers should not require manual installation")
  need(card.includes("Automatic agent setup"), "SSH servers should explain automatic agent setup")
}

// (a) agent-only without a key and with load.error 'The Ichor agent there is not connected.'
{
  const card = cardFor(html, "revoked")
  need(!card.includes("sv-mssh"), `revoked agent-only card must not render sv-mssh label: ${card}`)
  need(countOf(card, /No Ichor agent/g) === 1, `revoked agent-only card must show 'No Ichor agent' once: ${card}`)
  need(countOf(card, /\bsv-m-error\b/g) === 1, `revoked agent-only card must have exactly one sv-m-error: ${card}`)
  need(
    card.includes("Ichor cannot reach this server until the agent is installed again."),
    `revoked agent-only card missing install-again error text: ${card}`,
  )
  need(
    !card.includes("Ichor cannot reach this server while the agent is away."),
    `revoked agent-only card must not show while-away text: ${card}`,
  )
  need(!card.includes(NOT_CONNECTED_ERROR), `revoked agent-only card must not repeat load.error: ${card}`)
  need(
    /<button\b[^>]*>[\s\S]*?Pair again[\s\S]*?<\/button>/.test(card),
    `revoked agent-only card must show 'Pair again' button: ${card}`,
  )
}

// (b) agent-only with a key, not connected, same load.error
{
  const card = cardFor(html, "away-keyed")
  need(card.includes('<span class="sv-mssh">Ichor agent</span>'), `keyed agent-only card must keep 'Ichor agent' label: ${card}`)
  need(countOf(card, /\bsv-m-error\b/g) === 1, `keyed disconnected agent-only card must have exactly one sv-m-error: ${card}`)
  need(
    card.includes("Ichor cannot reach this server while the agent is away."),
    `keyed disconnected agent-only card must keep while-away text: ${card}`,
  )
  need(!card.includes(NOT_CONNECTED_ERROR), `keyed disconnected agent-only card must not repeat load.error: ${card}`)
}

// Connected agent-only server still shows load.error as before
{
  const card = cardFor(html, "connected-err")
  need(countOf(card, /\bsv-m-error\b/g) === 1, `connected agent-only card must show its load.error: ${card}`)
  need(card.includes(CONNECTED_ERROR), `connected agent-only card missing load.error text: ${card}`)
}

// (c) SSH server with a load.error still shows that error
{
  const card = cardFor(html, "north")
  need(countOf(card, /\bsv-m-error\b/g) === 1, `SSH server card must show its load.error: ${card}`)
  need(card.includes(SSH_ERROR), `SSH server card missing load.error text: ${card}`)
}

// CSS check: .sv-joins-fold > summary has no space-between and keeps min-height: 44px
{
  const css = readFileSync(resolve(import.meta.dir, "../../src/web/game/servers.css"), "utf8")
  const match = css.match(/\.sv-joins-fold\s*>\s*summary\s*\{([^}]*)\}/)
  need(match, "Missing .sv-joins-fold > summary rule in src/web/game/servers.css")
  const block = match[1]!
  need(!/space-between/.test(block), `.sv-joins-fold > summary must not use space-between: ${block}`)
  need(/min-height\s*:\s*44px\b/.test(block), `.sv-joins-fold > summary must keep min-height: 44px: ${block}`)
}


// --- Normal and rented machine groups ---
const ownStatus = { at: NOW - 60_000, online: true, cores: 8, load1: 1.0, freeGb: 12, totalGb: 32, diskGb: 120 }
const betaOwn: OwnUse = {
  name: "beta",
  at: NOW - 1_000,
  cores: 4,
  busy: 0.2,
  usedBytes: 491_184_128,
  maxBytes: 2 * 1024 * 1024 * 1024,
  fixedBytes: 380_000_000,
  short: false,
}
const groupOwn: Server[] = [
  { id: "husk", ssh: "builder@husk", on: true, load: { ...ownStatus } },
  { id: "beta-gods", ssh: "ops@beta-gods", on: true, only: "gods", load: { ...ownStatus, freeGb: 6 } },
  { id: "delta", ssh: "builder@delta", on: true, load: { ...ownStatus, freeGb: 10 } },
]
const makeRented = (id: string, state: NonNullable<Server["rented"]>["state"]): Server => ({
  id,
  ssh: `ichor@${id}`,
  on: true,
  ...(state === "awake" ? { load: { ...ownStatus, freeGb: 8 } } : {}),
  rented: { instance: `inst-${id}`, state, size: { cpu: 4, memory_gb: 8, disk_gb: 20 }, made: NOW - 120_000, ...(state === "asleep" ? { idle_since: NOW - 60_000 } : {}) },
})
const groupRentedUnsorted: Server[] = [
  makeRented("rent-asleep", "asleep"),
  makeRented("rent-making", "making"),
  makeRented("rent-awake-z", "awake"),
  makeRented("rent-leaving", "leaving"),
  makeRented("rent-awake-a", "awake"),
]
const unsortedMixed: Server[] = [
  groupRentedUnsorted[0]!,
  groupOwn[0]!,
  groupRentedUnsorted[1]!,
  groupOwn[2]!,
  groupRentedUnsorted[2]!,
  groupRentedUnsorted[3]!,
  groupOwn[1]!,
  groupRentedUnsorted[4]!,
]
const expectedOwnOrder = ["beta-gods", "delta", "husk"]
const expectedRentedOrder = ["rent-awake-a", "rent-awake-z", "rent-leaving", "rent-making", "rent-asleep"]

function renderServers(servers: Server[], own?: OwnUse | null): string {
  const props: Parameters<typeof Servers>[0] = { live: makeServersFixture(servers), tasks: [], now: NOW }
  if (own !== undefined) props.own = own
  return renderToStaticMarkup(createElement(Servers, props))
}

function machinesSection(page: string): string {
  const start = page.indexOf('<div class="sv-machines">')
  need(start >= 0, "Missing .sv-machines grid")
  const sectionEnd = page.indexOf("</section>", start)
  need(sectionEnd > start, "Missing closing All servers section")
  const end = page.lastIndexOf("</div>", sectionEnd)
  need(end > start, "Missing closing .sv-machines grid")
  return page.slice(start, end)
}

function dividerMarkup(page: string): string | undefined {
  return page.match(/<div\b[^>]*\bclass="sv-machine-divider"[^>]*>[^<]*<\/div>/)?.[0]
}

function assertOwnCard(page: string, present: boolean) {
  const own = page.match(/<article\b[^>]*\bclass="sv-machine sv-own"[^>]*>[\s\S]*?<\/article>/)?.[0]
  need(Boolean(own) === present, `${present ? "Missing" : "Unexpected"} informational beta application card`)
  if (present) {
    need(own!.includes("Runs Ichor itself"), "Informational beta card must keep its description")
    need(!own!.includes("sv-machine-divider"), "Informational beta card must not contain the divider")
  }
}

function assertDivider(page: string, present: boolean, beforeId?: string) {
  const dividers = countOf(page, /<div\b[^>]*\bclass="sv-machine-divider"[^>]*>/g)
  need(dividers === (present ? 1 : 0), `Expected ${present ? 1 : 0} .sv-machine-divider, got ${dividers}`)
  if (!present) {
    need(!dividerMarkup(page), "Divider must not render when a group is empty")
    return
  }
  const divider = dividerMarkup(page)
  need(divider, `Missing noninteractive divider markup: ${page.slice(page.indexOf('<div class="sv-machine-divider"') - 80, page.indexOf('<div class="sv-machine-divider"') + 120)}`)
  need(divider!.includes('aria-hidden="true"'), `Divider must be aria-hidden: ${divider}`)
  need(!/button|href=|tabindex|role=/.test(divider!), `Divider must be noninteractive: ${divider}`)
  const grid = machinesSection(page)
  need(grid.includes(divider!), "Divider must be directly inside .sv-machines")
  need(grid.includes("</article>" + divider! + "<article"), "Divider must sit between machine cards")
  if (beforeId) need(page.indexOf(divider!) < page.indexOf(cardFor(page, beforeId)), "Divider must come before rented cards")
}

// Mixed input: owned group, one divider, then rented group; beta card is extra and never counted.
for (const own of [undefined, betaOwn] as const) {
  const page = renderServers(unsortedMixed, own)
  assertOwnCard(page, own !== undefined)
  assertDivider(page, true, "rent-awake-a")
  const count = page.match(/Machines \((\d+)\)/g) ?? []
  need(count.length === 1 && count[0] === "Machines (8)", `Expected one Machines (8) count, got ${JSON.stringify(count)}`)
  const order = [...expectedOwnOrder, ...expectedRentedOrder]
  const positions = order.map(id => page.indexOf(cardFor(page, id)))
  need(positions.every((pos, i) => pos >= 0 && (i === 0 || pos > positions[i - 1]!)), `Mixed cards must follow exact group and rank order: ${JSON.stringify(order)}`)
  const lastOwnEnd = page.indexOf("</article>", page.indexOf(cardFor(page, "husk"))) + "</article>".length
  const dividerAt = page.indexOf(dividerMarkup(page)!)
  const firstRentedAt = page.indexOf(cardFor(page, "rent-awake-a"))
  need(dividerAt >= lastOwnEnd && dividerAt < firstRentedAt, "Divider must follow the owned cards and precede rented cards")
  if (own) {
    const betaAt = page.indexOf('<article class="sv-machine sv-own"')
    need(betaAt > page.indexOf(cardFor(page, "husk")) && betaAt < dividerAt, "Informational beta card must sit inside the owned side before the divider")
  }
  for (const id of expectedOwnOrder) {
    const card = cardFor(page, id)
    need(/<button\b[^>]*>[\s\S]*?Pause[\s\S]*?<\/button>/.test(card), `Owned card ${id} must keep Pause action`)
    need(/<button\b[^>]*>[\s\S]*?Remove[\s\S]*?<\/button>/.test(card), `Owned card ${id} must keep Remove action`)
    need(!card.includes("sv-machine-divider"), `Card ${id} must not own the divider`)
  }
  for (const id of expectedRentedOrder) {
    const card = cardFor(page, id)
    need(!card.includes("sv-machine-divider"), `Rented card ${id} must not own the divider`)
    if (id === "rent-asleep") {
      need(card.includes("for disk storage") && !card.includes("Costs nothing now"), "Sleep must still show the disk charge")
      need(!card.includes("sv-m-actions") && !/>Remove</.test(card), "Asleep rented card must not gain actions or Remove")
    } else {
      need(!/>Pause<|>Use again</.test(card), `Automatic rental ${id} cannot use owned-server controls`)
      need(!card.includes(">Remove<") && !/\bRemove\b/.test(card), `Rented card ${id} must not gain Remove action`)
    }
  }
  need(page.includes("Add server") && page.includes("Orders of today"), "Existing Servers controls must remain")
}

// Normal-only: no divider, even with or without the informational beta card.
for (const own of [undefined, betaOwn] as const) {
  const mixedNormal = [groupOwn[0]!, groupOwn[2]!, groupOwn[1]!]
  const page = renderServers(mixedNormal, own)
  assertOwnCard(page, own !== undefined)
  assertDivider(page, false)
  need(page.includes("Machines (3)"), "Normal-only count must exclude the beta card")
  const positions = expectedOwnOrder.map(id => page.indexOf(cardFor(page, id)))
  need(positions.every((pos, i) => pos >= 0 && (i === 0 || pos > positions[i - 1]!)), "Normal-only cards must keep rank and name order")
  for (const id of expectedOwnOrder) {
    const card = cardFor(page, id)
    need(/<button\b[^>]*>[\s\S]*?Pause[\s\S]*?<\/button>/.test(card), `Normal-only card ${id} must keep Pause action`)
    need(/<button\b[^>]*>[\s\S]*?Remove[\s\S]*?<\/button>/.test(card), `Normal-only card ${id} must keep Remove action`)
  }
}

// Rented-only: no divider, even when the informational beta card is present.
for (const own of [undefined, betaOwn] as const) {
  const page = renderServers(groupRentedUnsorted, own)
  assertOwnCard(page, own !== undefined)
  assertDivider(page, false)
  need(page.includes("Machines (5)"), "Rented-only count must exclude the beta card")
  const positions = expectedRentedOrder.map(id => page.indexOf(cardFor(page, id)))
  need(positions.every((pos, i) => pos >= 0 && (i === 0 || pos > positions[i - 1]!)), "Rented-only cards must keep rental-state and name order")
  for (const id of ["rent-awake-a", "rent-awake-z", "rent-leaving", "rent-making"]) {
    const card = cardFor(page, id)
    need(!/>Pause<|>Use again</.test(card), `Automatic rental ${id} cannot use owned-server controls`)
    need(!/\bRemove\b/.test(card), `Rented card ${id} must not gain Remove action`)
  }
  need(!cardFor(page, "rent-asleep").includes("sv-m-actions"), "Asleep rented card must keep its sleeping state without actions")
}

// Empty: no divider, empty message remains, beta card stays separate from machine counts.
for (const own of [undefined, betaOwn] as const) {
  const page = renderServers([], own)
  assertOwnCard(page, own !== undefined)
  assertDivider(page, false)
  need(page.includes("Machines (0)"), "Empty count must stay zero")
  need(page.includes("No machines yet.") && !page.includes("turn on renting below"), "Offer adding a server without a dead settings link")
  need(!page.includes("Costs nothing now"), "Empty grid must not invent machines")
  const cards = countOf(page, /<article\b[^>]*\bclass="sv-machine machine"/g)
  need(cards === 0, `Empty grid must have no machine cards, got ${cards}`)
}

// CSS check: divider is one full-width 1px seam line with no margins.
{
  const css = readFileSync(resolve(import.meta.dir, "../../src/web/game/servers.css"), "utf8")
  const match = css.match(/\.sv-machine-divider\s*\{([^}]*)\}/)
  need(match, "Missing .sv-machine-divider rule in src/web/game/servers.css")
  const block = match[1]!
  need(/grid-column\s*:\s*1\s*\/\s*-1\s*;/.test(block), `.sv-machine-divider must span the grid: ${block}`)
  need(/height\s*:\s*1px\s*;/.test(block), `.sv-machine-divider must be 1px high: ${block}`)
  need(/background\s*:\s*var\(--seam\)\s*;/.test(block), `.sv-machine-divider must use var(--seam): ${block}`)
  need(!/\bmargin/.test(block), `.sv-machine-divider must not add margins: ${block}`)
}

console.log("Servers card & Who joined summary checks passed.")
