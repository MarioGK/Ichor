/**
 * Focused rendering checks for EtaLineView / EtaRevisionLine copy,
 * bound labels, singular/plural earlier/later wording, reason suppression,
 * conditional start clarity, and non-live accessible markup.
 */
import assert from "node:assert/strict"
import { renderToStaticMarkup } from "react-dom/server"
import type { QuestEta } from "../../src/status.ts"
import type { EtaRevision } from "../../src/status/eta-revision.ts"
import { EtaLineView, EtaRevisionLine, formatEtaDelta, formatEtaRevisionText } from "../../src/web/now.tsx"

function decode(html: string): string {
  return html
    .replaceAll("&amp;", "&")
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&#x27;", "'")
}

function innerText(html: string, className: string): string | undefined {
  const re = new RegExp(`<p class="${className}"[^>]*>([\\s\\S]*?)</p>`)
  const m = html.match(re)
  if (!m) return undefined
  return decode(m[1]!.replace(/<span[^>]*aria-hidden="true"[^>]*>[\s\S]*?<\/span>/g, "").replace(/<[^>]+>/g, ""))
}

function baseEta(overrides: Partial<QuestEta> = {}): QuestEta {
  return {
    known: true,
    middle: 41 * 60_000,
    low: 25 * 60_000,
    high: 55 * 60_000,
    text: "Live in about 41 min, at most 55 min",
    stepText: "Build: about 15 min more, at most 25 min",
    short: "about 41 min",
    presentation: {
      quest: "q-128",
      middleMin: 41,
      upperMin: 55,
      start: "shown",
      target: "live",
      version: "eta-2:normal",
    },
    ...overrides,
  }
}

function checkNoLiveRegion(html: string, label: string) {
  assert.equal(/aria-live\s*=/.test(html), false, `${label}: must not set aria-live`)
}

// 1. Delta formatting: singular and plural, earlier and later, hours.
assert.equal(formatEtaDelta(1), "1 minute later")
assert.equal(formatEtaDelta(-1), "1 minute earlier")
assert.equal(formatEtaDelta(12), "12 minutes later")
assert.equal(formatEtaDelta(-12), "12 minutes earlier")
assert.equal(formatEtaDelta(60), "1 hour later")
assert.equal(formatEtaDelta(-61), "1 hour 1 minute earlier")
assert.equal(formatEtaDelta(120), "2 hours later")
assert.equal(formatEtaDelta(75), "1 hour 15 minutes later")

// 2. Revision text formatting: matching bound labels and optional bare reason.
assert.equal(
  formatEtaRevisionText({
    bound: "middleMin",
    previousMin: 10,
    currentMin: 41,
    deltaMin: 31,
    reason: "the Angel requested a fix",
  }),
  "Was about 10 min, now about 41 min (31 minutes later because the Angel requested a fix).",
)
assert.equal(
  formatEtaRevisionText({
    bound: "upperMin",
    previousMin: 20,
    currentMin: 32,
    deltaMin: 12,
  }),
  "Was at most 20 min, now at most 32 min (12 minutes later).",
)
assert.equal(
  formatEtaRevisionText({
    bound: "middleMin",
    previousMin: 60,
    currentMin: 75,
    deltaMin: 15,
    reason: "   ",
  }),
  "Was about 1 h, now about 1 h 15 (15 minutes later).",
)

// 3. Supported retry delay: both labeled values, exact wording, single reason (no duplicate .eta-line-longer).
{
  const est = baseEta({ longer: "Takes longer: the Angel requested a fix" })
  const rev: EtaRevision = {
    bound: "middleMin",
    previousMin: 10,
    currentMin: 41,
    deltaMin: 31,
    reason: "the Angel requested a fix",
  }
  const html = renderToStaticMarkup(<EtaLineView eta={est} revision={rev} large />)
  checkNoLiveRegion(html, "supported retry")
  assert.equal(innerText(html, "eta-line-main"), est.text, "main estimate text must remain unchanged")
  assert.equal(innerText(html, "eta-line-step"), est.stepText, "step text must remain intact")
  assert.equal(
    innerText(html, "eta-line-revision"),
    "Was about 10 min, now about 41 min (31 minutes later because the Angel requested a fix).",
  )
  assert.equal(html.includes('class="eta-line-longer"'), false, "must not duplicate Q126 longer explanation")
  assert.equal((html.match(/the Angel requested a fix/g) ?? []).length, 1, "reason must appear exactly once")
  assert.equal(html.includes('data-direction="later"'), true)
  assert.equal(html.includes('data-reason="true"'), true)
  assert.equal(html.includes('class="eta-line-mark" aria-hidden="true"'), true)
}

