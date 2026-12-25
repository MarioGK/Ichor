/**
 * SSR checks for the four-tab quest page (Quest, Agents, Changes, Proof) and tasks checklist:
 * - renders every quest of deploy/made-up.ts: 4 real tabs, say() sentences, StepLine, MainButton, quiet actions
 * - each task has a plain title, who, state in words, shape mark, data-n anchor, in-Ichor Open/Changes links, and (when done) one result
 * - raw why, branch, model, and commit appear ONLY inside a closed <details>; commits link into Changes
 * - every kind of new try (fault, merge/task, merge/quest, merge/other, limit, server, answer, repair, check)
 *   shows its plain reason on the checklist row and in the timeline (plain first, raw behind)
 * - every action from the inventory exists in the right state (back, archive restore, Go, Put it live /
 *   Add it to the project, Try again, Resume, Start anyway, model pick + Other models, Change something,
 *   Add something, Pause, Stop, in-Ichor Open links, pictures on Proof, leftover links/text)
 * - Plan is open while waiting for Go ("asking") and folded otherwise
 * - Quest Details is closed at first; nothing shown twice across Quest, Agents, Changes, Proof
 * - old quests without events render and note that early steps were not written down
 * - "step" events are not listed one by one in the timeline
 * - all jump targets open the right tab and place
 * - `place` resolves file/worktree paths and quest agent links in built, look, evidence, summary and reasons
 */
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { CAUSES, type Cause } from "../../src/history.ts"
import { again, partialNote, say, taskSay, usual, usualWords } from "../../src/status.ts"
import type { Happened, MergeFrom, Project, Quest, Room, Task } from "../../src/types.ts"
import { QuestPageView, synthQuestAgents, tabForTarget, type QuestPageViewProps } from "../../src/web/questpage.tsx"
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
 * Strips all closed `<details>` elements (balancing nested `<details>`) and asserts that
 * `task-details` and `qp-details` are closed at first (no `open` attribute).
 */
function stripClosedDetails(html: string, label: string): string {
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
    need(tagEnd > start, `${label}: malformed <details> tag`)
    const openTag = html.slice(start, tagEnd + 1)
    const isOpen = /\bopen(?:=|[\s>])/.test(openTag)
    const isTaskDetails = openTag.includes('class="task-details"')
    const isQuestDetails = openTag.includes("qp-details")
    if (isTaskDetails) need(!isOpen, `${label}: task-details must be closed at first`)
    if (isQuestDetails) need(!isOpen, `${label}: quest-level Details must be closed at first`)

    // Find the matching </details>
    let depth = 1
    let pos = tagEnd + 1
    while (depth > 0) {
      const nextOpen = html.indexOf("<details", pos)
      const nextClose = html.indexOf("</details>", pos)
      need(nextClose >= 0, `${label}: unclosed <details>`)
      if (nextOpen >= 0 && nextOpen < nextClose) {
        depth++
        pos = nextOpen + 8
      } else {
        depth--
        pos = nextClose + 10
      }
    }
    if (isOpen) {
      // Keep open details (such as Plan in asking or Other models when none free) in the visible output!
      out += html.slice(start, pos)
    }
    i = pos
  }
  return out.replace(/\b(?:href|src)="[^"]*\.svg"/g, 'href="sigil.svg"')
}

const leaderById = new Map(leaders.map(l => [l.id, l]))
const usualAll = usual(quests, tasks, project.id)
const noopTell = () => true

function renderPage(q: Quest | undefined, over: Partial<QuestPageViewProps> = {}): string {
  const qTasks = over.tasks ?? (q ? tasks.filter(t => t.quest === q.id) : [])
  return renderToStaticMarkup(createElement(QuestPageView, {
    q,
    tasks: qTasks,
    hero: q?.hero ? leaderById.get(q.hero) : undefined,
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
    agents: q ? synthQuestAgents(q, qTasks) : [],
    loadTaskCount: null,
    ...over,
  }))
}

