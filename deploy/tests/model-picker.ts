/**
 * Live browser test for the rebuilt model picker (quest 45).
 * Runs against a real seeded Ichor server over headless Chromium (deploy/page-kit.ts).
 * Optional `--shots` saves 6 PNGs under $HOME/ichor/shots/.
 */
import { writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { findChromium, startIchor, withPage, type Page } from "../page-kit.ts"

const HOUR = 3_600_000
const HEAD_WAIT = 25_000
const LONG_MODEL_NAME = "SupercalifragilisticexpialidociousExperimentalReasoningModelPreviewMax"

const LEVEL_INLINE: Record<string, string> = {
  none: "no extra thinking",
  low: "low",
  medium: "medium",
  high: "high",
  xhigh: "very high",
  max: "most",
  ultra: "ultra",
}

const MAKER_HEADS = new Set(["Anthropic", "Google", "OpenAI", "OpenCode", "Acme", "Unavailable"])

let passed = 0
function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
  passed++
}

need(LONG_MODEL_NAME.length === 70, `Seed bug: LONG_MODEL_NAME must be 70 letters, got ${LONG_MODEL_NAME.length}`)

const chromeBin = findChromium()
if (!chromeBin) {
  need(process.env.ICHOR_BROWSER !== "1", "ICHOR_BROWSER=1 asks for the browser step, but no Chromium was found.")
  console.log("Chromium not installed; browser step skipped.")
  process.exit(0)
}

const writeShots = process.argv.includes("--shots")
const shotsDir = join(process.env.HOME || homedir(), "ichor", "shots")
const saveShot = async (page: Page, name: string) => {
  if (!writeShots) return
  await page.shot(join(shotsDir, name))
}

const panelSel = ".mp-sheet, .mp-popover"

function rowByNameExpr(name: string): string {
  return `[...document.querySelectorAll(${JSON.stringify(`${panelSel}`)})].flatMap(p => [...p.querySelectorAll(".mp-row")]).find(r => r.querySelector(".mp-name")?.textContent?.trim() === ${JSON.stringify(name)})`
}

async function elementCenter(page: Page, findExpr: string, label: string): Promise<[number, number]> {
  return await page.waitFor<[number, number]>(`(() => {
    const el = (${findExpr});
    if (!el) return null;
    let r = el.getBoundingClientRect();
    const clip = el.closest(".mp-body, [role='listbox']")?.getBoundingClientRect();
    const outOfView = r.top < 0 || r.bottom > window.innerHeight || r.left < 0 || r.right > window.innerWidth
      || (clip && (r.top < clip.top || r.bottom > clip.bottom || r.left < clip.left || r.right > clip.right));
    if (outOfView) {
      el.scrollIntoView({ block: "center", inline: "nearest" });
      r = el.getBoundingClientRect();
    }
    if (r.width <= 0 || r.height <= 0) return null;
    return [r.left + r.width / 2, r.top + r.height / 2];
  })()`, { label })
}

async function tapEl(page: Page, findExpr: string, label: string) {
  const pt = await elementCenter(page, findExpr, label)
  await page.tap(pt)
}

async function clickEl(page: Page, findExpr: string, label: string) {
  const [x, y] = await elementCenter(page, findExpr, label)
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, button: "none", buttons: 0 })
  await page.cdp("Input.dispatchMouseEvent", { type: "mousePressed", x, y, button: "left", buttons: 1, clickCount: 1 })
  await Bun.sleep(15)
  await page.cdp("Input.dispatchMouseEvent", { type: "mouseReleased", x, y, button: "left", buttons: 0, clickCount: 1 })
}

async function waitFrames(page: Page) {
  await page.eval(`new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)))`)
}

async function assertNoT3Code(page: Page, where: string) {
  const found = await page.eval<boolean>(`/t3\\s*code/i.test(document.body.innerText)`)
  need(!found, `Check 12 (${where}): page must never show "T3 Code" while the picker is open`)
}

async function checkSheetTouchGeometry(
  page: Page,
  label: string,
  expectedName?: string,
  requireInactiveUnpressedStar = false,
) {
  const res = await page.eval<{
    smallBtns: string[]
    smallRows: string[]
    smallInputs: string[]
    hiddenStars: string[]
    inactiveUnpressedStars: number
    sheetOverflow: number
    pageOverflow: number
    hasExpected: boolean
    expectedOverflow: number
  }>(`(() => {
    const sheet = document.querySelector(".mp-sheet");
    if (!sheet) throw new Error("Expected .mp-sheet to be open");
    const sheetRect = sheet.getBoundingClientRect();
    const isVis = (el) => {
      const cs = getComputedStyle(el);
      if (cs.display === "none" || cs.visibility === "hidden") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const smallBtns = [...sheet.querySelectorAll("button")].filter(isVis).flatMap(b => {
      const h = b.getBoundingClientRect().height;
      return h < 43.9 ? [\`\${b.className || b.tagName}(\${(b.getAttribute("aria-label") || b.textContent || "").trim()}): \${h.toFixed(1)}px\`] : [];
    });
    const smallRows = [...sheet.querySelectorAll(".mp-row")].filter(isVis).flatMap(row => {
      const h = row.getBoundingClientRect().height;
      const name = row.querySelector(".mp-name")?.textContent?.trim() || "";
      return h < 55.9 ? [\`\${name}: \${h.toFixed(1)}px\`] : [];
    });
    const smallInputs = [...sheet.querySelectorAll("input, textarea")].filter(isVis).flatMap(inp => {
      const fs = parseFloat(getComputedStyle(inp).fontSize);
      return fs < 16 ? [\`\${inp.className || inp.tagName}: \${fs}px\`] : [];
    });
    const unpressedInactive = [...sheet.querySelectorAll('.mp-row:not([data-active]) .mp-star:not([aria-pressed="true"])')];
    const hiddenStars = unpressedInactive.flatMap(star => {
      const cs = getComputedStyle(star);
      const name = star.closest(".mp-row")?.querySelector(".mp-name")?.textContent?.trim() || "";
      return cs.opacity !== "1" || cs.pointerEvents !== "auto"
        ? [\`\${name}: opacity=\${cs.opacity}, pointer-events=\${cs.pointerEvents}\`]
        : [];
    });
    const want = ${JSON.stringify(expectedName ?? "")};
    const wantRow = want
      ? [...sheet.querySelectorAll(".mp-row")].find(r => r.querySelector(".mp-name")?.textContent?.trim() === want)
      : null;
    return {
      smallBtns,
      smallRows,
      smallInputs,
      hiddenStars,
      inactiveUnpressedStars: unpressedInactive.length,
      sheetOverflow: Math.max(sheet.scrollWidth - sheet.clientWidth, sheet.scrollWidth - window.innerWidth),
      pageOverflow: document.documentElement.scrollWidth - window.innerWidth,
      hasExpected: !want || Boolean(wantRow),
      expectedOverflow: wantRow ? Math.round(wantRow.getBoundingClientRect().right - sheetRect.right) : 0,
    };
  })()`)

  need(res.hasExpected, `Check 9 (${label}): expected model "${expectedName}" to be visible in sheet`)
  need(res.smallBtns.length === 0, `Check 9 (${label}): visible buttons in sheet must be >= 44px high, found ${JSON.stringify(res.smallBtns)}`)
  need(res.smallRows.length === 0, `Check 9 (${label}): visible rows in sheet must be >= 56px high, found ${JSON.stringify(res.smallRows)}`)
  need(res.smallInputs.length === 0, `Check 9 (${label}): text fields in sheet must be >= 16px, found ${JSON.stringify(res.smallInputs)}`)
  need(
    !requireInactiveUnpressedStar || res.inactiveUnpressedStars >= 1,
    `Check 9 (${label}): expected at least one unpressed star on an inactive row`,
  )
  need(
    res.hiddenStars.length === 0,
    `Check 9 (${label}): unpressed stars on inactive rows must have opacity 1 and pointer-events auto on touch, found ${JSON.stringify(res.hiddenStars)}`,
  )
  need(res.sheetOverflow <= 1, `Check 9 (${label}): sheet must not scroll sideways (overflow=${res.sheetOverflow}px)`)
  need(res.pageOverflow <= 1, `Check 9 (${label}): page must not scroll sideways (overflow=${res.pageOverflow}px)`)
  need(res.expectedOverflow <= 1, `Check 9 (${label}): 70-letter model row overflowed sheet by ${res.expectedOverflow}px`)
}

