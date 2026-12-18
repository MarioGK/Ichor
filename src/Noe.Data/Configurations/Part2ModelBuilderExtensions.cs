using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Registers all 48 Part-2 EF Core entity configurations (Plan §5.11 rows 6–11):
/// Sandboxes (11), Vault &amp; policy (8), Registry (4), Events &amp; ledger (10),
/// Verification &amp; merge (7), and Telemetry &amp; product (8).
/// </summary>
/// <remarks>
/// Three Events &amp; ledger tables are intentionally NOT mapped by EF Core here because
/// they are provisioned as raw SQLite <c>STRICT</c> tables by packets D05/D06:
/// <list type="bullet">
/// <item><description><c>queue_items</c> (owned by D05 <c>src/Noe.Queues/Sql/queue.sql</c>)</description></item>
/// <item><description><c>dedupe_receipts</c> (owned by D05 <c>src/Noe.Queues/Sql/queue.sql</c>)</description></item>
/// <item><description><c>ui_outbox</c> (owned by D06 <c>src/Noe.Queues/Sql/stream.sql</c>)</description></item>
/// </list>
/// D03 executes those raw <c>STRICT</c> SQL scripts in its migration alongside <c>ApplyNoePart2Configurations</c>
/// so EF Core never emits conflicting <c>CREATE TABLE</c> DDL for them.
/// </remarks>
public static class Part2ModelBuilderExtensions
{
    public static ModelBuilder ApplyNoePart2Configurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);

        // Sandboxes (11)
        modelBuilder.ApplyConfiguration(new SandboxEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SandboxIntentEntityConfiguration());
        modelBuilder.ApplyConfiguration(new PlacementReservationEntityConfiguration());
        modelBuilder.ApplyConfiguration(new LifecycleHoldEntityConfiguration());
        modelBuilder.ApplyConfiguration(new EvacuationManifestEntityConfiguration());
        modelBuilder.ApplyConfiguration(new EvacuationAckEntityConfiguration());
        modelBuilder.ApplyConfiguration(new DeletionReceiptEntityConfiguration());
        modelBuilder.ApplyConfiguration(new BaseSnapshotEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SnapshotDependencyEntityConfiguration());
        modelBuilder.ApplyConfiguration(new BudgetReservationEntityConfiguration());
        modelBuilder.ApplyConfiguration(new QuotaLeaseEntityConfiguration());

        // Vault & policy (8)
        modelBuilder.ApplyConfiguration(new VaultKeyGenerationEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SecretEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SecretGrantEntityConfiguration());
        modelBuilder.ApplyConfiguration(new GrantGenerationEntityConfiguration());
        modelBuilder.ApplyConfiguration(new PolicyVersionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new CapabilityManifestEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProtectedPathSetEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SecretRequestBindingEntityConfiguration());

        // Registry (4)
        modelBuilder.ApplyConfiguration(new McpServerEntityConfiguration());
        modelBuilder.ApplyConfiguration(new McpOAuthGrantEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SkillEntityConfiguration());
        modelBuilder.ApplyConfiguration(new SkillPinEntityConfiguration());

        // Events & ledger (10 EF tables; queue_items, dedupe_receipts, ui_outbox owned by D05/D06 raw STRICT SQL)
        modelBuilder.ApplyConfiguration(new InboxReceiptEntityConfiguration());
        modelBuilder.ApplyConfiguration(new RoutingDecisionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new CoalescingBucketEntityConfiguration());
        modelBuilder.ApplyConfiguration(new HandlerEntityConfiguration());
        modelBuilder.ApplyConfiguration(new HandlerVersionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new HandlerRunEntityConfiguration());
        modelBuilder.ApplyConfiguration(new CallEntityConfiguration());
        modelBuilder.ApplyConfiguration(new WaitSubscriptionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new EffectEntityConfiguration());
        modelBuilder.ApplyConfiguration(new EffectAttemptEntityConfiguration());

        // Verification & merge (7)
        modelBuilder.ApplyConfiguration(new VerificationRoundEntityConfiguration());
        modelBuilder.ApplyConfiguration(new CheckAttemptEntityConfiguration());
        modelBuilder.ApplyConfiguration(new EvidenceRecordEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ReviewFindingEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ApprovalRecordEntityConfiguration());
        modelBuilder.ApplyConfiguration(new MergeIntentEntityConfiguration());
        modelBuilder.ApplyConfiguration(new StackedPrChainEntityConfiguration());

        // Telemetry & product (8)
        modelBuilder.ApplyConfiguration(new RunFactEntityConfiguration());
        modelBuilder.ApplyConfiguration(new NeedsYouEntityConfiguration());
        modelBuilder.ApplyConfiguration(new NeedsYouClaimEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ModelProfileEntityConfiguration());
        modelBuilder.ApplyConfiguration(new ProviderProfileEntityConfiguration());
        modelBuilder.ApplyConfiguration(new PushSubscriptionEntityConfiguration());
        modelBuilder.ApplyConfiguration(new RestoreDrillEntityConfiguration());
        modelBuilder.ApplyConfiguration(new BackupManifestEntityConfiguration());

        return modelBuilder;
    }
}
