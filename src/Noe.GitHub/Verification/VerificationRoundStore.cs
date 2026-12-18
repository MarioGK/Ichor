using System.Collections.Immutable;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Policy;
using Noe.Ledger;
using Noe.Primitives;

namespace Noe.GitHub.Verification;

public interface IVerificationRoundReader
{
    VerificationRound? Get(RoundKey key);
    VerificationRound? Latest(ProjectId projectId, string repositoryId, int prNumber);
}

public sealed record VerificationWrite(
    VerificationDecision Decision,
    ImmutableArray<VerificationRound> Changes,
    EffectIntent? Intent = null);

/// <summary>Serialize the read, reduction, any supersession and the outbox insert as a single operation.</summary>
public interface IVerificationRoundStore
{
    ValueTask<VerificationRound?> GetAsync(RoundKey key, CancellationToken ct = default);
    ValueTask<VerificationDecision> ApplyAsync(
        Func<IVerificationRoundReader, VerificationWrite> reduce, CancellationToken ct = default);
}

public sealed class InMemoryVerificationRoundStore(IExecutionLedger ledger) : IVerificationRoundStore
{
    private readonly SemaphoreSlim _gate = new(1, 1);
    private readonly Rows _rows = new();

    public async ValueTask<VerificationRound?> GetAsync(RoundKey key, CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct);
        try { return _rows.Get(key); }
        finally { _gate.Release(); }
    }

    public async ValueTask<VerificationDecision> ApplyAsync(
        Func<IVerificationRoundReader, VerificationWrite> reduce, CancellationToken ct = default)
    {
        await _gate.WaitAsync(ct);
        try
        {
            var write = reduce(_rows);
            // Do not expose Verified (or consume the last event) if planning failed.
            if (write.Intent is { } intent)
                await ledger.PlanAsync(intent, ct);

            foreach (var round in write.Changes)
                _rows.Save(round);
            return write.Decision;
        }
        finally { _gate.Release(); }
    }

    private sealed class Rows : IVerificationRoundReader
    {
        private readonly Dictionary<RoundKey, VerificationRound> _rounds = [];
        private readonly Dictionary<(ProjectId, string, int), RoundKey> _latest = [];

        public VerificationRound? Get(RoundKey key) => _rounds.GetValueOrDefault(key);

        public VerificationRound? Latest(ProjectId projectId, string repositoryId, int prNumber) =>
            _latest.TryGetValue((projectId, repositoryId, prNumber), out var key) ? Get(key) : null;

        public void Save(VerificationRound round)
        {
            var snapshot = round.Snapshot;
            _rounds[snapshot.RoundKey] = round;
            _latest[(snapshot.ProjectId, snapshot.RepositoryId, snapshot.PrNumber)] = snapshot.RoundKey;
        }
    }
}

/// <summary>Host row mapping for verification_rounds and its evidence, scoped to the supplied write unit.</summary>
public interface ISqliteVerificationRoundRows : IVerificationRoundReader
{
    void Save(VerificationRound round);
}

/// <summary>
/// SQLite hook. Use the ledger's in-transaction Plan overload so no second writer is enqueued
/// while the main writer holds the transaction.
/// </summary>
public sealed class SqliteVerificationRoundStore(
    ISqliteWriteExecutor writer,
    SqliteExecutionLedger ledger,
    Func<IWriteUnit, ISqliteVerificationRoundRows> openRows) : IVerificationRoundStore
{
    public ValueTask<VerificationRound?> GetAsync(RoundKey key, CancellationToken ct = default) =>
        writer.ExecuteAsync((unit, _) => ValueTask.FromResult(openRows(unit).Get(key)), ct);

    public ValueTask<VerificationDecision> ApplyAsync(
        Func<IVerificationRoundReader, VerificationWrite> reduce, CancellationToken ct = default) =>
        writer.ExecuteAsync((unit, _) =>
        {
            var rows = openRows(unit);
            var write = reduce(rows);
            if (write.Intent is { } intent)
                ledger.Plan(unit, intent);
            foreach (var round in write.Changes)
                rows.Save(round);
            return ValueTask.FromResult(write.Decision);
        }, ct);
}