function seedDocs(now: number): Array<{ kind: string; id: string; doc: Record<string, unknown> }> {
  const docs: Array<{ kind: string; id: string; doc: Record<string, unknown> }> = [
    { kind: "server", id: "gamma", doc: { id: "gamma", ssh: null, on: true } },
    { kind: "server", id: "delta", doc: { id: "delta", ssh: "delta", on: true } },
    { kind: "server", id: "epsilon", doc: { id: "epsilon", ssh: "epsilon", on: true } },
    {
      kind: "settings",
      id: "main",
      doc: {
        id: "main",
        rent: { on: false, most: 0, day_usd: 0, month_usd: 0, cpu: 2, memory_gb: 4, disk_gb: 40, idle_min: 30, delete_days: 7 },
        limits: [{ model: "claudeAgent/claude-sonnet-5-6:high", until: now + 2 * HOUR }],
      },
    },
    {
      kind: "project",
      id: "w-forge",
      doc: {
        id: "w-forge",
        name: "Forge",
        url: "https://github.com/acme/forge",
        branch: "main",
        rule: "any",
        servers: [],
        push: "ask",
        models: {
          god: "claudeAgent/claude-opus-5-6:medium",
          leader: "claudeAgent/claude-opus-5-6:high",
          party: "claudeAgent/claude-opus-5-6:medium",
          judge: "claudeAgent/claude-opus-5-6:high",
          helper: "claudeAgent/claude-haiku-5-5:low",
        },
        allowed: {
          party: ["claudeAgent/claude-opus-5-6:medium", "claudeAgent/claude-haiku-5-5:low"],
        },
        routing: "",
        fallback: "ask",
      },
    },
    {
      kind: "message",
      id: "000000000000000000000001",
      doc: {
        id: "000000000000000000000001",
        project: "w-forge",
        from: "god",
        text: "Ready when you are.",
        at: now - 500_000,
      },
    },
    {
      kind: "quest",
      id: "q-wants",
      doc: {
        id: "q-wants",
        n: 30,
        project: "w-forge",
        title: "Build search index for notes",
        goal: "Search notes quickly without blocking typing.",
        state: "working",
        round: 1,
        why: "claudeAgent/claude-opus-5-6:medium reached its limit.",
        plan: { summary: "Index notes incrementally.", tests: ["Search check"], risks: [], assumed: [] },
        wants: {
          tier: "party",
          model: "claudeAgent/claude-opus-5-6:medium",
          models: [
            { model: "claudeAgent/claude-opus-5-6:medium", until: now + 2 * HOUR },
            { model: "claudeAgent/claude-sonnet-5-6:medium", until: now + 3 * HOUR },
            { model: "antigravity/gemini-4-neon:high" },
          ],
        },
        at: now - 200_000,
      },
    },
  ]

  // History for Gemini Neon (11 tasks, 9 first-try) so "Details for Gemini Neon" shows real workspace stats.
  for (let i = 1; i <= 11; i++) {
    const qid = `q-n-${i}`
    const t0 = now - (30 - i) * 600_000
    const events = i <= 9
      ? [{ at: t0, what: "begun", n: 1, model: "antigravity/gemini-4-neon:high" }, { at: t0 + 4 * 60_000, what: "done", n: 1 }]
      : [
          { at: t0, what: "begun", n: 1, model: "antigravity/gemini-4-neon:high" },
          { at: t0 + 2 * 60_000, what: "again", n: 1, cause: "fault", why: "failed" },
          { at: t0 + 2 * 60_000, what: "begun", n: 1, model: "antigravity/gemini-4-neon:high" },
          { at: t0 + 5 * 60_000, what: "done", n: 1 },
        ]
    docs.push(
      {
        kind: "quest",
        id: qid,
        doc: { id: qid, n: i, project: "w-forge", title: `Neon task ${i}`, goal: "g", state: "delivered", round: 1, at: t0, ended: t0 + 5 * 60_000, events },
      },
      {
        kind: "task",
        id: `t-n-${i}`,
        doc: { id: `t-n-${i}`, quest: qid, n: 1, title: "Build", brief: "b", role: "builder", after: [], state: "done", tries: i <= 9 ? 1 : 2 },
      },
    )
  }

  return docs
}

function seedModelsCache(now: number) {
  return {
    v: 1,
    servers: [
      {
        id: "gamma",
        at: now - 120_000,
        ok: true,
        more: 4,
        goodAt: now - 120_000,
        providers: [
          {
            id: "claudeAgent",
            driver: "claudeAgent",
            canRun: true,
            more: 0,
            models: [
              { id: "claude-opus-5-6", key: "claudeAgent/claude-opus-5-6", name: "Claude Opus 5.6", maker: "Anthropic", optionId: "effort", levels: ["low", "medium", "high", "max"], level: "medium", favorite: true },
              { id: "claude-sonnet-5-6", key: "claudeAgent/claude-sonnet-5-6", name: "Claude Sonnet 5.6", maker: "Anthropic", optionId: "effort", levels: ["low", "medium", "high", "max"], level: "medium", favorite: false },
              { id: "claude-haiku-5-5", key: "claudeAgent/claude-haiku-5-5", name: "Claude Haiku 5.5", maker: "Anthropic", optionId: "effort", levels: ["low", "medium", "high", "max"], level: "low", favorite: false },
            ],
          },
          {
            id: "antigravity",
            driver: "antigravity",
            canRun: true,
            more: 0,
            models: [
              { id: "gemini-4-neon", key: "antigravity/gemini-4-neon", name: "Gemini Neon", maker: "Google", optionId: "thought_level", levels: ["low", "medium", "high", "xhigh"], level: "high", favorite: true },
              { id: "gemini-helium", key: "antigravity/gemini-helium", name: "Gemini Helium", maker: "Google", optionId: "thought_level", levels: ["low", "medium", "high", "xhigh"], level: "medium", favorite: false },
            ],
          },
          {
            id: "opencode",
            driver: "opencode",
            canRun: true,
            more: 4,
            models: [
              { id: "plain-helper", key: "opencode/plain-helper", name: "Plain Helper", maker: "OpenCode", levels: [], favorite: false },
              { id: "long-model-name", key: "opencode/long-model-name", name: LONG_MODEL_NAME, maker: "OpenCode", optionId: "variant", levels: ["low", "high"], level: "high", favorite: false },
            ],
          },
          {
            id: "broken",
            driver: "broken",
            canRun: false,
            why: "Not signed in",
            more: 0,
            models: [
              { id: "unsigned-model", key: "broken/unsigned-model", name: "Unsigned Model", maker: "Acme", levels: ["low", "high"], favorite: false },
            ],
          },
        ],
      },
      {
        id: "delta",
        at: now - 120_000,
        ok: true,
        more: 0,
        goodAt: now - 120_000,
        providers: [
          {
            id: "claudeAgent",
            driver: "claudeAgent",
            canRun: true,
            more: 0,
            models: [
              { id: "claude-opus-5-6", key: "claudeAgent/claude-opus-5-6", name: "Claude Opus 5.6", maker: "Anthropic", optionId: "effort", levels: ["low", "medium", "high", "max"], level: "medium", favorite: true },
            ],
          },
          {
            id: "antigravity",
            driver: "antigravity",
            canRun: true,
            more: 0,
            models: [
              { id: "gemini-4-neon", key: "antigravity/gemini-4-neon", name: "Gemini Neon", maker: "Google", optionId: "thought_level", levels: ["low", "medium", "high", "xhigh"], level: "high", favorite: true },
            ],
          },
          {
            id: "codex",
            driver: "codex",
            canRun: true,
            more: 0,
            models: [
              { id: "gpt-6.3-astra", key: "codex/gpt-6.3-astra", name: "GPT-6.3 Astra", maker: "OpenAI", optionId: "reasoningEffort", levels: ["low", "medium", "high", "xhigh"], level: "high", favorite: false, until: now + 3 * HOUR },
            ],
          },
        ],
      },
      {
        id: "epsilon",
        at: now - 120_000,
        ok: false,
        more: 0,
        why: "Server did not answer",
        providers: [],
      },
    ],
  }
}

