# Upstream CodeAlta Storage Inventory

Complete inventory of persistence, database, store, journal, archive, and cache classes under `src/upstream/codealta/` (upstream commit `089bd4349363410d23dc886624dfab7a3f7d6ff5`, 37-project closure prior to C08a–C08f reduction), cross-checked against `BackupService.UpstreamAuthoritativeStores` (Plan §5.10, §21, §25).

## 1. LiteDB Verification

**Result: ZERO LiteDB usage** in any kept runtime library, dev tool, or scheduled-for-removal project under `src/upstream/codealta/` (and zero references across `src/`). Case-insensitive search for `litedb` / `litedatabase` only matches Noe's own `SqliteDatabaseLockFile`.

## 2. Verification Against `BackupService.UpstreamAuthoritativeStores`

`src/Noe.Data/Backup/BackupService.cs` defines the 5 authoritative upstream store names copied under `upstream/` during D14 backups:

| Store Name | Project | Backing Format | Matches Codebase? | Notes |
|---|---|---|---|---|
| `StatisticsArchiveStore` | `CodeAlta.Catalog` | Dedicated SQLite (rollback journal, `synchronous=EXTRA`) + sibling `.initialized` marker | Yes | Explicitly irreplaceable per source docstring. Note: `DisableStatisticsArchiveTimers` in C08b stops the Statistics plugin from writing/rotating it; Noe replaces telemetry with `run_facts`. |
| `SessionResumeStore` | `CodeAlta.Catalog` | `ApplicationDatabase` SQLite table | Yes | Outlives restarts; `DisableSessionResumeTimers` in C08b disables timers/writes and exposes read-only `ExportPendingResumesAsync`. |
| `BookmarkStore` | `CodeAlta.Catalog` | `ApplicationDatabase` SQLite table (`bookmarks_item`) | Yes | User bookmarks pointing to local sessions. |
| `ExternalConversationHeaderStore` | `CodeAlta.Catalog` | `ApplicationDatabase` SQLite table (`external_conversation_header`) | Yes *(nuance)* | Backed up in D14 per §5.10/Astra H03, though its upstream docstring notes rows are *derived from external provider conversation files* and the table is dropped/recreated if damaged or newer. |
| `SessionViewJournalStore` | `CodeAlta.Catalog` | Session JSONL journal headers (`*.jsonl`) | Yes | Durable session metadata stored as the first-line header of each session journal. |

### Newly Flagged Candidate Authoritative Upstream Stores (Outside `UpstreamAuthoritativeStores`)

The following upstream stores hold user-authored or durable state on disk when running CodeAlta directly, **not** listed in `BackupService.UpstreamAuthoritativeStores`. In Noe's architecture most are superseded by `noe.db`, `attachments/cas/sha256/`, or `vault/`, so they should only be added to `UpstreamAuthoritativeStores` if a Noe deployment mounts live upstream CodeAlta profiles directly:

