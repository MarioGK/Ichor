using System.Text;
using System.Text.Json;
using Noe.Compaction.Handoff;
using static Noe.Compaction.Handoff.HandoffItemKind;

namespace Noe.UnitTests.Compaction;

public sealed class ContextHandoffTests
{
    private static ContextHandoff Source(params HandoffItem[] items) =>
        new("handoff", "thread", HandoffStrategy.FullThreadSummary, items);

    private static readonly ContextHandoff Sample = Source(new HandoffItem("request", 1, User, "work on /review"));

    [Theory]
    [InlineData(-1, 1_024, 4_096)]
    [InlineData(4_000, 4_000, 16_000)]
    [InlineData(100_000, 64_000, 64_000)]
    public void ClampsCaps(int input, int tokens, int bytes)
    {
        var calculator = new HandoffBudgetCalculator(input);
        Assert.Equal(tokens, calculator.TokenCap);
        Assert.Equal(bytes, calculator.ByteCap);
        Assert.Equal(bytes, calculator.Calculate(new("")));
    }

    [Fact]
    public void ReservesNativeUsageJsonUtf8AttachmentsAndWorkAgainstSmallestWindow()
    {
        var calculator = new HandoffBudgetCalculator();
        Assert.Equal(16_000, calculator.TokenCap);
        var turn = new HandoffTurn("é😀\"\n", 100_000, new(10_000, 90_000, 45_000),
            NativeContextEstimate: 99_999, ImageCount: 1, OtherAttachmentCount: 2);
        Assert.Equal(45_000 - 10_000 - 16_000 - 12 - 8_192 - 8_192, calculator.Calculate(turn));
        Assert.Equal(0, calculator.Calculate(turn with { ImageCount = 2 }));
        Assert.Equal(0, calculator.Calculate(turn with { ModelContextWindow = 12_000 }));
        Assert.Equal(0, calculator.Calculate(turn with { OtherAttachmentCount = int.MaxValue }));
        Assert.Equal(4_998, calculator.Calculate(new("", 10_001)));
        Assert.Equal(54_998, calculator.Calculate(new("", 100_001, NativeContextEstimate: 20_000)));
        Assert.Equal(63_999, calculator.Calculate(new("", 100_001, new(20_000))));
        Assert.Equal(33_998, calculator.Calculate(new("", 100_001, new(0, 50_000))));
    }

    [Fact]
    public void TelemetryRequiresSameOwnerAndNativeIdentityAndLimitsRequireSameModel()
    {
        var usage = new NativeContextUsage(3_000, 45_000, 38_000);
        Assert.Same(usage, usage.ForTarget(true, true, true));
        Assert.Equal(new NativeContextUsage(3_000), usage.ForTarget(true, true, false));
        Assert.Null(usage.ForTarget(false, true, true));
        Assert.Null(usage.ForTarget(true, false, true));
    }

    [Fact]
    public void CommandOutputKeepsVerdictWithoutSplittingSurrogates()
    {
        var output = "secret start😀" + new string('x', 1_995) + "PASS";
        var tail = HandoffBudgetCalculator.LimitCommandOutput(output);
        Assert.Equal("[truncated]\n" + new string('x', 1_995) + "PASS", tail);
        Assert.Equal("PASS", HandoffBudgetCalculator.LimitCommandOutput("PASS", 4));
        var selected = HandoffHistorySelector.Select([Source(new HandoffItem("cmd", 1, CommandExecution,
            "test", CommandOutput: output, ExitCode: 0))], 4_096);
        Assert.Contains("Exit code: 0\n" + tail, selected.InlinePrefix);
        Assert.DoesNotContain("secret start", selected.InlinePrefix);
    }

    [Fact]
    public void QuotesCommandsOnlyAtWordBoundariesAndPreservesPaths()
    {
        const string text = "/clear now\n\t/compact /tmp/file https://host/x //share /";
        var quoted = SlashCommandQuoter.Quote(text);
        Assert.Equal("/\u2060clear now\n\t/\u2060compact /tmp/file https://host/x //share /", quoted);
        Assert.Equal(quoted, SlashCommandQuoter.Quote(quoted));
        Assert.True(SlashCommandQuoter.IsSlashCommand("  /review file"));
        Assert.False(SlashCommandQuoter.IsSlashCommand("/tmp/file"));
        Assert.False(SlashCommandQuoter.IsSlashCommand(quoted));
    }

