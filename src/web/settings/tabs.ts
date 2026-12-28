/** All tabs, in the order in which they show: what one needs often first, the rare and dangerous last. A new tab needs one line here. */
import type { Tab } from "./tab.ts"
import { about } from "./tabs/about.tsx"
import { alerts } from "./tabs/alerts.tsx"
import { archived } from "./tabs/away.tsx"
import { end } from "./tabs/end.tsx"
import { folder } from "./tabs/folder.tsx"
import { general } from "./tabs/general.tsx"
import { hire } from "./tabs/hire.tsx"
import { github } from "./tabs/github.tsx"
import { goLive } from "./tabs/live.tsx"
import { look } from "./tabs/look.tsx"
import { memory } from "./tabs/memory.tsx"
import { models } from "./tabs/models.tsx"
import { people } from "./tabs/people.tsx"
import { rent } from "./tabs/rent.tsx"
import { routines } from "./tabs/routines.tsx"
import { schedules } from "./tabs/schedules.tsx"
import { servers } from "./tabs/servers.tsx"
import { skills } from "./tabs/skills.tsx"
import { teach, teachHere } from "./tabs/teach.tsx"
import { voice } from "./tabs/voice.tsx"
import { where } from "./tabs/where.tsx"
import { you } from "./tabs/you.tsx"

export const tabs: readonly Tab[] = [
  // Ichor
  you,
  teach,
  alerts,
  servers,
  folder,
  skills,
  schedules,
  look,
  voice,
  rent,
  github,
  about,
  archived,
  // A God
  general,
  models,
  teachHere,
  goLive,
  people,
  where,
  hire,
  memory,
  routines,
  end,
]

/** Controls that commonly affect work or need an easy way back. All tabs stay searchable. */
export const primarySettings = {
  ichor: new Set(["you", "teach", "notifications", "servers", "folder", "skills", "schedules"]),
  god: new Set(["general", "models", "teach", "live", "people", "servers"]),
}
