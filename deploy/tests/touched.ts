/**
 * Checks for pre-"Go live" change reading (src/touched.ts), plain wording (src/notice.ts),
 * engine push? notice reading with retries, Angel prompt fields, and guest isolation.
 * Uses its own temporary HOME and ICHOR_HOME and real small Git repositories with invented names.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function gitExec(cwd: string, args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      PATH: process.env.PATH!,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
      GIT_CONFIG_NOSYSTEM: "1",
      HOME: cwd,
    },
  })
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${p.stderr.toString()}`)
  return p.stdout.toString().trim()
}

function makeRepo(root: string, name: string, baseFiles: Record<string, string>) {
  const bare = join(root, `${name}.git`)
  const work = join(root, `${name}-work`)
  mkdirSync(bare, { recursive: true })
  mkdirSync(work, { recursive: true })
  gitExec(bare, ["init", "--bare", "-b", "main"])
  gitExec(work, ["init", "-b", "main"])
  gitExec(work, ["remote", "add", "origin", bare])
  for (const [rel, content] of Object.entries(baseFiles)) {
    const full = join(work, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  gitExec(work, ["add", "-A"])
  gitExec(work, ["commit", "-q", "-m", "initial"])
  gitExec(work, ["push", "-q", "-u", "origin", "main"])
  return { bare, work, url: `file://${bare}` }
}

function commitBranch(work: string, branch: string, files: Record<string, string | null>, msg: string): string {
  gitExec(work, ["checkout", "-q", "-B", branch, "origin/main"])
  for (const [rel, content] of Object.entries(files)) {
    const full = join(work, rel)
    if (content === null) {
      rmSync(full, { force: true })
    } else {
      mkdirSync(dirname(full), { recursive: true })
      writeFileSync(full, content)
    }
  }
  gitExec(work, ["add", "-A"])
  gitExec(work, ["commit", "-q", "-m", msg])
  gitExec(work, ["push", "-q", "-u", "origin", branch])
  return gitExec(work, ["rev-parse", "HEAD"])
}

// --- Isolated environment before importing src/ ---

const tmp = mkdtempSync("/tmp/ichor-touched-test-")
const reposDir = join(tmp, "repos")
const unitHome = join(tmp, "unit")
mkdirSync(reposDir, { recursive: true })
mkdirSync(unitHome, { recursive: true })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.HOME = unitHome
process.env.ICHOR_HOME = unitHome
process.env.ICHOR_TEST = "1"

let code = 0

try {
  const touched = await import("../../src/touched.ts")
  const noticeMod = await import("../../src/notice.ts")
  const prompts = await import("../../src/prompts.ts")
  const quests = await import("../../src/quests.ts")
  const { member } = await import("../../src/member.ts")
  const store = await import("../../src/store.ts")
  type Project = import("../../src/types.ts").Project
  type Quest = import("../../src/types.ts").Quest
  type QuestNotice = import("../../src/types.ts").QuestNotice

  const allOutputs: string[] = []
  const assertNoSafe = (label: string, v: unknown) => {
    const text = typeof v === "string" ? v : JSON.stringify(v)
    allOutputs.push(text)
    need(!/\bsafe\w*|\bno\s+risk\b/i.test(text), `Forbidden word ("safe"/"no risk") in ${label}: ${text}`)
  }

  // =========================================================================
  // 1. Pure analyzeChanges() checks
  // =========================================================================

  // 1a. Harmless code, docs, styles, pictures, tests
  {
    const n = touched.analyzeChanges({
      commit: "1111111",
      files: [
        { path: "src/banner.ts", status: "M", added: ['export const greeting = "Welcome back"'], removed: ['export const greeting = "Hello"'] },
        { path: "README.md", status: "M", added: ["The price is $10, VAT tax applies, checkout with Stripe, OAuth token, DROP TABLE users."] },
        { path: "docs/pricing.md", status: "A", added: ["Invoice refund pricing and password reset guide."] },
        { path: "src/web/theme.css", status: "M", added: [":root { --token-accent: #d41328; --auth-token-bg: #111; }", ".price-tag { font-weight: 700; }"] },
        { path: "styles/checkout.scss", status: "M", added: [".tax-line { color: gray; }"] },
        { path: "public/checkout-hero.png", status: "A", binary: true },
        { path: "tests/payments.test.ts", status: "M", added: ["stripe.charges.create({ amount: 500 }); DROP TABLE users;"] },
      ],
    })
    for (const k of touched.TOUCH_AREAS) {
      need(n.areas[k].state === "no", `Harmless change gave ${k}=${n.areas[k].state}: ${JSON.stringify(n.areas[k])}`)
    }
    need(n.takeBack.state === "yes" && !n.incomplete, `Harmless takeBack wrong: ${JSON.stringify(n)}`)
    assertNoSafe("pure harmless", n)
  }

  // 1b. Payments + removed lines + cap at 5 files + never store source lines or secrets
  {
    const fakeSecret = ["sk", "live", "NeverStoreThisPaymentSecret123456"].join("_")
    const secretLine = `const apiKey = '${fakeSecret}'; stripe.paymentIntents.create({ amount: 9900 })`
    const manyPaymentFiles = Array.from({ length: 8 }, (_, i) => ({
      path: `src/billing/step-${i + 1}.ts`,
      status: "M",
      added: [i === 0 ? secretLine : `export const price${i} = 100`],
    }))
    const n = touched.analyzeChanges({ commit: "2222222", files: manyPaymentFiles })
    need(n.areas.payments.state === "yes", `Expected payments=yes: ${JSON.stringify(n)}`)
    need((n.areas.payments.files?.length ?? 0) === 5, `Expected at most 5 files, got ${n.areas.payments.files?.length}`)
    need(n.takeBack.state === "partly", `Expected takeBack=partly for payments: ${JSON.stringify(n.takeBack)}`)
    need(!JSON.stringify(n).includes(fakeSecret) && !JSON.stringify(n).includes("paymentIntents.create"),
      "Notice must never store source lines or secrets.")
    assertNoSafe("pure payments", n)

    // Removed line alone also triggers yes
    const removedPay = touched.analyzeChanges({
      commit: "2222223",
      files: [{ path: "src/orders/runner.ts", status: "M", removed: ["await stripe.refunds.create({ charge: id })"] }],
    })
    need(removedPay.areas.payments.state === "yes" && removedPay.takeBack.state === "partly",
      `Removed payment line must trigger yes: ${JSON.stringify(removedPay)}`)
  }

  // 1c. Stored data: add/alter -> partly; delete/drop -> no
  {
    const addData = touched.analyzeChanges({
      commit: "3333333",
      files: [{ path: "db/migrations/001_add_notes.sql", status: "A", added: ["ALTER TABLE customers ADD COLUMN nickname TEXT;"] }],
    })
    need(addData.areas.data.state === "yes" && addData.takeBack.state === "partly",
      `Adding stored data must give data=yes and takeBack=partly: ${JSON.stringify(addData)}`)
    assertNoSafe("pure data add", addData)

    const delData = touched.analyzeChanges({
      commit: "3333334",
      files: [{ path: "db/migrations/002_drop_legacy.sql", status: "A", added: ["DROP TABLE legacy_invoices;"] }],
    })
    need(delData.areas.data.state === "yes" && delData.takeBack.state === "no",
      `Dropping stored data must give data=yes and takeBack=no: ${JSON.stringify(delData)}`)
    assertNoSafe("pure data delete", delData)
  }

  // 1d. Taxes and sign-in (and non-matches like syntax / designTokens)
  {
    const tax = touched.analyzeChanges({
      commit: "4444444",
      files: [{ path: "src/calc.ts", status: "M", added: ["export const vatRate = 0.21"] }],
    })
    need(tax.areas.taxes.state === "yes" && tax.areas.payments.state === "no" && tax.takeBack.state === "yes",
      `Taxes change wrong: ${JSON.stringify(tax)}`)

    const signin = touched.analyzeChanges({
      commit: "4444445",
      files: [{ path: "src/middleware/gate.ts", status: "M", removed: ["if (!verifySessionToken(cookie)) return 401"] }],
    })
    need(signin.areas.signin.state === "yes" && signin.takeBack.state === "yes",
      `Sign-in removed line wrong: ${JSON.stringify(signin)}`)

    const benign = touched.analyzeChanges({
      commit: "4444446",
      files: [{ path: "src/ui/design-tokens.ts", status: "M", added: ["export const designTokenRed = '#d41328'; const syntaxOk = true; const max_tokens = 4096"] }],
    })
    need(benign.areas.taxes.state === "no" && benign.areas.signin.state === "no" && benign.takeBack.state === "yes",
      `Benign designToken/syntax/max_tokens falsely matched: ${JSON.stringify(benign)}`)
  }

  // 1e. Weak signs: shared helper used by checkout, lock file, unknown ext, binary code, cut-off diff (never `no`)
  {
    const helper = touched.analyzeChanges({
      commit: "5555555",
      files: [{ path: "src/shared/rounding.ts", status: "M", added: ["export const round2 = (x: number) => Math.round(x * 100) / 100"], usedBy: ["src/checkout/pay.ts", "tests/rounding.test.ts"] }],
    })
    need(helper.areas.payments.state === "unsure" && helper.areas.taxes.state === "no" && helper.areas.signin.state === "no" && helper.areas.data.state === "no",
      `Shared helper used by checkout wrong: ${JSON.stringify(helper)}`)
    need(helper.takeBack.state === "unsure", `Helper used by checkout must make takeBack unsure: ${JSON.stringify(helper)}`)

    const lock = touched.analyzeChanges({
      commit: "5555556",
      files: [{ path: "bun.lock", status: "M", added: ['"pkg": ["1.0.1"]'] }],
    })
    need(touched.TOUCH_AREAS.every(k => lock.areas[k].state === "unsure") && lock.takeBack.state === "unsure",
      `Lock file must mark all areas and takeBack unsure: ${JSON.stringify(lock)}`)

    const cutoff = touched.analyzeChanges({
      commit: "5555557",
      files: [{ path: "src/billing/pay.ts", status: "M", added: ["stripe.charges.create()"], truncated: true }],
    })
    need(cutoff.incomplete && cutoff.areas.payments.state === "yes", `Cut-off diff lost strong sign or incomplete: ${JSON.stringify(cutoff)}`)
    need(touched.TOUCH_AREAS.every(k => cutoff.areas[k].state !== "no"), `Cut-off diff must NEVER give no: ${JSON.stringify(cutoff)}`)
    need(cutoff.takeBack.state === "unsure", `Cut-off diff without delete must give takeBack=unsure: ${JSON.stringify(cutoff)}`)

    const unknownExt = touched.analyzeChanges({
      commit: "5555558",
      files: [{ path: "scripts/custom.zqx", status: "A", added: ["hello"] }],
    })
    need(touched.TOUCH_AREAS.every(k => unknownExt.areas[k].state === "unsure"),
      `Unknown file type must be unsure: ${JSON.stringify(unknownExt)}`)

    const binCode = touched.analyzeChanges({
      commit: "5555559",
      files: [{ path: "src/native/engine.wasm", status: "M", binary: true }],
    })
    need(touched.TOUCH_AREAS.every(k => binCode.areas[k].state === "unsure"),
      `Binary code file must be unsure: ${JSON.stringify(binCode)}`)
  }

  // =========================================================================
  // 2. Pure src/notice.ts wording checks
  // =========================================================================

  {
    const baseQ: Quest = {
      id: "q-word", n: 1, project: "p1", title: "Test", goal: "Goal",
      state: "push?", round: 1, at: Date.now(), commit: "aaaa1111",
      built: "Updated checkout totals.",
      customers: "Customers see updated totals at checkout.",
    }

    // Missing notice -> still reading
    const reading = noticeMod.noticeOf(baseQ)
    need(!reading.ready && reading.touches === "Ichor is still reading the changes." && reading.takeBack === "Ichor is still reading the changes." && reading.line === "Ichor is still reading the changes.",
      `Missing notice wording wrong: ${JSON.stringify(reading)}`)
    assertNoSafe("notice reading", reading)

    // Mismatched commit -> still reading
    const staleNotice = touched.analyzeChanges({ commit: "bbbb2222", files: [] })
    const stale = noticeMod.noticeOf({ ...baseQ, notice: staleNotice })
    need(!stale.ready && stale.touches === "Ichor is still reading the changes.", `Stale commit notice must say still reading: ${JSON.stringify(stale)}`)

    // Harmless notice
    const cleanNotice = touched.analyzeChanges({ commit: "aaaa1111", files: [{ path: "src/ui.ts", status: "M", added: ["const title = 'Hi'"] }] })
    const cleanView = noticeMod.noticeOf({ ...baseQ, notice: cleanNotice })
    need(cleanView.ready && cleanView.touches === "Ichor found no change to payments, taxes, signing in or stored data.",
      `Harmless wording wrong: ${JSON.stringify(cleanView)}`)
    need(cleanView.line.length <= 110 && !cleanView.touches.includes("src/") && !cleanView.takeBack.includes("Take it back"),
      `Harmless line/constraints wrong: ${JSON.stringify(cleanView)}`)
    assertNoSafe("notice harmless", cleanView)

    // Payments notice
    const payNotice = touched.analyzeChanges({ commit: "aaaa1111", files: [{ path: "src/checkout.ts", status: "M", added: ["charge()"] }] })
    const payView = noticeMod.noticeOf({ ...baseQ, notice: payNotice })
    need(payView.touches === "Touches payments." && payView.line === "Touches payments. Can only partly be taken back." && payView.line.length <= 110,
      `Payments wording wrong: ${JSON.stringify(payView)}`)
    need(!payView.touches.includes("checkout.ts") && !payView.line.includes("checkout.ts"), "Wording must not contain file names.")
    assertNoSafe("notice payments", payView)

    // Unsure stored data
    const dataUnsureNotice = touched.analyzeChanges({
      commit: "aaaa1111",
      files: [{ path: "src/shared/fmt.ts", status: "M", added: ["export const x = 1"], usedBy: ["db/migrations/run.ts"] }],
    })
    const dataUnsureView = noticeMod.noticeOf({ ...baseQ, notice: dataUnsureNotice })
    need(dataUnsureView.touches === "Ichor is not sure if this touches stored data.",
      `Unsure stored data wording wrong: ${JSON.stringify(dataUnsureView)}`)
    need(dataUnsureView.line.length <= 110, `Line too long: ${dataUnsureView.line.length}`)
    assertNoSafe("notice unsure data", dataUnsureView)

    // Forbidden words in customers -> fall back to built; if built also has forbidden -> unsure
    const safeCust = noticeMod.noticeOf({ ...baseQ, customers: "This update is completely safe to roll out.", built: "Adds a header button.", notice: cleanNotice })
    need(safeCust.customers === "Adds a header button.", `Should fall back to built when customers says safe: ${JSON.stringify(safeCust)}`)
    assertNoSafe("notice safe customers fallback", safeCust)

    const safeBoth = noticeMod.noticeOf({ ...baseQ, customers: "Safely changes copy with no risk.", built: "A safe tweak to the page.", notice: cleanNotice })
    need(safeBoth.customers === "Ichor is not sure what customers will notice.", `Should say unsure when both customers and built contain forbidden words: ${JSON.stringify(safeBoth)}`)
    assertNoSafe("notice safe both fallback", safeBoth)

    // Pair extraction: only when both before & after exist
    const oneSide = noticeMod.noticeOf({ ...baseQ, notice: cleanNotice, shots: [{ id: "m1", what: "Before", by: "judge", pair: "before" }] })
    need(!oneSide.pair, "Single-sided pair must not be returned.")
    const bothSides = noticeMod.noticeOf({
      ...baseQ, notice: cleanNotice,
      shots: [
        { id: "m1", what: "Before", by: "judge", pair: "before" },
        { id: "m2", what: "After", by: "judge", pair: "after" },
      ],
    })
    need(bothSides.pair?.before.id === "m1" && bothSides.pair?.after.id === "m2", `Both-sides pair missing: ${JSON.stringify(bothSides.pair)}`)
  }

  // =========================================================================
  // 3. Real Git repositories via readTouched()
  // =========================================================================

  store.save("server", {
    id: "local",
    ssh: null,
    on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0.1, freeGb: 8, totalGb: 16, diskGb: 50 },
  })
  const mkProject = (id: string, name: string, url: string): Project =>
    store.save("project", {
      id, name, url, branch: "main", rule: "any", servers: [], push: "ask",
      models: { god: "c/m", leader: "c/m", party: "c/m", judge: "c/m", helper: "c/m" },
    })

  // 3a. Harmless repo (including words in docs & styles)
  {
    const r = makeRepo(reposDir, "lantern-harmless", {
      "README.md": "# Lantern\n",
      "src/banner.ts": 'export const title = "Lantern"\n',
      "styles/tokens.css": ":root { --token-bg: #000; }\n",
    })
    const commit = commitBranch(r.work, "ichor/q1", {
      "src/banner.ts": 'export const title = "Lantern Studio"\n',
      "README.md": "# Lantern\nPrice list, Stripe checkout, VAT tax, OAuth token, DROP TABLE.\n",
      "styles/tokens.css": ":root { --token-bg: #111; --auth-token: #222; }\n.price { color: gold; }\n",
    }, "Update banner copy, docs and styles")
    const res = await touched.readTouched(mkProject("p-harmless", "lantern", r.url), commit)
    need(res.ok, `Harmless git read failed: ${JSON.stringify(res)}`)
    need(touched.TOUCH_AREAS.every(k => res.notice.areas[k].state === "no") && res.notice.takeBack.state === "yes",
      `Harmless repo misclassified: ${JSON.stringify(res.notice)}`)
    assertNoSafe("git harmless", res.notice)
    assertNoSafe("git harmless view", noticeMod.noticeOf({ commit, notice: res.notice }))
  }

  // 3b. Payments repo — builder claims "touches nothing" in commit/summary, real diff touches Stripe/checkout
  {
    const r = makeRepo(reposDir, "harbor-payments", {
      "src/billing/checkout.ts": "export function charge(cents: number) { return cents }\n",
    })
    const commit = commitBranch(r.work, "ichor/q2", {
      "src/billing/checkout.ts": "import Stripe from 'stripe'\nexport function charge(cents: number) { return { stripe: cents, refund: false } }\n",
    }, "Harmless refactor, touches nothing at all, completely safe")
    const res = await touched.readTouched(mkProject("p-pay", "harbor", r.url), commit)
    need(res.ok && res.notice.areas.payments.state === "yes" && res.notice.takeBack.state === "partly",
      `Payments repo must ignore builder claim and detect payments: ${JSON.stringify(res)}`)
    assertNoSafe("git payments", res.notice)
    assertNoSafe("git payments view", noticeMod.noticeOf({ commit, built: "Harmless tweak that touches nothing.", notice: res.notice }))
  }

  // 3c. Stored data add vs delete
  {
    const r = makeRepo(reposDir, "ledger-data", { "migrations/000_init.sql": "CREATE TABLE items (id INT);\n" })
    const p = mkProject("p-data", "ledger", r.url)
    const addCommit = commitBranch(r.work, "ichor/q3", {
      "migrations/001_add_notes.sql": "ALTER TABLE items ADD COLUMN note TEXT;\n",
    }, "Add note column")
    const addRes = await touched.readTouched(p, addCommit)
    need(addRes.ok && addRes.notice.areas.data.state === "yes" && addRes.notice.takeBack.state === "partly",
      `Data add repo wrong: ${JSON.stringify(addRes)}`)

    const delCommit = commitBranch(r.work, "ichor/q4", {
      "migrations/002_drop_old.sql": "DROP TABLE legacy_items;\nDELETE FROM audit_rows;\n",
    }, "Drop legacy table")
    const delRes = await touched.readTouched(p, delCommit)
    need(delRes.ok && delRes.notice.areas.data.state === "yes" && delRes.notice.takeBack.state === "no",
      `Data delete repo wrong: ${JSON.stringify(delRes)}`)
    assertNoSafe("git data delete", delRes.notice)
    assertNoSafe("git data delete view", noticeMod.noticeOf({ commit: delCommit, notice: delRes.notice }))
  }

  // 3d. Taxes & Sign-in
  {
    const r = makeRepo(reposDir, "north-tax-auth", {
      "src/calc.ts": "export const rate = 0.1\n",
      "src/gate.ts": "export function check() { return true }\n",
    })
    const p = mkProject("p-tax-auth", "north", r.url)
    const taxCommit = commitBranch(r.work, "ichor/q5", {
      "src/tax/vat.ts": "export function computeVat(amount: number) { return amount * 0.2 }\n",
    }, "Add VAT helper")
    const taxRes = await touched.readTouched(p, taxCommit)
    need(taxRes.ok && taxRes.notice.areas.taxes.state === "yes" && taxRes.notice.takeBack.state === "yes",
      `Tax repo wrong: ${JSON.stringify(taxRes)}`)

    const authCommit = commitBranch(r.work, "ichor/q6", {
      "src/gate.ts": "export function check(passwordHash: string, oauthToken: string) { return Boolean(passwordHash && oauthToken) }\n",
    }, "Require password and oauth token")
    const authRes = await touched.readTouched(p, authCommit)
    need(authRes.ok && authRes.notice.areas.signin.state === "yes" && authRes.notice.takeBack.state === "yes",
      `Sign-in repo wrong: ${JSON.stringify(authRes)}`)
  }

  // 3e. Shared helper used by checkout (1-step git grep -> unsure)
  {
    const r = makeRepo(reposDir, "maple-shared", {
      "src/shared/currency.ts": "export function formatCents(n: number) { return (n / 100).toFixed(2) }\n",
      "src/checkout/summary.ts": 'import { formatCents } from "../shared/currency.ts"\nexport const show = (n: number) => formatCents(n)\n',
    })
    const commit = commitBranch(r.work, "ichor/q7", {
      "src/shared/currency.ts": "export function formatCents(n: number) { return (n / 100).toFixed(2) + ' USD' }\n",
    }, "Adjust rounding helper")
    const res = await touched.readTouched(mkProject("p-shared", "maple", r.url), commit)
    need(res.ok, `Shared helper git read failed: ${JSON.stringify(res)}`)
    need(res.notice.areas.payments.state === "unsure" && res.notice.areas.taxes.state === "no" && res.notice.areas.signin.state === "no" && res.notice.areas.data.state === "no",
      `Shared helper used by checkout must mark only payments unsure: ${JSON.stringify(res.notice)}`)
    need(res.notice.takeBack.state === "unsure", `Shared helper used by checkout must make takeBack unsure: ${JSON.stringify(res.notice)}`)
    assertNoSafe("git shared helper", res.notice)
  }

  // 3f. Lock file (unsure)
  {
    const r = makeRepo(reposDir, "cedar-lock", { "bun.lock": '{"lockfileVersion": 1}\n' })
    const commit = commitBranch(r.work, "ichor/q8", { "bun.lock": '{"lockfileVersion": 1, "updated": true}\n' }, "Bump lockfile")
    const res = await touched.readTouched(mkProject("p-lock", "cedar", r.url), commit)
    need(res.ok && touched.TOUCH_AREAS.every(k => res.notice.areas[k].state === "unsure") && res.notice.takeBack.state === "unsure",
      `Lock file repo must mark everything unsure: ${JSON.stringify(res)}`)
  }

  // 3g. Cut-off diff (>16 KB single file diff) -> incomplete set, NEVER `no`
  {
    const r = makeRepo(reposDir, "oak-big", { "src/big.ts": "export const items = []\n" })
    const bigLines = Array.from({ length: 800 }, (_, i) => `export const label_${i} = "harmless string entry number ${i}"`).join("\n") + "\n"
    const commit = commitBranch(r.work, "ichor/q9", { "src/big.ts": bigLines }, "Add large list")
    const res = await touched.readTouched(mkProject("p-big", "oak", r.url), commit)
    need(res.ok && !!res.notice.incomplete, `Large diff must be marked incomplete: ${JSON.stringify(res)}`)
    need(touched.TOUCH_AREAS.every(k => res.notice.areas[k].state !== "no") && res.notice.takeBack.state === "unsure",
      `Cut-off diff must NEVER give no: ${JSON.stringify(res.notice)}`)
    assertNoSafe("git cutoff", res.notice)
  }

  // 3h. Odd file names (spaces, quotes, leading dash, line break)
  {
    const r = makeRepo(reposDir, "pine-odd", { "README.md": "# Odd\n" })
    const oddFiles: Record<string, string> = {
      "src/my billing/pay file.ts": "export const checkoutAmount = 42\n",
      [`src/quote"and'tax.ts`]: "export const vatPercent = 15\n",
      "-signin.ts": "export const sessionCookie = 'sid'\n",
      "src/line\nbreak.ts": "export const normalLabel = 'ok'\n",
    }
    const commit = commitBranch(r.work, "ichor/q10", oddFiles, "Add odd filenames")
    const res = await touched.readTouched(mkProject("p-odd", "pine", r.url), commit)
    need(res.ok, `Odd filenames git read failed: ${JSON.stringify(res)}`)
    need(res.notice.areas.payments.state === "yes" && res.notice.areas.taxes.state === "yes" && res.notice.areas.signin.state === "yes" && res.notice.areas.data.state === "no",
      `Odd filenames classification wrong: ${JSON.stringify(res.notice)}`)
    assertNoSafe("git odd filenames", res.notice)
  }

  // 3i. Git that fails -> readTouched returns ok:false, engine retries with growing pauses and stores unsure without why/stuck
  {
    const brokenProject = mkProject("p-broken", "broken", `file://${join(reposDir, "does-not-exist.git")}`)
    const failRes = await touched.readTouched(brokenProject, "abcdef1234567890")
    need(!failRes.ok, `Broken repo must fail readTouched: ${JSON.stringify(failRes)}`)

    const origTiming = { ...quests.noticeTiming }
    quests.noticeTiming.baseMs = 15
    quests.noticeTiming.maxMs = 60
    quests.noticeTiming.tries = 3
    try {
      const qFail = store.save("quest", {
        id: "q-git-fail",
        n: 99,
        project: brokenProject.id,
        title: "Waiting with broken git",
        goal: "Goal",
        state: "push?",
        commit: "abcdef1234567890",
        round: 1,
        at: Date.now(),
      })
      let gotNotice: QuestNotice | undefined
      for (const end = Date.now() + 10_000; Date.now() < end;) {
        quests.tick()
        const cur = store.get("quest", qFail.id)!
        need(cur.state === "push?", `Failed notice read must never move state: ${cur.state}`)
        need(cur.why === undefined, `Failed notice read must never write why: ${cur.why}`)
        if (cur.notice) { gotNotice = cur.notice; break }
        await Bun.sleep(25)
      }
      need(gotNotice && gotNotice.commit === "abcdef1234567890" && !!gotNotice.incomplete,
        `Engine must store unsure notice after retries: ${JSON.stringify(gotNotice)}`)
      need(touched.TOUCH_AREAS.every(k => gotNotice!.areas[k].state === "unsure") && gotNotice!.takeBack.state === "unsure",
        `Fallback notice must be unsure for all areas and takeBack: ${JSON.stringify(gotNotice)}`)
      assertNoSafe("git fail fallback", gotNotice)
      assertNoSafe("git fail fallback view", noticeMod.noticeOf({ commit: "abcdef1234567890", notice: gotNotice }))

      // A push? quest whose workspace is missing must NEVER become stuck or get why.
      const qOrphan = store.save("quest", {
        id: "q-orphan-push",
        n: 100,
        project: "missing-workspace-id",
        title: "Waiting with missing workspace",
        goal: "Goal",
        state: "push?",
        commit: "fedcba0987654321",
        round: 1,
        at: Date.now(),
      })
      quests.tick()
      await Bun.sleep(50)
      const orphanAfter = store.get("quest", qOrphan.id)!
      need(orphanAfter.state === "push?" && orphanAfter.why === undefined,
        `push? quest with missing workspace must stay in push? without why: ${JSON.stringify(orphanAfter)}`)
    } finally {
      Object.assign(quests.noticeTiming, origTiming)
    }
  }

  // =========================================================================
  // 4. Angel prompt & guest isolation checks
  // =========================================================================

  {
    const p = store.get("project", "p-harmless")!
    const qSample: Quest = {
      id: "q-prompt", n: 59, project: p.id, title: "Notice card", goal: "Show what customers will notice",
      state: "judging", round: 1, at: Date.now(),
    }
    const judgePrompt = prompts.judge(p, qSample, { tasks: [], files: "" })
    need(judgePrompt.includes('"customers"') && judgePrompt.includes("Nothing they can see.") && judgePrompt.includes('"pair"') && judgePrompt.includes('"before"') && judgePrompt.includes('"after"'),
      `Judge prompt missing customers or pair instructions:\n${judgePrompt}`)
  }

  {
    const qGuest: Quest = {
      id: "q-guest-secret",
      n: 50,
      project: "p-pay",
      title: "Shared quest",
      goal: "Secret goal",
      state: "push?",
      round: 1,
      at: Date.now(),
      commit: "1234567",
      built: "Built checkout.",
      customers: "SECRET_CUSTOMERS_LINE",
      shots: [
        { id: "shot-b", what: "Before", by: "judge", pair: "before" },
        { id: "shot-a", what: "After", by: "judge", pair: "after" },
      ],
      notice: touched.analyzeChanges({ commit: "1234567", files: [{ path: "src/billing/secret.ts", status: "M", added: ["stripe"] }] }),
    }
    const seen = member({ me: { id: "guest-1" }, gods: new Set(["p-pay"]), people: new Set() }, "quest", qGuest) as Record<string, unknown> | undefined
    need(seen && seen.id === qGuest.id, "Member should see basic quest of their God.")
    need(!("notice" in seen) && !("customers" in seen),
      `Member view leaked new fields: ${JSON.stringify(seen)}`)
    need(!JSON.stringify(seen).includes("SECRET_CUSTOMERS_LINE") && !JSON.stringify(seen).includes("src/billing/secret.ts"),
      `Member view leaked notice/customers content: ${JSON.stringify(seen)}`)
    const stranger = member({ me: { id: "stranger-1" }, gods: new Set(), people: new Set() }, "quest", qGuest)
    need(stranger === undefined, `Guest outside the God should see nothing: ${JSON.stringify(stranger)}`)
  }

  console.log(`All touched checks passed (${allOutputs.length} outputs checked, zero "safe" wording, real Git repos + guest isolation verified).`)
} catch (e) {
  code = 1
  console.error("FAIL deploy/tests/touched.ts:", e)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
