/**
 * Regression & real-browser proof for God question options, visual HTML-to-PNG previews,
 * image attachments in Chat & Inbox, and live Working stage labels.
 *
 * Usage: bun deploy/tests/god-options-visuals.ts [--require-browser]
 */
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import type { Media, Message, Project, RunTurn, User } from "../../src/types.ts"

const requireBrowser = process.argv.includes("--require-browser")
const shotsDir = process.env.ICHOR_VISUALS_SHOTS ?? join(process.env.HOME!, "ichor/shots/god-options-visuals")

const home = mkdtempSync(join(tmpdir(), "ichor-god-options-visuals-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
delete process.env.ICHOR_OWNER

try {
  const { openStore, save, get, all } = await import("../../src/store.ts")
  const { applyStep, wish } = await import("../../src/god/apply.ts").then(async m => ({
    applyStep: m.applyStep,
    wish: (await import("../../src/god/notes.ts")).wish,
  }))
  const { godChoices, quickAnswers, MAX_PUSH_ANSWER_LABEL } = await import("../../src/quick-answer.ts")
  const { normalizeOptions, questionLayout } = await import("../../src/question-options.ts")
  const { resolveGodVisuals, sanitizeRenderHtml, findLocalChrome } = await import("../../src/god/visuals.ts")
  const { view } = await import("../../src/shared.ts")
  const { testOwnerSession } = await import("../owner-fixture.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { live } = await import("../../src/auth.ts")
  const { Message: ChatMessage } = await import("../../src/web/game/chat.tsx")
  const { GodQuestionView, replyToGod } = await import("../../src/web/game/god-question.tsx")
  const { QuestionOptions } = await import("../../src/web/game/question-options.tsx")
  const { Working } = await import("../../src/web/game/chat/status-lines.tsx")

  await openStore()
  const owner = testOwnerSession()
  const sessions = privateTable<Record<string, unknown>>("sessions")
  save("user", { id: "member-1", name: "Member", email: "m@example.invalid", role: "guest", at: 1 })
  sessions.set("m-sess", { hash: "m-sess", user: "member-1", email: "m@example.invalid", via: "ts", until: Date.now() + 600_000 })
  const memberSession = live("m-sess")!

  const project: Project = save("project", {
    id: "atelier",
    name: "Atelier",
    url: "https://example.invalid/atelier.git",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    members: ["member-1"],
    models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
  })
  const ownerUser: User = { id: owner.id, name: "Owner", email: "o@example.invalid", role: "owner", at: 1 }

  // 1. Root cause regression: ordinary UI question with phrasing like "Would you like...",
  //    "live status", "clear header", "remove sidebar", "dropdown", and labels > 30 chars.
  const uiQuestion = "Would you like one of these 4 live UI layouts for the header? Pick your favorite."
  const fourOptions = [
    { label: "Compact header with live status bar", detail: "Shows clear status and keeps room for chat", sample: "<strong>Atelier</strong> · [Live] 2 running" },
    { label: "Remove left rail for focused mobile view", detail: "Drops the side rail so content gets full width", sample: "<strong>Focus view</strong><br>Dropdown menu at top" },
    { label: "Split preview with inline confirm controls", detail: "Side-by-side layout with a11y keyboard cues", sample: "<strong>Chat</strong> | <em>Live preview</em>" },
    { label: "Card deck with hidden details toggle", detail: "Keeps owner metadata folded until tapped", sample: "<strong>Cards</strong> · #123456 accent" },
  ]
  const parsedFromAnswersAndOptions = godChoices(uiQuestion, {
    answers: fourOptions.map(o => o.label),
    options: fourOptions,
  })
  assert.equal(parsedFromAnswersAndOptions.answers?.length, 4, "All 4 UI option labels > 30 chars must survive")
  assert.equal(parsedFromAnswersAndOptions.options?.length, 4, "All 4 option details/samples must survive ordinary UI wording")
  assert.equal(questionLayout(parsedFromAnswersAndOptions.options!), "gallery", "All 4 samples with [brackets] and UI words pick gallery layout")

  // Model omitting `answers` and putting all 4 choices in `options` only:
  const parsedFromOptionsOnly = godChoices(uiQuestion, { options: fourOptions })
  assert.deepEqual(parsedFromOptionsOnly.answers, fourOptions.map(o => o.label), "Options-only God response must populate answers")
  assert.equal(parsedFromOptionsOnly.options?.length, 4)

  // Model putting option objects directly inside `answers`:
  const parsedFromObjectAnswers = godChoices(uiQuestion, { answers: fourOptions })
  assert.deepEqual(parsedFromObjectAnswers.answers, fourOptions.map(o => o.label), "Object entries inside answers must be accepted")
  assert.equal(parsedFromObjectAnswers.options?.length, 4)

  // OS push notification buttons still stay capped at 30 chars while in-app keeps up to 100 chars.
  assert.deepEqual(
    quickAnswers(["Compact header with live status bar", "Short option"], MAX_PUSH_ANSWER_LABEL),
    ["Short option"],
    "Push notification labels stay capped at 30 chars",
  )

  // Protected decisions stay strictly protected.
  for (const sensitive of ["Approve the release?", "Delete these files?", "Spend $10?", "Grant access to Sam?"]) {
    const guarded = godChoices(sensitive, { answers: fourOptions.map(o => o.label), options: fourOptions, multi: true })
    assert.equal(guarded.answers?.length, 2, `Protected prompt "${sensitive}" stays capped at 2 plain answers`)
    assert.equal(guarded.options, undefined, `Protected prompt "${sensitive}" strips rich options`)
    assert.equal(guarded.multi, undefined, `Protected prompt "${sensitive}" disables multi-select`)
  }

  // 2. Chat Message renders interactive GodQuestion inline for global owner even for 2-choice questions.
  const twoChoiceMsg: Message = {
    id: "ask-two",
    project: project.id,
    from: "god",
    asks: true,
    at: Date.now(),
    text: "Which layout density do you prefer?",
    answers: ["Compact", "Roomy"],
  }
  const chatTwoHtml = renderToStaticMarkup(createElement(ChatMessage, {
    m: twoChoiceMsg,
    users: [ownerUser],
    projects: [project],
    quests: [],
    media: [],
    meId: ownerUser.id,
    needsAnswer: true,
    connected: true,
  }))
  assert.ok(chatTwoHtml.includes('data-question="god:ask-two"'), "Global owner must see inline GodQuestion card for 2-choice questions")
  assert.ok(chatTwoHtml.includes('data-option-btn="Compact"') && chatTwoHtml.includes('data-option-btn="Roomy"'))

  // 3. Working indicator surfaces honest live stage labels from run.turn.
  const runBase = { server: "beta", thread: "t1", link: "", model: "antigravity/gemini-4-neon:high", started: Date.now() - 12_000 }
  const turnCases: [RunTurn, string][] = [
    [{ notes: ["n1"], started: 1, reads: 1, saveRetries: 0, done: {}, refused: [], follow: { kind: "read", targets: ["docs/ui.md"], last: false } }, "reading workspace files"],
    [{ notes: ["n1"], started: 1, reads: 0, saveRetries: 0, done: {}, refused: [], toolAsks: 1 }, "formatting options"],
    [{ notes: ["n1"], started: 1, reads: 0, saveRetries: 0, done: {}, refused: [], follow: { kind: "near", what: ["Q1"] } }, "checking existing quests"],
  ]
  for (const [turn, expected] of turnCases) {
    const html = renderToStaticMarkup(createElement(Working, {
      thinking: [{ project: { ...project, reading: ["n1"] }, run: { ...runBase, turn } }],
    }))
    assert.ok(html.includes(expected), `Working must show "${expected}", got: ${html}`)
  }

  // 4. HTML sanitization + real offline HTML-to-PNG visual rendering via resolveGodVisuals().
  const sanitized = sanitizeRenderHtml('<div onclick="evil()" style="background:url(https://evil.invalid/x)"><script>alert(1)</script><img src="https://evil.invalid/p.png"><p>Safe card</p></div>')
  assert.ok(!sanitized.includes("<script") && !sanitized.includes("onclick") && !sanitized.includes("evil.invalid") && sanitized.includes("Safe card"))

  const hasChrome = !!findLocalChrome()
  if (requireBrowser) assert.ok(hasChrome, "Chromium is required for --require-browser")

  let renderedMediaIds: string[] = []
  let renderedOptionImages = new Map<string, string>()
  if (hasChrome) {
    const answerWithVisuals = {
      reply: uiQuestion,
      asks: true,
      answers: fourOptions.map(o => o.label),
      images: [{
        html: `<div style="border:1px solid #3a3444;background:#16141c;border-radius:8px;padding:16px"><h2 style="margin:0 0 8px;color:#ffcf84">Header Overview</h2><p style="margin:0;color:#c9c0b2">Four dark-mode proposals for phone and desktop.</p></div>`,
        what: "Header overview",
        width: 560,
        height: 180,
      }],
      options: fourOptions.map((o, idx) => ({
        ...o,
        render: `<div style="border:1px solid #3a3444;background:#16141c;border-radius:8px;padding:14px"><div style="font-size:11px;color:#ffcf84;text-transform:uppercase;margin-bottom:6px">Option ${idx + 1}</div><div style="font-weight:700;font-size:15px;margin-bottom:6px">${o.label}</div><div style="color:#b8b0a3;font-size:13px">${o.detail}</div></div>`,
      })),
      notes: [{ id: "123456", became: "answer" }],
    }
    const visuals = await resolveGodVisuals(project, runBase, answerWithVisuals, { private: false })
    renderedMediaIds = visuals.mediaIds
    renderedOptionImages = visuals.optionImages
    assert.equal(visuals.mediaIds.length, 1, "Standalone HTML visual must render and persist as 1 PNG media doc")
    assert.equal(visuals.optionImages.size, 4, "All 4 option HTML previews must render and persist as PNG media docs")
    for (const id of [...visuals.mediaIds, ...visuals.optionImages.values()]) {
      const m = get("media", id)
      assert.ok(m && m.type === "image/png" && m.size > 200, `Stored visual ${id} must be a valid PNG`)
    }

    // Apply the God turn with resolved visuals and verify stored Message + member visibility + private isolation.
    const input = wish(project, { text: "Show me 4 UI options with previews", by: owner.id })
    const turnAnswer = { ...answerWithVisuals, notes: [{ id: input.id.slice(-6), became: "answer" }] }
    const step = applyStep(project, [input], turnAnswer, runBase, true, Date.now(), visuals)
    assert.equal(step.left.length, 0)
    const saved = get("message", `reply-${input.id}-${runBase.started}`)
    assert.ok(saved && saved.asks && saved.answers?.length === 4 && saved.options?.length === 4 && saved.media?.length === 1)
    assert.equal(questionLayout(saved.options!), "gallery")
    assert.ok(saved.options!.every(o => !!o.image && visuals.optionImages.get(o.label) === o.image))

    // Member sees non-private workspace visuals, but never private (ownerOnly) option visuals.
    const memberSeen = view(memberSession, "message", saved) as Message | undefined
    assert.ok(memberSeen?.options?.every(o => !!o.image), "Member sees workspace-visible option images")
    const privateVisuals = await resolveGodVisuals(project, runBase, {
      options: [{ label: "Secret draft", render: "<div>Private</div>" }],
    }, { private: true })
    const privImgId = privateVisuals.optionImages.get("Secret draft")
    assert.ok(privImgId && get("media", privImgId)?.ownerOnly === true, "Private visuals must be marked ownerOnly")
    const leaked = view(memberSession, "message", {
      ...saved,
      id: "leak-check",
      answers: ["Secret draft", "Public"],
      options: [{ label: "Secret draft", image: privImgId }, { label: "Public", detail: "OK" }],
    }) as Message | undefined
    assert.equal(leaked?.options?.[0]?.image, undefined, "ownerOnly option images must never reach members")

    // QuestionOptions & GodQuestionView SSR check for image gallery + inline note.media.
    const galleryHtml = renderToStaticMarkup(createElement(QuestionOptions, {
      options: saved.options!,
      multi: false,
      selected: [],
      recommended: saved.options![0]!.label,
      disabled: false,
      onPick: () => {},
    }))
    assert.ok(galleryHtml.includes('data-layout="gallery"') && galleryHtml.includes('data-visual="image"'))
    assert.equal((galleryHtml.match(/class="gqopt-preview"/g) ?? []).length, 4, "Each option renders a separate Inspect preview button")
    assert.equal((galleryHtml.match(/data-option-btn="/g) ?? []).length, 4, "Each option renders its selection button")

    const mediaDocs = all("media") as Media[]
    const inboxHtml = renderToStaticMarkup(createElement(GodQuestionView, {
      note: saved,
      connected: true,
      person: ownerUser.id,
      projects: [project],
      quests: [],
      media: mediaDocs,
      reply: replyToGod,
    }))
    assert.ok(inboxHtml.includes('class="gask-media"') && inboxHtml.includes(`/media/${saved.media![0]}`), "GodQuestionView renders reply images inline in Chat & Inbox")
    console.log(`Unit + offline Chromium PNG rendering passed (${renderedMediaIds.length} reply image, ${renderedOptionImages.size} option previews).`)
  } else {
    console.log("Unit checks passed (local Chromium absent; skipped PNG render check).")
  }

  // 5. Real browser check at 360px, 390px (touch), and 1440px (desktop).
  if (hasChrome) {
    const { startIchor } = await import("../page.ts")
    const { ChromiumBrowser, findChromium } = await import("../phone.ts")
    const { withPhoneLifecycle } = await import("../phone-lifecycle.ts")
    const { project: seedProject } = await import("../made-up.ts")
    const bin = findChromium()
    assert.ok(bin, "Chromium binary required for browser check")

    const visualLabels = fourOptions.map(o => o.label)
    const renderedDocs = [...renderedMediaIds, ...renderedOptionImages.values()]
      .map(id => get("media", id)!)
      .filter(Boolean)
    const mediaBlobs = new Map<string, Uint8Array>()
    for (const m of renderedDocs) {
      mediaBlobs.set(m.id, new Uint8Array(await Bun.file(join(home, "media", m.id)).bytes()))
    }

    const now = Date.now()
    const seedMsg: Message = {
      id: "visual-4-opt",
      project: seedProject.id,
      from: "god",
      asks: true,
      at: now - 10_000,
      text: uiQuestion + "\nRecommended: " + visualLabels[0],
      answers: visualLabels,
      media: renderedMediaIds,
      options: normalizeOptions(
        fourOptions.map(o => ({ ...o, image: renderedOptionImages.get(o.label) })),
        visualLabels,
      ),
    }
    const seedTwoMsg: Message = {
      id: "two-opt",
      project: seedProject.id,
      from: "god",
      asks: true,
      at: now - 20_000,
      text: "Which sidebar mode should we keep?",
      answers: ["Compact rail", "Full labels"],
    }

    mkdirSync(shotsDir, { recursive: true })
    await withPhoneLifecycle(async life => {
      const app = await startIchor({
        docs: [
          {
            kind: "project",
            doc: {
              ...seedProject,
              reading: ["working-note"],
              god: {
                server: "beta",
                thread: "live-1",
                link: "",
                model: "antigravity/gemini-4-neon:high",
                started: now - 15_000,
                turn: {
                  notes: ["working-note"],
                  started: now - 15_000,
                  reads: 1,
                  saveRetries: 0,
                  done: {},
                  refused: [],
                  follow: { kind: "read", targets: ["docs/ui.md"], last: false },
                },
              },
            },
          },
          { kind: "user", doc: { id: "owner", role: "owner", name: "Owner", email: "owner@example.com", at: 1 } },
          { kind: "message", doc: { id: "working-note", project: seedProject.id, from: "you", by: "owner", text: "Show me 4 UI options with rendered previews", note: "done", became: { kind: "answer", replyId: seedMsg.id }, at: now - 30_000 } },
          { kind: "message", doc: seedTwoMsg },
          { kind: "message", doc: seedMsg },
          ...renderedDocs.map(m => ({ kind: "media", doc: { ...m, project: seedProject.id } })),
        ],
        media: [...mediaBlobs.entries()].map(([id, bytes]) => ({ id, bytes })),
        sessions: [{ token: "visuals-test", user: "owner", email: "owner@example.com" }],
      })
      const browser = await ChromiumBrowser.launch(bin, app.tmp, life)
      try {
        const page = await browser.newPage()
        for (const [width, height] of [[360, 740], [390, 844], [1440, 900]] as const) {
          await page.setViewport(width, height, "dark", false, width < 600)
          await page.setCookie("ichor", "visuals-test", app.url)
          await page.navigate(`${app.url}/?v=${width}#w/${seedProject.id}/chat`)
          await page.waitFor(`!!document.querySelector('[data-question="god:visual-4-opt"] [data-visual="image"]')`, `visual gallery at ${width}`, 12_000)
          await Bun.sleep(250)

          const check = await page.eval<{ overflow: boolean; imgsLoaded: number; optCount: number; twoCard: boolean; workingText: string }>(`(() => {
            const card = document.querySelector('[data-question="god:visual-4-opt"]')
            const two = document.querySelector('[data-question="god:two-opt"]')
            const imgs = [...card.querySelectorAll('.gqopt-img')]
            const btns = [...card.querySelectorAll('[data-option-btn]')]
            for (const b of btns) {
              const r = b.getBoundingClientRect()
              if (r.height < 43.9 || r.right > innerWidth + 1 || r.left < -1) {
                throw Error('Option tap target clipped at ' + innerWidth + ': ' + JSON.stringify(r))
              }
            }
            const previews = [...card.querySelectorAll('.gqopt-preview')]
            for (const p of previews) {
              const r = p.getBoundingClientRect()
              if (r.height < 43.9 || r.right > innerWidth + 1 || r.left < -1) {
                throw Error('Preview button clipped at ' + innerWidth + ': ' + JSON.stringify(r))
              }
            }
            const working = document.querySelector('.gchat-working')?.textContent ?? ''
            return {
              overflow: document.documentElement.scrollWidth > innerWidth + 1,
              imgsLoaded: imgs.filter(img => img.complete && img.naturalWidth > 0).length,
              optCount: btns.length,
              twoCard: !!two && two.querySelectorAll('[data-option-btn]').length === 2,
              workingText: working,
            }
          })()`)
          assert.equal(check.overflow, false, `No horizontal overflow at ${width}px`)
          assert.equal(check.imgsLoaded, 4, `All 4 rendered option PNGs must load at ${width}px`)
          assert.equal(check.optCount, 4, `All 4 option buttons must render at ${width}px`)
          assert.equal(check.twoCard, true, `2-choice GodQuestion card must render inline at ${width}px`)
          assert.ok(check.workingText.includes("reading workspace files"), `Live working stage must show at ${width}px: ${check.workingText}`)

          await page.eval(`document.querySelector('[data-question="god:visual-4-opt"]').scrollIntoView({block:'start',behavior:'instant'})`)
          await Bun.sleep(150)
          writeFileSync(join(shotsDir, `chat-${width}.png`), await page.screenshot!())

          // Tapping Inspect opens the fullscreen viewer without submitting an answer.
          await page.eval(`document.querySelector('[data-question="god:visual-4-opt"] .gqopt-preview').click()`)
          await page.waitFor(`!!document.querySelector('dialog[open] img, .pic-view img, .viewer img')`, `fullscreen viewer at ${width}`, 5_000)
          assert.equal(app.ts.docs<Message>("message").filter(m => m.re?.message === seedMsg.id).length, 0, "Inspecting option preview must not submit an answer")
          await page.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))`)
          await Bun.sleep(150)

          // Verify Inbox renders the exact same 4-option visual gallery + reply image cleanly too.
          await page.navigate(`${app.url}/?ib=${width}#inbox`)
          await page.waitFor(`!!document.querySelector('[data-question="god:visual-4-opt"] [data-visual="image"]')`, `inbox visual gallery at ${width}`, 12_000)
          await Bun.sleep(200)
          const inboxOk = await page.eval<boolean>(`(() => {
            const card = document.querySelector('[data-question="god:visual-4-opt"]')
            const imgs = [...card.querySelectorAll('.gqopt-img')]
            const replyImg = card.querySelector('.gask-media img')
            return document.documentElement.scrollWidth <= innerWidth + 1
              && imgs.length === 4 && imgs.every(i => i.complete && i.naturalWidth > 0)
              && !!replyImg && replyImg.complete && replyImg.naturalWidth > 0
          })()`)
          assert.ok(inboxOk, `Inbox must render all 4 option previews + reply image without overflow at ${width}px`)
          writeFileSync(join(shotsDir, `inbox-${width}.png`), await page.screenshot!())
        }

        // Finally, tap an option at 390px and verify the exact label is sent as a reply.
        await page.setViewport(390, 844, "dark", false, true)
        await page.navigate(`${app.url}/?pick=1#w/${seedProject.id}/chat`)
        await page.waitFor(`!!document.querySelector('[data-question="god:visual-4-opt"] [data-option-btn]')`, "pickable option", 12_000)
        await page.eval(`document.querySelectorAll('[data-question="god:visual-4-opt"] [data-option-btn]')[1].click()`)
        for (let end = Date.now() + 8_000; Date.now() < end; ) {
          if (app.ts.docs<Message>("message").some(m => m.from === "you" && m.re?.message === seedMsg.id)) break
          await Bun.sleep(50)
        }
        const reply = app.ts.docs<Message>("message").find(m => m.from === "you" && m.re?.message === seedMsg.id)
        assert.equal(reply?.text, visualLabels[1], "Picking option 2 must deliver its exact label")
        console.log(`Browser proof passed at 360px, 390px, and 1440px. Screenshots saved to ${shotsDir}`)
      } finally {
        await browser.close()
        await app.close()
      }
    })
  }
} finally {
  rmSync(home, { recursive: true, force: true })
}
