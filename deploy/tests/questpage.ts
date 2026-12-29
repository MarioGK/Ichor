/**
 * SSR checks for the quest page (src/web/game/quest.tsx) beyond deploy/tests/game-quest.ts:
 * - 4 real ARIA tabs in order (Quest, Agents, Changes, Proof) for owners; hidden from guests
 * - raw why, brief, files, branch and thread links never on the page at first, and never a T3 link
 * - each part has a plain title, who, state in words and its number; its detail holds the raw facts
 *   plus in-Ichor Open / Open the check / Changes / Commit links
 * - every kind of new try shows its plain reason, in the parts map and in the timeline (plain first)
 * - a finished or stopped part is never "being tried again"
 * - the actions of each state, the plan open only while asking, pictures and evidence once
 * - a helper's note is never green, the Angel's words are green only when Ichor proved them
 * - deep-link targets open the right tab and place; small things left; the kept plan's link
 * - `place` resolves file/worktree paths and quest agent links in built, look, evidence, summary and reasons
 */
import { startEstimate } from "../../src/status/eta.ts"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { CAUSES, type Cause } from "../../src/history.ts"
import { again, eta, taskSay, usual } from "../../src/status.ts"
import type { Happened, MergeFrom, Quest, Task } from "../../src/types.ts"
import { QuestPageView, synthQuestAgents, tabForTarget, type QuestPageViewProps } from "../../src/web/game/quest.tsx"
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

const leaderById = new Map(leaders.map(l => [l.id, l]))
const usualAll = usual(quests, tasks, project.id)
const noopTell = () => true

function renderPage(q: Quest | undefined, over: Partial<QuestPageViewProps> = {}): string {
  const qTasks = over.tasks ?? (q ? tasks.filter(t => t.quest === q.id) : [])
  const agents = over.agents ?? (q ? synthQuestAgents(q, qTasks) : undefined)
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
    agents,
    ...over,
  }))
}

