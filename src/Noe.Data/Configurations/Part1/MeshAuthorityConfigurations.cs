using Microsoft.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore.Metadata.Builders;
using Noe.Data.Entities;

namespace Noe.Data.Configurations;

/// <summary>
/// [ConsistencyClass: R-LWW] Maps <see cref="PeerEntity"/> to <c>peers</c>.
/// </summary>
public sealed class PeerEntityConfiguration : IEntityTypeConfiguration<PeerEntity>
{
    public const string TableName = "peers";
    public const string ConsistencyClass = "R-LWW";

    public void Configure(EntityTypeBuilder<PeerEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_peers_role", "role IN ('anchor', 'desktop', 'worker', 'sandbox')");
            table.HasCheckConstraint("ck_peers_trust_level", "trust_level IN ('trusted_admin', 'worker', 'sandbox')");
        });

        builder.HasKey(e => new { e.PeerId, e.Incarnation }).HasName("pk_peers");

        builder.Property(e => e.PeerId).HasColumnName("peer_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Incarnation).HasColumnName("incarnation").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Role).HasColumnName("role").IsRequired();
        builder.Property(e => e.TrustLevel).HasColumnName("trust_level").IsRequired();
        builder.Property(e => e.DisplayName).HasColumnName("display_name").IsRequired();
        builder.Property(e => e.IsVoter).HasColumnName("is_voter");
        builder.Property(e => e.NetbirdPeerRef).HasColumnName("netbird_peer_ref");
        builder.Property(e => e.LwwHlc).HasColumnName("lww_hlc").IsRequired();
        builder.Property(e => e.FirstSeenAtMs).HasColumnName("first_seen_at_ms");
        builder.Property(e => e.LastSeenAtMs).HasColumnName("last_seen_at_ms");
        builder.Property(e => e.RetiredAtMs).HasColumnName("retired_at_ms");

        builder.HasIndex(e => e.Role, "ix_peers_role");
        builder.HasIndex(e => new { e.PeerId, e.LastSeenAtMs }, "ix_peers_active").HasFilter("retired_at_ms IS NULL");
    }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Maps <see cref="OplogEntryEntity"/> to <c>oplog</c>.
/// </summary>
public sealed class OplogEntryEntityConfiguration : IEntityTypeConfiguration<OplogEntryEntity>
{
    public const string TableName = "oplog";
    public const string ConsistencyClass = "R-APPEND";

    public void Configure(EntityTypeBuilder<OplogEntryEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => new { e.OriginPeerId, e.Incarnation, e.Seq }).HasName("pk_oplog");

        builder.Property(e => e.OriginPeerId).HasColumnName("origin_peer_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Incarnation).HasColumnName("incarnation").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Seq).HasColumnName("seq").ValueGeneratedNever();
        builder.Property(e => e.Hlc).HasColumnName("hlc").IsRequired();
        builder.Property(e => e.HlcPhysicalMs).HasColumnName("hlc_physical_ms");
        builder.Property(e => e.EntityType).HasColumnName("entity_type").IsRequired();
        builder.Property(e => e.EntityId).HasColumnName("entity_id").IsRequired();
        builder.Property(e => e.OpKind).HasColumnName("op_kind").IsRequired();
        builder.Property(e => e.ConsistencyClass).HasColumnName("consistency_class").IsRequired();
        builder.Property(e => e.MutationJson).HasColumnName("mutation_json").IsRequired();
        builder.Property(e => e.MutationDigest).HasColumnName("mutation_digest").IsRequired();
        builder.Property(e => e.OwnerThreadId).HasColumnName("owner_thread_id");
        builder.Property(e => e.OwnerPeerId).HasColumnName("owner_peer_id");
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.Quarantined).HasColumnName("quarantined");
        builder.Property(e => e.ReceivedAtMs).HasColumnName("received_at_ms");

        builder.HasIndex(e => new { e.EntityType, e.EntityId, e.Hlc }, "ix_oplog_entity");
        builder.HasIndex(e => e.Hlc, "ix_oplog_hlc");
        builder.HasIndex(e => e.ReceivedAtMs, "ix_oplog_quarantined").HasFilter("quarantined = 1");
    }
}

/// <summary>
/// [ConsistencyClass: R-LWW] Maps <see cref="PeerCursorEntity"/> to <c>peer_cursors</c>.
/// </summary>
public sealed class PeerCursorEntityConfiguration : IEntityTypeConfiguration<PeerCursorEntity>
{
    public const string TableName = "peer_cursors";
    public const string ConsistencyClass = "R-LWW";

    public void Configure(EntityTypeBuilder<PeerCursorEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => new { e.PeerId, e.OriginPeerId, e.OriginIncarnation }).HasName("pk_peer_cursors");

        builder.Property(e => e.PeerId).HasColumnName("peer_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.OriginPeerId).HasColumnName("origin_peer_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.OriginIncarnation).HasColumnName("origin_incarnation").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.ContiguousSeq).HasColumnName("contiguous_seq");
        builder.Property(e => e.MaxSeenSeq).HasColumnName("max_seen_seq");
        builder.Property(e => e.SnapshotGeneration).HasColumnName("snapshot_generation");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");

        builder.HasIndex(e => new { e.OriginPeerId, e.OriginIncarnation, e.ContiguousSeq }, "ix_peer_cursors_origin");
    }
}

/// <summary>
/// [ConsistencyClass: R-APPEND] Maps <see cref="SnapshotGenerationEntity"/> to <c>snapshot_generations</c>.
/// </summary>
public sealed class SnapshotGenerationEntityConfiguration : IEntityTypeConfiguration<SnapshotGenerationEntity>
{
    public const string TableName = "snapshot_generations";
    public const string ConsistencyClass = "R-APPEND";

