using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Noe.Data.Entities;

namespace Noe.Data.Configurations;

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="CompactionAdoptionEntity"/> to <c>compaction_adoptions</c>.
/// </summary>
public sealed class CompactionAdoptionEntityConfiguration : IEntityTypeConfiguration<CompactionAdoptionEntity>
{
    public const string TableName = "compaction_adoptions";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<CompactionAdoptionEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_compaction_adoptions_state", "state IN ('adopting', 'adopted', 'rolled_back')");
        });

        builder.HasKey(e => new { e.ProviderThreadId, e.CopyId }).HasName("pk_compaction_adoptions");

        builder.Property(e => e.ProviderThreadId).HasColumnName("provider_thread_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.CopyId).HasColumnName("copy_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired();
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.SourceDigest).HasColumnName("source_digest").IsRequired();
        builder.Property(e => e.CopyDigest).HasColumnName("copy_digest").IsRequired();
        builder.Property(e => e.State).HasColumnName("state").IsRequired();
        builder.Property(e => e.CompletionReceipt).HasColumnName("completion_receipt");
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.CompletedAtMs).HasColumnName("completed_at_ms");

        builder.HasIndex(e => new { e.ThreadId, e.State }, "ix_compaction_adoptions_thread_state");
        builder.HasIndex(e => e.ProviderThreadId, "ux_compaction_adoptions_in_flight").IsUnique().HasFilter("state = 'adopting'");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="ContextHandoffEntity"/> to <c>context_handoffs</c>.
/// </summary>
public sealed class ContextHandoffEntityConfiguration : IEntityTypeConfiguration<ContextHandoffEntity>
{
    public const string TableName = "context_handoffs";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<ContextHandoffEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_context_handoffs_state", "state IN ('pending', 'inline', 'injected', 'confirmed_unsent', 'adopted', 'discarded')");
            table.HasCheckConstraint("ck_context_handoffs_payload_size", "payload_utf8_bytes >= 0 AND payload_utf8_bytes <= budget_bytes AND budget_bytes <= 65536");
        });

        builder.HasKey(e => e.HandoffId).HasName("pk_context_handoffs");

        builder.Property(e => e.HandoffId).HasColumnName("handoff_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired();
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.TargetInstanceId).HasColumnName("target_instance_id");
        builder.Property(e => e.TargetProfile).HasColumnName("target_profile");
        builder.Property(e => e.Payload).HasColumnName("payload").IsRequired();
        builder.Property(e => e.PayloadDigest).HasColumnName("payload_digest").IsRequired();
        builder.Property(e => e.PayloadUtf8Bytes).HasColumnName("payload_utf8_bytes");
        builder.Property(e => e.BudgetBytes).HasColumnName("budget_bytes");
        builder.Property(e => e.OmittedItemIdsJson).HasColumnName("omitted_item_ids_json").IsRequired();
        builder.Property(e => e.State).HasColumnName("state").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");

        builder.HasIndex(e => new { e.ThreadId, e.State }, "ix_context_handoffs_thread_state");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="HandoffDeliveryEntity"/> to <c>handoff_deliveries</c>.
/// </summary>
public sealed class HandoffDeliveryEntityConfiguration : IEntityTypeConfiguration<HandoffDeliveryEntity>
{
    public const string TableName = "handoff_deliveries";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<HandoffDeliveryEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_handoff_deliveries_state", "state IN ('pending', 'inline', 'injected', 'confirmed_unsent')");
        });

        builder.HasKey(e => e.DeliveryId).HasName("pk_handoff_deliveries");

        builder.Property(e => e.DeliveryId).HasColumnName("delivery_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.HandoffId).HasColumnName("handoff_id").IsRequired();
        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired();
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.ProviderThreadId).HasColumnName("provider_thread_id");
        builder.Property(e => e.RunId).HasColumnName("run_id");
        builder.Property(e => e.State).HasColumnName("state").IsRequired();
        builder.Property(e => e.Attempt).HasColumnName("attempt");
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");

        builder.HasIndex(e => new { e.HandoffId, e.State }, "ix_handoff_deliveries_handoff_state");
        builder.HasIndex(e => new { e.ThreadId, e.State }, "ix_handoff_deliveries_thread_state");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="ThreadTransferEntity"/> to <c>thread_transfers</c>.
