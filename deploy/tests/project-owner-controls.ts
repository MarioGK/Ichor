/**
 * Rendered-component verification for project Owner People and quest release controls:
 * - PeopleView action matrix across global owner, project Owner, and ordinary Member.
 * - Protected Owner rows (by ID and role, including global owner, self, and Project.owners).
 * - Invitations (Project.expected), long names/emails, absence of role-editing controls.
 * - Settings search visibility (`find`), `may("projectOwner", ...)`, tab `now` summary, and help text.
 * - Private repository settings stay global-owner-only even for project Owners.
 * - Release controls across QuestPageView, QuestCardView, and QuestLineView for both
 *   `Go live` (with live address) and `Update repository` (without live address).
 * - Scoped `Quest.may` matrix (including own-quest Stop vs other-quest no Stop),
 *   restricted quest Chat button, and immediate removal on demotion.
 */
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { ActionWhat } from "../../src/status.ts"
import type { Project, Quest, Task, User } from "../../src/types.ts"
import { QuestCardView } from "../../src/web/game/board.tsx"
import { QuestLineView } from "../../src/web/game/chat.tsx"
import { QuestPageView } from "../../src/web/game/quest.tsx"
import { find } from "../../src/web/settings/find.ts"
import { may, type Seen } from "../../src/web/settings/tab.ts"
import { tabs } from "../../src/web/settings/tabs.ts"

const NOW = 1_767_000_000_000
const noop = () => true

let passed = 0
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
  passed++
}

function count(html: string, re: RegExp): number {
  return [...html.matchAll(re)].length
}

function rowOf(html: string, personId: string): string {
  const marker = `data-person="${personId}"`
  const start = html.indexOf(marker)
  need(start >= 0, `Missing person row for "${personId}"`)
  const liStart = html.lastIndexOf("<li", start)
  const liEnd = html.indexOf("</li>", start)
  need(liStart >= 0 && liEnd > liStart, `Malformed <li> row for "${personId}"`)
  return html.slice(liStart, liEnd + 5)
}

function visibleOutsideDetails(html: string): string {
  let out = ""
  let i = 0
  while (i < html.length) {
    const start = html.indexOf("<details", i)
    if (start < 0) { out += html.slice(i); break }
    out += html.slice(i, start)
    const openEnd = html.indexOf(">", start)
    if (openEnd < 0) break
    const isOpen = /\bopen(?:=|\s|>)/.test(html.slice(start, openEnd + 1))
    let depth = 1
    let pos = openEnd + 1
    while (depth > 0 && pos < html.length) {
      const nextOpen = html.indexOf("<details", pos)
      const nextClose = html.indexOf("</details>", pos)
      if (nextClose < 0) { pos = html.length; break }
      if (nextOpen >= 0 && nextOpen < nextClose) { depth++; pos = nextOpen + 8 }
      else { depth--; pos = nextClose + 10 }
    }
    const block = html.slice(start, pos)
    if (isOpen) out += block
    else {
      const s0 = block.indexOf("<summary")
      const s1 = block.indexOf("</summary>")
      if (s0 >= 0 && s1 >= 0) out += block.slice(s0, s1 + 10)
    }
    i = pos
  }
  return out
}

const models = {
  god: "claudeAgent/claude-opus-4:high",
  leader: "claudeAgent/claude-opus-4:high",
  party: "claudeAgent/claude-sonnet-4:medium",
  judge: "claudeAgent/claude-opus-4:high",
  helper: "claudeAgent/claude-haiku-4:low",
}

const LONG_NAME = "Alexandria Bartholomew-Wellington The Third Of Northbridge Harbor"
const LONG_EMAIL = "alexandria.bartholomew-wellington.third@very-long-workspace-domain.example.invalid"

const globalOwnerUser: User = { id: "owner", name: "Mario", email: "mario@example.invalid", role: "owner", at: 1 }
const projOwnerSelf: User = { id: "powner1", name: "Rafael", email: "rafael@example.invalid", role: "member", at: 2 }
const projOwnerPeer: User = { id: "powner2", name: "Clara", email: "clara@example.invalid", role: "member", at: 3 }
const ordinaryMember: User = { id: "member1", name: LONG_NAME, email: LONG_EMAIL, role: "member", at: 4 }
const altGlobalOwner: User = { id: "owner-alt", name: "Mario Alt", email: "alt@example.invalid", role: "owner", at: 5 }
const users: User[] = [globalOwnerUser, projOwnerSelf, projOwnerPeer, ordinaryMember, altGlobalOwner]

