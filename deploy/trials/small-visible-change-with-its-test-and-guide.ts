/** Replays the recorded request and the four changed files of quest 190, which three builders and a Leader made, as one small quest. */
import { need } from "../trial-root.ts"
import { json, byRole } from "../trial-t3.ts"
import { god, scenario } from "../trial-kit.ts"

const FILES = {
  "src/web/game/menu.tsx": "export const Menu = () => <nav><a>Agents</a><footer><a>Settings</a></footer></nav>\n",
  "src/web/game/menu.css": ".menu footer { display: block }\n",
  "deploy/tests/world.ts": "process.exit(0)\n",
  "docs/product/navigation.md": "Agents is below Inbox.\n",
}
const TEST = `const text = await Bun.file("src/web/game/menu.tsx").text()\nconst ok = /<footer><a>Agents<\\/a><a>Settings/.test(text)\nconsole.log(ok ? "Agents is left of Settings" : "Agents is not in the footer")\nprocess.exit(ok ? 0 : 1)\n`

await scenario("small visible change with its test and guide takes one builder and asks the Angel for a picture", async c => {
  const owner = c.store.save("user", { id: "owner", name: "Owner", email: "", role: "owner", at: 1 })
  const p = c.project({ push: "alone" }, FILES)
  let look = "", build = "", rules = ""
  c.agent(byRole({
    god: t => {
      rules = t.message
      const tag = note.id.slice(-6)
      return json({ reply: "On it.", notes: [{ id: tag, became: "quest" }], quests: [{ title: "Move Agents beside Settings in the navigation footer", small: true, notes: [tag],
        goal: "Move the Agents button into the footer, left of Settings. Keep its route and access. Check 360, 390 and 1440px and update the guide." }] })
    },
    builder: t => {
      build = t.message
      t.write("src/web/game/menu.tsx", "export const Menu = () => <nav><footer><a>Agents</a><a>Settings</a></footer></nav>\n")
      t.write("src/web/game/menu.css", ".menu footer { display: grid; grid-template-columns: 1fr 1fr }\n")
      t.write("deploy/tests/world.ts", TEST)
      t.write("docs/product/navigation.md", "Agents is beside Settings.\n")
      t.ship("Move Agents beside Settings")
      return json({ done: true, small: true, result: "Agents is beside Settings.", summary: "Moved it.", shots: [],
        proof: [{ run: "bun deploy/tests/world.ts", exit: 0, minutes: 2, before: true, files: ["deploy/tests/world.ts"] }] })
    },
    judge: t => {
      look = t.message
      // No picture was saved: the Angel may pass on what it saw, but the picture must not count as seen.
      return json({ passed: true, small: true, built: "Agents is beside Settings.", look: "", evidence: ["P1 fails on main and passes here"],
        asked: [{ of: 1, there: true, saw: "Agents stands left of Settings", proof: ["P1"] }], findings: [], shots: [] })
    },
  }))
  const note = god.wish(p, { text: "Move the agents to the bottom of the nabmenu right beside on of the settings on its left", by: owner.id })
  const q = await c.waitUntil("the quest", () => c.store.all("quest").find(x => x.project === p.id))
  const done = await c.waitFor(q.id, x => x.state === "delivered")
  need(done.small && !done.large && !done.hero, `It must stay in the fast lane: ${JSON.stringify(done.large)}`)
  need(c.tasks(q.id).length === 1 && !c.turns.some(t => t.title.includes("[LEADER]")), "One builder and no Leader.")
  const [run, picture] = [done.proofs?.find(x => x.what.run?.includes("world.ts")), done.proofs?.find(x => x.what.picture)]
  need(run?.state === "ok" && run.before?.code === 1 && run.now?.code === 0, `The test must fail on main and pass here: ${JSON.stringify(run)}`)
  need(picture && /360, 390 and 1440 px/.test(picture.what.picture!), `The Angel must be asked for a picture: ${JSON.stringify(done.proofs?.map(x => x.what))}`)
  need(!picture.shot && picture.state !== "ok", "A picture that nobody saved is never proof.")
  need(look.includes(picture.id) && look.includes("360, 390 and 1440 px"), `The Angel must read the request:\n${look}`)
  need(rules.includes('Set "small" on every quest.') && build.includes("The test, guide and styles it needs belong to it"), "God and builder must share the same scope.")
  need(c.mainFile(p, "docs/product/navigation.md") === "Agents is beside Settings.\n", "The guide goes live with it.")
})
