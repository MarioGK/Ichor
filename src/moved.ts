import { renameSync, writeFileSync } from "node:fs"
import { onMoved, type Moved } from "./github-app.ts"
import { repoOf } from "./github.ts"
import { mainMoved } from "./quests.ts"

const releases = process.env.ICHOR_RELEASES
const own = repoOf(process.env.ICHOR_REPO ?? "https://github.com/MarioGK/Ichor"), branch = process.env.ICHOR_BRANCH ?? "main"

function tellFollower({ project, commit, repo }: Moved) {
  if (repo || !releases || !own || repoOf(project.url) !== own || project.branch !== branch) return
  writeFileSync(`${releases}/moved.part`, commit)
  renameSync(`${releases}/moved.part`, `${releases}/moved`)
}

export function hearMain() {
  onMoved(tellFollower)
  onMoved(({ project, commit, subject, repo }) => mainMoved(project.id, commit, subject, repo))
}
