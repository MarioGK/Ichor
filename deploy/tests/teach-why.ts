/**
 * Static rendering and unit checks for Teach components:
 * - src/web/teach/why.tsx: ruleWords and TaskRule
 * - src/web/teach/try.tsx: TeachTry and TryView (every state + screen-reader live region)
 * - src/web/teach/link.tsx: TeachLink (owner only)
 * - HTML escaping and dark-only / touch-target checks
 */
import { readFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { createElement } from "react"
import { renderToStaticMarkup } from "react-dom/server"
import { label, type Pickable } from "../../src/model-words.ts"
import type { Project, RuleMark, Stands, TeachPart, TeachTry as TeachTryDoc } from "../../src/types.ts"
import { TeachLink } from "../../src/web/teach/link.tsx"
import { SAMPLE_WISHES, TeachTry, TryView } from "../../src/web/teach/try.tsx"
import { ruleWords, TaskRule, type TaskRuleProps } from "../../src/web/teach/why.tsx"

const REPO = resolve(import.meta.dir, "../..")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

need(typeof window === "undefined", "Test must prove server rendering without window")

const NOW = Date.parse("2026-12-25T16:00:00.000Z")

const CATALOG: readonly Pickable[] = [
  {
    key: "antigravity/gemini-4-neon",
    name: "Gemini Neon",
    maker: "Google",
    levels: ["low", "medium", "high"],
    level: "high",
    servers: [{ id: "gamma", can: true }],
  },
  {
    key: "codex/gpt-6.3-astra",
    name: "GPT-6.3 Astra",
    maker: "OpenAI",
    levels: ["low", "medium", "high"],
    level: "high",
    servers: [{ id: "delta", can: true }],
  },
  {
    key: "claudeAgent/claude-opus-5-6",
    name: "Claude Opus 5.6",
    maker: "Anthropic",
    levels: ["low", "medium", "high"],
    level: "high",
    servers: [{ id: "gamma", can: true }],
  },
  {
    key: "claudeAgent/claude-sonnet-5-6",
    name: "Claude Sonnet 5.6",
    maker: "Anthropic",
    levels: ["low", "medium", "high"],
    level: "medium",
    servers: [{ id: "gamma", can: true }],
  },
  {
    key: "openrouter/deepseek-v3",
    name: "DeepSeek V3",
    maker: "DeepSeek",
    levels: [],
    servers: [{ id: "gamma", can: true }],
  },
]

const nameOf = (model: string) => label(model, CATALOG)

// --- 1. Static source & CSS audit ---
{
  const files = [
    "src/web/teach/why.tsx",
    "src/web/teach/try.tsx",
    "src/web/teach/link.tsx",
    "src/web/teach/try.css",
  ]
  const LIGHT = /prefers-color-scheme:\s*light|data-theme=["']?light|color-scheme:\s*light|content="dark light"/
  for (const rel of files) {
    const src = readFileSync(join(REPO, rel), "utf8")
    need(!src.includes("dangerouslySetInnerHTML"), `${rel} must not use dangerouslySetInnerHTML`)
    need(!/\binnerHTML\b|\bDOMParser\b/.test(src), `${rel} must not inject raw HTML`)
    need(!/\bT3 Code\b/i.test(src), `${rel} must not mention T3 Code`)
    need(!LIGHT.test(src), `${rel} must stay dark-only`)
  }
  const css = readFileSync(join(REPO, "src/web/teach/try.css"), "utf8")
  const sentence = css.match(/\.teach-why\s*\{([^}]*)\}/)?.[1] ?? ""
  need(sentence.includes("overflow-wrap: anywhere") && sentence.includes("line-height: 1.42"), "Task reasons must wrap at normal line spacing")
  const links = [...css.matchAll(/\.teach-why-change\s*\{([^}]*)\}/g)]
  const link = links[0]?.[1] ?? ""
  need(links.length === 1 && link.includes("display: flex") && link.includes("min-height: 44px"),
    "Change must start a separate 44px row without an inline phone override")
  need(link.includes("max-width: 100%") && !link.includes("nowrap"), "Change must fit the task width")
  need(css.includes(".teach-link") && css.includes("min-height: 44px"), "try.css must give .teach-link >= 44px height")
  const tokens = readFileSync(join(REPO, "src/web/design/tokens.css"), "utf8")
  need(/\.teach-try-input\s*\{[^}]*font-size:\s*var\(--size-4\)/.test(css) && /--size-4:\s*16px;/.test(tokens), "try.css must keep input >= 16px for iOS")
}

