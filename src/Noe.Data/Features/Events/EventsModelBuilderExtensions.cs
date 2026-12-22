using Microsoft.EntityFrameworkCore;

namespace Noe.Data.Configurations;

/// <summary>
/// Registers EF Core configurations for the Events &amp; Ledger feature slice (10 EF tables;
/// <c>queue_items</c>, <c>dedupe_receipts</c>, and <c>ui_outbox</c> are provisioned as raw <c>STRICT</c> SQL).
/// </summary>
public static class EventsModelBuilderExtensions
{
    public static IReadOnlyList<string> TableNames { get; } =
    [
        InboxReceiptEntityConfiguration.TableName,
        RoutingDecisionEntityConfiguration.TableName,
        CoalescingBucketEntityConfiguration.TableName,
        HandlerEntityConfiguration.TableName,
        HandlerVersionEntityConfiguration.TableName,
        HandlerRunEntityConfiguration.TableName,
        CallEntityConfiguration.TableName,
        WaitSubscriptionEntityConfiguration.TableName,
        EffectEntityConfiguration.TableName,
        EffectAttemptEntityConfiguration.TableName,
    ];

    public static ModelBuilder ApplyEventsConfigurations(this ModelBuilder modelBuilder)
    {
        ArgumentNullException.ThrowIfNull(modelBuilder);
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
        return modelBuilder;
    }
}