/// </summary>
public sealed class ThreadTransferEntityConfiguration : IEntityTypeConfiguration<ThreadTransferEntity>
{
    public const string TableName = "thread_transfers";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<ThreadTransferEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_thread_transfers_state", "state IN ('requested', 'source_frozen', 'package_durable', 'destination_prepared', 'ownership_committed', 'destination_activated', 'source_retired', 'rolled_back', 'failed')");
            table.HasCheckConstraint("ck_thread_transfers_transfer_trigger", "transfer_trigger IN ('user_request', 'rebalance', 'pre_delete_evacuation')");
            table.HasCheckConstraint("ck_thread_transfers_distinct_peers", "from_peer_id <> to_peer_id");
        });

        builder.HasKey(e => e.TransferId).HasName("pk_thread_transfers");

        builder.Property(e => e.TransferId).HasColumnName("transfer_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.CommandId).HasColumnName("command_id").IsRequired();
        builder.Property(e => e.ThreadId).HasColumnName("thread_id").IsRequired();
        builder.Property(e => e.FromPeerId).HasColumnName("from_peer_id").IsRequired();
        builder.Property(e => e.FromEpoch).HasColumnName("from_epoch");
        builder.Property(e => e.ToPeerId).HasColumnName("to_peer_id").IsRequired();
        builder.Property(e => e.TransferTrigger).HasColumnName("transfer_trigger").IsRequired();
        builder.Property(e => e.CarryChildrenAsBranches).HasColumnName("carry_children_as_branches");
        builder.Property(e => e.PackageDigest).HasColumnName("package_digest");
        builder.Property(e => e.State).HasColumnName("state").IsRequired();
        builder.Property(e => e.AuthorityTerm).HasColumnName("authority_term");
        builder.Property(e => e.Reason).HasColumnName("reason");
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");

        builder.HasIndex(e => e.CommandId, "ux_thread_transfers_command").IsUnique();
        builder.HasIndex(e => e.ThreadId, "ux_thread_transfers_in_flight").IsUnique().HasFilter("state NOT IN ('source_retired', 'rolled_back', 'failed')");
    }
}

/// <summary>
/// [ConsistencyClass: DET-ID] Maps <see cref="ImportReceiptEntity"/> to <c>import_receipts</c>.
/// </summary>
public sealed class ImportReceiptEntityConfiguration : IEntityTypeConfiguration<ImportReceiptEntity>
{
    public const string TableName = "import_receipts";
    public const string ConsistencyClass = "DET-ID";

    public void Configure(EntityTypeBuilder<ImportReceiptEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_import_receipts_source_kind", "source_kind IN ('codealta_session', 'bookmark', 'pending_resume', 'transfer_package')");
            table.HasCheckConstraint("ck_import_receipts_transfer_digest", "transfer_id IS NULL OR package_digest IS NOT NULL");
        });

        builder.HasKey(e => e.ImportId).HasName("pk_import_receipts");

        builder.Property(e => e.ImportId).HasColumnName("import_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.SourceKind).HasColumnName("source_kind").IsRequired();
        builder.Property(e => e.SourceRef).HasColumnName("source_ref").IsRequired();
        builder.Property(e => e.SourceDigest).HasColumnName("source_digest").IsRequired();
        builder.Property(e => e.TargetKind).HasColumnName("target_kind").IsRequired();
        builder.Property(e => e.TargetId).HasColumnName("target_id").IsRequired();
        builder.Property(e => e.TransferId).HasColumnName("transfer_id");
        builder.Property(e => e.PackageDigest).HasColumnName("package_digest");
        builder.Property(e => e.ImportedByPeerId).HasColumnName("imported_by_peer_id").IsRequired();
        builder.Property(e => e.ImportedAtMs).HasColumnName("imported_at_ms");

        builder.HasIndex(e => new { e.SourceKind, e.SourceRef }, "ux_import_receipts_source").IsUnique();
        builder.HasIndex(e => new { e.TransferId, e.PackageDigest }, "ux_import_receipts_transfer").IsUnique().HasFilter("transfer_id IS NOT NULL");
    }
}
