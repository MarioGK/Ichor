import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Me } from "../../src/auth.ts"
import { history, past } from "../../src/history.ts"
import { HistoryView } from "../../src/web/game/history.tsx"
import { QuestPageView, synthQuestAgents } from "../../src/web/game/quest.tsx"
import { expected, forbidden, records, team, type Account } from "../history-attribution-fixtures.ts"
import { NOW, project, titleOf } from "../made-up.ts"

function checkList(html: string, want: ReturnType<typeof expected>, context: string) {
  const lists = [...html.matchAll(/<ul[^>]*aria-label="Attribution"[^>]*>([\s\S]*?)<\/ul>/g)]
  assert.equal(lists.length, Number(want.length > 0), context + " list count")
  assert.equal(html.match(/class="gq-attrib-row"/g)?.length ?? 0, want.length, context + " row count")
  const rows = [...(lists[0]?.[1] ?? "").matchAll(/<li\b([^>]*)>([\s\S]*?)<\/li>/g)].map(([, attrs, body]) => ({
    role: attrs!.match(/data-role="([^"]+)"/)?.[1],
    label: body!.match(/class="gq-attrib-role">([^<]+)</)?.[1],
    name: body!.match(/class="gq-attrib-name">([^<]+)</)?.[1],
    iso: body!.match(/<time[^>]*datetime="([^"]+)"/i)?.[1],
    time: body!.match(/<time[^>]*>([^<]+)</)?.[1],
  }))
  assert.deepEqual(rows, want, context)
}

const home = mkdtempSync("/tmp/ichor-history-attribution-")
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, savePeople } = await import("../../src/store.ts")
  const { docsFor } = await import("../../src/shared.ts")
  const { roleOf } = await import("../../src/member.ts")
  const fixture = records()
  for (const u of fixture.users) save("user", u)
  for (const p of fixture.projects) save("project", p)
  savePeople(project.id, team, [], ["lead"])
  for (const m of fixture.messages) save("message", m)
  for (const q of fixture.quests) save("quest", q)

  function verify(id: Account, access = true, writerVisible = true) {
    const me: Me = { id, owner: id === "global", session: id }
    const { quest: quests, user: users, project: projects } = docsFor(me)
    const workspace = projects.find(p => p.id === project.id)
    const guest = roleOf(me) === "guest"
    assert.equal(!!workspace, access)
    assert.equal(guest, !access)
    const local = quests.filter(q => q.project === project.id)
    const ids = local.map(q => q.id)
    assert.deepEqual(ids.sort(), access ? ["automatic", "exports", "legacy", "missing", "mixed", "reports"] : [])
    assert.equal(quests.some(q => q.id === "remote-quest"), me.owner)
    const props = {
      projectId: project.id, data: history(quests, [], project.id, NOW), now: NOW, guest, quests, users,
      running: local.filter(q => q.state === "working").map(q => past(q, [], NOW)), initialExpanded: ids,
    }
    const html = renderToStaticMarkup(createElement(HistoryView, props))
    const hidden = forbidden(me.owner, writerVisible)
    for (const value of hidden) assert(!html.includes(value), id + " History disclosed " + value)
    if (!workspace) {
      assert.match(html, /History is for the workspace owner/)
      assert.doesNotMatch(html, /hist-row-|gq-attrib|Report authors|Export reports/)
      return
    }
    let total = 0
    for (const q of local) {
      const context = id + " " + q.id
      const want = expected(q.id, me.owner, writerVisible)
      total += want.length
      const details = renderToStaticMarkup(createElement(QuestPageView, {
        q, quests, project: workspace, users, tasks: [], agents: synthQuestAgents(q, []), leaders: [], media: [], usualMap: {},
        titleOf, backTo: "w/lantern/history", backLabel: "Back to History", backShort: "History",
        now: NOW, connected: true, tell: () => true, target: "asked", guest,
      }))
      // Active Details renders both layouts in SSR. CSS shows one at a time.
      if (q.state === "working") {
        const asked = /<section\b[^>]*data-target="asked"[^>]*>[\s\S]*?<\/section>/g
        const sections = [...details.matchAll(asked)]
        assert.equal(sections.length, 2, context + " desktop and mobile Details")
        for (const [i, section] of sections.entries()) {
          checkList(section[0], want, context + (i === 0 ? " desktop Details" : " mobile Details"))
        }
        checkList(details.replace(asked, ""), [], context + " outside Details")
      } else checkList(details, want, context + " Details")
      const expanded = html.match(new RegExp('<tr[^>]*id="hist-detail-' + q.id + '"[^>]*>([\\s\\S]*?)</tr>'))
      assert(expanded, context + " missing expanded row")
      checkList(expanded[1]!, want, context + " History")
    }
    assert.equal(html.match(/class="gq-attrib-row"/g)?.length ?? 0, total, id + " extra History entries")
    console.log(id, ids.length, "quests,", total, "matching credits")
  }

  verify("global")
  verify("member")
  verify("lead")
  verify("guest", false)
  savePeople(project.id, team.filter(id => id !== "writer"), [], ["lead"])
  verify("member", true, false)
  verify("lead", true, false)
  verify("global")
  savePeople(project.id, ["lead", "editor"], [], ["lead"])
  verify("member", false)
  savePeople(project.id, team, [], ["lead"])
  verify("member")
} finally {
  rmSync(home, { recursive: true, force: true })
}
