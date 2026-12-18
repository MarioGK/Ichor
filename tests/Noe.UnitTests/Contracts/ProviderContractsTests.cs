using System.Text.Json;
using System.Text.Json.Nodes;
using Noe.Abstractions.Providers;
using Noe.Contracts.Providers;
using Noe.Primitives;
using Noe.Primitives.Serialization;

namespace Noe.UnitTests.Contracts;

public sealed class ProviderContractsTests
{
    private static readonly DateTimeOffset At = new(2026, 12, 18, 10, 30, 0, TimeSpan.Zero);
    private static readonly ProviderInstanceId Instance = new("opencode-main");
    private static readonly ThreadId Thread = new("thread-1");
    private static readonly RunId Run = new("run-1");
    private static readonly OwnerEpoch Epoch = new(7);
    private static readonly Sha256Digest DigestA = Sha256Digest.Compute("a");
    private static readonly Sha256Digest DigestB = Sha256Digest.Compute("b");
    private static readonly ModelProfileRef Profile = new("flash-default", 3);

    private static T RoundTrip<T>(T value)
    {
        string json = JsonSerializer.Serialize(value, NoeJsonConventions.Options);
        T? back = JsonSerializer.Deserialize<T>(json, NoeJsonConventions.Options);
        Assert.NotNull(back);
        Assert.Equal(json, JsonSerializer.Serialize(back, NoeJsonConventions.Options));
        return back;
    }

    private static (string Discriminator, ProviderEvent Event)[] Events() =>
    [
        ("textDelta", new ProviderEvent.TextDelta("héllo", "m1") { InstanceId = Instance, ThreadId = Thread, OwnerEpoch = Epoch, RunId = Run, Sequence = 42, OccurredAt = At }),
        ("reasoningDelta", new ProviderEvent.ReasoningDelta("think") { InstanceId = Instance, ThreadId = Thread, OwnerEpoch = Epoch, RunId = Run, Sequence = 42, OccurredAt = At }),
        ("toolCallStarted", new ProviderEvent.ToolCallStarted("t1", "bash", """{"cmd":"ls"}""", null) { InstanceId = Instance, ThreadId = Thread, OwnerEpoch = Epoch, RunId = Run, Sequence = 42, OccurredAt = At }),
        ("toolCallCompleted", new ProviderEvent.ToolCallCompleted("t1", ToolCallOutcome.Denied, "policy") { InstanceId = Instance, ThreadId = Thread, OwnerEpoch = Epoch, RunId = Run, Sequence = 42, OccurredAt = At }),
        ("usageUpdated", new ProviderEvent.UsageUpdated(new TokenUsage(10, 5, 100, 20, 3, 0.0125m), 1_000, 200_000) { InstanceId = Instance, ThreadId = Thread, OwnerEpoch = Epoch, RunId = Run, Sequence = 42, OccurredAt = At }),
        ("compactionTriggered", new ProviderEvent.CompactionTriggered(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, 130_000) { InstanceId = Instance, ThreadId = Thread, OwnerEpoch = Epoch, RunId = Run, Sequence = 42, OccurredAt = At }),
        ("turnCompleted", new ProviderEvent.TurnCompleted(new TokenUsage(1, 2, 3, 4, 5, 1.5m), TurnStopReason.EndTurn) { InstanceId = Instance, ThreadId = Thread, OwnerEpoch = Epoch, RunId = Run, Sequence = 42, OccurredAt = At }),
        ("turnFailed", new ProviderEvent.TurnFailed(ProviderFailureKind.StreamStalled, "no event within stallTimeout", true) { InstanceId = Instance, ThreadId = Thread, OwnerEpoch = Epoch, RunId = Run, Sequence = 42, OccurredAt = At }),
        ("subagentSpawned", new ProviderEvent.SubagentSpawned(new ProviderThreadId("child-ses"), new ThreadId("child"), "qa") { InstanceId = Instance, ThreadId = Thread, OwnerEpoch = Epoch, RunId = Run, Sequence = 42, OccurredAt = At }),
        ("heartbeat", new ProviderEvent.Heartbeat { InstanceId = Instance, ThreadId = Thread, OwnerEpoch = Epoch, RunId = Run, Sequence = 42, OccurredAt = At }),
        ("rawDiagnostic", new ProviderEvent.RawDiagnostic("sse", "event: ping") { InstanceId = Instance, ThreadId = Thread, OwnerEpoch = Epoch, RunId = Run, Sequence = 42, OccurredAt = At }),
    ];