const baseProject: Project = {
  id: "bryta",
  name: "Bryta",
  url: "https://example.invalid/bryta.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "ask",
  live: "https://bryta.example.invalid/health",
  models,
  members: ["powner1", "powner2", "member1"],
  owners: ["powner1", "powner2"],
  expected: ["pending.invite@example.invalid"],
}

const noLiveProject: Project = {
  ...baseProject,
  branch: "releases/stable",
  live: undefined,
}

// Check the existing tab before rendering PeopleView, which the old tab did not export.
const { people, PeopleView } = await import("../../src/web/settings/tabs/people.tsx")
need(may(people.items.add!.who, "member", { projectOwner: true }), "Project Owner must see the invitation control")

const renderPeople = (project: Project, liveMe: User, list: readonly User[] = users, hereUsers: readonly string[] = []) =>
  renderToStaticMarkup(createElement(PeopleView, {
    p: project,
    liveMe,
    users: list,
    hereUsers,
  }))

// ==========================================================================
// 1. PeopleView action matrix & protected rows
// ==========================================================================

{
  // Global owner: protected global owner, removable project Owners and Member, invite form & pending invite.
  const html = renderPeople(baseProject, globalOwnerUser, users, ["owner", "powner1", "member1"])
  const ownerRow = rowOf(html, "owner")
  const p1Row = rowOf(html, "powner1")
  const p2Row = rowOf(html, "powner2")
  const memRow = rowOf(html, "member1")

  need(ownerRow.includes('data-protected="true"') && !ownerRow.includes("Take out"), "Global owner must be protected from removal even for global owner")
  need(p1Row.includes("Take out") && p1Row.includes("Owner · rafael@example.invalid"), "Global owner must keep ability to remove project Owners and see their email")
  need(p2Row.includes("Take out") && p2Row.includes("Owner · clara@example.invalid"), "Global owner must keep ability to remove peer project Owners")
  need(memRow.includes("Take out") && memRow.includes(LONG_NAME) && memRow.includes(LONG_EMAIL), "Global owner must see long member name/email with Take out")
  need(html.includes("pending.invite@example.invalid") && html.includes("Take back"), "Global owner must see pending invite and Take back")
  need(html.includes("Let somebody in") && html.includes('class="joined add-person"'), "Global owner must see invite form")
  need(!/<select\b|role="radiogroup"|Make owner|Make member|Change role|Promote|Demote/i.test(html), "People tab must not add role-editing controls")
}

{
  // Project Owner: global owner, self, and peer project Owner are protected; ordinary Member & invites are manageable.
  const poProject: Project = { ...baseProject, projectOwner: true }
  const html = renderPeople(poProject, projOwnerSelf, users, ["powner1", "member1"])
  const ownerRow = rowOf(html, "owner")
  const p1Row = rowOf(html, "powner1")
  const p2Row = rowOf(html, "powner2")
  const memRow = rowOf(html, "member1")

  need(ownerRow.includes('data-protected="true"') && !ownerRow.includes("Take out"), "Global owner row must be protected from project Owner")
  need(p1Row.includes('data-protected="true"') && p1Row.includes("(you)") && !p1Row.includes("Take out"), "Project Owner self row must be protected")
  need(p2Row.includes('data-protected="true"') && !p2Row.includes("Take out"), "Peer project Owner row must be protected from project Owner")
  need(memRow.includes("Take out") && memRow.includes(LONG_NAME), "Project Owner must be able to remove ordinary Member with long name")
  need(!memRow.includes(LONG_EMAIL), "Project Owner must not expose member email when global owner did not provide it")
  need(html.includes("pending.invite@example.invalid") && html.includes("Take back"), "Project Owner must see pending invites and Take back")
  need(html.includes("Let somebody in") && html.includes('class="joined add-person"'), "Project Owner must see invite form")
  need(count(html, />Take out</g) === 1, "Project Owner must see exactly one Take out button (ordinary Member only)")
  need(count(html, />Take back</g) === 1, "Project Owner must see Take back for pending invite")
  need(!/<select\b|role="radiogroup"|Make owner|Make member|Change role|Promote|Demote/i.test(html), "Project Owner view must not add role-editing controls")
}