// 1. Render every quest in deploy/made-up.ts and verify core invariants.
for (const q of quests) {
  const qTasks = tasks.filter(t => t.quest === q.id)
  const st = say(q, qTasks, { ask: true, live: true, title: titleOf, now: NOW })
  const tag = `questpage[${q.id}]`
  const html = renderPage(q)

  // Title, number, Leader sigil, back button, and 4 real tabs in order (Quest, Agents, Changes, Proof)
  need(hasText(html, q.title), `${tag}: missing quest title`)
  need(html.includes(`Quest ${q.n}`), `${tag}: missing Quest ${q.n}`)
  need(html.includes('class="face"'), `${tag}: missing Leader sigil anchor .face`)
  need(html.includes("Back to the quest board"), `${tag}: missing back button`)
  need(html.includes('role="tablist"') && html.includes('role="tabpanel"'), `${tag}: missing real ARIA tablist/tabpanel`)
  const iQ = html.indexOf('data-tab="quest"')
  const iA = html.indexOf('data-tab="agents"')
  const iC = html.indexOf('data-tab="changes"')
  const iP = html.indexOf('data-tab="proof"')
  need(iQ > 0 && iA > iQ && iC > iA && iP > iC, `${tag}: tabs out of order (Quest, Agents, Changes, Proof)`)

  // Sentences of say(): now, next, you
  need(hasText(html, st.now), `${tag}: missing say().now: ${st.now}`)
  need(hasText(html, st.next), `${tag}: missing say().next: ${st.next}`)
  need(hasText(html, st.you), `${tag}: missing say().you: ${st.you}`)

  // StepLine + effect anchors (data-way, data-way-start, data-goal)
  need(html.includes('<ol class="stepline" data-way=""'), `${tag}: missing StepLine with data-way`)
  need(html.includes('data-way-start=""'), `${tag}: missing data-way-start`)
  need(html.includes('data-goal=""'), `${tag}: missing data-goal`)
  need(html.includes(`data-quest="${q.id}"`), `${tag}: missing data-quest`)
  for (const label of ["Plan", "Build", "Check", "Judge", "Live"]) {
    need(html.includes(`>${label}<`), `${tag}: missing step ${label}`)
  }

  // At most one main button matching say().act
  const mainBtns = countMatches(html, /data-main-button=""/g)
  need(mainBtns <= 1, `${tag}: expected <= 1 main button, got ${mainBtns}`)
  if (st.act) {
    need(mainBtns === 1, `${tag}: expected 1 main button for ${st.act.what}`)
    need(hasText(html, st.act.label), `${tag}: missing main button label "${st.act.label}"`)
  } else {
    need(mainBtns === 0, `${tag}: expected 0 main buttons, got ${mainBtns}`)
  }

  // No duplicate state badge beside the sentence, and no StateBand
  need(!html.includes('class="quest-band"'), `${tag}: StateBand must be removed`)
  need(!html.includes('class="state"'), `${tag}: state badge must not repeat beside NowNext`)

  // Strip all closed <details> and check visible vs hidden content
  const visible = stripClosedDetails(html, tag)

  // Raw q.why must NEVER appear outside closed Details, and MUST exist inside full HTML
  if (q.why && q.why.length >= 16) {
    need(!hasText(visible, q.why), `${tag}: raw q.why leaked outside closed Details: ${q.why}`)
    need(hasText(html, q.why), `${tag}: raw q.why missing from Details`)
  }

  // Commit must ONLY appear inside closed Details (once) and link into Changes
  if (q.commit) {
    need(!visible.includes(q.commit) && !visible.includes(q.commit.slice(0, 7)), `${tag}: commit leaked outside closed Details`)
    need(countMatches(html, new RegExp(q.commit, "g")) === 1, `${tag}: commit must appear exactly once inside Details`)
    need(html.includes(`href="#w/${project.id}/quest/${q.id}/changes/quest"`), `${tag}: quest commit must link to Changes view`)
  }

  // External T3 Code thread links and mentions must NOT appear anywhere in the rendered page
  need(!html.includes('class="thread"') && !/T3 Code|t3\.codes|t3\.example\.invalid/i.test(html), `${tag}: external T3 Code link or mention appeared in rendered HTML`)

  // Models must NOT appear outside closed Details (unless q.wants is asking the owner to choose a model)
  if (!q.wants) {
    for (const m of ["atelier/quill", "atelier/spark", "atelier/reed", "foundry/anvil", "quill (high)", "spark (medium)", "reed (low)"]) {
      need(!visible.includes(m), `${tag}: model "${m}" leaked outside closed Details`)
    }
  }

  // Way, Party, JudgeRounds, timeline must ONLY be inside closed Quest Details
  need(!visible.includes('class="way '), `${tag}: Way graph leaked outside closed Details`)
  need(!visible.includes('class="party-box"'), `${tag}: Party leaked outside closed Details`)
  need(!visible.includes('class="rounds"'), `${tag}: JudgeRounds leaked outside closed Details`)
  need(!visible.includes('class="timeline"'), `${tag}: timeline leaked outside closed Details`)

  // Plan fold: open ONLY when asking, closed otherwise
  if (q.plan && (q.plan.summary || q.plan.assumed?.length || q.plan.risks?.length || q.plan.tests?.length)) {
    const planTagMatch = html.match(/<details class="qp-section qp-fold" data-target="plan"[^>]*>/)
    need(planTagMatch, `${tag}: missing Plan fold`)
    const planIsOpen = /\bopen(?:=|[\s>])/.test(planTagMatch[0]!)
    need(planIsOpen === (q.state === "asking"), `${tag}: Plan open=${planIsOpen} (expected ${q.state === "asking"})`)
  }

  // Tasks checklist checks
  if (qTasks.length > 0) {
    need(visible.includes('<ol class="task-list"'), `${tag}: tasks must render as a real <ol>`)
    need(!visible.includes(`${qTasks.filter(t => t.state === "done").length} of ${qTasks.length} done</small>`),
      `${tag}: Tasks heading must not repeat "x of y done"`)
    for (const t of qTasks) {
      const ts = taskSay(t, q, qTasks)
      need(visible.includes(`data-n="${t.n}"`), `${tag}: task ${t.n} missing data-n anchor`)
      need(hasText(visible, ts.title), `${tag}: task ${t.n} missing plain title: ${ts.title}`)
      need(hasText(visible, ts.who), `${tag}: task ${t.n} missing who: ${ts.who}`)
      need(hasText(visible, ts.word), `${tag}: task ${t.n} missing state word: ${ts.word}`)
      if ((q.state === "delivered" || t.state === "done") && ts.result) {
        need(hasText(visible, ts.result), `${tag}: done task ${t.n} missing result: ${ts.result}`)
      }
      if (ts.waits) need(hasText(visible, ts.waits), `${tag}: waiting task ${t.n} missing wait reason: ${ts.waits}`)
      if (ts.again) need(hasText(visible, ts.again), `${tag}: retried task ${t.n} missing plain retry reason: ${ts.again}`)
      if (t.run?.link) need(!html.includes(t.run.link), `${tag}: task ${t.n} external builder link must not be rendered`)
      if (t.check?.link) need(!html.includes(t.check.link), `${tag}: task ${t.n} external check link must not be rendered`)
    }
  }
}

