using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Compaction.Claude;
using Noe.Git.Worktrees;
using Noe.Primitives;
using Noe.ReplayTests.Fixtures;
using static Noe.Compaction.Claude.ClaudeAdoptionState;
using static Noe.Compaction.Claude.ClaudeRecoveryDecision;

namespace Noe.ReplayTests.Claude;

public sealed class ClaudeCompactionBridgeTests
{
    private static readonly string Fixtures = Path.Combine(FixtureLoader.GetFixturesRoot(), "Claude");
    private static readonly JsonNode Expected = JsonNode.Parse(File.ReadAllText(Path.Combine(Fixtures, "expected.json")))!;
    private static readonly string Title = Expected["_meta"]!["compactionTitle"]!.GetValue<string>();
    private static Guid Id(JsonNode? n) => Guid.Parse(n!.GetValue<string>());
    private static Guid[] Ids(JsonNode? n) => n!.AsArray().Select(Id).ToArray();
    private static string Lines(IEnumerable<JsonNode?> rows) =>
        string.Concat(rows.Select(r => (r?.ToJsonString() ?? "null") + "\n"));
    private static JsonNode Parse(string line) => JsonNode.Parse(line)!;
    private static Task<bool> Exited(Guid _, CancellationToken token) => Task.FromResult(token.CanBeCanceled);

    private sealed class Replay : IDisposable
    {
        private readonly DirectoryInfo _root = Directory.CreateTempSubdirectory();
        public string Root => _root.FullName;
        public readonly JsonNode Spec;
        public readonly Guid Source, Copy;
        public readonly string Version;
        public readonly Dictionary<string, List<JsonNode>> Streams;
        public string SourcePath => Path.Combine(Root, $"{Source}.jsonl");
        public string CopyPath => Path.Combine(Root, $"{Copy}.jsonl");
        public readonly ThreadId Thread = ThreadId.New();
        public readonly OwnerEpoch Epoch = OwnerEpoch.New();
        public JsonClaudeAdoptionStore Store => new(Root);
        public Guid Cursor => Id(Streams["source"][^1]["uuid"]);
        public ClaudeCompactionBridge Bridge(Func<Guid>? generate = null, IClaudeAdoptionStore? store = null) =>
            new(Root, [Version], generate, store, Title);

        public Replay(string fixture = "valid_splice")
        {
            string name = fixture + ".jsonl";
            Spec = Expected[name]!;
            var lines = File.ReadAllLines(Path.Combine(Fixtures, name));
            var header = Parse(lines[0]);
            Assert.Equal(fixture, header["fixture"]!.GetValue<string>());
            Assert.Equal(Expected["_meta"]!["format"]!.GetValue<string>(), header["format"]!.GetValue<string>());
            Version = header["cliVersion"]!.GetValue<string>();
            Source = Id(header["sourceSessionId"]);
            Copy = Id(header["copySessionId"]);
            Streams = lines.Skip(1).Select(Parse).GroupBy(r => r["stream"]!.GetValue<string>())
                .ToDictionary(g => g.Key, g => g.Select(r => r["entry"]!).ToList());
        }

        public ClaudeFork Fork(string copy = "copy", string source = "source", int? count = null)
        {
            var rows = Streams[source];
            var prefix = count ?? Spec["prepare"]?["sourcePrefixEntries"]?.GetValue<int>() ?? rows.Count;
            File.WriteAllText(SourcePath, Lines(rows.Take(prefix)));
            var sequence = new Queue<Guid>(Streams[copy].TakeWhile(r => r["forkedFrom"] != null).Select(r => Id(r["uuid"])));
            var result = Bridge(sequence.Dequeue).Prepare(Version, Thread, Epoch, Source, Copy);
            Assert.Equal(FallbackReason.None, result.Reason);
            Assert.Empty(sequence);
            var fork = Assert.IsType<ClaudeFork>(result.Value);
            if (Spec["prepare"] != null)
                Assert.Equal(Id(Spec["prepare"]!["cutPoint"]), fork.CutPoint);
            File.WriteAllText(SourcePath, Lines(rows));
            return fork;
        }

        public ClaudeFork Ready(string copy = "copy", string source = "source", int? count = null)
        {
            var fork = Fork(copy, source, count);
            var entries = Streams[copy];
            var prefix = File.ReadAllLines(CopyPath);
            for (int i = 0; i < prefix.Length; i++)
            {
                if (copy == "copy_foreign_title" && entries[i]["type"]!.ToString() == "custom-title")
                    continue;
                Assert.True(JsonNode.DeepEquals(entries[i], Parse(prefix[i])));
            }
            // Materialize the actual F05 compacted copy, including its forked prefix.
            File.WriteAllText(CopyPath, Lines(entries));
            return fork;
        }

        public void Dispose() => _root.Delete(recursive: true);
    }

    private sealed class Pointers(Replay replay) : IClaudeSessionPointers
    {
        public string Current = replay.SourcePath;
        public bool Busy;
        public int Swaps;
        public Action? OnSwap { get; set; }
        public string? Read(ThreadId threadId, OwnerEpoch epoch) =>
            threadId == replay.Thread && epoch == replay.Epoch ? Current : null;
        public bool IsUnused(string path) => path != Current && !Busy;
        public bool TrySwap(ThreadId threadId, OwnerEpoch epoch, string expectedPath, string newPath)
        {
            Assert.Equal(expectedPath, Read(threadId, epoch));
            Assert.Equal(Spliced, replay.Store.Load(replay.Copy)!.State);
            Assert.True(File.Exists(expectedPath) && File.Exists(newPath));
            Swaps++;
            Current = newPath;
            OnSwap?.Invoke();
            return true;
        }
    }

