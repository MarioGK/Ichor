import { scrubEngineText } from "./engine-text.ts"

// Schedules keep the original errors. The owner view already rewrites routine reasons.
export function threadText(text: string): string {
  const unreadable = "Could not read the project list."
  const translated = text
    .replaceAll("Ichor was restarted before the agent began.", "Ichor restarted during this run.")
    .replace(/(?:T3 Code|the server) database was not found\./g, "Could not find the project list.")
    .replace(/Unexpected project list (?:from T3 Code|on the server) database\./g, "The project list has an unexpected format.")
    .replace(/Neither python3, sqlite3 nor node could read the (?:T3 Code|(?:the )?server) database\./g, unreadable)
    .replace(/Could not read project list (?:from T3 Code|on the server) database\./g, unreadable)
    .replace(/Could not read (?:T3 Code|the server) database\./g, unreadable)
    .replace(/(?:T3 Code|the server) database cannot be read\./g, unreadable)
  return scrubEngineText(translated)
}
