/** Checks that agent-only server cards say one clear thing and Who joined sits beside its arrow. */
import { readFileSync } from "node:fs"
import { resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults as rentDefaults } from "../../src/elastic.ts"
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
  const line = 'class="sv-rental-divider"'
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

console.log("Servers card & Who joined summary checks passed.")