    [Fact]
    public void ExcludesClearedUnauthorizedScheduledAndFreshRunHistoryEvenFromRecovery()
    {
        var source = Source(new("before", 1, User, "private"), new("clear", 2, User, "/clear"),
            new("blocked", 3, User, "private", Authorized: false),
            new("scheduled", 4, Assistant, "private", Scheduled: true),
            new("fresh", 5, User, "private", FreshRun: true), new("visible", 6, Assistant, "ok"))
            with { ContextBoundaryOrdinal = 2 };
        var history = HandoffHistorySelector.Select([source], 4_096);
        Assert.Equal("visible", Assert.Single(history.Selected).ItemId);
        Assert.Empty(history.Omitted);
        Assert.DoesNotContain("private", history.InlinePrefix);
        foreach (var item in source.Items.SkipLast(1)) Assert.Null(source.FindRecoverableItem(item.ItemId));
        Assert.NotNull(source.FindRecoverableItem("visible"));
    }

    [Fact]
    public void SelectsAllSevenTiersIntactThenRestoresChronology()
    {
        var body = new string('x', 1_800);
        var source = Source(new("first", 1, User, body), new("old-activity", 2, Activity, body),
            new("plan", 3, ProposedPlan, body), new("file", 4, FileChange, body),
            new("assistant", 5, Assistant, body), new("error", 6, Error, body),
            new("new-activity", 7, Activity, body), new("last", 8, User, body),
            new("outcome", 9, CommandExecution, body), new("resume", 10, User, body, UsageLimitResume: true),
            new("compact", 11, User, "/compact".PadRight(body.Length)));
        string[] priority = ["last", "assistant", "first", "outcome", "file", "compact", "resume", "error",
            "plan", "new-activity", "old-activity"];
        for (int count = 1; count <= priority.Length; count++)
        {
            var history = HandoffHistorySelector.Select([source], 1_500 + 2_000 * count);
            Assert.Equal(source.Items.Where(i => priority.Take(count).Contains(i.ItemId)).Select(i => i.ItemId),
                history.Selected.Select(i => i.ItemId));
            Assert.All(history.Messages.Skip(1), message =>
                Assert.True(message.Content[0].Text.Contains(body) || message.Content[0].Text.Contains("/\u2060compact")));
        }
    }

    [Fact]
    public void SkipsOversizedInstructionAndTreatsCompactWithFilesAsInstruction()
    {
        var source = Source(new("first", 1, User, new string('x', 5_000)),
            new("files", 2, User, "/compact".PadRight(2_000), HasAttachments: true),
            new("reply", 3, Assistant, new string('x', 2_000)));
        var history = HandoffHistorySelector.Select([source], 4_096);
        Assert.Equal("files", Assert.Single(history.Selected).ItemId);
        Assert.Contains("/\u2060compact", history.InlinePrefix, StringComparison.Ordinal);
    }

    [Fact]
    public void OlderPendingRecordsCannotReintroduceClearedOrRevokedItems()
    {
        var old = Source(new("cleared", 1, User, "private"), new("revoked", 2, Assistant, "private"),
            new("ok", 3, User, "public"));
        var current = Source(new("revoked", 2, Assistant, "private", Authorized: false),
            new("latest", 4, Assistant, "current")) with { Id = "current", ContextBoundaryOrdinal = 1 };
        var result = HandoffHistorySelector.Select([current, old], 4_096);
        Assert.Equal(["ok", "latest"], result.Selected.Select(i => i.ItemId));
        Assert.Empty(result.Omitted);
        Assert.DoesNotContain("private", result.InlinePrefix);
        var references = HandoffHistorySelector.Select([current, old], 4_096, prefersMessageReferences: true);
        Assert.DoesNotContain("revoked", references.InlinePrefix);
        Assert.DoesNotContain("cleared", references.InlinePrefix);
    }