// 1. Every made-up quest: 4 real tabs for owner, raw technical things stay out of first sight, each part opens in full.
for (const q of quests) {
  const qTasks = tasks.filter(t => t.quest === q.id)
  const tag = `questpage[${q.id}]`
  const html = renderPage(q)

  need(html.includes("Back to the quest board"), `${tag}: missing back button`)
  need(html.includes('role="tablist"') && html.includes('role="tabpanel"'), `${tag}: missing real ARIA tablist/tabpanel`)
  const iQ = html.indexOf('data-tab="quest"')
  const iA = html.indexOf('data-tab="agents"')
  const iC = html.indexOf('data-tab="changes"')
  const iP = html.indexOf('data-tab="proof"')
  need(iQ > 0 && iA > iQ && iC > iA && iP > iC, `${tag}: tabs out of order (Quest, Agents, Changes, Proof)`)

  need(!html.includes(">Judge<"), `${tag}: the visible word is Angel`)
  need(!html.includes('class="thread"'), `${tag}: no external thread links`)
  need(!html.includes("t3.codes") && !html.includes("T3 Code"), `${tag}: leaked T3 Code text`)
  const expectedEta = startEstimate(eta(q, qTasks, usualAll, { now: NOW, live: !!project.live }))
  if (expectedEta) {
    need(hasText(html, expectedEta.text), `${tag}: missing eta().text (${expectedEta.text})`)
    if (expectedEta.stepText) need(hasText(html, expectedEta.stepText), `${tag}: missing eta().stepText (${expectedEta.stepText})`)
    if (expectedEta.longer) need(hasText(html, expectedEta.longer), `${tag}: missing eta().longer (${expectedEta.longer})`)
    need(!expectedEta.text.includes("%"), `${tag}: eta().text must never contain percentages`)
  } else {
    need(!html.includes('class="eta-line"'), `${tag}: closed/paused/stuck quest must not show EtaLine`)
  }
  if (q.why && q.why.length >= 16) {
    need(!hasText(html, q.why), `${tag}: raw q.why on the page before Developer details is opened: ${q.why}`)
    need(hasText(renderPage(q, { target: "why" }), q.why), `${tag}: raw q.why missing from Developer details`)
  }
  if (q.commit) {
    // A tooltip may hold it; the words on the page show only the short form.
    need(!html.replace(/<[^>]*>/g, " ").includes(q.commit), `${tag}: full commit on the page before Developer details is opened`)
    const commitOpen = renderPage(q, { target: "commit" })
    need(commitOpen.includes(q.commit), `${tag}: commit missing from Developer details`)
    need(commitOpen.includes(`href="#w/${project.id}/quest/${q.id}/changes/quest"`), `${tag}: commit must link into Changes`)
  }
  if (q.plan && (q.plan.summary || q.plan.assumed?.length || q.plan.risks?.length || q.plan.tests?.length) && q.state !== "delivered") {
    const planTag = html.match(/<details class="gq-fold" data-target="plan"[^>]*>/)
    need(planTag, `${tag}: missing Plan fold`)
    need(/\bopen(?:=|[\s>])/.test(planTag[0]!) === (q.state === "asking"), `${tag}: Plan is open only while asking`)
  }

  for (const t of qTasks) {
    const ts = taskSay(t, q, qTasks)
    const open = renderPage(q, { target: `task/${t.id}` })
    need(open.includes(`data-n="${t.n}"`), `${tag}: part ${t.n} missing data-n anchor`)
    need(open.includes(`aria-label="Part ${t.n} details"`), `${tag}: part ${t.n} does not open`)
    for (const [what, text] of [["title", ts.title], ["who", ts.who], ["state", ts.word], ["wait", ts.waits], ["retry reason", ts.again]] as const) {
      if (text) need(hasText(open, text), `${tag}: part ${t.n} missing ${what}: ${text}`)
    }
    if ((q.state === "delivered" || t.state === "done") && ts.result) need(hasText(open, ts.result), `${tag}: done part ${t.n} missing result`)
    if (t.run?.thread) {
      need(open.includes(`href="#w/${project.id}/quest/${q.id}/agent/${encodeURIComponent(t.run.thread)}"`), `${tag}: part ${t.n} missing in-Ichor Open link`)
    }
    if (t.check?.thread) {
      need(open.includes(`href="#w/${project.id}/quest/${q.id}/agent/${encodeURIComponent(t.check.thread)}"`), `${tag}: part ${t.n} missing in-Ichor Open the check link`)
    }
    if (t.commit) {
      need(open.includes(`href="#w/${project.id}/quest/${q.id}/changes/commit-${encodeURIComponent(t.commit)}"`), `${tag}: part ${t.n} commit must link into Changes`)
    }
  }

  // Guest sees none of the owner tabs and no ETA.
  const guestHtml = renderPage(q, { guest: true })
  need(!guestHtml.includes('role="tablist"') && !guestHtml.includes('data-tab="agents"') && !guestHtml.includes('data-tab="changes"'),
    `${tag}: guest must not see owner tabs`)
  need(!guestHtml.includes('class="eta-line"'), `${tag}: guest must see no EtaLine`)
  need(!guestHtml.includes("Too early to say"), `${tag}: guest must see no Too early to say`)
}