- `CodeAltaConfigStore` (`CodeAlta.Catalog`) — TOML/JSON user & project config.
- `MemoryStore` / `MemoryHygieneStore` (`CodeAlta.Catalog`) — topic markdown files (<= 16 KiB each; Noe uses Drive `BOT.md`/`TEAM.md`/`NOTES.md`).
- `PromptDraftStore`, `PromptImageAttachmentStore`, `PromptResourceStore` (`CodeAlta.Catalog`) — saved prompt drafts, prompt attachments, and file-backed prompt overrides (Noe uses `attachment_manifests` + CAS).
- `ArtifactCatalogStore`, `ArtifactTrustStore`, `ArtifactStoreConnections` (`CodeAlta.Artifacts`) — artifact catalog, user trust decisions, and store connections.
- `WorkItemLinkStore`, `WorkTagProposalStore`, `IssueViewStore` (`CodeAlta.Catalog`) — local work-item links, tag proposals, and `.alta/local/issues.toml` views.
- `McpSkillApprovalStore` (`CodeAlta.Plugin.Mcp`) — skill approval decisions (Noe owns `skills.approval_state` in `noe.db`).
- `ExternalPluginApprovalStore`, `ExternalPluginCheckStore`, `PluginSettingsStore`, `PluginFileStateStore` (`CodeAlta.Plugins`) — plugin approvals, settings, and state.
- `LocalSecretStore`, `FileSecretKeyStore` (`CodeAlta.Catalog`) — **must NOT** be copied as plaintext into backups; Noe owns encrypted secrets in `vault/` + `noe.db`.
- `FileOpenAICodexSubscriptionCredentialStore`, `MistralVibeCredentialStore`, `XaiDirectAuth` (`CodeAlta.Agent.*`) — provider credentials; **must NOT** be backed up outside the encrypted vault.
- `CodeModeRunStore`, `CodeModeValueStore` (`CodeAlta.Orchestration`) — `codemode/values/<session>.json` per-session script values.

## 3. Classification Legend

| Classification | Meaning |
|---|---|
| `Authoritative (backed up in D14)` | Listed in `BackupService.UpstreamAuthoritativeStores` and copied into `backup-<genId>/upstream/`. |
| `Authoritative (superseded by Noe)` | Durable in standalone CodeAlta, but replaced by `noe.db` / CAS / Vault / Drive in Noe (not in `UpstreamAuthoritativeStores`). |
| `Rebuildable cache (excluded/marked on restore)` | Derived index/cache; excluded from D14 backups and flagged in `rebuildable-caches.marker.json` where applicable. |
| `In-memory only` | Process-lifetime memory only; no disk persistence. |
| `Disabled by C08b/Noe` | Disabled or read-only-exported when `CodeAltaHostOptions.NoeBridge` switches are enabled (`NOE-CHANGES.md`). |
| `Removed with upstream project` | Lives in one of the 6 projects scheduled for removal in C08c–C08f. |

## 4. Inventory by Project Group

### 4.1 Kept Runtime Libraries (28)

