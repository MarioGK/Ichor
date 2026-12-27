import { wordsTotal } from "./ask.ts"
import type { Quest, Run } from "./types.ts"

/** The complete set belongs to new agents. Continuing threads only need the
 * attachments added after their word stamp. Older quests have no index. */
type Indexed = Quest & { mediaAt?: Record<string, number> }

export function addMedia(q: Indexed, ids?: string[]) {
  if (!ids?.length) return {}
  const media = [...new Set([...(q.media ?? []), ...ids])]
  const mediaAt = { ...q.mediaAt }
  for (const id of ids) if (!q.media?.includes(id)) mediaAt[id] = wordsTotal(q) + 1
  return { media, mediaAt }
}

export function addedMedia(q: Indexed, run: Pick<Run, "heard">) {
  if (!q.mediaAt || run.heard === undefined) return q.media
  const since = run.heard
  return q.media?.filter(id => (q.mediaAt?.[id] ?? 0) > since)
}
