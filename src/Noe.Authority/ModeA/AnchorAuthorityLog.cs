using System.Runtime.CompilerServices;
using System.Text.Json;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Ledger;
using Noe.Primitives;

namespace Noe.Authority.ModeA;

/// <summary>Resolve remote roles from trusted membership. Unknown peers are ineligible.
/// Both callbacks borrow the caller's FULL write unit and must not re-enter the writer.
/// Local submissions run CoCommit first, then all projection hooks in registration order.
/// OnForcedRecovery can run during historical repair. Limit quarantine to terms before the entry's term.
/// Replication runs the hooks without CoCommit. Hooks must tolerate already-applied work.</summary>
public sealed record ModeAOptions(
    PeerId LocalPeerId, NodeRole LocalRole, PeerId InitialAnchor, Func<PeerId, NodeRole?> ResolvePeerRole,
    Func<IWriteUnit, CommittedCommand, ValueTask>? CoCommit = null,
    Func<IWriteUnit, CommittedCommand, ValueTask>? OnForcedRecovery = null)
{
    internal NodeRole? RoleOf(PeerId peer) => peer == LocalPeerId ? LocalRole : ResolvePeerRole(peer);
}

public sealed partial class AnchorAuthorityLog(
    ISqliteWriteExecutor writer, ICommitNotifier notifier, SqliteReadConnectionPool readers,
    TimeProvider timeProvider, ModeAOptions options, IAuthorityEntryProjectionHook? projection = null,
    IEnumerable<IAuthorityEntryProjectionHook>? projections = null, Func<SqliteExecutionLedger?>? recoveryLedger = null)
    : IAuthorityLog, IHostedService, IAuthorityDispatchGuard
{
    private readonly IAuthorityEntryProjectionHook[] _projections =
        projections?.ToArray() ?? (projection is null ? [] : [projection]);
    private const string Transfer = "authority.transfer";
    private const string Recover = "authority.recover";
    private static readonly TopicSet LogTopics = TopicSet.From(ModeAStore.LogTopic);
    private readonly SemaphoreSlim _changes = new(1, 1);
    private volatile ModeAState? _state;
    private long _observed;

    public AuthorityMode Mode => AuthorityMode.AnchorAuthoritative;
    public AuthorityTerm CurrentTerm => _state?.Term ?? default;
    public PeerId HolderPeerId => _state?.Holder ?? default;
    public AuthorityTerm HighestObservedEpoch => new(Math.Max(_state?.Highest.Value ?? 0, Volatile.Read(ref _observed)));
    public string? QuarantineReason => _state is { } state ? QuarantineOf(state) : null;
    private static string? QuarantineOf(ModeAState state) => state.QuarantineReason ??
        (AuthorityQuarantine.ReadMarker(state.Directory) ? "Authority fenced by a local marker." : null);
    public bool IsQuarantined => QuarantineReason is not null;
    public bool ProjectionsReady => _state?.ProjectionsReady == true;
    public bool IsAuthority => _state is { } state && CanWrite(state);

    private long Now => timeProvider.GetUtcNow().ToUnixTimeMilliseconds();
    private PeerId Local => options.LocalPeerId;
    private bool Eligible(PeerId peer) => peer != default &&
        options.RoleOf(peer) is NodeRole.Anchor or NodeRole.Desktop or NodeRole.Worker;

    private bool CanWrite(ModeAState state) => state.ProjectionsReady && QuarantineOf(state) is null && state.Holder == Local &&
        Eligible(Local) && state.Term == state.Highest && state.Term.Value >= Volatile.Read(ref _observed);

    /// <summary>Check inside the same writer transaction that transitions an effect to dispatched.</summary>
    public bool CanDispatch(IWriteUnit unit, AuthorityTerm term)
    {
        if (_state is null)
            return false;
        var state = ModeAStore.ReadState(unit, Local);
        return state.Term == term && CanWrite(state);
    }

    Task IHostedService.StartAsync(CancellationToken cancellationToken) => InitializeAsync(cancellationToken).AsTask();
    Task IHostedService.StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;

    public async ValueTask InitializeAsync(CancellationToken ct = default)
    {
        if (_state is not null)
            return;

        await _changes.WaitAsync(ct);
        try
        {
            if (_state is not null)
                return;
            if (Local == default || !Enum.IsDefined(options.LocalRole) || options.ResolvePeerRole is null)
                throw new InvalidOperationException("Mode A requires a local identity, role and peer role resolver.");

            _state = await writer.ExecuteAsync(async (unit, token) =>
            {
                var state = ModeAStore.Initialize(unit, options, Now);
                await ModeAStore.RepairProjectionsAsync(unit, state.AppliedProjectionIndex, RepairProjectionAsync, token);
                return ModeAStore.ReadState(unit, Local);
            }, ct);
            await CatchUpLockedAsync(ct);
        }
        finally
        {
            _changes.Release();
        }
    }

    private async ValueTask RepairProjectionAsync(IWriteUnit unit, CommittedCommand entry, CancellationToken ct)
    {
        if (entry.Command.Kind == Recover)
        {
            await ProjectRecoveryAsync(unit, entry, historical: true);
            return;
        }
        if (_projections.Length == 0 && !ModeAStore.HasOwnershipProjection(unit, entry))
            throw new InvalidOperationException("Missing ownership projection requires an authority projection hook.");
        foreach (var hook in _projections)
            await hook.ApplyAsync(unit, entry, ct);
    }

    /// <summary>Resume after a projection failure. A promoted follower stays fenced until the last page commits.</summary>
    public async ValueTask CatchUpProjectionsAsync(CancellationToken ct = default)
    {
        await InitializeAsync(ct);
        await _changes.WaitAsync(ct);
        try
        {
            await CatchUpLockedAsync(ct);
        }
        finally
        {
            _changes.Release();
        }
    }

    private async ValueTask CatchUpLockedAsync(CancellationToken ct)
    {
        while (_state is { ProjectionsReady: false })
        {
            _state = await writer.ExecuteAsync(async (unit, token) =>
            {
                var state = ModeAStore.ReadState(unit, Local);
                long applied = state.AppliedProjectionIndex;
                var page = ModeAStore.Replay(unit.Connection, applied, unit.Transaction);
                foreach (var entry in page)
                {
                    token.ThrowIfCancellationRequested();
                    if (entry.Index != applied + 1)
                        throw new InvalidDataException("Gap in authority projection history.");
                    if (entry.Command.Kind == "xfer.commit" && _projections.Length == 0)
                        throw new InvalidOperationException("Ownership replay requires an authority projection hook.");
                    foreach (var hook in _projections)
                        await hook.ApplyAsync(unit, entry, token);
                    if (entry.Command.Kind == Recover)
                        await ProjectRecoveryAsync(unit, entry);
                    applied = entry.Index;
                }
                ModeAStore.SetAppliedIndex(unit, applied);
                return ModeAStore.ReadState(unit, Local);
            }, ct);
        }
    }

    // Serialize publication of term snapshots AFTER commit. Ordinary submissions can still group
    // commit and always read the writer's transactional state, even within the same batch.
    private async ValueTask<T> ChangeAsync<T>(
        Func<IWriteUnit, ModeAState, ValueTask<T>> change, CancellationToken ct)
    {
        await InitializeAsync(ct);
        await _changes.WaitAsync(ct);
        try
        {
            var receipt = await writer.ExecuteAsync(async (unit, _) =>
            {
                T result = await change(unit, ModeAStore.ReadState(unit, Local));
                return (Result: result, State: ModeAStore.ReadState(unit, Local));
            }, ct);
            _state = receipt.State;
            return receipt.Result;
        }
        finally
        {
            _changes.Release();
        }
    }

    public ValueTask<CommandResult> SubmitAsync(AuthoritativeCommand command, CancellationToken ct = default) =>
        SubmitAsync(command, allowQueue: true, ct: ct);

    public async ValueTask<CommandResult> SubmitAsync(AuthoritativeCommand command, bool allowQueue,
        UserId? actor = null, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(command);
        await InitializeAsync(ct);
        var id = command.CommandId;
        CommandResult Reject(NoeErrorCode code, string message) => new(id, CommandStatus.Rejected, error: new(code, message));

        if (command.Kind is Transfer or Recover)
            return Reject(NoeErrorCode.PolicyDenied, "Authority changes require the verified operator path.");
        if (actor == default(UserId))
            return Reject(NoeErrorCode.ValidationFailed, "Invalid actor identity.");

        var previous = _state;
        ModeAState? fenced = null;
        var result = await writer.ExecuteAsync(async (unit, token) =>
        {
            var state = ModeAStore.ReadState(unit, Local);
            if (QuarantineOf(state) is not null)
            {
                if (state.RestoreQuarantined)
                    fenced = state;
                return Reject(NoeErrorCode.AuthorityUnavailable, "The restored peer is quarantined.");
            }

            var existing = ModeAStore.Find(unit, id);
            if (existing is not null && !AuthorityCommandIdentity.Matches(existing.Command, command))
                return Reject(NoeErrorCode.IdempotencyConflict, "This command ID already identifies another command.");
            if (!Valid(command))
                return Reject(NoeErrorCode.ValidationFailed, "Invalid command or payload digest.");

            // A replicated receipt wins over a conflicting local draft after a transfer.
            if (existing is not null && CanWrite(state))
                return new CommandResult(id, CommandStatus.Committed, existing);

            var pending = ModeAStore.FindPending(unit, id);
            if (pending is not null && !AuthorityCommandIdentity.Matches(pending, command))
                return Reject(NoeErrorCode.IdempotencyConflict, "This command ID is queued with another command.");
            if (!CanWrite(state))
            {
                if (!allowQueue)
                    return Reject(NoeErrorCode.AuthorityUnavailable, "The local peer does not hold authority.");
                if (pending is null)
                    ModeAStore.Enqueue(unit, command, actor, Now);
                return new CommandResult(id, CommandStatus.PendingAuthority);
            }

            if (command.Kind == "xfer.commit" && options.CoCommit is null && _projections.Length == 0)
                return Reject(NoeErrorCode.AuthorityUnavailable, "Ownership commit requires a transactional projection.");

            var entry = new CommittedCommand(checked(state.LastIndex + 1), state.Term, Local,
                command with { Payload = command.Payload.Clone() }, Now);
            ModeAStore.Append(unit, entry);
            if (options.CoCommit is not null)
                await options.CoCommit(unit, entry);
            foreach (var hook in _projections)
                await hook.ApplyAsync(unit, entry, token);
            ModeAStore.SetAppliedIndex(unit, entry.Index);
            return new CommandResult(id, CommandStatus.Committed, entry);
        }, ct);
        if (fenced is not null)
            await RefreshStateAsync(CancellationToken.None, previous, fenced);
        return result;
    }

    private async ValueTask RefreshStateAsync(CancellationToken ct, ModeAState? previous = null, ModeAState? committed = null)
    {
        await _changes.WaitAsync(ct);
        try
        {
            // A concurrent transition (including an explicit clear) may have published
            // while the submission was committing. Never overwrite it with an older snapshot.
            _state = committed is not null && ReferenceEquals(_state, previous)
                ? committed
                : await writer.ExecuteAsync((unit, _) => ValueTask.FromResult(ModeAStore.ReadState(unit, Local)), ct);
        }
        finally
        {
            _changes.Release();
        }
    }

    private static bool Valid(AuthoritativeCommand command) =>
        command.CommandId != default && !string.IsNullOrWhiteSpace(command.Kind) &&
        (command.Ownership is not { } owner || (owner.ThreadId != default && owner.OwnerPeerId != default)) &&
        command.Payload.ValueKind != JsonValueKind.Undefined &&
        command.PayloadDigest == Sha256Digest.Compute(command.Payload.GetRawText());

    public async IAsyncEnumerable<CommittedCommand> FollowAsync(long afterIndex,
        [EnumeratorCancellation] CancellationToken ct = default)
    {
        ArgumentOutOfRangeException.ThrowIfNegative(afterIndex);
        await InitializeAsync(ct);
        // Notifier sequences are process-local, independent of the persisted log index. Keep the
        // last wake across reads so publication between the empty read and WaitAsync cannot be lost.
        long sequence = 0;
        while (true)
        {
            List<CommittedCommand> page;
            await using (var db = await readers.OpenAsync(ct))
                page = ModeAStore.Replay(db, afterIndex);
            if (page.Count == 0)
                sequence = await notifier.WaitAsync(LogTopics, sequence, ct);
            foreach (var entry in page)
            {
                ct.ThrowIfCancellationRequested();
                afterIndex = entry.Index;
                yield return entry;
            }
        }
    }

    /// <summary>Forward outside SQLite. A lost acknowledgement leaves the original ID for retry.
    /// Omit the forwarder to drain locally after transfer or recovery.</summary>
    public async ValueTask<int> DrainPendingAuthorityAsync(
        Func<AuthoritativeCommand, UserId?, CancellationToken, ValueTask<CommandResult>>? forwarder = null,
        CancellationToken ct = default)
    {
        await InitializeAsync(ct);
        int drained = 0;
        long after = 0;
        while (!IsQuarantined)
        {
            List<ModeAStore.Pending> page;
            await using (var db = await readers.OpenAsync(ct))
                page = ModeAStore.ReadPending(db, after);
            if (page.Count == 0)
                break;
            foreach (var item in page)
            {
                ct.ThrowIfCancellationRequested();
                // Local submission checks SQLite itself. Forwarding leaves the transaction,
                // so consult the durable fence again before each external call.
                bool local = IsAuthority;
                if (!local && forwarder is not null)
                {
                    await RefreshStateAsync(ct);
                    local = IsAuthority;
                }
                if (IsQuarantined || (!local && forwarder is null))
                    return drained;
                after = item.RowId;
                var result = local
                    ? await SubmitAsync(item.Command, allowQueue: false, item.Actor, ct)
                    : await forwarder!(item.Command, item.Actor, ct);
                if (!local && result.Commit is { } remote && remote.Term > HighestObservedEpoch)
                    await ObserveHigherTermAsync(remote.Term);
                bool confirmed = result.Commit is { } commit &&
                    AuthorityCommandIdentity.Matches(commit.Command, item.Command) && Valid(commit.Command);
                string? error = confirmed ? null : result.Error?.Message ?? "Awaiting matching authority receipt.";
                int changed = await writer.ExecuteAsync((unit, _) =>
                    ValueTask.FromResult(ModeAStore.FinishPending(unit, item.Command, error)), ct);
                if (confirmed)
                    drained += changed;
            }
        }
        return drained;
    }
}