    [Theory]
    [InlineData("valid_splice")]
    [InlineData("parallel_tools")]
    public async Task SplicesAllExpectedRowsIntoNewFile(string name)
    {
        using var r = new Replay(name);
        r.Ready();
        var spec = r.Spec;
        var apply = spec["apply"]!;
        var sequence = new Queue<Guid>(Ids(apply["newUuidSequence"]));
        var bridge = r.Bridge(sequence.Dequeue);
        var source = File.ReadAllText(r.SourcePath);
        var original = File.ReadAllText(r.CopyPath);
        if (spec["applyCutPointIfRecomputedOnFullSource"] is { } newest)
            Assert.Equal(Id(newest), bridge.FindCutPoint(r.Version, r.Source, source).Value);
        Assert.Equal(spec["copyIsUnusedCompaction"]!.GetValue<bool>(), bridge.Preview(r.Copy).IsSuccess);
        var stops = new List<Guid>();
        var result = await bridge.StageAsync(r.Copy, Id(apply["settledCursor"]), (id, token) =>
        {
            stops.Add(id);
            return Exited(id, token);
        });
        Assert.Equal("splice", apply["outcome"]!.ToString());
        Assert.Equal(FallbackReason.None, result.Reason);
        Assert.Equal(new[] { r.Copy, r.Source }, stops);
        Assert.Empty(sequence);
        var staged = result.Value!;
        var tail = staged.Tail;
        Assert.Equal(Ids(apply["tailSourceUuids"]), tail.TailSourceUuids);
        Assert.Equal(apply["size"]!.GetValue<int>(), tail.TailSourceUuids.Length);
        if (apply["activeChainTailUuids"] is { } active)
            Assert.Equal(Ids(active), tail.ActiveChainTailUuids);
        if (apply["copyHeadUuid"] is { } head)
            Assert.Equal(Id(head), tail.CopyHeadUuid);
        if (apply["retainedSourceUuids"] is { } retained)
            Assert.Equal(Ids(retained), tail.RetainedSourceUuids);
        Assert.Equal(staged.Intent, r.Store.Load(r.Copy));
        Assert.Equal(Spliced, staged.Intent.State);
        var output = File.ReadAllText(staged.Intent.SplicedPath);
        Assert.StartsWith(original, output, StringComparison.Ordinal);
        Assert.EndsWith("\n", output, StringComparison.Ordinal);
        var rendered = new JsonArray(output[original.Length..].TrimEnd('\n').Split('\n').Select(Parse).ToArray());
        Assert.True(JsonNode.DeepEquals(apply["renderedLines"], rendered), rendered.ToJsonString());
        Assert.Equal(source, File.ReadAllText(r.SourcePath));
        Assert.Equal(original, File.ReadAllText(r.CopyPath));
        Assert.Empty(Directory.GetFiles(r.Root, "*.tmp"));
        if (spec["copyIsUnusedCompactionWithInterruptedCut"] is { } unused)
        {
            using var orphan = new Replay(name);
            orphan.Ready();
            Assert.Equal(unused.GetValue<bool>(), orphan.Bridge().Recover(orphan.Copy, new Pointers(orphan)) == Scavenge);
        }
    }

    [Theory]
    [InlineData("parallel_tools")]
    [InlineData("open_tool_use_no_cut")]
    public void EveryPrefixHasTheExpectedCut(string name)
    {
        using var r = new Replay(name);
        var rows = r.Streams["source"];
        foreach (var (length, expected) in r.Spec["cutPointBySourcePrefixLength"]!.AsObject())
        {
            var result = r.Bridge().FindCutPoint(r.Version, r.Source, Lines(rows.Take(int.Parse(length))));
            Assert.Equal(expected == null ? FallbackReason.NoCut : FallbackReason.None, result.Reason);
            Assert.Equal(expected == null ? null : Id(expected), result.Value);
        }
    }

    [Fact]
    public void InterruptedToolNeverForksUntilAnswered()
    {
        using var r = new Replay("open_tool_use_no_cut");
        var rows = r.Streams["source"];
        File.WriteAllText(r.SourcePath, Lines(rows));
        var bridge = r.Bridge();
        var result = bridge.Prepare(r.Version, r.Thread, r.Epoch, r.Source, r.Copy);
        Assert.Equal("no-cut", r.Spec["prepare"]!["outcome"]!.ToString());
        Assert.Equal(FallbackReason.NoCut, result.Reason);
        Assert.Equal(r.Spec["prepare"]!["forkCalled"]!.GetValue<bool>(), File.Exists(r.CopyPath));
        Assert.Empty(bridge.RecordedForks());
        var control = r.Spec["variants"]![0]!;
        var answered = rows.TakeWhile(row => Id(row["uuid"]) != Id(control["replaceSourceUuidsFrom"]))
            .Concat(control["withEntries"]!.AsArray()).ToList();
        Assert.Equal(Ids(control["sourceEntriesAfterReplace"]), answered.Select(row => Id(row!["uuid"])));
        Assert.Equal(Id(control["cutPoint"]), bridge.FindCutPoint(r.Version, r.Source, Lines(answered)).Value);
    }

