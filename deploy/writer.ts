/**
 * Agents of Ichor that write a part do not compile or test: Ichor puts all parts together and does it once, in one place.
 * In their work trees the large commands of this repository say so instead of filling the server.
 */
export const WRITER_BRANCH = /^ichor\/q\d+-\d+-[a-z0-9]+$/

export function writerSays(branch: string, env: Record<string, string | undefined> = process.env): string | undefined {
  // Ichor's own runs carry the mark; everybody else is on a branch of another kind.
  if (env.ICHOR_PROOF || !WRITER_BRANCH.test(branch)) return
  return "Ichor does this for you. This work tree is for writing one part: commit and push it. All parts are then put together, compiled and tested once, and you are told what failed in yours."
}

export function refuseInWriter(root: string) {
  const r = Bun.spawnSync(["git", "-C", root, "branch", "--show-current"], { stdout: "pipe", stderr: "ignore" })
  const said = writerSays(new TextDecoder().decode(r.stdout).trim())
  if (said) { console.log(said); process.exit(3) }
}
