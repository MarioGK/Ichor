/** Tests src/undo-data.ts: whether a change touched stored data or payments, one case or more for each rule. */
import { undoTouches, type UndoFile, type UndoTouch } from "../../src/undo-data.ts"

let cases = 0
function check(what: string, files: UndoFile[], data: UndoTouch, payments: UndoTouch, whole = true) {
  const got = undoTouches(files, whole)
  cases++
  if (got.data !== data || got.payments !== payments)
    throw new Error(`${what}: expected data ${data}, payments ${payments}; got data ${got.data}, payments ${got.payments}`)
}
const file = (path: string, ...lines: string[]): UndoFile => ({ path, lines })
const code = (...lines: string[]) => file("src/a.ts", ...lines)

// Rule 1: harmless files count for nothing, whatever their lines say.
for (const path of ["README.md", "docs/a.mdx", "a.txt", "a.rst", "a.css", "a.scss", "a.less", "img/a.png", "a.svg", "f/a.woff2", "a.mp3", "a.mp4",
  ".gitignore", "x/.editorconfig", "test/a.ts", "deploy/tests/a.ts", "src/__tests__/a.ts", "spec/a.rb", "fixtures/seed.sql", "src/billing.test.ts", "src/db.spec.ts"])
  check(`harmless ${path}`, [file(path, "DROP TABLE users", "stripe checkout")], "no", "no")
check("a harmless binary picture", [{ path: "a.png", binary: true, lines: [] }], "no", "no")

// A renamed file is judged by both names.
check("renamed away from a migration", [{ path: "docs/old.md", old: "migrations/1.ts", lines: [] }], "yes", "no")
check("renamed away from billing", [{ path: "src/a.test.ts", old: "src/billing.ts", lines: [] }], "no", "yes")
check("renamed between harmless names", [{ path: "b.md", old: "a.md", lines: [] }], "no", "no")

// Rule 2: data by path.
for (const path of ["a.sql", "prisma/x.prisma", "db/migrations/1.ts", "src/migrate.ts", "alembic/v.py",
  "flyway/a.java", "liquibase/a.java", "drizzle/meta.ts", "src/userMigration.ts", "src/schema.ts", "db/schema.rb"])
  check(`data path ${path}`, [file(path)], "yes", "no")
for (const path of ["data/app.db", "a.sqlite", "a.sqlite3"]) check(`database file ${path}`, [file(path)], "yes", "unsure")
check("debit is not db", [file("src/debit.ts")], "no", "no")

// Rule 3: data by a line.
for (const line of ["CREATE TABLE users (id int)", "alter table users add x int", "DROP TABLE users", "ADD COLUMN age int", "drop column age", "RENAME COLUMN a TO b",
  "INSERT INTO users VALUES (1)", "UPDATE users SET a = 1", "DELETE FROM users", "TRUNCATE users",
  "await q.createTable('a')", "addColumn('a', 'b')", "dropTable('a')", "x.insertMany(rows)", "x.updateMany({})", "x.deleteMany({})", "x.bulkWrite(ops)",
  "await db.insert(users).values(row)", "tx.update(users)", "await prisma.user.create({ data })", "knex('users').insert(row)", "database.upsert(a)",
  "this.userRepository.save(user)", "repo.remove(a)", "store.put(a)", "collection.delete(id)", "await redis.set('a', 1)", "supabase.from('a').insert(row)",
  "firestore.collection('a').doc(id).set(x)", "mongo.users.remove(q)", "userDb.set(a)", "sessionStore.set(a)", "usersRepo.create(a)", "itemsCollection.update(a)"])
  check(`data line ${line}`, [code(line)], "yes", "no")
check("a chain over two lines", [code("await db", "  .insert(users)")], "yes", "no")
check("SQL over two lines", [code("UPDATE users", "SET name = ?")], "yes", "no")
for (const line of ["localStorage.setItem('a', b)", "sessionStorage.removeItem('a')", "const m = new Map(); m.set(a, b)", "const s = new Set(); s.delete(a)",
  "ctx.save()", "className=\"truncate\""])
  check(`no stored data: ${line}`, [code(line)], "no", "no")

check("a quoted truncate may be SQL or a style", [code("run('truncate users')")], "unsure", "no")

// Rule 4: other calls on a store, and store-like paths.
for (const line of ["await db.query(text)", "store.getState()", "prisma.$transaction(work)", "  .insert(row)"])
  check(`unsure line ${line}`, [code(line)], "unsure", "no")
for (const path of ["src/store.ts", "src/storage/a.ts", "src/repo.ts", "src/repository/a.ts", "src/database.ts", "src/db.ts", "src/userDb.ts"])
  check(`unsure path ${path}`, [file(path)], "unsure", "no")

// Rule 5: payments, by path or by a word, as whole parts of a name.
for (const word of ["payment", "payments", "checkout", "billing", "invoice", "refund", "subscription", "payout", "price", "prices", "pricing",
  "stripe", "paypal", "PayPal", "adyen", "braintree", "paddle", "mollie", "klarna", "unitPrice", "STRIPE_KEY"])
  check(`payments word ${word}`, [code(`const x = ${word}`)], "no", "yes")
check("payments path", [file("src/checkout/a.ts")], "no", "yes")
check("reprice and enterprise do not count", [code("reprice(enterprise)", "// check out the striped paddles")], "no", "no")

// Rule 6: at least unsure.
check("not everything was read", [code("const a = 1")], "unsure", "unsure", false)
check("a cut file", [{ path: "src/a.ts", cut: true, lines: [] }], "unsure", "unsure")
check("a cut harmless file", [{ path: "a.md", cut: true, lines: [] }], "unsure", "unsure")
check("a binary file", [{ path: "bin/tool.ts", binary: true, lines: [] }], "unsure", "unsure")
check("a long line", [code("a".repeat(1501))], "unsure", "unsure")
for (const path of ["package.json", "bun.lock", "yarn.lock", "Cargo.lock", "requirements.txt", ".env", ".env.local", "a.yaml", "a.yml", "a.toml", "a.ini", "nginx.conf",
  "Dockerfile", "compose.yaml", "deploy/run.sh", ".github/workflows/a.yml", "Makefile", "a.xyz"])
  check(`at least unsure ${path}`, [file(path)], "unsure", "unsure")

// Rule 7: no files at all.
check("no files", [], "unsure", "unsure")

// The strongest answer wins.
check("yes over unsure", [code("db.query(a)"), file("a.yaml"), file("a.sql"), file("src/billing.ts")], "yes", "yes")
check("yes stays when not all was read", [code("DELETE FROM a", "refund()")], "yes", "yes", false)

// A change of text alone.
check("a pure text change", [file("src/web/a.tsx", "<p>Welcome back</p>", "<p>Good to see you again</p>")], "no", "no")

// Long lines must be fast.
for (const [what, line] of [["letters", "a".repeat(200_000)], ["spaces", `update${" ".repeat(200_000)}`], ["chain", "db.".repeat(70_000)],
  ["calls", "db(".repeat(70_000)], ["quotes", "\"\\".repeat(100_000)], ["words", "update a ".repeat(23_000)]] as const) {
  const began = performance.now()
  const got = undoTouches([code(line)], true)
  const took = performance.now() - began
  cases++
  if (took >= 200) throw new Error(`a long line of ${what} took ${Math.round(took)} ms`)
  if (got.data === "no" || got.payments === "no") throw new Error(`a long line of ${what} was answered with no`)
}

console.log(`undo-data: ${cases} cases passed`)