#### `CodeAlta.Catalog`
| Class / Store | Backing Storage | Classification | Notes |
|---|---|---|---|
| `StatisticsArchiveStore` | Dedicated SQLite (`synchronous=EXTRA`) + `.initialized` | Authoritative (backed up in D14) | Timer/activation also `Disabled by C08b/Noe` (`DisableStatisticsArchiveTimers`). |
| `SessionResumeStore` | `ApplicationDatabase` SQLite | Authoritative (backed up in D14) | Timers/writes `Disabled by C08b/Noe` (`DisableSessionResumeTimers`); read-only `ExportPendingResumesAsync`. |
| `BookmarkStore` | `ApplicationDatabase` SQLite (`bookmarks_item`) | Authoritative (backed up in D14) | Session bookmarks. |
| `ExternalConversationHeaderStore` | `ApplicationDatabase` SQLite (`external_conversation_header`) | Authoritative (backed up in D14) | Upstream docstring marks it derived from external files; kept in D14 per §5.10. |
| `SessionViewJournalStore` | Session JSONL journal first-line headers | Authoritative (backed up in D14) | Durable session metadata header. |
| `ApplicationDatabase` | `alta.sqlite3` (WAL, online backups in `backups/`) | Authoritative (superseded by Noe) | Upstream container DB hosting app + plugin tables; Noe uses `noe.db`. |
| `PrivateApplicationDatabase` | Temp-dir `alta.sqlite3` | Rebuildable cache (excluded/marked on restore) | Disposable per-instance temp DB deleted on dispose. |
| `SessionJournalIndexStore` | `ApplicationDatabase` SQLite | Rebuildable cache (excluded/marked on restore) | Explicitly excluded in `BackupService` docstring (§5.10). |
| `SessionJournalSqliteCache` | `alta-cache.sqlite3` / `session_projection_cache*` | Rebuildable cache (excluded/marked on restore) | Listed in `RebuildableCacheMarker.DefaultRebuildableCaches`. |
| `SessionLeaseStore` | File-per-lease folder | Disabled by C08b/Noe | Omitted when `DisableLocalSessionCoordination = true`. |
| `SessionMarkerStore` | `*.json` session marker files | Disabled by C08b/Noe | Watcher omitted when `DisableLocalSessionCoordination = true`. |
| `SessionMoveTransactionStore` | Local state files | Authoritative (superseded by Noe) | Replaced by `thread_transfers` in `noe.db`. |
| `SessionRelinquishmentStore` | Local state files | Authoritative (superseded by Noe) | Replaced by `thread_owners` epoch fencing in `noe.db`. |
| `CodeAltaConfigStore` | TOML/JSON config files | Authoritative (superseded by Noe) | Flagged above; Noe manages config/profiles in `noe.db`. |
| `MemoryStore` / `MemoryHygieneStore` | Markdown topic files (<= 16 KiB) | Authoritative (superseded by Noe) | Replaced by Drive `BOT.md`/`TEAM.md`/`NOTES.md`. |
| `WorkItemLinkStore` / `WorkTagProposalStore` | Local catalog files | Authoritative (superseded by Noe) | Replaced by `work_items` in `noe.db`. |
| `IssueViewStore` | `<project>/.alta/local/issues.toml` | Authoritative (superseded by Noe) | Per-user local issue filter views. |
| `PromptDraftStore` | Plain-text files under global saved-prompts root | Authoritative (superseded by Noe) | Legacy plain-text prompt drafts. |
| `PromptImageAttachmentStore` | Files beside date-sharded journals | Authoritative (superseded by Noe) | Replaced by `attachment_manifests` + `attachments/cas/sha256/`. |
| `PromptResourceStore` | File-backed prompt resource overrides | Authoritative (superseded by Noe) | User/project prompt overrides. |
| `LocalSecretStore` / `FileSecretKeyStore` / `CommandSecretKeyStore` | Local secret/key files or command | Authoritative (superseded by Noe) | Replaced by `Noe.Vault`; never copy plaintext keys to backup. |
| `InMemoryProjectFileUsageStore` | Process memory | In-memory only | No disk state. |
| `ProjectFileSnapshotCache` | Process memory | In-memory only | Derived snapshot cache. |
| `ParsedFileCache` | Process memory | In-memory only | Derived parse cache. |
| `CachedSpaceAssignments` | Process memory | In-memory only | Derived assignment cache. |
| `RepositoryLocationCache` | File/memory cache | Rebuildable cache (excluded/marked on restore) | Derived repo path lookup cache. |
| `SecretUseLog` | File log | Authoritative (superseded by Noe) | Replaced by `audit_log` in `noe.db`. |
| `StatisticsArchiveSource` | Reader over `StatisticsArchiveStore` | Authoritative (backed up in D14) | Companion reader, no separate storage. |

#### `CodeAlta.Agent`
| Class / Store | Backing Storage | Classification | Notes |
|---|---|---|---|
| `FileSystemAgentSessionStore` | Session `*.jsonl` + attachments | Authoritative (superseded by Noe) | Noe owns `journals/<thread>/<gen>.jsonl` + CAS. |
| `FileSystemSessionJournalCatalog` | Directory scan of `*.jsonl` | Rebuildable cache (excluded/marked on restore) | Derived catalog view. |
| `AgentSessionJournalIndex` | In-memory/derived index | Rebuildable cache (excluded/marked on restore) | Rebuilt from JSONL journals. |
| `AgentSessionProjectionCache` | Derived SQLite/memory cache | Rebuildable cache (excluded/marked on restore) | Rebuilt from journals. |
| `AgentExternalTurnJournal` | External JSONL reader | Rebuildable cache (excluded/marked on restore) | Reads external provider journals. |
| `AgentAudioInputCache` / `AgentPdfInputCache` | Temp/derived media cache | Rebuildable cache (excluded/marked on restore) | Re-materialized from source inputs. |
| `ModelsDevDatabase` / `ModelsDevCatalogService` | Bundled/downloaded model catalog JSON | Rebuildable cache (excluded/marked on restore) | Re-fetched catalog; Noe pins `model_profiles`. |

