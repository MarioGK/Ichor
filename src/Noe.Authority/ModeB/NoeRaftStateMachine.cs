using System.Buffers;
using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Text.Json.Serialization;
using DotNext.IO;
using DotNext.Net.Cluster.Consensus.Raft.StateMachine;
using Noe.Abstractions.Queues;
using Noe.Contracts.Mesh;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.Authority.ModeB;

/// <summary>
/// The WAL supplies the canonical index and term. A snapshot retains the ordered application
/// history so compaction never invalidates a FollowAsync cursor or forgets a command ID.
/// </summary>
internal sealed class NoeRaftStateMachine(DirectoryInfo snapshots, int snapshotInterval, ICommitNotifier? notifier)
    : SimpleStateMachine(snapshots)
{
    private static readonly TopicKey Topic = new("authority:log");
    private readonly Lock _gate = new();
    private List<CommittedCommand> _history = [];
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
        var commit = new CommittedCommand(entry.Index, new AuthorityTerm(entry.Term),
            proposal.HolderPeerId, proposal.Command, proposal.CommittedAtMs);
        bool snapshot;
        lock (_gate)
        {
            // A canceled write can still commit after its caller has retried on another leader.
            // The first committed entry wins, including when a retry has a conflicting digest.
            if (!_byId.TryAdd(commit.Command.CommandId, commit))
                return ValueTask.FromResult(false);
            _history.Add(commit);
            snapshot = _history.Count % snapshotInterval == 0;
            Signal();
        }
        notifier?.Publish([Topic], commit.Index);
        return ValueTask.FromResult(snapshot);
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
        json.WriteStartArray();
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
        json.Flush();
        await writer.WriteAsync(buffer.WrittenMemory, null, token);
    }

    protected override async ValueTask RestoreAsync(FileInfo snapshotFile, CancellationToken token)
    {
        await using var stream = snapshotFile.OpenRead();
        var history = await JsonSerializer.DeserializeAsync<List<CommittedCommand>>(
            stream, StorageJson, token) ?? throw new InvalidDataException("Empty authority snapshot.");
        var byId = new Dictionary<CommandId, CommittedCommand>(history.Count);
        long latest = 0;
        foreach (var commit in history)
        {
            if (commit.Index <= latest || !byId.TryAdd(commit.Command.CommandId, commit))
                throw new InvalidDataException("Invalid authority snapshot ordering or duplicate command ID.");
            latest = commit.Index;
        }

        lock (_gate)
        {
            _history = history;
            _byId = byId;
            Signal();
        }
        if (latest > 0)
            notifier?.Publish([Topic], latest);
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
