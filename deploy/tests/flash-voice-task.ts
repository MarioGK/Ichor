/** Replay the two independent routing failures on a synthetic Portuguese voice wish.
 * Keep the real catalog, assignment, worker reservation and transcript delivery. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { BALANCED, FLASH_ANGEL } from "../../src/model-sets.ts"
import type { Kept } from "../../src/engine/kept.ts"
import type { Media, Project, Server, Task } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-flash-voice-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
process.env.ICHOR_EMPTY = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.SPEECH
delete process.env.SPEECH_FILE

try {
  const now = Date.now(), flash = FLASH_ANGEL + ":high", other = "antigravity/gemini-4-neon"
  const route = (key: string) => {
    const [driver, ...rest] = key.split("/")
    return { id: driver, driver, canRun: true, more: 0, models: [
      { id: rest.join("/"), key, name: key, maker: key === FLASH_ANGEL ? "DeepSeek" : "Google", levels: ["high"], favorite: false },
    ] }
  }
  writeFileSync(join(home, "models.json"), JSON.stringify({ v: 1, servers: [
    { id: "work", at: now, ok: true, more: 0, providers: [route(FLASH_ANGEL), route(other)] },
  ] }))
  const { save, get } = await import("../../src/store.ts")
  const worker = save("server", { id: "work", on: true, ssh: null,
    load: { online: true, at: now, cores: 8, freeGb: 40, totalGb: 64, diskGb: 100, load1: 0 } })
  const p = save("project", { id: "shop", name: "Bryta", url: "https://example.invalid/shop", branch: "main",
    rule: "any", servers: [], push: "ask", partyOrder: "configured", fallback: "auto",
    models: { ...BALANCED, party: flash }, allowed: { party: [other] } })
  const transcript = "Ajuste o horário de retirada."
  const voice = save("media", { id: "voice", name: "wish.wav", type: "audio/wav", kind: "sound", voice: true,
    size: 800, words: transcript, by: "sender", project: p.id, at: now })
  const started: Kept = { id: "hours", n: 116, project: p.id, state: "working", round: 1, at: now,
    title: "Horários", goal: transcript, media: [voice.id], by: voice.by, began: now }
  const q = save("quest", started)
  const task = save("task", { id: "hours-1", quest: q.id, n: 1, title: "Atualize os horários",
    brief: "Ajuste o texto. Conferir novamente a versão antes da gravação. Se a configuração já estiver correta, dispensar a gravação. Na etapa autorizada de produção, usar o registro aprovado.",
    role: "builder", files: ["src/Hours.cs"], after: [], state: "waiting", tries: 0 })
  const submissions: string[] = [], transfers: string[] = []
  const servers = await import("../../src/servers.ts")
  mock.module("../../src/servers.ts", () => ({ ...servers, run: async () => {
    transfers.push("copy")
    return { ok: false, out: "", err: "No file transfer in this fixture." }
  } }))
  const t3 = await import("../../src/t3.ts")
  mock.module("../../src/t3.ts", () => ({ ...t3, start: async (s: Server, _p: Project, x: Parameters<typeof t3.start>[2]) => {
    assert(x.guard?.())
    await x.beforeSubmit!()
    assert(x.guard?.())
    assert.equal(x.model, flash)
    assert.equal(x.sound, undefined)
    submissions.push(x.message)
    return { server: s.id, thread: "worker", model: x.model, started: now, branch: x.branch, link: "test" }
  } }))
  const { agent, dispatchTask, voiceTurn } = await import("../../src/engine/threads.ts")
  const edit = { ...task, brief: "Ajuste o horário de retirada." }
  const result = (t: Task, project = p, quest = q) => {
    const r = dispatchTask(project, t, quest)
    return "model" in r ? r.model : r.wait
  }
  const before = { voice: result(edit), database: result(task, p, { ...q, media: [] }), combined: result(task) }
  console.log(JSON.stringify(before))
  assert.deepEqual(before, { voice: flash, database: flash, combined: flash })
  const wait = (t = task, project = p, quest = q) => assert.match(result(t, project, quest), /text-only/)
  for (const brief of ["Ouça a gravação", "Transcreva a gravação", "Confira a imagem", "Leia os pixels", "Inspect audio", "Read the screenshot"]) {
    wait({ ...task, brief: task.brief + " " + brief })
  }
  wait({ ...task, why: "Inspect the screenshot" })
  wait({ ...task, files: ["image.png"] })
  wait(task, p, { ...q, media: [voice.id, "missing"] })
  wait(task, p, { ...q, media: Array(11).fill(voice.id) })
  for (const patch of [
    { project: "other" }, { ownerOnly: true }, { kind: "picture", type: "image/png" }, { voice: undefined },
    { words: "  " }, { hearing: now }, { hearingParts: { of: 2, parts: {} } }, { size: 60_000_000 },
  ] satisfies Partial<Media>[]) {
    const extra = save("media", { ...voice, ...patch, id: "extra" })
    wait(task, p, { ...q, media: [voice.id, extra.id] })
  }
  const audio: Project = { ...p, voiceDelivery: { [FLASH_ANGEL]: "audio" } }
  wait(task, audio)
  assert.equal(result(task, { ...p, voiceDelivery: { [FLASH_ANGEL]: "transcript" } }), flash)
  assert.equal(result(task, p, { ...q, own: { party: other } }), other)
  assert.equal(result(edit, { ...p, partyOrder: "auto" }), flash)
  assert.equal(result(edit, { ...audio, partyOrder: "auto" }), other)
  assert.equal(result(task, { ...p, partyOrder: "auto" }), other, "Production work still requires a specialist in Auto")
  console.log("Choice, scope, incomplete transcripts, mixed files, account preferences and real media guards pass.")

  const { setHearingRecord } = await import("../../src/hearing.ts")
  setHearingRecord(worker.id, flash, { real: "heard", at: now, t3: true })
  const choice = dispatchTask(p, task, q)
  assert("model" in choice)
  const launched = await agent(p, "party", q.id, { title: "Worker", branch: "hours-1", base: "origin/main", task,
    media: q.media, fields: choice, n: 1, model: choice.model, message: files => task.brief + "\n" + files })
  assert("thread" in launched, JSON.stringify(launched))
  assert.equal(launched.went?.[0]?.way, "words")
  assert.equal(submissions.length, 1)
  assert.equal(submissions[0]!.split(transcript).length, 2)
  const retry = await voiceTurn(launched, p.id, q.media, files => transcript + "\n" + files, { party: true })
  assert(typeof retry !== "string" && !retry.sound && retry.went?.[0]?.way === "words")
  assert.equal(retry.text.split(transcript).length, 2)
  assert.equal(transfers.length, 0)
  assert.deepEqual(get("media", voice.id), voice)
  assert.deepEqual(get("quest", q.id)?.media, [voice.id])
  save("media", { ...voice, words: "Changed while queued." })
  assert.throws(() => retry.validate?.(), /voice notes changed/)
  save("media", voice)
  const prepared = await voiceTurn(launched, p.id, q.media, files => files, { party: true })
  assert(typeof prepared !== "string")
  save("project", audio)
  assert.throws(() => prepared.validate?.(), /settings changed/)
  await assert.rejects(voiceTurn(launched, p.id, q.media, files => files, { party: true }), /choose another Party model/)
  assert.equal(transfers.length, 0)
  console.log(JSON.stringify({ model: launched.model, starts: submissions.length, copies: transfers.length, attachment: !!retry.sound, delivered: launched.went?.[0]?.way }))
} finally {
  rmSync(home, { recursive: true, force: true })
}