// --- 2. ruleWords: every case ---
{
  // Empty / pre-change task
  need(ruleWords({}, nameOf) === "", "No rule, no stands, no model must return empty string")
  need(ruleWords({ model: "   " }, nameOf) === "", "Blank model with no rule/stands must return empty string")

  // Try it knows that no rule fits
  need(
    ruleWords({ model: "openrouter/deepseek-v3" }, nameOf) === "No rule fits, so the usual model does it.",
    "Try it must explain a model without a matching rule",
  )

  // Rule alone
  const uiRule: RuleMark = { id: "r-ui", name: "Astra", for: "UI and pages" }
  need(
    ruleWords({ rule: uiRule, model: "codex/gpt-6.3-astra:high" }, nameOf) === "Your rule: Astra for UI and pages",
    "Rule alone wording must match",
  )

  // Cut `for` at first full stop
  const stopRule: RuleMark = { id: "r-stop", name: "Astra", for: "UI and pages. Keep it clean and dark." }
  const stopOut = ruleWords({ rule: stopRule, model: "codex/gpt-6.3-astra:high" }, nameOf)
  need(stopOut === "Your rule: Astra for UI and pages", `First full stop cut wrong: ${stopOut}`)
  need(!stopOut.includes("Keep it clean"), "Second sentence after full stop must be cut")

  // Cut `for` after 80 characters
  const longFor = "benchmarks and profiling work across all database queries and index builders with detailed latency comparisons"
  const longOut = ruleWords({ rule: { id: "r-long", name: "Gemini Neon", for: longFor }, model: "antigravity/gemini-4-neon:high" }, nameOf)
  const longCut = longOut.replace(/^Your rule: Gemini Neon for /, "")
  need(longCut.length <= 80 && longCut.endsWith("…"), `Expected <= 80 chars ending in ellipsis, got (${longCut.length}): ${longCut}`)
  need(!longOut.includes("latency comparisons"), "Tail past 80 characters must be cut")

  // Stands: limit (with rule)
  const benchRule: RuleMark = { id: "r-bench", name: "Gemini Neon", for: "benchmarks" }
  const limitStand: Stands = { for: "Gemini Neon", why: "limit" }
  need(
    ruleWords({ rule: benchRule, stands: limitStand, model: "claudeAgent/claude-opus-5-6:high" }, nameOf)
      === "Gemini Neon is at its limit, so Claude Opus 5.6, high does it. Your rule: Gemini Neon for benchmarks",
    "Stands limit wording must match",
  )

  // Stands: limit with model spec in stands.for
  need(
    ruleWords({ stands: { for: "antigravity/gemini-4-neon:high", why: "limit" }, model: "claudeAgent/claude-opus-5-6:high" }, nameOf)
      === "Gemini Neon, high is at its limit, so Claude Opus 5.6, high does it.",
    "Stands limit with model spec must resolve via name()",
  )

  // Stands: allow (with rule)
  const allowStand: Stands = { for: "Astra", why: "allow" }
  need(
    ruleWords({ rule: uiRule, stands: allowStand, model: "claudeAgent/claude-opus-5-6:medium" }, nameOf)
      === "Astra is not allowed yet, so Claude Opus 5.6, medium does it. Your rule: Astra for UI and pages",
    "Stands allow wording must match",
  )

  // Stands: server (with rule)
  const mediaRule: RuleMark = { id: "r-media", name: "Claude Sonnet", for: "media encoding" }
  const serverStand: Stands = { for: "Claude Sonnet", why: "server" }
  need(
    ruleWords({ rule: mediaRule, stands: serverStand, model: "openrouter/deepseek-v3" }, nameOf)
      === "No server can run Claude Sonnet now, so DeepSeek V3 does it. Your rule: Claude Sonnet for media encoding",
    "Stands server wording must match",
  )
}