#### `CodeAlta.Agent.Anthropic`, `CodeAlta.Agent.Claude`, `CodeAlta.Agent.GoogleGenAI`, `CodeAlta.Agent.Mistral`, `CodeAlta.Agent.OpenAI`, `CodeAlta.Agent.Xai`
| Class / Store | Project | Backing Storage | Classification | Notes |
|---|---|---|---|---|
| `AnthropicPromptCache` | `CodeAlta.Agent.Anthropic` | In-memory / API header marker | In-memory only | Marks prompt-cache breakpoints on requests. |
| `FileOpenAICodexSubscriptionCredentialStore` | `CodeAlta.Agent.OpenAI` | Local credential file | Authoritative (superseded by Noe) | Provider auth credential; Noe owns Vault. |
| `CodexSubscriptionInstallationIdProvider` / `HostIdProvider` | `CodeAlta.Agent.OpenAI` | Local ID file | Authoritative (superseded by Noe) | Host/installation identifier file. |
| `MistralVibeCredentialStore` | `CodeAlta.Agent.Mistral` | Local credential file | Authoritative (superseded by Noe) | Provider auth credential; Noe owns Vault. |
| `XaiDirectCredentialStore` | `CodeAlta.Agent.Xai` | Local credential file | Authoritative (superseded by Noe) | Provider auth credential; Noe owns Vault. |
| `XaiDirectCredentialCache` | `CodeAlta.Agent.Xai` | Process memory | In-memory only | Cached token state. |

#### `CodeAlta.Artifacts` & `CodeAlta.Artifacts.Format`
| Class / Store | Project | Backing Storage | Classification | Notes |
|---|---|---|---|---|
| `ArtifactCatalogStore` | `CodeAlta.Artifacts` | Local file / SQLite catalog | Authoritative (superseded by Noe) | Tracks artifact entries; flag for standalone CodeAlta profiles. |
| `ArtifactCatalogIndex` | `CodeAlta.Artifacts` | Derived index file | Rebuildable cache (excluded/marked on restore) | Rebuilt from artifact catalog. |
| `ArtifactTrustStore` | `CodeAlta.Artifacts` | Local trust decision file | Authoritative (superseded by Noe) | Stores user trust state (`project\|trusted\|refused\|untrusted`). |
| `ArtifactStoreConnections` | `CodeAlta.Artifacts` | JSON connection config | Authoritative (superseded by Noe) | Configured external artifact store connections. |
| `FolderArtifactStore` / `ZipArtifactStore` | `CodeAlta.Artifacts` | Local directory / ZIP archive | Authoritative (superseded by Noe) | Artifact payload stores. |
| `ArtifactArchive` | `CodeAlta.Artifacts.Format` | ZIP/archive format helper | In-memory only | Serialization format codec, no own store root. |

#### `CodeAlta.Search`
| Class / Store | Backing Storage | Classification | Notes |
|---|---|---|---|
| `SearchIndexStore` (incl. `Vectors`, `Activity`) | `search.sqlite3` | Rebuildable cache (excluded/marked on restore) | Explicitly excluded from D14 backups and listed in `RebuildableCacheMarker.DefaultRebuildableCaches`. |
| `SearchMeaningIndex` | Derived vector index | Rebuildable cache (excluded/marked on restore) | Rebuilt from journals and project files. |

