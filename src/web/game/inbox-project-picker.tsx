/** Compact project filter at the top of the owner Inbox. */
export type InboxProjectPickerProps = {
  options: readonly { id: string; name: string; count: number }[]
  value: string
  onChange: (id: string) => void
}

export function InboxProjectPicker({ options, value, onChange }: InboxProjectPickerProps) {
  const ordered = [
    ...options.filter(option => option.id === ""),
    ...options.filter(option => option.id !== ""),
  ]
  return <select className="ib-project" aria-label="Project" value={value}
    onChange={event => onChange(event.currentTarget.value)}>
    {ordered.map(option => <option key={option.id} value={option.id}>{`${option.name} (${option.count})`}</option>)}
  </select>
}
