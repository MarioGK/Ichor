/** What Ichor does as soon as GitHub tells it that a main branch has moved. When GitHub tells nothing, all of them look by themselves as before. */
import { renameSync, writeFileSync } from "node:fs"
import { onMoved, type Moved } from "./github-app.ts"
import { repoOf } from "./github.ts"
import { mainMoved } from "./quests.ts"

const releases = process.env.ICHOR_RELEASES
/** Ichor's own repository, as `deploy/follow.ts` knows it. */
const own = repoOf(process.env.ICHOR_REPO ?? "https://github.com/MarioGK/Ichor"), branch = process.env.ICHOR_BRANCH ?? "main"

/** The follower puts new versions live. It is another process, so it is told by a small file. */
function tellFollower({ project, commit, repo }: Moved) {
  if (repo || !releases || !own || repoOf(project.url) !== own || project.branch !== branch) return
  writeFileSync(`${releases}/moved.part`, commit)
  renameSync(`${releases}/moved.part`, `${releases}/moved`)
}

export function hearMain() {
  onMoved(tellFollower)
  onMoved(({ project, commit, subject, repo }) => mainMoved(project.id, commit, subject, repo))
}
