// bun deploy/fixtures/chat-model-pair.ts — open the printed URL. Choices stay in this tab.
import page from "./chat-model-pair.html"
import { forge, lantern, list } from "./chat-model-data.ts"
import { leaders, quests, tasks } from "../made-up.ts"

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  routes: {
    "/": page,
    "/models": () => Response.json(list),
  },
  fetch(request, server) {
    if (new URL(request.url).pathname === "/live" && server.upgrade(request)) return
    return new Response(null, { status: 404 })
  },
  websocket: {
    open(ws) {
      ws.send(JSON.stringify({
        hello: "pair",
        me: { id: "reader", name: "Reader", email: "", role: "owner", at: 1 },
        docs: { project: [forge, lantern], quest: quests, task: tasks, leader: leaders },
      }))
    },
    message(ws, message) {
      if (message === "?") return void ws.send(JSON.stringify({ mark: "pair" }))
      const change = JSON.parse(message.toString())
      const god = [forge, lantern].find(p => p.id === change.id)
      if (change.order !== "project" || !god || !change.models?.god) return
      const models = { ...god.models, god: change.models.god }
      ws.send(JSON.stringify({ kind: "project", doc: { ...god, models } }))
    },
  },
})
console.log(server.url.href)
