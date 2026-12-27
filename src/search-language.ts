export type QuestFilters = {
  owner?: "mine" | "others"
  state?: "delivered" | "working" | "stopped"
  range?: { from: number, until: number }
  screenshots?: boolean
}

export type QuestSearch = { text: string, filters: QuestFilters }

function record(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

function timestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 && value <= 8_640_000_000_000_000
}

/** Copy only validated fields. Ownership is always relative to the signed-in reader. */
export function readQuestFilters(value: unknown): QuestFilters | undefined {
  if (!record(value)) return
  const filters: QuestFilters = {}
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return
    const field = value[key]
    switch (key) {
      case "owner":
        if (field !== "mine" && field !== "others") return
        filters.owner = field
        break
      case "state":
        if (field !== "delivered" && field !== "working" && field !== "stopped") return
        filters.state = field
        break
      case "screenshots":
        if (typeof field !== "boolean") return
        filters.screenshots = field
        break
      case "range": {
        if (!record(field) || Reflect.ownKeys(field).length !== 2 ||
            !Object.hasOwn(field, "from") || !Object.hasOwn(field, "until")) return
        const { from, until } = field
        if (!timestamp(from) || !timestamp(until) || from >= until) return
        filters.range = { from, until }
        break
      }
      default: return
    }
  }
  return Object.keys(filters).length ? filters : undefined
}

function lastWeek(now: Date) {
  const monday = new Date(now)
  monday.setDate(monday.getDate() - (monday.getDay() + 6) % 7)
  const until = monday.setHours(0, 0, 0, 0)
  monday.setDate(monday.getDate() - 7)
  return { from: monday.setHours(0, 0, 0, 0), until }
}

// Leave palette moves and quoted searches on the ordinary search path.
const command = /^(?:[/>!]|(?:pause|resume|unpause|go|approve|start|push|ship|live|retry|again|try again|anyway|stop|cancel|abort|open|jump|use)\s)/i

export function parseQuestSearch(raw: string, now = new Date()): QuestSearch | undefined {
  const query = raw.trim().replace(/\s+/g, " ")
  if (command.test(query) || /["“”`]|(?:^| )['‘]/.test(query)) return
  const words = query.split(" ")
  const lower = words.map(word => word.toLowerCase())
  const quest = lower.findIndex(word => word === "quest" || word === "quests")
  if (quest < 0) return

  const filters: QuestFilters = {}
  const text: string[] = []
  let adjacent = false
  for (let i = 0; i < words.length; i++) {
    if (i === quest) continue
    const word = lower[i]!
    const next = lower[i + 1]
    const start = i
    if (word === "my" || word === "mine" || word === "others" || word === "others’" || word === "others'") {
      // In "my notes about delivered quests", "my" belongs to the keywords.
      if (word === "my" && next && !/^(quests?|delivered|working|stopped|last|with|without|others)$/.test(next)) {
        text.push(words[i]!)
        continue
      }
      if (filters.owner) return
      filters.owner = word.startsWith("others") ? "others" : "mine"
    } else if (word === "delivered" || word === "working" || word === "stopped") {
      if (filters.state) return
      filters.state = word
    } else if (word === "last" && next === "week") {
      if (filters.range) return
      filters.range = lastWeek(now)
      i++
    } else if ((word === "with" || word === "without") && (next === "screenshots" || next === "screenshot")) {
      if (filters.screenshots !== undefined) return
      filters.screenshots = word === "with"
      i++
    } else {
      if (/^(quests?|not|never|or|except|isn't|aren't)$/.test(word)) return
      text.push(words[i]!)
      continue
    }
    if (start === quest + 1 || i === quest - 1) adjacent = true
  }
  if (!adjacent || !readQuestFilters(filters)) return
  return { text: text.join(" "), filters }
}
