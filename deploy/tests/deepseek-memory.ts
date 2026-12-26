import { equal, ok } from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { Children, createElement, isValidElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { BALANCED } from "../../src/model-sets.ts"
import { rulesFor } from "../../src/teach.ts"
import type { Project, Server } from "../../src/types.ts"
import { useLiveStore } from "../../src/web/live.ts"
import type { ModelsHook } from "../../src/web/models.tsx"
import { DeepSeek } from "../../src/web/teach/deepseek.tsx"

const key = "opencode/go/deepseek/DeepSeek-V4-Flash"
const p: Project = {
  id: "p", name: "Test", url: "", branch: "main", rule: "any", servers: [],
  push: "ask", models: { ...BALANCED, party: key },
}

// Open the real disclosure during the first render so React renders the offers on the next pass.
function OpenOffers({ cat }: { cat: ModelsHook }) {
  const panel = DeepSeek({ cat, p, gods: [p], rules: rulesFor(), choose: () => {} })
  const toggle = Children.toArray(panel.props.children)[0]
  ok(isValidElement<{ "aria-expanded": boolean; onClick: () => void }>(toggle))
  if (!toggle.props["aria-expanded"]) toggle.props.onClick()
  return panel
}

const home = mkdtempSync("/tmp/ichor-deepseek-memory-")
const previousServers = useLiveStore.getState().server
try {
  process.env.ICHOR_HOME = home
  process.env.ICHOR_TEST = "1"
  process.env.TS_KEY = ""
  const { crowd, room } = await import("../../src/servers.ts")

  function check(totalGb: number, freeGb: number, diskGb: number, available: boolean) {
    const id = "east", at = Date.now()
    const server: Server = {
      id, on: true, ssh: null,
      load: { at, online: true, cores: 8, load1: 1, totalGb, freeGb, diskGb },
    }
    equal(crowd(id).agents, 0)
    const score = room(server)
    useLiveStore.setState({ server: [server] })
    const cat: ModelsHook = {
      at, list: undefined, loading: false, refreshing: false, error: "",
      servers: [{ id, at, goodAt: at, ok: true, more: 0 }],
      models: [{ key, name: "DeepSeek Flash", maker: "DeepSeek", levels: [], star: false,
        servers: [{ id, listed: true, can: true }] }],
    }
    const html = renderToStaticMarkup(createElement(OpenOffers, { cat }))
    const offer = html.split(`data-offer="${key}"`)[1]?.split("</section>")[0]
    ok(offer, html)
    const label = offer.match(/<strong>([^<]+)<\/strong>/)?.[1]
    const action = offer.match(/<button\b[^>]*>.*?<span[^>]*>([^<]+)<\/span>/)?.[1]
    console.log({ totalGb, freeGb, diskGb, room: score, label, action })
    if (available) ok(score > 0)
    else equal(score, 0)
    equal(label, available ? "Available" : "Low memory or disk")
    equal(action, available ? "Use in rule 5" : undefined)
    equal(crowd(id).agents, 0, "Opening the offers must not reserve an agent slot.")
    if (!available) ok(!offer.includes("Available") && !offer.includes("Use in rule 5"))
  }

  check(62, 4.2, 20, false)
  check(62, 4.7, 20, true)
  check(10, 2.5, 8, false)
  check(10, 2.7, 8, true)
  check(62, 4.7, 7, false)
} finally {
  useLiveStore.setState({ server: previousServers })
  rmSync(home, { recursive: true, force: true })
}
