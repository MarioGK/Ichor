using Microsoft.Data.Sqlite;
using Microsoft.EntityFrameworkCore;
using Noe.Data.Configurations;
using Noe.Data.Entities;

namespace Noe.Data;

/// <summary>
/// The EF Core model of <c>noe.db</c> (Plan §5.1, §5.11): the 49 Part-1 tables (D01), the 48 Part-2 tables (D02)
/// and <c>noe_schema_meta</c>. D03 is the single owner of its migrations (<c>src/Noe.Data/Migrations</c>).
/// </summary>
/// <remarks>
/// <para><c>queue_items</c>, <c>dedupe_receipts</c> (D05) and <c>ui_outbox</c> (D06) are raw <c>STRICT</c> SQLite tables.
/// They are not part of this model; <c>InitialCreate</c> creates them with <c>migrationBuilder.Sql</c>, so
/// <c>noe.db</c> holds 100 domain tables in all. <c>AddAlignedStoreColumns</c> (schema v2) also creates the companion
/// store tables listed in <see cref="NoeSchemaMetadata.CompanionStoreTableNames"/>, which are not domain tables.</para>
/// <para>Open databases through <see cref="NoeDbInitializer"/> first: it applies the creation-time PRAGMAs, refuses
/// newer schemas, backs up before migrating, and runs the migrations.</para>
/// </remarks>
public sealed class NoeDbContext(DbContextOptions<NoeDbContext> options) : DbContext(options)
{
    /// <summary>Number of tables mapped by EF Core: 49 (Part 1) + 48 (Part 2) + <c>noe_schema_meta</c>.</summary>
    public const int EfTableCount = 98;

    /// <summary>Number of domain tables in <c>noe.db</c>: 97 EF tables + 3 raw <c>STRICT</c> tables.</summary>
    public const int DomainTableCount = 100;

    public DbSet<NoeSchemaMetaEntry> SchemaMeta => Set<NoeSchemaMetaEntry>();

    // ---- Part 1 (D01): 49 tables ----
    // Mesh & authority (7)
    public DbSet<PeerEntity> Peers => Set<PeerEntity>();
    public DbSet<OplogEntryEntity> Oplog => Set<OplogEntryEntity>();
    public DbSet<PeerCursorEntity> PeerCursors => Set<PeerCursorEntity>();
    public DbSet<SnapshotGenerationEntity> SnapshotGenerations => Set<SnapshotGenerationEntity>();
    public DbSet<AuthorityLogEntryEntity> AuthorityLog => Set<AuthorityLogEntryEntity>();
    public DbSet<AuthorityTermEntity> AuthorityTerms => Set<AuthorityTermEntity>();
    public DbSet<HlcStateEntity> HlcState => Set<HlcStateEntity>();

    // Identity & multiplayer (12)
    public DbSet<UserEntity> Users => Set<UserEntity>();
    public DbSet<WorkspaceEntity> Workspaces => Set<WorkspaceEntity>();
    public DbSet<WorkspaceMemberEntity> WorkspaceMembers => Set<WorkspaceMemberEntity>();
    public DbSet<WorkspaceProjectEntity> WorkspaceProjects => Set<WorkspaceProjectEntity>();
    public DbSet<InviteEntity> Invites => Set<InviteEntity>();
    public DbSet<AppSessionEntity> AppSessions => Set<AppSessionEntity>();
    public DbSet<DeviceEntity> Devices => Set<DeviceEntity>();
    public DbSet<SharedSnapshotEntity> SharedSnapshots => Set<SharedSnapshotEntity>();
    public DbSet<UserNoteEntity> UserNotes => Set<UserNoteEntity>();
    public DbSet<DriveLearningProposalEntity> DriveLearningProposals => Set<DriveLearningProposalEntity>();
    public DbSet<ProviderGrantEntity> ProviderGrants => Set<ProviderGrantEntity>();
    public DbSet<AuditLogEntity> AuditLog => Set<AuditLogEntity>();

    // Projects & Drive (7)
    public DbSet<ProjectEntity> Projects => Set<ProjectEntity>();
    public DbSet<ProjectBotEntity> ProjectBots => Set<ProjectBotEntity>();
    public DbSet<DriveFileEntity> DriveFiles => Set<DriveFileEntity>();
    public DbSet<DriveRevisionEntity> DriveRevisions => Set<DriveRevisionEntity>();
    public DbSet<DriveConflictEntity> DriveConflicts => Set<DriveConflictEntity>();
    public DbSet<RepositoryEntity> Repositories => Set<RepositoryEntity>();
    public DbSet<TaskFolderEntity> TaskFolders => Set<TaskFolderEntity>();