// --- 3. TaskRule SSR: every case + owner vs member + HTML safety ---
{
  const baseTask: TaskRuleProps["t"] = {
    role: "builder",
    model: "codex/gpt-6.3-astra:high",
    rule: { id: "r-ui", name: "Astra", for: "UI pages. Extra text." },
  }

  // Owner sees rule line + Change link
  const ownerHtml = renderToStaticMarkup(createElement(TaskRule, { t: baseTask, owner: true }))
  need(ownerHtml.includes('class="teach-why"'), `TaskRule must have class teach-why: ${ownerHtml}`)
  need(ownerHtml.includes("Your rule: Astra for UI pages"), `TaskRule missing rule text: ${ownerHtml}`)
  need(!ownerHtml.includes("Extra text"), `TaskRule must cut at first full stop: ${ownerHtml}`)
  need(ownerHtml.includes('href="#settings/teach"') && ownerHtml.includes(">Change</a>"), `Owner must see Change link: ${ownerHtml}`)

  const projects: [TaskRuleProps["project"], string][] = [
    [{ id: "forge" }, "#settings/teach"],
    [{ id: "forge", teach: [] }, "#w/forge/setup/teach"],
    [{ id: "city", teach: [{ id: "r-ui", name: "Astra", for: "UI pages", model: baseTask.model, examples: [] }] }, "#w/city/setup/teach"],
  ]
  for (const [project, href] of projects) {
    const html = renderToStaticMarkup(createElement(TaskRule, { t: baseTask, project, owner: true }))
    need(html.includes(`UI pages</span><a class="teach-why-change" href="${href}">Change</a>`),
      `Change must follow the complete reason and open ${href}: ${html}`)
    const member = renderToStaticMarkup(createElement(TaskRule, { t: baseTask, project, owner: false }))
    need(member.includes("Your rule: Astra for UI pages"), `Member must still see rule text: ${member}`)
    need(!member.includes("<a ") && !member.includes("Change"), `Member must not see Change: ${member}`)
  }

  const run = { server: "gamma", thread: "th-1", link: "", model: "claudeAgent/claude-opus-5-6:high", started: NOW - 10_000 }
  const model = "antigravity/gemini-4-neon:high"
  const silent: TaskRuleProps["t"][] = [
    {},
    { role: "builder", model },
    { run },
    { model, run },
    { ...baseTask, role: "repair", stands: { for: "Astra", why: "limit" } },
  ]
  for (const t of silent) {
    const html = renderToStaticMarkup(createElement(TaskRule, { t, owner: true }))
    need(html === "", `No explanation or link without evidence or for repairs: ${JSON.stringify(t)} got ${html}`)
  }

  const replacements: [Stands["why"], string][] = [
    ["limit", "Gemini Neon is at its limit"],
    ["allow", "Gemini Neon is not allowed yet"],
    ["server", "No server can run Gemini Neon now"],
  ]
  for (const [why, reason] of replacements) {
    const t = { model, run, stands: { for: "Gemini Neon", why } }
    const sentence = `${reason}, so Claude Opus 5.6, high does it.`
    const alone = renderToStaticMarkup(createElement(TaskRule, { t, owner: true }))
    need(alone.includes(`>${sentence}</span>`) && alone.includes(">Change</a>"),
      `Replacement alone must explain the run model and offer Change: ${alone}`)
    const rule = { id: "r-bench", name: "Gemini Neon", for: "benchmarks" }
    const combined = renderToStaticMarkup(createElement(TaskRule, { t: { ...t, rule }, owner: false }))
    need(combined.includes(`>${sentence} Your rule: Gemini Neon for benchmarks</span>`) && !combined.includes("<a "),
      `Member must see both reasons without a link: ${combined}`)
  }

  // HTML signs in TaskRule are escaped safely
  const xssTask: TaskRuleProps["t"] = {
    role: "builder",
    model: "claudeAgent/claude-opus-5-6:medium",
    rule: { id: "r-xss", name: "<script>alert(1)</script>", for: "UI & <img src=x onerror=alert(1)>" },
    stands: { for: "<b>Astra</b>", why: "allow" },
  }
  const xssHtml = renderToStaticMarkup(createElement(TaskRule, { t: xssTask, owner: true }))
  need(!xssHtml.includes("<script>") && !xssHtml.includes("<img") && !xssHtml.includes("<b>"), `TaskRule must escape HTML: ${xssHtml}`)
  need(xssHtml.includes("&lt;script&gt;alert(1)&lt;/script&gt;") && xssHtml.includes("&lt;b&gt;Astra&lt;/b&gt;"), `TaskRule must preserve escaped text: ${xssHtml}`)
}

