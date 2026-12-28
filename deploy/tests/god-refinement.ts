import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import type { Message, Project, Quest, Run } from "../../src/types.ts"

const home = mkdtempSync("/tmp/ichor-refinement-")
process.env.ICHOR_HOME = home
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { all, get, listen, save } = await import("../../src/store.ts")
  const { apply, wish } = await import("../../src/god.ts")
  const { removePerson } = await import("../../src/access.ts")
  const { improve } = await import("../../src/same.ts")
  const { publicQuest } = await import("../../src/member.ts")
  const { fallbackAbout } = await import("../../src/god/notes.ts")
  const { formatNote } = await import("../../src/god/prompt.ts")
  const { act, buildsOnNumbers } = await import("../../src/quests.ts")
  for (const role of ["owner", "guest"] as const) {
    save("user", { id: role, role, name: role, email: role + "@example.invalid", at: 1 })
  }
  const run: Run = { started: Date.now(), thread: "t", link: "", server: "s", model: "" }
  const original = "Check checkout in Chrome."
  const update = "Update Q42 to also cover Safari"
  let serial = 0
  function setup() {
    const id = "city" + ++serial
    const p = save("project", { id, name: id, branch: "main", url: "https://example.invalid/p", push: "ask", models: {}, members: ["guest"] } as Project)
    const base = save("quest", { id: id + "-42", project: id, n: 42, state: "planning", at: 1, round: 1,
      title: "Checkout", goal: original, words: [original], by: "guest" })
    const q = improve(base, { text: "Cover Firefox.", by: "guest" })
    const current = () => get("quest", q.id)!
    const quests = () => all("quest").filter(o => o.project === p.id)
    const send = (text = update, extra: Partial<Parameters<typeof wish>[1]> = {}) => wish(p, { text, by: "owner", ...extra })
    const reply = (quest = q.id) => ({ from: "quest" as const, quest, text: "Checkout" })
    return { p, q, current, quests, send, reply }
  }
  const proposal = (m: Message) => ({
    reply: "Created a new quest.",
    notes: [{ id: m.id, became: "quest" }],
    quests: [{ title: "Ocean", goal: "Map the coast", notes: [m.id] }],
  })
  const outcome = (m: Message) => get("message", m.id)?.became
  const failures: unknown[] = []
  const correction = "Update Q42 to cover Safari, don't create a new quest"
  const requests = [
    { text: correction, title: "Ocean", goal: "Map the coast" },
    { text: "Add a page for Q3 results", title: "Results page", goal: "Display Q3 results on a dedicated page." },
    { text: "Build a dashboard similar to Q42", title: "Usage dashboard", goal: "Build a usage dashboard styled like Q42." },
    { text: "Make this button larger", title: "Larger button", goal: "Increase the selected button’s tap area." },
  ]
  for (const { text, title, goal } of requests) {
    const { p, q, quests, send } = setup()
    const correcting = text === correction
    if (!correcting) {
      const base = save("quest", { id: p.id + "-3", project: p.id, n: 3, state: "planning", at: 1, round: 1,
        title: "Benchmark", goal: "Measure latency.", words: ["Measure latency."], by: "guest" })
      improve(base, { text: "Include throughput.", by: "guest" })
    }
    const m = send(text)
    const submit = (note: Message) => apply(p, [note], {
      ...proposal(note), quests: [{ title, goal, notes: [note.id] }],
    }, run)
    const snapshot = (when: string, note = m) => {
      const work = structuredClone(quests())
      const message = get("message", note.id)!
      const questions = all("message").filter(r => r.project === p.id && r.from === "god" && r.asks)
      console.log(JSON.stringify({ text, when, count: work.length,
        quests: work.map(({ id, n, title, goal, wish, by, better }) => ({ id, n, title, goal, wish, by, better })),
        message: note.id, note: message.note, outcome: message.became ?? null, questions: questions.length }))
      return { work, message, questions }
    }
    try {
      const before = snapshot("before")
      const prior = before.work.find(o => o.id === q.id)!
      submit(m)
      const after = snapshot("after")
      submit(m)
      const replay = snapshot("same message")
      const again = correcting ? send(text) : undefined
      if (again) submit(again)
      const repeat = again && snapshot("fresh message", again)

      assert.deepEqual(replay.message.became, after.message.became)
      if (again) assert.notEqual(again.id, m.id)
      for (const state of [after, replay, ...(repeat ? [repeat] : [])]) {
        const { work, message, questions } = state
        assert.equal(questions.length, 0)
        assert.equal(message.note, "done")
        assert.equal(message.became?.replyId, undefined)
        assert.equal(message.became?.also, undefined)
        if (!correcting) {
          assert.equal(work.length, 3)
          for (const old of before.work) assert.deepEqual(work.find(o => o.id === old.id), old)
          const made = work.find(o => o.id === message.became?.quest)
          assert.equal(message.became?.kind, "quest")
          assert.equal(made?.title, title)
          assert.equal(made?.goal, goal)
          assert.deepEqual(made?.notes, [m.id])
          assert.deepEqual(made?.words, [text])
          continue
        }
        assert.equal(work.length, 1)
        const now = work[0]!
        assert.equal(now.id, prior.id)
        assert.equal(now.n, 42)
        assert.equal(prior.wish, original)
        assert.equal(now.wish, prior.wish)
        assert.equal(now.by, prior.by)
        assert.equal(prior.better?.length, 1)
        assert.deepEqual(now.better?.slice(0, -1), prior.better)
        assert.equal(now.better?.length, 2)
        const entry = now.better!.at(-1)!
        assert.equal(entry.by, "owner")
        assert.equal(entry.words, text)
        assert.equal(entry.text, "cover Safari")
        assert.deepEqual(entry.notes, [m.id])
        assert.deepEqual(now.better, after.work[0]!.better)
        assert.equal(now.goal.match(/Safari/g)?.length, 1)
        assert.ok(now.goal.includes(original) && now.goal.includes("Cover Firefox."))
        assert.equal(now.goal, after.work[0]!.goal)
        assert.equal(message.became?.kind, state === repeat ? "same" : "steer")
        assert.equal(message.became?.quest, q.id)
      }
    } catch (error) { failures.push(new Error(text, { cause: error })) }
  }
  for (const mode of ["number", "reply"]) {
    const { p, q, current, quests, send, reply } = setup()
    const m = mode === "number" ? send() : send("also cover Safari", { re: reply() })
    const show = (when: string) => console.log(JSON.stringify({ mode, when, count: quests().length,
      quests: quests().map(({ n, goal, wish, by, better }) => ({ n, goal, wish, by, better })) }))
    show("before")
    try {
      try { apply(p, [m], proposal(m), run) } finally { show("after") }
      assert.deepEqual(quests().map(o => o.n), [42])
      const now = current()
      assert.equal(now.by, "guest")
      assert.equal(now.wish, original)
      assert.equal(now.better?.length, 2)
      assert.deepEqual(now.better?.[0], q.better?.[0])
      assert.equal(now.better?.[1]?.by, "owner")
      assert.deepEqual(now.better?.[1]?.notes, [m.id])
      assert.equal(now.better?.[1]?.words.split("\n")[0], m.text)
      assert.equal(now.goal.match(/Safari/g)?.length, 1)
      assert.match(now.goal, /Firefox/)
      assert.ok(now.goal.includes(original))
      assert.equal(outcome(m)?.quest, q.id)
      assert.equal(outcome(m)?.kind, "steer")
      apply(p, [m], proposal(m), run)
      const again = send("also cover Safari", { re: reply() })
      apply(p, [again], proposal(again), run)
      assert.equal(outcome(again)?.kind, "same")
      assert.equal(outcome(again)?.quest, q.id)
      assert.equal(quests().length, 1)
      assert.deepEqual(current().better, now.better)
      assert.equal(current().goal, now.goal)
    } catch (error) { failures.push(error) } finally { show("replay") }
  }
  if (failures.length) throw new AggregateError(failures, "Quest routing and replay failed")

  {
    const { p, q, current, quests, send } = setup()
    const m = send(update, { media: ["screen"] })
    const other = save("quest", { ...q, id: "other", n: 87 })
    const a = proposal(m)
    apply(p, [m], { ...a, quests: [...a.quests, ...a.quests],
      notes: [...a.notes, ...a.notes, { id: m.id, became: "steer", quest: 87 }],
      steer: [{ quest: 87, do: "add", note: m.id, text: "Model invention" }] }, run)
    assert.deepEqual(get("quest", other.id), other)
    assert.equal(current().better?.length, 2)
    assert.deepEqual(current().media, ["screen"])
    assert.equal(current().events?.filter(e => e.what === "added").length, 2)
    assert.equal(quests().length, 2)
    const turn = { started: run.started, reads: 1, saveRetries: 0, refused: [], notes: [m.id],
      done: { steers: [{ quest: 42, do: "add", text: update, notes: [m.id] }] } }
    apply(p, [m], { notes: [{ id: m.id, became: "steer", quest: 87 }] }, { ...run, turn })
    assert.deepEqual(get("quest", other.id), other)
    assert.equal(current().better?.length, 2)
  }
  for (const interrupted of [true, false]) {
    const { p, q, current, quests, send } = setup()
    const m = send()
    if (interrupted) improve(q, { text: m.text, by: m.by, notes: [m.id] })
    const turn = { started: run.started, reads: 0, saveRetries: 0, refused: [], notes: [m.id], done: {}, asked: true,
      held: [{ title: "Ocean", goal: "Map the coast", words: [m.text], notes: [m.id], near: 42 }] }
    apply(p, [m], { notes: proposal(m).notes }, { ...run, turn })
    assert.equal(outcome(m)?.quest, q.id)
    assert.equal(current().better?.length, 2)
    assert.equal(quests().length, 1)
  }
  for (const text of ["Update Q42 to also cover Firefox", "Update Q42 to also check checkout in Chrome"]) {
    const { p, q, current, send, quests } = setup()
    const m = send(text)
    apply(p, [m], proposal(m), run)
    assert.equal(outcome(m)?.kind, "same")
    assert.equal(quests().length, 1)
    assert.deepEqual(current().better, q.better)
  }
  for (const reason of ["missing", "foreign", "conflict", "ambiguous"]) {
    const { p, q, send, quests, reply } = setup()
    const foreign = setup()
    const other = save("quest", { ...q, id: p.id + "-80", n: 80 })
    const m = reason === "missing" ? send("Update Q999 to also cover Safari")
      : reason === "foreign" ? send("also cover Safari", { re: reply(foreign.q.id) })
      : reason === "conflict" ? send(update, { re: reply(other.id) })
      : send("Update Q42 or Q80 to also cover Safari")
    const before = quests()
    apply(p, [m], proposal(m), run)
    assert.deepEqual(quests(), before)
    assert.deepEqual(foreign.current(), foreign.q)
    const question = all("message").find(r => r.from === "god" && r.project === p.id)
    assert.ok(question?.asks && question.text.includes("?") && !question.text.includes("Created"), reason)
    assert.equal(outcome(m)?.kind, "answer")
  }
  {
    const { p, q, send, current, quests } = setup()
    const denied = send(update, { by: "guest" })
    apply(p, [denied], { ...proposal(denied), notes: [...proposal(denied).notes, { id: denied.id, became: "steer", quest: 42 }],
      steer: [{ note: denied.id, quest: 42, do: "stop" }] }, run)
    assert.equal(outcome(denied)?.kind, "answer")
    assert.deepEqual(quests(), [q])
    const member = send(update, { by: "guest" })
    removePerson({ id: "owner", owner: true, session: "" }, p.id, "guest")
    apply(p, [member], proposal(member), run)
    assert.deepEqual(quests(), [q])
    const answer = send()
    apply(p, [answer], { ...proposal(answer), notes: [{ id: answer.id, became: "answer" }] }, run)
    assert.equal(outcome(answer)?.kind, "answer")
    assert.deepEqual(current(), q)
    const unknown = send(update, { by: "missing-user" })
    apply(p, [unknown], proposal(unknown), run)
    assert.deepEqual(quests(), [q])
    const automated = send(update, { habit: "routine" })
    apply(p, [automated], proposal(automated), run)
    assert.equal(outcome(automated)?.kind, "quest")
    assert.deepEqual(current(), q)
  }
  {
    const { p, current, send } = setup()
    const m = save("message", { ...send(), ownerOnly: true })
    apply(p, [m], proposal(m), run)
    assert.match(current().goal, /Safari/)
    assert.doesNotMatch(publicQuest(current()).goal, /Safari/)
  }
  {
    const { p, q, send, current, quests, reply } = setup()
    const a = send(), b = send("also cover Edge", { about: q.id }), c = send("Map the coast")
    const batch = [a, b, c]
    apply(p, batch, { notes: batch.flatMap(m => proposal(m).notes), quests: batch.flatMap(m => proposal(m).quests) }, run)
    assert.equal(quests().length, 2)
    assert.deepEqual(current().better?.slice(1).map(b => b.notes), [[a.id], [b.id]])
    assert.equal(outcome(c)?.kind, "quest")
    const separate = send("Create a separate quest to cover Safari", { re: reply() })
    apply(p, [separate], proposal(separate), run)
    assert.equal(quests().length, 3)
    assert.notEqual(outcome(separate)?.quest, q.id)
    assert.equal(current().better?.length, 3)
  }
  {
    const { p, q, send, quests } = setup()
    const m = send("Build Reports with independent parts: Export and Import.")
    apply(p, [m], { notes: proposal(m).notes, quests: ["Export", "Import"].map(title => ({
      title, goal: title, campaign: "Reports", notes: [m.id],
    })) }, run)
    const parts = quests().filter(o => o.id !== q.id)
    assert.equal(parts.length, 2)
    assert.ok(parts[0]?.campaign && parts[0].campaign.id === parts[1]?.campaign?.id)
  }
  for (const mode of ["number", "reply", "addition", "paused", "fallback", "chat"] as const) {
    const { p, q, send, reply, current, quests } = setup()
    const paused = mode === "paused"
    const review = save("quest", { ...q, state: paused ? "paused" : "judging", before: paused ? "judging" : undefined })
    const text = "also cover Safari"
    const request = () => {
      if (mode === "number") return send(update, { media: ["screen"] })
      if (mode === "reply") return send(text, { re: reply() })
      if (mode === "chat") return send("Add Safari coverage", { questChat: q.id })
      const result = act(current(), "say", text, "owner")
      assert.ok(result?.note)
      return get("message", result.note)!
    }
    const submit = (m: Message) => {
      if (mode === "fallback") return fallbackAbout(p, m)
      if (mode === "chat") return apply(p, [m], {
        notes: [{ id: m.id, became: "steer", quest: q.n }],
        steer: [{ note: m.id, quest: q.n, do: "add", text: "Model invention" }],
      }, run)
      return apply(p, [m], proposal(m), run)
    }
    const m = request()
    if (m.about) assert.match(formatNote(p, m), /same topic: steer add/)
    const writes: Quest[] = []
    const off = listen(c => {
      if (c.kind === "quest" && "doc" in c && c.doc.id === q.id && c.doc.better?.some(b => b.notes?.includes(m.id))) writes.push(c.doc)
    })
    try { submit(m) } finally { off() }
    const now = current()
    const work = () => all("task").filter(t => t.quest === q.id)
    console.log(JSON.stringify({ mode, before: review.state, after: now.state, resume: now.before, quests: quests().length,
      revision: now.better?.at(-1), assignments: work().map(t => t.brief) }))
    assert.equal(quests().length, 1)
    assert.equal(now.state, paused ? "paused" : "working")
    if (paused) assert.equal(now.before, "working")
    assert.equal(now.wish, original)
    assert.equal(now.by, "guest")
    assert.deepEqual(now.better?.slice(0, -1), q.better)
    assert.equal(now.better?.at(-1)?.by, "owner")
    assert.deepEqual(now.better?.at(-1)?.notes, [m.id])
    assert.equal(now.better?.at(-1)?.words.split("\n")[0], m.text)
    assert.equal(outcome(m)?.quest, q.id)
    assert.equal(outcome(m)?.kind, "steer")
    assert.equal(writes[0]?.state === "paused" ? writes[0].before : writes[0]?.state, "working", "First revision write must supersede review")
    assert.equal(writes[0]?.words?.at(-1), now.better?.at(-1)?.words)
    if (mode === "number") assert.deepEqual(now.media, ["screen"])
    if (mode === "chat") assert.doesNotMatch(publicQuest(now).goal, /Safari/)
    assert.equal(work().length, 1)
    assert.ok(work()[0]!.brief.includes(m.text))
    // Simulate a restart after the quest write but before the source note settled.
    submit(save("message", m))
    assert.equal(outcome(m)?.quest, q.id)
    assert.equal(outcome(m)?.kind, "steer")
    submit(request())
    assert.equal(quests().length, 1)
    assert.deepEqual(current().better, now.better)
    assert.deepEqual(current().words, now.words)
    assert.equal(work().length, 1)
  }
  {
    const { p, q, send, current, quests, reply } = setup()
    const review = save("quest", { ...q, state: "judging" })
    const denied = send(update, { by: "missing-user" })
    apply(p, [denied], proposal(denied), run)
    const ambiguous = send("Update Q42 or Q80 to cover Safari", { about: q.id })
    assert.equal(fallbackAbout(p, ambiguous), false)
    const unrelated = send("Map the coast", { about: q.id })
    assert.equal(fallbackAbout(p, unrelated), false)
    assert.deepEqual(quests(), [review])
    const separate = send("Create a separate quest to map the coast", { re: reply() })
    apply(p, [separate], proposal(separate), run)
    assert.equal(quests().length, 2)
    assert.notEqual(outcome(separate)?.quest, q.id)
    assert.equal(current().state, "judging")
    assert.deepEqual(current().better, review.better)
    assert.equal(all("task").filter(t => t.quest === q.id).length, 0)
  }
  for (const chat of [true, false]) {
    const { p, q, send, quests } = setup()
    save("quest", { ...q, state: "pushing" })
    const request = () => {
      const m = send("Add Safari coverage", chat ? { questChat: q.id } : { about: q.id })
      if (chat) apply(p, [m], { notes: [{ id: m.id, became: "steer", quest: q.n }] }, run)
      else assert.ok(fallbackAbout(p, m))
      return outcome(m)?.quest
    }
    const follow = request()
    assert.ok(follow && follow !== q.id)
    assert.equal(request(), follow)
    assert.equal(quests().length, 2)
  }
  for (const state of ["pushing", "going", "delivered", "stopped"] as const) {
    const { p, q, send, current, quests } = setup()
    const m = send()
    save("quest", { ...q, state })
    apply(p, [m], proposal(m), run)
    apply(p, [m], proposal(m), run)
    assert.equal(quests().length, 2)
    assert.equal(current().state, state)
    assert.deepEqual(current().better, q.better)
    const follow = quests().find(o => o.id !== q.id)!
    assert.equal(outcome(m)?.quest, follow.id)
    assert.ok(buildsOnNumbers(follow).includes(42))
    assert.match(follow.goal, /Safari/)
    if (state === "stopped") assert.match(follow.goal, /stopped/)

    const repeated = send()
    apply(p, [repeated], proposal(repeated), run)
    console.log(JSON.stringify({ state, repeat: outcome(repeated), count: quests().length,
      quests: quests().map(({ n, goal, wish, by, better }) => ({ n, goal, wish, by, better })) }))
    assert.equal(quests().length, 2, "Repeating the request must reuse the linked follow-up")
    assert.equal(outcome(repeated)?.kind, "same")
    assert.equal(outcome(repeated)?.quest, follow.id)
    assert.equal(get("quest", follow.id)?.goal, follow.goal)
    assert.deepEqual(current().better, q.better)
  }
} finally { rmSync(home, { recursive: true, force: true }) }