    [Fact]
    public void ListsOnlyTwentyNewestOmissionsAndReservesAtMostAnEighthForWideIds()
    {
        var source = Source(Enumerable.Range(1, 45)
            .Select(i => new HandoffItem($"item-{i:D2}", i, User, new string('x', 65_000))).ToArray());
        var history = HandoffHistorySelector.Select([source], 64_000);
        Assert.Equal(45, history.Omitted.Count);
        Assert.Empty(history.Selected);
        var note = history.InlinePrefix.Split("Omitted item IDs, newest last: ")[1].Split('.')[0];
        Assert.Equal(source.Items.Skip(25).Select(i => i.ItemId), note.Split(", "));
        Assert.Contains("noe_thread_read({ threadId: \"thread\", view: \"activity\"", history.InlinePrefix);
        Assert.Contains("maxCharsPerItem: 4000, textOffset: 0", history.InlinePrefix);
        var wide = source with { Items = source.Items.Select(i => i with { ItemId = "🎈🎈🎈🎈" + i.ItemId }).ToArray() };
        var limited = HandoffHistorySelector.Select([wide], 4_096);
        var limitedNote = limited.InlinePrefix.Split("Omitted item IDs, newest last: ")[1].Split('.')[0];
        Assert.True(JsonSerializer.SerializeToUtf8Bytes(limitedNote).Length <= 512);
        Assert.Contains("item-45", limitedNote);
    }

    [Fact]
    public void VerifiesBothSerializedFormsAfterQuotingCombinedMultibyteHistory()
    {
        var text = string.Concat(Enumerable.Repeat("😀 日本語 /test \n", 12));
        var items = Enumerable.Range(1, 200).Select(i => new HandoffItem($"項{i}", i, User, text)).ToArray();
        var first = Source(items[..110]);
        var second = Source(items[100..]) with { Id = "second" };
        foreach (var budget in new[] { 4_096, 8_127, 64_000, 90_000 })
        {
            var result = HandoffHistorySelector.Select([first, second], budget);
            Assert.NotEmpty(result.Selected);
            Assert.NotEmpty(result.Omitted);
            Assert.Equal(200, result.Selected.Count + result.Omitted.Count);
            Assert.Contains("/\u2060test", result.InlinePrefix, StringComparison.Ordinal);
            Assert.DoesNotContain(" /test", result.InlinePrefix, StringComparison.Ordinal);
            Assert.True(result.ByteCost <= Math.Min(64_000, budget));
            Assert.True(JsonSerializer.SerializeToUtf8Bytes(result.Messages).Length <= result.ByteCost);
            Assert.True(JsonSerializer.SerializeToUtf8Bytes(result.InlinePrefix).Length <= result.ByteCost);
            Assert.True(Encoding.UTF8.GetByteCount(result.InlinePrefix) <= result.ByteCost);
        }
    }

    [Fact]
    public void StrategiesRespectRunBoundsAndLimitSummaries()
    {
        var source = Source(new("start", 1, User, "first"), new("middle", 2, Assistant, "answer"),
            new("end", 3, User, "last")) with { TargetLastSeenOrdinal = 2, ForkOrdinal = 1 };
        string[] Ids(HandoffStrategy strategy) => HandoffHistorySelector.Select([source with { Strategy = strategy }], 4_096)
            .Selected.Select(i => i.ItemId).ToArray();
        Assert.Equal(["start", "middle", "end"], Ids(HandoffStrategy.FullThreadSummary));
        Assert.Equal(["middle", "end"], Ids(HandoffStrategy.ForkDeltaSummary));
        Assert.Equal(["end"], Ids(HandoffStrategy.DeltaSinceTargetLastSeen));

        var manual = Source(new("a", 1, User, new string('x', 40_000)), new("b", 2, Assistant, "latest"))
            with { Strategy = HandoffStrategy.ManualContext };
        Assert.Equal(32_000, manual.BuildSummary().Length);
        Assert.EndsWith("latest", manual.BuildSummary());
        Assert.Equal("b", Assert.Single(HandoffHistorySelector.Select([manual], 4_096).Selected).ItemId);

        var side = Source(Enumerable.Range(1, 100).Select(i =>
            new HandoffItem($"id-{i}", i, User, $"message-{i} " + new string('x', 500))).ToArray())
            with { Strategy = HandoffStrategy.SideChatDigest };
        var digest = side.BuildSummary();
        Assert.True(digest.Length <= 8_000);
        Assert.Contains("message-100 ", digest);
        Assert.DoesNotContain("message-1 ", digest);
        Assert.Equal(digest, Assert.Single(HandoffHistorySelector.Select([side], 64_000).Messages).Content[0].Text);
    }