// 1b. Quest 14's repeated task (q-working-4) shows its plain retry reason visibly, while its
//     raw why, tried message, branch, very long file path, thread link, brief and done_means
//     stay strictly inside its closed Details.
{
  const qWork = byKey.working_tasks!
  const qWorkTasks = tasks.filter(t => t.quest === qWork.id)
  const t4 = qWorkTasks.find(t => t.id === "q-working-4")
  need(t4, "deploy/made-up.ts missing repeated task q-working-4")
  need(t4.why && t4.tried?.length && t4.brief && t4.done_means && t4.files?.length && t4.run?.branch && t4.run?.link,
    "q-working-4 must carry invented why, tried, brief, done_means, files, run.branch and run.link")
  need(t4.run.link.startsWith("https://t3.example.invalid/"), `q-working-4 run.link must be under https://t3.example.invalid/: ${t4.run.link}`)
  const longFile = t4.files[0]!
  need(longFile.length >= 80 && !/\s/.test(longFile), `q-working-4 files[0] must be a very long path without spaces: ${longFile}`)

  const html = renderPage(qWork)
  const visible = stripClosedDetails(html, "q-working-4")
  const expectedPlain = taskSay(t4, qWork, qWorkTasks).again
  need(expectedPlain === "Another quest changed the same file, so it is being joined again.",
    `q-working-4 unexpected plain retry reason: ${expectedPlain}`)
  need(hasText(visible, expectedPlain), `q-working-4: plain retry reason must be visible: ${expectedPlain}`)

  // Locate q-working-4's own closed <details class="task-details"> block to confirm every raw fact lives inside it.
  const rowStart = html.indexOf('data-task-id="q-working-4"')
  need(rowStart > 0, "q-working-4: missing task row in HTML")
  const detailsStart = html.indexOf('<details class="task-details">', rowStart)
  const detailsEnd = html.indexOf("</details>", detailsStart)
  need(detailsStart > rowStart && detailsEnd > detailsStart, "q-working-4: missing closed task-details block")
  const t4Details = html.slice(detailsStart, detailsEnd + 10)

  const hiddenRawValues: [string, string][] = [
    ["why", t4.why],
    ["tried[0]", t4.tried[0]!],
    ["brief", t4.brief],
    ["done_means", t4.done_means],
    ["files[0]", longFile],
    ["run.branch", t4.run.branch],
  ]
  for (const [field, value] of hiddenRawValues) {
    need(!hasText(visible, value), `q-working-4: raw ${field} leaked outside closed Details: ${value}`)
    need(hasText(t4Details, value), `q-working-4: raw ${field} missing inside closed Details: ${value}`)
  }
  need(!html.includes(t4.run.link), `q-working-4: external run.link must not appear in rendered HTML`)
}

