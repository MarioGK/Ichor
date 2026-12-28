import type { Me } from "./auth.ts"
import { goalViewer, releaseGoals } from "./release-goals.ts"
import { get } from "./store.ts"

const reply = (body: unknown, status = 200) => Response.json(body, {
  status, headers: { "cache-control": "private, no-store" },
})
const denied = () => reply({ error: "Release goal unavailable." }, 403)

export async function releaseGoalRoute(r: Request, id: string, me: Me, stopping: () => boolean, goals = releaseGoals) {
  const original = get("quest", id)
  function viewer() {
    const q = get("quest", id)
    if (!stopping() && q && original && q.project === original.project && q.at === original.at && q.n === original.n &&
      goalViewer(me, q.project)) return me
  }
  if (!viewer()) return denied()
  try {
    if (r.method === "POST") {
      const body: unknown = await r.json().catch(() => null)
      const actor = viewer()
      if (!actor) return denied()
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1 ||
        !("metric" in body) || typeof body.metric !== "string" || !body.metric) {
        return reply({ error: "Choose one available metric." }, 400)
      }
      const status = await goals.attach(id, actor, body.metric)
      if (!viewer() || status === 403) return denied()
      if (status === 409) return reply({ error: "A goal is already attached." }, 409)
    } else if (r.method !== "GET") return reply({}, 405)
    const actor = viewer()
    const data = actor && goals.view(id, actor)
    return data ? reply(data) : denied()
  } catch {
    return reply({ error: "Release goal unavailable." }, 503)
  }
}