    // Threads & runs (18)
    public DbSet<ThreadEntity> Threads => Set<ThreadEntity>();
    public DbSet<ThreadOwnerEntity> ThreadOwners => Set<ThreadOwnerEntity>();
    public DbSet<ProviderInstanceEntity> ProviderInstances => Set<ProviderInstanceEntity>();
    public DbSet<ProviderAccountEntity> ProviderAccounts => Set<ProviderAccountEntity>();
    public DbSet<ProviderSessionEntity> ProviderSessions => Set<ProviderSessionEntity>();
    public DbSet<NativeHeadEntity> NativeHeads => Set<NativeHeadEntity>();
    public DbSet<ProviderThreadEntity> ProviderThreads => Set<ProviderThreadEntity>();
    public DbSet<RunEntity> Runs => Set<RunEntity>();
    public DbSet<RunAttemptEntity> RunAttempts => Set<RunAttemptEntity>();
    public DbSet<ProviderTurnEntity> ProviderTurns => Set<ProviderTurnEntity>();
    public DbSet<CommandReceiptEntity> CommandReceipts => Set<CommandReceiptEntity>();
    public DbSet<JournalGenerationEntity> JournalGenerations => Set<JournalGenerationEntity>();
    public DbSet<JournalRefEntity> JournalRefs => Set<JournalRefEntity>();
    public DbSet<AttachmentManifestEntity> AttachmentManifests => Set<AttachmentManifestEntity>();
    public DbSet<CheckpointEntity> Checkpoints => Set<CheckpointEntity>();
    public DbSet<CheckpointGapEntity> CheckpointGaps => Set<CheckpointGapEntity>();
    public DbSet<WorktreeLeaseEntity> WorktreeLeases => Set<WorktreeLeaseEntity>();
    public DbSet<WorkItemEntity> WorkItems => Set<WorkItemEntity>();

    // Compaction & handoff (5)
    public DbSet<CompactionAdoptionEntity> CompactionAdoptions => Set<CompactionAdoptionEntity>();
    public DbSet<ContextHandoffEntity> ContextHandoffs => Set<ContextHandoffEntity>();
    public DbSet<HandoffDeliveryEntity> HandoffDeliveries => Set<HandoffDeliveryEntity>();
    public DbSet<ThreadTransferEntity> ThreadTransfers => Set<ThreadTransferEntity>();
    public DbSet<ImportReceiptEntity> ImportReceipts => Set<ImportReceiptEntity>();

    // ---- Part 2 (D02): 48 tables ----
    // Sandboxes (11)
    public DbSet<SandboxEntity> Sandboxes => Set<SandboxEntity>();
    public DbSet<SandboxIntentEntity> SandboxIntents => Set<SandboxIntentEntity>();
    public DbSet<PlacementReservationEntity> PlacementReservations => Set<PlacementReservationEntity>();
    public DbSet<LifecycleHoldEntity> LifecycleHolds => Set<LifecycleHoldEntity>();
    public DbSet<EvacuationManifestEntity> EvacuationManifests => Set<EvacuationManifestEntity>();
    public DbSet<EvacuationAckEntity> EvacuationAcks => Set<EvacuationAckEntity>();
    public DbSet<DeletionReceiptEntity> DeletionReceipts => Set<DeletionReceiptEntity>();
    public DbSet<BaseSnapshotEntity> BaseSnapshots => Set<BaseSnapshotEntity>();
    public DbSet<SnapshotDependencyEntity> SnapshotDependencies => Set<SnapshotDependencyEntity>();
    public DbSet<BudgetReservationEntity> BudgetReservations => Set<BudgetReservationEntity>();
    public DbSet<QuotaLeaseEntity> QuotaLeases => Set<QuotaLeaseEntity>();

    // Vault & policy (8)
    public DbSet<VaultKeyGenerationEntity> VaultKeyGenerations => Set<VaultKeyGenerationEntity>();
    public DbSet<SecretEntity> Secrets => Set<SecretEntity>();
    public DbSet<SecretGrantEntity> SecretGrants => Set<SecretGrantEntity>();
    public DbSet<GrantGenerationEntity> GrantGenerations => Set<GrantGenerationEntity>();
    public DbSet<PolicyVersionEntity> PolicyVersions => Set<PolicyVersionEntity>();
    public DbSet<CapabilityManifestEntity> CapabilityManifests => Set<CapabilityManifestEntity>();
    public DbSet<ProtectedPathSetEntity> ProtectedPathSets => Set<ProtectedPathSetEntity>();
    public DbSet<SecretRequestBindingEntity> SecretRequestBindings => Set<SecretRequestBindingEntity>();

