using Noe.Primitives;

namespace Noe.Sandboxes.Snapshots;

/// <summary>
/// Thread-safe default in-memory <see cref="IEphemeralSandboxRegistry"/> (T19-H10).
/// </summary>
public sealed class InMemoryEphemeralSandboxRegistry : IEphemeralSandboxRegistry
{
    private readonly Lock _gate = new();
    private readonly Dictionary<string, EphemeralSandboxRecord> _recordsByExternalId = new(StringComparer.Ordinal);

    public ValueTask RegisterAsync(EphemeralSandboxRecord record, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        ValidateRegistrationRecord(record);

        lock (_gate)
        {
            _recordsByExternalId[record.ExternalId.Value] = record;
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<EphemeralSandboxRecord?> GetByExternalIdAsync(SandboxExternalId externalId, CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrWhiteSpace(externalId.Value))
            return ValueTask.FromResult<EphemeralSandboxRecord?>(null);

        lock (_gate)
        {
            _recordsByExternalId.TryGetValue(externalId.Value, out EphemeralSandboxRecord? record);
            return ValueTask.FromResult(record);
        }
    }

    public ValueTask<EphemeralSandboxRecord?> MarkDeletingAndBindReceiptAsync(
        SandboxExternalId externalId,
        DeletionReceiptId receiptId,
        DateTimeOffset issuedAtUtc,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrWhiteSpace(externalId.Value) || string.IsNullOrWhiteSpace(receiptId.Value))
            return ValueTask.FromResult<EphemeralSandboxRecord?>(null);

        lock (_gate)
        {
            if (!_recordsByExternalId.TryGetValue(externalId.Value, out EphemeralSandboxRecord? existing) ||
                !existing.ZeroHostedWork ||
                existing.Generation.Value <= 0 ||
                !EphemeralSandboxPurposes.IsAllowed(existing.Purpose) ||
                existing.State == EphemeralSandboxState.Deleted)
            {
                return ValueTask.FromResult<EphemeralSandboxRecord?>(null);
            }

            DeletionReceiptId effectiveReceipt = existing.IssuedReceiptId is { } alreadyIssued &&
                                                 !string.IsNullOrWhiteSpace(alreadyIssued.Value)
                ? alreadyIssued
                : receiptId;

            EphemeralSandboxRecord updated = existing with
            {
                State = EphemeralSandboxState.Deleting,
                IssuedReceiptId = effectiveReceipt,
                ReceiptIssuedAtUtc = existing.ReceiptIssuedAtUtc ?? issuedAtUtc.ToUniversalTime()
            };

            _recordsByExternalId[externalId.Value] = updated;
            return ValueTask.FromResult<EphemeralSandboxRecord?>(updated);
        }
    }

    public ValueTask MarkDeletedAsync(
        SandboxExternalId externalId,
        DateTimeOffset deletedAtUtc,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrWhiteSpace(externalId.Value))
            return ValueTask.CompletedTask;

        lock (_gate)
        {
            if (_recordsByExternalId.TryGetValue(externalId.Value, out EphemeralSandboxRecord? existing))
            {
                _recordsByExternalId[externalId.Value] = existing with
                {
                    State = EphemeralSandboxState.Deleted,
                    DeletedAtUtc = deletedAtUtc.ToUniversalTime(),
                    LastDeleteError = null
                };
            }
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask RecordDeleteFailureAsync(
        SandboxExternalId externalId,
        string errorMessage,
        DateTimeOffset failedAtUtc,
        CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();
        if (string.IsNullOrWhiteSpace(externalId.Value))
            return ValueTask.CompletedTask;

        lock (_gate)
        {
            if (_recordsByExternalId.TryGetValue(externalId.Value, out EphemeralSandboxRecord? existing) &&
                existing.State != EphemeralSandboxState.Deleted)
            {
                _recordsByExternalId[externalId.Value] = existing with
                {
                    State = EphemeralSandboxState.DeleteFailedPendingRetry,
                    FailedDeleteAttempts = existing.FailedDeleteAttempts + 1,
                    LastDeleteError = string.IsNullOrWhiteSpace(errorMessage) ? "Unknown delete failure." : errorMessage,
                    LastDeleteAttemptAtUtc = failedAtUtc.ToUniversalTime()
                };
            }
        }

        return ValueTask.CompletedTask;
    }

    public ValueTask<IReadOnlyList<EphemeralSandboxRecord>> ListPendingCleanupAsync(CancellationToken ct = default)
    {
        ct.ThrowIfCancellationRequested();

        lock (_gate)
        {
            EphemeralSandboxRecord[] pending = _recordsByExternalId.Values
                .Where(static r => r.State is EphemeralSandboxState.DeleteFailedPendingRetry or EphemeralSandboxState.Deleting)
                .OrderBy(static r => r.CreatedAtUtc)
                .ToArray();
            return ValueTask.FromResult<IReadOnlyList<EphemeralSandboxRecord>>(pending);
        }
    }

    internal static void ValidateRegistrationRecord(EphemeralSandboxRecord record)
    {
        ArgumentNullException.ThrowIfNull(record);

        if (string.IsNullOrWhiteSpace(record.LocalId.Value))
            throw new ArgumentException("Ephemeral sandbox LocalId is required.", nameof(record));

        if (string.IsNullOrWhiteSpace(record.ExternalId.Value))
            throw new ArgumentException("Ephemeral sandbox ExternalId is required.", nameof(record));

        if (record.Generation.Value <= 0)
            throw new ArgumentOutOfRangeException(nameof(record), "Ephemeral sandbox Generation must be positive.");

        if (!EphemeralSandboxPurposes.IsAllowed(record.Purpose))
        {
            throw new ArgumentException(
                $"Purpose '{record.Purpose}' is not an allowlisted ephemeral builder/hygiene purpose.",
                nameof(record));
        }

        if (!record.ZeroHostedWork)
        {
            throw new ArgumentException(
                "Only sandboxes guaranteed to have ZeroHostedWork == true may be registered in IEphemeralSandboxRegistry.",
                nameof(record));
        }
    }
}