// --- 4. TeachLink SSR: owner vs member ---
{
  const globalOwner = renderToStaticMarkup(createElement(TeachLink, { owner: true }))
  need(
    globalOwner.includes('class="teach-link"')
      && globalOwner.includes('href="#settings/teach"')
      && globalOwner.includes("Teach when to use which"),
    `Global TeachLink wrong: ${globalOwner}`,
  )

  const godOwner = renderToStaticMarkup(createElement(TeachLink, { project: "w-forge", owner: true }))
  need(
    godOwner.includes('class="teach-link"')
      && godOwner.includes('href="#w/w-forge/setup/teach"')
      && godOwner.includes("Teach when to use which"),
    `Workspace TeachLink wrong: ${godOwner}`,
  )

  need(renderToStaticMarkup(createElement(TeachLink, { owner: false })) === "", "Member must get no global TeachLink")
  need(renderToStaticMarkup(createElement(TeachLink, { project: "w-forge", owner: false })) === "", "Member must get no workspace TeachLink")
}

// --- 5. TeachTry & TryView SSR: form + every state + HTML safety ---
{
  const sampleProject: Project = {
    id: "w-forge",
    name: "Forge",
    url: "https://github.com/acme/forge",
    branch: "main",
    rule: "any",
    servers: [],
    push: "ask",
    models: {
      god: "antigravity/gemini-4-neon:high",
      leader: "claudeAgent/claude-opus-5-6:high",
      party: "claudeAgent/claude-opus-5-6:medium",
      judge: "claudeAgent/claude-opus-5-6:high",
      helper: "claudeAgent/claude-haiku-5-5:low",
    },
  }

  // TeachTry renders cleanly without window (both with and without p)
  for (const props of [{}, { p: sampleProject }] as const) {
    const html = renderToStaticMarkup(createElement(TeachTry, props))
    need(html.includes("A made-up wish"), `TeachTry missing placeholder/label: ${html}`)
    need(html.includes("Try it"), `TeachTry missing Try it button: ${html}`)
    for (const w of SAMPLE_WISHES) {
      need(html.includes(w), `TeachTry missing sample wish "${w}"`)
    }
  }

  // State: asking (< 5 min)
  const askingTry: TeachTryDoc = {
    id: "try-1",
    project: "w-forge",
    wish: "Make the start page nicer",
    at: NOW - 27_000,
    state: "asking",
    by: "claudeAgent/claude-opus-5-6:high",
  }
  const askingHtml = renderToStaticMarkup(createElement(TryView, { t: askingTry, name: nameOf, now: NOW }))
  need(askingHtml.includes('aria-live="polite"'), "TryView must announce politely to screen readers")
  need(askingHtml.includes("Claude Opus 5.6, high is thinking. This takes about a minute."), `Asking text wrong: ${askingHtml}`)
  need(askingHtml.includes("27 s"), `Asking must show elapsed seconds: ${askingHtml}`)
  need(!askingHtml.includes("That took too long"), "Fresh asking must not show timeout text")

  // State: asking (> 5 min stale)
  const staleTry: TeachTryDoc = { ...askingTry, id: "try-stale", at: NOW - 305_000 }
  const staleHtml = renderToStaticMarkup(createElement(TryView, { t: staleTry, name: nameOf, now: NOW }))
  need(staleHtml.includes("That took too long. Try again."), `Stale asking text wrong: ${staleHtml}`)
  need(staleHtml.includes(">Try again<"), `Stale asking must show Try again button: ${staleHtml}`)
  need(!staleHtml.includes("is thinking"), "Stale asking must not say is thinking")

  // State: failed
  const failedTry: TeachTryDoc = {
    id: "try-fail",
    project: "w-forge",
    wish: "Make the start page nicer",
    at: NOW - 40_000,
    state: "failed",
    why: "No server answered in time.",
  }
  const failedHtml = renderToStaticMarkup(createElement(TryView, { t: failedTry, name: nameOf, now: NOW }))
  need(failedHtml.includes("No server answered in time."), `Failed reason missing: ${failedHtml}`)
  need(failedHtml.includes("Try again"), `Failed state must offer Try again: ${failedHtml}`)

  // State: done (all rule & fallback variations)
  const parts: TeachPart[] = [
    {
      what: "Redesign the hero section for phones and desktop",
      model: "codex/gpt-6.3-astra:high",
      rule: { id: "r-ui", name: "Astra", for: "UI and layout. Keep it dark." },
    },
    {
      what: "Benchmark the search index before and after",
      model: "claudeAgent/claude-opus-5-6:high",
      rule: { id: "r-bench", name: "Gemini Neon", for: "benchmarks" },
      stands: { for: "Gemini Neon", why: "limit" },
    },
    {
      what: "Compress the intro video for mobile bandwidth",
      model: "openrouter/deepseek-v3",
      rule: { id: "r-media", name: "Claude Sonnet", for: "media encoding" },
      stands: { for: "Claude Sonnet", why: "allow" },
    },
    {
      what: "Generate thumbnails on the worker",
      model: "openrouter/deepseek-v3",
      rule: { id: "r-media", name: "Claude Sonnet", for: "media encoding" },
      stands: { for: "Claude Sonnet", why: "server" },
    },
    {
      what: "Tidy up the readme wording",
      model: "openrouter/deepseek-v3",
    },
  ]
  const doneTry: TeachTryDoc = {
    id: "try-done",
    project: "w-forge",
    wish: "Make the start page nicer and faster",
    at: NOW - 52_000,
    state: "done",
    by: "claudeAgent/claude-opus-5-6:high",
    parts,
  }
  const doneHtml = renderToStaticMarkup(createElement(TryView, { t: doneTry, name: nameOf, now: NOW }))
  need(doneHtml.includes('aria-live="polite"'), "Done TryView must keep polite live region")
  need(doneHtml.includes("Make the start page nicer and faster"), "Done TryView must show the wish")
  need(doneHtml.includes("Redesign the hero section for phones and desktop"), "Done TryView must show part what")
  need(doneHtml.includes("GPT-6.3 Astra, high"), "Done TryView must show formatted model name")
  need(doneHtml.includes("Your rule: Astra for UI and layout"), "Done TryView must show ruleWords")
  need(doneHtml.includes("Gemini Neon is at its limit, so Claude Opus 5.6, high does it. Your rule: Gemini Neon for benchmarks"), "Done TryView must show limit fallback")
  need(doneHtml.includes("Claude Sonnet is not allowed yet, so DeepSeek V3 does it. Your rule: Claude Sonnet for media encoding"), "Done TryView must show allow fallback")
  need(doneHtml.includes("No server can run Claude Sonnet now, so DeepSeek V3 does it. Your rule: Claude Sonnet for media encoding"), "Done TryView must show server fallback")
  need(doneHtml.includes('<p class="teach-try-why">No rule fits, so the usual model does it.</p>'), "Done TryView must show no-rule fallback")
  need(doneHtml.includes("Asked Claude Opus 5.6, high. Nothing was built."), `Done TryView footer wrong: ${doneHtml}`)

  // HTML signs in TryView are escaped safely (done + failed)
  const xssDone: TeachTryDoc = {
    id: "try-xss",
    project: "w-forge",
    wish: "<script>alert('wish')</script> & \"quotes\"",
    at: NOW - 10_000,
    state: "done",
    by: "claudeAgent/claude-opus-5-6:high",
    parts: [
      {
        what: "<img src=x onerror=alert(1)>",
        model: "codex/gpt-6.3-astra:high",
        rule: { id: "r-x", name: "<svg onload=1>", for: "UI & <b>style</b>" },
        stands: { for: "<iframe src=x>", why: "limit" },
      },
    ],
  }
  const xssDoneHtml = renderToStaticMarkup(createElement(TryView, { t: xssDone, name: nameOf, now: NOW }))
  need(
    !xssDoneHtml.includes("<script>")
      && !xssDoneHtml.includes("<img")
      && !xssDoneHtml.includes("<svg")
      && !xssDoneHtml.includes("<iframe"),
    `TryView done must escape HTML: ${xssDoneHtml}`,
  )
  need(
    xssDoneHtml.includes("&lt;script&gt;alert(")
      && xssDoneHtml.includes("&amp;")
      && xssDoneHtml.includes("&quot;quotes&quot;"),
    `TryView must preserve escaped wish text: ${xssDoneHtml}`,
  )

  const xssFailed: TeachTryDoc = {
    id: "try-xss-fail",
    project: "w-forge",
    wish: "Test",
    at: NOW - 10_000,
    state: "failed",
    why: "<script>boom()</script>",
  }
  const xssFailedHtml = renderToStaticMarkup(createElement(TryView, { t: xssFailed, name: nameOf, now: NOW }))
  need(!xssFailedHtml.includes("<script>") && xssFailedHtml.includes("&lt;script&gt;boom()&lt;/script&gt;"), "TryView failed must escape HTML")
}

console.log("All teach-why static rendering and wording checks passed.")
