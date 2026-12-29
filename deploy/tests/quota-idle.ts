/** A missing or refused login must not turn into a repeated inventory of all live work. */
import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FAKE_QUOTA_PASS, FAKE_QUOTA_USER, startFakeQuota } from "../quota-fake.ts"

const dir = mkdtempSync(join(tmpdir(), "ichor-quota-idle-"))
const fake = startFakeQuota()
Object.assign(process.env, { ICHOR_HOME: dir, ICHOR_TEST: "1", ICHOR_EMPTY: "1", ICHOR_OWNER: "owner@example.invalid",
  ICHOR_ORIGIN: "http://localhost", QUOTA_URL: fake.url, QUOTA_EVERY_MS: "250" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const servers = await import("../../src/servers.ts")
  const scan = spyOn(servers, "running")
  const { hearQuota, quotas } = await import("../../src/quota-live.ts")
  const { quotaNow, route, readQuota } = await import("../../src/quota.ts")
  const { privateTable } = await import("../../src/private-store.ts")
  const { sha } = await import("../../src/auth.ts")
  const sessions = privateTable<{ hash: string; user: string; email: string; via: string; until: number }>("sessions")
  const hash = sha("o")
  sessions.set(hash, { hash, user: "o", email: process.env.ICHOR_OWNER!, via: "ts", until: Date.now() + 60_000 })
  async function login() {
    const res = await route(new Request("http://localhost/quota/login", {
      headers: { cookie: "ichor=o" }, method: "POST", body: JSON.stringify({ user: FAKE_QUOTA_USER, password: FAKE_QUOTA_PASS }),
    }), "login", true, false, "http://localhost")
    assert.equal(res.status, 200)
    assert.equal(quotaNow().reads, true)
  }
  const idle = async (label: string) => {
    const scans = scan.mock.calls.length, reads = fake.counts.authFiles
    await Bun.sleep(650)
    console.log(label, "work scans", scan.mock.calls.length - scans, "provider reads", fake.counts.authFiles - reads)
    assert.equal(scan.mock.calls.length, scans)
    assert.equal(fake.counts.authFiles, reads)
  }
  const resumed = async () => {
    const n = fake.counts.authFiles
    for (const end = Date.now() + 3000; Date.now() < end && fake.counts.authFiles === n;) await Bun.sleep(20)
    assert.ok(fake.counts.authFiles > n)
    await readQuota() // Let the resumed read finish before invalidating the session.
    console.log("The regular quota clock resumed after owner login.")
  }
  void quotas()
  await idle("Missing login")
  const close = hearQuota({ id: "o", owner: true, session: "" }, () => {})
  await login()
  await resumed()
  close()
  fake.expireSession()
  fake.setMode("refuse_login")
  await readQuota()
  assert.equal(quotaNow().reads, false)
  await idle("Refused login")
  fake.setMode("ok")
  const stop = hearQuota({ id: "o", owner: true, session: "" }, () => {})
  await login()
  await resumed()
  stop()
  scan.mockRestore()
} finally {
  fake.stop()
  rmSync(dir, { recursive: true, force: true })
}
process.exit(0)
