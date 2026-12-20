using System.Runtime.CompilerServices;
using System.Text.Json;
using System.Threading.Channels;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Providers;
using Noe.Compaction.Adapters;
using Noe.Compaction.Background;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Provider.Pi;
using Noe.Provider.Pi.Compaction;
using Noe.Provider.Pi.Protocol;
using Noe.Provider.Pi.Transport;
using Noe.Providers.DirectApi;
using Noe.Providers.Registry;
using NSubstitute;

namespace Noe.UnitTests.Compaction;

public sealed class CompactionAdaptersTests
{
    private static readonly CancellationToken None = CancellationToken.None;
    private static readonly CompactionRequest Request = new(CompactionMode.SpeculativeBackground,
        CompactionTrigger.Threshold, null, null, null);
    private readonly FakeTimeProvider _clock = new();
    private readonly InMemoryCompactionAdoptionStore _store = new();

    private static OpenSessionRequest Open(string? file = null) =>
        new(ThreadId.New(), OwnerEpoch.New(), ProjectId.New(), "/workspace", new("test", 1),
            null, null, null, [], [], file);

    private CompactionAdoptionIntent Intent(PreparedCompactionHandle h) =>
        new(h.SourceSessionId, h.CopySessionId, h.SourceDigest, h.CopyDigest, h.ThreadId,
            h.OwnerEpoch, CompactionAdoptionState.Adopting, _clock.GetUtcNow(), null);

    private BackgroundCompactionService Background(INoeProviderAdapter adapter, ICompactionSessionSource source)
    {
        var registry = new ProviderCapabilityRegistry(_clock);
        Assert.True(registry.Register(adapter).IsSuccess);
        return new(_store, source, registry, new(), _clock);
    }

    private sealed class Owner(ProviderSession session, long cursor) : ICodexCompactionSessionSource
    {
        private readonly HashSet<string> _receipts = [];
        public CompactionContext Current { get; set; } = new(session, cursor, 900, 1000);
        public int Receipts => _receipts.Count;

        public ValueTask<CompactionContext?> GetCurrentAsync(ThreadId threadId, CancellationToken ct) =>
            ValueTask.FromResult<CompactionContext?>(Current.Session.ThreadId == threadId ? Current : null);

        public ValueTask<bool> IsUnusedAsync(PreparedCompactionHandle copy, CancellationToken ct) =>
            ValueTask.FromResult(true);

        public ValueTask<bool> TryRecordAdoptionAsync(CompactionContext expected, CompactionContext updated,
            string itemId, CancellationToken ct)
        {
            lock (_receipts)
            {
                if (Current != expected || !_receipts.Add(itemId)) return ValueTask.FromResult(false);
                Current = updated;
                return ValueTask.FromResult(true);
            }
        }
    }

    private sealed record Snapshot(ProviderSession Owner, long Version, IReadOnlyList<DirectApiMessage> Prefix)
        : AgentCompactionSnapshot(Owner, Version, Prefix.Count, Sha256Digest.Compute(string.Join("|", Prefix.Select(m => m.Content))));

    private sealed class Agent : IAgentSpeculativeCompactionSession
    {
        public DirectApiSessionState State { get; set; } = null!;
        public bool SupportsSpeculativeCompaction => true;
        public long CompactionGeneration { get; set; }
        public TaskCompletionSource? Preparing { get; set; }
        public TaskCompletionSource? Adopting { get; set; }
        public Action? BeforePublish { get; set; }
        public bool SkipPublish { get; set; }
        public AgentAdoptionStatus? OverrideStatusAfterPublish { get; set; }
        public Exception? ThrowAfterPublish { get; set; }
        public int Adoptions { get; private set; }
        public AgentCompactionSnapshot CaptureCompactionSnapshot() =>
            new Snapshot(State.Session, CompactionGeneration, State.SnapshotMessages());

        public async Task<AgentCompactionPreparation?> PrepareCompactionAsync(AgentCompactionSnapshot snapshot,
            CompactionRequest request, CancellationToken ct)
        {
            if (Preparing != null) await Preparing.Task.WaitAsync(ct);
            return new(snapshot, 1, Sha256Digest.Compute("summary"));
        }

        public async Task<AgentAdoptionResult> TryAdoptCompaction(AgentCompactionPreparation prepared,
            AgentCompactionPublisher publisher, CancellationToken ct)
        {
            Adoptions++;
            if (Adopting != null) await Adopting.Task.WaitAsync(ct);
            var snapshot = Assert.IsType<Snapshot>(prepared.Snapshot);
            var live = publisher.Snapshot(out var cursor);
            if (snapshot.Generation != CompactionGeneration || live.Count < snapshot.MessageCount ||
                !snapshot.Prefix.Zip(live).All(pair => ReferenceEquals(pair.First, pair.Second)))
                return new(AgentAdoptionStatus.Stale, CompactionGeneration);

            BeforePublish?.Invoke();
            var cut = snapshot.MessageCount - prepared.KeptMessageCount;
            if (!SkipPublish && !publisher.TryPublish(cursor,
                    current => [new(DirectApiRole.System, "summary"), .. current.Skip(cut)], 250))
                return new(AgentAdoptionStatus.Stale, CompactionGeneration);
            if (ThrowAfterPublish != null)
                throw ThrowAfterPublish;
            if (OverrideStatusAfterPublish is { } status)
                return new(status, CompactionGeneration);
            return new(AgentAdoptionStatus.Adopted, ++CompactionGeneration, live.Count - snapshot.MessageCount, 900, 250);
        }
    }