#### `CodeAlta.Orchestration`
| Class / Store | Backing Storage | Classification | Notes |
|---|---|---|---|
| `CodeModeRunStore` | Local script run records | Authoritative (superseded by Noe) | Superseded by `handler_runs` / `calls` in `noe.db`. |
| `CodeModeValueStore` | `codemode/values/<session>.json` | Authoritative (superseded by Noe) | Per-session script key/value store (<= max session bytes). |
| `CodeModeRunRegistry` | Process memory / local files | In-memory only | Active run tracking. |
| `SessionArchivePolicyService` | Reads config policies | In-memory only | Policy evaluator; config lives in `CodeAltaConfigStore`. |
| `SessionSecretEnvironments` | Ephemeral file/memory env | In-memory only | Per-session secret injection scope. |

#### `CodeAlta.Plugins` & `CodeAlta.Plugins.Abstractions`
| Class / Store | Project | Backing Storage | Classification | Notes |
|---|---|---|---|---|
| `PluginDatabase` | `CodeAlta.Plugins` | Tables in `ApplicationDatabase` | Authoritative (superseded by Noe) | Plugin-scoped tables with prefix enforcement. |
| `PluginRuntimeManagerDatabase` | `CodeAlta.Plugins` | SQLite/state store | Authoritative (superseded by Noe) | Plugin runtime lifecycle metadata. |
| `PluginSettingsStore` | `CodeAlta.Plugins` | JSON/file settings | Authoritative (superseded by Noe) | Global/project plugin settings. |
| `PluginFileStateStore` | `CodeAlta.Plugins` | Per-plugin file state | Authoritative (superseded by Noe) | Generic `IPluginStateStore` backing store. |
| `ExternalPluginApprovalStore` / `ExternalPluginCheckStore` | `CodeAlta.Plugins` | Files under global root | Authoritative (superseded by Noe) | External plugin approvals & check results. |
| `PluginBuildManifestStore` | `CodeAlta.Plugins` | Build manifest files | Rebuildable cache (excluded/marked on restore) | Rebuilt by `PluginBuildService`. |
| `PluginRuntimeDiagnosticStore` | `CodeAlta.Plugins` | Process memory | In-memory only | Runtime diagnostics ring buffer. |
| `NoopPluginDatabase` / `NoopPluginStateStore` | `CodeAlta.Plugins.Abstractions` | None | In-memory only | No-op fallback implementations. |

#### `CodeAlta.Plugin.Statistics`
| Class / Store | Backing Storage | Classification | Notes |
|---|---|---|---|
| `StatisticsStore` (incl. `Archive`, `Publication`, `Rollups`) | `ApplicationDatabase` SQLite tables | Disabled by C08b/Noe | Excluded before activation when `DisableStatisticsArchiveTimers = true` (`NOE-CHANGES.md`). Replaced by `run_facts` in `noe.db`. |
| `Utf8StringCache` | Process memory | In-memory only | Interning helper. |

#### `CodeAlta.Plugin.Mcp`
| Class / Store | Backing Storage | Classification | Notes |
|---|---|---|---|
| `McpSkillApprovalStore` | Local approval file | Authoritative (superseded by Noe) | Replaced by `skills.approval_state` in `noe.db`. |
| `McpConfigCache` / `McpToolListCache` / `McpSkillListCache` / `McpSkillContentCache` / `McpOAuthTokenCache` | Local cache files / memory | Rebuildable cache (excluded/marked on restore) | Derived caches re-populated from MCP servers. |

