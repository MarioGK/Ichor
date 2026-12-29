/** Focused checks for removing /settings/about, global/workspace rent Settings tabs, and manual rental knobs. */
import { existsSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { defaults } from "../../src/rent-sizes.ts"
import { parseRoute } from "../../src/web/routes.ts"
import { ServersRentPanel, type ServersRentPanelLive } from "../../src/web/game/servers-rent-panel.tsx"
import { find } from "../../src/web/settings/find.ts"
import { redirectLegacySettingsTab } from "../../src/web/settings/legacy-redirect.ts"
import { Usage } from "../../src/web/settings/rent-parts.tsx"
import { tabs } from "../../src/web/settings/tabs.ts"
import type { Seen } from "../../src/web/settings/tab.ts"
import type { Project, Server, Settings } from "../../src/types.ts"

const ROOT = join(import.meta.dir, "../..")
let passed = 0
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
  passed++
}

// 1. Removed tabs are gone from the registry and disk.
need(!tabs.some(t => t.place === "ichor" && t.id === "about"), "ichor/about must be removed from settings tabs")
need(!tabs.some(t => t.place === "ichor" && t.id === "rent"), "ichor/rent must be removed from settings tabs")
need(!tabs.some(t => t.place === "god" && t.id === "rent"), "god/rent must be removed from settings tabs")
for (const rel of [
  "src/web/settings/tabs/about.tsx",
  "src/web/settings/tabs/rent.tsx",
  "src/web/settings/tabs/hire.tsx",
]) {
  need(!existsSync(join(ROOT, rel)), `${rel} must be deleted`)
}

// 2. Settings search no longer surfaces removed tabs or manual rental knobs.
const ownerSeen = { role: "owner", live: { project: [], room: [], settings: [], server: [], habit: [] } } as unknown as Seen
for (const q of ["about", "budget month", "money day", "agent 37", "disk of each"]) {
  const hits = find(tabs, q, ownerSeen)
  need(!hits.some(h => h.tab.id === "about" || h.tab.id === "rent"), `Search "${q}" must not hit removed tabs`)
}

// 3. Legacy URL redirects route safely by role and leave active tabs untouched.
need(redirectLegacySettingsTab("ichor", "about", undefined, "owner") === "servers", "owner /settings/about redirects to servers")
need(redirectLegacySettingsTab("ichor", "about", undefined, "member") === "settings", "member /settings/about redirects to settings")
need(redirectLegacySettingsTab("ichor", "about", undefined, "guest") === "settings", "guest /settings/about redirects to settings")
need(redirectLegacySettingsTab("ichor", "rent", undefined, "owner") === "servers", "owner /settings/rent redirects to servers")
need(redirectLegacySettingsTab("ichor", "rent", undefined, "member") === "settings", "member /settings/rent redirects to settings")
need(redirectLegacySettingsTab("ichor", "rent", undefined, "guest") === "settings", "guest /settings/rent redirects to settings")
need(redirectLegacySettingsTab("god", "rent", "p1", "owner") === "servers", "owner /w/p1/setup/rent redirects to servers")
need(redirectLegacySettingsTab("god", "rent", "p1", "member") === "w/p1/setup", "member /w/p1/setup/rent redirects to w/p1/setup")
need(redirectLegacySettingsTab("god", "rent", "p 1", "member") === "w/p%201/setup", "workspace id is encoded in redirect")
need(redirectLegacySettingsTab("god", "rent", undefined, "member") === "settings", "missing workspace falls back to settings")
need(redirectLegacySettingsTab("ichor", "you", undefined, "owner") === undefined, "active tab you must not redirect")
need(redirectLegacySettingsTab("ichor", "github", undefined, "owner") === undefined, "active tab github must not redirect")
need(redirectLegacySettingsTab("ichor", "servers", undefined, "owner") === undefined, "active tab servers must not redirect")
need(redirectLegacySettingsTab("god", "servers", "p1", "owner") === undefined, "active god tab servers must not redirect")
need(redirectLegacySettingsTab("god", "models", "p1", "owner") === undefined, "active god tab models must not redirect")

// Existing route parser still resolves legacy paths so Settings can redirect them.
need(parseRoute("#settings/about/keys").at === "settings" && parseRoute("#settings/about/keys").id === "about", "settings/about/keys parses to settings")
need(parseRoute("#settings/rent/machines").at === "settings" && parseRoute("#settings/rent/machines").id === "rent", "settings/rent/machines parses to settings")
need(parseRoute("#w/cinder/setup/rent/key").name === "workspace-setup" && parseRoute("#w/cinder/setup/rent/key").quest === "rent", "w/cinder/setup/rent/key parses to workspace-setup")

// 4. No dead links or manual rental knobs in owned files.
const ownedFiles = [
  "src/web/settings/tabs.ts",
  "src/web/settings/index.tsx",
  "src/web/settings/legacy-redirect.ts",
  "src/web/settings/rent-parts.tsx",
  "src/web/settings/rent-controls.tsx",
  "src/web/settings/rent-console.tsx",
  "src/web/game/servers-rent-panel.tsx",
]
for (const rel of ownedFiles) {
  const src = readFileSync(join(ROOT, rel), "utf8")
  need(!/settings\/about\b|settings\/rent(?![a-z-])|setup\/rent\b/.test(src), `${rel} must not contain dead links to removed Settings pages`)
  need(!/\bMachineRows\b|\bWorkspace limits\b|\bWake now\b/.test(src), `${rel} must not expose removed manual rental knobs`)
}