    [Fact]
    public void ProviderEventVariantsRoundTripWithDiscriminatorAndOwnerFence()
    {
        foreach (var (discriminator, providerEvent) in Events())
            AssertEventRoundTrip(discriminator, providerEvent);
    }

    private static void AssertEventRoundTrip(string discriminator, ProviderEvent providerEvent)
    {
        string json = JsonSerializer.Serialize(providerEvent, NoeJsonConventions.Options);
        var node = JsonNode.Parse(json)!.AsObject();
        Assert.Equal(discriminator, node["event"]!.GetValue<string>());
        Assert.Equal(7, node["ownerEpoch"]!.GetValue<long>());
        Assert.Equal("thread-1", node["threadId"]!.GetValue<string>());
        Assert.Equal(42, node["sequence"]!.GetValue<long>());

        var back = JsonSerializer.Deserialize<ProviderEvent>(json, NoeJsonConventions.Options);
        Assert.Equal(providerEvent, back);
        Assert.Equal(providerEvent.GetType(), back!.GetType());
        Assert.True(back.IsOwnedBy(Thread, Epoch));
        Assert.False(back.IsOwnedBy(Thread, Epoch.Next()));
    }

    [Fact]
    public void ProviderEventCoversEveryDeclaredVariantAndRejectsMissingFenceOrUnknownType()
    {
        var variants = typeof(ProviderEvent).GetNestedTypes().Where(t => t.IsSubclassOf(typeof(ProviderEvent))).ToHashSet();
        Assert.Equal(11, variants.Count);
        Assert.Equal(variants, Events().Select(row => row.Event.GetType()).ToHashSet());

        const string missingEpoch = """{"event":"heartbeat","instanceId":"i","threadId":"t","runId":"r","sequence":1,"occurredAt":"2026-12-18T10:30:00+00:00"}""";
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<ProviderEvent>(missingEpoch, NoeJsonConventions.Options));
        const string unknown = """{"event":"mystery","instanceId":"i","threadId":"t","ownerEpoch":1,"runId":"r","sequence":1,"occurredAt":"2026-12-18T10:30:00+00:00"}""";
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<ProviderEvent>(unknown, NoeJsonConventions.Options));
    }

    [Fact]
    public void SevenParityGenerationsKeepOpenCodeV1AndV2Distinct()
    {
        Assert.Equal(7, ProviderGeneration.ParityEntries.Count);
        Assert.Equal(6, Enum.GetValues<ProviderKind>().Length);
        Assert.Equal(6, ProviderGeneration.ParityEntries.Select(ProviderGeneration.KindOf).Distinct().Count());

        var v1 = ProviderGeneration.OpenCodeV1("1.4.0");
        var v2 = ProviderGeneration.OpenCodeV2("1.4.0");
        Assert.Equal(ProviderKind.OpenCode, v1.Kind);
        Assert.Equal(v1.Kind, v2.Kind);
        Assert.Equal(v1.Protocol, v2.Protocol);
        Assert.NotEqual(v1, v2);
        Assert.NotEqual(v1.Key, v2.Key);
        Assert.Equal("openCodeV2/1.4.0", v2.Key);

        var back = RoundTrip(v2);
        Assert.Equal(v2, back);
        Assert.Equal(HarnessParity.OpenCodeV2, back.Parity);
        Assert.Contains("\"parity\":\"openCodeV2\"", JsonSerializer.Serialize(v2, NoeJsonConventions.Options), StringComparison.Ordinal);

        ProviderGeneration[] all =
        [
            ProviderGeneration.DirectApi("2026-12"), v1, v2, ProviderGeneration.Codex("0.98.0"),
            ProviderGeneration.ClaudeCode("2.1.3"), ProviderGeneration.Antigravity("1.5.0"), ProviderGeneration.Pi("0.9.1")
        ];
        Assert.Equal(ProviderGeneration.ParityEntries, all.Select(g => g.Parity));

        Assert.Throws<ArgumentException>(() => new ProviderGeneration(ProviderKind.Codex, HarnessParity.OpenCodeV2, "http-sse", "2.0.0"));
        const string forged = """{"kind":"pi","parity":"openCodeV1","protocol":"http-sse","version":"1.0.0"}""";
        Assert.Throws<ArgumentException>(() => JsonSerializer.Deserialize<ProviderGeneration>(forged, NoeJsonConventions.Options));
    }

    [Theory]
    [InlineData("2.3.1", true)]
    [InlineData("v2.4", true)]
    [InlineData("2.3.1-beta.2", true)]
    [InlineData("2.3.0", false)]
    [InlineData("2.2.99", false)]
    [InlineData("nightly", false)]
    public void OpenCodeV2BackgroundCompactionIsVersionGatedAndFailsClosed(string version, bool supported) =>
        Assert.Equal(supported, ProviderGeneration.OpenCodeV2(version).IsAtLeast(ProviderGeneration.OpenCodeV2BackgroundCompactionMinimum));

    [Fact]
    public void ProviderCapabilitiesAreDistinctFlagsAndSerializeByName()
    {
        var values = Enum.GetValues<ProviderCapabilities>().Where(v => v != ProviderCapabilities.None).ToArray();
        Assert.All(values, v => Assert.True(long.IsPow2((long)v)));
        Assert.Equal(values.Length, values.Distinct().Count());

        var caps = ProviderCapabilities.Streaming | ProviderCapabilities.Steer | ProviderCapabilities.PreparedCompaction | ProviderCapabilities.ResumeBySessionId;
        Assert.True(caps.HasAll(ProviderCapabilities.Streaming | ProviderCapabilities.Steer));
        Assert.False(caps.HasAll(ProviderCapabilities.Fork));
        Assert.Equal(ProviderCapabilities.Fork | ProviderCapabilities.Mcp, caps.Missing(ProviderCapabilities.Fork | ProviderCapabilities.Mcp | ProviderCapabilities.Steer));

        string json = JsonSerializer.Serialize(caps, NoeJsonConventions.Options);
        Assert.Contains("preparedCompaction", json, StringComparison.Ordinal);
        Assert.Equal(caps, JsonSerializer.Deserialize<ProviderCapabilities>(json, NoeJsonConventions.Options));
        Assert.Equal(ProviderCapabilities.None, RoundTrip(ProviderCapabilities.None));
        Assert.Throws<JsonException>(() => JsonSerializer.Deserialize<ProviderCapabilities>("3", NoeJsonConventions.Options));

        var probe = RoundTrip(new ProbeResult(Instance, ProbeStatus.Ready, ProviderGeneration.Antigravity("1.5.2"), caps, At, ["mcp ready"]));
        Assert.True(probe.IsUsable);
        Assert.Equal(caps, probe.Capabilities);
        Assert.False(new ProbeResult(Instance, ProbeStatus.NotThisProvider, null, ProviderCapabilities.None, At, []).IsUsable);
    }

    [Fact]
    public void SessionTurnAndCompactionContractsRoundTrip()
    {
        var open = RoundTrip(new OpenSessionRequest(Thread, Epoch, new ProjectId("p1"), "/work/p1", Profile, new SandboxId("sb1"),
            "env:default", new GrantId("g1"), [new McpServerPin(new McpServerId("github"), "1.2.0", DigestA)],
            [new SkillPin(new SkillId("review"), "3", DigestB)], "resume-token"));
        Assert.Equal(Epoch, open.OwnerEpoch);
        Assert.Equal(DigestA, open.McpServers[0].ConfigDigest);

        var attachment = new TurnAttachment(AttachmentKind.Image, "shot.png", "image/png", DigestA, 1234);
        var turn = RoundTrip(new TurnRequest(Run, new CommandId("cmd-1"), "fix it", [attachment], DeliveryMode.Steer, Profile,
            new TurnBudget(100_000, 8_000, 2.5m, TimeSpan.FromMinutes(10)), Foreground: true));
        Assert.Equal(DeliveryMode.Steer, turn.Delivery);
        Assert.Equal(8_192, turn.Attachments[0].HandoffEstimateBytes);
        Assert.Contains("\"delivery\":\"steer\"", JsonSerializer.Serialize(turn, NoeJsonConventions.Options), StringComparison.Ordinal);

        RoundTrip(new SteerRequest(new CommandId("cmd-2"), "also tests", DeliveryMode.Queue, []));
        RoundTrip(new ProviderSession(Instance, ProviderGeneration.ClaudeCode("2.1.3"), Thread, Epoch, new ProviderThreadId("ses"), null, At));

        var handle = new PreparedCompactionHandle(Instance, Thread, Epoch, new ProviderThreadId("src"), new ProviderThreadId("copy"),
            DigestA, DigestB, SourceCursor: 100, CutIndex: 80, PreparedCompactionState.Ready, At);
        Assert.Equal(handle, RoundTrip(new CompactionRequest(CompactionMode.SpeculativeBackground, CompactionTrigger.Threshold, null, 50_000, handle)).Prepared);
        RoundTrip(new CompactionOutcome(CompactionOutcomeKind.Compacted, 150_000, 40_000, 3, new ProviderThreadId("src"), null));
        Assert.Equal(new ForkOutcome(new ProviderThreadId("fork"), Thread, 10, null), RoundTrip(new ForkOutcome(new ProviderThreadId("fork"), Thread, 10, null)));
        RoundTrip(new ForkRequest(null, Thread, 10, null, RequireSettled: true));

        var usage = new TokenUsage(1, 2, 3, 4, 5, 0.1m) + new TokenUsage(10, 20, 30, 40, 50, 0.2m);
        Assert.Equal(new TokenUsage(11, 22, 33, 44, 55, 0.3m), usage);
        Assert.Equal(165, usage.Total);
    }

    [Fact]
    public void PreparedCompactionValidityIsFencedByEpochAndCursor()
    {
        var handle = new PreparedCompactionHandle(Instance, Thread, Epoch, new ProviderThreadId("src"), new ProviderThreadId("copy"),
            DigestA, DigestB, 100, 80, PreparedCompactionState.Ready, At);
        Assert.Equal(PreparedCompactionValidity.Valid, handle.CheckValidity(100, Epoch));
        Assert.Equal(PreparedCompactionValidity.Valid, handle.CheckValidity(140, Epoch));
        Assert.Equal(PreparedCompactionValidity.CursorRegressed, handle.CheckValidity(99, Epoch));
        Assert.Equal(PreparedCompactionValidity.StaleEpoch, handle.CheckValidity(100, Epoch.Next()));
        Assert.Equal(PreparedCompactionValidity.NotReady, (handle with { State = PreparedCompactionState.Preparing }).CheckValidity(100, Epoch));

        var intent = RoundTrip(new CompactionAdoptionIntent(new ProviderThreadId("src"), new ProviderThreadId("copy"), DigestA, DigestB,
            Thread, Epoch, CompactionAdoptionState.Adopting, At, null));
        Assert.Equal(AdoptionRecoveryAction.RollForward, intent.ResolveAfterRestart(DigestB));
        Assert.Equal(AdoptionRecoveryAction.RollBack, intent.ResolveAfterRestart(DigestA));
        Assert.Equal(AdoptionRecoveryAction.BlockNativeFallback, intent.ResolveAfterRestart(Sha256Digest.Compute("other")));
        Assert.Equal(AdoptionRecoveryAction.BlockNativeFallback, intent.ResolveAfterRestart(null));
        Assert.Equal(AdoptionRecoveryAction.BlockNativeFallback, (intent with { State = CompactionAdoptionState.Adopted }).ResolveAfterRestart(DigestB));
    }

    [Fact]
    public void CommandAdmissionFencesOwnerEpochAndReplaysByDigest()
    {
        var command = ThreadCommand.Create(new CommandId("cmd-1"), Thread, Epoch, ThreadCommandKind.Steer, DeliveryMode.Steer,
            foreground: true, """{ "b": 1, "a": "x" }""", At);
        Assert.Equal(ThreadCommand.ComputePayloadDigest("""{"a":"x","b":1}"""), command.PayloadDigest);
        Assert.Equal(QueueLane.Control, command.Lane);
        Assert.Equal(QueueLane.Turns, ThreadCommand.LaneFor(ThreadCommandKind.Turn));
        Assert.Equal(QueueLane.Control, ThreadCommand.LaneFor(ThreadCommandKind.Interrupt));

        Assert.Equal(AdmissionOutcome.Admitted, CommandAdmissionRules.Classify(command, Epoch, null));
        Assert.Equal(AdmissionOutcome.RejectedStaleEpoch, CommandAdmissionRules.Classify(command, Epoch.Next(), null));
        Assert.Equal(AdmissionOutcome.RejectedStaleEpoch, CommandAdmissionRules.Classify(command, new OwnerEpoch(6), null));

        var receipt = RoundTrip(new CommandReceipt(command.CommandId, Thread, new PeerId("laptop"), Epoch, command.PayloadDigest,
            AdmissionOutcome.Admitted, """{"ok":true}""", new AuthorityTerm(3), At));
        Assert.Equal(AdmissionOutcome.Replayed, CommandAdmissionRules.Classify(command, Epoch.Next(), receipt));
        Assert.Equal(AdmissionOutcome.RejectedDigestMismatch,
            CommandAdmissionRules.Classify(command with { PayloadDigest = DigestA }, Epoch, receipt));
        Assert.Throws<ArgumentException>(() =>
            CommandAdmissionRules.Classify(command with { CommandId = new CommandId("other") }, Epoch, receipt));

        var permit = new QuotaPermit(new LeaseId("lease-1"), Instance, "acct-1", QueueLane.Turns, true, 1, 100_000, 10, 5m, new AuthorityTerm(3), At.AddMinutes(5));
        var admitted = new AdmittedCommand(RoundTrip(command), Epoch, new AuthorityTerm(3), command.Lane, 17, RoundTrip(permit), At);
        var decision = RoundTrip(new AdmissionDecision(AdmissionOutcome.Admitted, command.CommandId, Epoch, admitted, receipt, null));
        Assert.True(decision.Accepted);
        Assert.Equal(7, JsonNode.Parse(JsonSerializer.Serialize(decision, NoeJsonConventions.Options))!["command"]!["ownerEpoch"]!.GetValue<long>());
        Assert.False(new AdmissionDecision(AdmissionOutcome.RejectedNoPermit, command.CommandId, Epoch, null, null, "foreground reserve").Accepted);
    }

    [Fact]
    public void ExecutionTelemetryAndRoutingContractsRoundTripWithoutPii()
    {
        var attempt = RoundTrip(new RunAttempt(new RunAttemptId("att-1"), Run, Thread, Epoch, 1, Instance, ProviderGeneration.Codex("0.98.0"),
            RunStatus.Completed, false, new TokenUsage(1, 2, 0, 0, 0, 0m), At, At.AddSeconds(5), RunAttemptEndReason.Completed));
        Assert.Equal(RunStatus.Completed, attempt.Status);

        var fact = RoundTrip(new RunFact(Run, new RunAttemptId("att-1"), ProviderKind.Codex, HarnessParity.Codex, "0.98.0", "gpt-x",
            ModelTier.Frontier, RunStatus.Completed, new TokenUsage(1, 2, 3, 4, 5, 0.01m), 5_000, 3, 0, true, At));
        var names = JsonNode.Parse(JsonSerializer.Serialize(fact, NoeJsonConventions.Options))!.AsObject().Select(p => p.Key).ToArray();
        string[] forbidden = ["prompt", "text", "message", "arguments", "path", "workspacePath", "userId", "email"];
        Assert.Empty(names.Intersect(forbidden, StringComparer.OrdinalIgnoreCase));

        RoundTrip(new QuotaRequest(Instance, QueueLane.Turns, true, 10_000, 1, 0.5m, Run));
        var decision = RoundTrip(new FlashRouteDecision(Profile, new ProviderInstanceId("deepseek"), FlashRouteReason.Overflow, false, new ModelProfileRef("flash-code", 1)));
        Assert.Equal(FlashRouteReason.Overflow, decision.Reason);
        RoundTrip(new FlashRouteRequest(Run, "flash-default", "pm-prefix", DigestA, 12_000, false, At));
        RoundTrip(new FlashCacheObservation("pm-prefix", DigestA, 9_000, 3_000, At));
        RoundTrip(new ReferenceValidationReport([new ReferenceValidationIssue("qa", ReferenceIssueKind.MissingCapability, "needs fork")]));
        RoundTrip(new ModelProfile("flash-default", 3, Instance, "ember-1.1", ModelTier.Flash, 128_000, 8_000, "low", ProviderCapabilities.Streaming));
    }

    [Fact]
    public void HandoffPackageIsCappedAt64KiBOfUtf8()
    {
        Assert.Equal(65_536, ContextHandoffPackage.MaxUtf8Bytes);
        Assert.Equal(64 * 1024, ContextHandoffPackage.MaxUtf8Bytes);

        string fits = new('x', ContextHandoffPackage.MaxUtf8Bytes);
        var ok = ContextHandoffPackage.TryCreate(Thread, Epoch, fits, int.MaxValue, [], Instance, Profile, At);
        Assert.True(ok.IsSuccess);
        Assert.Equal(ContextHandoffPackage.MaxUtf8Bytes, ok.Value.BudgetBytes);
        Assert.Equal(HandoffState.Pending, ok.Value.State);

        var over = ContextHandoffPackage.TryCreate(Thread, Epoch, fits + "x", int.MaxValue, [], Instance, Profile, At);
        Assert.Equal(NoeErrorCode.BudgetExceeded, over.Error?.Code);

        // 3-byte UTF-8 characters: 21 846 chars = 65 538 bytes overflows even though the char count is far below the cap.
        string wide = new('€', 21_846);
        Assert.Equal(65_538, ContextHandoffPackage.Utf8ByteCount(wide));
        Assert.Equal(NoeErrorCode.BudgetExceeded, ContextHandoffPackage.TryCreate(Thread, Epoch, wide, 70_000, [], null, null, At).Error?.Code);
        Assert.Equal(NoeErrorCode.BudgetExceeded, ContextHandoffPackage.TryCreate(Thread, Epoch, "abcd", 3, [], null, null, At).Error?.Code);
        Assert.Throws<ArgumentOutOfRangeException>(() => new ContextHandoffPackage(Thread, Epoch, HandoffState.Pending, "", 65_537, [], null, null, At));

        var package = ContextHandoffPackage.TryCreate(Thread, Epoch, "coverage\u2060text", 1_000, ["item-9"], Instance, Profile, At).Value;
        var inline = package.WithState(HandoffState.Inline).Value;
        var back = RoundTrip(inline);
        Assert.Equal(HandoffState.Inline, back.State);
        Assert.Equal(package.PayloadDigest, back.PayloadDigest);
        Assert.Equal(new[] { "item-9" }, back.OmittedItemIds);

        Assert.True(inline.WithState(HandoffState.ConfirmedUnsent).IsSuccess);
        Assert.True(inline.WithState(HandoffState.Adopted).IsSuccess);
        Assert.Equal(NoeErrorCode.Conflict, inline.WithState(HandoffState.Adopted).Value.WithState(HandoffState.Discarded).Error?.Code);

        const string oversizeJson = """{"threadId":"t","ownerEpoch":1,"state":"pending","payload":"abcd","budgetBytes":3,"omittedItemIds":[],"targetProvider":null,"targetProfile":null,"createdAt":"2026-12-18T10:30:00+00:00"}""";
        Assert.Throws<ArgumentException>(() => JsonSerializer.Deserialize<ContextHandoffPackage>(oversizeJson, NoeJsonConventions.Options));
    }

    [Fact]
    public void ThreadTransferWalksSevenStatesAndCommitsEpochPlusOne()
    {
        Assert.Equal(7, TransferStateMachine.ForwardStates.Count);
        Assert.Equal(TransferState.OwnershipCommitted, TransferStateMachine.PointOfNoReturn);

        var request = RoundTrip(new TransferRequest(new TransferId("xfer-1"), new CommandId("cmd-x"), Thread, new PeerId("laptop"), Epoch,
            new PeerId("worker"), TransferTrigger.Rebalance, false, At));
        var term = new AuthorityTerm(4);
        var record = ThreadTransferRecord.Start(request, term);
        Assert.Equal(TransferState.Requested, record.State);
        Assert.Equal(new OwnerEpoch(8), record.DestinationEpoch);

        // Skipping a state, or reaching PackageDurable without a digest, is refused.
        Assert.Equal(NoeErrorCode.Conflict, record.Advance(TransferState.PackageDurable, term, At, DigestA).Error?.Code);
        var frozen = record.Advance(TransferState.SourceFrozen, term, At).Value;
        Assert.Equal(NoeErrorCode.ValidationFailed, frozen.Advance(TransferState.PackageDurable, term, At).Error?.Code);
        Assert.Equal(NoeErrorCode.StaleTerm, frozen.Advance(TransferState.PackageDurable, new AuthorityTerm(3), At, DigestA).Error?.Code);

        var current = frozen.Advance(TransferState.PackageDurable, term, At, DigestA).Value;
        Assert.Equal(DigestA, current.PackageDigest);
        Assert.Equal(NoeErrorCode.IdempotencyConflict, current.Advance(TransferState.DestinationPrepared, term, At, DigestB).Error?.Code);
        current = current.Advance(TransferState.DestinationPrepared, term, At, DigestA).Value;
        Assert.True(TransferStateMachine.CanAbort(current.State));
        Assert.Equal(TransferState.RolledBack, current.Abort(term, At, "user cancelled").Value.State);

        foreach (var next in new[] { TransferState.OwnershipCommitted, TransferState.DestinationActivated, TransferState.SourceRetired })
        {
            current = current.Advance(next, term, At).Value;
            Assert.Equal(NoeErrorCode.Conflict, current.Abort(term, At, "too late").Error?.Code);
            Assert.Equal(NoeErrorCode.Conflict, current.Abort(term, At, "too late", failed: true).Error?.Code);
        }
        Assert.True(TransferStateMachine.IsTerminal(current.State));
        Assert.True(current.MatchesReceipt(new TransferId("xfer-1"), DigestA));
        Assert.False(current.MatchesReceipt(new TransferId("xfer-1"), DigestB));

        var back = RoundTrip(current);
        Assert.Equal(current, back);
        Assert.Contains("\"state\":\"sourceRetired\"", JsonSerializer.Serialize(back, NoeJsonConventions.Options), StringComparison.Ordinal);
        Assert.Throws<ArgumentException>(() => ThreadTransferRecord.Start(request with { ToPeer = request.FromPeer }, term));

        var forward = TransferStateMachine.ForwardStates.ToList();
        foreach (var from in Enum.GetValues<TransferState>())
            foreach (var to in Enum.GetValues<TransferState>())
                if (TransferStateMachine.CanTransition(from, to) && to is not (TransferState.RolledBack or TransferState.Failed))
                    Assert.Equal(forward.IndexOf(from) + 1, forward.IndexOf(to));
    }

    [Fact]
    public void TransferPackageManifestRoundTrips()
    {
        var head = new GitRevision(new string('a', 40));
        var manifest = RoundTrip(new TransferPackageManifest(new TransferId("xfer-1"), Thread, Epoch, DigestA,
            [new JournalSegmentRef(new JournalGeneration(2), 1, 900, DigestB)],
            new GitTransferBundle(DigestB, 4_096, false, head, "refs/heads/main", false, DigestA, DigestB, DigestA,
                [new CarriedGitRef("refs/heads/feature", head)], Shallow: false, LfsGapRecorded: true),
            new TransferSessionMetadata(Instance, ProviderGeneration.OpenCodeV1("1.9.0"), Profile, HandoffState.Pending, DigestA,
                [new ProviderThreadId("native-1")]),
            At));
        Assert.Equal(HarnessParity.OpenCodeV1, manifest.Session.Generation!.Parity);
        Assert.Equal(head, manifest.Git.CarriedRefs[0].Target);
        Assert.Equal(new JournalGeneration(2), manifest.JournalRefs[0].Generation);

        var unborn = RoundTrip(manifest.Git with { Head = null, HeadRef = null });
        Assert.Null(unborn.Head);
    }

    [Fact]
    public void AdapterInterfaceMatchesSection22Surface()
    {
        string[] expected =
        [
            "InstanceId", "Generation", "Capabilities", "ProbeAsync", "OpenSessionAsync", "RunTurnAsync", "SteerAsync",
            "InterruptAsync", "CompactAsync", "PreparedCompaction", "ForkAsync"
        ];
        var members = typeof(INoeProviderAdapter).GetMembers()
            .Select(m => m.Name.StartsWith("get_", StringComparison.Ordinal) ? m.Name[4..] : m.Name)
            .Distinct().ToHashSet();
        Assert.Equal(expected.ToHashSet(), members);
        Assert.Equal(typeof(IPreparedCompactionSupport), typeof(INoeProviderAdapter).GetProperty("PreparedCompaction")!.PropertyType);
        Assert.Equal(typeof(IAsyncEnumerable<ProviderEvent>), typeof(INoeProviderAdapter).GetMethod("RunTurnAsync")!.ReturnType);
    }
}