    [Fact]
    public async Task LivePreviewCannotAuthorizeATornSettledSourceOrAnUnknownCursor()
    {
        using var r = new Replay();
        r.Ready();
        var bridge = r.Bridge();
        var source = File.ReadAllText(r.SourcePath);
        foreach (var variant in r.Spec["variants"]!.AsArray().OfType<JsonObject>())
        {
            File.WriteAllText(r.SourcePath, source + variant["appendRawToSource"]?.GetValue<string>()
                + Lines(variant["appendSourceEntries"]?.AsArray() ?? []));
            if (variant["sourceLive"]?.GetValue<bool>() == true)
            {
                Assert.Equal(Ids(variant["tailSourceUuids"]), bridge.Preview(r.Copy).Value!.TailSourceUuids);
                continue;
            }
            var cursor = variant["settledCursor"] is { } unknown ? Id(unknown) : r.Cursor;
            var result = await bridge.StageAsync(r.Copy, cursor, Exited);
            Assert.Equal(variant["reason"]!.ToString(), Reason(result.Reason));
            Assert.Null(r.Store.Load(r.Copy));
        }
    }

    private static string Reason(FallbackReason reason) => reason switch
    {
        FallbackReason.None => "ok",
        FallbackReason.InvalidTranscript => "source-unparseable-or-no-chain",
        _ => JsonNamingPolicy.KebabCaseLower.ConvertName(reason.ToString())
    };

    [Fact]
    public async Task MissingAndDuplicateParallelResultsFailClosed()
    {
        using var r = new Replay("parallel_tools");
        r.Ready();
        foreach (var variant in r.Spec["variants"]!.AsArray().OfType<JsonObject>())
        {
            var rows = r.Streams["source"].ToList();
            if (variant["dropSourceUuids"] != null)
                rows.RemoveAll(row => Ids(variant["dropSourceUuids"]).Contains(Id(row["uuid"])));
            else
                rows.Insert(rows.FindIndex(row => Id(row["uuid"]) == Id(variant["insertBeforeSourceUuid"])), variant["insertEntry"]!);
            File.WriteAllText(r.SourcePath, Lines(rows));
            var result = await r.Bridge().StageAsync(r.Copy, r.Cursor, Exited);
            Assert.Equal(variant["reason"]!.ToString(), Reason(result.Reason));
            Assert.Null(result.Value);
        }
    }

    [Fact]
    public void ForkIncludesParallelSiblings()
    {
        using var r = new Replay("parallel_tools");
        File.WriteAllText(r.SourcePath, Lines(r.Streams["source"]));
        var result = r.Bridge().Prepare(r.Version, r.Thread, r.Epoch, r.Source, r.Copy);
        Assert.True(result.IsSuccess);
        var copied = File.ReadAllLines(r.CopyPath).Select(Parse).Where(row => row["forkedFrom"] != null);
        Assert.Equal(r.Streams["source"].Select(row => Id(row["uuid"])), copied.Select(row => Id(row["forkedFrom"]!["messageUuid"])));
    }

    [Fact]
    public void BackgroundTasksAreDetachedInTheInitialWriteWithoutChangingSidechains()
    {
        using var r = new Replay("background_task_detach");
        var detach = r.Spec["detach"]!;
        var stream = detach["input"]!.ToString();
        var fork = r.Fork(stream);
        var rows = r.Streams[stream];
        Assert.Contains("backgroundTaskId", File.ReadAllText(r.SourcePath));
        var result = r.Bridge().DetachBackgroundTasks(r.Version, Id(detach["sourceSessionId"]), r.Copy,
            fork.CutPoint, Lines(rows));
        Assert.True(result.IsSuccess);
        var before = Lines(rows).Split('\n');
        var after = result.Value!.Split('\n');
        var changed = Enumerable.Range(0, before.Length).Where(i => before[i] != after[i]).ToList();
        Assert.Equal(detach["changedEntryIndexes"]!.AsArray().Select(n => n!.GetValue<int>()), changed);
        var row = Parse(after[Assert.Single(changed)]);
        Assert.Equal(Id(detach["changedEntryUuid"]), Id(row["uuid"]));
        Assert.True(JsonNode.DeepEquals(detach["toolUseResultAfter"], row["toolUseResult"]));
        int side = rows.FindIndex(n => n["isSidechain"]?.GetValue<bool>() == true);
        Assert.Equal(Id(detach["untouchedSidechainUuid"]), Id(Parse(after[side])["uuid"]));
        Assert.Equal(before[side], after[side]);
        var written = File.ReadAllLines(fork.CopyPath);
        Assert.Equal(side, written.Length);
        for (int i = 0; i < written.Length; i++)
            Assert.True(JsonNode.DeepEquals(Parse(written[i]), Parse(after[i])));
        Assert.DoesNotContain("backgroundTaskId", File.ReadAllText(fork.CopyPath));
    }