// 2. Every kind of new try (fault, merge task/quest/other, limit, server, answer, repair, check) shows its plain reason,
//    and raw why, branch, model, commit, files, checked, and both thread links stay ONLY inside closed Details.
{
  const retrySpecs: { n: number; role: Task["role"]; who?: Happened["who"]; cause: Cause; from?: MergeFrom; rawWhy: string }[] = [
    { n: 1, role: "builder", cause: "fault", rawWhy: "RAW_FAULT_ERR_1: test suite failed on line 42" },
    { n: 2, role: "builder", cause: "merge", from: "task", rawWhy: "RAW_MERGE_TASK_2: conflict with ichor/q99-1" },
    { n: 3, role: "builder", cause: "merge", from: "quest", rawWhy: "RAW_MERGE_QUEST_3: branch does not merge with origin/main" },
    { n: 4, role: "builder", cause: "merge", from: "other", rawWhy: "RAW_MERGE_OTHER_4: upstream main diverged" },
    { n: 5, role: "builder", cause: "limit", rawWhy: "RAW_LIMIT_5: rate limit exceeded on provider" },
    { n: 6, role: "builder", cause: "server", rawWhy: "RAW_SERVER_6: worker gamma did not answer for three minutes" },
    { n: 7, role: "builder", cause: "answer", rawWhy: "RAW_ANSWER_7: agent returned empty JSON payload" },
    { n: 8, role: "repair", cause: "fault", rawWhy: "RAW_REPAIR_8: repair check still failed on contrast" },
    { n: 9, role: "tester", who: "check", cause: "server", rawWhy: "RAW_CHECK_9: helper server timed out during check" },
  ]

  const retryEvents: Happened[] = [
    { at: NOW - 40 * 60_000, what: "posted" },
    { at: NOW - 39 * 60_000, what: "step", step: "branch" },
    { at: NOW - 38 * 60_000, what: "step", step: "start" },
    ...retrySpecs.map((s, idx): Happened => ({
      at: NOW - (30 - idx) * 60_000,
      what: "again",
      n: s.n,
      ...(s.who && { who: s.who }),
      cause: s.cause,
      ...(s.from && { from: s.from }),
      why: s.rawWhy,
      server: "north",
      model: "atelier/spark:medium",
    })),
  ]

  const retryQuest: Quest = {
    id: "q-retries-all",
    n: 99,
    project: project.id,
    title: "Exercise every retry reason",
    goal: "Check every retry reason in plain words.",
    state: "working",
    hero: "lead-sable",
    round: 1,
    at: NOW - 40 * 60_000,
    events: retryEvents,
  }

  const retryTasks: Task[] = retrySpecs.map(s => ({
    id: `q-retries-${s.n}`,
    quest: retryQuest.id,
    n: s.n,
    title: `Raw task title ${s.n}`,
    plain: `Plain purpose for task ${s.n}.`,
    brief: `Detailed brief for task ${s.n}.`,
    done_means: `Checks pass for task ${s.n}.`,
    role: s.role,
    after: [],
    files: [`src/very/deeply/nested/path/component-${s.n}-with-a-very-long-filename.tsx`],
    state: "running",
    tries: 2,
    tried: [s.rawWhy],
    why: s.rawWhy,
    commit: `deadbeef0000000000000000000000000000000${s.n}`,
    checked: `Helper verified unit checks for task ${s.n}.`,
    summary: `Full technical summary for task ${s.n}.`,
    run: {
      server: "north",
      thread: `th-r-${s.n}`,
      link: `https://t3.example.invalid/builder-${s.n}`,
      model: "atelier/spark:medium",
      branch: `ichor/q99-${s.n}-abcde`,
      started: NOW - 8 * 60_000,
    },
    check: {
      server: "west",
      thread: `th-rc-${s.n}`,
      link: `https://t3.example.invalid/check-${s.n}`,
      model: "atelier/reed:low",
      branch: `ichor/q99-${s.n}-check`,
      started: NOW - 2 * 60_000,
      ended: NOW - 60_000,
    },
  }))

  const html = renderPage(retryQuest, { tasks: retryTasks })
  const visible = stripClosedDetails(html, "retries")

  for (const s of retrySpecs) {
    const t = retryTasks.find(x => x.n === s.n)!
    const expectedPlain = again({
      who: s.role === "repair" ? "repair" : s.who === "check" ? "check" : "task",
      cause: s.cause,
      from: s.from,
    })
    need(hasText(visible, expectedPlain), `retry task ${s.n} (${s.cause}/${s.from ?? ""}): missing plain reason "${expectedPlain}"`)
    need(!visible.includes(s.rawWhy), `retry task ${s.n}: raw why leaked outside closed Details`)
    need(!visible.includes(`ichor/q99-${s.n}-abcde`), `retry task ${s.n}: branch leaked outside closed Details`)
    need(!visible.includes(`deadbeef0000000000000000000000000000000${s.n}`), `retry task ${s.n}: commit leaked outside closed Details`)
    need(!visible.includes(`https://t3.example.invalid/builder-${s.n}`) && !visible.includes(`https://t3.example.invalid/check-${s.n}`) && !visible.includes('class="thread"'),
      `retry task ${s.n}: thread leaked outside closed Details`)

    // Inside full HTML (Details), all raw fields (except external T3 links) must be present!
    need(html.includes(s.rawWhy), `retry task ${s.n}: raw why missing inside Details`)
    need(html.includes(`ichor/q99-${s.n}-abcde`), `retry task ${s.n}: builder branch missing inside Details`)
    need(html.includes(`ichor/q99-${s.n}-check`), `retry task ${s.n}: check branch missing inside Details`)
    need(html.includes(`deadbeef0000000000000000000000000000000${s.n}`), `retry task ${s.n}: commit missing inside Details`)
    need(!html.includes(`https://t3.example.invalid/builder-${s.n}`), `retry task ${s.n}: external builder link must not be rendered`)
    need(!html.includes(`https://t3.example.invalid/check-${s.n}`), `retry task ${s.n}: external check link must not be rendered`)
    need(html.includes(`component-${s.n}-with-a-very-long-filename.tsx`), `retry task ${s.n}: file missing inside Details`)
    need(html.includes(`href="#w/${project.id}/quest/${retryQuest.id}/changes/commit-deadbeef0000000000000000000000000000000${s.n}"`), `retry task ${s.n}: commit must link to that commit in Changes`)
    need(visible.includes(`href="#w/${project.id}/quest/${retryQuest.id}/agent/th-r-${s.n}"`), `retry task ${s.n}: missing in-Ichor Open link for builder`)
    need(visible.includes(`href="#w/${project.id}/quest/${retryQuest.id}/agent/th-rc-${s.n}"`) && visible.includes("Open the check"), `retry task ${s.n}: missing in-Ichor Open the check link`)
    need(visible.includes(`href="#w/${project.id}/quest/${retryQuest.id}/changes/task-${s.n}"`), `retry task ${s.n}: missing Changes link`)
    need(visible.includes(`href="#w/${project.id}/quest/${retryQuest.id}/changes/open-${s.n}"`) && visible.includes("Not saved yet"), `retry task ${s.n}: running builder missing Not saved yet link`)
    need(html.includes(`Full technical summary for task ${s.n}.`), `retry task ${s.n}: full summary missing inside Details`)
    need(html.includes("Helper&#x27;s note") || html.includes("Helper's note"), `retry task ${s.n}: expected Helper's note label`)
    need(html.includes("Note for the next one"), `retry task ${s.n}: expected Note for the next one label`)
    need(!html.includes('class="checked-tag"'), `retry task ${s.n}: checked-tag must be removed so helper note never looks like proof`)
    need(html.includes(`Detailed brief for task ${s.n}.`), `retry task ${s.n}: brief missing inside Details`)
    need(html.includes(`Checks pass for task ${s.n}.`), `retry task ${s.n}: done_means missing inside Details`)
  }

  // Helper checks live on the Proof tab (and only inside closed Details on the Quest tab, never visible outside)
  const retryProofHtml = renderPage(retryQuest, { tasks: retryTasks, target: "proof" })
  for (const s of retrySpecs) {
    need(retryProofHtml.includes(`Helper verified unit checks for task ${s.n}.`), `retry task ${s.n}: checked text missing on Proof tab`)
    need(!visible.includes(`Helper verified unit checks for task ${s.n}.`), `retry task ${s.n}: checked text must not show outside closed Details on Quest tab`)
  }

  // Timeline must NOT list "step" events one by one, and MUST show plain reason before raw reason
  need(!html.includes('data-kind="step"'), "timeline must not list 'step' events one by one")
  const firstPlainIdx = html.indexOf('<p class="timeline-plain">')
  const firstRawIdx = html.indexOf('<div class="timeline-why">')
  need(firstPlainIdx > 0 && firstRawIdx > firstPlainIdx, "timeline must place plain reason before raw reason")
}

