/** Within a priority tier, give the next slot to the least occupied quest.
 * Input order breaks ties, including the first round of idle quests. */
export function builderRounds(groups: readonly { quest: string; active: number; tasks: readonly string[] }[]): string[] {
  return groups.flatMap(g => g.tasks.map((id, i) => ({ id, level: g.active + i })))
    .sort((a, b) => a.level - b.level).map(x => x.id)
}
