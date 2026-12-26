/**
 * Regression checks for pre-"Go live" change reading (src/touched.ts & src/notice.ts):
 * 1. Deleting orders with ordinary database code (Drizzle, Prisma, Knex, TypeORM/repo,
 *    Sequelize/ActiveRecord, Mongoose, Supabase, Django, store/collection, multi-line SQL,
 *    interpolated SQL) marks stored data as touched and takeBack as "no" — never
 *    "No stored data or payments are touched."
 * 2. Ordinary non-delete DB writes (insert/update/query) mark stored data as touched
 *    and takeBack as "partly", while harmless in-memory Map/Set/DOM removals stay "no".
 * 3. Changes that Git cannot read (missing/corrupt blob object in repo, symlink change,
 *    commit already at origin/main base) never report "No stored data or payments are touched":
 *    they report unsure (or fail readTouched cleanly).
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"

// Programs that Ichor starts see the home this process began with, not one that is set later. So the test starts itself again in a home of its own.
if (!process.env.ICHOR_GAPS_HOME) {
  const own = mkdtempSync("/tmp/ichor-gaps-home-")
  const child = Bun.spawnSync([process.execPath, import.meta.path], { env: { ...process.env, HOME: own, ICHOR_HOME: own, ICHOR_GAPS_HOME: own, PATH: `${dirname(process.execPath)}:${process.env.PATH}` }, stdout: "inherit", stderr: "inherit" })
  rmSync(own, { recursive: true, force: true })
  process.exit(child.exitCode ?? 1)
}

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
  return { bare, work, url: `file://${bare}`, mainCommit: gitExec(work, ["rev-parse", "HEAD"]) }
}

function commitBranch(work: string, branch: string, files: Record<string, string>, msg: string): string {
  gitExec(work, ["checkout", "-q", "-B", branch, "origin/main"])
  for (const [rel, content] of Object.entries(files)) {
    const full = join(work, rel)
    mkdirSync(dirname(full), { recursive: true })
    writeFileSync(full, content)
  }
  gitExec(work, ["add", "-A"])
  gitExec(work, ["commit", "-q", "-m", msg])
  gitExec(work, ["push", "-q", "-u", "origin", branch])
  return gitExec(work, ["rev-parse", "HEAD"])
}

const tmp = mkdtempSync("/tmp/ichor-touched-gaps-")
const reposDir = join(tmp, "repos")
const unitHome = process.env.HOME!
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
  const store = await import("../../src/store.ts")
  type Project = import("../../src/types.ts").Project

  const NEVER_CLAIM = "No stored data or payments are touched"

  // 1. Ordinary database code deleting orders (pure analyzeChanges + noticeOf)
  const deleteCases: { name: string; path: string; added: string[] }[] = [
    { name: "drizzle db.delete", path: "src/orders.ts", added: ["await db.delete(orders).where(eq(orders.id, orderId))"] },
    { name: "prisma order.delete", path: "src/orders.ts", added: ["await prisma.order.delete({ where: { id: orderId } })"] },
    { name: "knex multiline del", path: "src/orders.ts", added: ['await knex("orders")', '  .where("status", "cancelled")', "  .del()"] },
    { name: "kysely deleteFrom", path: "src/orders.ts", added: ['await db.deleteFrom("orders").where("id", "=", id).execute()'] },
    { name: "repo delete", path: "src/service.ts", added: ["await orderRepo.delete(id)"] },
    { name: "repository remove", path: "src/service.ts", added: ["await orderRepository.remove(order)"] },
    { name: "sequelize destroy", path: "src/jobs/cleanup.ts", added: ["await Order.destroy({ where: { id } })"] },
    { name: "mongoose deleteOne", path: "src/jobs/cleanup.ts", added: ["await Order.deleteOne({ _id: id })"] },
    { name: "supabase delete", path: "src/orders.ts", added: ['await supabase.from("orders").delete().eq("id", id)'] },
    { name: "django filter delete", path: "app/cleanup.py", added: ["Order.objects.filter(expired=True).delete()"] },
    { name: "sqlalchemy session delete", path: "app/cleanup.py", added: ["session.delete(order)"] },
    { name: "store delete", path: "src/orders.ts", added: ['store.delete("orders", orderId)'] },
    { name: "bare del store", path: "src/orders.ts", added: ['del("orders", orderId)'] },
    { name: "multiline sql delete", path: "src/cleanup.ts", added: ["const q = `", "  DELETE", "  FROM orders", "  WHERE created_at < $1", "`"] },
    { name: "interpolated sql delete", path: "src/cleanup.ts", added: ["db.prepare(`DELETE FROM ${table} WHERE id = ?`).run(id)"] },
  ]

  for (const c of deleteCases) {
    const n = touched.analyzeChanges({ commit: "aaaa1111", files: [{ path: c.path, status: "M", added: c.added }] })
    const v = noticeMod.noticeOf({ commit: "aaaa1111", notice: n })
    need(n.areas.data.state === "yes", `${c.name}: expected data=yes, got ${JSON.stringify(n.areas.data)}`)
    need(n.takeBack.state === "no", `${c.name}: expected takeBack=no, got ${JSON.stringify(n.takeBack)}`)
    need(!v.takeBack.includes(NEVER_CLAIM), `${c.name}: takeBack falsely claimed no data touched: "${v.takeBack}"`)
  }

  // Ordinary non-delete DB writes -> data=yes, takeBack=partly
  const writeCases: { name: string; path: string; added: string[] }[] = [
    { name: "drizzle insert", path: "src/orders.ts", added: ["await db.insert(orders).values({ id, total })"] },
    { name: "prisma update", path: "src/orders.ts", added: ["await prisma.order.update({ where: { id }, data: { status } })"] },
    { name: "multiline sql update", path: "src/orders.ts", added: ["await pool.query(`", "  UPDATE orders", "  SET status = $1", "`, [status])"] },
  ]
  for (const c of writeCases) {
    const n = touched.analyzeChanges({ commit: "bbbb1111", files: [{ path: c.path, status: "M", added: c.added }] })
    need(n.areas.data.state === "yes" && n.takeBack.state === "partly",
      `${c.name}: expected data=yes & takeBack=partly, got ${JSON.stringify(n)}`)
  }

  // Harmless in-memory JS Map/Set/DOM removals must stay "no" / takeBack="yes"
  {
    const n = touched.analyzeChanges({
      commit: "cccc1111",
      files: [{
        path: "src/ui/list.ts",
        status: "M",
        added: [
          "// truncate title to fit on phone",
          "// delete item from list",
          "busy.delete(key)",
          "seen.delete(id)",
          "el.remove()",
          'headers.delete("x-draft")',
          'localStorage.removeItem("draft")',
        ],
      }],
    })
    need(touched.TOUCH_AREAS.every(k => n.areas[k].state === "no") && n.takeBack.state === "yes",
      `Harmless in-memory removals falsely triggered: ${JSON.stringify(n)}`)
  }

  // Defense-in-depth in noticeOf: incomplete or unsure data/payments may never say "No stored data or payments are touched."
  {
    const badNotice = {
      commit: "dddd1111",
      at: Date.now(),
      areas: {
        payments: { state: "no" as const, reason: "No payment changes found." },
        taxes: { state: "no" as const, reason: "No tax changes found." },
        signin: { state: "no" as const, reason: "No sign-in changes found." },
        data: { state: "unsure" as const, reason: "Could not read all changes completely." },
      },
      takeBack: { state: "yes" as const, reason: "No stored data or payments are touched." },
      incomplete: "Could not read all changes from Git.",
    }
    const v = noticeMod.noticeOf({ commit: "dddd1111", notice: badNotice })
    need(v.takeBackState === "unsure" && !v.takeBack.includes(NEVER_CLAIM),
      `noticeOf must refuse to say no data touched when incomplete/unsure: ${JSON.stringify(v)}`)
  }

  // 2. Real Git repositories via readTouched()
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

  // 2a. Real Git repo deleting orders with ordinary Drizzle code
  {
    const r = makeRepo(reposDir, "orders-del", {
      "src/orders.ts": "export function listOrders() { return [] }\n",
    })
    const commit = commitBranch(r.work, "ichor/q1", {
      "src/orders.ts": "export async function cancelOrder(db: any, orders: any, eq: any, id: string) {\n  await db.delete(orders).where(eq(orders.id, id))\n}\n",
    }, "Delete cancelled orders")
    const res = await touched.readTouched(mkProject("p-orders-del", "orders-del", r.url), commit)
    need(res.ok, `Real orders delete readTouched failed: ${JSON.stringify(res)}`)
    const v = noticeMod.noticeOf({ commit, notice: res.notice })
    need(res.notice.areas.data.state === "yes" && res.notice.takeBack.state === "no",
      `Real orders delete misclassified: ${JSON.stringify(res.notice)}`)
    need(!v.takeBack.includes(NEVER_CLAIM), `Real orders delete view falsely claimed no data touched: ${JSON.stringify(v)}`)
  }

  // 2b. Real Git repo where a changed file's blob cannot be read by Git (missing loose blob -> exit 128 on per-file diff)
  {
    const r = makeRepo(reposDir, "corrupt-blob", {
      "src/app.ts": "export const version = 1\n",
    })
    const commit = commitBranch(r.work, "ichor/q2", {
      "src/app.ts": "export const version = 2\n",
    }, "Bump version")
    const proj = mkProject("p-corrupt-blob", "corrupt-blob", r.url)
    // Prime the cached clone so origin/ichor/q2 is already fetched.
    const first = await touched.readTouched(proj, commit)
    need(first.ok, `Priming readTouched failed: ${JSON.stringify(first)}`)

    // Unpack any packfiles in the cached clone so we can delete the changed blob cleanly
    // while keeping commit & tree objects intact (so git fetch & merge-base succeed, per-file diff fails).
    const cloneDir = join(unitHome, "ichor", "git", proj.id)
    const packDir = join(cloneDir, ".git", "objects", "pack")
    if (existsSync(packDir)) {
      const packs = readdirSync(packDir).filter(f => f.endsWith(".pack"))
      for (const packFile of packs) {
        const movedPack = join(tmp, packFile)
        const idxFile = packFile.replace(/\.pack$/, ".idx")
        renameSync(join(packDir, packFile), movedPack)
        rmSync(join(packDir, idxFile), { force: true })
        const unpacked = Bun.spawnSync(["git", "unpack-objects", "-q"], {
          cwd: cloneDir,
          stdin: readFileSync(movedPack),
          stdout: "pipe",
          stderr: "pipe",
        })
        rmSync(movedPack, { force: true })
        if (unpacked.exitCode !== 0) throw new Error(`git unpack-objects failed: ${unpacked.stderr.toString()}`)
      }
    }

    const blobSha = gitExec(r.work, ["rev-parse", `${commit}:src/app.ts`])
    const relObj = join("objects", blobSha.slice(0, 2), blobSha.slice(2))
    const cloneObj = join(cloneDir, ".git", relObj)
    // Whether the object lies loose here depends on how this version of Git fetched it, so what counts is that it cannot be read afterwards.
    rmSync(cloneObj, { force: true })
    const still = Bun.spawnSync(["git", "cat-file", "-e", blobSha], { cwd: cloneDir, env: { ...process.env, GIT_NO_LAZY_FETCH: "1" }, stdout: "ignore", stderr: "ignore" })
    need(still.exitCode !== 0, `The blob ${blobSha} can still be read, so nothing is broken here`)

    const res = await touched.readTouched(proj, commit)
    if (res.ok) {
      const v = noticeMod.noticeOf({ commit, notice: res.notice })
      need(Boolean(res.notice.incomplete), `Unreadable blob diff must set incomplete: ${JSON.stringify(res.notice)}`)
      need(touched.TOUCH_AREAS.every(k => res.notice.areas[k].state === "unsure"),
        `Unreadable blob diff must mark all areas unsure: ${JSON.stringify(res.notice)}`)
      need(res.notice.takeBack.state === "unsure" && !v.takeBack.includes(NEVER_CLAIM),
        `Unreadable blob diff must say unsure, never no data touched: ${JSON.stringify(v)}`)
    }
  }

  // 2c. Real Git repo with a symlink change (mode 120000) -> Git diff cannot inspect target contents -> unsure
  {
    const r = makeRepo(reposDir, "symlink-change", {
      "README.md": "# Symlink\n",
    })
    gitExec(r.work, ["checkout", "-q", "-B", "ichor/q3", "origin/main"])
    mkdirSync(join(r.work, "src"), { recursive: true })
    symlinkSync("../db/orders.ts", join(r.work, "src", "link.ts"))
    gitExec(r.work, ["add", "-A"])
    gitExec(r.work, ["commit", "-q", "-m", "Add symlink"])
    gitExec(r.work, ["push", "-q", "-u", "origin", "ichor/q3"])
    const commit = gitExec(r.work, ["rev-parse", "HEAD"])

    const res = await touched.readTouched(mkProject("p-symlink", "symlink", r.url), commit)
    need(res.ok, `Symlink readTouched failed: ${JSON.stringify(res)}`)
    const v = noticeMod.noticeOf({ commit, notice: res.notice })
    need(touched.TOUCH_AREAS.every(k => res.notice.areas[k].state === "unsure") && res.notice.takeBack.state === "unsure",
      `Symlink change must be unsure: ${JSON.stringify(res.notice)}`)
    need(!v.takeBack.includes(NEVER_CLAIM), `Symlink view must never claim no data touched: ${JSON.stringify(v)}`)
  }

  // 2d. Commit already at origin/main base (base === full_commit) -> cannot tell quest changes -> unsure
  {
    const r = makeRepo(reposDir, "same-base", {
      "src/app.ts": "export const x = 1\n",
    })
    const res = await touched.readTouched(mkProject("p-same-base", "same-base", r.url), r.mainCommit)
    need(res.ok, `Same-base readTouched failed: ${JSON.stringify(res)}`)
    const v = noticeMod.noticeOf({ commit: r.mainCommit, notice: res.notice })
    need(Boolean(res.notice.incomplete) && res.notice.takeBack.state === "unsure" && !v.takeBack.includes(NEVER_CLAIM),
      `Commit equal to origin/main must be unsure, never no data touched: ${JSON.stringify(res.notice)}`)
  }

  console.log(`All touched-gaps regression checks passed (${deleteCases.length} delete patterns, ${writeCases.length} write patterns, unreadable Git blob, symlink, and same-base).`)
} catch (e) {
  code = 1
  console.error("FAIL deploy/tests/touched-gaps.ts:", e)
} finally {
  rmSync(tmp, { recursive: true, force: true })
}
process.exit(code)