// 5. Servers still has its imported Usage helper from rent-parts.tsx.
need(typeof Usage === "function", "Usage helper must remain exported from rent-parts.tsx for servers.tsx")

// 6. The account row is operator-only. Machines appear once in the grid, never again inside this row.
const project: Project = {
  id: "p1",
  name: "Lantern",
  url: "https://github.com/example/lantern",
  branch: "main",
  rule: "any",
  servers: [],
} as unknown as Project

const settings: Settings = {
  id: "main",
  rent: { ...defaults, on: true, day_usd: 5, month_usd: 50, all_day_usd: 8, all_month_usd: 80 },
  rent_state: { halted: true, balance_usd: 42.5, day_usd: 1.25, month_usd: 9.75, memory_gb: 40, why: "GitHub key missing" },
  rents: {
    p1: {
      own: {},
      state: { day_usd: 1.25, month_usd: 9.75, why: "Limit reached" },
      key: { own: true, old: 1 },
    },
  },
} as unknown as Settings

const rentedAwake: Server = {
  id: "r-1",
  ssh: "",
  on: true,
  load: { online: true, at: Date.now(), cores: 4, load1: 1, freeGb: 8, totalGb: 16, diskGb: 20 },
  rented: {
    project: "p1",
    instance: "inst-1",
    state: "awake",
    made: Date.now() - 60_000,
    size: { type: "default", cpu: 2, memory_gb: 4, disk_gb: 20 },
    net: { ip: "100.64.0.12" },
    used: { now: 0.5, today: 0.4, tests: 3, usd: 0.12 },
  },
} as unknown as Server

const rentedAsleep: Server = {
  id: "r-2",
  ssh: "",
  on: true,
  rented: {
    project: "p1",
    instance: "inst-2",
    state: "asleep",
    made: Date.now() - 120_000,
    idle_since: Date.now() - 30_000,
    size: { type: "default", cpu: 4, memory_gb: 8, disk_gb: 20 },
  },
} as unknown as Server

const ownerLive: ServersRentPanelLive = {
  state: "open",
  me: { id: "u1", name: "Owner", role: "owner", email: "o@example.test" } as unknown as ServersRentPanelLive["me"],
  project: [project],
  server: [rentedAwake, rentedAsleep],
  settings: [settings],
}
const memberLive: ServersRentPanelLive = {
  ...ownerLive,
  me: { id: "u2", name: "Member", role: "member", email: "m@example.test" } as unknown as ServersRentPanelLive["me"],
}
const guestLive: ServersRentPanelLive = {
  ...ownerLive,
  me: { id: "u3", name: "Guest", role: "guest", email: "g@example.test" } as unknown as ServersRentPanelLive["me"],
}

need(renderToStaticMarkup(createElement(ServersRentPanel, { live: memberLive })).length === 0, "member must not see ServersRentPanel")
need(renderToStaticMarkup(createElement(ServersRentPanel, { live: guestLive })).length === 0, "guest must not see ServersRentPanel")

const html = renderToStaticMarkup(createElement(ServersRentPanel, { live: ownerLive }))
for (const expected of ["Agent 37", "Stopped", "Resume", "Today", "$1.25", "$8.00", "Month", "$9.75", "$80.00", "Wallet", "$42.50",
  "Lantern", "Own key", "Usage &amp; connections"]) {
  need(html.includes(expected), `ServersRentPanel missing expected text: ${expected}`)
}
const active = renderToStaticMarkup(createElement(ServersRentPanel, { live: { ...ownerLive, settings: [
  { ...settings, rent_state: { ...settings.rent_state!, halted: false, why: undefined } },
] } }))
need(active.includes(">Stop<") && active.includes("Automatic") && !active.includes(">Resume<"), "Only Stop appears while renting is active")
need(!html.includes(">Stop<"), "Stop cannot appear with Resume")
for (const forbidden of [
  "End all", "Remove key", "Replace key", "Try and use it", "type=\"password\"", "type=\"checkbox\"",
  "Sleep after work", "Run command", "Terminal &amp; logs", "r-1", "r-2",
  "Kind of machine",
  "Disk of each",
  "Sleep when idle for",
  "Delete after sleeping for",
  "Adaptive scheduling",
  "Workspace limits",
  "Wake now",
  "Size, limits and money",
  "settings/rent",
  "setup/rent",
  "settings/about",
]) {
  need(!html.includes(forbidden), `ServersRentPanel must not include removed knob/link: ${forbidden}`)
}

// 7. Backend diagnostic API (/about/keys, /about/data) stays intact and rejects unauthenticated requests.
await import("../../src/god.ts")
const { about: aboutApi } = await import("../../src/about.ts")
const unauthKeys = aboutApi(new Request("https://ichor.invalid/about/keys"), "keys")
need(unauthKeys?.status === 401, "GET /about/keys must remain active and require sign-in")
const unauthData = aboutApi(new Request("https://ichor.invalid/about/data"), "data")
need(unauthData?.status === 401, "GET /about/data must remain active and require sign-in")

console.log(`simple-settings: ${passed} checks passed.`)
process.exit(0)