    [Theory]
    [InlineData(false)]
    [InlineData(true)]
    public void CancelledCopyNeedsMatchingSystemNotificationForCleanup(bool removeNotification)
    {
        using var r = new Replay("background_task_detach");
        var cleanup = r.Spec["cleanup"]!;
        var stream = cleanup["input"]!.ToString();
        var expected = cleanup;
        if (removeNotification)
        {
            expected = r.Spec["variants"]![0]!;
            var drop = expected["dropStreamEntriesWhere"]!;
            r.Streams[drop["stream"]!.ToString()].RemoveAll(row => row["promptSource"]?.ToString() == drop["promptSource"]!.ToString());
        }
        r.Ready(stream);
        Assert.Equal(cleanup["isUnusedWithoutInterruptedCut"]!.GetValue<bool>(), r.Bridge().Preview(r.Copy).IsSuccess);
        var decision = r.Bridge().Recover(r.Copy, new Pointers(r));
        Assert.Equal(expected["isUnusedWithInterruptedCut"]!.GetValue<bool>(), decision == Scavenge);
        Assert.Equal(decision == Keep, File.Exists(r.CopyPath));
        Assert.True(File.Exists(r.SourcePath));
    }

    [Fact]
    public async Task OnlyUntouchedCopiesCanBeAdoptedOrDeleted()
    {
        foreach (var (stream, unused) in Expected["used_copy_reject.jsonl"]!["isUnusedClaudeCompaction"]!.AsObject())
        {
            using var r = new Replay("used_copy_reject");
            r.Ready(stream);
            var bridge = r.Bridge();
            Assert.Equal(unused!.GetValue<bool>(), bridge.Preview(r.Copy).IsSuccess);
            var outcome = r.Spec["apply"]![stream]!;
            var result = await bridge.StageAsync(r.Copy, r.Cursor, Exited);
            Assert.Equal(outcome["outcome"]!.ToString(), result.IsSuccess ? "splice" : "skip");
            Assert.Equal(outcome["reason"]!.ToString(), Reason(result.Reason));

            using var orphan = new Replay("used_copy_reject");
            orphan.Ready(stream);
            var decision = orphan.Bridge().Recover(orphan.Copy, new Pointers(orphan));
            Assert.Equal(r.Spec["cleanup"]![stream]!.ToString(), decision == Scavenge ? "delete" : "keep");
            Assert.Equal(decision == Keep, File.Exists(orphan.CopyPath));
        }
    }

    [Fact]
    public void AllUnknownSchemaCasesRequireNativeCompaction()
    {
        using var r = new Replay("unknown_schema_fail_closed");
        foreach (var (name, spec) in r.Spec["cases"]!.AsObject())
        {
            File.WriteAllText(r.SourcePath, Lines(r.Streams[spec!["stream"]!.ToString()]));
            var result = r.Bridge().Prepare(r.Version, r.Thread, r.Epoch, r.Source, r.Copy);
            Assert.Equal("fallback_native_compact", spec["noeOutcome"]!.ToString());
            Assert.Equal(name == "unlisted_cli_version" ? FallbackReason.UnverifiedCliVersion :
                FallbackReason.InvalidTranscript, result.Reason);
            Assert.Null(result.Value);
            Assert.False(File.Exists(r.CopyPath));
        }
    }

    [Fact]
    public async Task UnknownTailCasesRejectForeignSessionsAndUnplaceableBranches()
    {
        foreach (var (_, spec) in Expected["unknown_schema_fail_closed.jsonl"]!["tailCases"]!.AsObject())
        {
            using var r = new Replay("unknown_schema_fail_closed");
            var source = spec!["source"]!.ToString();
            var fork = r.Ready(spec["copy"]!.ToString(), source, 2);
            Assert.Equal(Id(spec["cutPoint"]), fork.CutPoint);
            var result = await r.Bridge().StageAsync(r.Copy, Id(r.Streams[source][^1]["uuid"]), Exited);
            Assert.Equal(spec["reason"]!.ToString(), Reason(result.Reason));
            Assert.Null(result.Value);
        }
    }

    [Fact]
    public async Task EveryRecoveryDecisionUsesPersistedFilesAndTheActualPointer()
    {
        var cases = Expected["_recovery"]!["cases"]!.AsArray();
        Assert.Equal(8, cases.Count);
        foreach (var row in cases.OfType<JsonObject>())
        {
            using var r = new Replay();
            r.Ready();
            var pointers = new Pointers(r);
            var adopting = row["intent"]!.ToString() == "adopting";
            ClaudeAdoptionIntent? intent = null;
            if (adopting)
            {
                var staged = await r.Bridge().StageAsync(r.Copy, r.Cursor, Exited);
                Assert.Equal(FallbackReason.None, staged.Reason);
                intent = r.Store.Load(r.Copy)!;
                Assert.Equal(Spliced, intent.State);
                Assert.Equal(r.Cursor, intent.SettledCursor);
                pointers.Current = row["pointer"]!.ToString() switch
                {
                    "source" => r.SourcePath,
                    "copy" => intent.SplicedPath,
                    _ => Path.Combine(r.Root, "elsewhere.jsonl")
                };
                if (row["sourceDigestMatches"]?.GetValue<bool>() == false)
                    File.AppendAllText(r.SourcePath, "source changed\n");
                if (row["copyDigestMatches"]?.GetValue<bool>() == false)
                    File.AppendAllText(intent.SplicedPath, "copy changed\n");
            }
            else if (row["orphanCopy"]!.ToString().Contains("no ledger row", StringComparison.Ordinal))
                File.Delete(Assert.Single(Directory.GetFiles(r.Root, "*.fork.json")));

            var before = File.ReadAllBytes(r.SourcePath);
            var decision = r.Bridge().Recover(r.Copy, pointers);
            Assert.Equal(row["decision"]!.ToString(), JsonNamingPolicy.SnakeCaseLower.ConvertName(decision.ToString()));
            Assert.Equal(before, File.ReadAllBytes(r.SourcePath));
            Assert.Equal(decision == RollForward ? 1 : 0, pointers.Swaps);
            switch (decision)
            {
                case RollForward or MarkAdopted:
                    Assert.Equal(Completed, r.Store.Load(r.Copy)!.State);
                    Assert.Equal(intent!.SplicedPath, pointers.Current);
                    Assert.Equal(MarkAdopted, r.Bridge().Recover(r.Copy, pointers));
                    break;
                case RollBackAndScavengeCopy or RollBackAndScavengeCopyIfUnused:
                    Assert.Equal(Aborted, r.Store.Load(r.Copy)!.State);
                    Assert.Equal(r.SourcePath, pointers.Current);
                    Assert.Equal(decision == RollBackAndScavengeCopyIfUnused, File.Exists(intent!.SplicedPath));
                    break;
                case NeedsYouBlockNativeCompact:
                    Assert.Equal(Spliced, r.Store.Load(r.Copy)!.State);
                    Assert.True(File.Exists(intent!.SplicedPath));
                    break;
                default:
                    Assert.Equal(decision == Keep, File.Exists(r.CopyPath));
                    break;
            }
        }
    }