    private async Task<DirectApiProviderAdapter> DirectAsync(Agent agent)
    {
        var adapter = new DirectApiProviderAdapter(new() { BaseAddress = new("https://example.invalid") },
            new StaticApiKeyProvider("unused"), compactionBackend: new CodeAltaSessionSpeculativeBackend(_ => agent, _clock),
            timeProvider: _clock);
        var session = await adapter.OpenSessionAsync(Open(), None);
        agent.State = adapter.GetSessionState(session.NativeSessionId)!;
        agent.State.AddMessage(new(DirectApiRole.User, "one"));
        agent.State.AddMessage(new(DirectApiRole.Assistant, "two"));
        agent.State.AddMessage(new(DirectApiRole.User, "keep"));
        Assert.IsType<DirectApiPreparedCompaction>(adapter.PreparedCompaction);
        return adapter;
    }

    [Fact]
    public async Task Direct_K01_prepares_without_writing_and_commits_one_adoption()
    {
        var agent = new Agent();
        using var adapter = await DirectAsync(agent);
        var state = agent.State;
        var session = state.Session;
        var bridge = new DirectApiSpeculativeCompactionBridge(adapter, _store);
        var service = Background(bridge.AsProvider(), new Owner(session, state.Cursor));
        var handle = (await service.PrepareAsync(session.ThreadId, session.OwnerEpoch, Request.Trigger)).Value;
        Assert.Equal(3, handle.SourceCursor);
        Assert.Equal(2, handle.CutIndex);
        Assert.Equal(_clock.GetUtcNow(), handle.PreparedAt);
        Assert.Equal(["one", "two", "keep"], state.SnapshotMessages().Select(m => m.Content));
        Assert.Equal(0, agent.Adoptions);

        var outcome = await service.AdoptAsync(handle);
        Assert.Equal(CompactionOutcomeKind.Compacted, outcome.Kind);
        Assert.Equal(250, outcome.TokensAfter);
        Assert.Equal(["summary", "keep"], state.SnapshotMessages().Select(m => m.Content));
        Assert.Equal(CompactionOutcomeKind.Skipped, (await service.AdoptAsync(handle)).Kind);
        var row = await _store.GetAsync(CompactionAdoptionRecord.Key(handle.SourceSessionId, handle.CopySessionId), None);
        Assert.Equal(CompactionAdoptionState.Adopted, row!.Intent!.State);
        var replay = await bridge.AdoptAsync(session, handle, Intent(handle), None);
        Assert.Equal(row.IntentId, replay.Reason);
        Assert.Equal(1, agent.Adoptions);
    }

    [Theory]
    [InlineData("cursor")]
    [InlineData("epoch")]
    [InlineData("generation")]
    [InlineData("adopted")]
    [InlineData("aborted")]
    [InlineData("source")]
    public async Task Direct_invalid_or_aborted_attempt_retires_copy_and_preserves_history(string change)
    {
        var agent = new Agent();
        using var adapter = await DirectAsync(agent);
        var bridge = new DirectApiSpeculativeCompactionBridge(adapter);
        var state = agent.State;
        var session = state.Session;
        var handle = (await bridge.PrepareAsync(session, Request, None)).Value;
        var intent = Intent(handle);
        switch (change)
        {
            case "cursor": state.AddMessage(new(DirectApiRole.User, "tail")); break;
            case "epoch": session = session with { OwnerEpoch = session.OwnerEpoch.Next() }; break;
            case "generation": agent.CompactionGeneration++; break;
            case "adopted": intent = intent with { State = CompactionAdoptionState.Adopted }; break;
            case "aborted": intent = intent with { State = CompactionAdoptionState.RolledBack }; break;
            case "source": intent = intent with { ProviderThreadId = ProviderThreadId.New() }; break;
        }
        var before = state.SnapshotMessages();
        var outcome = await bridge.AdoptAsync(session, handle, intent, None);
        Assert.Equal(CompactionOutcomeKind.Failed, outcome.Kind);
        if (change == "cursor") Assert.Equal("StaleCursor", outcome.Reason);
        if (change == "epoch") Assert.Equal("StaleEpoch", outcome.Reason);
        Assert.Equal(PreparedCompactionValidity.NotReady,
            await adapter.PreparedCompaction!.CheckValidityAsync(handle, state.Cursor, state.Session.OwnerEpoch, None));
        Assert.NotEqual(CompactionOutcomeKind.Compacted,
            (await bridge.AdoptAsync(state.Session, handle, Intent(handle), None)).Kind);
        Assert.Equal(before, state.SnapshotMessages());
        Assert.Equal(0, agent.Adoptions);
    }

    [Fact]
    public async Task Direct_rolled_back_in_K01_cannot_be_revived_by_presenting_an_adopting_intent()
    {
        var agent = new Agent();
        using var adapter = await DirectAsync(agent);
        var session = agent.State.Session;
        var bridge = new DirectApiSpeculativeCompactionBridge(adapter, _store);
        var owner = new Owner(session, agent.State.Cursor);
        var service = Background(bridge.AsProvider(), owner);
        var handle = (await service.PrepareAsync(session.ThreadId, session.OwnerEpoch, Request.Trigger)).Value;
        var intent = Intent(handle);
        Assert.True((await service.RecordAdoptionIntentAsync(intent, None)).IsSuccess);
        owner.Current = owner.Current with { NativePointerDigest = handle.SourceDigest };
        Assert.Equal(AdoptionRecoveryAction.RollBack, Assert.Single(await service.RecoverPendingIntentsAsync()).Action);
        Assert.NotEqual(CompactionOutcomeKind.Compacted, (await bridge.AdoptAsync(session, handle, intent, None)).Kind);
        Assert.Equal(0, agent.Adoptions);
        Assert.Equal(["one", "two", "keep"], agent.State.SnapshotMessages().Select(m => m.Content));
    }