    // Registry (4)
    public DbSet<McpServerEntity> McpServers => Set<McpServerEntity>();
    public DbSet<McpOAuthGrantEntity> McpOauthGrants => Set<McpOAuthGrantEntity>();
    public DbSet<SkillEntity> Skills => Set<SkillEntity>();
    public DbSet<SkillPinEntity> SkillPins => Set<SkillPinEntity>();

    // Events & ledger (10 EF tables; queue_items, dedupe_receipts and ui_outbox are raw STRICT SQL)
    public DbSet<InboxReceiptEntity> InboxReceipts => Set<InboxReceiptEntity>();
    public DbSet<RoutingDecisionEntity> RoutingDecisions => Set<RoutingDecisionEntity>();
    public DbSet<CoalescingBucketEntity> CoalescingBuckets => Set<CoalescingBucketEntity>();
    public DbSet<HandlerEntity> Handlers => Set<HandlerEntity>();
    public DbSet<HandlerVersionEntity> HandlerVersions => Set<HandlerVersionEntity>();
    public DbSet<HandlerRunEntity> HandlerRuns => Set<HandlerRunEntity>();
    public DbSet<CallEntity> Calls => Set<CallEntity>();
    public DbSet<WaitSubscriptionEntity> WaitSubscriptions => Set<WaitSubscriptionEntity>();
    public DbSet<EffectEntity> Effects => Set<EffectEntity>();
    public DbSet<EffectAttemptEntity> EffectAttempts => Set<EffectAttemptEntity>();

    // Verification & merge (7)
    public DbSet<VerificationRoundEntity> VerificationRounds => Set<VerificationRoundEntity>();
    public DbSet<CheckAttemptEntity> CheckAttempts => Set<CheckAttemptEntity>();
    public DbSet<EvidenceRecordEntity> EvidenceRecords => Set<EvidenceRecordEntity>();
    public DbSet<ReviewFindingEntity> ReviewFindings => Set<ReviewFindingEntity>();
    public DbSet<ApprovalRecordEntity> ApprovalRecords => Set<ApprovalRecordEntity>();
    public DbSet<MergeIntentEntity> MergeIntents => Set<MergeIntentEntity>();
    public DbSet<StackedPrChainEntity> StackedPrChains => Set<StackedPrChainEntity>();

    // Telemetry & product (8)
    public DbSet<RunFactEntity> RunFacts => Set<RunFactEntity>();
    public DbSet<NeedsYouEntity> NeedsYou => Set<NeedsYouEntity>();
    public DbSet<NeedsYouClaimEntity> NeedsYouClaims => Set<NeedsYouClaimEntity>();
    public DbSet<ModelProfileEntity> ModelProfiles => Set<ModelProfileEntity>();
    public DbSet<ProviderProfileEntity> ProviderProfiles => Set<ProviderProfileEntity>();
    public DbSet<PushSubscriptionEntity> PushSubscriptions => Set<PushSubscriptionEntity>();
    public DbSet<RestoreDrillEntity> RestoreDrills => Set<RestoreDrillEntity>();
    public DbSet<BackupManifestEntity> BackupManifests => Set<BackupManifestEntity>();

    /// <summary>Options for a context that uses an open connection the caller owns (the writer's or the initializer's).</summary>
    public static DbContextOptions<NoeDbContext> CreateOptions(SqliteConnection connection)
    {
        ArgumentNullException.ThrowIfNull(connection);
        return new DbContextOptionsBuilder<NoeDbContext>().UseSqlite(connection).Options;
    }

    /// <summary>
    /// Options for a read-only context that uses an open connection the caller owns without tracking materialized entities.
    /// </summary>
    public static DbContextOptions<NoeDbContext> CreateNoTrackingOptions(SqliteConnection connection)
    {
        ArgumentNullException.ThrowIfNull(connection);
        return new DbContextOptionsBuilder<NoeDbContext>()
            .UseSqlite(connection)
            .UseQueryTrackingBehavior(QueryTrackingBehavior.NoTracking)
            .Options;
    }

    /// <summary>Options for a context that opens its own connections from <paramref name="connectionString"/>.</summary>
    public static DbContextOptions<NoeDbContext> CreateOptions(string connectionString)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(connectionString);
        return new DbContextOptionsBuilder<NoeDbContext>().UseSqlite(connectionString).Options;
    }

    protected override void OnModelCreating(ModelBuilder modelBuilder)
    {
        modelBuilder.ApplyNoePart1Configurations();
        modelBuilder.ApplyNoePart2Configurations();
        modelBuilder.ApplyConfiguration(new NoeSchemaMetaEntryConfiguration());
    }
}
