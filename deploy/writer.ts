export const WRITER_BRANCH = /^ichor\/q\d+-\d+-[a-z0-9]+$/

export function writerSays(branch: string, env: Record<string, string | undefined> = process.env): string | undefined {
  if (env.ICHOR_PROOF || !WRITER_BRANCH.test(branch)) return
  return "Ichor does this for you. This work tree is for writing one part: commit and push it. All parts are then put together, compiled and tested once, and you are told what failed in yours."
}

export function refuseInWriter(root: string) {
  const r = Bun.spawnSync(["git", "-C", root, "branch", "--show-current"], { stdout: "pipe", stderr: "ignore" })
  const said = writerSays(new TextDecoder().decode(r.stdout).trim())
  if (said) { console.log(said); process.exit(3) }
}