    [Fact]
    public void ScavengingRequiresIdleOwnedFilesAndRejectsSymlinkEscapes()
    {
        using var r = new Replay();
        using var outside = new Replay();
        r.Ready();
        var bridge = r.Bridge();
        Assert.Equal(r.Copy, Assert.Single(bridge.RecordedForks()));
        var pointers = new Pointers(r) { Busy = true };
        Assert.Equal(Keep, bridge.Recover(r.Copy, pointers));
        Assert.True(File.Exists(r.CopyPath));
        pointers.Busy = false;
        File.Move(r.CopyPath, outside.CopyPath);
        File.CreateSymbolicLink(r.CopyPath, outside.CopyPath);
        Assert.Equal(NeedsYouBlockNativeCompact, bridge.Recover(r.Copy, pointers));
        Assert.True(File.Exists(outside.CopyPath));
        Assert.NotNull(new FileInfo(r.CopyPath).LinkTarget);
        Assert.True(File.Exists(r.SourcePath));
    }

    [Fact]
    public void EmptyAndUnlistedVersionsFailBeforeAnyForkAndAnyRowCanInvalidateTheVersion()
    {
        using var r = new Replay();
        var rows = r.Streams["source"];
        var closed = new ClaudeCompactionBridge(r.Root);
        Assert.Equal(FallbackReason.UnverifiedCliVersion, closed.Prepare(r.Version, r.Thread, r.Epoch, r.Source).Reason);
        Assert.Equal(FallbackReason.UnverifiedCliVersion, r.Bridge().Prepare(r.Version + ".0", r.Thread, r.Epoch, r.Source).Reason);
        Assert.Empty(Directory.GetFiles(r.Root));
        Assert.True(r.Bridge().FindCutPoint(r.Version, r.Source, Lines(rows)).IsSuccess);
        rows[1]["version"] = "999.9.9";
        Assert.Equal(FallbackReason.UnverifiedCliVersion, r.Bridge().FindCutPoint(r.Version, r.Source, Lines(rows)).Reason);
    }