    public void Configure(EntityTypeBuilder<SnapshotGenerationEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.Generation).HasName("pk_snapshot_generations");

        builder.Property(e => e.Generation).HasColumnName("generation").ValueGeneratedNever();
        builder.Property(e => e.SnapshotId).HasColumnName("snapshot_id").IsRequired();
        builder.Property(e => e.Digest).HasColumnName("digest").IsRequired();
        builder.Property(e => e.WatermarksJson).HasColumnName("watermarks_json").IsRequired();
        builder.Property(e => e.StorageRef).HasColumnName("storage_ref").IsRequired();
        builder.Property(e => e.SizeBytes).HasColumnName("size_bytes");
        builder.Property(e => e.CreatedByPeerId).HasColumnName("created_by_peer_id").IsRequired();
        builder.Property(e => e.CreatedAtMs).HasColumnName("created_at_ms");

        builder.HasIndex(e => e.SnapshotId, "ux_snapshot_generations_snapshot_id").IsUnique();
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="AuthorityLogEntryEntity"/> to <c>authority_log</c>.
/// </summary>
public sealed class AuthorityLogEntryEntityConfiguration : IEntityTypeConfiguration<AuthorityLogEntryEntity>
{
    public const string TableName = "authority_log";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<AuthorityLogEntryEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.LogIndex).HasName("pk_authority_log");

        builder.Property(e => e.LogIndex).HasColumnName("log_index").ValueGeneratedNever();
        builder.Property(e => e.Term).HasColumnName("term");
        builder.Property(e => e.AuthorityPeerId).HasColumnName("authority_peer_id").IsRequired();
        builder.Property(e => e.CommandId).HasColumnName("command_id").IsRequired();
        builder.Property(e => e.Kind).HasColumnName("kind").IsRequired();
        builder.Property(e => e.PayloadDigest).HasColumnName("payload_digest").IsRequired();
        builder.Property(e => e.PayloadJson).HasColumnName("payload_json").IsRequired();
        builder.Property(e => e.OwnerThreadId).HasColumnName("owner_thread_id");
        builder.Property(e => e.OwnerPeerId).HasColumnName("owner_peer_id");
        builder.Property(e => e.OwnerEpoch).HasColumnName("owner_epoch");
        builder.Property(e => e.CommittedAtMs).HasColumnName("committed_at_ms");

        builder.HasIndex(e => e.CommandId, "ux_authority_log_command_id").IsUnique();
        builder.HasIndex(e => new { e.Term, e.LogIndex }, "ix_authority_log_term");
    }
}

/// <summary>
/// [ConsistencyClass: AUTH] Maps <see cref="AuthorityTermEntity"/> to <c>authority_terms</c>.
/// </summary>
public sealed class AuthorityTermEntityConfiguration : IEntityTypeConfiguration<AuthorityTermEntity>
{
    public const string TableName = "authority_terms";
    public const string ConsistencyClass = "AUTH";

    public void Configure(EntityTypeBuilder<AuthorityTermEntity> builder)
    {
        builder.ToTable(TableName, table =>
        {
            table.HasCheckConstraint("ck_authority_terms_mode", "mode IN ('anchor_authoritative', 'quorum')");
            table.HasCheckConstraint("ck_authority_terms_reason", "reason IN ('bootstrap', 'transfer', 'recover', 'election')");
        });

        builder.HasKey(e => e.Term).HasName("pk_authority_terms");

        builder.Property(e => e.Term).HasColumnName("term").ValueGeneratedNever();
        builder.Property(e => e.Mode).HasColumnName("mode").IsRequired();
        builder.Property(e => e.AuthorityPeerId).HasColumnName("authority_peer_id").IsRequired();
        builder.Property(e => e.StartLogIndex).HasColumnName("start_log_index");
        builder.Property(e => e.Reason).HasColumnName("reason").IsRequired();
        builder.Property(e => e.StepUpRequestId).HasColumnName("step_up_request_id");
        builder.Property(e => e.StartedAtMs).HasColumnName("started_at_ms");
        builder.Property(e => e.EndedAtMs).HasColumnName("ended_at_ms");

        builder.HasIndex(e => new { e.AuthorityPeerId, e.Term }, "ix_authority_terms_peer");
        builder.HasIndex(e => e.Term, "ix_authority_terms_open").HasFilter("ended_at_ms IS NULL");
    }
}

/// <summary>
/// [ConsistencyClass: L] Maps <see cref="HlcStateEntity"/> to <c>hlc_state</c>.
/// </summary>
public sealed class HlcStateEntityConfiguration : IEntityTypeConfiguration<HlcStateEntity>
{
    public const string TableName = "hlc_state";
    public const string ConsistencyClass = "L";

    public void Configure(EntityTypeBuilder<HlcStateEntity> builder)
    {
        builder.ToTable(TableName);

        builder.HasKey(e => e.PeerId).HasName("pk_hlc_state");

        builder.Property(e => e.PeerId).HasColumnName("peer_id").IsRequired().ValueGeneratedNever();
        builder.Property(e => e.Incarnation).HasColumnName("incarnation").IsRequired();
        builder.Property(e => e.PhysicalMs).HasColumnName("physical_ms");
        builder.Property(e => e.Logical).HasColumnName("logical");
        builder.Property(e => e.UpdatedAtMs).HasColumnName("updated_at_ms");
    }
}