#### `CodeAlta.Plugin.Git`, `CodeAlta.CodeMode`, `CodeAlta.Browser`, `CodeAlta.Plugin.Browser`, `CodeAlta.Plugin.CodexCli`, `CodeAlta.Acp`, `CodeAlta.CodexAppServer`, `CodeAlta.Core`, `CodeAlta.Credentials`, `CodeAlta.Fleet.Protocol`, `CodeAlta.Hosting`, `CodeAlta.NativeEngines`
| Class / Store | Project | Backing Storage | Classification | Notes |
|---|---|---|---|---|
| `GitHostValueCache` | `CodeAlta.Plugin.Git` | Process memory | In-memory only | Derived Git host lookup cache. |
| `CodeModeScriptCache` | `CodeAlta.CodeMode` | Memory/compiled script cache | Rebuildable cache (excluded/marked on restore) | Compiled script cache. |
| `BrowserAnnotations` / `BrowserPool` | `CodeAlta.Plugin.Browser` | Temp/runtime browser files | Rebuildable cache (excluded/marked on restore) | Ephemeral browser profile & annotations. |
| `CodexCliHomeConfig` | `CodeAlta.Plugin.CodexCli` | CLI home config file | Rebuildable cache (excluded/marked on restore) | Materialized config for Codex CLI. |
| `McpPortRecord` | `CodeAlta.Core` | Runtime PID/port file | Rebuildable cache (excluded/marked on restore) | Ephemeral IPC endpoint record. |
| `CredentialCacheDurations` | `CodeAlta.Credentials` | Constants only | In-memory only | Cache TTL configuration. |
| *(no persistence stores)* | `CodeAlta.Acp`, `CodeAlta.Browser`, `CodeAlta.CodexAppServer`, `CodeAlta.Fleet.Protocol`, `CodeAlta.Hosting`, `CodeAlta.NativeEngines` | None (protocol/host/launcher layers) | In-memory only | `CodeAlta.Acp` contains generated request/response DTOs matching `*Archive*` names only. |

### 4.2 Kept Dev Tools (3)

| Project | Persistence / IO | Classification | Notes |
|---|---|---|---|
| `CodeAlta.Acp.Generator` | Build-time code generator (`File.Write*` to `generated/`) | In-memory only | Dev tool; no runtime state. |
| `CodeAlta.CodexAppServer.Generator` | Build-time code generator (`File.Write*` to `generated/`) | In-memory only | Dev tool; no runtime state. |
| `CodeAlta.Agent.ModelsDev.Updater` | Build-time catalog updater (`File.Write*` to JSON asset) | In-memory only | Dev tool; no runtime state. |

### 4.3 Scheduled-for-Removal Projects (6 — Packets C08c–C08f)

| Project | Store / Persistence Classes | Classification | Removal Packet |
|---|---|---|---|
| `CodeAlta.Agent.Copilot` | `CopilotDirectCredentialStore`, `CopilotDirectCredentialCache` | Removed with upstream project | C08c |
| `CodeAlta.Fleet` | `PairedMachineStore`, `TrustedDeviceStore`, `FleetServerLinkStore`, `FleetTunnelAccessStore`, `FleetHeldSends`, `FleetSecretControllerCheckpoint`, `FleetUpdateAgent`, `FleetMoveReceiver` | Removed with upstream project | C08d |
| `CodeAlta.Fleet.Update` | `UpdateVersionStore`, `SelfUpdater`, `ServiceManager` | Removed with upstream project | C08d |
| `CodeAlta.ModelServers` | `ModelStore`, `ModelDownloads`, `RangeDownloader`, `LlamaBuilds`, `ServerSupervisor` | Removed with upstream project | C08d |
| `CodeAlta.LiveTool` | `BuiltInAltaCommandContributor.*` (CLI archive/artifact/script writers) | Removed with upstream project | C08d/C08e |
| `CodeAlta.Sandbox` | *(no durable stores; local sandbox execution)* | Removed with upstream project | C08f |

## 5. Summary Counts

- **Total upstream projects scanned:** 37 (28 kept runtime libs + 3 kept dev tools + 6 scheduled for removal).
- **`BackupService.UpstreamAuthoritativeStores` entries verified:** 5 / 5 (`StatisticsArchiveStore`, `SessionResumeStore`, `BookmarkStore`, `ExternalConversationHeaderStore`, `SessionViewJournalStore`).
- **LiteDB references:** 0.