// 1b. Quest 14's repeated part (q-working-4): the plain reason shows, the raw facts only once it is opened.
{
  const qWork = byKey.working_tasks!
  const qWorkTasks = tasks.filter(t => t.quest === qWork.id)
  const t4 = qWorkTasks.find(t => t.id === "q-working-4")
  need(t4?.why && t4.tried?.length && t4.brief && t4.done_means && t4.files?.length && t4.run?.branch && t4.run.link,
    "q-working-4 must carry invented why, tried, brief, done_means, files, run.branch and run.link")
  const longFile = t4.files[0]!
  need(longFile.length >= 80 && !/\s/.test(longFile), `q-working-4 files[0] must be a very long path without spaces: ${longFile}`)

  const html = renderPage(qWork)
  const tooEarlyHtml = renderPage(qWork, { usualMap: {} })
  need(tooEarlyHtml.includes("Too early to say"), "q-working: empty usualMap must render Too early to say")
  need(!tooEarlyHtml.includes("usually "), "q-working: quest page must not render old 'usually ' step ranges")
  const expectedPlain = taskSay(t4, qWork, qWorkTasks).again
  need(expectedPlain === "Another quest changed the same file, so it is being joined again.", `q-working-4 unexpected plain retry reason: ${expectedPlain}`)
  need(hasText(html, expectedPlain), `q-working-4: plain retry reason must be visible`)

  const opened = renderPage(qWork, { target: "task/q-working-4" })
  const raw: [string, string][] = [
    ["why", t4.why], ["tried[0]", t4.tried[0]!], ["brief", t4.brief], ["done_means", t4.done_means],
    ["files[0]", longFile], ["run.branch", t4.run.branch],
  ]
  for (const [field, value] of raw) {
    need(!hasText(html, value), `q-working-4: raw ${field} on the page before the part is opened: ${value}`)
    need(hasText(opened, value), `q-working-4: raw ${field} missing in the opened part: ${value}`)
    need(!hasText(renderPage(qWork, { target: "task/q-working-4", guest: true }), value),
      `q-working-4: guest sees ${field}`)
  }
  need(!opened.includes(t4.run.link), "q-working-4: no T3 links")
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
  const timeline = renderPage(retryQuest, { tasks: retryTasks, target: "timeline" })

  for (const s of retrySpecs) {
    const t = retryTasks.find(x => x.n === s.n)!
    const expectedPlain = again({
      who: s.role === "repair" ? "repair" : s.who === "check" ? "check" : "task",
      cause: s.cause,
      from: s.from,
    })
    need(hasText(html, expectedPlain), `retry part ${s.n} (${s.cause}/${s.from ?? ""}): missing plain reason "${expectedPlain}"`)
    for (const raw of [s.rawWhy, `ichor/q99-${s.n}-abcde`, `deadbeef0000000000000000000000000000000${s.n}`.slice(0, 10), `component-${s.n}-with-a-very-long-filename.tsx`]) {
      need(!html.includes(raw), `retry part ${s.n}: ${raw} on the page before anything is opened`)
    }
    need(!html.includes("t3.example.invalid") && !timeline.includes("t3.example.invalid"), `retry part ${s.n}: no T3 links`)
    need(timeline.includes(s.rawWhy), `retry part ${s.n}: raw why missing in the timeline`)

    const opened = renderPage(retryQuest, { tasks: retryTasks, target: `task/${t.id}` })
    for (const raw of [
      s.rawWhy, `ichor/q99-${s.n}-abcde`, `deadbeef00`, `component-${s.n}-with-a-very-long-filename.tsx`,
      `Helper verified unit checks for task ${s.n}.`, `Full technical summary for task ${s.n}.`,
      `Detailed brief for task ${s.n}.`, `Checks pass for task ${s.n}.`,
    ]) {
      need(opened.includes(raw), `retry part ${s.n}: ${raw} missing in the opened part`)
    }
    need(opened.includes("Helper&#x27;s note") && opened.includes("Note for the next one"), `retry part ${s.n}: missing note labels`)
    need(!opened.includes("jf-proof-ok"), `retry part ${s.n}: a helper's note must never look like proof`)
  }

  need(!timeline.includes('data-kind="step"'), "timeline must not list 'step' events one by one")
  const firstPlainIdx = timeline.indexOf('<p class="gq-tl-plain">')
  const firstRawIdx = timeline.indexOf('<div class="gq-tl-why">')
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
      const opened = renderPage(q, { tasks: [t], target: `task/${t.id}` })
      need(!FALSE_AGAIN.test(html) && !FALSE_AGAIN.test(opened.replace(/<div class="gq-part-block gq-raw-why">.*/s, "")),
        `${c.tag}/${k.label}: wrongly showed present-tense retry wording`)
      if (c.expectStuck) need(opened.toLowerCase().includes("stopped after several tries"), `${c.tag}/${k.label}: stuck part must say it stopped after several tries`)
      need(!hasText(html, k.rawWhy), `${c.tag}/${k.label}: raw reason on the page before anything is opened`)
      need(hasText(opened, k.rawWhy), `${c.tag}/${k.label}: raw reason missing in the opened part`)
    }
  }

  const shortHtml = renderPage(byKey.judging_short, { target: "timeline" })
  need(
    hasText(shortHtml, "Other work was added meanwhile, so a short check runs."),
    "judging_short timeline missing clean short-check sentence",
  )
  need(
    !hasText(shortHtml, "Another quest changed the same file, so it is being joined again."),
    "judging_short timeline wrongly blamed a shared file",
  )
}