    [Fact]
    public void InvalidJsonLinesDuplicateIdsAndMissingFieldsFailEvenBeforeASafeCut()
    {
        using var r = new Replay();
        var rows = r.Streams["source"];
        var source = Lines(rows);
        var bridge = r.Bridge();
        foreach (var invalid in new[] { "[]\n", "null\n", "true\n", "{\"type\":\"user\"", rows[0]!.ToJsonString() + "\n" })
            Assert.Equal(FallbackReason.InvalidTranscript, bridge.FindCutPoint(r.Version, r.Source, source + invalid).Reason);
        foreach (var key in new[] { "uuid", "parentUuid", "type", "message", "sessionId", "version", "timestamp" })
        {
            var first = rows[0].DeepClone().AsObject();
            first.Remove(key);
            Assert.Equal(FallbackReason.InvalidTranscript,
                bridge.FindCutPoint(r.Version, r.Source, Lines(rows.Skip(1).Prepend(first))).Reason);
        }
        var duplicate = source.Insert(1, "\"type\":\"user\",");
        Assert.Equal(FallbackReason.InvalidTranscript, bridge.FindCutPoint(r.Version, r.Source, duplicate).Reason);
        rows[1]["message"]!["content"]![0]!.AsObject().Remove("id");
        Assert.Equal(FallbackReason.InvalidTranscript, bridge.FindCutPoint(r.Version, r.Source, Lines(rows)).Reason);
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task NoStageIfEitherWriterFailsToExit(bool copyWriter)
    {
        using var r = new Replay();
        r.Ready();
        var result = await r.Bridge().StageAsync(r.Copy, r.Cursor, (session, _) =>
            Task.FromResult(session != (copyWriter ? r.Copy : r.Source)));
        Assert.Equal(FallbackReason.WriterNotExited, result.Reason);
        Assert.Null(r.Store.Load(r.Copy));
        Assert.Empty(Directory.GetFiles(r.Root, "*.spliced.jsonl"));
    }

    [Fact]
    public async Task ParallelSiblingIsAlsoAValidSettledCursor()
    {
        using var r = new Replay("parallel_tools");
        r.Ready();
        var plan = r.Spec["apply"]!;
        var sibling = Ids(plan["tailSourceUuids"]).Except(Ids(plan["activeChainTailUuids"])).First();
        var result = await r.Bridge().StageAsync(r.Copy, sibling, Exited);
        Assert.Equal(FallbackReason.None, result.Reason);
        Assert.Equal(sibling, result.Value!.Intent.SettledCursor);
    }

    private sealed class ObservedSync(Action<string> beforeSync) : DirectorySync
    {
        public override void SyncDirectory(string directory)
        {
            beforeSync(directory);
            base.SyncDirectory(directory);
        }
    }

    [Fact]
    public async Task VisibleSpliceAndIntentRequireDirectorySyncBeforePointerSwap()
    {
        using var r = new Replay();
        r.Ready();
        var events = new List<string>();
        var pointers = new Pointers(r) { OnSwap = () => events.Add("swap") };
        bool fail = true;
        var sync = new ObservedSync(directory =>
        {
            Assert.Equal(r.Root, directory);
            var intent = Assert.IsType<ClaudeAdoptionIntent>(r.Store.Load(r.Copy));
            events.Add($"{intent.State}/{File.Exists(intent.SplicedPath)}");
            if (fail && intent.State == Spliced) throw new IOException("Intent rename not durable");
        });
        var bridge = new ClaudeCompactionBridge(r.Root, [r.Version], title: Title, sync: sync);
        Assert.Equal(FallbackReason.StorageFailure, (await bridge.StageAsync(r.Copy, r.Cursor, Exited)).Reason);
        Assert.Equal(["Prepared/False", "Prepared/True", "Spliced/True"], events);
        Assert.Equal(NeedsYouBlockNativeCompact, bridge.Recover(r.Copy, pointers));
        Assert.Equal(0, pointers.Swaps);
        fail = false;
        events.Clear();
        Assert.Equal(RollForward, bridge.Recover(r.Copy, pointers));
        Assert.Equal(["Spliced/True", "swap", "PointerSwapped/True", "Completed/True"], events);
    }

    [Fact]
    public async Task VisibleCompletedIntentRequiresDirectorySyncBeforeMarkAdopted()
    {
        using var r = new Replay();
        r.Ready();
        var pointers = new Pointers(r);
        int attempts = 0;
        bool fail = true;
        var sync = new ObservedSync(directory =>
        {
            Assert.Equal(r.Root, directory);
            if (r.Store.Load(r.Copy)?.State != Completed) return;
            attempts++;
            if (fail) throw new IOException("Completed rename not durable");
        });
        var bridge = new ClaudeCompactionBridge(r.Root, [r.Version], title: Title, sync: sync);
        Assert.True((await bridge.StageAsync(r.Copy, r.Cursor, Exited)).IsSuccess);
        Assert.Equal(NeedsYouBlockNativeCompact, bridge.Recover(r.Copy, pointers));
        Assert.Equal(Completed, r.Store.Load(r.Copy)!.State);
        Assert.Equal(NeedsYouBlockNativeCompact, bridge.Recover(r.Copy, pointers));
        fail = false;
        Assert.Equal(MarkAdopted, bridge.Recover(r.Copy, pointers));
        Assert.Equal(3, attempts);
        Assert.Equal(1, pointers.Swaps);
    }

    private sealed class Intercept(IClaudeAdoptionStore store, Action<ClaudeAdoptionIntent> beforeSave) : IClaudeAdoptionStore
    {
        public ClaudeAdoptionIntent? Load(Guid id) => store.Load(id);
        public void Save(ClaudeAdoptionIntent intent)
        {
            beforeSave(intent);
            store.Save(intent);
        }
    }

    [Fact]
    public async Task CopyChangingJustBeforePublishDoesNotLeaveATornFile()
    {
        using var r = new Replay();
        r.Ready();
        var source = File.ReadAllBytes(r.SourcePath);
        var copy = File.ReadAllText(r.CopyPath);
        var store = new Intercept(r.Store, intent =>
        {
            Assert.Equal(Prepared, intent.State);
            File.AppendAllText(r.CopyPath, "unexpected edit\n");
        });
        var result = await r.Bridge(store: store).StageAsync(r.Copy, r.Cursor, Exited);
        Assert.Equal(FallbackReason.FileChanged, result.Reason);
        Assert.Equal(source, File.ReadAllBytes(r.SourcePath));
        Assert.Equal(copy + "unexpected edit\n", File.ReadAllText(r.CopyPath));
        Assert.False(File.Exists(r.Store.Load(r.Copy)!.SplicedPath));
        Assert.Empty(Directory.GetFiles(r.Root, "*.tmp"));
        Assert.Equal(RollBackAndScavengeCopyIfUnused, r.Bridge().Recover(r.Copy, new Pointers(r)));
        Assert.True(File.Exists(r.CopyPath));
    }

    [Fact]
    public void SourceChangedDuringForkIsNeverPublished()
    {
        using var r = new Replay();
        string source = Lines(r.Streams["source"]);
        File.WriteAllText(r.SourcePath, source);
        var changed = source.Replace("parser", "syntax", StringComparison.Ordinal);
        var bridge = r.Bridge(() =>
        {
            File.WriteAllText(r.SourcePath, changed);
            return Guid.NewGuid();
        });
        Assert.Equal(FallbackReason.FileChanged, bridge.Prepare(r.Version, r.Thread, r.Epoch, r.Source, r.Copy).Reason);
        Assert.Equal(changed, File.ReadAllText(r.SourcePath));
        Assert.False(File.Exists(r.CopyPath));
        Assert.Empty(Directory.GetFiles(r.Root, "*.tmp"));
    }

    [Theory]
    [InlineData(Spliced, Prepared)]
    [InlineData(PointerSwapped, Spliced)]
    [InlineData(Completed, PointerSwapped)]
    public async Task CrashesAtEachDurableTransitionResumeWithoutASecondSwap(
        ClaudeAdoptionState failOn, ClaudeAdoptionState lastDurable)
    {
        using var r = new Replay();
        r.Ready();
        var source = File.ReadAllBytes(r.SourcePath);
        var original = File.ReadAllBytes(r.CopyPath);
        var bridge = r.Bridge(store: new Intercept(r.Store, intent =>
        {
            if (intent.State == failOn)
                throw new IOException("Injected failure saving adoption state");
        }));
        var pointers = new Pointers(r);
        var result = await bridge.StageAsync(r.Copy, r.Cursor, Exited);
        if (failOn == Spliced)
            Assert.Equal(FallbackReason.StorageFailure, result.Reason);
        else
        {
            Assert.True(result.IsSuccess);
            Assert.Equal(NeedsYouBlockNativeCompact, bridge.Recover(r.Copy, pointers));
        }
        Assert.Equal(lastDurable, r.Store.Load(r.Copy)!.State);
        Assert.Equal(source, File.ReadAllBytes(r.SourcePath));
        Assert.Equal(original, File.ReadAllBytes(r.CopyPath));
        Assert.Equal(failOn == Spliced ? RollForward : MarkAdopted, r.Bridge().Recover(r.Copy, pointers));
        Assert.Equal(1, pointers.Swaps);
        Assert.Equal(Completed, r.Store.Load(r.Copy)!.State);
        Assert.Equal(source, File.ReadAllBytes(r.SourcePath));
    }

    [Fact]
    public async Task FailureAfterDurableSwapCannotScavengeAnActiveTranscript()
    {
        using var r = new Replay();
        r.Ready();
        var result = await r.Bridge().StageAsync(r.Copy, r.Cursor, Exited);
        var pointers = new Pointers(r) { OnSwap = () => throw new IOException("Lost acknowledgement") };
        Assert.Equal(NeedsYouBlockNativeCompact, r.Bridge().Recover(r.Copy, pointers));
        Assert.Equal(Spliced, r.Store.Load(r.Copy)!.State);
        Assert.Equal(result.Value!.Intent.SplicedPath, pointers.Current);
        Assert.Equal(MarkAdopted, r.Bridge().Recover(r.Copy, pointers));
        Assert.True(File.Exists(pointers.Current));
        Assert.True(File.Exists(r.SourcePath));
    }

    [Fact]
    public async Task CompletedRecoveryAllowsNewTurnsButRequiresTheCommittedPrefix()
    {
        using var r = new Replay();
        r.Ready();
        var staged = (await r.Bridge().StageAsync(r.Copy, r.Cursor, Exited)).Value!;
        var pointers = new Pointers(r);
        Assert.Equal(RollForward, r.Bridge().Recover(r.Copy, pointers));
        var path = staged.Intent.SplicedPath;
        var bytes = File.ReadAllBytes(path);
        File.AppendAllText(path, "{}\n");
        Assert.Equal(MarkAdopted, r.Bridge().Recover(r.Copy, pointers));
        File.WriteAllBytes(path, bytes[..^1]);
        Assert.Equal(NeedsYouBlockNativeCompact, r.Bridge().Recover(r.Copy, pointers));
        bytes[0] ^= 1;
        File.WriteAllBytes(path, bytes);
        Assert.Equal(NeedsYouBlockNativeCompact, r.Bridge().Recover(r.Copy, pointers));
        File.Delete(path);
        Assert.Equal(NeedsYouBlockNativeCompact, r.Bridge().Recover(r.Copy, pointers));
        Assert.Equal(1, pointers.Swaps);
    }

    [Fact]
    public async Task NextForkStartsAtTheAdoptedTail()
    {
        using var r = new Replay();
        r.Ready();
        var staged = (await r.Bridge().StageAsync(r.Copy, r.Cursor, Exited)).Value!;
        var pointers = new Pointers(r);
        Assert.Equal(RollForward, r.Bridge().Recover(r.Copy, pointers));
        var last = File.ReadAllLines(staged.Intent.SplicedPath).Select(Parse).Last(row => row["uuid"] != null);
        var next = r.Bridge().Prepare(r.Version, r.Thread, r.Epoch, r.Copy);
        Assert.Equal(FallbackReason.None, next.Reason);
        Assert.Equal(pointers.Current, next.Value!.SourcePath);
        Assert.Equal(Id(last["uuid"]), next.Value.CutPoint);
        Assert.Equal(r.Cursor, Id(last["forkedFrom"]!["messageUuid"]));
    }

    [Fact]
    public void CleanupRejectsTraversalEvenWhenItResolvesToTheSameFile()
    {
        using var r = new Replay();
        r.Ready();
        var ledger = Assert.Single(Directory.GetFiles(r.Root, "*.fork.json"));
        var row = Parse(File.ReadAllText(ledger));
        row["copyPath"] = Path.Combine(r.Root, "nested", "..", Path.GetFileName(r.CopyPath));
        File.WriteAllText(ledger, row.ToJsonString());
        Assert.Equal(NeedsYouBlockNativeCompact, r.Bridge().Recover(r.Copy, new Pointers(r)));
        Assert.True(File.Exists(r.SourcePath));
        Assert.True(File.Exists(r.CopyPath));
    }

    [Fact]
    public void OnlyAbandonedTempsBelongingToTheRecordedForkAreRemoved()
    {
        using var r = new Replay();
        r.Ready();
        var abandoned = r.CopyPath + ".noe.tmp";
        var unrelated = r.SourcePath + ".noe.tmp";
        File.WriteAllText(abandoned, "partial");
        File.WriteAllText(unrelated, "keep");
        Assert.Equal(Scavenge, r.Bridge().Recover(r.Copy, new Pointers(r)));
        Assert.False(File.Exists(abandoned));
        Assert.Equal("keep", File.ReadAllText(unrelated));
        Assert.True(File.Exists(r.SourcePath));
    }

    [Fact]
    public async Task AChangedForkPrefixCannotPassAsAnUnusedCopy()
    {
        using var r = new Replay();
        r.Ready();
        var entries = r.Streams["copy"];
        entries[0]["message"]!["content"] = "Someone else's work";
        File.WriteAllText(r.CopyPath, Lines(entries));
        var result = await r.Bridge().StageAsync(r.Copy, r.Cursor, Exited);
        Assert.Equal(FallbackReason.NotAnUnusedCompaction, result.Reason);
        Assert.Equal(Keep, r.Bridge().Recover(r.Copy, new Pointers(r)));
        Assert.True(File.Exists(r.CopyPath));
    }

    [Fact]
    public async Task CursorLinksOutsideTheTailAreDroppedAndUnknownPreservationBoundsStayConservative()
    {
        using var r = new Replay();
        r.Ready();
        var source = r.Streams["source"];
        source[6]["logicalParentUuid"] = source[3]["uuid"]!.ToString();
        source[6]["sourceToolAssistantUUID"] = source[1]["uuid"]!.ToString();
        File.WriteAllText(r.SourcePath, Lines(source));
        var copy = r.Streams["copy"];
        var boundary = copy.Single(row => row["subtype"] != null);
        boundary["compactMetadata"]!["preservedSegment"] = new JsonObject();
        File.WriteAllText(r.CopyPath, Lines(copy));
        var result = await r.Bridge().StageAsync(r.Copy, r.Cursor, Exited);
        Assert.Equal(FallbackReason.None, result.Reason);
        Assert.Null(result.Value!.Tail.RetainedSourceUuids);
        var rendered = File.ReadAllLines(result.Value.Intent.SplicedPath).Select(Parse).Skip(copy.Count).ToList();
        Assert.False(rendered[2].AsObject().ContainsKey("sourceToolAssistantUUID"));
        Assert.False(rendered[2].AsObject().ContainsKey("logicalParentUuid"));
    }

    [Fact]
    public async Task InvalidUtf8InTranscriptIsRejectedWithInvalidTranscript()
    {
        using var r = new Replay();
        var validBytes = System.Text.Encoding.UTF8.GetBytes(Lines(r.Streams["source"]));
        // Replace first ASCII letter inside the first message text with invalid UTF-8 byte 0xFF.
        var badBytes = (byte[])validBytes.Clone();
        var marker = "\"content\":\""u8;
        var idx = badBytes.AsSpan().IndexOf(marker);
        Assert.True(idx >= 0);
        badBytes[idx + marker.Length] = 0xFF;

        File.WriteAllBytes(r.SourcePath, badBytes);
        var prepared = r.Bridge().Prepare(r.Version, r.Thread, r.Epoch, r.Source, r.Copy);
        Assert.False(prepared.IsSuccess);
        Assert.Equal(FallbackReason.InvalidTranscript, prepared.Reason);
        Assert.False(File.Exists(r.CopyPath));

        // Also reject invalid UTF-8 appended after fork during StageAsync live read.
        using var r2 = new Replay();
        r2.Ready();
        var origSource = File.ReadAllBytes(r2.SourcePath);
        byte[] appended = [.. origSource, .. "{\"invalid\":\""u8, 0xFF, .. "\"}\n"u8];
        File.WriteAllBytes(r2.SourcePath, appended);
        var staged = await r2.Bridge().StageAsync(r2.Copy, r2.Cursor, Exited);
        Assert.False(staged.IsSuccess);
        Assert.Equal(FallbackReason.InvalidTranscript, staged.Reason);

        // Live Preview tolerates an unfinished trailing JSON object cut mid-multi-byte UTF-8 char,
        // while settled StageAsync rejects it with InvalidTranscript if it remains after exit.
        using var r3 = new Replay();
        r3.Ready();
        var orig3 = File.ReadAllBytes(r3.SourcePath);
        byte[] truncatedEmoji = [.. orig3, .. "{\"type\":\"assistant\",\"message\":{\"content\":\"hi "u8, 0xF0, 0x9F, 0x98];
        File.WriteAllBytes(r3.SourcePath, truncatedEmoji);
        var preview = r3.Bridge().Preview(r3.Copy);
        Assert.True(preview.IsSuccess, $"Expected live preview to skip truncated UTF-8 tail, got {preview.Reason}.");
        var settled = await r3.Bridge().StageAsync(r3.Copy, r3.Cursor, Exited);
        Assert.False(settled.IsSuccess);
        Assert.Equal(FallbackReason.InvalidTranscript, settled.Reason);
    }
}
