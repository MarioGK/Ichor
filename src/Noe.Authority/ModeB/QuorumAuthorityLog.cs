using System.Net;
using System.Runtime.CompilerServices;
using System.Text.Json;
using DotNext.Net.Cluster.Consensus.Raft;
using DotNext.Net.Cluster.Consensus.Raft.Membership;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Mesh;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Data;
using Noe.Data.Writers;
using Noe.Ledger;
using Noe.Primitives;

namespace Noe.Authority.ModeB;

/// <summary>One fixed-membership TCP voter. Reopen the same WAL with a new instance after shutdown.</summary>
public sealed class QuorumAuthorityLog : IAuthorityLog, IHostedService, IAsyncDisposable,
    IAuthorityDispatchGuard, IAsyncAuthorityDispatchGuard
{
    private sealed record Node(RaftCluster Cluster, NoeRaftAuditTrail Trail);

    private readonly QuorumAuthorityOptions _options;
    private readonly QuorumVoter _local;
    private readonly Dictionary<EndPoint, PeerId> _peers;
    private readonly ICommitNotifier? _notifier;
    private readonly TimeProvider _time;
    private readonly SemaphoreSlim _lifecycle = new(1, 1);
    private readonly SemaphoreSlim _submit = new(1, 1);
    private readonly CancellationTokenSource _shutdown = new();
    private readonly CancellationToken _stopping;
    private volatile Node? _node;
    private readonly ISqliteWriteExecutor? _writer;
    private readonly IAuthorityEntryProjectionHook? _projection;
    private readonly string _dataDirectory;
    private volatile bool _quarantined;
    private volatile bool _databaseQuarantined;
    private long _lastTerm;
    private int _disposeStarted;
    private int _disposed;

    public QuorumAuthorityLog(QuorumAuthorityOptions options, ICommitNotifier? notifier = null, TimeProvider? time = null,
        ISqliteWriteExecutor? writer = null, NoeDataPaths? paths = null, IAuthorityEntryProjectionHook? projection = null)
    {
        _options = options.Freeze();
        _writer = writer;
        _projection = projection;
        if (projection is not null && writer is null)
            throw new ArgumentException("Authority projection requires a SQLite writer.", nameof(writer));
        _dataDirectory = paths?.DataDirectory ?? (writer is MainSqliteWriterActor actor
            ? Path.GetDirectoryName(actor.DatabasePath)! : _options.WalDirectory);
        _local = _options.Voters.Single(v => v.PeerId == _options.LocalPeerId);
        _peers = _options.Voters.ToDictionary(v => (EndPoint)v.EndPoint, v => v.PeerId);
        _notifier = notifier;
        _time = time ?? TimeProvider.System;
        _stopping = _shutdown.Token;
    }

    public AuthorityMode Mode => AuthorityMode.Quorum;
    public PeerId LocalPeerId => _local.PeerId;
    public AuthorityTerm CurrentTerm => new(_node?.Cluster.AuditTrail.Term ?? Volatile.Read(ref _lastTerm));

    /// <summary>Routing hint for pending commands. AuthorityTerm itself carries only the epoch.</summary>
    public PeerId? LeaderPeerId => _node?.Cluster.Leader is { } leader && _peers.TryGetValue(leader.EndPoint, out var id)
        ? id : null;

    /// <summary>The manual switch cannot clear a restore quarantine. A voter started in
    /// quarantine stays in Raft standby until restarted with all fences cleared.</summary>
    public bool IsQuarantined
    {
        get => _databaseQuarantined || _quarantined || AuthorityQuarantine.ReadMarker(_dataDirectory);
        set
        {
            string marker = Path.Combine(_dataDirectory, AuthorityQuarantine.ManualMarker);
            if (value)
            {
                _quarantined = true;
                Directory.CreateDirectory(_dataDirectory);
                using var file = File.Open(marker, FileMode.OpenOrCreate, FileAccess.Write, FileShare.Read);
                file.Flush(flushToDisk: true);
            }
            else
            {
                File.Delete(marker);
                _quarantined = AuthorityQuarantine.ReadMarker(_dataDirectory);
            }
        }
    }

    public long AppliedProjectionIndex => _node?.Trail.State.AppliedProjectionIndex ?? 0;
    public Exception? ProjectionFailure => _node?.Trail.State.ProjectionFailure;
    public bool ProjectionsReady => _node?.Trail.State.ProjectionsReady == true;

    public ValueTask CatchUpProjectionsAsync(CancellationToken ct = default) =>
        (_node ?? throw new InvalidOperationException("Start the voter before projecting its log."))
            .Trail.State.CatchUpProjectionsAsync(ct);

    ValueTask<bool> IAsyncAuthorityDispatchGuard.EnsureCanDispatchAsync(AuthorityTerm term, CancellationToken ct) =>
        EnsureReadIndexAsync(term, ct);

    public bool CanDispatch(IWriteUnit unit, AuthorityTerm term) =>
        _node is { } node && Ticket(node)?.Term == term.Value && !AuthorityQuarantine.ReadDatabase(unit);

    public bool IsAuthority => _node is { } node && Ticket(node) is not null;

    private LeadershipTicket? Ticket(Node node)
    {
        if (!_local.CoordinatorEligible || _local.Role == NodeRole.Sandbox || IsQuarantined ||
            !node.Trail.State.ProjectionsReady || _stopping.IsCancellationRequested)
            return null;

        var members = node.Cluster.Members;
        if (members.Count != _peers.Count || !members.All(m => _peers.ContainsKey(m.EndPoint)))
            return null;
        var ticket = node.Cluster.GetLeadershipTicket(out var leadership);
        return !leadership.IsCancellationRequested && ticket?.Term == node.Cluster.AuditTrail.Term ? ticket : null;
    }

    public async Task StartAsync(CancellationToken cancellationToken = default)
    {
        ObjectDisposedException.ThrowIf(Volatile.Read(ref _disposed) != 0 || _stopping.IsCancellationRequested, this);
        await _lifecycle.WaitAsync(cancellationToken);
        try
        {
            ObjectDisposedException.ThrowIf(_stopping.IsCancellationRequested, this);
            if (_node is not null)
                return;

            _databaseQuarantined = _writer is null
                ? AuthorityQuarantine.ReadDatabase(_dataDirectory)
                : await _writer.ExecuteAsync((unit, _) =>
                    ValueTask.FromResult(AuthorityQuarantine.ReadDatabase(unit)), cancellationToken);
            _quarantined = AuthorityQuarantine.ReadMarker(_dataDirectory);
            var trail = await NoeRaftAuditTrail.OpenAsync(_options, _notifier, _writer, _projection, cancellationToken);
            RaftCluster? cluster = null;
            try
            {
                cluster = new RaftCluster(new RaftCluster.TcpConfiguration(_local.EndPoint))
                {
                    AuditTrail = trail.Log,
                    ColdStart = false,
                    Standby = !_local.CoordinatorEligible || IsQuarantined,
                    ElectionTimeoutBoundaries = new()
                    {
                        LowerValue = _options.LowerElectionTimeoutMs,
                        UpperValue = _options.UpperElectionTimeoutMs
                    },
                    // The default follows the election timeout. A snapshot install that outlasts it leaves the leader
                    // and the rejoining voter waiting for each other, and that voter never catches up.
                    RequestTimeout = _options.OperationTimeout,
                    HeartbeatThreshold = _options.HeartbeatThreshold,
                    MaxReplicationLag = 128,
                    // Failure detection must never shrink this deployment's voting set.
                    FailureDetectorFactory = null
                };
                var storage = (InMemoryClusterConfigurationStorage<EndPoint>)cluster.ConfigurationStorage;
                var builder = storage.CreateInitialConfigurationBuilder();
                builder.UnionWith(_peers.Keys);
                builder.Build();
                await cluster.StartAsync(cancellationToken);
                _node = new Node(cluster, trail);
            }
            catch
            {
                await CloseAsync(cluster, trail);
                throw;
            }
        }
        finally
        {
            _lifecycle.Release();
        }
    }

    /// <summary>Check a dispatch term against a fresh majority round on this leader only.</summary>
    public async ValueTask<bool> EnsureReadIndexAsync(AuthorityTerm expectedTerm, CancellationToken ct = default)
    {
        if (_node is not { } node || Ticket(node) is not { } ticket || ticket.Term != expectedTerm.Value)
            return false;

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct, _stopping);
        timeout.CancelAfter(_options.OperationTimeout);
        try
        {
            return await CheckLeadershipAsync(node, ticket, timeout.Token);
        }
        catch (Exception e) when (LeadershipLost(e))
        {
            return false;
        }
    }

    private async ValueTask<bool> CheckLeadershipAsync(Node node, LeadershipTicket ticket, CancellationToken ct)
    {
        await node.Cluster.ApplyReadBarrierAsync(ticket, ReadBarrierType.Strong, ct);
        ct.ThrowIfCancellationRequested();
        // Stamps advance on healthy heartbeats. Only the confirmed leader and term must match.
        return Ticket(node)?.Term == ticket.Term;
    }

    private bool LeadershipLost(Exception e) =>
        e is NotLeaderException or QuorumUnreachableException or TimeoutException or OperationCanceledException
        || e is ObjectDisposedException && _stopping.IsCancellationRequested;

    public async ValueTask<CommandResult> SubmitAsync(AuthoritativeCommand command, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(command);
        ct.ThrowIfCancellationRequested();
        var id = command.CommandId;
        var pending = new CommandResult(id, CommandStatus.PendingAuthority);
        if (_node is not { } node || Ticket(node) is not { } ticket)
            return pending;

        if (!NoeRaftStateMachine.IsValid(command))
            return new CommandResult(id, CommandStatus.Rejected, error: new(NoeErrorCode.ValidationFailed,
                "Invalid command or payload digest."));

        if (command.Kind == "xfer.commit" && _projection is null)
            return new CommandResult(id, CommandStatus.Rejected, error: new(NoeErrorCode.AuthorityUnavailable,
                "Ownership commit requires an authority projection hook."));

        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct, _stopping);
        timeout.CancelAfter(_options.OperationTimeout);
        bool acquired = false;
        try
        {
            await _submit.WaitAsync(timeout.Token);
            acquired = true;
            // Even a cached success must not be served by an isolated former leader.
            if (!await CheckLeadershipAsync(node, ticket, timeout.Token))
                return pending;

            var commit = node.Trail.State.Find(id);
            if (commit is null)
            {
                var bytes = NoeRaftStateMachine.Encode(LocalPeerId, command, _time.GetUtcNow().ToUnixTimeMilliseconds());
                // Bind the append to the captured term. DotNext waits for majority commit
                // and WaitForApplyAsync at the assigned index before completing replication.
                await node.Cluster.ReplicateAsync(new BinaryLogEntry { Term = ticket.Term, Content = bytes }, timeout.Token);
                commit = node.Trail.State.Find(id);
            }
            if (commit is null || Ticket(node)?.Term != ticket.Term)
                return pending;
            return AuthorityCommandIdentity.Matches(commit.Command, command)
                ? new CommandResult(id, CommandStatus.Committed, commit)
                : new CommandResult(id, CommandStatus.Rejected, error: new(NoeErrorCode.IdempotencyConflict,
                    "The command ID was committed with a different payload digest, kind, or ownership."));
        }
        catch (Exception e) when (LeadershipLost(e))
        {
            ct.ThrowIfCancellationRequested();
            return pending;
        }
        finally
        {
            if (acquired)
                _submit.Release();
        }
    }

    public async IAsyncEnumerable<CommittedCommand> FollowAsync(long afterIndex,
        [EnumeratorCancellation] CancellationToken ct = default)
    {
        var node = _node ?? throw new InvalidOperationException("Start the voter before following its log.");
        using var linked = CancellationTokenSource.CreateLinkedTokenSource(ct, _stopping);
        await foreach (var command in node.Trail.State.FollowAsync(afterIndex, linked.Token))
            yield return command;
    }

    public async Task StopAsync(CancellationToken cancellationToken = default)
    {
        if (Volatile.Read(ref _disposed) != 0)
            return;
        await _lifecycle.WaitAsync(cancellationToken);
        try
        {
            if (_stopping.IsCancellationRequested)
                return;
            await _shutdown.CancelAsync();
            if (_node is { } node)
            {
                Volatile.Write(ref _lastTerm, node.Cluster.AuditTrail.Term);
                _node = null;
                await CloseAsync(node.Cluster, node.Trail);
            }
        }
        finally
        {
            _lifecycle.Release();
        }
    }

    private static async ValueTask CloseAsync(RaftCluster? cluster, NoeRaftAuditTrail trail)
    {
        await using (trail)
        {
            if (cluster is not null)
            {
                using var storage = (InMemoryClusterConfigurationStorage<EndPoint>)cluster.ConfigurationStorage;
                await cluster.DisposeAsync();
            }
        }
    }

    public async ValueTask DisposeAsync()
    {
        if (Interlocked.Exchange(ref _disposeStarted, 1) != 0)
            return;
        await StopAsync();
        await _submit.WaitAsync();
        _submit.Release();
        Volatile.Write(ref _disposed, 1);
        _shutdown.Dispose();
        _submit.Dispose();
        _lifecycle.Dispose();
    }
}