{
  // Protected rows by ID and role even when global owner ID appears inside p.members or p.owners omits self.
  const weirdProject: Project = {
    ...baseProject,
    members: ["owner", "owner-alt", "powner1", "member1"],
    owners: [],
    projectOwner: true,
  }
  const html = renderPeople(weirdProject, projOwnerSelf, [
    { ...globalOwnerUser, role: "member" },
    altGlobalOwner,
    projOwnerSelf,
    ordinaryMember,
  ])
  need(rowOf(html, "owner").includes('data-protected="true"') && !rowOf(html, "owner").includes("Take out"), 'ID "owner" must stay protected even without role="owner"')
  need(rowOf(html, "owner-alt").includes('data-protected="true"') && !rowOf(html, "owner-alt").includes("Take out"), 'Account with role="owner" must stay protected')
  need(rowOf(html, "powner1").includes('data-protected="true"') && !rowOf(html, "powner1").includes("Take out"), "Self row must stay protected when projectOwner === true even if owners is empty")
  need(rowOf(html, "member1").includes("Take out"), "Ordinary Member stays removable")
}

{
  // Ordinary Member & demoted open-page state transition.
  const promotedHtml = renderPeople({ ...baseProject, projectOwner: true }, projOwnerSelf)
  const demotedHtml = renderPeople({ ...baseProject, owners: ["powner2"], projectOwner: false }, projOwnerSelf)
  const memberHtml = renderPeople({ ...baseProject, owners: [], projectOwner: undefined }, ordinaryMember)

  need(promotedHtml.includes("Take out") && promotedHtml.includes("Take back") && promotedHtml.includes("Let somebody in"), "Promoted project Owner gets management controls")
  for (const [label, html] of [["demoted", demotedHtml], ["member", memberHtml]] as const) {
    need(!html.includes("Take out"), `${label}: must not see Take out`)
    need(!html.includes("Take back"), `${label}: must not see Take back`)
    need(!html.includes("pending.invite@example.invalid"), `${label}: must not see pending invitations`)
    need(!html.includes("Let somebody in"), `${label}: must not see invite form`)
    need(html.includes("Who shares this God"), `${label}: must still see the member list`)
  }
}

// ==========================================================================
// 2. Settings visibility, search, help text, and private settings isolation
// ==========================================================================

{
  const poProject: Project = { ...baseProject, projectOwner: true }
  const memProject: Project = { ...baseProject, projectOwner: false }
  const baseLive = { project: [], room: [], settings: [], server: [], habit: [] } as unknown as Seen["live"]

  need(may("projectOwner", "owner") === true, "Global owner passes projectOwner visibility")
  need(may("projectOwner", "member", poProject) === true, "Project Owner passes projectOwner visibility")
  need(may("projectOwner", "member", memProject) === false, "Ordinary Member fails projectOwner visibility")
  need(may("projectOwner", "member") === false, "Missing project fails projectOwner visibility")
  need(may("projectOwner", "guest", poProject) === false, "Guest fails projectOwner visibility")
  need(may("owner", "member", poProject) === false, "Project Owner must not pass global owner-only visibility")

  // Private repository and live policy stay global-owner-only.
  for (const [tabId, itemId] of [["general", "url"], ["general", "branch"], ["live", "push"], ["live", "site"]] as const) {
    const tab = tabs.find(t => t.place === "god" && t.id === tabId)!
    const item = tab.items[itemId]!
    const visible = (role: Seen["role"], p: Project) => may(tab.who, role, p) && may(item.who, role, p)
    need(visible("owner", baseProject), `Global owner must see ${tabId}/${itemId}`)
    need(!visible("member", poProject), `${tabId}/${itemId} must remain global-owner-only for project Owners`)
  }

  // Search includes "Let somebody in" for global owner & project Owner, hides it for ordinary Member.
  const searchIds = (role: Seen["role"], p: Project) =>
    find(tabs, "invite", { role, p, live: baseLive }).map(h => `${h.tab.id}/${h.item?.id ?? ""}`)
  need(searchIds("owner", poProject).includes("people/add"), "Global owner search finds people/add")
  need(searchIds("member", poProject).includes("people/add"), "Project Owner search finds people/add")
  need(!searchIds("member", memProject).includes("people/add"), "Ordinary Member search hides people/add")

  // Tab summary omits invite count without management rights.
  need(people.now!({ role: "owner", p: baseProject, live: baseLive })?.includes("1 invited"), "Global owner summary includes invite count")
  need(people.now!({ role: "member", p: poProject, live: baseLive })?.includes("1 invited"), "Project Owner summary includes invite count")
  need(!people.now!({ role: "member", p: memProject, live: baseLive })?.includes("invited"), "Ordinary Member summary hides invite count")

  // Help wording describes project Owner boundaries clearly.
  need(people.items.people!.help.includes("Owners can invite and remove Members"), "People help must mention Owners can invite and remove Members")
  need(people.items.people!.help.includes("only the global owner can change Owners"), "People help must mention only the global owner can change Owners")
}