// 4. Unexplained revision: no "because", no "!" mark, and stale standalone .eta-line-longer suppressed.
{
  const est = baseEta({ longer: "Takes longer: the Angel requested a fix" })
  const rev: EtaRevision = {
    bound: "upperMin",
    previousMin: 20,
    currentMin: 32,
    deltaMin: 12,
  }
  const html = renderToStaticMarkup(<EtaLineView eta={est} revision={rev} />)
  checkNoLiveRegion(html, "unexplained revision")
  assert.equal(innerText(html, "eta-line-main"), est.text)
  assert.equal(
    innerText(html, "eta-line-revision"),
    "Was at most 20 min, now at most 32 min (12 minutes later).",
  )
  assert.equal(html.includes("because"), false, "unexplained revision must not say because")
  assert.equal(html.includes("the Angel requested a fix"), false, "stale standalone reason must be suppressed")
  assert.equal(html.includes('class="eta-line-longer"'), false)
  assert.equal(html.includes('class="eta-line-mark"'), false)
}

// 5. Singular earlier & later wording, with conditional starts and Live / Done targets preserved.
{
  const goEst = baseEta({
    text: "Done in about 14 min after your Go",
    presentation: {
      quest: "q-128",
      middleMin: 14,
      start: "go",
      target: "done",
      version: "eta-2:normal",
    },
  })
  const earlierRev: EtaRevision = {
    bound: "middleMin",
    previousMin: 15,
    currentMin: 14,
    deltaMin: -1,
  }
  const html = renderToStaticMarkup(<EtaLineView eta={goEst} revision={earlierRev} />)
  checkNoLiveRegion(html, "singular earlier")
  assert.equal(innerText(html, "eta-line-main"), "Done in about 14 min after your Go")
  assert.equal(innerText(html, "eta-line-revision"), "Was about 15 min, now about 14 min (1 minute earlier).")
  assert.equal(html.includes('data-direction="earlier"'), true)
  assert.equal(html.includes('class="eta-line-mark"'), false)
}

{
  const decideEst = baseEta({
    atMostOnly: true,
    text: "Live in at most 21 min after you decide",
    presentation: {
      quest: "q-128",
      upperMin: 21,
      start: "decision",
      target: "live",
      version: "eta-2:normal",
    },
  })
  const laterOne: EtaRevision = {
    bound: "upperMin",
    previousMin: 20,
    currentMin: 21,
    deltaMin: 1,
  }
  const html = renderToStaticMarkup(<EtaLineView eta={decideEst} revision={laterOne} />)
  checkNoLiveRegion(html, "singular later")
  assert.equal(innerText(html, "eta-line-main"), "Live in at most 21 min after you decide")
  assert.equal(innerText(html, "eta-line-revision"), "Was at most 20 min, now at most 21 min (1 minute later).")
}

// 6. No comparison (undefined) and zero delta preserve existing proven Q126 longer explanation.
{
  const est = baseEta({ longer: "Takes longer: a check failed" })
  const noRevHtml = renderToStaticMarkup(<EtaLineView eta={est} />)
  checkNoLiveRegion(noRevHtml, "no revision")
  assert.equal(innerText(noRevHtml, "eta-line-revision"), undefined)
  assert.equal(innerText(noRevHtml, "eta-line-longer"), "Takes longer: a check failed")
  assert.equal(noRevHtml.includes('class="eta-line-mark" aria-hidden="true"'), true)

  const zeroHtml = renderToStaticMarkup(
    <EtaLineView eta={est} revision={{ bound: "middleMin", previousMin: 41, currentMin: 41, deltaMin: 0 }} />,
  )
  checkNoLiveRegion(zeroHtml, "zero delta")
  assert.equal(innerText(zeroHtml, "eta-line-revision"), undefined)
  assert.equal(innerText(zeroHtml, "eta-line-longer"), "Takes longer: a check failed")
}

// 7. Standalone EtaRevisionLine ignores zero delta.
assert.equal(
  renderToStaticMarkup(<EtaRevisionLine revision={{ bound: "middleMin", previousMin: 20, currentMin: 20, deltaMin: 0 }} />),
  "",
)

// A replay can explain the clock change, but cannot supply the owner’s missing display.
{
  const est = baseEta({ revision: { fromAt: 0, toAt: 12 * 60_000, reason: "a check failed" } })
  const replay = renderToStaticMarkup(<EtaLineView eta={est} />)
  assert.match(innerText(replay, "eta-line-revision")!, /\(\+12 min\) because a check failed\./)
  const first = renderToStaticMarkup(<EtaLineView eta={est} tracking />)
  assert.equal(innerText(first, "eta-line-revision"), undefined)
  const revised = renderToStaticMarkup(
    <EtaLineView eta={est} tracking revision={{ bound: "middleMin", previousMin: 42, currentMin: 41, deltaMin: -1 }} />,
  )
  assert.equal(innerText(revised, "eta-line-revision"), "Was about 42 min, now about 41 min (1 minute earlier).")
  assert.equal(revised.includes("a check failed"), false)
}

console.log("eta-revision-copy: ok")
