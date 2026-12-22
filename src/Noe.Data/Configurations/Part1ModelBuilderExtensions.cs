using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Compatibility facade applying the D01 Part-1 configurations (§5.11 groups: mesh &amp; authority, identity &amp; multiplayer,
/// projects &amp; Drive, threads &amp; runs, compaction &amp; handoff) via the domain feature slices. <c>NoeDbContext</c> (D03) calls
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
        .. MeshModelBuilderExtensions.TableNames,
        .. IdentityModelBuilderExtensions.TableNames,
        .. ProjectsModelBuilderExtensions.TableNames,
        .. ThreadsModelBuilderExtensions.TableNames,
        .. CompactionModelBuilderExtensions.TableNames,
    ];

    public static ModelBuilder ApplyNoePart1Configurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
        return modelBuilder
            .ApplyMeshConfigurations()
            .ApplyIdentityConfigurations()
            .ApplyProjectsConfigurations()
            .ApplyThreadsConfigurations()
            .ApplyCompactionConfigurations();
    }
}