// ==========================================================================
// 3. Quest release controls across QuestPage, QuestCard, and QuestLine
// ==========================================================================

const MEMBER_BASE_MAY: ActionWhat[] = ["say", "change", "pause", "resume", "again", "anyway", "later", "make"]
const MEMBER_OWN_MAY: ActionWhat[] = [...MEMBER_BASE_MAY, "go", "model", "stop"]
const PROJECT_OWNER_OTHER_MAY: ActionWhat[] = [...MEMBER_BASE_MAY, "push"]
const PROJECT_OWNER_OWN_MAY: ActionWhat[] = [...MEMBER_OWN_MAY, "push"]

const baseQuest: Quest = {
  id: "q-release",
  n: 42,
  project: baseProject.id,
  title: "Ship project ownership controls",
  goal: "Enforce scoped release approvals",
  state: "push?",
  by: "someone-else",
  round: 1,
  at: NOW - 600_000,
  built: "Added project-scoped approval checks.",
  customers: "Project Owners can approve releases in their own project.",
  commit: "abc1234",
  notice: {
    commit: "abc1234",
    at: NOW - 10_000,
    areas: {
      payments: { state: "no", reason: "No payment code changed." },
      taxes: { state: "no", reason: "No tax code changed." },
      signin: { state: "no", reason: "No sign-in code changed." },
      data: { state: "no", reason: "No stored data changed." },
    },
    takeBack: { state: "yes", reason: "One commit to revert." },
  },
}

const tasks: Task[] = [
  { id: "t1", quest: baseQuest.id, n: 1, title: "Update controls", brief: "b", after: [], state: "done", tries: 0 },
]

function renderSurfaces(q: Quest, project: Project, me: User) {
  return [
    {
      name: "quest",
      html: renderToStaticMarkup(createElement(QuestPageView, {
        q,
        tasks,
        quests: [q],
        allTasks: tasks,
        project,
        leaders: [],
        users,
        media: [],
        me,
        locked: false,
        guest: false,
        backTo: `w/${project.id}/board`,
        backLabel: "Back to board",
        backShort: "Board",
        now: NOW,
        tell: noop,
      })),
    },
    {
      name: "board",
      html: renderToStaticMarkup(createElement(QuestCardView, {
        q,
        tasks,
        project,
        allQuests: [q],
        owner: true,
        locked: false,
        full: true,
        expandable: true,
        defaultExpanded: true,
        tell: noop,
        now: NOW,
      })),
    },
    {
      name: "chat",
      html: renderToStaticMarkup(createElement(QuestLineView, {
        q,
        tasks,
        project,
        owner: true,
        locked: false,
        tell: noop,
        now: NOW,
      })),
    },
  ]
}