    [Fact]
    public async Task ExhaustionRejectsBeforePersistenceOrInjection()
    {
        var store = new InMemoryHandoffDeliveryStore();
        var coordinator = new ContextHandoffDeliveryCoordinator(store);
        await Assert.ThrowsAsync<ContextHandoffBudgetException>(() => coordinator.DeliverAsync("n", [Sample],
            new("hello", 16_000, new(8_000)), (_, _) => throw new InvalidOperationException()));
        Assert.Null(await store.ReadAsync("n", Sample.Id));
        Assert.Throws<ContextHandoffBudgetException>(() => HandoffHistorySelector.Select([Sample], 100));
    }

    [Fact]
    public async Task InjectionPersistsWholeBatchBeforeCallAndSuppressesRedelivery()
    {
        var store = new InMemoryHandoffDeliveryStore();
        var coordinator = new ContextHandoffDeliveryCoordinator(store);
        ContextHandoff[] batch = [Sample, Sample with { Id = "duplicate-history" }];
        var result = await coordinator.DeliverAsync("n", batch, new("live"), async (messages, _) =>
        {
            Assert.Equal(2, messages.Count);
            Assert.Contains("/\u2060review", messages[1].Content[0].Text);
            foreach (var h in batch)
                Assert.Equal(HandoffDeliveryState.Pending, (await store.ReadAsync("n", h.Id))?.State);
            await Assert.ThrowsAsync<ContextHandoffDeliveryUncertainException>(() =>
                new ContextHandoffDeliveryCoordinator(store).DeliverAsync("n", batch, new("concurrent")));
            return true;
        });
        Assert.Equal("live", result.Prompt);
        Assert.False(result.IsInline);
        foreach (var h in batch)
            Assert.Equal(HandoffDeliveryState.Injected, (await store.ReadAsync("n", h.Id))?.State);
        var again = await coordinator.DeliverAsync("n", batch, new("next"), (_, _) => throw new InvalidOperationException());
        Assert.Equal("next", again.Prompt);
    }

    [Fact]
    public async Task LostAcknowledgmentRequiresFreshNativeThreadEvenForInlineRetry()
    {
        var store = new InMemoryHandoffDeliveryStore();
        var coordinator = new ContextHandoffDeliveryCoordinator(store);
        await Assert.ThrowsAsync<IOException>(() => coordinator.DeliverAsync("old", [Sample], new("live"),
            (_, _) => throw new IOException("ack lost")));
        Assert.Equal(HandoffDeliveryState.Pending, (await store.ReadAsync("old", Sample.Id))?.State);
        await Assert.ThrowsAsync<ContextHandoffDeliveryUncertainException>(() =>
            coordinator.DeliverAsync("old", [Sample], new("retry"), (_, _) => Task.FromResult(true)));
        await Assert.ThrowsAsync<ContextHandoffDeliveryUncertainException>(() =>
            coordinator.DeliverAsync("old", [Sample], new("retry")));
        await coordinator.DeliverAsync("fresh", [Sample], new("retry"), (_, _) => Task.FromResult(true));
        Assert.Equal(HandoffDeliveryState.Injected, (await store.ReadAsync("fresh", Sample.Id))?.State);
    }

