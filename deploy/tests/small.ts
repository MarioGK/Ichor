/**
 * Unit tests for src/small.ts, medium-effort limit accounting on the allowed model,
 * GOD prompt 400-char limit, small ability line, and god.apply() small + wished marking.
 */
import { mkdtempSync, rmSync } from "node:fs"
import {
  allFromSmall,
  extractBlock,
  changesPage,
  forbiddenSmall,
  ICHOR_ENGINE_PATHS,
  limitModelOf,
  parseNameOnlyZ,
  parseNameStatusZ,
  pathWords,
  withEffort,
} from "../../src/small.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const tmp = mkdtempSync("/tmp/ichor-small-test-")
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = tmp
process.env.ICHOR_DEV = "1"

let code = 0
try {
  // 1. Safe paths pass (including keyboard != key and deploy test exceptions)
  {
    eq(forbiddenSmall([
      { status: "M", path: "src/web/style.css" },
      { status: "M", path: "src/web/keyboard.tsx" },
      { status: "M", path: "src/web/KeyboardShortcut.tsx" },
      { status: "M", path: "README.md" },
      { status: "A", path: "deploy/tests/small.ts" },
      { status: "M", path: "deploy/trial.ts" },
      { status: "M", path: "deploy/shots.ts" },
      { status: "M", path: "deploy/made-up.ts" },
    ]), undefined, "8 safe files including keyboard and deploy test files must pass")

    eq(forbiddenSmall([
      { status: "M", path: "deploy/smoke.ts" },
      { status: "M", path: "deploy/push.ts" },
    ]), undefined, "deploy/smoke.ts and deploy/push.ts must pass")

    need(!pathWords("src/web/keyboard.tsx").includes("key"), "keyboard must not split into key")
    need(pathWords("src/apiKeyHelper.ts").includes("key"), "apiKeyHelper must split out key")
    need(pathWords("src/signInForm.tsx").includes("signin"), "signInForm must match signin")
  }

  // 1b. The files that quest 190 changed fit the lane. In Ichor every server file is closed, also one that nobody listed.
  {
    const files = (paths: string[]) => paths.map(path => ({ status: "M", path }))
    const q190 = ["src/web/game/menu.tsx", "src/web/game/menu.css", "deploy/tests/world.ts", "docs/product/navigation.md"]
    eq(forbiddenSmall(files(q190), true), undefined, "a page change with its test and guide fits the lane")
    for (const path of ["src/god/apply.ts", "src/decide.ts", "src/ask-run.ts", "src/policies/execute.ts", "src/admin/execute.ts", "src/thread-safety.ts", "src/made-tomorrow.ts", "SRC/Decide.ts", "./src/decide.ts", "src/web/admin-socket.ts", "src/web/policy-channel.ts"]) {
      need(forbiddenSmall(files([...q190, path]), true)?.includes("Touches"), `In Ichor ${path} must leave the lane`)
    }
    eq(forbiddenSmall(files(["src/label.ts"])), undefined, "another project keeps its own src/ in the lane")
    for (const [path, page] of [["src/web/a.css", true], ["app/Card.vue", true], ["src/a.tsx", true], ["src/a.ts", false], ["README.md", false], ["deploy/tests/page.tsx", false], ["src/card.test.tsx", false], ["docs/a.html", false], ["app/docs/page.tsx", true], ["pages/docs/[slug].tsx", true], ["src/web/docs/Guide.tsx", true], ["app/docs/Guide.test.tsx", false]] as const) {
      eq(changesPage(files([path])), page, `${path} ${page ? "shows" : "does not show"} on a page`)
    }
  }

  // 2. Deleted files are always refused
  {
    const why = forbiddenSmall([{ status: "D", path: "src/web/unused.css" }])
    need(why && why.includes("src/web/unused.css"), `Deleted file must be refused: ${why}`)
  }

  // 3. Rename out of a forbidden place (via --no-renames D+A and defensive R100)
  {
    const noRenames = parseNameStatusZ("D\0src/auth.ts\0A\0src/web/nice.ts\0")
    eq(noRenames.length, 2, "no-renames rename parses as D + A")
    const why1 = forbiddenSmall(noRenames)
    need(why1 && why1.includes("src/auth.ts"), `Rename out of forbidden place (--no-renames) must be refused: ${why1}`)

    const withRename = parseNameStatusZ("R100\0src/secret/keys.ts\0src/web/nice.ts\0")
    const why2 = forbiddenSmall(withRename)
    need(why2 && why2.includes("src/secret/keys.ts"), `Defensive R100 rename must be refused: ${why2}`)
  }

  // 4. Forbidden file as number 41 (never truncated at 40!)
  {
    const parts: string[] = []
    for (let i = 1; i <= 40; i++) parts.push(`M\0src/web/item-${i}.tsx\0`)
    parts.push("M\0src/auth/login.ts\0")
    const parsed = parseNameStatusZ(parts.join(""))
    eq(parsed.length, 41, "parseNameStatusZ must read all 41 files without cutting at 40")
    const why = forbiddenSmall(parsed)
    need(why && why.includes("src/auth/login.ts"), `Forbidden file #41 must be caught and named, got: ${why}`)

    // 9 innocent files still refused by the 8-file limit.
    const nine = Array.from({ length: 9 }, (_, i) => ({ status: "M", path: `src/web/p${i + 1}.tsx` }))
    const why9 = forbiddenSmall(nine)
    need(why9 && why9.includes("9"), `9 files must be refused by file limit: ${why9}`)
  }

  // 5. Forbidden words, package/lock/.env/CI/container/infra, deploy exceptions vs non-exceptions, and Ichor engine files
  {
    const mustRefuse = [
      "package.json",
      "packages/ui/package.json",
      "bun.lock",
      "bun.lockb",
      "package-lock.json",
      "yarn.lock",
      "pnpm-lock.yaml",
      ".env",
      ".env.local",
      ".env.production",
      ".github/workflows/ci.yml",
      ".gitlab-ci.yml",
      "Dockerfile",
      "Dockerfile.prod",
      "docker-compose.yml",
      "infra/main.tf",
      "terraform/net.tfvars",
      "deploy/up.sh",
      "deploy/follow.ts",
      "deploy/tests/auth.ts",
      "deploy/tests/cleanup.ts",
      "deploy/tests/api-key.ts",
      "src/apiKey.ts",
      "src/userKeys.ts",
      "src/user-keys.ts",
      "src/signIn.tsx",
      "src/sign-in.ts",
      "src/log_in.ts",
      "src/orders/people.ts",
      "src/undo-data.ts",
      "src/engine/worker.ts",
      "src/loginPage.tsx",
      "src/OAuthClient.ts",
      "src/sessionStore.ts",
      "src/passwordReset.ts",
      "src/tokenHelper.ts",
      "src/credentialCheck.ts",
      "src/permissionMap.ts",
      "src/storageAdapter.ts",
      "src/databasePool.ts",
      "src/dbClient.ts",
      "src/schemaDef.ts",
      "src/migration01.ts",
      "src/runSQL.ts",
      "src/paymentHook.ts",
      "src/billingPage.tsx",
      "src/invoicePdf.ts",
      "src/checkoutFlow.tsx",
      "src/priceCard.tsx",
      "src/pricingTable.tsx",
      "src/deleteRow.ts",
      "src/removeItem.ts",
      "src/cleanupJob.ts",
      "src/purgeCache.ts",
      "src/releaseTag.ts",
      "src/rent-money.ts",
      "src/rent-orders.ts",
      "src/rent-reach.ts",
      "src/rent-sizes.ts",
      "src/access.ts",
      "src/rights.ts",
      "src/allow.ts",
      "src/member.ts",
      "src/quota-member.ts",
      "src/github-app.ts",
      "src/github.ts",
      "src/shared.ts",
      "src/takeback.ts",
      "src/web/game/servers-rent-panel.tsx",
      "src/web/settings/tabs/people.tsx",
      "src/web/settings/tabs/live.tsx",
      "src/web/settings/tabs/memory.tsx",
      "src/web/settings/rent-parts.tsx",
      "src/web/game/board.tsx",
      "src/web/game/quest.tsx",
      "src/web/game/golive.tsx",
      "src/web/game/chat.tsx",
      "src/web/game/glance.ts",
      "src/web/game/search.tsx",
      "src/web/game/world.tsx",
      "src/web/promises.tsx",
      "src/web/quest.tsx",
      "src/web/game/chat/requests.tsx",
      "src/web/game/board/priorities.tsx",
      "src/web/game/board/progress.tsx",
      "src/web/game/gate.tsx",
      "src/web/game/servers.tsx",
      "src/web/game/heroes.tsx",
      "src/web/fresh.tsx",
      "src/web/folder.tsx",
      "src/web/todo.tsx",
      "src/payments.ts",
      "src/secrets.ts",
      "src/tokens.ts",
      "src/members.tsx",
      ...ICHOR_ENGINE_PATHS,
    ]
    for (const p of mustRefuse) {
      const why = forbiddenSmall([{ status: "M", path: p }])
      need(!!why, `Expected forbiddenSmall to refuse "${p}"`)
    }
    // Exact src/ path rule: non-src path with same basename is not refused by ICHOR_ENGINE_PATHS.
    eq(forbiddenSmall([{ status: "M", path: "docs/quests.md" }]), undefined, "docs/quests.md must not be refused as src/quests.ts")
    for (const p of [
      "src/web/style.css",
      "src/web/accessibility.css",
      "src/web/current.tsx",
      "src/web/game/board-shared.css",
      "src/web/game/quest.css",
      "src/web/game/news.tsx",
      "src/web/game/trophies.tsx",
      "src/status.ts",
      "src/slow-words.ts",
      "docs/ui.md",
    ]) eq(forbiddenSmall([{ status: "M", path: p }]), undefined, `${p} must stay allowed in the fast lane`)
  }

  // 6. extractBlock & parseNameOnlyZ
  {
    const diff = "M\0docs/@diff-end.txt\0D\0notes.txt\0"
    const complete = extractBlock(`@diff-start\0${diff}@diff-end\n`, "@diff-start", "@diff-end")
    need(complete === diff && forbiddenSmall(parseNameStatusZ(complete))?.includes("notes.txt"), "A marker in a path must not hide a deletion.")
    const raw = "@ready\n@head abc\n@qfiles-start\0a.txt\0b dir/c.txt\0@qfiles-end\n"
    const block = extractBlock(raw, "@qfiles-start", "@qfiles-end")
    need(block !== undefined, "extractBlock must find block")
    eq(parseNameOnlyZ(block).join("|"), "a.txt|b dir/c.txt", "parseNameOnlyZ must preserve spaces and all entries")
    eq(extractBlock("@ready\nno markers", "@diff-start", "@diff-end"), undefined, "missing markers must return undefined")
  }

  // 7. allFromSmall chain verification
  {
    const qs = [
      { commit: "c1", onto: "m0" },
      { commit: "c2", onto: "c1" },
      { commit: "c3", onto: "c2" },
    ]
    eq(allFromSmall("c3", "m0", qs), true, "3-hop small chain reaches mergeBase")
    eq(allFromSmall("c1", "m0", qs), true, "1-hop small chain reaches mergeBase")
    eq(allFromSmall("m0", "m0", qs), true, "equal tip and base")
    eq(allFromSmall("c3", "other", qs), false, "broken chain returns false")
    eq(allFromSmall("normal", "m0", qs), false, "non-small tip returns false")
    eq(allFromSmall("a", "m0", [{ commit: "a", onto: "b" }, { commit: "b", onto: "a" }]), false, "cycle must not loop")
  }

  // 8. Medium effort and limit accounting on the allowed model
  {
    eq(withEffort("claudeAgent/claude-opus-5-6:high", "medium"), "claudeAgent/claude-opus-5-6:medium", "high -> medium")
    eq(withEffort("claudeAgent/claude-opus-5-6:low", "medium"), "claudeAgent/claude-opus-5-6:medium", "low -> medium")
    eq(withEffort("claudeAgent/claude-opus-5-6", "medium"), "claudeAgent/claude-opus-5-6", "no effort stays unchanged")
    eq(limitModelOf({ model: "a/b:medium", picked: "a/b:high" }), "a/b:high", "limitModelOf prefers picked")
    eq(limitModelOf({ model: "a/b:medium" }), "a/b:medium", "limitModelOf falls back to model")

    const models = await import("../../src/models.ts")
    const store = await import("../../src/store.ts")
    type Project = import("../../src/types.ts").Project
    const p: Project = store.save("project", {
      id: "p-limit",
      name: "LimitTest",
      url: "https://example.invalid/limit.git",
      branch: "main",
      rule: "any",
      servers: [],
      push: "alone",
      fallback: "auto",
      models: {
        god: "claudeAgent/claude-opus-5-6:medium",
        leader: "claudeAgent/claude-opus-5-6:high",
        party: "claudeAgent/claude-opus-5-6:medium",
        judge: "claudeAgent/claude-opus-5-6:high",
        helper: "claudeAgent/claude-haiku-5-5:low",
      },
      allowed: {
        judge: ["claudeAgent/claude-sonnet-5-6:high"],
      },
    })
    try {
      const first = models.pick(p, "judge")
      need("model" in first && first.model === "claudeAgent/claude-opus-5-6:high", `Expected opus:high, got ${JSON.stringify(first)}`)
      // allow() only accepts allowed models, not the lowered medium effort string.
      eq(models.allow(p, "judge", "claudeAgent/claude-opus-5-6:medium"), undefined, "allow() must not accept unlisted effort")
      const runModel = withEffort(first.model, "medium")
      eq(runModel, "claudeAgent/claude-opus-5-6:medium", "runModel must be medium")
      const run = { server: "s1", thread: "t1", link: "", model: runModel, picked: first.model, started: Date.now() }
      // Spending on run.model alone would loop because pick() checks the allowed model (opus:high).
      models.spent(limitModelOf(run), "Resets in 10m")
      const second = models.pick(p, "judge")
      need("model" in second && second.model === "claudeAgent/claude-sonnet-5-6:high",
        `Limit on allowed model must move pick() to fallback instead of looping, got ${JSON.stringify(second)}`)
    } finally {
      models.clearLimits()
    }
  }

  // 9. GOD <= 400, small ability line present, and god.apply() small + wished behavior
  {
    const prompts = await import("../../src/prompts.ts")
    const god = await import("../../src/god.ts")
    const store = await import("../../src/store.ts")
    need(prompts.GOD.length <= 400 && prompts.GOD_LIMIT === 400, `GOD prompt exceeds 400: ${prompts.GOD.length}`)
    need((prompts.ABILITIES_ORDER as readonly string[]).includes("small"), "ABILITIES_ORDER must include small")
    need(prompts.ABILITIES.small.includes('"small":true'), "ABILITIES.small must describe small:true")
    const totalAbilities = prompts.abilitiesText(prompts.ABILITIES_ORDER).length
    need(totalAbilities <= prompts.ABILITIES_LIMIT && prompts.ABILITIES_LIMIT <= 1_100,
      `Abilities ${totalAbilities} / limit ${prompts.ABILITIES_LIMIT} must fit within 1100`)
    const withoutTodo = prompts.abilitiesText(prompts.ABILITIES_ORDER.filter(key => key !== "todo")).length
    const budget = prompts.ABILITIES_LIMIT - prompts.TODO_ABILITY_LIMIT
    need(withoutTodo <= budget && budget <= 880,
      `Abilities excluding the separately budgeted todo line must fit within ${budget}, got ${withoutTodo}`)

    const p = store.save("project", {
      id: "p-god-small",
      name: "SmallGod",
      url: "https://example.invalid/small.git",
      branch: "main",
      rule: "any",
      servers: [],
      push: "alone",
      models: { god: "a/b:medium", leader: "a/b:high", party: "a/b:medium", judge: "a/b:high", helper: "a/b:low" },
    })
    const n1 = store.save("message", { id: "m-s-000001", project: p.id, from: "you", text: "Change button colour", at: 1_700_000_100_000, note: "open", missed: 0 })
    const n2 = store.save("message", { id: "m-s-000002", project: p.id, from: "you", text: "Make it red", at: 1_700_000_200_000, note: "open", missed: 0 })
    const turn = god.buildTurn(p, [n1, n2], "", { on: false, skills: [] }, undefined)
    need(turn.told.abilities.includes("small") && turn.message.includes("- small:"), "small ability must be sent in empty workspace")

    const fakeRun = { server: "s1", thread: "thr-g1", link: "", model: "a/b:medium", started: Date.now() }
    god.apply(p, [n1, n2], {
      reply: "On it.",
      asks: false,
      notes: [
        { id: n1.id.slice(-6), became: "quest" },
        { id: n2.id.slice(-6), became: "quest" },
      ],
      quests: [{ title: "Red button", goal: "Make the button red", small: true, notes: [n2.id.slice(-6), n1.id.slice(-6)] }],
    }, fakeRun)
    const qSmall = store.all("quest").find(q => q.title === "Red button")
    need(qSmall && qSmall.small === true, `Expected small:true quest, got ${JSON.stringify(qSmall)}`)
    eq(qSmall.wished, 1_700_000_100_000, "wished must be the smallest at of its notes")
    need(!qSmall.hero, "Small quest must not claim a Leader")

    // "it" means the message just before only when the God joined the two and the first one names the work.
    const pair = (first: string, second: string, x: { by?: string; apart?: boolean } = {}) => {
      const at = 1_700_000_200_100 + store.all("message").length * 10
      const a = store.save("message", { id: `m-p-${at}`, project: p.id, from: "you", text: first, at, note: "open", missed: 0 })
      const b = store.save("message", { id: `m-p-${at + 1}`, project: p.id, from: "you", by: x.by, text: second, at: at + 1, note: "open", missed: 0 })
      const title = `Pair ${at}`, ids = [a, b].map(m => m.id.slice(-6))
      god.apply(p, [a, b], { reply: "On it.", asks: false, notes: ids.map(id => ({ id, became: "quest" })),
        quests: [{ title, goal: "Do it", small: true, notes: x.apart ? [ids[1]] : ids }] }, { ...fakeRun, started: at })
      return store.all("quest").find(q => q.title === title)
    }
    need(pair("Add a banner to the start page", "Make it blue")?.small, "A follow-up joined with its request is one small quest")
    need(!pair("Add a banner to the start page", "Make it blue", { apart: true }), "A follow-up that was not joined still asks which quest")
    need(!pair("Thanks", "Make it blue"), "A thank-you names no work, so it still asks")
    need(!pair("Update quest 4 with a banner", "Make it blue"), "A message about a numbered quest names no new work")
    need(!pair("Add a banner to the start page", "Make it blue", { by: "someone" }), "Another person's message is not what it means")

    // When a Leader is named alongside small:true, small must NOT be set.
    const n3 = store.save("message", { id: "m-s-000003", project: p.id, from: "you", text: "Give this to Ada", at: 1_700_000_300_000, note: "open", missed: 0 })
    god.apply(p, [n3], {
      reply: "Sent to Ada.",
      asks: false,
      notes: [{ id: n3.id.slice(-6), became: "quest" }],
      quests: [{ title: "Ada button", goal: "Make it green", small: true, leader: "Ada", notes: [n3.id.slice(-6)] }],
    }, { ...fakeRun, started: fakeRun.started + 1 })
    const qNamed = store.all("quest").find(q => q.title === "Ada button")
    need(qNamed && !qNamed.small && !!qNamed.hero, `Named Leader must prevent small:true: ${JSON.stringify(qNamed)}`)
    eq(qNamed.wished, 1_700_000_300_000, "wished must still be stored on normal quests")
  }

  console.log("All small-quest unit tests passed (path rules, keyboard/key, delete, rename, #41 file, medium effort & allowed-model limit, GOD<=400, small ability, wished).")
} catch (e) {
  console.error(e instanceof Error ? e.stack || e.message : e)
  code = 1
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