const cases: {
  label: string
  may?: ActionWhat[]
  me: User
  expectCard: boolean
  expectStop: boolean | { quest: boolean; board: boolean; chat: boolean }
  expectChange: boolean
  expectChat: boolean
}[] = [
  { label: "global owner", may: undefined, me: globalOwnerUser, expectCard: true, expectStop: true, expectChange: true, expectChat: true },
  { label: "project owner (other wish)", may: PROJECT_OWNER_OTHER_MAY, me: projOwnerSelf, expectCard: true, expectStop: false, expectChange: true, expectChat: false },
  { label: "project owner (own wish)", may: PROJECT_OWNER_OWN_MAY, me: projOwnerSelf, expectCard: true, expectStop: true, expectChange: true, expectChat: false },
  { label: "ordinary member (other wish)", may: MEMBER_BASE_MAY, me: ordinaryMember, expectCard: false, expectStop: false, expectChange: true, expectChat: false },
  { label: "ordinary member (own wish)", may: MEMBER_OWN_MAY, me: ordinaryMember, expectCard: false, expectStop: { quest: true, board: true, chat: false }, expectChange: true, expectChat: false },
]

for (const [variant, proj, expectedBtn, forbiddenBtn] of [
  ["live", baseProject, "Go live", "Update repository"],
  ["no-live", noLiveProject, "Update repository", "Go live"],
] as const) {
  for (const c of cases) {
    const q: Quest = { ...baseQuest, may: c.may }
    const place = c.me === projOwnerSelf ? { ...proj, projectOwner: true } : proj
    for (const s of renderSurfaces(q, place, c.me)) {
      const tag = `${variant}/${c.label}/${s.name}`
      const stopExpected = typeof c.expectStop === "boolean" ? c.expectStop : c.expectStop[s.name as "quest" | "board" | "chat"]
      need(s.html.includes('data-golive-card="true"') === c.expectCard, `${tag}: GoLiveCard expected=${c.expectCard}`)
      need(new RegExp(`>${expectedBtn}<`).test(s.html) === c.expectCard, `${tag}: "${expectedBtn}" expected=${c.expectCard}`)
      need(!new RegExp(`>${forbiddenBtn}<`).test(s.html), `${tag}: must not render "${forbiddenBtn}"`)
      need(/>Stop</.test(s.html) === stopExpected, `${tag}: "Stop" expected=${stopExpected}`)
      const waitingInChat = s.name === "chat" && !c.expectCard
      if (waitingInChat) need(s.html.includes('data-tier="wait"'), `${tag}: expected a waiting row`)
      const changeExpected = c.expectChange && !waitingInChat
      need(/>Change something</.test(s.html) === changeExpected, `${tag}: "Change something" expected=${changeExpected}`)
      if (variant === "no-live" && c.expectCard) {
        need(s.html.includes(noLiveProject.branch) && !visibleOutsideDetails(s.html).includes(noLiveProject.branch), `${tag}: target branch must stay folded in Details`)
      }
      if (s.name === "quest") {
        need(s.html.includes("gq-chat-entry-btn") === c.expectChat, `${tag}: quest chat button expected=${c.expectChat}`)
      }
    }
  }
}

// Demotion transition on an open push? quest removes GoLiveCard immediately across all surfaces.
for (const [variant, proj, btn] of [
  ["live", baseProject, "Go live"],
  ["no-live", noLiveProject, "Update repository"],
] as const) {
  const before = renderSurfaces({ ...baseQuest, may: PROJECT_OWNER_OTHER_MAY }, { ...proj, projectOwner: true }, projOwnerSelf)
  const after = renderSurfaces({ ...baseQuest, may: MEMBER_BASE_MAY }, { ...proj, projectOwner: false }, projOwnerSelf)
  for (let i = 0; i < before.length; i++) {
    need(before[i]!.html.includes('data-golive-card="true"') && before[i]!.html.includes(`>${btn}<`), `${variant}/${before[i]!.name}: expected release card before demotion`)
    need(!after[i]!.html.includes('data-golive-card="true"') && !after[i]!.html.includes(`>${btn}<`), `${variant}/${after[i]!.name}: release card must disappear immediately after demotion`)
  }
}

console.log(`Project owner controls: ${passed} checks passed (People matrix, protected rows, long names, search, private settings, both release variants, and demotion transitions).`)
