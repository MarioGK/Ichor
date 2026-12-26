/**
 * SSR & unit checks for the quest page proof-of-work UI:
 * - ProofList comes before What was built, Tasks, and What was asked in every state from working on
 * - the word "Proven" and the green mark (data-proof="proven") appear ONLY for a run/page verified by Ichor
 * - "Not proven" is visible outside of closed Details (inside visible row summary, never hidden in Details)
 * - a claim of the Angel without proof is NEVER green and shows "Not proven" + "The Angel says:"
 * - picture-only rows show "See the picture", NOT green, and are never duplicated in Shots
 * - output with HTML tags is escaped and shown as plain text only (never HTML or Markdown)
 * - > 6 rows put non-proven rows first (up to 6) with a button for the rest
 * - while asking, the open Plan shows for each task how it will be proven
 * - taskSay returns "Being proven" when task.proofs has one with state "runs"
 * - task rows show a proof line; task Details has "Helper's note" (not green) and "Note for the next one"
 * - cards for push?, going and delivered show proof count linking to quest page; What the Judge saw stays below
 * - a member gets the proofs of their own God and nothing of another one; a card for a guest shows none
 * - src/web/proof.tsx imports provenRows from src/proven.ts
 */
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { proofLine, provenCount, provenRows } from "../../src/proven.ts"
import { member, type Seen } from "../../src/member.ts"
import { taskSay, usual } from "../../src/status.ts"
import type { Proof, Quest, Task } from "../../src/types.ts"
import { QuestCardView } from "../../src/web/quest.tsx"
import { TaskProofLine } from "../../src/web/proof.tsx"
import { QuestPageView, type QuestPageViewProps } from "../../src/web/game/quest.tsx"
import { byKey, leaders, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function escapeHtml(s: string): string {
  return s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#x27;")
}

function hasText(html: string, text: string): boolean {
  return html.includes(text) || html.includes(escapeHtml(text))
}

function countMatches(html: string, re: RegExp): number {
  return [...html.matchAll(re)].length
}

/**
 * Keeps what a user sees on initial render: removes the hidden body of every closed `<details>`
 * while keeping its visible `<summary>...</summary>`.
 */
function visibleOnPage(html: string): string {
  let out = ""
  let i = 0
  while (i < html.length) {
    const start = html.indexOf("<details", i)
    if (start < 0) {
      out += html.slice(i)
      break
    }
    out += html.slice(i, start)
    const tagEnd = html.indexOf(">", start)
    need(tagEnd > start, "Malformed <details> tag")
    const openTag = html.slice(start, tagEnd + 1)
    const isOpen = /\bopen(?:=|[\s>])/.test(openTag)

    let depth = 1
    let pos = tagEnd + 1
    while (depth > 0) {
      const nextOpen = html.indexOf("<details", pos)
      const nextClose = html.indexOf("</details>", pos)
      need(nextClose >= 0, "Unclosed <details>")
      if (nextOpen >= 0 && nextOpen < nextClose) {
        depth++
        pos = nextOpen + 8
      } else {
        depth--
        pos = nextClose + 10
      }
    }
    const block = html.slice(start, pos)
    if (isOpen) {
      out += block
    } else {
      const sumStart = block.indexOf("<summary")
      const sumEnd = block.indexOf("</summary>")
      if (sumStart >= 0 && sumEnd > sumStart) {
        out += block.slice(sumStart, sumEnd + 10)
      }
    }
    i = pos
  }
  return out
}

const leaderById = new Map(leaders.map(l => [l.id, l]))
const usualAll = usual(quests, tasks, project.id)
const noopTell = () => true

function renderPage(q: Quest, over: Partial<QuestPageViewProps> = {}): string {
  const qTasks = over.tasks ?? tasks.filter(t => t.quest === q.id)
  return renderToStaticMarkup(createElement(QuestPageView, {
    q,
    tasks: qTasks,
    hero: q.hero ? leaderById.get(q.hero) : undefined,
    project,
    leaders,
    users: [],
    media: [],
    usualMap: usualAll,
    titleOf,
    backTo: `w/${project.id}/board`,
    backLabel: "Back to the quest board",
    backShort: "Board",
    now: NOW,
    tell: noopTell,
    ...over,
  }))
}

function renderCard(q: Quest, over: { owner?: boolean; full?: boolean; tasks?: Task[] } = {}): string {
  const qTasks = over.tasks ?? tasks.filter(t => t.quest === q.id)
  return renderToStaticMarkup(createElement(QuestCardView, {
    q,
    tasks: qTasks,
    hero: q.hero ? leaderById.get(q.hero) : undefined,
    project,
    usualMap: usualAll,
    titleOf,
    owner: over.owner ?? true,
    full: over.full ?? true,
    tell: noopTell,
    now: NOW,
  }))
}

// 0. Source invariant: src/web/proof.tsx imports provenRows from src/proven.ts.
{
  const src = readFileSync(join(import.meta.dir, "../../src/web/proof.tsx"), "utf8")
  need(src.includes('from "../proven.ts"') && src.includes("provenRows"), "src/web/proof.tsx must import provenRows from ../proven.ts")
  need(!src.includes("T3 Code"), "src/web/proof.tsx must never mention T3 Code")
}

// 1. ProofList comes directly after hero (NowNext, StepLine, MainButton), before What was built, Tasks, and What was asked.
{
  for (const key of ["proof_all", "proof_partial", "proof_running", "proof_failed", "proof_picture", "proof_legacy", "proof_many", "proof_long", "working_tasks", "judging", "push_ask", "going", "delivered"] as const) {
    const q = byKey[key]!
    const html = renderPage(q)
    const heroIdx = html.indexOf(q.state === "delivered" ? 'data-live="true"' : 'class="gk-plate gq-hud')
    const proofIdx = html.indexOf('data-target="proof"')
    const builtIdx = html.indexOf('data-target="built"')
    const tasksIdx = html.indexOf('aria-label="Parts map"')
    // The page holds "What was asked" twice: for wide screens up in the first column, for phones at the end.
    const askedIdx = html.lastIndexOf('data-target="asked"')

    need(heroIdx > 0 && proofIdx > heroIdx, `${key}: ProofList must come after the quest's head`)
    // A live quest leads with what was built and Try it; the proof follows right under it.
    if (q.state === "delivered") need(builtIdx > 0 && builtIdx < proofIdx, `${key}: proof comes right under what was built`)
    if (tasksIdx > 0) need(proofIdx < tasksIdx, `${key}: ProofList must come before the parts`)
    if (askedIdx > 0) need(proofIdx < askedIdx, `${key}: ProofList must come before What was asked`)
  }

  // States before working (posted, planning, asking) do not render ProofList.
  for (const key of ["posted", "planning", "asking"] as const) {
    const html = renderPage(byKey[key]!)
    need(!html.includes('data-target="proof"'), `${key}: ProofList should not appear before working`)
  }
}

// 2. All proven (proof_all): green Proven badge, count "3 of 3 proven", before/after text, opened details show exact command, exit, time, server, short commit.
{
  const q = byKey.proof_all!
  const html = renderPage(q)
  const vis = visibleOnPage(html)
  need(vis.includes("3 of 3 proven"), "proof_all: missing count 3 of 3 proven")
  need(vis.includes('class="proof-badge" data-proof="proven">Proven<'), "proof_all: missing green Proven badge")
  need(vis.includes("bun deploy/tests/export.ts"), "proof_all: missing command in visible row")
  need(vis.includes("passed in 41 s, and failed on the old code, as it must"), "proof_all: missing before/after summary")
  need(vis.includes("answered 200"), "proof_all: missing page status 200")
  need(!vis.includes("Not proven"), "proof_all: should not say Not proven when all 3 are proven")

  // Opened row includes exact command, exit code, time, server, short commit (8 chars) for now and old code.
  const rows = provenRows(q, tasks.filter(t => t.quest === q.id))
  const openHtml = renderPage(q, {
    openProofKeys: new Set([rows[0]!.key]),
    proofOutputs: {
      media_proof_all_1: "$ bun deploy/tests/export.ts\nexit 0\nExport check passed (12 cases).",
      media_proof_all_1_before: "$ bun deploy/tests/export.ts\nexit 1\nFAIL: exportText is not defined",
    },
  })
  need(openHtml.includes("On the old code"), "proof_all opened: missing old code section")
  need(openHtml.includes("44556677") && openHtml.includes("33445566"), "proof_all opened: missing short commits")
  need(openHtml.includes("north"), "proof_all opened: missing server")
  need(openHtml.includes("Export check passed (12 cases)."), "proof_all opened: missing real output")
  need(openHtml.includes("FAIL: exportText is not defined"), "proof_all opened: missing old code output")
}

// 3. Partial proof (proof_partial): 1 of 3 proven, Judge claim without proof is NOT green and shows Not proven + The Angel says:,
//    picture row is NOT green and shows See the picture, and picture is NOT duplicated in Shots.
{
  const q = byKey.proof_partial!
  const html = renderPage(q)
  const vis = visibleOnPage(html)
  need(vis.includes("1 of 3 proven"), "proof_partial: missing count 1 of 3 proven")
  need(vis.includes('class="proof-badge" data-proof="proven">Proven<'), "proof_partial: missing Proven for P1")
  need(vis.includes('class="proof-badge" data-proof="picture">See the picture<'), "proof_partial: missing See the picture for P2")
  need(vis.includes('class="proof-badge" data-proof="not">Not proven<'), "proof_partial: Not proven must be visible outside closed Details")
  need(vis.includes("No proof was named for this."), "proof_partial: missing reason for unproven Judge claim")
  need(vis.includes("The Angel says: Clicked export on a big sample and it looked responsive."), "proof_partial: missing quiet Angel quote")

  // Picture already shown by proof row must NOT be rendered a second time in Shots outside ProofList.
  const proofEnd = html.indexOf("</section>", html.indexOf('data-target="proof"'))
  const afterProof = html.slice(proofEnd)
  need(!afterProof.includes("shot_proof_partial"), "proof_partial: picture already shown in proof row must not be shown a second time")
}

// 4. Judge claim without proof and forged ok without run/status are NEVER green (no data-proof="proven", no >Proven<).
{
  const fakeQuest: Quest = {
    ...byKey.delivered!,
    id: "q-judge-claim-only",
    n: 901,
    proofs: [
      { id: "P1", what: { run: "bun test" }, state: "ok" }, // forged ok with NO now run!
      { id: "P2", what: { picture: "Only a picture" }, state: "ok", shot: "shot-pic-only" }, // picture only, never proven!
    ],
    asked: [
      { of: 1, what: "Judge claims feature works without any proof", there: true, saw: "I looked at the diff and everything is great!", proofs: [] },
      { of: 2, what: "Forged ok proof without a real Ichor run", there: true, saw: "All tests pass.", proofs: ["P1"] },
      { of: 3, what: "Picture only visual change", there: true, saw: "Looks good.", proofs: ["P2"] },
    ],
  }
  const html = renderPage(fakeQuest, { tasks: [] })
  const vis = visibleOnPage(html)
  need(!html.includes('data-proof="proven"'), "Judge claim / forged ok / picture only must NEVER be green (data-proof=proven)")
  need(!html.includes(">Proven<"), "Judge claim / forged ok / picture only must NEVER show Proven badge")
  need(vis.includes("0 of 3 proven"), "fakeQuest: expected 0 of 3 proven")
  need(vis.includes("Not proven"), "fakeQuest: Not proven must be visible outside closed Details")
  need(vis.includes("The Angel says: I looked at the diff and everything is great!"), "fakeQuest: missing The Angel says:")
  need(vis.includes("See the picture"), "fakeQuest: picture row must say See the picture")
}

// 5. Picture-only quest (proof_picture): NOT green, See the picture, picture not duplicated outside ProofList.
{
  const q = byKey.proof_picture!
  const html = renderPage(q)
  const vis = visibleOnPage(html)
  need(!html.includes('data-proof="proven"'), "proof_picture: must never be green")
  need(!html.includes(">Proven<"), "proof_picture: must never show Proven")
  need(vis.includes("0 of 1 proven"), "proof_picture: expected 0 of 1 proven")
  need(vis.includes("See the picture"), "proof_picture: missing See the picture")
  need(vis.includes("/media/shot_proof_picture"), "proof_picture: missing small picture preview")
  const proofEnd = html.indexOf("</section>", html.indexOf('data-target="proof"'))
  need(!html.slice(proofEnd).includes("shot_proof_picture"), "proof_picture: picture must not appear a second time")
}

// 6. Failed proofs (proof_failed): Not proven visible, shows exit failure, passed-before-and-after, and timeout.
{
  const q = byKey.proof_failed!
  const html = renderPage(q)
  const vis = visibleOnPage(html)
  need(!html.includes('data-proof="proven"'), "proof_failed: failed proofs must never be green")
  need(vis.includes("0 of 2 proven"), "proof_failed: expected 0 of 2 proven")
  need(vis.includes("Not proven"), "proof_failed: Not proven must be visible")
  need(vis.includes("Exited with 1, expected 0."), "proof_failed: missing wrong-exit reason")
  need(vis.includes("It also passes on the code from before, so it proves nothing."), "proof_failed: missing before/after failure reason")
  need(html.includes("Timed out"), "proof_failed: missing timeout label in details")
}

// 7. Proof running (proof_running): taskSay returns "Being proven", ProofList shows proven, running, and waiting.
{
  const q = byKey.proof_running!
  const qTasks = tasks.filter(t => t.quest === q.id)
  const t2 = qTasks.find(t => t.n === 2)!
  need(taskSay(t2, q, qTasks).word === "Being proven", `taskSay must return "Being proven" when task.proofs has state runs, got "${taskSay(t2, q, qTasks).word}"`)

  const html = renderPage(q)
  const vis = visibleOnPage(html)
  need(vis.includes("1 of 3 proven"), "proof_running: expected 1 of 3 proven")
  need(vis.includes("Being proven"), "proof_running: missing Being proven on task 2")
  need(vis.includes("Ichor is running this proof now."), "proof_running: missing plain running proof line")
  need(vis.includes("Waiting for Ichor to run this proof."), "proof_running: missing plain waiting proof line")
}

// 8. Legacy quest planned before this version (proof_legacy): Not proven visible, Helper's note (not green), Note for the next one.
{
  const q = byKey.proof_legacy!
  const html = renderPage(q)
  const vis = visibleOnPage(html)
  need(vis.includes("0 of 2 proven"), "proof_legacy: expected 0 of 2 proven")
  need(vis.includes("Not proven") && vis.includes("Its plan named no proof."), "proof_legacy: Not proven must be visible for pre-proof tasks")
  // The parts' own notes show once a part is opened.
  const noted = tasks.find(t => t.quest === q.id && t.checked && t.summary)
  need(noted, "proof_legacy: needs a part with a helper's note and a summary")
  const part = renderPage(q, { target: `task/${noted.id}` })
  need(!part.includes('class="jf-proof-ok'), "a helper's note must never carry the green mark")
  need(!part.includes(">What was checked<"), "task Details must not label helper note as What was checked")
  need(!part.includes(">Full summary<"), "task Details must rename Full summary to Note for the next one")
  need(part.includes("Helper&#x27;s note") || part.includes("Helper's note"), "task Details missing Helper's note")
  need(part.includes("Note for the next one"), "task Details missing Note for the next one")
}

// 9. More than 6 rows (proof_many, 25 asked things): shows 6 initially, ALL non-proven first, and "Show 19 more".
{
  const q = byKey.proof_many!
  const rows = provenRows(q, [])
  need(rows.length === 25, `proof_many: expected 25 rows, got ${rows.length}`)
  const { proven, all } = provenCount(rows)
  need(proven === 21 && all === 25, `proof_many: expected 21 of 25 proven, got ${proven} of ${all}`)

  const html = renderPage(q)
  const vis = visibleOnPage(html)
  need(vis.includes("21 of 25 proven"), "proof_many: missing count 21 of 25 proven")
  need(countMatches(html, /class="proof-item"/g) === 6, "proof_many: must render only 6 rows initially")
  need(vis.includes("Show 19 more"), "proof_many: missing Show 19 more button")

  // Requirements 10, 13 (picture), 17, 24 are the 4 non-proven rows and must appear BEFORE the first proven row!
  const idx10 = vis.indexOf("Requirement 10:")
  const idx13 = vis.indexOf("Requirement 13:")
  const idx17 = vis.indexOf("Requirement 17:")
  const idx24 = vis.indexOf("Requirement 24:")
  const idx1 = vis.indexOf("Requirement 1:")
  need(idx10 > 0 && idx13 > 0 && idx17 > 0 && idx24 > 0 && idx1 > 0, "proof_many: expected all 4 non-proven rows plus first proven rows in top 6")
  need(Math.max(idx10, idx13, idx17, idx24) < idx1, "proof_many: non-proven rows must come before proven rows")
}

// 10. While asking, the open Plan shows for each task how it will be proven.
{
  const q = byKey.asking!
  const html = renderPage(q)
  const vis = visibleOnPage(html)
  need(vis.includes("How each task will be proven"), "asking: open Plan missing How each task will be proven")
  need(vis.includes("bun deploy/tests/timer-settings.ts"), "asking: Plan missing task 1 prove command")
  need(vis.includes("bun deploy/tests/timer-chime.ts"), "asking: Plan missing task 2 prove command")
  need(vis.includes("Timer mute toggle in settings"), "asking: Plan missing task 2 prove picture")
}

// 11. Output with HTML tags is shown as plain text only (never HTML or Markdown).
{
  const tagPayload = '<script>alert("xss")</script><img src=x onerror="alert(1)"><b>not bold</b> [not a link](https://evil.invalid)'
  const qTags: Quest = {
    ...byKey.proof_all!,
    id: "q-proof-tags",
    n: 902,
    proofs: [
      {
        id: "P1",
        what: { run: "echo '<script>tag</script>'" },
        state: "ok",
        now: {
          key: "k-tag-1",
          commit: "cc22dd33ee44ff55667788990011223344556677",
          tree: "t-tag",
          code: 0,
          ms: 1500,
          at: NOW,
          server: "north",
          last: tagPayload,
          out: "media-tag-out",
        },
      },
      {
        id: "P2",
        what: { run: "echo fallback" },
        state: "ok",
        now: {
          key: "k-tag-2",
          commit: "cc22dd33ee44ff55667788990011223344556677",
          tree: "t-tag",
          code: 0,
          ms: 900,
          at: NOW,
          server: "north",
          last: tagPayload,
        },
      },
    ],
    asked: [
      { of: 1, what: "Fetched media output escapes HTML tags", there: true, saw: "Checked.", proofs: ["P1"] },
      { of: 2, what: "Inline fallback output escapes HTML tags", there: true, saw: "Checked.", proofs: ["P2"] },
    ],
  }
  const rows = provenRows(qTags, [])
  const html = renderPage(qTags, {
    tasks: [],
    openProofKeys: new Set(rows.map(r => r.key)),
    proofOutputs: { "media-tag-out": tagPayload },
  })
  need(!html.includes("<script>"), "output must NEVER render unescaped <script> tag")
  need(!html.includes('<img src=x'), "output must NEVER render unescaped <img> tag")
  need(!html.includes("<b>not bold</b>"), "output must NEVER render unescaped <b> tag")
  need(!html.includes('href="https://evil.invalid"'), "output must NEVER parse Markdown links")
  need(countMatches(html, /&lt;script&gt;alert\(&quot;xss&quot;\)&lt;\/script&gt;/g) === 2, "both fetched and fallback outputs must render escaped tags as plain text inside <pre>")
}

// 12. Quest cards: push?, going and delivered show proof count linking to quest page; What the Judge saw stays below; guests see none.
{
  for (const key of ["proof_partial", "going", "proof_all"] as const) {
    const q = byKey[key]!
    const html = renderCard(q)
    need(html.includes('class="card-proof"'), `${key} card: missing proof count line`)
    need(html.includes(`href="#w/${project.id}/quest/${q.id}"`), `${key} card: proof line must link to quest page`)
  }
  const pushCard = renderCard(byKey.proof_partial!)
  const proofIdx = pushCard.indexOf('class="card-proof"')
  const judgeIdx = pushCard.indexOf("What the Angel saw")
  need(proofIdx > 0 && judgeIdx > proofIdx, "push? card: What the Angel saw must stay below the proof count")
  need(pushCard.includes("1 of 3 proven"), "push? card: missing 1 of 3 proven count")

  const allCard = renderCard(byKey.proof_all!)
  need(allCard.includes('class="card-proof"') && allCard.includes('data-proof="proven"') && allCard.includes("3 of 3 proven"), "delivered all-proven card: missing green 3 of 3 proven")

  // Guest card must never show proof line or proof details.
  const guestCard = renderCard(byKey.proof_all!, { owner: false })
  need(!guestCard.includes("card-proof") && !guestCard.includes("3 of 3 proven") && !guestCard.includes("export.ts"), "guest card must not show proofs")
}

// 13. A member of this God gets its proofs, somebody of another God gets nothing.
{
  const who = (god: string): Seen => ({ me: { id: "u-mem" }, gods: new Set([god]), people: new Set() })
  const mine = member(who(project.id), "quest", byKey.proof_all!) as Quest | undefined
  need(mine?.proofs?.length === byKey.proof_all!.proofs!.length, "A member does not get the proofs of their God.")
  need(member(who("elsewhere"), "quest", byKey.proof_all!) === undefined, "A quest of another God reaches a member.")
  const qTask = tasks.find(t => t.quest === byKey.proof_all!.id)!
  need(member(who("elsewhere"), "task", qTask) === undefined, "A task of another God reaches a member.")
}

// 14. Small quests have no plan. A task's command and the Angel's links answer different questions.
{
  const base = byKey.proof_all!
  const command = base.proofs![0]!
  const wish = base.asked![0]!
  const small: Quest = { ...base, small: true, plan: undefined, asked: [], proofs: [] }
  const task: Task = {
    id: "small-export", quest: small.id, n: 1, title: "Export plain text", brief: wish.what,
    after: [], state: "done", tries: 1,
  }
  const seen: Seen = { me: { id: "u-mem" }, gods: new Set([project.id]), people: new Set() }
  function check(q: Quest, part: Task | undefined, count: number, reason: string, taskText?: string) {
    const mine = member(seen, "quest", q) as Quest | undefined
    need(mine?.small, "Member lost the small quest flag")
    const parts = part ? [part] : []
    const total = part ? 1 : 0
    const tally = `${count} of ${total} proven`
    for (const view of [q, mine]) {
      const html = renderPage(view, { tasks: parts })
      const start = html.indexOf('data-target="proof"')
      need(start >= 0, "Missing small quest Proof section")
      const card = visibleOnPage(html.slice(start, html.indexOf("</section>", start)))
      const line = part ? renderToStaticMarkup(createElement(TaskProofLine, { q: view, task: part })) : ""
      const summary = proofLine(view, parts)
      need(!/\bplan(?:ned)?\b/i.test(card + line + summary), "Small proof mentioned a plan")
      need(card.includes(tally) && card.includes(reason), `Expected ${tally} and ${reason} in ${card}`)
      need(card.includes('data-proof="proven"') === (count === 1), "Incorrect small proof badge")
      if (taskText) need(line.includes(taskText), `Expected ${taskText} in ${line}`)
      if (view.asked?.length && !count) {
        need(card.includes("Not proven") && card.includes("The Angel says: " + wish.saw), "Missing visible Angel observation")
      }
      need(proofLine(view, parts, true) === tally + ".", "Guest summary must contain only counts")
    }
  }

  for (const state of ["waiting", "running"] as const) {
    check({ ...small, state: "working" }, { ...task, state }, 0, 'data-proof="waits"', "Waiting for proof")
  }
  const missing = "The builder gave no proof command."
  check(small, task, 0, missing, missing)
  check(small, undefined, 0, "No proof check is available yet.")
  need(proofLine(small, []).includes("No proof check is available yet."), "Missing empty small summary")

  const unlinked: Quest = { ...small, proofs: [command], asked: [{ ...wish, proofs: [] }] }
  check(unlinked, task, 0, "The Angel linked no proof to this wish.", missing)
  const checked = { ...task, proofs: [command] }
  check({ ...unlinked, asked: [{ ...wish, proofs: ["unknown"] }] }, checked, 0, "The named proof was not found.", "Proven")
  check({ ...unlinked, asked: [wish] }, checked, 1, "bun deploy/tests/export.ts", "bun deploy/tests/export.ts")
  const failed: Proof = { id: command.id, what: command.what, state: "bad", why: "Export was empty." }
  check({ ...small, proofs: [failed], asked: [wish] }, { ...task, proofs: [failed] }, 0, failed.why!, failed.why)

  const ordinary = { ...small, small: false }
  need(proofLine(ordinary, [task]).includes("Its plan named no proof."), "Ordinary task wording changed")
  need(proofLine(ordinary, []).includes("no proof checks were planned."), "Ordinary empty summary changed")
  need(renderPage(ordinary, { tasks: [] }).includes("No proof checks were planned."), "Ordinary empty card changed")
}

console.log("All proof-page checks passed (order, green-only-when-proven, Not proven visible, Judge claim never green, HTML tags as text, >6 ordering, asking plan proofs, task Being proven, cards, guest privacy, small quests).")