    [Fact]
    public async Task Direct_concurrent_prepare_cannot_publish_after_another_checkpoint_wins()
    {
        var agent = new Agent();
        using var adapter = await DirectAsync(agent);
        var bridge = new DirectApiSpeculativeCompactionBridge(adapter);
        var session = agent.State.Session;
        var first = (await bridge.PrepareAsync(session, Request, None)).Value;
        agent.Preparing = new(TaskCreationOptions.RunContinuationsAsynchronously);
        var pending = bridge.PrepareAsync(session, Request, None);
        Assert.False(pending.IsCompleted);
        Assert.Equal(CompactionOutcomeKind.Compacted,
            (await bridge.AdoptAsync(session, first, Intent(first), None)).Kind);
        agent.Preparing.SetResult();
        Assert.False((await pending).IsSuccess);
        Assert.Equal(["summary", "keep"], agent.State.SnapshotMessages().Select(m => m.Content));
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Direct_native_swap_preserves_late_tail_and_rejects_prefix_rewrite(bool append)
    {
        var agent = new Agent { Adopting = new(TaskCreationOptions.RunContinuationsAsynchronously) };
        using var adapter = await DirectAsync(agent);
        var bridge = new DirectApiSpeculativeCompactionBridge(adapter);
        var session = agent.State.Session;
        var handle = (await bridge.PrepareAsync(session, Request, None)).Value;
        var adoption = bridge.AdoptAsync(session, handle, Intent(handle), None);
        Assert.False(adoption.IsCompleted);
        var replay = await bridge.AdoptAsync(session, handle, Intent(handle), None);
        Assert.Equal(CompactionOutcomeKind.Skipped, replay.Kind);
        if (append) agent.State.AddMessage(new(DirectApiRole.User, "late"));
        else agent.State.ReplaceMessages([new(DirectApiRole.User, "rewritten")]);
        agent.Adopting.SetResult();
        Assert.Equal(append ? CompactionOutcomeKind.Compacted : CompactionOutcomeKind.Failed, (await adoption).Kind);
        Assert.Equal(1, agent.Adoptions);
        Assert.Equal(append ? ["summary", "keep", "late"] : new[] { "rewritten" },
            agent.State.SnapshotMessages().Select(m => m.Content));
    }

    [Fact]
    public async Task Direct_adoption_never_overwrites_a_message_that_lands_after_validation()
    {
        var agent = new Agent();
        using var adapter = await DirectAsync(agent);
        var bridge = new DirectApiSpeculativeCompactionBridge(adapter);
        var state = agent.State;
        var session = state.Session;
        var handle = (await bridge.PrepareAsync(session, Request, None)).Value;
        // A steer lands after the session validated its snapshot but before it publishes.
        agent.BeforePublish = () => state.AddMessage(new(DirectApiRole.User, "steer"));

        var outcome = await bridge.AdoptAsync(session, handle, Intent(handle), None);

        Assert.Equal(CompactionOutcomeKind.Failed, outcome.Kind);
        Assert.Equal("StaleCursor", outcome.Reason);
        Assert.Equal(["one", "two", "keep", "steer"], state.SnapshotMessages().Select(m => m.Content));
        Assert.Equal(0, agent.CompactionGeneration);
    }

    [Fact]
    public async Task Direct_adopted_without_an_atomic_publish_is_refused()
    {
        var agent = new Agent { SkipPublish = true };
        using var adapter = await DirectAsync(agent);
        var bridge = new DirectApiSpeculativeCompactionBridge(adapter);
        var session = agent.State.Session;
        var handle = (await bridge.PrepareAsync(session, Request, None)).Value;

        var outcome = await bridge.AdoptAsync(session, handle, Intent(handle), None);

        Assert.Equal(CompactionOutcomeKind.Failed, outcome.Kind);
        Assert.Equal(["one", "two", "keep"], agent.State.SnapshotMessages().Select(m => m.Content));
    }

    [Theory]
    [InlineData(AgentAdoptionStatus.Stale)]
    [InlineData(AgentAdoptionStatus.DoesNotFit)]
    public async Task Direct_published_swap_followed_by_non_adopted_status_throws_uncertain(AgentAdoptionStatus status)
    {
        var agent = new Agent { OverrideStatusAfterPublish = status };
        using var adapter = await DirectAsync(agent);
        var bridge = new DirectApiSpeculativeCompactionBridge(adapter);
        var session = agent.State.Session;
        var handle = (await bridge.PrepareAsync(session, Request, None)).Value;

        await Assert.ThrowsAsync<CompactionOutcomeUncertainException>(() =>
            bridge.AdoptAsync(session, handle, Intent(handle), None));

        Assert.Equal(["summary", "keep"], agent.State.SnapshotMessages().Select(m => m.Content));
    }

    [Fact]
    public async Task Direct_published_swap_followed_by_exception_throws_uncertain()
    {
        var agent = new Agent { ThrowAfterPublish = new InvalidOperationException("post-publish failure") };
        using var adapter = await DirectAsync(agent);
        var bridge = new DirectApiSpeculativeCompactionBridge(adapter);
        var session = agent.State.Session;
        var handle = (await bridge.PrepareAsync(session, Request, None)).Value;

        var error = await Assert.ThrowsAsync<CompactionOutcomeUncertainException>(() =>
            bridge.AdoptAsync(session, handle, Intent(handle), None));

        Assert.IsType<InvalidOperationException>(error.InnerException);
        Assert.Equal(["summary", "keep"], agent.State.SnapshotMessages().Select(m => m.Content));
    }

    [Fact]
    public void DirectApiSessionState_TryReplaceMessages_is_a_compare_and_swap_on_cursor_and_owner()
    {
        var owner = new ProviderSession(new("direct"), ProviderGeneration.DirectApi("1.0.0"), ThreadId.New(),
            OwnerEpoch.New(), ProviderThreadId.New(), null, DateTimeOffset.UnixEpoch);
        var state = new DirectApiSessionState(owner);
        state.AddMessage(new(DirectApiRole.User, "a"));
        state.AddMessage(new(DirectApiRole.Assistant, "b"));
        var snapshot = state.SnapshotMessages(out var cursor);
        Assert.Equal(2, cursor);
        Assert.Equal(2, snapshot.Count);

        // A concurrent message moved the cursor: nothing is written and the message survives.
        state.AddMessage(new(DirectApiRole.User, "steer"));
        var calls = 0;
        Assert.False(state.TryReplaceMessages(cursor, _ => { calls++; return [new(DirectApiRole.System, "summary")]; }));
        Assert.Equal(0, calls);
        Assert.Equal(["a", "b", "steer"], state.SnapshotMessages().Select(m => m.Content));

        // A newer owner epoch fences the old adopter even at the current cursor.
        Assert.False(state.TryReplaceMessages(state.Cursor, _ => [], expectedOwner: owner with { OwnerEpoch = owner.OwnerEpoch.Next() }));
        // The rewrite may decline.
        Assert.False(state.TryReplaceMessages(state.Cursor, _ => null));
        Assert.Equal(3, state.Cursor);

        // Success rewrites exactly the messages the cursor names and advances the cursor.
        Assert.True(state.TryReplaceMessages(state.Cursor,
            current => [new(DirectApiRole.System, "summary"), .. current.Skip(2)], 42, owner));
        Assert.Equal(["summary", "steer"], state.SnapshotMessages().Select(m => m.Content));
        Assert.Equal(4, state.Cursor);
        Assert.Equal(42, state.LastInputTokens);
    }

    private sealed class CodexClient(CodexAsyncCompactionSchema schema) : ICodexAsyncCompactionClient
    {
        public List<CodexCompactionNotification> Items { get; } = [];
        public int Triggers { get; private set; }
        public ValueTask<CodexAsyncCompactionSchema> ProbeSchemaAsync(ProviderGeneration generation, CancellationToken ct) =>
            ValueTask.FromResult(schema);

        public async IAsyncEnumerable<CodexCompactionNotification> TriggerAsync(CompactionContext source,
            JsonElement config, CodexCompactionThresholds thresholds, [EnumeratorCancellation] CancellationToken ct)
        {
            Triggers++;
            Assert.True(config.GetProperty("suppress_unstable_features_warning").GetBoolean());
            await Task.Yield();
            foreach (var item in Items)
            {
                ct.ThrowIfCancellationRequested();
                yield return item;
            }
        }
    }

    [Theory]
    [InlineData(CodexAsyncCompactionSchema.LegacyBoolean, "0.162.0",
        """{"features.async_compaction":true,"suppress_unstable_features_warning":true}""")]
    [InlineData(CodexAsyncCompactionSchema.TableThreshold, "0.163.5",
        """{"features.async_compaction":{"enabled":true,"model_async_compact_threshold_percent":85},"suppress_unstable_features_warning":true}""")]
    public async Task Codex_config_matches_T03(CodexAsyncCompactionSchema schema, string version, string expected)
    {
        var adapter = new CodexAsyncCompactionAdapter(new CodexClient(schema));
        var result = await adapter.ConfigureAsync(ProviderGeneration.Codex(version), new(0.85m, 1000, 100));
        Assert.Equal(CodexCompactionStatus.Configured, result.Status);
        Assert.Equal(expected, result.Config!.Value.GetRawText());
    }

    [Theory]
    [InlineData(0, 100, 50)]
    [InlineData(100, 100, 50)]
    [InlineData(-1, 100, 50)]
    [InlineData(80, -1, 50)]
    [InlineData(80, 100, -1)]
    [InlineData(80, 100, 100)]
    [InlineData(80, 100, 101)]
    public async Task Codex_invalid_thresholds_emit_nothing(int percent, int trigger, int retain)
    {
        var adapter = new CodexAsyncCompactionAdapter(new CodexClient(CodexAsyncCompactionSchema.TableThreshold));
        var result = await adapter.ConfigureAsync(ProviderGeneration.Codex("0.163.5"), new(percent / 100m, trigger, retain));
        Assert.Equal(CodexCompactionStatus.InvalidThreshold, result.Status);
        Assert.Null(result.Config);
    }

    [Theory]
    [InlineData(CodexAsyncCompactionSchema.Unknown, "0.163.5")]
    [InlineData(CodexAsyncCompactionSchema.TableThreshold, "0.162.0")]
    [InlineData(CodexAsyncCompactionSchema.LegacyBoolean, "unprobed")]
    [InlineData(CodexAsyncCompactionSchema.LegacyBoolean, "0.160.0")]
    public async Task Codex_unknown_or_incompatible_version_fails_closed(CodexAsyncCompactionSchema schema, string version)
    {
        var client = new CodexClient(schema);
        var adapter = new CodexAsyncCompactionAdapter(client);
        var result = await adapter.ConfigureAsync(ProviderGeneration.Codex(version));
        Assert.Equal(CodexCompactionStatus.UnsupportedSchema, result.Status);
        Assert.Null(result.Config);
        Assert.Equal(0, client.Triggers);
    }

    [Fact]
    public async Task Codex_native_completion_updates_owner_cursor_once_and_ignores_stale_items()
    {
        var client = new CodexClient(CodexAsyncCompactionSchema.TableThreshold);
        var session = new ProviderSession(new("codex"), ProviderGeneration.Codex("0.163.5"),
            ThreadId.New(), OwnerEpoch.New(), ProviderThreadId.New(), "private", _clock.GetUtcNow());
        var owner = new Owner(session, 10);
        var source = owner.Current;
        var adapter = new CodexAsyncCompactionAdapter(client, owner);
        var completed = new CodexCompactionNotification(session, "cmp_table_01", 10, 11, CodexCompactionStatus.Adopted,
            200, Sha256Digest.Compute("pointer"));
        client.Items.AddRange([
            completed with { Status = CodexCompactionStatus.InProgress },
            completed with { Session = session with { OwnerEpoch = session.OwnerEpoch.Next() } },
            completed with { Session = session with { NativeSessionId = ProviderThreadId.New() } },
            completed with { SourceCursor = 9 },
            completed with { Cursor = 10 }
        ]);
        Assert.Equal(CodexCompactionStatus.Ignored, await adapter.TriggerAsync(session));
        Assert.Equal(source, owner.Current);
        client.Items.Add(completed);
        Assert.Equal(CodexCompactionStatus.Adopted, await adapter.TriggerAsync(session));
        Assert.Equal(11, owner.Current.Cursor);
        Assert.Equal(200, owner.Current.UsedContextTokens);
        Assert.Equal(completed.NativePointerDigest, owner.Current.NativePointerDigest);
        Assert.False(await adapter.ReconcileAsync(source, completed));
        Assert.False(await adapter.ReconcileAsync(owner.Current, completed with { SourceCursor = 11, Cursor = 12 }));
        Assert.Equal(1, owner.Receipts);
        Assert.Equal(2, client.Triggers);
    }

    private sealed class Transport(string prefix, string reply) : IPiRpcTransport
    {
        private readonly Channel<string> _stream = Channel.CreateUnbounded<string>();
        public string RequestIdPrefix => prefix;
        public string StderrDiagnostics => "";
        public bool IsClosed { get; private set; }
        public List<string> Commands { get; } = [];
        public TaskCompletionSource Delivered { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public TaskCompletionSource Consuming { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        public PiPreparedCompactionPayload? Payload { get; private set; }
        public void Emit(string line) => _stream.Writer.TryWrite(line);

        public ValueTask SendLineAsync(string jsonLine, CancellationToken ct)
        {
            ct.ThrowIfCancellationRequested();
            using var doc = JsonDocument.Parse(jsonLine);
            var command = doc.RootElement.GetProperty("type").GetString()!;
            Commands.Add(command);
            const string end = """
                {"type":"compaction_end","aborted":false,"result":{"summary":"prepared","firstKeptEntryId":"b","tokensBefore":900,"estimatedTokensAfter":250}}
                """;
            switch (doc.RootElement.GetProperty("id").GetString(), command)
            {
                case ("noe-h-0", "get_entries"):
                    _stream.Writer.TryWrite("""
                        {"type":"response","id":"noe-h-0","command":"get_entries","success":true,"data":{"entries":[{"id":"a"},{"id":"b","parentId":"a"}],"leafId":"b"}}
                        """);
                    break;
                case ("noe-h-1", "compact"):
                    _stream.Writer.TryWrite("""{"type":"response","id":"noe-h-1","command":"compact","success":true}""");
                    _stream.Writer.TryWrite(end);
                    break;
                case ("noe-h-2", "get_state"):
                    _stream.Writer.TryWrite("""
                        {"type":"response","id":"noe-h-2","command":"get_state","success":true,"data":{"sessionFile":"/pi/helper","sessionId":"helper","isCompacting":false}}
                        """);
                    break;
                case ("noe-0", "prompt"):
                    var message = doc.RootElement.GetProperty("message").GetString()!;
                    Assert.StartsWith(PiPreparedCompactionSupport.PreparedCompactionCommandPrefix, message);
                    Payload = PiPreparedCompactionPayload.FromBase64(message[PiPreparedCompactionSupport.PreparedCompactionCommandPrefix.Length..]);
                    Delivered.SetResult();
                    if (reply is not ("silent" or "slow"))
                        _stream.Writer.TryWrite(reply == "unhandled"
                            ? """{"type":"response","id":"noe-0","command":"prompt","success":true,"data":{"disposition":"ignored"}}"""
                            : """{"type":"response","id":"noe-0","command":"prompt","success":true,"data":{"disposition":"handled"}}""");
                    break;
                case ("noe-1", "compact"):
                    _stream.Writer.TryWrite("""{"type":"response","id":"noe-1","command":"compact","success":true}""");
                    Consuming.SetResult();
                    if (reply is not ("no-end" or "slow"))
                        _stream.Writer.TryWrite(reply switch
                        {
                            "mismatch" => end.Replace("prepared", "different"),
                            "wrong-cut" => end.Replace("\"b\"", "\"a\""),
                            "missing" => """{"type":"compaction_end","aborted":false}""",
                            "aborted" => """{"type":"compaction_end","aborted":true}""",
                            _ => end
                        });
                    break;
                default: throw new InvalidOperationException("Unexpected Pi command.");
            }
            return ValueTask.CompletedTask;
        }

        public IAsyncEnumerable<string> ReadLinesAsync(CancellationToken ct) => _stream.Reader.ReadAllAsync(ct);

        public Task CloseAsync(CancellationToken ct = default)
        {
            IsClosed = true;
            _stream.Writer.TryComplete();
            return Task.CompletedTask;
        }

        public ValueTask DisposeAsync() => new(CloseAsync());
    }

    private sealed class PiFixture(string reply, FakeTimeProvider clock, bool observed = true, TimeSpan? rpcResponseTimeout = null)
        : IPiRpcTransportFactory, IAsyncDisposable
    {
        public const string End = """
            {"type":"compaction_end","aborted":false,"result":{"summary":"prepared","firstKeptEntryId":"b","tokensBefore":900,"estimatedTokensAfter":250}}
            """;

        private readonly PiProviderOptions _options = new()
        {
            QueryStateOnOpen = false,
            RpcResponseTimeout = rpcResponseTimeout ?? TimeSpan.FromSeconds(30)
        };
        public Transport Live { get; } = new("noe-", reply);
        public Transport Helper { get; } = new("noe-h-", "success");
        public PiProviderAdapter Adapter { get; private set; } = null!;
        public PiCompactionCoordinator Coordinator { get; private set; } = null!;
        public IPiRpcTransportFactory ObservedTransport { get; private set; } = null!;
        public Owner Owner { get; private set; } = null!;
        public ProviderSession Session => Owner.Current.Session;

        public async Task StartAsync()
        {
            var cli = Substitute.For<IPiCliVersionRunner>();
            cli.GetVersionAsync(Arg.Any<string>(), Arg.Any<string>(), Arg.Any<IReadOnlyDictionary<string, string>>(),
                Arg.Any<CancellationToken>()).Returns(new PiVersionCommandResult(true, 0, "pi 1.4.0", ""));
            IPiRpcTransportFactory transport = observed ? new PiCompactionTransportFactory(this) : this;
            ObservedTransport = transport;
            Adapter = new(_options, transport, cli, clock);
            Assert.Equal(ProbeStatus.Ready, (await Adapter.ProbeAsync(None)).Status);
            var session = await Adapter.OpenSessionAsync(Open("/pi/live"), None);
            Owner = new(session, 2);
            Coordinator = new(Adapter, Owner, clock, _options, transport);
        }

        public Task<IPiRpcTransport> StartAsync(PiRpcLaunchSpec spec, CancellationToken ct)
        {
            if (spec.Role == PiRpcProcessRole.LiveSession) return Task.FromResult<IPiRpcTransport>(Live);
            Assert.Equal(PiRpcProcessRole.CompactionHelper, spec.Role);
            Assert.Contains("--fork", spec.Arguments);
            Assert.Contains("/pi/live", spec.Arguments);
            return Task.FromResult<IPiRpcTransport>(Helper);
        }

        public ValueTask DisposeAsync() => Adapter.DisposeAsync();
    }

    [Theory]
    [InlineData("success", true)]
    [InlineData("unhandled", false)]
    [InlineData("aborted", false)]
    [InlineData("mismatch", false)]
    [InlineData("wrong-cut", false)]
    [InlineData("missing", false)]
    public async Task Pi_K01_helper_is_isolated_and_only_verified_consumption_completes(string reply, bool success)
    {
        await using var pi = new PiFixture(reply, _clock);
        await pi.StartAsync();
        var service = Background(pi.Coordinator.AsProvider(), pi.Owner);
        var handle = (await service.PrepareAsync(pi.Session.ThreadId, pi.Session.OwnerEpoch, Request.Trigger)).Value;
        Assert.Equal(["get_entries", "compact", "get_state"], pi.Helper.Commands);
        Assert.True(pi.Helper.IsClosed);
        Assert.Empty(pi.Live.Commands);
        var outcome = await service.AdoptAsync(handle);
        Assert.Equal(success ? CompactionOutcomeKind.Compacted : CompactionOutcomeKind.FellBackToNative, outcome.Kind);
        Assert.Equal(reply == "unhandled" ? ["prompt"] : new[] { "prompt", "compact" }, pi.Live.Commands);
        Assert.Equal(handle.CopyDigest, Sha256Digest.Compute(pi.Live.Payload!.ToJson()));
        Assert.Equal("b", pi.Live.Payload.LeafId);
        Assert.Equal("/pi/live", pi.Live.Payload.SessionFile);
        var row = await _store.GetAsync(CompactionAdoptionRecord.Key(handle.SourceSessionId, handle.CopySessionId), None);
        // Before compact (unhandled) or a Pi-confirmed abort is certainly not swapped: rolled back. After compact an
        // unverified acknowledgement is uncertain: K01 resolves it from the native pointer instead (no pointer here).
        var expected = success ? CompactionAdoptionStatus.Completed
            : reply is "unhandled" or "aborted" ? CompactionAdoptionStatus.Aborted : CompactionAdoptionStatus.FallbackNative;
        Assert.Equal(expected, row!.State);
        Assert.Equal(expected == CompactionAdoptionStatus.Aborted, row.Intent!.State == CompactionAdoptionState.RolledBack);
        Assert.False(pi.Live.IsClosed);
    }

    [Theory]
    [InlineData("missing")]
    [InlineData("mismatch")]
    [InlineData("wrong-cut")]
    public async Task Pi_unverified_acknowledgement_after_compact_is_uncertain_not_rejected(string reply)
    {
        await using var pi = new PiFixture(reply, _clock);
        await pi.StartAsync();
        var session = pi.Session;
        var handle = (await pi.Coordinator.PrepareAsync(session, Request, None)).Value;

        var error = await Assert.ThrowsAsync<CompactionOutcomeUncertainException>(() =>
            pi.Coordinator.AdoptAsync(session, handle, Intent(handle), None));

        Assert.IsNotAssignableFrom<OperationCanceledException>(error);
        Assert.Equal(["prompt", "compact"], pi.Live.Commands);
    }

    [Fact]
    public async Task Pi_reject_is_reserved_for_failures_before_compact_is_sent()
    {
        await using var pi = new PiFixture("unhandled", _clock);
        await pi.StartAsync();
        var session = pi.Session;
        var handle = (await pi.Coordinator.PrepareAsync(session, Request, None)).Value;

        var outcome = await pi.Coordinator.AdoptAsync(session, handle, Intent(handle), None);

        Assert.Equal(CompactionOutcomeKind.Failed, outcome.Kind);
        Assert.Equal(["prompt"], pi.Live.Commands);
    }

    [Fact]
    public async Task Pi_outer_deadline_covers_every_bounded_step_not_just_one()
    {
        // Each step stays inside its own 30 s E08 bound, but the whole adoption takes 40 s.
        await using var pi = new PiFixture("slow", _clock);
        await pi.StartAsync();
        var session = pi.Session;
        var handle = (await pi.Coordinator.PrepareAsync(session, Request, None)).Value;

        var adoption = pi.Coordinator.AdoptAsync(session, handle, Intent(handle), None);
        await pi.Live.Delivered.Task.WaitAsync(TimeSpan.FromSeconds(5));
        _clock.Advance(TimeSpan.FromSeconds(20));
        pi.Live.Emit("""{"type":"response","id":"noe-0","command":"prompt","success":true,"data":{"disposition":"handled"}}""");
        await pi.Live.Consuming.Task.WaitAsync(TimeSpan.FromSeconds(5));
        _clock.Advance(TimeSpan.FromSeconds(20));
        pi.Live.Emit(PiFixture.End);

        var outcome = await adoption.WaitAsync(TimeSpan.FromSeconds(5));
        Assert.Equal(CompactionOutcomeKind.Compacted, outcome.Kind);
        Assert.Equal(handle.CutIndex, outcome.ContextBoundaryOrdinal);
    }

    [Theory]
    [InlineData(-1)]
    [InlineData(1_728_000_000L)] // 20 days: valid for PiRpcConnection, but 4x (80 days) exceeds CancellationTokenSource limit
    [InlineData(long.MaxValue)]
    public async Task Pi_infinite_or_large_rpc_response_timeout_does_not_throw(long timeoutKind)
    {
        var timeout = timeoutKind switch
        {
            -1 => Timeout.InfiniteTimeSpan,
            long.MaxValue => TimeSpan.MaxValue,
            _ => TimeSpan.FromMilliseconds(timeoutKind)
        };
        // Keep PiRpcConnection's own timeout valid when testing TimeSpan.MaxValue on PiCompactionCoordinator.
        var adapterTimeout = timeout == TimeSpan.MaxValue ? TimeSpan.FromSeconds(30) : timeout;
        await using var pi = new PiFixture("success", _clock, rpcResponseTimeout: adapterTimeout);
        await pi.StartAsync();
        var coordinator = timeout == TimeSpan.MaxValue
            ? new PiCompactionCoordinator(pi.Adapter, pi.Owner, _clock,
                new PiProviderOptions { RpcResponseTimeout = timeout }, pi.ObservedTransport)
            : pi.Coordinator;
        var session = pi.Session;
        var handle = (await coordinator.PrepareAsync(session, Request, None)).Value;

        var outcome = await coordinator.AdoptAsync(session, handle, Intent(handle), None);

        Assert.Equal(CompactionOutcomeKind.Compacted, outcome.Kind);
        Assert.Equal(handle.CutIndex, outcome.ContextBoundaryOrdinal);
    }

    [Fact]
    public async Task Pi_without_the_observed_transport_exposes_no_prepared_compaction()
    {
        await using var observed = new PiFixture("success", _clock);
        await observed.StartAsync();
        Assert.NotNull(observed.Adapter.PreparedCompaction);
        Assert.Same(observed.Coordinator, observed.Coordinator.AsProvider().PreparedCompaction);

        await using var unobserved = new PiFixture("success", _clock, observed: false);
        await unobserved.StartAsync();
        Assert.NotNull(unobserved.Adapter.PreparedCompaction);
        // K01 must see no support (not a support that always fails CapabilityNotSupported and cools down).
        Assert.Null(unobserved.Coordinator.AsProvider().PreparedCompaction);
    }

    [Theory]
    [InlineData("epoch")]
    [InlineData("generation")]
    [InlineData("cursor")]
    [InlineData("digest")]
    public async Task Pi_source_changes_and_forged_copy_are_rejected_before_delivery(string change)
    {
        await using var pi = new PiFixture("success", _clock);
        await pi.StartAsync();
        var session = pi.Session;
        var handle = (await pi.Coordinator.PrepareAsync(session, Request, None)).Value;
        pi.Owner.Current = change switch
        {
            "epoch" => pi.Owner.Current with { Session = session with { OwnerEpoch = session.OwnerEpoch.Next() } },
            "generation" => pi.Owner.Current with { Session = session with { Generation = ProviderGeneration.Pi("1.5.0") } },
            "cursor" => pi.Owner.Current with { Cursor = 3 },
            _ => pi.Owner.Current
        };
        if (change == "digest") handle = handle with { CopyDigest = Sha256Digest.New() };
        var result = await pi.Coordinator.AdoptAsync(session, handle, Intent(handle), None);
        Assert.Equal(CompactionOutcomeKind.Failed, result.Kind);
        Assert.Empty(pi.Live.Commands);
        Assert.False(pi.Live.IsClosed);
    }

    [Theory]
    [InlineData("silent", true)]
    [InlineData("silent", false)]
    [InlineData("no-end", false)]
    public async Task Pi_cancellation_or_missing_ack_retires_helper_without_retry(string reply, bool cancel)
    {
        await using var pi = new PiFixture(reply, _clock);
        await pi.StartAsync();
        var session = pi.Session;
        var handle = (await pi.Coordinator.PrepareAsync(session, Request, None)).Value;
        using var cancellation = new CancellationTokenSource();
        var task = pi.Coordinator.AdoptAsync(session, handle, Intent(handle), cancellation.Token);
        await (reply == "no-end" ? pi.Live.Consuming : pi.Live.Delivered).Task.WaitAsync(TimeSpan.FromSeconds(5));
        if (cancel)
        {
            await cancellation.CancelAsync();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => task);
        }
        else
        {
            // Consuming signals the write, before the reader necessarily arms its end-frame timer.
            // Expire the already-armed overall adoption deadline, even on a busy test runner.
            _clock.Advance(TimeSpan.FromMinutes(2));
            if (reply == "no-end")
                // compact was sent: a missing compaction_end may hide a committed swap.
                await Assert.ThrowsAsync<CompactionOutcomeUncertainException>(() => task.WaitAsync(TimeSpan.FromSeconds(5)));
            else
                Assert.Equal(CompactionOutcomeKind.Failed, (await task.WaitAsync(TimeSpan.FromSeconds(5))).Kind);
        }
        Assert.Equal(PreparedCompactionValidity.NotReady,
            await pi.Adapter.PreparedCompaction!.CheckValidityAsync(handle, 2, session.OwnerEpoch, None));
        Assert.False(pi.Live.IsClosed);
        Assert.Equal(session, pi.Session);
        if (reply == "silent") Assert.Equal(["prompt"], pi.Live.Commands);
    }

    [Fact]
    public async Task Registration_binds_the_real_E03_backend_and_the_E08_transport()
    {
        var agent = new Agent();
        var services = new ServiceCollection()
            .AddSingleton<IApiKeyProvider>(new StaticApiKeyProvider("unused"))
            .AddNoeCompactionAdapters(_ => agent)
            .AddNoeProviders(new() { BaseAddress = new("https://example.invalid") })
            .AddNoePiProvider();
        await using var sp = services.BuildServiceProvider(new ServiceProviderOptions { ValidateOnBuild = true });
        Assert.IsType<CodeAltaSessionSpeculativeBackend>(sp.GetRequiredService<ISpeculativeCompactionBackend>());
        Assert.IsType<PiCompactionTransportFactory>(sp.GetRequiredService<IPiRpcTransportFactory>());
        var bridge = sp.GetRequiredService<DirectApiSpeculativeCompactionBridge>();
        Assert.Same(bridge, bridge.AsProvider().PreparedCompaction);
        Assert.Null(sp.GetRequiredService<PiCompactionCoordinator>().AsProvider().PreparedCompaction);
    }

    [Fact]
    public async Task Registration_after_AddNoePiProvider_still_wraps_the_E08_transport_once()
    {
        var services = new ServiceCollection()
            .AddNoePiProvider()
            .AddNoeCompactionAdapters()
            .AddNoeCompactionAdapters();
        Assert.Single(services, d => d.ServiceType == typeof(IPiRpcTransportFactory));
        await using var sp = services.BuildServiceProvider(new ServiceProviderOptions { ValidateOnBuild = true });
        var factory = Assert.IsType<PiCompactionTransportFactory>(sp.GetRequiredService<IPiRpcTransportFactory>());
        Assert.IsType<ProcessPiRpcTransportFactory>(factory.Inner);
        Assert.Same(factory, sp.GetRequiredService<IPiRpcTransportFactory>());
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Registration_wraps_a_custom_transport_factory_in_either_order(bool customFirst)
    {
        var custom = Substitute.For<IPiRpcTransportFactory>();
        var services = new ServiceCollection();
        if (customFirst) services.AddSingleton(custom).AddNoePiProvider().AddNoeCompactionAdapters();
        else services.AddNoeCompactionAdapters().AddNoePiProvider().AddSingleton(custom).AddNoeCompactionAdapters();
        await using var sp = services.BuildServiceProvider(new ServiceProviderOptions { ValidateOnBuild = true });
        var factory = Assert.IsType<PiCompactionTransportFactory>(sp.GetRequiredService<IPiRpcTransportFactory>());
        Assert.Same(custom, factory.Inner);
    }

    [Fact]
    public void Registration_is_idempotent_and_preserves_existing_clock_and_backend()
    {
        var services = new ServiceCollection();
        var backend = Substitute.For<ISpeculativeCompactionBackend>();
        services.AddSingleton<TimeProvider>(_clock).AddSingleton(backend);
        services.AddNoeCompactionAdapters(_ => null).AddNoeCompactionAdapters();
        using var sp = services.BuildServiceProvider(new ServiceProviderOptions { ValidateOnBuild = true });
        Assert.Same(_clock, sp.GetRequiredService<TimeProvider>());
        Assert.Same(backend, sp.GetRequiredService<ISpeculativeCompactionBackend>());
        Assert.Single(sp.GetServices<DirectApiSpeculativeCompactionBridge>());
        Assert.Single(sp.GetServices<CodexAsyncCompactionAdapter>());
        Assert.Single(sp.GetServices<PiCompactionCoordinator>());
    }
}
