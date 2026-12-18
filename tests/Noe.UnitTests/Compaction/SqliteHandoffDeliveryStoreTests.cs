using Microsoft.Extensions.DependencyInjection;
using Noe.Abstractions.Queues;
using Noe.Compaction.Handoff;
using Noe.Data.Writers;

namespace Noe.UnitTests.Compaction;

public sealed class SqliteHandoffDeliveryStoreTests : IDisposable
{
    private readonly DirectoryInfo _temp = Directory.CreateTempSubdirectory("noe-handoff-sqlite-");

    private ServiceProvider CreateProvider() =>
        new ServiceCollection()
            .AddNoeSqliteWriters(_temp.FullName, new() { MaxBatchDelay = TimeSpan.Zero })
            .AddNoeSqliteHandoffDeliveryStore()
            .BuildServiceProvider();

    [Fact]
    public async Task PendingAndCompletedRecordsSurviveRestartAndEnforceAttemptFencing()
    {
        string[] batch = ["h1", "h2"];
        var firstAttempt = Guid.NewGuid();
        var wrongAttempt = Guid.NewGuid();

        await using (var provider = CreateProvider())
        {
            var store = Assert.IsType<SqliteHandoffDeliveryStore>(provider.GetRequiredService<IHandoffDeliveryStore>());
            await store.EnsureSchemaAsync();
            await store.EnsureSchemaAsync(); // idempotent

            Assert.True(await store.TryBeginAsync("native-1", batch, firstAttempt, CancellationToken.None));
            Assert.False(await store.TryBeginAsync("native-1", batch, Guid.NewGuid(), CancellationToken.None));
        }

        // Simulated restart with a brand new DI container and SqliteHandoffDeliveryStore on the same DB file.
        await using (var provider = CreateProvider())
        {
            var store = provider.GetRequiredService<IHandoffDeliveryStore>();
            foreach (var id in batch)
            {
                var record = await store.ReadAsync("native-1", id);
                Assert.NotNull(record);
                Assert.Equal(firstAttempt, record.AttemptId);
                Assert.Equal(HandoffDeliveryState.Pending, record.State);
            }

            // Duplicate reservation still blocked after restart.
            Assert.False(await store.TryBeginAsync("native-1", batch, Guid.NewGuid(), CancellationToken.None));

            // Coordinator refuses to re-inject while Pending.
            var coordinator = new ContextHandoffDeliveryCoordinator(store);
            var handoff = new ContextHandoff("h1", "thread-1", HandoffStrategy.FullThreadSummary,
                [new HandoffItem("i1", 1, HandoffItemKind.User, "hello")]);
            await Assert.ThrowsAsync<ContextHandoffDeliveryUncertainException>(() =>
                coordinator.DeliverAsync("native-1", [handoff], new("next"), (_, _) => Task.FromResult(true)));

            // Wrong attemptId cannot complete.
            await Assert.ThrowsAsync<InvalidOperationException>(() =>
                store.CompleteAsync("native-1", batch, wrongAttempt, HandoffDeliveryState.Injected, CancellationToken.None));
            foreach (var id in batch)
                Assert.Equal(HandoffDeliveryState.Pending, (await store.ReadAsync("native-1", id))?.State);

            // Matching attemptId completes.
            await store.CompleteAsync("native-1", batch, firstAttempt, HandoffDeliveryState.Injected, CancellationToken.None);
            // Idempotent repeat completion with the same attempt and state succeeds.
            await store.CompleteAsync("native-1", batch, firstAttempt, HandoffDeliveryState.Injected, CancellationToken.None);
        }

        // Second simulated restart verifies completed records survive and block duplicate reservation.
        await using (var provider = CreateProvider())
        {
            var store = provider.GetRequiredService<IHandoffDeliveryStore>();
            foreach (var id in batch)
            {
                var record = await store.ReadAsync("native-1", id);
                Assert.NotNull(record);
                Assert.Equal(firstAttempt, record.AttemptId);
                Assert.Equal(HandoffDeliveryState.Injected, record.State);
            }

            Assert.False(await store.TryBeginAsync("native-1", batch, Guid.NewGuid(), CancellationToken.None));
            await Assert.ThrowsAsync<InvalidOperationException>(() =>
                store.CompleteAsync("native-1", batch, firstAttempt, HandoffDeliveryState.Inline, CancellationToken.None));
        }
    }

    [Fact]
    public async Task AtomicBatchChecksAndInlineCorrectionMatchInMemorySemantics()
    {
        await using var provider = CreateProvider();
        var store = provider.GetRequiredService<IHandoffDeliveryStore>();
        var a1 = Guid.NewGuid();
        var a2 = Guid.NewGuid();

        // Reserve h1, mark Inline -> ConfirmedUnsent, keep h2 Pending.
        Assert.True(await store.TryBeginAsync("n", ["h1", "h1"], a1, CancellationToken.None));
        await store.CompleteAsync("n", ["h1"], a1, HandoffDeliveryState.Inline, CancellationToken.None);
        await store.CompleteAsync("n", ["h1"], a1, HandoffDeliveryState.ConfirmedUnsent, CancellationToken.None);
        Assert.True(await store.TryBeginAsync("n", ["h2"], a2, CancellationToken.None));

        // Batch [h1, h2] must fail atomically without transitioning h1 back to Pending.
        Assert.False(await store.TryBeginAsync("n", ["h1", "h2"], Guid.NewGuid(), CancellationToken.None));
        Assert.Equal(HandoffDeliveryState.ConfirmedUnsent, (await store.ReadAsync("n", "h1"))?.State);
        Assert.Equal(HandoffDeliveryState.Pending, (await store.ReadAsync("n", "h2"))?.State);

        // Partial invalid completion must not mutate h2.
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            store.CompleteAsync("n", ["h2", "h1"], a2, HandoffDeliveryState.Injected, CancellationToken.None));
        Assert.Equal(HandoffDeliveryState.Pending, (await store.ReadAsync("n", "h2"))?.State);

        // Re-reserving h1 with a new attempt succeeds and fences the old attempt out.
        var a3 = Guid.NewGuid();
        Assert.True(await store.TryBeginAsync("n", ["h1"], a3, CancellationToken.None));
        await Assert.ThrowsAsync<InvalidOperationException>(() =>
            store.CompleteAsync("n", ["h1"], a1, HandoffDeliveryState.Inline, CancellationToken.None));
        await store.CompleteAsync("n", ["h1"], a3, HandoffDeliveryState.Inline, CancellationToken.None);
    }

    [Fact]
    public async Task ConcurrentReserveContentionYieldsAtMostOneWinner()
    {
        await using var provider = CreateProvider();
        var store = provider.GetRequiredService<IHandoffDeliveryStore>();
        string[] batch = ["c1", "c2", "c3"];

        var attempts = Enumerable.Range(0, 16).Select(_ => Guid.NewGuid()).ToArray();
        var results = await Task.WhenAll(attempts.Select(attempt =>
            Task.Run(() => store.TryBeginAsync("race-thread", batch, attempt, CancellationToken.None))));

        Assert.Equal(1, results.Count(won => won));
        var winningAttempt = attempts[Array.IndexOf(results, true)];
        foreach (var id in batch)
        {
            var record = await store.ReadAsync("race-thread", id);
            Assert.NotNull(record);
            Assert.Equal(winningAttempt, record.AttemptId);
            Assert.Equal(HandoffDeliveryState.Pending, record.State);
        }
    }

    public void Dispose() => _temp.Delete(recursive: true);
}
