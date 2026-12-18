using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Applies the D01 Part-1 configurations (§5.11 groups: mesh &amp; authority, identity &amp; multiplayer,
/// projects &amp; Drive, threads &amp; runs, compaction &amp; handoff). <c>NoeDbContext</c> (D03) calls
/// <see cref="ApplyNoePart1Configurations"/> from <c>OnModelCreating</c>.
/// </summary>
/// <remarks>
/// Conventions: exact snake_case table and column names; timestamps are Unix milliseconds in <c>*_at_ms</c>
/// INTEGER columns; SHA-256 digests are lowercase hex TEXT, except secret-bearing token hashes
/// (<c>invites.token_hash</c>, <c>app_sessions.token_hash</c>, <c>shared_snapshots.hmac_digest</c>), which are
/// 32-byte BLOBs and never plaintext; enum-like values are snake_case TEXT guarded by CHECK constraints.
/// No foreign keys are declared: replicated rows may arrive out of causal order, so writers enforce references.
/// Every "unique per optional scope" constraint is a pair of partial unique indexes
/// (<c>scope IS NOT NULL</c> / <c>scope IS NULL</c>) and never relies on SQLite NULL semantics.
/// </remarks>
public static class Part1ModelBuilderExtensions
{
    /// <summary>The 49 Part-1 table names, in §5.11 order.</summary>
    public static IReadOnlyList<string> TableNames { get; } =
    [
        PeerEntityConfiguration.TableName,
        OplogEntryEntityConfiguration.TableName,
        PeerCursorEntityConfiguration.TableName,
        SnapshotGenerationEntityConfiguration.TableName,
        AuthorityLogEntryEntityConfiguration.TableName,
        AuthorityTermEntityConfiguration.TableName,
        HlcStateEntityConfiguration.TableName,
        UserEntityConfiguration.TableName,
        WorkspaceEntityConfiguration.TableName,
        WorkspaceMemberEntityConfiguration.TableName,
        WorkspaceProjectEntityConfiguration.TableName,
        InviteEntityConfiguration.TableName,
        AppSessionEntityConfiguration.TableName,
        DeviceEntityConfiguration.TableName,
        SharedSnapshotEntityConfiguration.TableName,
        UserNoteEntityConfiguration.TableName,
        DriveLearningProposalEntityConfiguration.TableName,
        ProviderGrantEntityConfiguration.TableName,
        AuditLogEntityConfiguration.TableName,
        ProjectEntityConfiguration.TableName,
        ProjectBotEntityConfiguration.TableName,
        DriveFileEntityConfiguration.TableName,
        DriveRevisionEntityConfiguration.TableName,
        DriveConflictEntityConfiguration.TableName,
        RepositoryEntityConfiguration.TableName,
        TaskFolderEntityConfiguration.TableName,
        ThreadEntityConfiguration.TableName,
        ThreadOwnerEntityConfiguration.TableName,
        ProviderInstanceEntityConfiguration.TableName,
        ProviderAccountEntityConfiguration.TableName,
        ProviderSessionEntityConfiguration.TableName,
        NativeHeadEntityConfiguration.TableName,
        ProviderThreadEntityConfiguration.TableName,
        RunEntityConfiguration.TableName,
        RunAttemptEntityConfiguration.TableName,
        ProviderTurnEntityConfiguration.TableName,
        CommandReceiptEntityConfiguration.TableName,
        JournalGenerationEntityConfiguration.TableName,
        JournalRefEntityConfiguration.TableName,
        AttachmentManifestEntityConfiguration.TableName,
        CheckpointEntityConfiguration.TableName,
        CheckpointGapEntityConfiguration.TableName,
        WorktreeLeaseEntityConfiguration.TableName,
        WorkItemEntityConfiguration.TableName,
        CompactionAdoptionEntityConfiguration.TableName,
        ContextHandoffEntityConfiguration.TableName,
        HandoffDeliveryEntityConfiguration.TableName,
        ThreadTransferEntityConfiguration.TableName,
        ImportReceiptEntityConfiguration.TableName,
    ];

    public static ModelBuilder ApplyNoePart1Configurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
        // Mesh & authority
        modelBuilder.ApplyConfiguration(new PeerEntityConfiguration());
        modelBuilder.ApplyConfiguration(new OplogEntryEntityConfiguration());
        modelBuilder.ApplyConfiguration(new PeerCursorEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SnapshotGenerationEntityConfiguration());
        modelBuilder.ApplyConfiguration(new AuthorityLogEntryEntityConfiguration());
        modelBuilder.ApplyConfiguration(new AuthorityTermEntityConfiguration());
        modelBuilder.ApplyConfiguration(new HlcStateEntityConfiguration());
        // Identity & multiplayer
        modelBuilder.ApplyConfiguration(new UserEntityConfiguration());
        modelBuilder.ApplyConfiguration(new WorkspaceEntityConfiguration());
        modelBuilder.ApplyConfiguration(new WorkspaceMemberEntityConfiguration());
        modelBuilder.ApplyConfiguration(new WorkspaceProjectEntityConfiguration());
        modelBuilder.ApplyConfiguration(new InviteEntityConfiguration());
        modelBuilder.ApplyConfiguration(new AppSessionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new DeviceEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SharedSnapshotEntityConfiguration());
        modelBuilder.ApplyConfiguration(new UserNoteEntityConfiguration());
        modelBuilder.ApplyConfiguration(new DriveLearningProposalEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProviderGrantEntityConfiguration());
        modelBuilder.ApplyConfiguration(new AuditLogEntityConfiguration());
        // Projects & Drive
        modelBuilder.ApplyConfiguration(new ProjectEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProjectBotEntityConfiguration());
        modelBuilder.ApplyConfiguration(new DriveFileEntityConfiguration());
        modelBuilder.ApplyConfiguration(new DriveRevisionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new DriveConflictEntityConfiguration());
        modelBuilder.ApplyConfiguration(new RepositoryEntityConfiguration());
        modelBuilder.ApplyConfiguration(new TaskFolderEntityConfiguration());
        // Threads & runs
        modelBuilder.ApplyConfiguration(new ThreadEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ThreadOwnerEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProviderInstanceEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProviderAccountEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProviderSessionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new NativeHeadEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProviderThreadEntityConfiguration());
        modelBuilder.ApplyConfiguration(new RunEntityConfiguration());
        modelBuilder.ApplyConfiguration(new RunAttemptEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProviderTurnEntityConfiguration());
        modelBuilder.ApplyConfiguration(new CommandReceiptEntityConfiguration());
        modelBuilder.ApplyConfiguration(new JournalGenerationEntityConfiguration());
        modelBuilder.ApplyConfiguration(new JournalRefEntityConfiguration());
        modelBuilder.ApplyConfiguration(new AttachmentManifestEntityConfiguration());
        modelBuilder.ApplyConfiguration(new CheckpointEntityConfiguration());
        modelBuilder.ApplyConfiguration(new CheckpointGapEntityConfiguration());
        modelBuilder.ApplyConfiguration(new WorktreeLeaseEntityConfiguration());
        modelBuilder.ApplyConfiguration(new WorkItemEntityConfiguration());
        // Compaction & handoff
        modelBuilder.ApplyConfiguration(new CompactionAdoptionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ContextHandoffEntityConfiguration());
        modelBuilder.ApplyConfiguration(new HandoffDeliveryEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ThreadTransferEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ImportReceiptEntityConfiguration());
        return modelBuilder;
    }
}
