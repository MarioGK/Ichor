import { liveProof } from "../src/live-proof.ts"

/** A finished release on the fixture's configured site, distinct from an ordinary delivery. */
export function verifiedRelease(ended: number, site: string) {
  const commit = "a".repeat(40)
  return { ended, commit, liveProof: liveProof(commit, ended, site) }
}
