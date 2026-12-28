import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Quest } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-party-csharp-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const { workerModels: m } = await import("../../src/worker-rules.ts")
  const { API_FLASH } = await import("../../src/model-sets.ts")
  const saved = API_FLASH + ":medium"
  const now = Date.now()
  const provider = (driver: string, maker: string, ...routes: string[]) => ({
    id: driver, driver, canRun: true, more: 0,
    models: routes.map(route => {
      const key = route.split(":")[0]!
      const id = key.slice(driver.length + 1)
      return { id, key, name: id, maker, levels: ["medium"], favorite: false }
    }),
  })
  writeFileSync(join(home, "models.json"), JSON.stringify({ v: 1, servers: [
    { id: "listed", at: now, ok: true, more: 0, providers: [
      provider("opencode", "DeepSeek", m.flash, saved), provider("antigravity", "Google", m.neon),
    ] },
  ] }))
  const store = await import("../../src/store.ts")
  const { dispatchTask } = await import("../../src/quests.ts")
  const server = store.save("server", { id: "listed", on: true, ssh: null })
  store.show("server", { ...server, load: { online: true, at: now, cores: 8, freeGb: 12, totalGb: 16, diskGb: 100, load1: 0 } })
  const card = { id: "measure", name: "Measure", for: "Measure timings", model: m.neon, examples: [] }
  const p: Project = {
    id: "synthetic", name: "Bryta", branch: "main", url: "", rule: "any", servers: [], push: "ask",
    teach: [card], fallback: "auto", allowed: { party: [m.neon, m.flash] },
    models: { party: saved, leader: m.opus, god: m.opus, helper: m.opus, judge: m.flash },
  }
  const q: Quest = { id: "q", n: 1, project: p.id, title: "Duração", goal: "Rótulos", state: "working", round: 1, at: now }
  const task = { title: "Duração", brief: "Corrija o rótulo de segundos em C#.", files: ["src/Duration.cs"] }
  type Part = Parameters<typeof dispatchTask>[1]
  function route(changes: Partial<Part> = {}, quest = q) {
    const result = dispatchTask(p, { ...task, ...changes }, quest)
    assert("model" in result, JSON.stringify(result))
    return result
  }

  // Keep the before check on the existing dispatch API, before loading the new helper.
  const first = route()
  assert.equal(first.model, saved)
  assert.equal(first.modelSource, "automatic")
  assert.equal(first.rule, undefined)
  assert.equal(first.stands, undefined)
  console.log(task.brief, first.model)
  for (const brief of ["Ajustar o rótulo.", "Substitua o sufixo.", "Adicione um teste.", "Teste a duração.", "Fix the suffix."])
    assert.equal(route({ brief }).model, saved, brief)
  assert.equal(route({ brief: "Correção do rótulo", files: ["src/label.ts"] }).model, saved)
  assert.equal(route({ role: "scout", files: [], brief: "Pesquise as chamadas do formatador." }).model, saved)
  assert.equal(route({ role: "scout", brief: "Identifique os chamadores." }).model, saved)
  assert.equal(route({ done_means: "O Angel verificará as capturas de tela." }).model, saved)
  assert.equal(route({ prove: [{ picture: "Foto do resultado" }] }).model, saved)
  const marked = route({ rule: card })
  assert.equal(marked.model, m.neon)
  assert.equal(marked.rule?.id, card.id)

  const { flashMediaCompatible, flashWork } = await import("../../src/flash-work.ts")
  for (const changes of [
    { files: [] }, { files: ["../Duration.cs"] }, { files: ["src/Auth.cs"] }, { files: ["src/icon.png"] },
    { files: ["A.cs", "B.cs", "C.cs", "D.cs", "E.cs"] }, { brief: "Faça o necessário." },
    { role: "repair" }, { role: "scout", files: [], brief: "Pesquise e edite o arquivo." },
    { brief: "Atualize todos os arquivos." }, { brief: "Ajuste o projeto inteiro." },
    { brief: "Corrija a autenticação." }, { done_means: "Verifique permissões e segurança." },
    { brief: "Altere a arquitetura." }, { brief: "Update the whole project." },
  ] satisfies Partial<Part>[]) {
    assert.equal(flashWork({ ...task, ...changes }, q), false, JSON.stringify(changes))
    assert.equal(route(changes).model, m.neon, JSON.stringify(changes))
  }
  assert(flashMediaCompatible({ role: "repair", brief: "Reescreva a arquitetura." }, q))
  for (const why of ["Inspecione a imagem.", "Confira as capturas de tela.", "Ouça o áudio.", "Veja o vídeo.", "Inspect screenshots.", "input_image"]) {
    assert(!flashMediaCompatible({ ...task, why }, q), why)
    assert.equal(route({ why }).model, m.neon, why)
  }
  const attached = { ...q, media: ["photo"] }
  assert(!flashMediaCompatible(task, attached))
  assert.equal(route({}, attached).model, m.neon)
} finally {
  rmSync(home, { recursive: true, force: true })
}
