namespace Noe.Data.Entities;

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>users</c>. A workspace user (§8.2).
/// </summary>
public sealed class UserEntity
{
    /// <summary><c>user_id</c>: User identifier (<c>UserId</c>).</summary>
    public string UserId { get; set; } = "";

    /// <summary><c>display_name</c>: Display name.</summary>
    public string DisplayName { get; set; } = "";

    /// <summary><c>handle</c>: Unique handle.</summary>
    public string Handle { get; set; } = "";

    /// <summary><c>avatar_accent</c>: Avatar accent token.</summary>
    public string AvatarAccent { get; set; } = "";

    /// <summary><c>netbird_user_ref</c>: NetBird user reference.</summary>
    public string? NetbirdUserRef { get; set; }

    /// <summary><c>password_verifier</c>: PBKDF2-SHA256 (600k) verifier for step-up. Never a plaintext password.</summary>
    public string? PasswordVerifier { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>disabled_at_ms</c>: Unix ms the user was disabled.</summary>
    public long? DisabledAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>workspaces</c>. A multiplayer workspace (§8.2).
/// </summary>
public sealed class WorkspaceEntity
{
    /// <summary><c>workspace_id</c>: Workspace identifier.</summary>
    public string WorkspaceId { get; set; } = "";

    /// <summary><c>name</c>: Workspace name.</summary>
    public string Name { get; set; } = "";

    /// <summary><c>owner_user_id</c>: Owning user.</summary>
    public string OwnerUserId { get; set; } = "";

    /// <summary><c>default_accent</c>: Default accent token.</summary>
    public string DefaultAccent { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>workspace_members</c>. Workspace membership; role changes are AUTH commands (§8.2).
/// </summary>
public sealed class WorkspaceMemberEntity
{
    /// <summary><c>workspace_id</c>: Workspace.</summary>
    public string WorkspaceId { get; set; } = "";

    /// <summary><c>user_id</c>: Member user.</summary>
    public string UserId { get; set; } = "";

    /// <summary><c>role</c>: <c>owner|collaborator|viewer</c>.</summary>
    public string Role { get; set; } = "";

    /// <summary><c>invited_by</c>: Inviting user.</summary>
    public string? InvitedBy { get; set; }

    /// <summary><c>joined_at_ms</c>: Unix ms the member joined.</summary>
    public long JoinedAtMs { get; set; }

    /// <summary><c>removed_at_ms</c>: Unix ms the member was removed.</summary>
    public long? RemovedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-SET] Table <c>workspace_projects</c>. Workspace↔project link as an observed-remove set element (§4.1). <c>dot_*</c> is the add dot; removal sets <c>removed_at_ms</c> and the tombstone is retired only by causal stability.
/// </summary>
public sealed class WorkspaceProjectEntity
{
    /// <summary><c>workspace_id</c>: Workspace.</summary>
    public string WorkspaceId { get; set; } = "";

    /// <summary><c>project_id</c>: Linked project.</summary>
    public string ProjectId { get; set; } = "";

    /// <summary><c>added_by</c>: User that added the link.</summary>
    public string AddedBy { get; set; } = "";

    /// <summary><c>added_at_ms</c>: Unix ms of the add.</summary>
    public long AddedAtMs { get; set; }

    /// <summary><c>dot_peer_id</c>: Add dot: origin peer.</summary>
    public string DotPeerId { get; set; } = "";

    /// <summary><c>dot_incarnation</c>: Add dot: origin incarnation.</summary>
    public string DotIncarnation { get; set; } = "";

    /// <summary><c>dot_seq</c>: Add dot: origin sequence.</summary>
    public long DotSeq { get; set; }

    /// <summary><c>removed_at_ms</c>: Tombstone: Unix ms of the observed remove.</summary>
    public long? RemovedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>invites</c>. Workspace invite (§8.2). Stores only <c>token_hash</c> (SHA-256 of the token), never the plaintext token.
/// </summary>
public sealed class InviteEntity
{
    /// <summary><c>invite_id</c>: Invite identifier.</summary>
    public string InviteId { get; set; } = "";

    /// <summary><c>workspace_id</c>: Target workspace.</summary>
    public string WorkspaceId { get; set; } = "";

    /// <summary><c>role</c>: <c>owner|collaborator|viewer</c>.</summary>
    public string Role { get; set; } = "";

    /// <summary><c>token_hash</c>: SHA-256 of the invite token (32 bytes). The token itself is never persisted.</summary>
    public byte[] TokenHash { get; set; } = [];

    /// <summary><c>created_by</c>: Issuing user.</summary>
    public string CreatedBy { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of issue.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>expires_at_ms</c>: Unix ms of expiry (at most 72 h after issue).</summary>
    public long ExpiresAtMs { get; set; }

    /// <summary><c>used_at_ms</c>: Unix ms the invite was redeemed.</summary>
    public long? UsedAtMs { get; set; }

    /// <summary><c>used_by_user_id</c>: Redeeming user.</summary>
    public string? UsedByUserId { get; set; }

    /// <summary><c>revoked_at_ms</c>: Unix ms of revocation.</summary>
    public long? RevokedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>app_sessions</c>. Device session (§8.2). Stores only <c>token_hash</c>, never the bearer token; revocation replicates immediately.
/// </summary>
public sealed class AppSessionEntity
{
    /// <summary><c>session_id</c>: Session identifier (<c>SessionId</c>).</summary>
    public string SessionId { get; set; } = "";

    /// <summary><c>token_hash</c>: SHA-256 of the session token (32 bytes). The token itself is never persisted.</summary>
    public byte[] TokenHash { get; set; } = [];

    /// <summary><c>user_id</c>: Session user.</summary>
    public string UserId { get; set; } = "";

    /// <summary><c>device_id</c>: Device the session belongs to.</summary>
    public string DeviceId { get; set; } = "";

    /// <summary><c>ua_digest</c>: SHA-256 hex of the user agent.</summary>
    public string UaDigest { get; set; } = "";

    /// <summary><c>mesh_peer_ref</c>: Mesh peer the session came through.</summary>
    public string? MeshPeerRef { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>last_seen_at_ms</c>: Unix ms of last use.</summary>
    public long LastSeenAtMs { get; set; }

    /// <summary><c>expires_at_ms</c>: Unix ms of expiry.</summary>
    public long ExpiresAtMs { get; set; }

    /// <summary><c>step_up_at_ms</c>: Unix ms of the last step-up verification.</summary>
    public long? StepUpAtMs { get; set; }

    /// <summary><c>revoked_at_ms</c>: Unix ms of revocation.</summary>
    public long? RevokedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>devices</c>. A user device (§8.2).
/// </summary>
public sealed class DeviceEntity
{
    /// <summary><c>device_id</c>: Device identifier.</summary>
    public string DeviceId { get; set; } = "";

    /// <summary><c>user_id</c>: Owning user.</summary>
    public string UserId { get; set; } = "";

    /// <summary><c>kind</c>: <c>desktop|browser|pwa</c>.</summary>
    public string Kind { get; set; } = "";

    /// <summary><c>name</c>: Device name.</summary>
    public string Name { get; set; } = "";

    /// <summary><c>push_subscription_id</c>: Web Push subscription, if any.</summary>
    public string? PushSubscriptionId { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of registration.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>revoked_at_ms</c>: Unix ms of revocation.</summary>
    public long? RevokedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>shared_snapshots</c>. Read-only share link bound to one frozen snapshot (§8.1). Stores only the link's <c>hmac_digest</c> (SHA-256 of the HMAC token), never the token.
/// </summary>
public sealed class SharedSnapshotEntity
{
    /// <summary><c>snapshot_id</c>: Share snapshot identifier (<c>ShareSnapshotId</c>).</summary>
    public string SnapshotId { get; set; } = "";

    /// <summary><c>workspace_id</c>: Owning workspace.</summary>
    public string WorkspaceId { get; set; } = "";

    /// <summary><c>kind</c>: <c>pow|page|report|thread_excerpt</c>.</summary>
    public string Kind { get; set; } = "";

    /// <summary><c>source_ref</c>: Reference to the frozen source.</summary>
    public string SourceRef { get; set; } = "";

    /// <summary><c>frozen_html_ref</c>: CAS reference to the frozen HTML.</summary>
    public string FrozenHtmlRef { get; set; } = "";

    /// <summary><c>frozen_json_ref</c>: CAS reference to frozen JSON, if any.</summary>
    public string? FrozenJsonRef { get; set; }

    /// <summary><c>content_digest</c>: SHA-256 hex of the frozen content.</summary>
    public string ContentDigest { get; set; } = "";

    /// <summary><c>hmac_digest</c>: SHA-256 of the HMAC link token (32 bytes). The token itself is never persisted.</summary>
    public byte[] HmacDigest { get; set; } = [];

    /// <summary><c>key_generation</c>: Vault key generation used to sign the link.</summary>
    public long KeyGeneration { get; set; }

    /// <summary><c>public_route</c>: Served on the public route.</summary>
    public bool PublicRoute { get; set; }

    /// <summary><c>view_count</c>: View counter.</summary>
    public long ViewCount { get; set; }

    /// <summary><c>created_by</c>: Issuing user.</summary>
    public string CreatedBy { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of issue.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>expires_at_ms</c>: Unix ms of expiry.</summary>
    public long? ExpiresAtMs { get; set; }

    /// <summary><c>revoked_at_ms</c>: Unix ms of revocation.</summary>
    public long? RevokedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-CAS] Table <c>user_notes</c>. Private per-user notes for a project (§8.2), versioned for compare-and-swap; injected only into that user's runs.
/// </summary>
public sealed class UserNoteEntity
{
    /// <summary><c>user_id</c>: Owning user.</summary>
    public string UserId { get; set; } = "";

    /// <summary><c>project_id</c>: Project.</summary>
    public string ProjectId { get; set; } = "";

    /// <summary><c>content</c>: Markdown content.</summary>
    public string Content { get; set; } = "";

    /// <summary><c>content_digest</c>: SHA-256 hex of <c>content</c>.</summary>
    public string ContentDigest { get; set; } = "";

    /// <summary><c>version</c>: CAS version (concurrency token).</summary>
    public long Version { get; set; }

    /// <summary><c>updated_at_ms</c>: Unix ms of the last write.</summary>
    public long UpdatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>drive_learning_proposals</c>. Proposed patch to <c>BOT.md</c>/<c>TEAM.md</c> awaiting an owner decision (§8.2).
/// </summary>
public sealed class DriveLearningProposalEntity
{
    /// <summary><c>proposal_id</c>: Proposal identifier.</summary>
    public string ProposalId { get; set; } = "";

    /// <summary><c>project_id</c>: Project.</summary>
    public string ProjectId { get; set; } = "";

    /// <summary><c>path</c>: <c>BOT.md|TEAM.md</c>.</summary>
    public string Path { get; set; } = "";

    /// <summary><c>base_version</c>: Drive version the patch applies to.</summary>
    public long BaseVersion { get; set; }

    /// <summary><c>patch</c>: Proposed patch.</summary>
    public string Patch { get; set; } = "";

    /// <summary><c>proposed_by_user_id</c>: Proposing user.</summary>
    public string ProposedByUserId { get; set; } = "";

    /// <summary><c>source_thread_id</c>: Thread the proposal came from.</summary>
    public string? SourceThreadId { get; set; }

    /// <summary><c>state</c>: <c>open|approved|rejected|superseded</c>.</summary>
    public string State { get; set; } = "";

    /// <summary><c>decided_by</c>: Deciding user.</summary>
    public string? DecidedBy { get; set; }

    /// <summary><c>decided_at_ms</c>: Unix ms of the decision.</summary>
    public long? DecidedAtMs { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of creation.</summary>
    public long CreatedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: AUTH] Table <c>provider_grants</c>. Grant of a provider account to a workspace or user (§8.3): no silent escalation to personal credentials.
/// </summary>
public sealed class ProviderGrantEntity
{
    /// <summary><c>grant_id</c>: Grant identifier (<c>GrantId</c>).</summary>
    public string GrantId { get; set; } = "";

    /// <summary><c>provider_account_id</c>: Granted provider account.</summary>
    public string ProviderAccountId { get; set; } = "";

    /// <summary><c>owner_user_id</c>: Account owner issuing the grant.</summary>
    public string OwnerUserId { get; set; } = "";

    /// <summary><c>grantee</c>: <c>workspace:{id}</c> or <c>user:{id}</c>.</summary>
    public string Grantee { get; set; } = "";

    /// <summary><c>scope</c>: Grant scope.</summary>
    public string Scope { get; set; } = "";

    /// <summary>
    /// <c>project_id</c>: Project the grant is confined to; null for a grant that is not project-scoped.
    /// Added by <c>AddAlignedStoreColumns</c> (schema v2) so the multiplayer store's project-scoped grants persist (RSEC-H1).
    /// </summary>
    public string? ProjectId { get; set; }

    /// <summary><c>created_at_ms</c>: Unix ms of issue.</summary>
    public long CreatedAtMs { get; set; }

    /// <summary><c>expires_at_ms</c>: Unix ms of expiry.</summary>
    public long? ExpiresAtMs { get; set; }

    /// <summary><c>revoked_at_ms</c>: Unix ms of revocation.</summary>
    public long? RevokedAtMs { get; set; }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Table <c>audit_log</c>. Immutable audit record (§8.2, §20). Never updated.
/// </summary>
public sealed class AuditLogEntity
{
    /// <summary><c>audit_id</c>: Audit identifier.</summary>
    public string AuditId { get; set; } = "";

    /// <summary><c>workspace_id</c>: Workspace.</summary>
    public string WorkspaceId { get; set; } = "";

    /// <summary><c>actor_user_id</c>: Acting user; null for system activity.</summary>
    public string? ActorUserId { get; set; }

    /// <summary><c>run_as_user_id</c>: Effective run-as user.</summary>
    public string? RunAsUserId { get; set; }

    /// <summary><c>run_as_policy</c>: <c>actor|bot_default|explicit_grant</c>.</summary>
    public string RunAsPolicy { get; set; } = "";

    /// <summary><c>grant_id</c>: Provider grant used, if any.</summary>
    public string? GrantId { get; set; }

    /// <summary><c>authority_term</c>: Authority term in force.</summary>
    public long AuthorityTerm { get; set; }

    /// <summary><c>action</c>: Audited action.</summary>
    public string Action { get; set; } = "";

    /// <summary><c>target_kind</c>: Target resource kind.</summary>
    public string TargetKind { get; set; } = "";

    /// <summary><c>target_id</c>: Target resource identifier.</summary>
    public string TargetId { get; set; } = "";

    /// <summary><c>details_digest</c>: SHA-256 hex of the details payload.</summary>
    public string DetailsDigest { get; set; } = "";

    /// <summary><c>created_at_ms</c>: Unix ms of the event.</summary>
    public long CreatedAtMs { get; set; }
}
