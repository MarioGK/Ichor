/** Test subprocess, read only the parent's loopback database. */
import assert from "node:assert/strict"
import { stamp } from "../src/rental-archive-proof.ts"
if (import.meta.main) {
  assert.equal(process.env.ICHOR_TEST, "1")
  assert.equal(process.env.TS_KEY, "fake-ts-key")
  assert.match(process.env.TS_URL!, /^http:\/\/127\.0\.0\.1:\d+$/)
  const { openStore } = await import("../src/store.ts")
  await import("../src/god.ts")
  await openStore()
  const { live, sha } = await import("../src/auth.ts")
  const { archiveRental } = await import("../src/rental-archive.ts")
  const target = JSON.parse(process.env.TARGET!)
  const receipt = await archiveRental({ ...target, action: "receipt", digest: process.env.DIGEST }, live(sha("fixture-cookie"))!)
  assert.equal(stamp(receipt), process.env.EXPECTED)
  process.exit(0)
}
