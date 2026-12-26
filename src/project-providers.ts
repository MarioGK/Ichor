import { splitModel } from "./model-list.ts"
import { rentedName } from "./rent-models.ts"
import { run } from "./servers.ts"
import type { Project, Server } from "./types.ts"

type Permission = "enabled" | "disabled" | "unknown"

// T3 0.1.19 resolveProjectProviderInstanceEnabled: project overrides precede
// instance and config flags. Read both files there, returning only the decision.
const lookup = `python3 -I -S - "\${T3CODE_HOME:-$HOME/.t3}/userdata" "$HOME/ichor/projects/$ID" "$INSTANCE" 2>/dev/null <<'PY'
import json, sqlite3, sys
from pathlib import Path

root, checkout, instance = sys.argv[1:]
data = Path(root)

def record(value):
    if not isinstance(value, dict):
        raise ValueError()
    return value

def flag(obj):
    if "enabled" in obj and type(obj["enabled"]) is not bool:
        raise ValueError()
    return obj.get("enabled")

def permission():
    uri = (data / "statev2.sqlite").absolute().as_uri() + "?mode=ro"
    db = sqlite3.connect(uri, uri=True, timeout=5)
    try:
        db.execute("PRAGMA query_only = ON")
        rows = db.execute("""SELECT project_id FROM projection_projects
            WHERE workspace_root = ? AND (deleted_at IS NULL OR deleted_at = '') LIMIT 2""",
            (checkout,)).fetchall()
    finally:
        db.close()
    if len(rows) != 1 or not isinstance(rows[0][0], str) or not rows[0][0].strip():
        return "unknown"

    with (data / "settings.json").open(encoding="utf8") as f:
        settings = record(json.load(f))
    if "providerInstances" not in settings and "projectSettingsOverrides" not in settings:
        return "unknown"
    projects = record(settings.get("projectSettingsOverrides", {}))
    project = record(projects.get(rows[0][0], {}))
    overrides = record(project.get("providerInstances", {}))
    override = flag(record(overrides.get(instance, {})))
    if instance in overrides and override is None:
        return "unknown"
    providers = record(settings.get("providerInstances", {}))
    entry = record(providers.get(instance, {}))
    driver = entry.get("driver")
    if instance in providers and (not isinstance(driver, str) or not driver.strip()):
        return "unknown"
    if driver == "grok":
        return "disabled"
    if override is not None:
        return "enabled" if override else "disabled"
    defaults = ("codex", "claudeAgent")
    if instance not in providers:
        return "enabled" if instance in defaults else "disabled"
    flags = (flag(entry), flag(record(entry.get("config", {}))))
    if False in flags:
        return "disabled"
    if True in flags or driver in defaults:
        return "enabled"
    if driver in ("cursor", "githubCopilot", "fx", "kiro", "muse", "pi", "opencode", "antigravity"):
        return "disabled"
    return "unknown"

print(permission())
PY
`

function target(s: Server, p: Project, model: string) {
  const there = s.rented || s.proxied ? rentedName(model)?.model ?? model : model
  const { provider, id } = splitModel(there)
  if (!provider || !id) return
  const key = JSON.stringify([s.id, s.ssh, s.rented?.instance, s.agent?.joined, p.id, provider])
  return { key, provider }
}

type Read = { until: number; result: Promise<Permission> }
const reads = new Map<string, Read>()

/** Share only concurrent reads. A completed positive answer cannot outlive a settings change. */
export async function projectProvider(s: Server, p: Project, model: string): Promise<Permission> {
  const at = target(s, p, model)
  if (!at) return "unknown"
  const now = Date.now()
  for (const [key, read] of reads) if (read.until <= now) reads.delete(key)
  const pending = reads.get(at.key)
  if (pending) return pending.result

  const result = run(s, lookup, { ID: p.id, INSTANCE: at.provider }, "", 10_000)
    .then(({ ok, out }): Permission => {
      const answer = out.trim()
      return ok && (answer === "enabled" || answer === "disabled") ? answer : "unknown"
    }).catch((): Permission => "unknown")
  const read: Read = { until: now + 10_000, result }
  read.result = result.then((answer): Permission => {
    // A launch refusal or newer lookup supersedes even an answer already on the wire.
    if (reads.get(at.key) !== read) return "unknown"
    reads.delete(at.key)
    return Date.now() < read.until ? answer : "unknown"
  })
  reads.set(at.key, read)
  return read.result
}

/** Allow time for a launch refusal to reach the settings file before checking again. */
export function refuseProvider(s: Server, p: Project, model: string): void {
  const at = target(s, p, model)
  if (at) reads.set(at.key, { until: Date.now() + 15_000, result: Promise.resolve("disabled") })
}
