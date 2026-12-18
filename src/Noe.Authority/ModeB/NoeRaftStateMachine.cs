using System.Buffers;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Serialization;
using DotNext.IO;
using DotNext.Net.Cluster.Consensus.Raft.StateMachine;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Authority.ModeB;

/// <summary>
/// The WAL supplies the canonical index and term. A snapshot retains the ordered application
/// history so compaction never invalidates a FollowAsync cursor or forgets a command ID.
/// </summary>
internal sealed class NoeRaftStateMachine(DirectoryInfo snapshots, int snapshotInterval, ICommitNotifier? notifier,
    ISqliteWriteExecutor? writer, IAuthorityEntryProjectionHook? projection)
    : SimpleStateMachine(snapshots)
{
    private static readonly TopicKey Topic = new("authority:log");
    private static long _fallbackSequence;
    private readonly Lock _gate = new();
    private readonly SemaphoreSlim _projectionGate = new(1, 1);
    private List<CommittedCommand> _history = [];
    private int _projectedCount;
    private bool _installing;

    internal long AppliedProjectionIndex
    {
        get
        {
            lock (_gate)
                return _projectedCount == 0 ? 0 : _history[_projectedCount - 1].Index;
        }
    }

    internal bool ProjectionsReady
    {
        get
        {
            lock (_gate)
                return !_installing && _projectedCount == _history.Count;
        }
    }

    internal Exception? ProjectionFailure { get; private set; }

    private Dictionary<CommandId, CommittedCommand> _byId = [];
    private TaskCompletionSource _changed = new(TaskCreationOptions.RunContinuationsAsynchronously);

    // Store the original JSON text. Re-encoding an element can change whitespace and
    // escaping, leaving consumers with different bytes than the submitted digest covers.
    private sealed class PayloadJsonConverter : JsonConverter<JsonElement>
    {
        public override JsonElement Read(ref Utf8JsonReader reader, Type type, JsonSerializerOptions options)
            => JsonElement.Parse(reader.GetString() ?? throw new JsonException("Missing command payload."));

        public override void Write(Utf8JsonWriter writer, JsonElement value, JsonSerializerOptions options)
            => writer.WriteStringValue(value.GetRawText());
    }

    private static readonly JsonSerializerOptions StorageJson = new(NoeJsonConventions.Options)
    {
        Converters = { new PayloadJsonConverter() }
    };

    private sealed record Proposal(PeerId HolderPeerId, AuthoritativeCommand Command, long CommittedAtMs);

    internal static byte[] Encode(PeerId holder, AuthoritativeCommand command, long committedAtMs) =>
        JsonSerializer.SerializeToUtf8Bytes(new Proposal(holder, command, committedAtMs), StorageJson);

    internal static bool IsValid(AuthoritativeCommand command) =>
        command.CommandId != default &&
        command.PayloadDigest != default &&
        !string.IsNullOrWhiteSpace(command.Kind) &&
        (command.Ownership is not { } owner || (owner.ThreadId != default && owner.OwnerPeerId != default)) &&
        command.Payload.ValueKind != JsonValueKind.Undefined &&
        command.PayloadDigest == Sha256Digest.Compute(command.Payload.GetRawText());

    internal static bool SameIdentity(AuthoritativeCommand committed, AuthoritativeCommand candidate) =>
        committed.CommandId == candidate.CommandId &&
        committed.PayloadDigest == candidate.PayloadDigest &&
        string.Equals(committed.Kind, candidate.Kind, StringComparison.Ordinal) &&
        committed.Ownership == candidate.Ownership;

    internal CommittedCommand? Find(CommandId id)
    {
        lock (_gate)
            return _byId.GetValueOrDefault(id);
    }

    protected override ValueTask<bool> ApplyAsync(LogEntry entry, CancellationToken token)
    {
        if (entry.IsConfiguration || entry.Length == 0)
            return ValueTask.FromResult(false);
        if (!entry.TryGetPayload(out var payload))
            throw new InvalidDataException("Missing Raft command payload.");

        var reader = new Utf8JsonReader(payload);
        var proposal = JsonSerializer.Deserialize<Proposal>(ref reader, StorageJson)
            ?? throw new InvalidDataException("Invalid Raft command.");
        if (proposal.Command is null || !IsValid(proposal.Command))
            throw new InvalidDataException("Invalid Raft command or payload digest.");
        var commit = new CommittedCommand(entry.Index, new AuthorityTerm(entry.Term),
            proposal.HolderPeerId, proposal.Command, proposal.CommittedAtMs);
        return ApplyCommandAsync(commit, token);
    }

    private async ValueTask<bool> ApplyCommandAsync(CommittedCommand commit, CancellationToken token)
    {
        bool snapshot;
        lock (_gate)
        {
            // A canceled write can still commit after its caller has retried on another leader.
            // The first committed entry wins, including when a retry has a conflicting digest.
            if (!_byId.TryAdd(commit.Command.CommandId, commit))
                return false;
            _history.Add(commit);
            snapshot = _history.Count % snapshotInterval == 0;
        }
        await ProjectCommittedAsync(token);
        lock (_gate)
            Signal();
        PublishCommit();
        return snapshot;
    }

    private async ValueTask ProjectCommittedAsync(CancellationToken token)
    {
        try
        {
            await CatchUpProjectionsAsync(token);
        }
        catch (Exception error) when (!token.IsCancellationRequested)
        {
            // A local projection fault cannot undo a quorum commit. Retain the log and
            // withhold authority until a successful retry of the missing prefix.
            ProjectionFailure = error;
        }
    }

    internal async ValueTask CatchUpProjectionsAsync(CancellationToken ct)
    {
        await _projectionGate.WaitAsync(ct);
        try
        {
            while (true)
            {
                CommittedCommand entry;
                lock (_gate)
                {
                    if (_projectedCount == _history.Count)
                        break;
                    entry = _history[_projectedCount];
                }
                if (projection is not null)
                {
                    await writer!.ExecuteAsync(async (unit, token) =>
                    {
                        await projection.ApplyAsync(unit, entry, token);
                        return true;
                    }, ct);
                }
                else if (entry.Command.Kind == "xfer.commit")
                {
                    throw new InvalidOperationException("Ownership replay requires an authority projection hook.");
                }
                lock (_gate)
                    _projectedCount++;
            }
            ProjectionFailure = null;
        }
        finally
        {
            _projectionGate.Release();
        }
    }

    private void PublishCommit()
    {
        if (notifier is null)
            return;
        // A waiter may already have observed a larger sequence from a different writer.
        long sequence = notifier is ICommitSequenceSource source
            ? source.NextSequence() : Interlocked.Increment(ref _fallbackSequence);
        notifier.Publish([Topic], sequence);
    }

    private void Signal()
    {
        var previous = _changed;
        _changed = new(TaskCreationOptions.RunContinuationsAsynchronously);
        previous.SetResult();
    }

    protected override async ValueTask PersistAsync(IAsyncBinaryWriter writer, CancellationToken token)
    {
        // SimpleStateMachine completes this snapshot before invoking the next ApplyAsync.
        // Stream the array in chunks instead of allocating a second copy of the entire log.
        var buffer = new ArrayBufferWriter<byte>();
        using var json = new Utf8JsonWriter(buffer);
        json.WriteStartObject();
        json.WriteNumber("applied_projection_index", AppliedProjectionIndex);
        json.WriteStartArray("history");
        foreach (var commit in _history)
        {
            JsonSerializer.Serialize(json, commit, StorageJson);
            if (buffer.WrittenCount >= 65536)
            {
                json.Flush();
                await writer.WriteAsync(buffer.WrittenMemory, null, token);
                buffer.ResetWrittenCount();
            }
        }
        json.WriteEndArray();
        json.WriteEndObject();
        json.Flush();
        await writer.WriteAsync(buffer.WrittenMemory, null, token);
    }

    private sealed record Snapshot(
        [property: JsonPropertyName("applied_projection_index")] long AppliedProjectionIndex,
        List<CommittedCommand> History);

    protected override async ValueTask RestoreAsync(FileInfo snapshotFile, CancellationToken token)
    {
        lock (_gate)
            _installing = true;
        bool hasEntries;
        try
        {
            hasEntries = await InstallSnapshotAsync(snapshotFile, token);
        }
        finally
        {
            lock (_gate)
                _installing = false;
        }
        lock (_gate)
            Signal();
        if (hasEntries)
            PublishCommit();
    }

    private async ValueTask<bool> InstallSnapshotAsync(FileInfo snapshotFile, CancellationToken token)
    {
        await using var stream = snapshotFile.OpenRead();
        // Earlier WALs persisted only the array of commands.
        bool legacy = stream.ReadByte() == '[';
        stream.Position = 0;
        var snapshot = legacy
            ? new Snapshot(0, await JsonSerializer.DeserializeAsync<List<CommittedCommand>>(stream, StorageJson, token)
                ?? throw new InvalidDataException("Empty authority snapshot."))
            : await JsonSerializer.DeserializeAsync<Snapshot>(stream, StorageJson, token);
        var history = snapshot?.History ?? throw new InvalidDataException("Empty authority snapshot.");
        var byId = new Dictionary<CommandId, CommittedCommand>(history.Count);
        long latest = 0;
        foreach (var commit in history)
        {
            if (commit is null || commit.Index <= latest || !IsValid(commit.Command) ||
                !byId.TryAdd(commit.Command.CommandId, commit))
                throw new InvalidDataException("Invalid authority snapshot ordering, payload digest, or duplicate command ID.");
            latest = commit.Index;
        }

        if (snapshot.AppliedProjectionIndex != 0 && !history.Any(e => e.Index == snapshot.AppliedProjectionIndex))
            throw new InvalidDataException("Projection index is not in the snapshot.");

        await _projectionGate.WaitAsync(token);
        try
        {
            lock (_gate)
            {
                _history = history;
                _byId = byId;
                // A remote snapshot's cursor never proves that this node's SQLite projections
                // exist. Reapply by command ID, including after a cold local restore.
                _projectedCount = 0;
            }
        }
        finally
        {
            _projectionGate.Release();
        }
        await ProjectCommittedAsync(token);
        return latest > 0;
    }

    internal async IAsyncEnumerable<CommittedCommand> FollowAsync(long afterIndex,
        [EnumeratorCancellation] CancellationToken ct)
    {
        int offset = 0;
        lock (_gate)
        {
            // Raft leadership entries leave gaps in the application indices.
            int end = _history.Count;
            while (offset < end)
            {
                int mid = offset + (end - offset) / 2;
                if (_history[mid].Index <= afterIndex)
                    offset = mid + 1;
                else
                    end = mid;
            }
        }

        while (true)
        {
            ct.ThrowIfCancellationRequested();
            CommittedCommand? next = null;
            Task changed;
            lock (_gate)
            {
                // Check and subscribe atomically, including across a remote snapshot install.
                changed = _changed.Task;
                while (offset < _history.Count && _history[offset].Index <= afterIndex)
                    offset++;
                if (offset < _history.Count)
                    next = _history[offset++];
            }

            if (next is null)
                await changed.WaitAsync(ct);
            else
                yield return next;
        }
    }
}