// 2b. A task with tries 2 and an `again` event must NOT say "is being tried again" or "is being joined again"
//     when done, when stuck, or when its quest is delivered or stopped, while keeping raw reasons under Details.
{
  const FALSE_AGAIN = /is being tried again|is being joined again/i
  const cases: { tag: string; qState: Quest["state"]; tState: Task["state"]; expectStuck: boolean }[] = [
    { tag: "done-task", qState: "working", tState: "done", expectStuck: false },
    { tag: "stuck-task-working", qState: "working", tState: "stuck", expectStuck: true },
    { tag: "stuck-task-stuck", qState: "stuck", tState: "stuck", expectStuck: true },
    { tag: "delivered-quest", qState: "delivered", tState: "done", expectStuck: false },
    { tag: "stopped-quest-waiting", qState: "stopped", tState: "waiting", expectStuck: false },
    { tag: "stopped-quest-running", qState: "stopped", tState: "running", expectStuck: false },
  ]
  const causes: { label: string; cause: Cause; from?: MergeFrom; rawWhy: string }[] = [
    { label: "fault", cause: "fault", rawWhy: "RAW_DONE_FAULT: test failed on first try" },
    { label: "merge", cause: "merge", from: "quest", rawWhy: "RAW_DONE_MERGE: branch did not merge with origin/main" },
  ]

  for (const c of cases) {
    for (const k of causes) {
      const q: Quest = {
        id: `q-finished-again-${c.tag}-${k.label}`,
        n: 201,
        project: project.id,
        title: `Finished retry check (${c.tag}/${k.label})`,
        goal: "Verify task checklist omits false present-tense retry wording.",
        state: c.qState,
        hero: "lead-sable",
        round: 1,
        at: NOW - 30 * 60_000,
        ...(c.qState === "delivered" || c.qState === "stopped" ? { ended: NOW - 5 * 60_000 } : {}),
        events: [
          { at: NOW - 30 * 60_000, what: "posted" },
          { at: NOW - 25 * 60_000, what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
          { at: NOW - 20 * 60_000, what: "again", n: 1, server: "north", model: "atelier/spark:medium", cause: k.cause, ...(k.from && { from: k.from }), why: k.rawWhy },
          { at: NOW - 19 * 60_000, what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
          ...(c.tState === "done" ? [{ at: NOW - 10 * 60_000, what: "done" as const, n: 1, server: "north" }] : []),
          ...(c.qState === "delivered" ? [{ at: NOW - 5 * 60_000, what: "delivered" as const }] : []),
          ...(c.qState === "stopped" ? [{ at: NOW - 5 * 60_000, what: "stopped" as const }] : []),
        ],
      }
      const t: Task = {
        id: `t-finished-again-${c.tag}-${k.label}`,
        quest: q.id,
        n: 1,
        title: "Adjust card spacing",
        plain: "Tighten spacing on the board cards.",
        brief: "Tighten card spacing.",
        role: "builder",
        after: [],
        state: c.tState,
        tries: 2,
        why: k.rawWhy,
        tried: [k.rawWhy],
        result: "Board cards now use consistent spacing.",
      }

      const html = renderPage(q, { tasks: [t] })
      const visible = stripClosedDetails(html, `${c.tag}/${k.label}`)
      need(!FALSE_AGAIN.test(visible), `${c.tag}/${k.label}: visible quest page wrongly showed present-tense retry wording`)
      if (c.expectStuck) {
        need(visible.toLowerCase().includes("stopped after several tries"), `${c.tag}/${k.label}: stuck task must say it stopped after several tries`)
      } else {
        need(!visible.includes('class="task-again"'), `${c.tag}/${k.label}: finished/stopped task should not render task-again`)
      }
      need(!hasText(visible, k.rawWhy), `${c.tag}/${k.label}: raw reason leaked outside closed Details`)
      need(hasText(html, k.rawWhy), `${c.tag}/${k.label}: raw reason missing inside closed Details`)
    }
  }

  // Clean main-moved short check timeline says "Other work was added meanwhile, so a short check runs.",
  // never "Another quest changed the same file, so it is being joined again."
  const shortHtml = renderPage(byKey.judging_short)
  need(
    hasText(shortHtml, "Other work was added meanwhile, so a short check runs."),
    "judging_short timeline missing clean short-check sentence",
  )
  need(
    !hasText(shortHtml, "Another quest changed the same file, so it is being joined again."),
    "judging_short timeline wrongly blamed a shared file",
  )
}

// 3. Every action from the inventory in the right state, plus delivered look/shots/leftover/learned/hardness,
//    single Judge evidence, archived workspace, missing quest, room breadcrumb, and usual() silence.
{
  // asking: Go, Change something, Stop, Plan open, held task wait reason
  const askHtml = renderPage(byKey.asking)
  need(askHtml.includes(">Go<"), "asking: missing Go")
  need(askHtml.includes(">Change something<"), "asking: missing Change something")
  need(askHtml.includes(">Stop<"), "asking: missing Stop")
  need(askHtml.includes(byKey.asking!.plan!.summary), "asking: missing Plan summary")
  need(askHtml.includes("Taken for granted") && askHtml.includes("Risks") && askHtml.includes("Tests"), "asking: missing Plan subsections")
  need(askHtml.includes("src/settings.ts"), "asking: missing held-file wait reason on task 2")
  need(askHtml.includes(usualWords(usualAll.plan)!), "asking: missing usual time when >=5 delivered quests")

  // Silence when usualMap is empty
  const askNoUsual = renderPage(byKey.asking, { usualMap: {} })
  need(!askNoUsual.includes("usually "), "quest page must stay silent when usual() is empty")

  // push?: Put it live (live) / Add it to the project (no live), Change something, Stop, Judge evidence ONCE on Proof tab
  const pushLive = renderPage(byKey.push_ask)
  need(pushLive.includes(">Put it live<"), "push? (live): missing Put it live")
  need(pushLive.includes(">Change something<") && pushLive.includes(">Stop<"), "push?: missing Change something / Stop")
  const evText = byKey.push_ask!.evidence![0]!
  need(!pushLive.includes(evText), "Judge evidence must live on Proof tab, not duplicated on Quest tab")
  const pushProof = renderPage(byKey.push_ask, { target: "proof" })
  need(countMatches(pushProof, new RegExp(evText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) === 1,
    "Judge evidence must appear exactly once on Proof tab")

  const noLiveProject: Project = { ...project, live: undefined }
  const pushNoLive = renderPage(byKey.push_ask, { project: noLiveProject })
  need(pushNoLive.includes(">Add it to the project<"), "push? (no live): missing Add it to the project")

  // stuck: Try again, Change something, Stop
  const stuckHtml = renderPage(byKey.stuck_rounds)
  need(stuckHtml.includes(">Try again<") && stuckHtml.includes(">Change something<") && stuckHtml.includes(">Stop<"),
    "stuck: missing Try again / Change something / Stop")

  // paused: Resume, Add something, Stop
  const pausedHtml = renderPage(byKey.paused_working)
  need(pausedHtml.includes(">Resume<") && pausedHtml.includes(">Add something<") && pausedHtml.includes(">Stop<"),
    "paused: missing Resume / Add something / Stop")

  // stopped: Try again (quiet), 0 main buttons
  const stoppedHtml = renderPage(byKey.stopped)
  need(stoppedHtml.includes(">Try again<") && countMatches(stoppedHtml, /data-main-button=""/g) === 0,
    "stopped: expected quiet Try again and 0 main buttons")

  // working_behind: Start anyway, Add something, Pause, Stop, plain one-line order
  const behindHtml = renderPage(byKey.working_behind)
  need(behindHtml.includes(">Start anyway<") && behindHtml.includes("Comes after quest 14.") && behindHtml.includes(">Add something<") && behindHtml.includes(">Pause<") && behindHtml.includes(">Stop<"),
    "working_behind: missing Start anyway / plain order line / Add something / Pause / Stop")

  // planning behind: Start anyway and stuck wording
  const planBehindHtml = renderPage({ ...byKey.planning!, leader: undefined, behind: [14], behindStuck: [14] })
  need(planBehindHtml.includes(">Start anyway<") && planBehindHtml.includes("Comes after quest 14, which is stuck."),
    "planning_behind: missing Start anyway or stuck order line")

  // working_wants: model main button + Other models
  const wantsHtml = renderPage(byKey.working_wants)
  need(wantsHtml.includes(">Use anvil (high)<") && wantsHtml.includes("Other models") && wantsHtml.includes("at limit until"),
    "working_wants: missing model pick or Other models")

  // working_wants_none_free: 0 main buttons, Other models open
  const wantsNoneHtml = renderPage(byKey.working_wants_none_free)
  need(countMatches(wantsNoneHtml, /data-main-button=""/g) === 0 && wantsNoneHtml.includes('<details class="other-models" open=""'),
    "working_wants_none_free: expected 0 main buttons and open Other models")

  // delivered with look, shots, leftover, learned, hardness, words, media
  const richDelivered: Quest = {
    ...byKey.delivered!,
    leader: { server: "north", thread: "th-left-known", link: "", model: "atelier/quill:high", started: NOW - 40 * 60_000, ended: NOW - 35 * 60_000 },
    words: ["Make collapsed sections stay closed on reload.", "Also remember across tabs."],
    shots: [{ id: "shot-1", what: "Collapsed sections in light mode", by: "judge" }],
    evidence: ["Reloaded page and confirmed collapsed state persisted."],
    plan: { summary: "Persist section fold state.", assumed: ["Local storage works."], risks: ["Private mode."], tests: ["Reload check."], hard: 3 },
    learned: { memory: ["Always verify storage access in try/catch."], skills: [{ name: "Safe storage", text: "Wrap localStorage calls." }] },
    cleaned: true,
    cleanup: {
      tries: 2,
      at: NOW - 5 * 60_000,
      left: [
        { kind: "thread", server: "north", thread: "th-left-known", title: "Known leftover", link: "https://t3.example.invalid/left", why: "still running" },
        { kind: "thread", server: "south", thread: "th-left-unknown", title: "Unknown leftover", why: "not settled" },
        { kind: "worktree", server: "west", path: "/tmp/wt", why: "outside worktree folder" },
      ],
    },
  }
  const delivHtml = renderPage(richDelivered)
  const delivVisible = stripClosedDetails(delivHtml, "rich-delivered")
  need(hasText(delivVisible, richDelivered.built!), "delivered: missing What was built in hero")
  need(hasText(delivVisible, richDelivered.look!), "delivered: missing Where to look (Quest.look) in hero")
  need(!delivHtml.includes("Collapsed sections in light mode"), "delivered: proof pictures live on Proof tab, not duplicated on Quest tab")
  need(delivVisible.includes("1 picture") && delivVisible.includes("Proof"), "delivered: Quest quick line missing Proof count")
  need(delivVisible.includes("Make collapsed sections stay closed on reload."), "delivered: missing owner's own words")
  need(!delivVisible.includes("Left over:"), "delivered: LeftOver must be inside closed Details")
  need(
    delivHtml.includes("Left over:")
    && delivHtml.includes(`href="#w/${project.id}/quest/${richDelivered.id}/agent/th-left-known"`)
    && delivHtml.includes("1 agent on north still runs something")
    && delivHtml.includes("1 agent on south is not settled")
    && !delivHtml.includes("th-left-unknown\"")
    && delivHtml.includes("1 work folder on west is outside the work folder")
    && !delivHtml.includes("https://t3.example.invalid/left")
    && !/T3 Code/i.test(delivHtml),
    "delivered: LeftOver wording or known/unknown agent linking broken",
  )
  need(delivHtml.includes("Always verify storage access in try/catch.") && delivHtml.includes("Safe storage"), "delivered: What was learned missing inside Details")
  need(delivHtml.includes("Steady (3/5)"), "delivered: Hardness missing inside Details")

  const delivProofHtml = renderPage(richDelivered, { target: "proof" })
  need(countMatches(delivProofHtml, /Reloaded page and confirmed collapsed state persisted\./g) === 1, "delivered Proof: Judge evidence must appear once")
  need(delivProofHtml.includes("Collapsed sections in light mode"), "delivered Proof: missing proof pictures")

  const delivAgentsHtml = renderPage(richDelivered, { target: "agents" })
  need(delivAgentsHtml.includes('data-tab="agents" aria-selected="true"') && delivAgentsHtml.includes("th-left-known"), "delivered Agents: missing agent list entry")

  // Archived workspace: locked banner + Bring it back, no quest orders
  const archivedHtml = renderPage(byKey.asking, { locked: true })
  need(archivedHtml.includes("This workspace is archived") && archivedHtml.includes("Bring it back"), "archived: missing banner or Bring it back")
  need(!archivedHtml.includes('data-main-button=""') && !archivedHtml.includes(">Change something<") && !archivedHtml.includes(">Stop<"),
    "archived: must hide quest action buttons when workspace is archived")

  // Missing quest
  const missingHtml = renderPage(undefined)
  need(missingHtml.includes("This quest is gone") && missingHtml.includes("Back to the quest board"), "missing quest: missing empty state")

  // Room quest breadcrumb
  const room: Room = { id: "room-1", name: "Hall of Lanterns", owner: "owner", members: ["owner"], gods: [project.id], at: NOW }
  const roomHtml = renderPage(byKey.working_tasks, { room, project: undefined })
  need(roomHtml.includes("Hall of Lanterns"), "room quest: missing room name in breadcrumb")
}

// 4. Old quest without events renders and says that its early steps were not written down.
{
  const leg = byKey.delivered_legacy!
  const legHtml = renderPage(leg)
  const legStatus = say(leg, tasks.filter(t => t.quest === leg.id), { ask: true, live: true, title: titleOf, now: NOW })
  need(hasText(legHtml, legStatus.now), "legacy quest: missing say().now")
  need(hasText(legHtml, partialNote), "legacy quest: missing early-steps note in timeline")
  need(legHtml.includes("Quest posted") && legHtml.includes("Delivered"), "legacy quest: missing reconstructed timeline items")
}

// 5. Deep-link targets open the right tab and matching Details.
{
  // Tab routing for every jump target
  need(tabForTarget("task/q-working-4", byKey.working_tasks) === "quest", "task target -> quest tab")
  need(tabForTarget("plan", byKey.working_tasks) === "quest", "plan target -> quest tab")
  need(tabForTarget("way", byKey.working_tasks) === "quest", "way target -> quest tab")
  need(tabForTarget("party", byKey.working_tasks) === "quest", "party target -> quest tab")
  need(tabForTarget("commit", byKey.working_tasks) === "quest", "commit target -> quest tab")
  need(tabForTarget("timeline", byKey.working_tasks) === "quest", "timeline target -> quest tab")
  need(tabForTarget("threads", byKey.working_tasks) === "agents", "threads target -> agents tab")
  need(tabForTarget("agents", byKey.working_tasks) === "agents", "agents target -> agents tab")
  need(tabForTarget("changes", byKey.working_tasks) === "changes", "changes target -> changes tab")
  need(tabForTarget("changes/task-2/src%2Fapp.ts?line=10", byKey.working_tasks) === "changes", "changes path target -> changes tab")
  need(tabForTarget("evidence", byKey.push_ask) === "proof", "evidence target -> proof tab")
  need(tabForTarget("rounds", byKey.push_ask) === "proof", "rounds target -> proof tab")
  need(tabForTarget("shots", byKey.push_ask) === "proof", "shots target -> proof tab")
  need(tabForTarget("later", byKey.push_ask) === "proof", "later target -> proof tab")
  need(tabForTarget("result", byKey.push_ask, true) === "proof", "result with evidence/rounds -> proof tab")
  need(tabForTarget("result", byKey.posted, false) === "quest", "result without evidence/rounds -> quest tab")

  const tTargetHtml = renderPage(byKey.working_tasks, { target: "task/q-working-4" })
  need(tTargetHtml.includes('data-target="task:q-working-4"') && /data-target="task:q-working-4"[\s\S]*?<details class="task-details" open="">/.test(tTargetHtml),
    "target task/q-working-4 must open task 4's Details")

  const dTargetHtml = renderPage(byKey.working_tasks, { target: "timeline" })
  need(/<details class="qp-section qp-fold qp-details" data-target="details" open="">/.test(dTargetHtml),
    "target timeline must open quest-level Details")

  const cTargetHtml = renderPage(byKey.delivered, { target: "commit" })
  need(/<details class="qp-section qp-fold qp-details" data-target="details" open="">/.test(cTargetHtml) && cTargetHtml.includes('data-target="commit"'),
    "target commit must open quest-level Details with commit block")

  const thTargetHtml = renderPage(byKey.working_tasks, { target: "threads" })
  need(thTargetHtml.includes('data-tab="agents" aria-selected="true"') && thTargetHtml.includes('data-target="threads"'),
    "target threads must open Agents tab")

  const evTargetHtml = renderPage(byKey.push_ask, { target: "evidence" })
  need(evTargetHtml.includes('data-tab="proof" aria-selected="true"') && evTargetHtml.includes('data-target="evidence"'),
    "target evidence must open Proof tab")

  const pTargetHtml = renderPage(byKey.delivered, {
    q: { ...byKey.delivered!, plan: { summary: "Saved plan.", assumed: [], risks: [], tests: [] } },
    target: "plan",
  })
  need(/<details class="qp-section qp-fold" data-target="plan" open="">/.test(pTargetHtml),
    "target plan must open folded Plan")

  // 6. Open "later" findings appear on Proof tab with one "Make a quest of it" button on delivered/going quests,
  //    and switch to a link once laterQuest is set.
  const withLater: Quest = {
    ...byKey.delivered!,
    findings: [
      { n: 1, text: "Repaired must bug", weight: "must", rounds: [1], open: false },
      { n: 2, text: "Closed later nit", weight: "later", rounds: [1], open: false },
      { n: 3, text: "Align secondary icon by 1px on mobile", weight: "later", rounds: [2], open: true },
    ],
  }
  const questTabLater = renderPage(withLater)
  need(!questTabLater.includes("Align secondary icon by 1px on mobile") && !questTabLater.includes("Make a quest of it"),
    "later findings must live on Proof tab, not duplicated on Quest tab")

  const laterHtml = renderPage(withLater, { target: "later" })
  need(laterHtml.includes('data-tab="proof" aria-selected="true"'), "target later must open Proof tab")
  need(laterHtml.includes("Small things left") && laterHtml.includes("Align secondary icon by 1px on mobile") && laterHtml.includes(">Make a quest of it<"),
    "delivered quest with open later finding must show Small things left and Make a quest of it on Proof tab")
  need(!laterHtml.includes("Closed later nit") && !laterHtml.includes("Repaired must bug"),
    "closed findings must not appear under Small things left")

  const goingWithLater: Quest = { ...withLater, state: "going" }
  need(renderPage(goingWithLater, { target: "proof" }).includes(">Make a quest of it<"), "going quest with open later finding must show Make a quest of it")

  const workingWithLater: Quest = { ...withLater, state: "working" }
  const workingLaterHtml = renderPage(workingWithLater, { target: "proof" })
  need(workingLaterHtml.includes("Align secondary icon by 1px on mobile") && !workingLaterHtml.includes(">Make a quest of it<"),
    "working quest must not show Make a quest of it button yet")

  const madeQuest: Quest = { ...byKey.posted!, id: "q-made-later", n: 88, title: "Small things left from quest 1" }
  const withLaterMade: Quest = { ...withLater, laterQuest: 88 }
  const madeHtml = renderPage(withLaterMade, { laterQuest: madeQuest, target: "proof" })
  need(!madeHtml.includes(">Make a quest of it<") && madeHtml.includes("Quest 88") && madeHtml.includes(`#w/${project.id}/quest/q-made-later`),
    "quest with laterQuest must hide Make a quest of it and link to the new quest")

  // 7. `place` resolves file:///... and /home/.../worktrees/... in built, look, evidence, summary and reasons.
  const placeQuest: Quest = {
    ...byKey.delivered!,
    built: "Updated [app.tsx](file:///home/dev/.t3/worktrees/abcdef12/wt/src/web/app.tsx#L12) and /home/dev/other/unchanged.ts.",
    look: "Check /home/dev/.t3/worktrees/abcdef12/wt/src/web/questpage.tsx:5.",
    evidence: ["Verified file:///home/dev/.t3/worktrees/abcdef12/wt/src/web/app.tsx"],
  }
  const changed = ["src/web/app.tsx", "src/web/questpage.tsx"]
  const placeQuestHtml = renderPage(placeQuest, { changedFiles: changed })
  need(placeQuestHtml.includes(`href="#w/${project.id}/quest/${placeQuest.id}/changes/quest/src%2Fweb%2Fapp.tsx?line=12"`), "place in built did not link changed file with line")
  need(placeQuestHtml.includes(`href="#w/${project.id}/quest/${placeQuest.id}/changes/quest/src%2Fweb%2Fquestpage.tsx?line=5"`), "place in look did not link changed file with line")
  need(!placeQuestHtml.includes("file:///home/dev") && !placeQuestHtml.includes("/home/dev/.t3/worktrees"), "place leaked raw file:// or worktree path")
  const placeProofHtml = renderPage(placeQuest, { changedFiles: changed, target: "proof" })
  need(placeProofHtml.includes(`href="#w/${project.id}/quest/${placeQuest.id}/changes/quest/src%2Fweb%2Fapp.tsx"`), "place in evidence did not link changed file")
}

console.log(`All quest page checks passed (${quests.length} made-up quests, 4 tabs, all retry causes/from, all actions, legacy quest, deep-link targets, place).`)
