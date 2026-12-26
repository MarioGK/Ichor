/** Regression tests for the `same` fallback when !askable: automatic sources never post quests or rearm todos, while genuine owner requests still fall back to post(). */
import { equal, match, ok } from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Project, Quest, Run } from "../../src/types.ts"

const tmp = mkdtempSync("/tmp/ichor-same-fallback-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

try {
  const { apply, applyStep } = await import("../../src/god/apply.ts")
  const { wish } = await import("../../src/god/notes.ts")
  const { all, get, save } = await import("../../src/store.ts")
  const { todosDue } = await import("../../src/todos.ts")

  save("user", { id: "owner", name: "Alex", email: "alex@test.invalid", role: "owner", at: 1 })
  const models = { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" }
  const now = Date.UTC(2026, 6, 1, 12)
  let seq = 0

  function makeProject(name?: string): Project {
    const id = `p-${++seq}`
    return save("project", {
      id,
      name: name ?? `P${seq}`,
      url: "https://example.invalid/repo.git",
      branch: "main",
      rule: "any",
      servers: [],
      push: "ask",
      models,
    })
  }

  function makeStoppedQuest(p: Project, n = 1, title = "Old task"): Quest {
    return save("quest", {
      id: `q-${p.id}-${n}`,
      project: p.id,
      n,
      title,
      goal: "Build the old task.",
      state: "stopped",
      round: 1,
      at: now - 10_000,
      ended: now - 5_000,
      by: "owner",
    })
  }

  function makeRun(p: Project, overrides: Partial<Run> = {}): Run {
    return {
      server: "local",
      thread: `thread-${p.id}`,
      link: `t3://test/${p.id}`,
      model: models.god,
      started: now,
      ...overrides,
    }
  }

  const projectQuests = (p: Project) => all("quest").filter(q => q.project === p.id)
  const godReplies = (p: Project) => all("message").filter(m => m.project === p.id && m.from === "god" && m.id.startsWith("reply-"))

  // 1a. To-do wake caused by a stopped quest: `same` -> stopped quest when !askable must not post or rearm.
  {
    const p = makeProject("TodoStopped")
    const q = makeStoppedQuest(p, 1, "Ship widget")
    const td = save("todo", {
      id: `td-stop-${seq}`,
      project: p.id,
      text: "Check widget rollout",
      by: "god",
      state: "open",
      when: { with: q.id },
      order: 1,
      at: now - 20_000,
      changed: now - 20_000,
    })
    const wake = todosDue(now).find(m => m.todo?.id === td.id)
    ok(wake, "expected stopped-quest wake")
    equal(wake.todo?.why, "stopped")

    const left = apply(
      p,
      [wake],
      { reply: "It is being done.", notes: [{ id: wake.id.slice(-6), became: "same", quest: q.n }] },
      makeRun(p),
      now + 1_000,
    )
    equal(left.length, 0, "todo wake should close")
    equal(projectQuests(p).length, 1, "must not post a replacement quest for a stopped-quest todo wake")
    equal(get("quest", q.id)?.also, undefined, "must not add to alsoFor on stopped quest")

    const savedWake = get("message", wake.id)!
    equal(savedWake.note, "done")
    equal(savedWake.became?.kind, "dropped")
    equal(savedWake.became?.quest, q.id)
    match(savedWake.became?.why ?? "", /stopped/i)

    const replies = godReplies(p)
    equal(replies.length, 1)
    ok(!/being done/i.test(replies[0]!.text), `untrue reply leaked: ${replies[0]!.text}`)
    match(replies[0]!.text, /stopped/i)

    const savedTodo = get("todo", td.id)!
    equal(savedTodo.state, "dropped", "todo must be closed safely without rearming")
    equal(savedTodo.due, undefined)
    equal(savedTodo.closed, savedWake.became?.why)
    equal(todosDue(now + 86_400_000).filter(m => m.todo?.id === td.id).length, 0, "dropped todo must not wake again")
  }

  // 1b. To-do wake: `same` -> missing quest when !askable must not post or rearm.
  {
    const p = makeProject("TodoMissing")
    const q = makeStoppedQuest(p, 1, "Old missing ref")
    const td = save("todo", {
      id: `td-miss-${seq}`,
      project: p.id,
      text: "Verify missing quest",
      by: "god",
      state: "open",
      when: { with: q.id },
      order: 1,
      at: now - 20_000,
      changed: now - 20_000,
    })
    const wake = todosDue(now).find(m => m.todo?.id === td.id)
    ok(wake, "expected stopped-quest wake for missing ref case")

    const left = apply(
      p,
      [wake],
      { reply: "It is being done.", notes: [{ id: wake.id.slice(-6), became: "same", quest: 999 }] },
      makeRun(p),
      now + 1_000,
    )
    equal(left.length, 0)
    equal(projectQuests(p).length, 1, "must not post a quest for a missing quest ref on a todo wake")

    const savedWake = get("message", wake.id)!
    equal(savedWake.note, "done")
    equal(savedWake.became?.kind, "dropped")
    equal(savedWake.became?.quest, undefined)
    match(savedWake.became?.why ?? "", /999/)

    const replies = godReplies(p)
    equal(replies.length, 1)
    ok(!/being done/i.test(replies[0]!.text), `untrue reply leaked: ${replies[0]!.text}`)

    const savedTodo = get("todo", td.id)!
    equal(savedTodo.state, "dropped")
    equal(savedTodo.due, undefined)
    equal(todosDue(now + 86_400_000).filter(m => m.todo?.id === td.id).length, 0)
  }

  // 1b2. To-do wake: `same` with missing/non-numeric quest field when !askable closes cleanly without "NaN".
  {
    const p = makeProject("TodoNaN")
    const q = makeStoppedQuest(p, 1, "Old nan ref")
    const td = save("todo", {
      id: `td-nan-${seq}`,
      project: p.id,
      text: "Check invalid quest ref",
      by: "god",
      state: "open",
      when: { with: q.id },
      order: 1,
      at: now - 20_000,
      changed: now - 20_000,
    })
    const wake = todosDue(now).find(m => m.todo?.id === td.id)
    ok(wake)

    const left = apply(
      p,
      [wake],
      { reply: "It is being done.", notes: [{ id: wake.id.slice(-6), became: "same" }] },
      makeRun(p),
      now + 1_000,
    )
    equal(left.length, 0)
    equal(projectQuests(p).length, 1)
    const savedWake = get("message", wake.id)!
    equal(savedWake.became?.kind, "dropped")
    equal(savedWake.became?.why, "No open quest matched, so no new quest was posted.")
    equal(get("todo", td.id)?.state, "dropped")
    equal(godReplies(p)[0]?.text, "No open quest matched, so no new quest was posted.")
  }

  // 1c. Multi-step `applyStep` with followCapable=true and turn.asked=true (real !askable path), even with asks=true.
  {
    const p = makeProject("TodoAsked")
    const q = makeStoppedQuest(p, 1, "Repeated quest")
    const td = save("todo", {
      id: `td-asked-${seq}`,
      project: p.id,
      text: "Follow up on repeated quest",
      by: "god",
      state: "open",
      when: { with: q.id },
      order: 1,
      at: now - 20_000,
      changed: now - 20_000,
    })
    const wake = todosDue(now).find(m => m.todo?.id === td.id)
    ok(wake)

    const res = applyStep(
      p,
      [wake],
      { reply: "It is being done.", asks: true, notes: [{ id: wake.id.slice(-6), became: "same", quest: q.n }] },
      makeRun(p, { turn: { notes: [wake.id], started: now, reads: 0, saveRetries: 0, asked: true, refused: [], done: {} } }),
      true,
      now + 1_000,
    )
    equal(res.left.length, 0)
    equal(res.follow, undefined)
    equal(projectQuests(p).length, 1, "asked=true todo wake must not post a quest")
    equal(get("message", wake.id)?.became?.kind, "dropped")
    equal(get("todo", td.id)?.state, "dropped")
    equal(get("todo", td.id)?.due, undefined)
  }

  // 2. Habit note: `same` -> stopped or missing quest when !askable must not post.
  for (const target of ["stopped", "missing"] as const) {
    const p = makeProject(`Habit-${target}`)
    const q = makeStoppedQuest(p, 1, "Routine target")
    const note = wish(p, { id: `hab-msg-${seq}`, text: "Daily routine check", by: "owner", habit: "hab-1", at: now })
    const left = apply(
      p,
      [note],
      { reply: "It is being done.", notes: [{ id: note.id.slice(-6), became: "same", quest: target === "stopped" ? q.n : 777 }] },
      makeRun(p),
      now + 1_000,
    )
    equal(left.length, 0, `habit (${target}) should close`)
    equal(projectQuests(p).length, 1, `habit (${target}) must not post a quest`)
    equal(get("quest", q.id)?.also, undefined)
    const savedNote = get("message", note.id)!
    equal(savedNote.note, "done")
    equal(savedNote.became?.kind, "dropped")
    equal(savedNote.became?.quest, target === "stopped" ? q.id : undefined)
    const replies = godReplies(p)
    equal(replies.length, 1)
    ok(!/being done/i.test(replies[0]!.text), `habit (${target}) leaked untrue reply: ${replies[0]!.text}`)
  }

  // 3a. otherGodNote (from another project): `same` -> stopped or missing quest when !askable must not post, and replies cleanly to the asking God.
  for (const target of ["stopped", "missing"] as const) {
    const asker = makeProject(`Asker-${target}`)
    const p = makeProject(`OtherGod-${target}`)
    const q = makeStoppedQuest(p, 1, "Secret stopped quest")
    const note = wish(p, { id: `og-msg-${seq}`, text: "Check if this is still being built", by: asker.id, at: now })
    const left = apply(
      p,
      [note],
      { reply: "It is being done.", notes: [{ id: note.id.slice(-6), became: "same", quest: target === "stopped" ? q.n : 555 }] },
      makeRun(p),
      now + 1_000,
    )
    equal(left.length, 0, `otherGod (${target}) should close`)
    equal(projectQuests(p).length, 1, `otherGod (${target}) must not post a quest`)
    equal(get("quest", q.id)?.also, undefined)
    const savedNote = get("message", note.id)!
    equal(savedNote.note, "done")
    equal(savedNote.became?.kind, "dropped")
    equal(savedNote.became?.quest, target === "stopped" ? q.id : undefined)
    const replies = godReplies(p)
    equal(replies.length, 1)
    ok(!/being done/i.test(replies[0]!.text), `otherGod (${target}) leaked untrue reply: ${replies[0]!.text}`)
    ok(!replies[0]!.text.includes(q.title), `otherGod (${target}) leaked stopped quest title`)

    const sentBack = all("message").filter(m => m.project === asker.id && m.by === p.id)
    equal(sentBack.length, 1, `expected one answer-back message to asking God (${target})`)
    ok(!/being done/i.test(sentBack[0]!.text), `answer-back leaked untrue reply: ${sentBack[0]!.text}`)
    equal(sentBack[0]!.back, true)
  }

  // 3b. otherGodNote with back: true: must not post and must not send an answer-back message.
  {
    const asker = makeProject("AskerBack")
    const p = makeProject("OtherGodBack")
    const q = makeStoppedQuest(p, 1, "Stopped back ref")
    const note = wish(p, { id: `og-back-${seq}`, text: "Answer from another God", by: asker.id, back: true, at: now })
    const left = apply(
      p,
      [note],
      { reply: "It is being done.", notes: [{ id: note.id.slice(-6), became: "same", quest: q.n }] },
      makeRun(p),
      now + 1_000,
    )
    equal(left.length, 0)
    equal(projectQuests(p).length, 1, "back:true otherGodNote must not post a quest")
    equal(get("message", note.id)?.became?.kind, "dropped")
    equal(all("message").filter(m => m.project === asker.id && m.by === p.id).length, 0, "back:true note must not answer back")
  }

  // 4. Genuine owner requests MUST still fall back to post() for stopped and missing quests when !askable.
  for (const target of ["stopped", "missing"] as const) {
    const p = makeProject(`Owner-${target}`)
    const q = makeStoppedQuest(p, 1, "Owner old quest")
    const note = wish(p, { id: `own-msg-${seq}`, text: "Build an inbox for all questions", by: "owner", at: now })
    const left = apply(
      p,
      [note],
      { reply: "It is being done.", notes: [{ id: note.id.slice(-6), became: "same", quest: target === "stopped" ? q.n : 888 }] },
      makeRun(p),
      now + 1_000,
    )
    equal(left.length, 0)
    const qs = projectQuests(p)
    equal(qs.length, 2, `owner (${target}) must still post a replacement quest`)
    const made = qs.find(x => x.id !== q.id)!
    const savedNote = get("message", note.id)!
    equal(savedNote.note, "done")
    equal(savedNote.became?.kind, "quest")
    equal(savedNote.became?.quest, made.id)
    const replies = godReplies(p)
    equal(replies.length, 1)
    equal(replies[0]!.text, `Nobody was doing this yet, so it is quest ${made.n} now.`)
  }

  // 5. Mixed synthetic turn: genuine owner request keeps its `instead` even if an automatic note also triggers the fallback after it.
  {
    const p = makeProject("Mixed")
    const q = makeStoppedQuest(p, 1, "Shared stopped quest")
    const ownerNote = wish(p, { id: `mix-own-${seq}`, text: "Owner still wants this built", by: "owner", at: now })
    const habitNote = wish(p, { id: `mix-hab-${seq}`, text: "Routine reminder", by: "owner", habit: "hab-mix", at: now + 1 })
    const left = apply(
      p,
      [ownerNote, habitNote],
      {
        reply: "It is being done.",
        notes: [
          { id: ownerNote.id.slice(-6), became: "same", quest: q.n },
          { id: habitNote.id.slice(-6), became: "same", quest: q.n },
        ],
      },
      makeRun(p),
      now + 1_000,
    )
    equal(left.length, 0)
    const qs = projectQuests(p)
    equal(qs.length, 2, "only the genuine owner note should post a quest")
    const made = qs.find(x => x.id !== q.id)!
    equal(get("message", ownerNote.id)?.became?.kind, "quest")
    equal(get("message", ownerNote.id)?.became?.quest, made.id)
    equal(get("message", habitNote.id)?.became?.kind, "dropped")
    equal(godReplies(p)[0]?.text, `Nobody was doing this yet, so it is quest ${made.n} now.`)
  }

  console.log("same fallback: todo, habit and otherGodNote close safely without posting; genuine owner requests still post.")
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