    [Fact]
    public async Task InlineRefusalAllowsRetryAndLateCallbacksCannotCommitTheNewAttempt()
    {
        var store = new InMemoryHandoffDeliveryStore();
        var coordinator = new ContextHandoffDeliveryCoordinator(store);
        var refused = await coordinator.DeliverAsync("n", [Sample], new("live /inspect"), (_, _) => Task.FromResult(false));
        Assert.True(refused.IsInline);
        Assert.Contains("work on /\u2060review", refused.Prompt);
        Assert.EndsWith("\n\nUser message:\nlive /inspect", refused.Prompt);
        Assert.Equal(HandoffDeliveryState.Pending, (await store.ReadAsync("n", Sample.Id))?.State);
        await refused.MarkConfirmedUnsentAsync();
        Assert.Equal(HandoffDeliveryState.ConfirmedUnsent, (await store.ReadAsync("n", Sample.Id))?.State);
        var retry = await coordinator.DeliverAsync("n", [Sample], new("live"));
        Assert.True(retry.IsInline);
        await Assert.ThrowsAsync<InvalidOperationException>(() => refused.MarkDeliveredAsync());
        await retry.MarkDeliveredAsync();
        await retry.MarkDeliveredAsync();
        Assert.Equal(HandoffDeliveryState.Inline, (await store.ReadAsync("n", Sample.Id))?.State);
        Assert.Equal("next", (await coordinator.DeliverAsync("n", [Sample], new("next"))).Prompt);
    }

    [Fact]
    public async Task ProofOfNonConsumptionCanCorrectAnInlineReceipt()
    {
        var store = new InMemoryHandoffDeliveryStore();
        var coordinator = new ContextHandoffDeliveryCoordinator(store);
        var first = await coordinator.DeliverAsync("n", [Sample], new("live"));
        await first.MarkDeliveredAsync();
        Assert.Equal(HandoffDeliveryState.Inline, (await store.ReadAsync("n", Sample.Id))?.State);
        await first.MarkConfirmedUnsentAsync();
        Assert.Equal(HandoffDeliveryState.ConfirmedUnsent, (await store.ReadAsync("n", Sample.Id))?.State);
        var retry = await coordinator.DeliverAsync("n", [Sample], new("retry"));
        Assert.True(retry.IsInline);
        await retry.MarkDeliveredAsync();
        await Assert.ThrowsAsync<InvalidOperationException>(() => first.MarkConfirmedUnsentAsync());
        Assert.Equal(HandoffDeliveryState.Inline, (await store.ReadAsync("n", Sample.Id))?.State);
    }

    [Fact]
    public async Task SlashTurnsDeferInlineButCanInjectNatively()
    {
        var store = new InMemoryHandoffDeliveryStore();
        var coordinator = new ContextHandoffDeliveryCoordinator(store);
        var command = new HandoffTurn("  /compact");
        Assert.Equal(command.UserText, (await coordinator.DeliverAsync("n", [Sample], command)).Prompt);
        Assert.Null(await store.ReadAsync("n", Sample.Id));
        var fallback = await coordinator.DeliverAsync("n", [Sample], command, (_, _) => Task.FromResult(false));
        Assert.Equal(command.UserText, fallback.Prompt);
        Assert.Equal(HandoffDeliveryState.ConfirmedUnsent, (await store.ReadAsync("n", Sample.Id))?.State);
        Assert.True((await coordinator.DeliverAsync("n", [Sample], new("next"))).IsInline);
        await coordinator.DeliverAsync("other", [Sample], command, (_, _) => Task.FromResult(true));
        Assert.Equal(HandoffDeliveryState.Injected, (await store.ReadAsync("other", Sample.Id))?.State);
    }

    [Fact]
    public async Task MessageReferencePointsToEligibleActivityWithoutIncludingBlob()
    {
        var coordinator = new ContextHandoffDeliveryCoordinator(new InMemoryHandoffDeliveryStore());
        var source = Source(new("eligible", 1, User, "blob" + new string('x', 32_000)),
            new("hidden", 2, User, "private", Authorized: false));
        var result = await coordinator.DeliverAsync("n", [source], new("live"), prefersMessageReferences: true);
        Assert.True(result.IsInline);
        Assert.Contains("noe_thread_read(", result.Prompt);
        Assert.Contains("itemId: \"eligible\"", result.Prompt);
        Assert.DoesNotContain("hidden", result.Prompt);
        Assert.DoesNotContain("blob", result.Prompt);
        Assert.EndsWith("live", result.Prompt);
        await result.MarkDeliveredAsync();
    }
}
