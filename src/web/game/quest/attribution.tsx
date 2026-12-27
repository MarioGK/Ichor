/** Reusable, quest-independent list of verified human attribution entries. */
import type { QuestAttribution, User } from "../../../types.ts"

export type QuestAttributionListProps = {
  rows?: readonly QuestAttribution[]
  users: readonly Pick<User, "id" | "name">[]
}

const ROLE_LABELS: Record<QuestAttribution["role"], string> = {
  requester: "Requested by",
  creator: "Created by",
  contributor: "Contributed by",
}

const FULL_TIME_OPTIONS: Intl.DateTimeFormatOptions = {
  year: "numeric",
  month: "short",
  day: "numeric",
  hour: "2-digit",
  minute: "2-digit",
}

/** Format an epoch timestamp with full local date and time. */
export function formatAttributionTime(at: number): string {
  return new Date(at).toLocaleString([], FULL_TIME_OPTIONS)
}

/** Render verified human attribution rows resolved exclusively from visible users. */
export function QuestAttributionList({ rows, users }: QuestAttributionListProps) {
  if (!rows?.length || !users.length) return null

  const names = new Map<string, string>()
  for (const u of users) {
    if (u.name.trim()) names.set(u.id, u.name)
  }
  if (!names.size) return null

  const items: {
    key: string
    role: QuestAttribution["role"]
    roleLabel: string
    name: string
    iso: string
    label: string
  }[] = []

  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!
    const roleLabel = ROLE_LABELS[row.role]
    const name = names.get(row.by)
    if (!roleLabel || !name || !Number.isFinite(row.at)) continue
    const date = new Date(row.at)
    if (Number.isNaN(date.getTime())) continue
    items.push({
      key: `${row.role}:${row.by}:${row.at}:${i}`,
      role: row.role,
      roleLabel,
      name,
      iso: date.toISOString(),
      label: formatAttributionTime(row.at),
    })
  }

  if (!items.length) return null

  return (
    <ul className="gq-attrib" aria-label="Attribution">
      {items.map(item => (
        <li key={item.key} className="gq-attrib-row" data-role={item.role}>
          <span className="gq-attrib-role">{item.roleLabel}</span>
          <span className="gq-attrib-name">{item.name}</span>
          <time className="gq-attrib-time gk-num" dateTime={item.iso}>
            {item.label}
          </time>
        </li>
      ))}
    </ul>
  )
}