// 3. The actions of each state (words of glance.ts), evidence and pictures once, the kept plan, and Agents/Proof tabs.
{
  const button = (html: string, word: string) => new RegExp(`>${word}<`).test(html)
  const has = (html: string, tag: string, ...words: string[]) => {
    for (const w of words) need(button(html, w), `${tag}: missing ${w}`)
  }

  const askHtml = renderPage(byKey.asking)
  has(askHtml, "asking", "Start", "Reject quest")
  need(button(askHtml, "Change"), "asking: missing Change")
  need(hasText(askHtml, byKey.asking!.plan!.summary) || hasText(askHtml, "Play a soft chime"), "asking: missing what the plan gives")
  need(askHtml.includes("Taken for granted") && askHtml.includes("Risks") && askHtml.includes("Tests"), "asking: missing Plan subsections")
  need(askHtml.includes("src/settings.ts"), "asking: missing held-file wait reason on part 2")

  has(renderPage(byKey.push_ask), "push?", "Go live", "Stop", "Change something")
  const evText = byKey.push_ask!.evidence![0]!
  const pushOpen = renderPage(byKey.push_ask)
  need(countMatches(pushOpen, new RegExp(evText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g")) === 1, "Angel evidence must appear exactly once")

  has(renderPage(byKey.stuck_rounds), "stuck", "Try again", "Change something", "Stop")
  has(renderPage(byKey.paused_working), "paused", "Resume", "Add something", "Stop")
  has(renderPage(byKey.stopped), "stopped", "Try again")
  const behindHtml = renderPage(byKey.working_behind)
  has(behindHtml, "working_behind", "This one first", "Add something", "Pause", "Stop")
  need(!button(behindHtml, "Start anyway"), "working_behind: Start anyway must stay inside closed Details")
  need(behindHtml.includes("quest 14"), "working_behind: must name the quest it waits for")
  const behindDetailsHtml = renderPage(byKey.working_behind, { target: "details" })
  has(behindDetailsHtml, "working_behind Details", "Start anyway")

  const planBehindQ = { ...byKey.planning!, leader: undefined, behind: [14], behindStuck: [14] }
  const planBehindQuests = quests.map(x => x.n === 14 && x.project === project.id ? { ...x, state: "stuck" as const } : x)
  const planBehindHtml = renderPage(planBehindQ, { quests: planBehindQuests })
  has(planBehindHtml, "planning behind", "This one first")
  need(!button(planBehindHtml, "Start anyway"), "planning behind: Start anyway must stay inside closed Details")
  need(planBehindHtml.includes("quest 14") && /stuck/i.test(planBehindHtml), "planning behind: must say quest 14 is stuck")
  has(renderPage(planBehindQ, { quests: planBehindQuests, target: "details" }), "planning behind Details", "Start anyway")

  const wantsHtml = renderPage(byKey.working_wants)
  need(wantsHtml.includes(">Anvil<") && wantsHtml.includes("Other models") && wantsHtml.includes("mp-limit-trigger"),
    "working_wants: missing model pick or Other models")
  need(countMatches(wantsHtml, />Pause</g) <= 2, "working_wants: Pause offered twice")

  // working_wants_none_free: the Other models selector is the prominent control.
  const wantsNoneHtml = renderPage(byKey.working_wants_none_free)
  need(wantsNoneHtml.includes("mp-limit-primary") && wantsNoneHtml.includes("Other models"),
    "working_wants_none_free: expected primary Other models selector")

  const richDelivered: Quest = {
    ...byKey.delivered!,
    words: ["Make collapsed sections stay closed on reload.", "Also remember across tabs."],
    planFile: "plans/6 Remember sections.md",
    shots: [{ id: "shot-1", what: "Collapsed sections in light mode", by: "judge" }],
    evidence: ["Reloaded page and confirmed collapsed state persisted."],
    plan: { summary: "Persist section fold state.", assumed: ["Local storage works."], risks: ["Private mode."], tests: ["Reload check."], hard: 3 },
    learned: { memory: ["Always verify storage access in try/catch."], skills: [{ name: "Safe storage", text: "Wrap localStorage calls." }] },
    agents: [
      { thread: "th-left-known", role: "builder", n: 1, server: "north", model: "atelier/spark:medium", started: NOW - 20 * 60_000, ended: NOW - 10 * 60_000, state: "done" },
    ],
    cleaned: true,
    cleanup: {
      tries: 2,
      at: NOW - 5 * 60_000,
      left: [{ kind: "thread", server: "north", thread: "th-left-known", title: "Leftover task", link: "https://t3.example.invalid/left", why: "still running" }],
    },
  }
  const delivHtml = renderPage(richDelivered)
  need(hasText(delivHtml, richDelivered.built!) && hasText(delivHtml, richDelivered.look!), "delivered: missing what was built or where to look")
  need(delivHtml.includes("Collapsed sections in light mode"), "delivered: missing proof pictures")
  need(!delivHtml.includes("Left over"), "delivered: Left over belongs in Developer details")
  need(countMatches(delivHtml, /Reloaded page and confirmed collapsed state persisted\./g) === 1, "delivered: evidence must appear once")
  need(!delivHtml.includes("jf-proof-ok"), "delivered: the Angel's words are not green while Ichor proved nothing")
  need(delivHtml.includes('href="#folder/plans%2F6%20Remember%20sections.md"'), "delivered: missing Plan in the folder")
  need(!renderPage(richDelivered, { guest: true }).includes("#folder/"), "guest: no folder link")
  const delivOpen = renderPage(richDelivered, { target: "learned" })
  need(delivOpen.includes("Make collapsed sections stay closed on reload."), "delivered: missing owner's own words")
  need(delivOpen.includes("Left over") && !delivOpen.includes("t3.example.invalid"), "delivered: Left over missing, or a T3 link")
  need(delivOpen.includes(`href="#w/${project.id}/quest/${richDelivered.id}/agent/th-left-known"`), "delivered: known leftover thread should link inside Ichor")
  need(delivOpen.includes("Always verify storage access in try/catch.") && delivOpen.includes("Safe storage"), "delivered: What was learned missing")
  need(delivOpen.includes("Steady (3/5)"), "delivered: Hardness missing")

  const delivAgentsHtml = renderPage(richDelivered, { target: "agents" })
  need(delivAgentsHtml.includes('data-tab="agents" aria-selected="true"') && delivAgentsHtml.includes("th-left-known"), "delivered Agents: missing agent list entry")

  const delivProofHtml = renderPage(richDelivered, { target: "proof" })
  need(delivProofHtml.includes('data-tab="proof" aria-selected="true"') && delivProofHtml.includes("Angel review and evidence"), "delivered Proof: missing the Angel disclosure")
  need(!delivProofHtml.includes("Collapsed sections in light mode"), "delivered Proof: the gallery must wait until requested")
  const delivPicturesHtml = renderPage(richDelivered, { target: "shots" })
  need(delivPicturesHtml.includes('data-tab="proof" aria-selected="true"') && delivPicturesHtml.includes("Collapsed sections in light mode"), "delivered Proof: the pictures link must open the gallery")

  // Proven by Ichor: the same words may be green. A picture a proof row shows is not shown again.
  const proven: Quest = { ...byKey.proof_all!, state: "delivered", evidence: ["Seen working."] }
  need(renderPage(proven).includes("jf-proof-ok"), "all proven: evidence should carry the green mark")
  const pictured = renderPage({ ...byKey.proof_partial!, shots: [{ id: "shot_proof_partial", what: "Same picture", by: "judge" }] })
  need(!pictured.includes('class="jf-shot-btn"'), "a picture shown by its proof row must not be shown a second time")
}

// 4. Deep-link targets open the right tab and matching Details, and `place` resolves paths cleanly.
{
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

  need(/<details class="gq-fold gq-dev-details" data-target="details" open="">/.test(renderPage(byKey.working_tasks, { target: "timeline" })),
    "target timeline must open Developer details")
  need(/<details class="gq-fold" data-target="plan" open="">/.test(renderPage(byKey.delivered, {
    q: { ...byKey.delivered!, plan: { summary: "Saved plan.", assumed: [], risks: [], tests: [] } },
    target: "plan",
  })), "target plan must open the Plan")
  need(renderPage(byKey.working_tasks, { target: "threads" }).includes('data-tab="agents" aria-selected="true"'),
    "target threads must open Agents tab")
  need(renderPage(byKey.push_ask, { target: "evidence" }).includes('data-tab="proof" aria-selected="true"'),
    "target evidence must open Proof tab")

  // Open "later" findings: "Make a quest of it" on delivered and going quests, a link once it is made.
  const withLater: Quest = {
    ...byKey.delivered!,
    findings: [
      { n: 1, text: "Repaired must bug", weight: "must", rounds: [1], open: false },
      { n: 2, text: "Closed later nit", weight: "later", rounds: [1], open: false },
      { n: 3, text: "Align secondary icon by 1px on mobile", weight: "later", rounds: [2], open: true },
    ],
  }
  const laterHtml = renderPage(withLater, { target: "later" })
  need(laterHtml.includes('data-tab="proof" aria-selected="true"'), "target later must open Proof tab")
  need(laterHtml.includes('data-target="later"') && laterHtml.includes("Small things left") && laterHtml.includes("Align secondary icon by 1px on mobile")
    && laterHtml.includes(">Make a quest of it<"), "delivered quest with open later finding must show it and Make a quest of it")
  need(!laterHtml.includes("Closed later nit"), "closed findings must not appear under Small things left")
  need(renderPage({ ...withLater, state: "going" }).includes(">Make a quest of it<"), "going quest must show Make a quest of it")
  need(!renderPage({ ...withLater, state: "working" }).includes(">Make a quest of it<"), "working quest must not show Make a quest of it yet")

  const madeQuest: Quest = { ...byKey.posted!, id: "q-made-later", n: 88, title: "Small things left from quest 1" }
  const madeHtml = renderPage({ ...withLater, laterQuest: 88 }, { laterQuest: madeQuest })
  need(!madeHtml.includes(">Make a quest of it<") && madeHtml.includes("Quest 88") && madeHtml.includes(`#w/${project.id}/quest/q-made-later`),
    "quest with laterQuest must link to the new quest")

  // `place` resolves file:///... and /home/.../worktrees/... in built, look, evidence without leaking raw paths.
  const placeQuest: Quest = {
    ...byKey.delivered!,
    built: "Updated [app.tsx](file:///home/dev/.t3/worktrees/abcdef12/wt/src/web/app.tsx#L12) and /home/dev/other/unchanged.ts.",
    look: "Check /home/dev/.t3/worktrees/abcdef12/wt/src/web/game/quest.tsx:5.",
    evidence: ["Verified file:///home/dev/.t3/worktrees/abcdef12/wt/src/web/app.tsx"],
  }
  const changed = ["src/web/app.tsx", "src/web/game/quest.tsx"]
  const placeQuestHtml = renderPage(placeQuest, { changedFiles: changed })
  need(placeQuestHtml.includes(`href="#w/${project.id}/quest/${placeQuest.id}/changes/quest/src%2Fweb%2Fapp.tsx?line=12"`), "place in built did not link changed file with line")
  need(placeQuestHtml.includes(`href="#w/${project.id}/quest/${placeQuest.id}/changes/quest/src%2Fweb%2Fgame%2Fquest.tsx?line=5"`), "place in look did not link changed file with line")
  need(!placeQuestHtml.includes("file:///home/dev") && !placeQuestHtml.includes("/home/dev/.t3/worktrees"), "place leaked raw file:// or worktree path")
  const placeProofHtml = renderPage(placeQuest, { changedFiles: changed, target: "evidence" })
  need(placeProofHtml.includes(`href="#w/${project.id}/quest/${placeQuest.id}/changes/quest/src%2Fweb%2Fapp.tsx"`), "place in evidence did not link changed file")
}

// 5. Fast lane (small quests) and "large" timeline event:
//    - small quest shows 3 steps (Build, Angel, Live), no empty plan fold, no "No Leader yet", no normal-quest usual range
//    - "large" event renders as "Not small after all: a Leader takes over" with its reason
{
  const smallQ: Quest = {
    id: "q-small-page",
    n: 50,
    project: project.id,
    title: "Fix label colour on small quest page",
    goal: "Change label colour.",
    small: true,
    wished: NOW - 8 * 60_000,
    state: "working",
    round: 1,
    at: NOW - 7 * 60_000,
    events: [
      { at: NOW - 7 * 60_000, what: "posted" },
      { at: NOW - 6 * 60_000, what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    ],
  }
  const smallTask: Task = {
    id: "q-small-page-1",
    quest: smallQ.id,
    n: 1,
    title: "Fix label colour",
    brief: "Change label colour.",
    role: "builder",
    after: [],
    state: "running",
    tries: 1,
    run: { server: "north", thread: "th-sp-1", link: "", model: "atelier/spark:medium", started: NOW - 6 * 60_000 },
  }
  const smallHtml = renderPage(smallQ, { tasks: [smallTask] })
  need(smallHtml.includes('data-steps="3"'), "small quest page must show 3 steps")
  need(smallHtml.includes('data-step="build"') && smallHtml.includes('data-step="judge"') && smallHtml.includes('data-step="live"'),
    "small quest page must include Build, Angel, Live steps")
  need(!smallHtml.includes('data-step="plan"') && !smallHtml.includes('data-step="check"'),
    "small quest page must omit Plan and Check steps")
  need(!smallHtml.includes('data-target="plan"'), "small quest page must not render a plan fold")
  need(!smallHtml.includes("No Leader yet"), "small quest page must not say No Leader yet")
  need(!smallHtml.includes("usually "), "small quest page must not show normal-quest usual times")

  const largeQ: Quest = {
    ...byKey.planning!,
    id: "q-large-page",
    n: 51,
    title: "Started small then needed a Leader",
    small: undefined,
    large: { why: "Touches authentication middleware.", branch: "ichor/q51-1", at: NOW - 5 * 60_000 },
    events: [
      { at: NOW - 10 * 60_000, what: "posted" },
      { at: NOW - 9 * 60_000, what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
      { at: NOW - 5 * 60_000, what: "large", why: "Touches authentication middleware." },
      { at: NOW - 4 * 60_000, what: "leader", who: "lead-sable", server: "north", model: "atelier/quill:high" },
    ],
  }
  const largeHtml = renderPage(largeQ, { tasks: [], target: "timeline" })
  need(hasText(largeHtml, "Not small after all: a Leader takes over"), "large event must show plain heading in timeline")
  need(hasText(largeHtml, "Touches authentication middleware."), "large event must show its reason in timeline")
  need(hasText(largeHtml, "This was not small after all, so a Leader is planning it."), "large planning page must show plain planning reason")
}

console.log(`All quest page checks passed (${quests.length} made-up quests, 4 tabs, all retry causes, actions, proof colours, deep-link targets, place, small/large).`)
