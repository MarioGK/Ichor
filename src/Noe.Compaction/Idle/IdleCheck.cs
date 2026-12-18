using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.DependencyInjection.Extensions;
using Noe.Compaction.Background;
using Noe.Contracts.Queues;
using Noe.Primitives;

namespace Noe.Compaction.Idle;

public static class NoeIdleCompactionServiceCollectionExtensions
{
    public static IServiceCollection AddNoeIdleCompaction(this IServiceCollection services,
        IdleCompactionOptions? options = null)
    {
        services.TryAddSingleton(TimeProvider.System);
        services.TryAddSingleton((options ?? new()).Validate());
        services.TryAddSingleton<CompactionFlightGate>();
        services.TryAddSingleton<IClaudeIdleCompactionExecutor, ClaudeCompactionBridgeAdapter>();
        services.TryAddSingleton<IdleCompactionService>();
        return services;
    }
}

// Never serialize a ProviderSession. It can include a resume token.
internal sealed record IdleCheck(string ThreadId, long TurnEpoch, long OwnerEpoch, long AuthorityTerm)
{
    public static IdleCheck From(ClaudeIdleSessionSnapshot snapshot) =>
        new(snapshot.Session.ThreadId.Value, snapshot.TurnEpoch, snapshot.Session.OwnerEpoch.Value, snapshot.AuthorityTerm.Value);

    public string Key() => FormattableString.Invariant($"idle-compact:{ThreadId}:{TurnEpoch}");
}

[JsonSourceGenerationOptions(PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    RespectRequiredConstructorParameters = true, AllowDuplicateProperties = false)]
[JsonSerializable(typeof(IdleCheck))]
internal sealed partial class IdleCheckJsonContext : JsonSerializerContext;

public sealed partial class IdleCompactionService
{
    private static readonly QueueName Housekeeping = new("housekeeping");

    /// <summary>Schedule once for the current turn. The queue owns the visibility deadline.</summary>
    public async ValueTask<EnqueueResult?> ScheduleIdleCheckAsync(ThreadId threadId, DateTimeOffset runAtUtc,
        CancellationToken ct = default)
    {
        var snapshot = await sessions.GetSnapshotAsync(threadId, ct);
        if (snapshot == null || !MatchesThread(snapshot, threadId) || !snapshot.IsAwake) return null;
        var check = IdleCheck.From(snapshot);
        return await queue.EnqueueAsync(Housekeeping, new EnqueueRequest
        {
            Lane = QueueLane.Housekeeping,
            IdempotencyKey = check.Key(),
            NotBefore = runAtUtc,
            MaxAttempts = 1,
            AuthorityTerm = snapshot.AuthorityTerm,
            PayloadJson = JsonSerializer.Serialize(check, IdleCheckJsonContext.Default.IdleCheck)
        }, ct);
    }

    /// <summary>Handle one idle-compact lease. The housekeeping dispatcher owns acknowledgement.</summary>
    public ValueTask<IdleCompactionOutcome> HandleIdleCheckAsync(QueueLease lease, CancellationToken ct = default)
    {
        IdleCheck? check;
        try
        {
            check = string.IsNullOrWhiteSpace(lease.PayloadJson)
                ? null
                : JsonSerializer.Deserialize(lease.PayloadJson, IdleCheckJsonContext.Default.IdleCheck);
        }
        catch (JsonException)
        {
            return ValueTask.FromResult(IdleCompactionOutcome.SkippedSessionChanged);
        }

        if (check == null || lease.Queue != Housekeeping || lease.Lane != QueueLane.Housekeeping ||
            lease.IdempotencyKey != check.Key() || lease.AuthorityTerm.Value != check.AuthorityTerm ||
            !ThreadId.TryParse(check.ThreadId, out var threadId))
            return ValueTask.FromResult(IdleCompactionOutcome.SkippedSessionChanged);
        return TryCompactAsync(threadId, check, ct);
    }
}