const now = Date.now()
const srv = await startIchor({
  docs: seedDocs(now),
  beforeStart(ichorHome) {
    writeFileSync(join(ichorHome, "models.json"), JSON.stringify(seedModelsCache(now)), { mode: 0o600 })
  },
})

try {
  await withPage({ viewport: "phone", theme: "dark" }, async page => {
    await srv.signIn(page, "w/w-forge/chat")
    await page.waitFor(
      `Boolean(document.querySelector(".mp-head-btn")?.textContent?.includes("Claude Opus 5.6"))`,
      { label: "Forge chat head shows Claude Opus 5.6", timeout: HEAD_WAIT },
    )

    // --- 1 & 2. TAPS (390x844 with touch) and ON OPENING ---
    let taps = 0
    const countedTap = async (findExpr: string, label: string) => {
      const pt = await elementCenter(page, findExpr, label)
      taps++
      await page.tap(pt)
    }

    // Tap 1: open picker from the chat head trigger.
    await countedTap(`document.querySelector(".mp-head-btn")`, "chat head trigger")
    await page.waitFor(`Boolean(document.querySelector(".mp-sheet"))`, { label: "phone sheet opened" })
    await Bun.sleep(220)
    await assertNoT3Code(page, "phone head open")

    // Check 2: present model in sight in first group with .mp-check, home pressed, search not focused on phone.
    const onOpen = await page.eval<{
      inFirstGroup: boolean
      hasCheck: boolean
      inSight: boolean
      homePressed: boolean
      searchFocused: boolean
    }>(`(() => {
      const sheet = document.querySelector(".mp-sheet");
      const sheetRect = sheet.getBoundingClientRect();
      const nodes = [...sheet.querySelectorAll(".mp-group-head, .mp-row")];
      let groupIdx = -1;
      let opusRow = null;
      let inFirstGroup = false;
      for (const n of nodes) {
        if (n.matches(".mp-group-head")) { groupIdx++; continue; }
        if (n.querySelector(".mp-name")?.textContent?.trim() === "Claude Opus 5.6") {
          opusRow = n;
          if (groupIdx <= 0) inFirstGroup = true;
          break;
        }
      }
      const listEl = sheet.querySelector('[role="listbox"]') || sheet.querySelector(".mp-body");
      const clipTop = Math.max(0, sheetRect.top, listEl ? listEl.getBoundingClientRect().top : 0);
      const clipBottom = Math.min(window.innerHeight, sheetRect.bottom, listEl ? listEl.getBoundingClientRect().bottom : window.innerHeight);
      const r = opusRow ? opusRow.getBoundingClientRect() : null;
      const inSight = Boolean(r && r.height > 0 && r.top >= clipTop - 1 && r.bottom <= clipBottom + 1);
      const homeBtn = sheet.querySelector(".mp-rail button.mp-rail-btn[data-rail='home']");
      return {
        inFirstGroup,
        hasCheck: Boolean(opusRow?.querySelector(".mp-check")),
        inSight,
        homePressed: homeBtn?.getAttribute("aria-pressed") === "true",
        searchFocused: document.activeElement === sheet.querySelector("input.mp-search"),
      };
    })()`)
    need(onOpen.inFirstGroup, "Check 2: present model (Claude Opus 5.6) must be in the first group on opening")
    need(onOpen.hasCheck, "Check 2: present model row must have .mp-check on opening")
    need(onOpen.inSight, "Check 2: present model must be in sight on opening")
    need(onOpen.homePressed, "Check 2: rail button [data-rail='home'] must be aria-pressed='true' on opening")
    need(!onOpen.searchFocused, "Check 2: search input must not have focus on opening on phone")

    await saveShot(page, "model-picker-phone-390.png")

    // Tap 2: tap the favourite Gemini Neon row -> head updates immediately in 2 taps while sheet stays open at levels.
    await countedTap(rowByNameExpr("Gemini Neon"), "favourite Gemini Neon row")
    await page.waitFor(
      `Boolean(document.querySelector(".mp-head-btn")?.textContent?.includes("Gemini Neon"))`,
      { label: "head updated to Gemini Neon in 2 taps", timeout: HEAD_WAIT },
    )
    need(taps === 2, `Check 1: expected exactly 2 taps to switch to favourite Gemini Neon, counted ${taps}`)
    console.log(`Taps to a favourite: ${taps} (before: 3)`)

    await page.waitFor(
      `Boolean(document.querySelector(".mp-sheet .mp-levels .mp-level-btn"))`,
      { label: "sheet stays open at levels after immediate pick" },
    )
    await saveShot(page, "model-picker-levels.png")

    // --- 3. MAKER RAIL & UNAVAILABLE MODEL ---
    await tapEl(page, `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='maker-Google']")`, "Google rail button")
    await page.waitFor(
      `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='maker-Google']")?.getAttribute("aria-pressed") === "true"`,
      { label: "Google rail pressed" },
    )
    const googleNames = await page.eval<string[]>(
      `[...document.querySelectorAll(".mp-sheet .mp-row .mp-name")].map(el => el.textContent.trim())`,
    )
    need(
      googleNames.length === 2 && googleNames.includes("Gemini Neon") && googleNames.includes("Gemini Helium"),
      `Check 3: Google maker rail must show only Google's models, saw ${JSON.stringify(googleNames)}`,
    )

    // Locate the unavailable model (under maker-Acme, unavailable rail, home, or search).
    let usedSearchForUnavail = false
    const unavailRail = await page.eval<string>(`(() => {
      if (${rowByNameExpr("Unsigned Model")}) return "here";
      if (document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='maker-Acme']")) return "maker-Acme";
      if (document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='unavailable']")) return "unavailable";
      return "home";
    })()`)
    if (unavailRail !== "here") {
      await tapEl(page, `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='${unavailRail}']")`, `${unavailRail} rail`)
      await page.waitFor(
        `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='${unavailRail}']")?.getAttribute("aria-pressed") === "true"`,
        { label: `${unavailRail} rail pressed` },
      )
    }
    const unavailVisible = await page.eval<boolean>(`Boolean(${rowByNameExpr("Unsigned Model")})`)
    if (!unavailVisible) {
      usedSearchForUnavail = true
      await tapEl(page, `document.querySelector(".mp-sheet input.mp-search")`, "search input for unavailable")
      await page.keys("unsigned")
      await page.waitFor(`Boolean(${rowByNameExpr("Unsigned Model")})`, { label: "Unsigned Model row visible" })
    }

    const unavailInfo = await page.eval<{ disabled: boolean; hasReason: boolean; headBefore: string; levelsBefore: string }>(`(() => {
      const row = ${rowByNameExpr("Unsigned Model")};
      return {
        disabled: row?.getAttribute("aria-disabled") === "true",
        hasReason: Boolean(row?.textContent?.includes("Not signed in")),
        headBefore: document.querySelector(".mp-head-btn")?.textContent || "",
        levelsBefore: document.querySelector(".mp-sheet .mp-levels")?.textContent || "",
      };
    })()`)
    need(unavailInfo.disabled, "Check 3: unavailable model row must have aria-disabled='true'")
    need(unavailInfo.hasReason, "Check 3: unavailable model row must show its reason ('Not signed in')")

    await tapEl(page, rowByNameExpr("Unsigned Model"), "unavailable Unsigned Model row")
    await Bun.sleep(150)
    const afterUnavailTap = await page.eval<{ open: boolean; headAfter: string; levelsAfter: string }>(`(() => ({
      open: Boolean(document.querySelector(".mp-sheet")),
      headAfter: document.querySelector(".mp-head-btn")?.textContent || "",
      levelsAfter: document.querySelector(".mp-sheet .mp-levels")?.textContent || "",
    }))()`)
    need(afterUnavailTap.open, "Check 3: tapping an unavailable model must not close the picker")
    need(afterUnavailTap.headAfter === unavailInfo.headBefore, `Check 3: tapping unavailable model changed head from "${unavailInfo.headBefore}" to "${afterUnavailTap.headAfter}"`)
    need(afterUnavailTap.levelsAfter === unavailInfo.levelsBefore, "Check 3: tapping unavailable model must not change .mp-levels")

    if (usedSearchForUnavail) {
      const hasClear = await page.eval<boolean>(`Boolean(document.querySelector(".mp-sheet .mp-clear"))`)
      if (hasClear) {
        await tapEl(page, `document.querySelector(".mp-sheet .mp-clear")`, "clear search")
      } else {
        for (let i = 0; i < 10; i++) await page.press("Backspace")
      }
      await page.waitFor(`document.querySelector(".mp-sheet input.mp-search")?.value === ""`, { label: "search cleared" })
    }

    // --- 4. SEARCH OVER ALL MAKERS, RAIL HIDES & RETURNS, NO HIT ---
    await tapEl(page, `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='maker-Google']")`, "Google rail before search")
    await page.waitFor(
      `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='maker-Google']")?.getAttribute("aria-pressed") === "true"`,
      { label: "Google rail pressed before search" },
    )
    await tapEl(page, `document.querySelector(".mp-sheet input.mp-search")`, "search input")
    await page.waitFor(`document.activeElement === document.querySelector(".mp-sheet input.mp-search")`, { label: "search focused" })
    await page.keys("astra")
    await page.waitFor(`Boolean(${rowByNameExpr("GPT-6.3 Astra")})`, { label: "search finds GPT-6.3 Astra across makers" })

    const railHidden = await page.eval<boolean>(`(() => {
      const rail = document.querySelector(".mp-sheet .mp-rail");
      if (!rail || rail.hidden) return true;
      const cs = getComputedStyle(rail);
      const r = rail.getBoundingClientRect();
      return cs.display === "none" || cs.visibility === "hidden" || r.width === 0 || r.height === 0;
    })()`)
    need(railHidden, "Check 4: .mp-rail must be gone while searching")

    await page.keys("zzz")
    await page.waitFor(`document.querySelectorAll(".mp-sheet .mp-row").length === 0`, { label: "no matching rows for astrazzz" })
    const noHitMsg = await page.eval<string>(`(() => {
      const sheet = document.querySelector(".mp-sheet");
      const status = sheet.querySelector('[role="status"], .mp-status, .mp-empty') || sheet.querySelector(".mp-body") || sheet;
      return status.textContent || "";
    })()`)
    need(
      /no\s+(?:models?|match|results?)|nothing\s+(?:matches|found)/i.test(noHitMsg),
      `Check 4: no-hit search must say so, saw "${noHitMsg.trim()}"`,
    )

    // Clear search and verify rail comes back.
    const hasClearBtn = await page.eval<boolean>(`(() => {
      const b = document.querySelector(".mp-sheet .mp-clear");
      return Boolean(b && b.getBoundingClientRect().width > 0);
    })()`)
    if (hasClearBtn) {
      await tapEl(page, `document.querySelector(".mp-sheet .mp-clear")`, "clear search button")
    } else {
      for (let i = 0; i < 10; i++) await page.press("Backspace")
    }
    await page.waitFor(
      `document.querySelector(".mp-sheet input.mp-search")?.value === "" && (() => {
        const r = document.querySelector(".mp-sheet .mp-rail");
        return Boolean(r && !r.hidden && getComputedStyle(r).display !== "none" && r.getBoundingClientRect().width > 0);
      })()`,
      { label: "rail comes back when search is cleared" },
    )

    // --- 5. STAR ADDS TO FIRST LIST & REMOVES AGAIN (+ Details button check) ---
    const inHomeFirstList = (name: string) => `(() => {
      const sheet = document.querySelector(".mp-sheet");
      const makers = new Set(${JSON.stringify([...MAKER_HEADS])});
      const nodes = [...sheet.querySelectorAll(".mp-group-head, .mp-row")];
      let pastFirstList = false;
      for (const n of nodes) {
        if (n.matches(".mp-group-head")) {
          if (makers.has(n.textContent.trim())) pastFirstList = true;
          continue;
        }
        if (!pastFirstList && n.querySelector(".mp-name")?.textContent?.trim() === ${JSON.stringify(name)}) return true;
      }
      return false;
    })()`

    await tapEl(page, `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='home']")`, "home rail")
    await page.waitFor(
      `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='home']")?.getAttribute("aria-pressed") === "true"`,
      { label: "home rail pressed" },
    )
    need(!(await page.eval<boolean>(inHomeFirstList("Gemini Helium"))), "Check 5: Gemini Helium must not start in the first list")

    await tapEl(page, `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='maker-Google']")`, "Google rail for starring")
    await page.waitFor(`Boolean(${rowByNameExpr("Gemini Helium")})`, { label: "Gemini Helium in Google maker" })
    await tapEl(page, `${rowByNameExpr("Gemini Helium")}?.querySelector(".mp-star")`, "star Gemini Helium")
    await page.waitFor(
      `${rowByNameExpr("Gemini Helium")}?.querySelector(".mp-star")?.getAttribute("aria-pressed") === "true"`,
      { label: "Gemini Helium starred" },
    )

    await tapEl(page, `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='home']")`, "home rail after starring")
    await page.waitFor(inHomeFirstList("Gemini Helium"), { label: "Gemini Helium appears in first list after starring" })

    await tapEl(page, `${rowByNameExpr("Gemini Helium")}?.querySelector(".mp-star")`, "unstar Gemini Helium from first list")
    await page.waitFor(`!(${inHomeFirstList("Gemini Helium")})`, { label: "Gemini Helium leaves first list after unstarring" })

    // Verify Details button ("Details for NAME") opens .mp-hist-box.
    await tapEl(page, `document.querySelector('.mp-sheet button.mp-hist-btn[aria-label="Details for Gemini Neon"]')`, "Details for Gemini Neon")
    await page.waitFor(
      `Boolean(document.querySelector(".mp-sheet .mp-hist-box")?.textContent?.trim())`,
      { label: "Details button opens .mp-hist-box" },
    )
    await tapEl(page, `document.querySelector('.mp-sheet button.mp-hist-btn[aria-label="Details for Gemini Neon"]')`, "close Details for Gemini Neon")
    await page.waitFor(`!document.querySelector(".mp-sheet .mp-hist-box")`, { label: ".mp-hist-box closed" })

    // --- 6. LEVELS ---
    await tapEl(page, rowByNameExpr("Claude Opus 5.6"), "Claude Opus 5.6 row")
    await page.waitFor(
      `Boolean(document.querySelector(".mp-head-btn")?.textContent?.includes("Claude Opus 5.6") && document.querySelector('.mp-sheet .mp-levels .mp-level-btn[data-level="max"]'))`,
      { label: "Opus levels shown", timeout: HEAD_WAIT },
    )
    const opusLevels = await page.eval<{ levels: string[]; defaultMarked: boolean; checkedCount: number }>(`(() => {
      const btns = [...document.querySelectorAll('.mp-sheet .mp-levels .mp-level-btn[role="radio"][data-level]')];
      const def = btns.find(b => b.getAttribute("data-level") === "medium");
      const defaultMarked = Boolean(def && (
        def.hasAttribute("data-default")
        || /default/i.test(def.textContent || "")
        || /default/i.test(def.getAttribute("aria-label") || "")
      ));
      return {
        levels: btns.map(b => b.getAttribute("data-level") || ""),
        defaultMarked,
        checkedCount: btns.filter(b => b.getAttribute("aria-checked") === "true").length,
      };
    })()`)
    need(
      JSON.stringify(opusLevels.levels) === JSON.stringify(["low", "medium", "high", "max"]),
      `Check 6: Claude Opus 5.6 must show only its levels [low, medium, high, max], saw ${JSON.stringify(opusLevels.levels)}`,
    )
    need(opusLevels.defaultMarked, "Check 6: Claude Opus 5.6 default level (medium) must be marked")
    need(opusLevels.checkedCount === 1, `Check 6: exactly 1 level radio must have aria-checked='true', saw ${opusLevels.checkedCount}`)

    await tapEl(page, rowByNameExpr("Gemini Neon"), "Gemini Neon row for levels")
    await page.waitFor(
      `Boolean(document.querySelector(".mp-head-btn")?.textContent?.includes("Gemini Neon") && document.querySelector('.mp-sheet .mp-levels .mp-level-btn[data-level="xhigh"]'))`,
      { label: "Gemini Neon levels shown", timeout: HEAD_WAIT },
    )
    const neonLevels = await page.eval<{ levels: string[]; defaultMarked: boolean; checked: string }>(`(() => {
      const btns = [...document.querySelectorAll('.mp-sheet .mp-levels .mp-level-btn[role="radio"][data-level]')];
      const def = btns.find(b => b.getAttribute("data-level") === "high");
      const checkedBtn = btns.find(b => b.getAttribute("aria-checked") === "true");
      return {
        levels: btns.map(b => b.getAttribute("data-level") || ""),
        defaultMarked: Boolean(def && (
          def.hasAttribute("data-default")
          || /default/i.test(def.textContent || "")
          || /default/i.test(def.getAttribute("aria-label") || "")
        )),
        checked: checkedBtn?.getAttribute("data-level") || "",
      };
    })()`)
    need(
      JSON.stringify(neonLevels.levels) === JSON.stringify(["low", "medium", "high", "xhigh"]),
      `Check 6: Gemini Neon must show only its levels [low, medium, high, xhigh], saw ${JSON.stringify(neonLevels.levels)}`,
    )
    need(neonLevels.defaultMarked, "Check 6: Gemini Neon default level (high) must be marked")

    // Choosing a level closes the picker and changes only the level.
    const nextNeonLevel = neonLevels.checked === "xhigh" ? "low" : "xhigh"
    const nextNeonWord = LEVEL_INLINE[nextNeonLevel] ?? nextNeonLevel
    await tapEl(page, `document.querySelector('.mp-sheet .mp-levels .mp-level-btn[data-level="${nextNeonLevel}"]')`, `level ${nextNeonLevel}`)
    await page.waitFor(`!document.querySelector(".mp-sheet")`, { label: "sheet closes on level tap" })
    await page.waitFor(
      `(() => {
        const t = (document.querySelector(".mp-head-btn")?.textContent || "").toLowerCase();
        return t.includes("gemini neon") && t.includes(${JSON.stringify(nextNeonWord)});
      })()`,
      { label: `head updated to Gemini Neon, ${nextNeonWord}`, timeout: HEAD_WAIT },
    )

    // Reopen and tap another level directly without tapping any model row -> changes only the level.
    await tapEl(page, `document.querySelector(".mp-head-btn")`, "reopen chat head for level-only change")
    await page.waitFor(`Boolean(document.querySelector('.mp-sheet .mp-levels .mp-level-btn[data-level="medium"]'))`, { label: "levels visible on reopen" })
    await Bun.sleep(220)
    await tapEl(page, `document.querySelector('.mp-sheet .mp-levels .mp-level-btn[data-level="medium"]')`, "level medium")
    await page.waitFor(`!document.querySelector(".mp-sheet")`, { label: "sheet closes on level-only tap" })
    await page.waitFor(
      `(() => {
        const t = (document.querySelector(".mp-head-btn")?.textContent || "").toLowerCase();
        return t.includes("gemini neon") && t.includes("medium");
      })()`,
      { label: "head changed only level to medium", timeout: HEAD_WAIT },
    )

    // A model without levels (Plain Helper) closes at once.
    await tapEl(page, `document.querySelector(".mp-head-btn")`, "open head for level-less model")
    await page.waitFor(`Boolean(document.querySelector(".mp-sheet"))`, { label: "sheet open for level-less model" })
    await Bun.sleep(220)
    await tapEl(page, `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='maker-OpenCode']")`, "OpenCode rail")
    await page.waitFor(`Boolean(${rowByNameExpr("Plain Helper")})`, { label: "Plain Helper row visible" })
    await tapEl(page, rowByNameExpr("Plain Helper"), "Plain Helper row (no levels)")
    await page.waitFor(`!document.querySelector(".mp-sheet")`, { label: "model without levels closes sheet at once" })
    await page.waitFor(
      `Boolean(document.querySelector(".mp-head-btn")?.textContent?.includes("Plain Helper"))`,
      { label: "head updated to Plain Helper", timeout: HEAD_WAIT },
    )

    // Reset God back to Claude Opus 5.6, medium so subsequent checks start from a known model with levels.
    await tapEl(page, `document.querySelector(".mp-head-btn")`, "open head to restore Opus 5.6")
    await page.waitFor(`Boolean(document.querySelector(".mp-sheet"))`, { label: "sheet open to restore Opus" })
    await Bun.sleep(220)
    await tapEl(page, rowByNameExpr("Claude Opus 5.6"), "Claude Opus 5.6 row")
    await page.waitFor(`Boolean(document.querySelector('.mp-sheet .mp-levels .mp-level-btn[data-level="medium"]'))`, { label: "Opus medium level button" })
    await tapEl(page, `document.querySelector('.mp-sheet .mp-levels .mp-level-btn[data-level="medium"]')`, "Opus medium level")
    await page.waitFor(
      `!document.querySelector(".mp-sheet") && Boolean(document.querySelector(".mp-head-btn")?.textContent?.includes("Claude Opus 5.6"))`,
      { label: "restored Claude Opus 5.6, medium", timeout: HEAD_WAIT },
    )

    // --- 9. TOUCH at 360x640, 360x360 (open keyboard), and 390x664 (+ 70-letter model name) ---
    await page.setViewport({ width: 360, height: 640, scale: 3, mobile: true, touch: true })
    await waitFrames(page)
    await tapEl(page, `document.querySelector(".mp-head-btn")`, "open head at 360x640")
    await page.waitFor(`Boolean(document.querySelector(".mp-sheet"))`, { label: "sheet opened at 360x640" })
    await Bun.sleep(220)
    await saveShot(page, "model-picker-phone-360.png")
    await checkSheetTouchGeometry(page, "360x640 home")

    await tapEl(page, `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='maker-OpenCode']")`, "OpenCode rail at 360x640")
    await page.waitFor(`Boolean(${rowByNameExpr(LONG_MODEL_NAME)})`, { label: "70-letter model visible at 360x640" })
    await checkSheetTouchGeometry(page, "360x640 OpenCode 70-letter name", LONG_MODEL_NAME, true)

    // Return to home before shrinking to 360x360 (open keyboard).
    await tapEl(page, `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='home']")`, "home rail before keyboard check")
    await page.waitFor(
      `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='home']")?.getAttribute("aria-pressed") === "true"`,
      { label: "home rail active before keyboard check" },
    )

    await page.setViewport({ width: 360, height: 360, scale: 3, mobile: true, touch: true })
    await waitFrames(page)
    await tapEl(page, `document.querySelector(".mp-sheet input.mp-search")`, "focus search at 360x360")
    await page.waitFor(
      `document.activeElement === document.querySelector(".mp-sheet input.mp-search")`,
      { label: "search focused at 360x360" },
    )
    await page.waitFor(`(() => {
      const sheet = document.querySelector(".mp-sheet");
      if (!sheet) return false;
      const isShown = (el) => {
        if (!el) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight;
      };
      return !isShown(sheet.querySelector(".mp-levels")) && !isShown(sheet.querySelector(".mp-foot"));
    })()`, { label: ".mp-levels and .mp-foot hidden at 360x360 with search focused" })

    const keyboardState = await page.eval<{ wholeRows: number; levelsShown: boolean; footShown: boolean }>(`(() => {
      const sheet = document.querySelector(".mp-sheet");
      const sheetRect = sheet.getBoundingClientRect();
      const listEl = sheet.querySelector('[role="listbox"]') || sheet.querySelector(".mp-body");
      const clipTop = Math.max(0, sheetRect.top, listEl ? listEl.getBoundingClientRect().top : 0);
      const clipBottom = Math.min(window.innerHeight, sheetRect.bottom, listEl ? listEl.getBoundingClientRect().bottom : window.innerHeight);
      const isShown = (el) => {
        if (!el) return false;
        const cs = getComputedStyle(el);
        if (cs.display === "none" || cs.visibility === "hidden" || parseFloat(cs.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0 && r.bottom > 0 && r.top < window.innerHeight;
      };
      const wholeRows = [...sheet.querySelectorAll(".mp-row")].filter(row => {
        const r = row.getBoundingClientRect();
        return r.height > 0 && r.top >= clipTop - 1 && r.bottom <= clipBottom + 1;
      }).length;
      return {
        wholeRows,
        levelsShown: isShown(sheet.querySelector(".mp-levels")),
        footShown: isShown(sheet.querySelector(".mp-foot")),
      };
    })()`)
    need(keyboardState.wholeRows >= 2, `Check 9 (360x360 keyboard): expected at least 2 whole rows in sight, saw ${keyboardState.wholeRows}`)
    need(!keyboardState.levelsShown, "Check 9 (360x360 keyboard): .mp-levels must not be in sight when search is focused")
    need(!keyboardState.footShown, "Check 9 (360x360 keyboard): .mp-foot must not be in sight when search is focused")

    await tapEl(page, `document.querySelector(".mp-sheet .mp-close")`, "close sheet after 360x360")
    await page.waitFor(`!document.querySelector(".mp-sheet")`, { label: "sheet closed after 360x360" })

    await page.setViewport({ width: 390, height: 664, scale: 3, mobile: true, touch: true })
    await waitFrames(page)
    await tapEl(page, `document.querySelector(".mp-head-btn")`, "open head at 390x664")
    await page.waitFor(`Boolean(document.querySelector(".mp-sheet"))`, { label: "sheet opened at 390x664" })
    await Bun.sleep(220)
    await checkSheetTouchGeometry(page, "390x664 home")

    await tapEl(page, `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='maker-OpenCode']")`, "OpenCode rail at 390x664")
    await page.waitFor(`Boolean(${rowByNameExpr(LONG_MODEL_NAME)})`, { label: "70-letter model visible at 390x664" })
    await checkSheetTouchGeometry(page, "390x664 OpenCode 70-letter name", LONG_MODEL_NAME, true)

    await tapEl(page, `document.querySelector(".mp-sheet .mp-rail button.mp-rail-btn[data-rail='maker-Anthropic']")`, "Anthropic rail at 390x664")
    await page.waitFor(`Boolean(${rowByNameExpr("Claude Sonnet 5.6")})`, { label: "Anthropic models visible at 390x664" })
    await checkSheetTouchGeometry(page, "390x664 Anthropic inactive stars", "Claude Sonnet 5.6", true)

    await tapEl(page, `document.querySelector(".mp-sheet .mp-close")`, "close sheet after 390x664")
    await page.waitFor(`!document.querySelector(".mp-sheet")`, { label: "sheet closed after 390x664" })

    // --- 7. KEYBOARD at 1440x900 ---
    await page.setViewport({ width: 1440, height: 900, scale: 1, mobile: false, touch: false })
    await waitFrames(page)
    await clickEl(page, `document.querySelector(".mp-head-btn")`, "desktop chat head trigger")
    await page.waitFor(`Boolean(document.querySelector(".mp-popover"))`, { label: "desktop popover opened" })
    await Bun.sleep(180)
    await assertNoT3Code(page, "desktop head open")
    await saveShot(page, "model-picker-desktop.png")

    await page.waitFor(
      `document.activeElement === document.querySelector(".mp-popover input.mp-search")`,
      { label: "Check 7: search has focus on desktop open" },
    )

    // ArrowLeft goes to the rail; ArrowDown and Enter choose a maker.
    await page.press("ArrowLeft")
    await page.waitFor(
      `Boolean(document.activeElement?.closest(".mp-popover .mp-rail"))`,
      { label: "Check 7: ArrowLeft moves focus to rail" },
    )
    await page.press("ArrowDown")
    await page.waitFor(
      `Boolean(document.activeElement?.matches(".mp-popover button.mp-rail-btn") && document.activeElement.getAttribute("data-rail") !== "home")`,
      { label: "Check 7: ArrowDown moves focus to a maker rail button" },
    )
    const focusedMakerRail = await page.eval<string>(`document.activeElement?.getAttribute("data-rail") || ""`)
    need(focusedMakerRail.startsWith("maker-"), `Check 7: expected ArrowDown on rail to focus a maker, got "${focusedMakerRail}"`)
    await page.press("Enter")
    await page.waitFor(
      `document.querySelector(".mp-popover button.mp-rail-btn[data-rail='${focusedMakerRail}']")?.getAttribute("aria-pressed") === "true"`,
      { label: `Check 7: Enter chooses maker ${focusedMakerRail}` },
    )

    // Type to search, Enter takes the model and moves focus to a level.
    await page.keys("neon")
    await page.waitFor(
      `[...document.querySelectorAll(".mp-popover .mp-row")].some(r => r.hasAttribute("data-active") && r.querySelector(".mp-name")?.textContent?.trim() === "Gemini Neon")`,
      { label: "Check 7: typing highlights Gemini Neon" },
    )
    await page.press("Enter")
    await page.waitFor(
      `Boolean(document.querySelector(".mp-head-btn")?.textContent?.includes("Gemini Neon"))
        && Boolean(document.querySelector(".mp-popover .mp-levels"))
        && Boolean(document.activeElement?.matches(".mp-popover .mp-levels .mp-level-btn"))`,
      { label: "Check 7: Enter takes model and moves focus to a level", timeout: HEAD_WAIT },
    )

    // ArrowDown, Enter takes the level, closes, and returns focus to the trigger.
    const levelBeforeArrow = await page.eval<string>(`document.activeElement?.getAttribute("data-level") || ""`)
    need(Boolean(levelBeforeArrow), "Check 7: focused level button must have data-level")
    await page.press("ArrowDown")
    await page.waitFor(
      `Boolean(document.activeElement?.matches(".mp-popover .mp-levels .mp-level-btn"))
        && document.activeElement.getAttribute("data-level") !== ${JSON.stringify(levelBeforeArrow)}`,
      { label: "Check 7: ArrowDown moves focus to next level" },
    )
    const levelAfterArrow = await page.eval<string>(`document.activeElement?.getAttribute("data-level") || ""`)
    const chosenLevelWord = LEVEL_INLINE[levelAfterArrow] ?? levelAfterArrow
    await page.press("Enter")
    await page.waitFor(`!document.querySelector(".mp-popover")`, { label: "Check 7: Enter on level closes popover" })
    await page.waitFor(
      `document.activeElement === document.querySelector(".mp-head-btn")`,
      { label: "Check 7: focus returns to trigger after closing" },
    )
    await page.waitFor(
      `(() => {
        const t = (document.querySelector(".mp-head-btn")?.textContent || "").toLowerCase();
        return t.includes("gemini neon") && t.includes(${JSON.stringify(chosenLevelWord)});
      })()`,
      { label: `Check 7: head shows Gemini Neon with level ${chosenLevelWord}`, timeout: HEAD_WAIT },
    )

    // Alt+2 (code Digit2, modifiers 1) takes the second row; Escape closes and changes nothing more.
    await page.press("Enter")
    await page.waitFor(
      `Boolean(document.querySelector(".mp-popover")) && document.querySelectorAll('.mp-popover .mp-row:not([aria-disabled="true"])').length >= 2`,
      { label: "Check 7: reopen popover for Alt+2" },
    )
    const headBeforeAlt2 = await page.eval<string>(`document.querySelector(".mp-head-btn")?.textContent || ""`)
    let secondRowName = await page.eval<string>(
      `document.querySelectorAll('.mp-popover .mp-row:not([aria-disabled="true"])')[1]?.querySelector(".mp-name")?.textContent?.trim() || ""`,
    )
    if (!secondRowName || headBeforeAlt2.includes(secondRowName)) {
      await clickEl(page, `document.querySelector(".mp-popover .mp-rail button.mp-rail-btn[data-rail='maker-Anthropic']")`, "Anthropic rail for Alt+2")
      await page.waitFor(
        `document.querySelector(".mp-popover .mp-rail button.mp-rail-btn[data-rail='maker-Anthropic']")?.getAttribute("aria-pressed") === "true"
          && document.querySelectorAll('.mp-popover .mp-row:not([aria-disabled="true"])').length >= 2`,
        { label: "Anthropic rail rows ready for Alt+2" },
      )
      secondRowName = await page.eval<string>(
        `document.querySelectorAll('.mp-popover .mp-row:not([aria-disabled="true"])')[1]?.querySelector(".mp-name")?.textContent?.trim() || ""`,
      )
    }
    need(Boolean(secondRowName) && !headBeforeAlt2.includes(secondRowName), `Check 7: expected a distinct second selectable row for Alt+2, got "${secondRowName}"`)

    await page.cdp("Input.dispatchKeyEvent", {
      type: "rawKeyDown",
      key: "2",
      code: "Digit2",
      windowsVirtualKeyCode: 50,
      nativeVirtualKeyCode: 50,
      modifiers: 1,
    })
    await page.cdp("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "2",
      code: "Digit2",
      windowsVirtualKeyCode: 50,
      nativeVirtualKeyCode: 50,
      modifiers: 1,
    })
    await page.waitFor(
      `Boolean(document.querySelector(".mp-head-btn")?.textContent?.includes(${JSON.stringify(secondRowName)}))`,
      { label: `Check 7: Alt+2 takes second row (${secondRowName})`, timeout: HEAD_WAIT },
    )
    const stayedInChat = await page.eval<boolean>(`location.pathname === "/forge/chat"`)
    need(stayedInChat, "Check 7: Alt+2 inside open picker must not switch workspace")

    const headBeforeEsc = await page.eval<string>(`document.querySelector(".mp-head-btn")?.textContent || ""`)
    await page.press("Escape")
    await page.waitFor(`!document.querySelector(".mp-popover")`, { label: "Check 7: Escape closes popover" })
    await Bun.sleep(100)
    const afterEsc = await page.eval<{ head: string; focusedTrigger: boolean }>(`({
      head: document.querySelector(".mp-head-btn")?.textContent || "",
      focusedTrigger: document.activeElement === document.querySelector(".mp-head-btn"),
    })`)
    need(afterEsc.head === headBeforeEsc, `Check 7: Escape must change nothing more, before="${headBeforeEsc}" after="${afterEsc.head}"`)
    need(afterEsc.focusedTrigger, "Check 7: Escape must return focus to trigger")

    // --- 8. ROLES AND NAMES ---
    await clickEl(page, `document.querySelector(".mp-head-btn")`, "open desktop popover for roles and motion checks")
    await page.waitFor(`Boolean(document.querySelector(".mp-popover"))`, { label: "popover open for Check 8" })
    const hasLevelsNow = await page.eval<boolean>(`Boolean(document.querySelector(".mp-popover .mp-levels"))`)
    if (!hasLevelsNow) {
      await clickEl(page, rowByNameExpr("Claude Opus 5.6"), "select model to show radiogroup")
      await page.waitFor(`Boolean(document.querySelector(".mp-popover .mp-levels"))`, { label: "levels shown for Check 8" })
    }

    const a11y = await page.eval<{
      hasDialog: boolean
      hasCombobox: boolean
      activeDescOk: boolean
      hasListbox: boolean
      hasToolbar: boolean
      hasRadiogroup: boolean
      radiosValid: boolean
      unnamedButtons: string[]
    }>(`(() => {
      const panel = document.querySelector(".mp-popover");
      const combo = panel.querySelector('input.mp-search[role="combobox"]');
      const activeId = combo?.getAttribute("aria-activedescendant") || "";
      const activeEl = activeId ? document.getElementById(activeId) : null;
      const radios = [...panel.querySelectorAll(".mp-levels .mp-level-btn")];
      const radiosValid = radios.length > 0 && radios.every(b =>
        b.getAttribute("role") === "radio"
        && Boolean(b.getAttribute("data-level"))
        && (b.getAttribute("aria-checked") === "true" || b.getAttribute("aria-checked") === "false")
      );
      const unnamedButtons = [...panel.querySelectorAll("button")].filter(b => {
        if (getComputedStyle(b).display === "none") return false;
        const lbl = (b.getAttribute("aria-label") || "").trim();
        const by = (b.getAttribute("aria-labelledby") || "")
          .split(/\\s+/).filter(Boolean)
          .map(id => document.getElementById(id)?.textContent?.trim() || "")
          .join(" ").trim();
        const txt = (b.textContent || "").trim();
        return !lbl && !by && !txt;
      }).map(b => b.outerHTML.slice(0, 120));
      return {
        hasDialog: panel.getAttribute("role") === "dialog" && Boolean((panel.getAttribute("aria-label") || panel.getAttribute("aria-labelledby") || "").trim()),
        hasCombobox: Boolean(combo),
        activeDescOk: Boolean(activeEl && panel.contains(activeEl) && activeEl.getAttribute("role") === "option"),
        hasListbox: Boolean(panel.querySelector('[role="listbox"]')),
        hasToolbar: Boolean(panel.querySelector('[role="toolbar"]')),
        hasRadiogroup: Boolean(panel.querySelector('[role="radiogroup"]')),
        radiosValid,
        unnamedButtons,
      };
    })()`)
    need(a11y.hasDialog, "Check 8: panel must have role='dialog' with an accessible name")
    need(a11y.hasCombobox, "Check 8: search input must have role='combobox'")
    need(a11y.activeDescOk, "Check 8: combobox aria-activedescendant must point to an existing role='option' in the panel")
    need(a11y.hasListbox, "Check 8: panel must contain a role='listbox'")
    need(a11y.hasToolbar, "Check 8: panel must contain a role='toolbar'")
    need(a11y.hasRadiogroup && a11y.radiosValid, "Check 8: levels must use role='radiogroup' with .mp-level-btn[role=radio][data-level][aria-checked]")
    need(a11y.unnamedButtons.length === 0, `Check 8: every button in the panel must have a name, unnamed: ${JSON.stringify(a11y.unnamedButtons)}`)

    // --- 10. REDUCED MOTION & DARK-ONLY UNDER LIGHT SETTING ---
    const darkBg = await page.eval<string>(`getComputedStyle(document.querySelector(".mp-popover")).backgroundColor`)
    const rgbMatch = darkBg.match(/rgba?\(\s*(\d+),\s*(\d+),\s*(\d+)/)
    need(
      Boolean(rgbMatch && Number(rgbMatch[1]) < 64 && Number(rgbMatch[2]) < 64 && Number(rgbMatch[3]) < 64),
      `Check 10: panel background in dark mode must be dark, saw "${darkBg}"`,
    )

    await page.cdp("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "dark" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    })
    await waitFrames(page)
    const reduced = await page.eval<{ noAnim: boolean; hasBar: boolean; noBarTransition: boolean; anim: string; trans: string }>(`(() => {
      const panel = document.querySelector(".mp-popover");
      const bar = panel.querySelector(".mp-rail-bar");
      const pcs = getComputedStyle(panel);
      const bcs = bar ? getComputedStyle(bar) : null;
      const zeroDur = (s) => s.split(",").every(part => parseFloat(part) === 0);
      return {
        noAnim: pcs.animationName === "none" || zeroDur(pcs.animationDuration),
        hasBar: Boolean(bar),
        noBarTransition: Boolean(bcs && (bcs.transitionProperty === "none" || zeroDur(bcs.transitionDuration))),
        anim: \`\${pcs.animationName} / \${pcs.animationDuration}\`,
        trans: bcs ? \`\${bcs.transitionProperty} / \${bcs.transitionDuration}\` : "missing",
      };
    })()`)
    need(reduced.noAnim, `Check 10: with prefers-reduced-motion: reduce, panel must have no animation (saw ${reduced.anim})`)
    need(reduced.hasBar, "Check 10: expected .mp-rail-bar in the rail")
    need(reduced.noBarTransition, `Check 10: with prefers-reduced-motion: reduce, .mp-rail-bar must have no transition (saw ${reduced.trans})`)

    await page.cdp("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "light" },
        { name: "prefers-reduced-motion", value: "reduce" },
      ],
    })
    await waitFrames(page)
    const lightBg = await page.eval<string>(`getComputedStyle(document.querySelector(".mp-popover")).backgroundColor`)
    need(lightBg === darkBg, `Check 10: with light setting, panel background must stay the same dark colour (dark="${darkBg}", light="${lightBg}")`)

    await page.cdp("Emulation.setEmulatedMedia", {
      features: [
        { name: "prefers-color-scheme", value: "dark" },
        { name: "prefers-reduced-motion", value: "no-preference" },
      ],
    })
    await page.press("Escape")
    await page.waitFor(`!document.querySelector(".mp-popover")`, { label: "popover closed after Check 10" })

    // --- 11a. AT A LIMIT: tap marks without sending, Use finishes it ---
    await page.goto(`${srv.url}/#w/w-forge/quest/q-wants`)
    await page.waitFor(
      `Boolean(document.querySelector(".mp-limit-trigger")?.textContent?.includes("Other models"))`,
      { label: "Check 11: Other models trigger on waiting quest q-wants" },
    )
    await clickEl(page, `document.querySelector(".mp-limit-trigger")`, "Other models limit trigger")
    await page.waitFor(`Boolean(document.querySelector(".mp-popover"))`, { label: "Check 11: limit popover open" })
    await Bun.sleep(180)
    await assertNoT3Code(page, "limit picker open")

    await clickEl(page, rowByNameExpr("Gemini Neon"), "Gemini Neon row in limit picker")
    await page.waitFor(
      `Boolean(document.querySelector(".mp-popover .mp-levels")) && Boolean(document.querySelector(".mp-popover .mp-use-btn"))`,
      { label: "Check 11: levels and Use button shown after tapping model at a limit" },
    )
    await Bun.sleep(200)
    const stillWaiting = await page.eval<{ open: boolean; triggerStillThere: boolean }>(`({
      open: Boolean(document.querySelector(".mp-popover")),
      triggerStillThere: Boolean(document.querySelector(".mp-limit-trigger")),
    })`)
    need(stillWaiting.open, "Check 11: tapping a model with levels at a limit must keep picker open")
    need(stillWaiting.triggerStillThere, "Check 11: tapping a model with levels at a limit must send nothing yet (quest must still wait)")

    await saveShot(page, "model-picker-limit.png")

    await clickEl(page, `document.querySelector(".mp-popover .mp-use-btn")`, "Use button in limit picker")
    await page.waitFor(
      `!document.querySelector(".mp-popover") && !document.querySelector(".mp-limit-trigger")`,
      { label: "Check 11: Use finishes the limit choice and ends the wait" },
    )

    // --- 11b. IN SETTINGS: 'Allow another model' adds exactly one chip ---
    await page.goto(`${srv.url}/#w/w-forge/setup/models`)
    await page.waitFor(
      `Boolean(document.querySelector(".ms-section")) && Boolean(document.querySelector(".ms-set-btn")) && Boolean(document.querySelector('.mp-trigger[aria-label^="Model of the God"]'))`,
      { label: "Check 11: workspace settings loaded with ready sets and Model of the God trigger" },
    )

    await clickEl(page, `document.querySelector('.mp-trigger[aria-label^="Model of the God"]')`, "settings Model of the God trigger")
    await page.waitFor(`Boolean(document.querySelector(".mp-popover"))`, { label: "settings God popover open" })
    await Bun.sleep(180)
    await assertNoT3Code(page, "settings God picker open")
    await saveShot(page, "model-picker-settings.png")
    await page.press("Escape")
    await page.waitFor(`!document.querySelector(".mp-popover")`, { label: "settings God popover closed" })

    const partyTierExpr = `[...document.querySelectorAll(".ms-tier")].find(t => t.querySelector('[data-setting="party"]'))`
    await page.eval(`(() => {
      const tier = ${partyTierExpr};
      if (!tier) throw new Error("Party tier not found in settings");
      const det = tier.querySelector("details");
      if (det && !det.open) det.open = true;
    })()`)
    const chipsBefore = await page.eval<number>(`(${partyTierExpr})?.querySelectorAll(".ms-chip").length ?? -1`)
    need(chipsBefore >= 0, "Check 11: could not count Party allowed chips")

    await clickEl(page, `(${partyTierExpr})?.querySelector('.mp-trigger[aria-label^="Allow another model"]')`, "Allow another model for Party")
    await page.waitFor(`Boolean(document.querySelector(".mp-popover"))`, { label: "Allow another model popover open" })
    await Bun.sleep(180)
    await assertNoT3Code(page, "settings Allow another picker open")

    await clickEl(page, rowByNameExpr("Gemini Neon"), "Gemini Neon row in Allow another model")
    await page.waitFor(
      `Boolean(document.querySelector('.mp-popover .mp-levels .mp-level-btn[data-level="low"]'))`,
      { label: "levels shown in Allow another model" },
    )
    await Bun.sleep(150)
    const chipsAfterMark = await page.eval<number>(`(${partyTierExpr})?.querySelectorAll(".ms-chip").length ?? -1`)
    need(
      chipsAfterMark === chipsBefore,
      `Check 11: tapping a model in 'Allow another model' must only mark it (expected ${chipsBefore} chips, saw ${chipsAfterMark})`,
    )

    await clickEl(page, `document.querySelector('.mp-popover .mp-levels .mp-level-btn[data-level="low"]')`, "low level in Allow another model")
    await page.waitFor(`!document.querySelector(".mp-popover")`, { label: "Allow another model popover closed after level click" })
    await page.waitFor(
      `((${partyTierExpr})?.querySelectorAll(".ms-chip").length ?? 0) >= ${chipsBefore + 1}`,
      { label: "new allowed chip added for Party" },
    )
    await Bun.sleep(150)
    const afterAdd = await page.eval<{ count: number; texts: string[] }>(`(() => {
      const chips = [...((${partyTierExpr})?.querySelectorAll(".ms-chip") || [])];
      return { count: chips.length, texts: chips.map(c => c.textContent?.trim() || "") };
    })()`)
    need(
      afterAdd.count === chipsBefore + 1,
      `Check 11: 'Allow another model' must add exactly one chip (before=${chipsBefore}, after=${afterAdd.count}, chips=${JSON.stringify(afterAdd.texts)})`,
    )
    need(
      afterAdd.texts.some(t => t.includes("Gemini Neon") && t.toLowerCase().includes("low")),
      `Check 11: expected added chip to include Gemini Neon, low; saw ${JSON.stringify(afterAdd.texts)}`,
    )
  })
} finally {
  await srv.close()
}

console.log(`All model-picker checks passed (${passed} assertions${writeShots ? ", screenshots saved" : ""}).`)
process.exit(0)
