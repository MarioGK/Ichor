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
/// OnForcedRecovery handles live and replicated recovery. Historical repair uses a term-bounded ledger update.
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
    public string? QuarantineReason => _state is { } state ? QuarantineOf(ObserveRestore(state)) : null;
    private static string? QuarantineOf(ModeAState state) => state.QuarantineReason ??
        (AuthorityQuarantine.ReadManualMarker(state.Directory) ? "Authority fenced by a local marker." : null);
    public bool IsQuarantined => QuarantineReason is not null;
    public bool ProjectionsReady => _state?.ProjectionsReady == true;
    public bool IsAuthority => _state is { } state && CanWrite(ObserveRestore(state));

    private long Now => timeProvider.GetUtcNow().ToUnixTimeMilliseconds();
    private PeerId Local => options.LocalPeerId;
    private bool Eligible(PeerId peer) => peer != default &&
        options.RoleOf(peer) is NodeRole.Anchor or NodeRole.Desktop or NodeRole.Worker;

    private bool CanWrite(ModeAState state) => state.ProjectionsReady && !state.RestoreQuarantined &&
        QuarantineOf(state) is null && state.Holder == Local && Eligible(Local) &&
        state.Term == state.Highest && state.Term.Value >= Volatile.Read(ref _observed);

    /// <summary>Check inside the same writer transaction that transitions an effect to dispatched.</summary>
    public bool CanDispatch(IWriteUnit unit, AuthorityTerm term)
    {
        if (_state is null)
            return false;
        // A rejected dispatch rolls back its write unit. Persist a newly observed
        // manifest independently, just as for a synchronous cached read.
        var state = ObserveRestore(ModeAStore.ReadState(unit, Local));
        return state.Term == term && CanWrite(state);
    }

    private ModeAState ReadState(IWriteUnit unit) => ObserveRestore(ModeAStore.ReadState(unit, Local), unit);

    private const int NoRestoreWrite = 0, WritingRestore = 1, PendingRestore = 2;
    private int _restoreWrite;

    private ModeAState ObserveRestore(ModeAState state, IWriteUnit? unit = null)
    {
        if (state.RestoreQuarantined)
            return state;
        if (!AuthorityQuarantine.ReadRestoreMarker(state.Directory) && Volatile.Read(ref _restoreWrite) == NoRestoreWrite)
            return state;

        // The borrowed writer transaction may still roll back. Keep the observation
        // outside it until a committed snapshot confirms the fence. A cached read
        // can then retry persistence even if the manifest has already disappeared.
        Interlocked.CompareExchange(ref _restoreWrite, PendingRestore, NoRestoreWrite);
        if (unit is not null)
            return ModeAStore.ReadState(unit, Local, restoreObserved: true);

        // Properties can run inside the SQLite writer (e.g. when planning an effect).
        // Fence immediately, then enqueue without blocking the writer on its own queue.
        if (Interlocked.CompareExchange(ref _restoreWrite, WritingRestore, PendingRestore) == PendingRestore)
            _ = PersistRestoreAsync();
        return state with { RestoreQuarantined = true, QuarantineReason = state.QuarantineReason ?? AuthorityQuarantine.RestoreReason };
    }

    private async Task PersistRestoreAsync()
    {
        await _changes.WaitAsync();
        try
        {
            _state = await writer.ExecuteAsync((unit, _) =>
                ValueTask.FromResult(ModeAStore.ReadState(unit, Local, restoreObserved: true)));
            Volatile.Write(ref _restoreWrite, NoRestoreWrite);
        }
        catch (Exception error)
        {
            // Keep the in-memory fence and retry on the next read even if the file is gone.
            Volatile.Write(ref _restoreWrite, PendingRestore);
            System.Diagnostics.Trace.TraceError("Failed to persist restore quarantine: {0}", error);
        }
        finally
        {
            _changes.Release();
        }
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
                var state = ObserveRestore(ModeAStore.Initialize(unit, options, Now), unit);
                await ModeAStore.RepairProjectionsAsync(unit, state, RepairProjectionAsync, token);
                return ReadState(unit);
            }, ct);
            await CatchUpLockedAsync(ct);
        }
        finally
        {
            _changes.Release();
        }
    }

    private async ValueTask RepairProjectionAsync(IWriteUnit unit, CommittedCommand entry, bool cursorless, CancellationToken ct)
    {
        if (cursorless || entry.Command.Kind == "xfer.commit")
        {
            foreach (var hook in _projections)
                await hook.ApplyAsync(unit, entry, ct);
        }

        if (entry.Command.Kind == Recover)
        {
            // A legacy callback can quarantine every dispatch, including work from later terms.
            if (ModeAStore.HasEffects(unit))
            {
                SqliteExecutionLedger.MarkPriorTermsUnknown(unit, "Historical forced authority recovery.", entry.Term, Now);
                ModeAStore.VerifyRecovery(unit, entry.Term);
            }
        }
        else if (entry.Command.Kind == "xfer.commit" && !ModeAStore.HasOwnershipProjection(unit, entry))
            throw new InvalidOperationException($"Missing or stale ownership projection at authority index {entry.Index}.");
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
                var state = ReadState(unit);
                long applied = state.AppliedProjectionIndex
                    ?? throw new InvalidDataException("Missing projection cursor after initialization.");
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
                return ReadState(unit);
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
                T result = await change(unit, ReadState(unit));
                return (Result: result, State: ReadState(unit));
            }, ct);
            _state = receipt.State;
            if (receipt.State.RestoreQuarantined)
                Interlocked.CompareExchange(ref _restoreWrite, NoRestoreWrite, PendingRestore);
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
            CommandResult? CheckQuarantine()
            {
                var observed = ObserveRestore(state, unit);
                if (QuarantineOf(observed) is null)
                    return null;
                if (observed.RestoreQuarantined)
                    fenced = observed;
                return Reject(NoeErrorCode.AuthorityUnavailable, "The restored peer is quarantined.");
            }

            if (CheckQuarantine() is { } rejected)
                return rejected;
            var existing = ModeAStore.Find(unit, id);
            if (existing is not null && !AuthorityCommandIdentity.Matches(existing.Command, command))
                return Reject(NoeErrorCode.IdempotencyConflict, "This command ID already identifies another command.");
            if (!Valid(command))
                return Reject(NoeErrorCode.ValidationFailed, "Invalid command or payload digest.");

            // Recheck after each lookup. A marker discovered after the state read must
            // commit its fence even when returning an existing receipt or queuing a draft.
            if (existing is not null && CanWrite(state))
                return CheckQuarantine() ?? new CommandResult(id, CommandStatus.Committed, existing);

            var pending = ModeAStore.FindPending(unit, id);
            if (CheckQuarantine() is { } lateRejection)
                return lateRejection;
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
                : await writer.ExecuteAsync((unit, _) => ValueTask.FromResult(ReadState(unit)), ct);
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
