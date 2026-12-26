/**
 * Fast no-browser check that the phone test datasets exercise the "Since you left" card:
 * - In "much", owner has > 5 new quests (showing "Show all"), with and without a "Try it" URL.
 * - In "much", member-ines has at least one new quest across the Gods she belongs to.
 * - In "little", nobody has any new quests.
 */
import { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { NEWS_KEY } from "../../src/reply.ts"
import type { Project, Quest, User } from "../../src/types.ts"
import { newsTryUrl, pickNewsQuests } from "../../src/web/game/news.tsx"
import { chatMark } from "../../src/web/seen.ts"
import { seedPhoneDb, type DatasetKind } from "../phone-data.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function loadDataset(kind: DatasetKind): { users: User[]; projects: Project[]; quests: Quest[] } {
  const dir = mkdtempSync(join(tmpdir(), `ichor-phone-news-${kind}-`))
  try {
    seedPhoneDb(dir, kind)
    const db = new Database(join(dir, "ichor.db"), { readonly: true })
    try {
      const read = <T>(docKind: string): T[] =>
        db
          .query<{ json: string }, [string]>("SELECT json FROM docs WHERE kind = ?")
          .all(docKind)
          .map(row => JSON.parse(row.json) as T)
      return {
        users: read<User>("user"),
        projects: read<Project>("project"),
        quests: read<Quest>("quest"),
      }
    } finally {
      db.close()
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

const much = loadDataset("much")
const muchProjectsById = new Map<string, Project>(much.projects.map(p => [p.id, p]))

const owner = much.users.find(u => u.id === "owner")
need(owner, "much dataset must include owner")
const ownerMark = chatMark(owner, much.users, NEWS_KEY)
need(ownerMark !== undefined, "much owner must have a news mark")
const ownerNews = pickNewsQuests(much.quests, much.projects, ownerMark)
need(ownerNews.length > 5, `much owner must have more than 5 new quests (for Show all), got ${ownerNews.length}`)

const withTry = ownerNews.filter(q => Boolean(newsTryUrl(q, muchProjectsById.get(q.project))))
const withoutTry = ownerNews.filter(q => !newsTryUrl(q, muchProjectsById.get(q.project)))
need(withTry.length >= 1, "much owner must have at least one new quest with a Try it address")
need(withoutTry.length >= 1, "much owner must have at least one new quest without a Try it address")

const member = much.users.find(u => u.id === "member-ines")
need(member, "much dataset must include member-ines")
const memberMark = chatMark(member, much.users, NEWS_KEY)
need(memberMark !== undefined, "much member-ines must have a news mark")
const memberProjects = much.projects.filter(p => p.members?.includes(member.id))
need(memberProjects.length > 0, "much member-ines must belong to at least one God")
const memberProjectIds = new Set(memberProjects.map(p => p.id))
const memberQuests = much.quests.filter(q => memberProjectIds.has(q.project))
const memberNews = pickNewsQuests(memberQuests, memberProjects, memberMark)
need(memberNews.length >= 1, `much member-ines must have at least one new quest, got ${memberNews.length}`)

const little = loadDataset("little")
need(little.users.length > 0, "little dataset must include users")
for (const user of little.users) {
  const mark = chatMark(user, little.users, NEWS_KEY)
  need(mark === undefined, `little ${user.id} must have no news mark, got ${mark}`)
  const userProjects = user.role === "owner"
    ? little.projects
    : little.projects.filter(p => p.members?.includes(user.id))
  const news = pickNewsQuests(little.quests, userProjects, mark)
  need(news.length === 0, `little ${user.id} must have no new quests, got ${news.length}`)
}

console.log(
  `phone-news passed (much: owner ${ownerNews.length} new [${withTry.length} with Try it, ${withoutTry.length} without], member-ines ${memberNews.length} new; little: 0 for ${little.users.length} users).`,
)
