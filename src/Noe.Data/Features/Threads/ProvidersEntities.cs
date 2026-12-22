namespace Noe.Data.Entities;

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>provider_instances</c>. A configured provider instance. Name is unique per optional project scope via two partial unique indexes (§5.11 nullable uniqueness rule): project-scoped and global.
/// </summary>
public sealed class ProviderInstanceEntity
{
    /// <summary><c>instance_id</c>: Instance identifier (<c>ProviderInstanceId</c>).</summary>
    public string InstanceId { get; set; } = "";

    /// <summary><c>project_id</c>: Project scope; null = global instance.</summary>
    public string? ProjectId { get; set; }

    /// <summary><c>name</c>: Instance name, unique within its scope.</summary>
    public string Name { get; set; } = "";

    /// <summary><c>provider_kind</c>: <c>direct_api|open_code|codex|claude_code|antigravity|pi</c>.</summary>
    public string ProviderKind { get; set; } = "";

    /// <summary><c>harness_parity</c>: Harness parity tag.</summary>
    public string HarnessParity { get; set; } = "";

    /// <summary><c>provider_account_id</c>: Provider account used for credentials.</summary>
    public string? ProviderAccountId { get; set; }

    /// <summary><c>peer_id</c>: Peer the instance runs on, if pinned.</summary>
    public string? PeerId { get; set; }

    /// <summary><c>generation_version</c>: Pinned provider generation version.</summary>
    public string? GenerationVersion { get; set; }

    /// <summary><c>config_json</c>: Instance configuration JSON (no secrets).</summary>
    public string ConfigJson { get; set; } = "";

    /// <summary><c>enabled</c>: Enabled flag.</summary>
    public bool Enabled { get; set; }

    /// <summary><c>lww_hlc</c>: HLC stamp of the last descriptor write.</summary>
    public string LwwHlc { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last write.</summary>
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>provider_accounts</c>. A provider billing account with its rate windows (§12.4). External account references are unique per optional owner scope via two partial unique indexes: personal (owner set) and workspace-shared (owner null).
/// </summary>
public sealed class ProviderAccountEntity
{
    /// <summary><c>account_id</c>: Account identifier.</summary>
    public string AccountId { get; set; } = "";

    /// <summary><c>provider_kind</c>: Provider kind.</summary>
    public string ProviderKind { get; set; } = "";

    /// <summary><c>display_name</c>: Display name.</summary>
    public string DisplayName { get; set; } = "";

    /// <summary><c>owner_user_id</c>: Personal owner; null = workspace-shared account.</summary>
    public string? OwnerUserId { get; set; }

    /// <summary><c>workspace_id</c>: Workspace of a shared account.</summary>
    public string? WorkspaceId { get; set; }

    /// <summary><c>external_account_ref</c>: Provider-side account reference.</summary>
    public string ExternalAccountRef { get; set; } = "";

    /// <summary><c>auth_kind</c>: <c>api_key|subscription|oauth</c>.</summary>
    public string AuthKind { get; set; } = "";

    /// <summary><c>secret_id</c>: Vault secret holding the credential (never the credential itself).</summary>
    public string? SecretId { get; set; }

    /// <summary><c>rpm_limit</c>: Requests per minute limit.</summary>
    public int? RpmLimit { get; set; }

    /// <summary><c>tpm_limit</c>: Tokens per minute limit.</summary>
    public long? TpmLimit { get; set; }

    /// <summary><c>concurrency_limit</c>: Concurrent request limit.</summary>
    public int? ConcurrencyLimit { get; set; }

    /// <summary><c>cost_window_json</c>: Cost window configuration JSON.</summary>
    public string? CostWindowJson { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last write.</summary>
    public long UpdatedAtMs { get; set; }

    /// <summary><c>disabled_at_ms</c>: Unix ms the account was disabled.</summary>
    public long? DisabledAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>provider_sessions</c>. A native provider session opened for <c>(thread_id, owner_epoch)</c> (§12.1). Written only by the owner; epoch-fenced.
/// </summary>
public sealed class ProviderSessionEntity
{
    /// <summary><c>instance_id</c>: Provider instance.</summary>
    public string InstanceId { get; set; } = "";

    /// <summary><c>native_session_id</c>: Native session identifier (<c>ProviderThreadId</c>).</summary>
    public string NativeSessionId { get; set; } = "";

    /// <summary><c>thread_id</c>: Thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>owner_epoch</c>: Owner epoch the session is bound to.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>generation_version</c>: Provider generation version.</summary>
    public string GenerationVersion { get; set; } = "";

    /// <summary><c>resume_token</c>: Opaque resume token.</summary>
    public string? ResumeToken { get; set; }

    /// <summary><c>opened_at_ms</c>: Unix ms of open.</summary>
    public long OpenedAtMs { get; set; }

    /// <summary><c>closed_at_ms</c>: Unix ms of close.</summary>
    public long? ClosedAtMs { get; set; }

    /// <summary><c>close_reason</c>: Why the session closed.</summary>
    public string? CloseReason { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>native_heads</c>. Pointer to the current native session behind a provider thread, with its content digest. Compaction adoption recovery compares this digest with the adoption's source and copy digests (§14.2).
/// </summary>
public sealed class NativeHeadEntity
{
    /// <summary><c>provider_thread_id</c>: Provider thread.</summary>
    public string ProviderThreadId { get; set; } = "";

    /// <summary><c>instance_id</c>: Provider instance.</summary>
    public string InstanceId { get; set; } = "";

    /// <summary><c>native_session_id</c>: Current native session.</summary>
    public string NativeSessionId { get; set; } = "";

    /// <summary><c>head_digest</c>: SHA-256 hex of the native session at the pointer.</summary>
    public string HeadDigest { get; set; } = "";

    /// <summary><c>cursor</c>: Native transcript cursor.</summary>
    public long Cursor { get; set; }

    /// <summary><c>owner_epoch</c>: Owner epoch of the last write.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last swap.</summary>
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Table <c>provider_threads</c>. A provider-side conversation bound to a Noe thread; retired on compaction adoption or provider switch.
/// </summary>
public sealed class ProviderThreadEntity
{
    /// <summary><c>provider_thread_id</c>: Provider thread identifier (<c>ProviderThreadId</c>).</summary>
    public string ProviderThreadId { get; set; } = "";

    /// <summary><c>thread_id</c>: Noe thread.</summary>
    public string ThreadId { get; set; } = "";

    /// <summary><c>instance_id</c>: Provider instance.</summary>
    public string InstanceId { get; set; } = "";

    /// <summary><c>provider_kind</c>: Provider kind.</summary>
    public string ProviderKind { get; set; } = "";

    /// <summary><c>owner_epoch</c>: Owner epoch at creation.</summary>
    public long OwnerEpoch { get; set; }

    /// <summary><c>parent_provider_thread_id</c>: Source provider thread for a compaction copy or fork.</summary>
    public string? ParentProviderThreadId { get; set; }

    /// <summary><c>state</c>: <c>active|copy|retired</c>.</summary>
    public string State { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>retired_at_ms</c>: Unix ms of retirement.</summary>
    public long? RetiredAtMs { get; set; }
}
