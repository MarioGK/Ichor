using System.Collections.Concurrent;
using System.Data.Common;
using System.Text;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Queues;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Primitives;
using Noe.Queues.Engine;

namespace Noe.UnitTests.Queues;

public sealed class SqliteQueueEngineTests : IAsyncLifetime
{
    private readonly DirectoryInfo _tempDir = Directory.CreateTempSubdirectory("noe-d05-");
    private readonly FakeTimeProvider _time = new(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
    private readonly TestCommitNotifier _notifier = new();
    private SqliteConnection _connection = null!;
    private TestSqliteWriteExecutor _executor = null!;
    private DeadlineScheduler _scheduler = null!;
    private SqliteQueueEngine _engine = null!;

    public async Task InitializeAsync()
    {
        string dbPath = Path.Combine(_tempDir.FullName, "noe-queue.db");
        _connection = new SqliteConnection(new SqliteConnectionStringBuilder
        {
            DataSource = dbPath,
            Pooling = false
        }.ToString());
        await _connection.OpenAsync();

        await using (var pragma = _connection.CreateCommand())
        {
            pragma.CommandText = """
                PRAGMA page_size=4096;
                PRAGMA auto_vacuum=INCREMENTAL;
                PRAGMA journal_mode=WAL;
                PRAGMA synchronous=FULL;
                PRAGMA foreign_keys=ON;
                """;
            await pragma.ExecuteNonQueryAsync();
        }

        await QueueSchemaInitializer.InitializeAsync(_connection);
        _executor = new TestSqliteWriteExecutor(_connection, _notifier);
        _scheduler = new DeadlineScheduler(_time);
        _engine = new SqliteQueueEngine(
            _executor,
            _notifier,
            _scheduler,
            new QueueEngineOptions
            {
                LeaseOwner = "worker-test-1",
                BackoffBase = TimeSpan.FromSeconds(2),
                BackoffCap = TimeSpan.FromSeconds(10),
                PurgeBatchSize = 5000,
                DedupeReceiptRetention = TimeSpan.FromDays(30)
            },
            _time,
            new Random(42));
    }

    public async Task DisposeAsync()
    {
        _engine.Dispose();
        await _scheduler.DisposeAsync();
        _executor.Dispose();
        await _connection.DisposeAsync();
        if (_tempDir.Exists)
        {
            _tempDir.Delete(recursive: true);
        }
    }

    [Fact]
    public async Task QueueSchema_file_matches_QueueSchemaSql_exact_bytes_and_initializer_is_idempotent()
    {
        string repoRoot = FindRepoRoot();
        string sqlFilePath = Path.Combine(repoRoot, "src", "Noe.Queues", "Sql", "queue.sql");
        Assert.True(File.Exists(sqlFilePath), $"Expected queue.sql at '{sqlFilePath}'.");

        byte[] fileBytes = await File.ReadAllBytesAsync(sqlFilePath);
        byte[] constBytes = Encoding.UTF8.GetBytes(QueueSchemaSql.SchemaSql);
        Assert.Equal(constBytes, fileBytes);

        // Re-running schema initialization must succeed cleanly.
        await QueueSchemaInitializer.InitializeAsync(_connection);

        var objects = new HashSet<string>(StringComparer.Ordinal);
        await using var cmd = _connection.CreateCommand();
        cmd.CommandText = "SELECT name FROM sqlite_master WHERE type IN ('table', 'index');";
        await using var reader = await cmd.ExecuteReaderAsync();
        while (await reader.ReadAsync())
        {
            objects.Add(reader.GetString(0));
        }

        Assert.Contains("queue_items", objects);
        Assert.Contains("dedupe_receipts", objects);
        Assert.Contains("ix_queue_dispatch", objects);
        Assert.Contains("ix_queue_leased", objects);
        Assert.Contains("ix_queue_group_head", objects);
        Assert.Contains("ix_queue_lease_expiry", objects);
        Assert.Contains("ux_queue_idem", objects);
    }

    [Fact]
    public async Task ExplainQueryPlan_has_zero_scans_and_zero_temp_btrees_for_dequeue_idempotency_and_expiry()
    {
        // Seed representative rows first to ensure planner uses the intended indexes.
        var queue = new QueueName("jobs");
        await _engine.EnqueueBatchAsync(queue,
        [
            new EnqueueRequest { PayloadJson = "{\"n\":1}", Priority = 1, OrderingKey = "g1", IdempotencyKey = "k1" },
            new EnqueueRequest { PayloadJson = "{\"n\":2}", Priority = 9, OrderingKey = "g1", IdempotencyKey = "k2" },
            new EnqueueRequest { PayloadJson = "{\"n\":3}", Priority = 5, IdempotencyKey = "k3" }
        ], CancellationToken.None);

        var dequeuePlan = await ExplainAsync(QueueSqlStatements.Dequeue, cmd =>
        {
            cmd.Parameters.AddWithValue("@owner", "worker-1");
            cmd.Parameters.AddWithValue("@token", 1L);
            cmd.Parameters.AddWithValue("@lease_expires_ms", 1000L);
            cmd.Parameters.AddWithValue("@now", 500L);
            cmd.Parameters.AddWithValue("@q", "jobs");
            cmd.Parameters.AddWithValue("@lane", "default");
            cmd.Parameters.AddWithValue("@batch", 4);
        });

        AssertNoScanOrTempBTree(dequeuePlan);
        Assert.Contains(dequeuePlan, line => line.StartsWith("SEARCH queue_items USING INTEGER PRIMARY KEY", StringComparison.Ordinal));
        Assert.Contains(dequeuePlan, line => line.StartsWith("SEARCH q USING COVERING INDEX ix_queue_dispatch", StringComparison.Ordinal));
        Assert.Contains(dequeuePlan, line => line.StartsWith("SEARCH l USING COVERING INDEX ix_queue_leased", StringComparison.Ordinal));
        Assert.Contains(dequeuePlan, line => line.StartsWith("SEARCH h USING INDEX ix_queue_group_head", StringComparison.Ordinal));

        var idemPlan = await ExplainAsync(QueueSqlStatements.LookupByIdempotencyKey, cmd =>
        {
            cmd.Parameters.AddWithValue("@q", "jobs");
            cmd.Parameters.AddWithValue("@idem", "k1");
        });

        AssertNoScanOrTempBTree(idemPlan);
        Assert.Contains(idemPlan, line => line.StartsWith("SEARCH queue_items USING INDEX ux_queue_idem", StringComparison.Ordinal));

        var expiryPlan = await ExplainAsync(QueueSqlStatements.RecoverExpiredLeases, cmd =>
        {
            cmd.Parameters.AddWithValue("@now", 1000L);
        });

        AssertNoScanOrTempBTree(expiryPlan);
        Assert.Contains(expiryPlan, line =>
            line.StartsWith("SEARCH queue_items USING INDEX ix_queue_lease_expiry", StringComparison.Ordinal) ||
            line.StartsWith("SEARCH queue_items USING COVERING INDEX ix_queue_lease_expiry", StringComparison.Ordinal));

        var groupHeadPlan = await ExplainAsync(QueueSqlStatements.SelectEligibleGroupHead, cmd =>
        {
            cmd.Parameters.AddWithValue("@q", "jobs");
            cmd.Parameters.AddWithValue("@okey", "g1");
        });

        AssertNoScanOrTempBTree(groupHeadPlan);
        Assert.Contains(groupHeadPlan, line => line.StartsWith("SEARCH h USING INDEX ix_queue_group_head", StringComparison.Ordinal));
        Assert.Contains(groupHeadPlan, line => line.StartsWith("SEARCH l USING COVERING INDEX ix_queue_leased", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Dequeue_orders_by_priority_desc_then_seq_asc_and_preserves_metadata()
    {
        var queue = new QueueName("jobs");
        var actor = new UserId("user-42");

        var r1 = await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"id\":\"low-1\"}",
            Priority = 1
        }, CancellationToken.None);
        var r2 = await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"id\":\"high-1\"}",
            Priority = 10,
            AuthorityTerm = new AuthorityTerm(7),
            ActorUserId = actor,
            RunAs = "bot:coding",
            CorrelationId = "corr-123",
            MaxAttempts = 5
        }, CancellationToken.None);
        var r3 = await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"id\":\"high-2\"}",
            Priority = 10
        }, CancellationToken.None);
        var r4 = await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"id\":\"mid-1\"}",
            Priority = 5
        }, CancellationToken.None);

        Assert.True(r1.Seq < r2.Seq && r2.Seq < r3.Seq && r3.Seq < r4.Seq);

        var leases = await _engine.DequeueAsync(queue, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);

        Assert.Equal(4, leases.Count);
        Assert.Equal(["{\"id\":\"high-1\"}", "{\"id\":\"high-2\"}", "{\"id\":\"mid-1\"}", "{\"id\":\"low-1\"}"],
            leases.Select(l => l.PayloadJson).ToArray());

        var high1 = leases[0];
        Assert.Equal(r2.ItemId, high1.Id);
        Assert.Equal(r2.Seq, high1.Seq);
        Assert.Equal(r2.PayloadDigest, high1.PayloadDigest);
        Assert.Equal(1, high1.Attempt);
        Assert.Equal(5, high1.MaxAttempts);
        Assert.Equal("worker-test-1", high1.LeaseOwner);
        Assert.Equal(new AuthorityTerm(7), high1.AuthorityTerm);
        Assert.Equal(actor, high1.ActorUserId);
        Assert.Equal("bot:coding", high1.RunAs);
        Assert.Equal("corr-123", high1.CorrelationId);
        Assert.Equal(_time.GetUtcNow().AddSeconds(30), high1.LeaseExpiresAt);
    }

    [Fact]
    public async Task PerGroupFifo_leases_at_most_one_per_ordering_key_and_unblocks_tail_after_ack()
    {
        var queue = new QueueName("effects");

        // Group "thread:1" has low-priority head (seq 1) and high-priority tail (seq 2).
        // Group "thread:2" has seq 3. Unordered item has seq 4.
        await _engine.EnqueueBatchAsync(queue,
        [
            new EnqueueRequest { PayloadJson = "{\"seq\":1}", Priority = 1, OrderingKey = "thread:1" },
            new EnqueueRequest { PayloadJson = "{\"seq\":2}", Priority = 100, OrderingKey = "thread:1" },
            new EnqueueRequest { PayloadJson = "{\"seq\":3}", Priority = 5, OrderingKey = "thread:2" },
            new EnqueueRequest { PayloadJson = "{\"seq\":4}", Priority = 50, OrderingKey = null }
        ], CancellationToken.None);

        var firstBatch = await _engine.DequeueAsync(queue, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);

        // Must lease seq 4 (prio 50), seq 3 (prio 5), seq 1 (prio 1); seq 2 (prio 100) MUST remain blocked behind seq 1!
        Assert.Equal(3, firstBatch.Count);
        Assert.Equal(["{\"seq\":4}", "{\"seq\":3}", "{\"seq\":1}"], firstBatch.Select(l => l.PayloadJson).ToArray());

        // Another dequeue while seq 1 is still leased must return empty.
        var blocked = await _engine.DequeueAsync(queue, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        Assert.Empty(blocked);

        // Ack seq 1 -> now seq 2 becomes eligible immediately.
        Assert.True(await _engine.AckAsync(firstBatch[2], CancellationToken.None));

        var secondBatch = await _engine.DequeueAsync(queue, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        var tail = Assert.Single(secondBatch);
        Assert.Equal("{\"seq\":2}", tail.PayloadJson);
        Assert.Equal("thread:1", tail.OrderingKey);
    }

    [Fact]
    public async Task Lanes_and_queues_are_isolated()
    {
        var q1 = new QueueName("effects");
        var q2 = new QueueName("inbox");

        await _engine.EnqueueAsync(q1, new EnqueueRequest { PayloadJson = "{\"lane\":\"control\"}", Lane = QueueLane.Control }, CancellationToken.None);
        await _engine.EnqueueAsync(q1, new EnqueueRequest { PayloadJson = "{\"lane\":\"turns\"}", Lane = QueueLane.Turns }, CancellationToken.None);
        await _engine.EnqueueAsync(q2, new EnqueueRequest { PayloadJson = "{\"lane\":\"control-q2\"}", Lane = QueueLane.Control }, CancellationToken.None);

        var q1Turns = await _engine.DequeueAsync(q1, QueueLane.Turns, 10, TimeSpan.FromSeconds(10), CancellationToken.None);
        var turnsLease = Assert.Single(q1Turns);
        Assert.Equal(QueueLane.Turns, turnsLease.Lane);
        Assert.Equal("{\"lane\":\"turns\"}", turnsLease.PayloadJson);

        var q1Titles = await _engine.DequeueAsync(q1, QueueLane.Titles, 10, TimeSpan.FromSeconds(10), CancellationToken.None);
        Assert.Empty(q1Titles);

        var q1Control = await _engine.DequeueAsync(q1, QueueLane.Control, 10, TimeSpan.FromSeconds(10), CancellationToken.None);
        Assert.Equal("{\"lane\":\"control\"}", Assert.Single(q1Control).PayloadJson);

        var q2Control = await _engine.DequeueAsync(q2, QueueLane.Control, 10, TimeSpan.FromSeconds(10), CancellationToken.None);
        Assert.Equal("{\"lane\":\"control-q2\"}", Assert.Single(q2Control).PayloadJson);
    }

    [Fact]
    public async Task Idempotency_allows_multiple_null_keys_dedupes_same_digest_and_detects_conflict()
    {
        var queue = new QueueName("inbox");

        // Multiple NULL idempotency keys never collide, even with identical payloads.
        var null1 = await _engine.EnqueueAsync(queue, new EnqueueRequest { PayloadJson = "{\"same\":true}" }, CancellationToken.None);
        var null2 = await _engine.EnqueueAsync(queue, new EnqueueRequest { PayloadJson = "{\"same\":true}" }, CancellationToken.None);
        Assert.Equal(EnqueueStatus.Enqueued, null1.Status);
        Assert.Equal(EnqueueStatus.Enqueued, null2.Status);
        Assert.NotEqual(null1.ItemId, null2.ItemId);

        // First keyed enqueue succeeds.
        var keyed = await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"delivery\":1}",
            IdempotencyKey = "gh:delivery-1"
        }, CancellationToken.None);
        Assert.Equal(EnqueueStatus.Enqueued, keyed.Status);

        // Identical payload deduplicates and returns existing item metadata.
        var duplicate = await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"delivery\":1}",
            IdempotencyKey = "gh:delivery-1"
        }, CancellationToken.None);
        Assert.Equal(EnqueueStatus.Deduplicated, duplicate.Status);
        Assert.Equal(keyed.ItemId, duplicate.ItemId);
        Assert.Equal(keyed.Seq, duplicate.Seq);
        Assert.Equal(keyed.PayloadDigest, duplicate.PayloadDigest);

        // Different payload under same key returns IdempotencyConflict.
        var conflict = await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"delivery\":1,\"tampered\":true}",
            IdempotencyKey = "gh:delivery-1"
        }, CancellationToken.None);
        Assert.Equal(EnqueueStatus.IdempotencyConflict, conflict.Status);
        Assert.Equal(keyed.ItemId, conflict.ItemId);
        Assert.Equal(keyed.PayloadDigest, conflict.PayloadDigest);
        Assert.NotNull(conflict.ErrorMessage);

        // Same key inside void Enqueue(IWriteUnit, ...) deduplicates silently on same digest and throws on conflict.
        await _executor.ExecuteAsync((unit, _) =>
        {
            _engine.Enqueue(unit, queue, new EnqueueRequest
            {
                PayloadJson = "{\"delivery\":1}",
                IdempotencyKey = "gh:delivery-1"
            });
            return ValueTask.FromResult(true);
        });

        await Assert.ThrowsAsync<QueueIdempotencyConflictException>(async () =>
            await _executor.ExecuteAsync((unit, _) =>
            {
                _engine.Enqueue(unit, queue, new EnqueueRequest
                {
                    PayloadJson = "{\"delivery\":999}",
                    IdempotencyKey = "gh:delivery-1"
                });
                return ValueTask.FromResult(true);
            }));

        // Same key on a different queue does not collide.
        var otherQueue = await _engine.EnqueueAsync(new QueueName("events"), new EnqueueRequest
        {
            PayloadJson = "{\"delivery\":999}",
            IdempotencyKey = "gh:delivery-1"
        }, CancellationToken.None);
        Assert.Equal(EnqueueStatus.Enqueued, otherQueue.Status);
    }

    [Fact]
    public async Task LeaseToken_fencing_prevents_stale_ack_nack_and_extend()
    {
        // Use an independent scheduler clock here so explicit RecoverExpiredLeasesAsync is tested deterministically.
        await using var manualScheduler = new DeadlineScheduler(new FakeTimeProvider(_time.GetUtcNow()));
        using var manualEngine = new SqliteQueueEngine(
            _executor,
            _notifier,
            manualScheduler,
            new QueueEngineOptions { LeaseOwner = "worker-fencing" },
            _time,
            new Random(42));

        var queue = new QueueName("jobs");
        await manualEngine.EnqueueAsync(queue, new EnqueueRequest { PayloadJson = "{\"job\":1}", MaxAttempts = 5 }, CancellationToken.None);

        var lease1 = Assert.Single(await manualEngine.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(10), CancellationToken.None));

        // Advance past visibility timeout and recover lease explicitly.
        _time.Advance(TimeSpan.FromSeconds(11));
        var recovered = await manualEngine.RecoverExpiredLeasesAsync();
        Assert.Equal(QueueStatus.Ready, Assert.Single(recovered).NewStatus);

        // Re-lease with a new strictly higher lease token.
        var lease2 = Assert.Single(await manualEngine.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(10), CancellationToken.None));
        Assert.True(lease2.LeaseToken > lease1.LeaseToken);
        Assert.Equal(2, lease2.Attempt);

        // Stale lease1 must fail all fenced operations.
        Assert.False(await manualEngine.ExtendAsync(lease1, TimeSpan.FromSeconds(30), CancellationToken.None));
        Assert.Equal(NackOutcome.LeaseLost, await manualEngine.NackAsync(lease1, new QueueFailure("stale"), CancellationToken.None));
        Assert.False(await manualEngine.AckAsync(lease1, CancellationToken.None));

        // Active lease2 succeeds on extend and ack.
        Assert.True(await manualEngine.ExtendAsync(lease2, TimeSpan.FromSeconds(60), CancellationToken.None));
        Assert.True(await manualEngine.AckAsync(lease2, CancellationToken.None));

        // Double-ack returns false.
        Assert.False(await manualEngine.AckAsync(lease2, CancellationToken.None));
    }

    [Fact]
    public async Task Nack_applies_deterministic_exponential_backoff_jitter_dead_letters_and_supports_replay()
    {
        var queue = new QueueName("jobs");
        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"retry\":true}",
            MaxAttempts = 4
        }, CancellationToken.None);

        // Compute expected deterministic delays with matching seed 42 (base=2s, cap=10s).
        var expectedRng = new Random(42);
        long ExpectedDelayMs(int attempt)
        {
            double bounded = Math.Min(2000.0 * Math.Pow(2.0, attempt - 1), 10000.0);
            return (long)Math.Round(bounded * (0.5 + (0.5 * expectedRng.NextDouble())), MidpointRounding.AwayFromZero);
        }

        // Attempts 1, 2, 3 requeue with exponential jittered backoff.
        for (int attempt = 1; attempt <= 3; attempt++)
        {
            var lease = Assert.Single(await _engine.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
            Assert.Equal(attempt, lease.Attempt);

            long expectedMs = ExpectedDelayMs(attempt);
            var outcome = await _engine.NackAsync(lease, new QueueFailure("transient", Code: "E_TEMP"), CancellationToken.None);
            Assert.Equal(NackOutcome.Requeued, outcome);

            // Not visible 1 ms before backoff expires.
            if (expectedMs > 1)
            {
                _time.Advance(TimeSpan.FromMilliseconds(expectedMs - 1));
                Assert.Empty(await _engine.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
                _time.Advance(TimeSpan.FromMilliseconds(1));
            }
            else
            {
                _time.Advance(TimeSpan.FromMilliseconds(expectedMs));
            }
        }

        // Attempt 4 hits max_attempts -> dead-lettered.
        var finalLease = Assert.Single(await _engine.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
        Assert.Equal(4, finalLease.Attempt);
        var deadOutcome = await _engine.NackAsync(finalLease, new QueueFailure("fatal", Code: "E_FATAL", Detail: "exhausted"), CancellationToken.None);
        Assert.Equal(NackOutcome.DeadLettered, deadOutcome);

        // Dead item is not dequeued, appears in dead-letter list.
        Assert.Empty(await _engine.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
        var deadItems = await _engine.ListDeadLettersAsync(queue);
        var dead = Assert.Single(deadItems);
        Assert.Equal(finalLease.Id, dead.Id);
        Assert.Equal("E_FATAL: fatal (exhausted)", dead.LastError);

        // Replay dead-letter resets attempts to 0 and makes item ready again.
        Assert.True(await _engine.ReplayDeadLetterAsync(dead.Id));
        var replayed = Assert.Single(await _engine.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
        Assert.Equal(dead.Id, replayed.Id);
        Assert.Equal(1, replayed.Attempt);

        // Permanent failure dead-letters immediately even on attempt 1.
        Assert.Equal(NackOutcome.DeadLettered,
            await _engine.NackAsync(replayed, new QueueFailure("permanent error", Permanent: true), CancellationToken.None));
    }

    [Fact]
    public async Task CancelByKey_cancels_ready_and_unblocks_group_but_does_not_cancel_leased()
    {
        var queue = new QueueName("notifications");

        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"step\":1}",
            IdempotencyKey = "esc-1",
            OrderingKey = "user:1"
        }, CancellationToken.None);
        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"step\":2}",
            IdempotencyKey = "esc-2",
            OrderingKey = "user:1"
        }, CancellationToken.None);

        // Cancel ready head -> returns true and unblocks tail.
        Assert.True(await _engine.CancelByKeyAsync(queue, "esc-1", CancellationToken.None));
        Assert.False(await _engine.CancelByKeyAsync(queue, "esc-1", CancellationToken.None));

        // Dequeue now immediately gets step 2.
        var lease2 = Assert.Single(await _engine.DequeueAsync(queue, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None));
        Assert.Equal("{\"step\":2}", lease2.PayloadJson);

        // Leased item cannot be cancelled by key.
        Assert.False(await _engine.CancelByKeyAsync(queue, "esc-2", CancellationToken.None));
        Assert.True(await _engine.AckAsync(lease2, CancellationToken.None));
    }

    [Fact]
    public async Task PurgeCompleted_respects_batch_limit_and_preserves_dedupe_receipts_until_expiry()
    {
        var queue = new QueueName("inbox");

        for (int i = 0; i < 4; i++)
        {
            await _engine.EnqueueAsync(queue, new EnqueueRequest
            {
                PayloadJson = $"{{\"i\":{i}}}",
                IdempotencyKey = $"key-{i}"
            }, CancellationToken.None);
        }

        // Complete first 3 items at t=0.
        var leases = await _engine.DequeueAsync(queue, QueueLane.Default, 3, TimeSpan.FromSeconds(30), CancellationToken.None);
        foreach (var lease in leases)
        {
            Assert.True(await _engine.AckAsync(lease, CancellationToken.None));
        }

        // Advance 2 hours; purge with maxRows=2 should delete exactly 2 of the 3 completed rows.
        _time.Advance(TimeSpan.FromHours(2));
        DateTimeOffset cutoff = _time.GetUtcNow().AddHours(-1);

        int purged1 = await _engine.PurgeCompletedAsync(cutoff, maxRows: 2);
        Assert.Equal(2, purged1);

        int purged2 = await _engine.PurgeCompletedAsync(cutoff, maxRows: 10);
        Assert.Equal(1, purged2);

        // Remaining ready item (key-3) was NOT purged.
        var remaining = await _engine.DequeueAsync(queue, QueueLane.Default, 10, TimeSpan.FromSeconds(30), CancellationToken.None);
        Assert.Equal("key-3", Assert.Single(remaining).IdempotencyKey);

        // Purged key-0 is now backed by dedupe_receipts!
        var receipt = await _engine.TryGetDedupeReceiptAsync(queue.Value, "key-0");
        Assert.NotNull(receipt);
        Assert.Equal("done", receipt.Outcome);

        // Re-enqueuing purged key-0 with same payload deduplicates; different payload conflicts!
        var deduped = await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"i\":0}",
            IdempotencyKey = "key-0"
        }, CancellationToken.None);
        Assert.Equal(EnqueueStatus.Deduplicated, deduped.Status);

        var conflict = await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"i\":999}",
            IdempotencyKey = "key-0"
        }, CancellationToken.None);
        Assert.Equal(EnqueueStatus.IdempotencyConflict, conflict.Status);

        // Advance past 30-day dedupe receipt retention -> purge receipts -> key-0 can be used again.
        _time.Advance(TimeSpan.FromDays(31));
        int expiredPurged = await _engine.PurgeExpiredDedupeReceiptsAsync();
        Assert.Equal(3, expiredPurged);
        Assert.Null(await _engine.TryGetDedupeReceiptAsync(queue.Value, "key-0"));

        var reEnqueued = await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"i\":999}",
            IdempotencyKey = "key-0"
        }, CancellationToken.None);
        Assert.Equal(EnqueueStatus.Enqueued, reEnqueued.Status);
    }

    [Fact]
    public async Task RecoverExpiredLeases_dead_letters_at_max_attempts()
    {
        // Use an independent scheduler clock here so explicit RecoverExpiredLeasesAsync is tested deterministically.
        await using var manualScheduler = new DeadlineScheduler(new FakeTimeProvider(_time.GetUtcNow()));
        using var manualEngine = new SqliteQueueEngine(
            _executor,
            _notifier,
            manualScheduler,
            new QueueEngineOptions { LeaseOwner = "worker-recover" },
            _time,
            new Random(42));

        var queue = new QueueName("jobs");
        await manualEngine.EnqueueAsync(queue, new EnqueueRequest { PayloadJson = "{\"once\":true}", MaxAttempts = 1 }, CancellationToken.None);

        var lease = Assert.Single(await manualEngine.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(5), CancellationToken.None));
        Assert.Equal(1, lease.Attempt);

        _time.Advance(TimeSpan.FromSeconds(6));
        var recovered = await manualEngine.RecoverExpiredLeasesAsync();
        var rec = Assert.Single(recovered);
        Assert.Equal(lease.Id, rec.Id);
        Assert.Equal(QueueStatus.Dead, rec.NewStatus);
        Assert.Empty(await manualEngine.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(5), CancellationToken.None));
    }

    [Fact]
    public async Task EnqueueBatch_handles_mixed_enqueued_deduplicated_conflict_and_notify_topic()
    {
        var queue = new QueueName("inbox");
        var customTopic = new TopicKey("custom:webhook:1");
        var waitCustom = _notifier.WaitAsync(TopicSet.From(customTopic), 0, CancellationToken.None).AsTask();

        var results = await _engine.EnqueueBatchAsync(queue,
        [
            new EnqueueRequest { PayloadJson = "{\"id\":1}", IdempotencyKey = "k-batch", NotifyTopic = customTopic },
            new EnqueueRequest { PayloadJson = "{\"id\":1}", IdempotencyKey = "k-batch" },
            new EnqueueRequest { PayloadJson = "{\"id\":2}", IdempotencyKey = "k-batch" },
            new EnqueueRequest { PayloadJson = "{\"id\":3}" }
        ], CancellationToken.None);

        Assert.Equal(4, results.Count);
        Assert.Equal(EnqueueStatus.Enqueued, results[0].Status);
        Assert.Equal(EnqueueStatus.Deduplicated, results[1].Status);
        Assert.Equal(results[0].ItemId, results[1].ItemId);
        Assert.Equal(EnqueueStatus.IdempotencyConflict, results[2].Status);
        Assert.Equal(EnqueueStatus.Enqueued, results[3].Status);

        long customSeq = await waitCustom.WaitAsync(TimeSpan.FromSeconds(2));
        Assert.True(customSeq > 0);
    }

    [Fact]
    public async Task DedupeReceipts_record_lookup_and_expire_cleanly()
    {
        var digest = Sha256Digest.Compute("{\"ok\":true}");
        await _engine.RecordDedupeReceiptAsync("github", "deliv-1", digest, "accepted", resultRef: "evt-1", retention: TimeSpan.FromDays(30));

        var found = await _engine.TryGetDedupeReceiptAsync("github", "deliv-1");
        Assert.NotNull(found);
        Assert.Equal(digest, found.PayloadDigest);
        Assert.Equal("accepted", found.Outcome);
        Assert.Equal("evt-1", found.ResultRef);

        // Active receipt is not overwritten before expiry.
        var digest2 = Sha256Digest.Compute("{\"ok\":false}");
        await _engine.RecordDedupeReceiptAsync("github", "deliv-1", digest2, "other", resultRef: "evt-2", retention: TimeSpan.FromDays(30));
        var stillOriginal = await _engine.TryGetDedupeReceiptAsync("github", "deliv-1");
        Assert.NotNull(stillOriginal);
        Assert.Equal(digest, stillOriginal.PayloadDigest);

        // After expiry, lookup returns null and upsert replaces cleanly.
        _time.Advance(TimeSpan.FromDays(31));
        Assert.Null(await _engine.TryGetDedupeReceiptAsync("github", "deliv-1"));

        await _engine.RecordDedupeReceiptAsync("github", "deliv-1", digest2, "reused", resultRef: "evt-2", retention: TimeSpan.FromDays(30));
        var replaced = await _engine.TryGetDedupeReceiptAsync("github", "deliv-1");
        Assert.NotNull(replaced);
        Assert.Equal(digest2, replaced.PayloadDigest);
        Assert.Equal("reused", replaced.Outcome);
    }

    [Fact]
    public async Task ConsumeAsync_wakes_promptly_on_enqueue_and_on_group_head_ack_without_polling()
    {
        var queue = new QueueName("events");
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var received = new List<QueueLease>();
        var firstReceived = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var secondReceived = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var consumerTask = Task.Run(async () =>
        {
            await foreach (var lease in _engine.ConsumeAsync(queue, QueueLane.Default, new ConsumeOptions
            {
                MaxBatch = 4,
                VisibilityTimeout = TimeSpan.FromSeconds(30),
                OwnerId = "consumer-A"
            }, cts.Token))
            {
                received.Add(lease);
                if (received.Count == 1)
                {
                    firstReceived.TrySetResult();
                }
                else if (received.Count == 2)
                {
                    secondReceived.TrySetResult();
                    break;
                }
            }
        }, cts.Token);

        // Give consumer a brief moment to enter CommitNotifier.WaitAsync on empty queue.
        await _notifier.WaitForSubscriberAsync(SqliteQueueEngine.QueueTopic(queue, QueueLane.Default), cts.Token);

        // Enqueue two items in the same ordering group inside a single transaction.
        await _engine.EnqueueBatchAsync(queue,
        [
            new EnqueueRequest { PayloadJson = "{\"order\":1}", OrderingKey = "proj:1" },
            new EnqueueRequest { PayloadJson = "{\"order\":2}", OrderingKey = "proj:1" }
        ], cts.Token);

        await firstReceived.Task.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
        Assert.Single(received);
        Assert.Equal("{\"order\":1}", received[0].PayloadJson);
        Assert.Equal("consumer-A", received[0].LeaseOwner);

        // Tail must still be blocked while head is leased.
        Assert.False(secondReceived.Task.IsCompleted);

        // Acking the head wakes ConsumeAsync to immediately pull the tail!
        Assert.True(await _engine.AckAsync(received[0], cts.Token));
        await secondReceived.Task.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
        await consumerTask.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);

        Assert.Equal(2, received.Count);
        Assert.Equal("{\"order\":2}", received[1].PayloadJson);
    }

    [Fact]
    public async Task DeadlineScheduler_wakes_on_future_visible_at_rearms_earlier_deadline_and_recovers_expired_leases()
    {
        var queue = new QueueName("timers");
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));

        // Enqueue a 30s delayed item FIRST, then an earlier 5s delayed item to verify early re-arm!
        DateTimeOffset t0 = _time.GetUtcNow();
        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"due\":\"30s\"}",
            NotBefore = t0.AddSeconds(30)
        }, cts.Token);

        Assert.Equal(t0.AddSeconds(30).ToUnixTimeMilliseconds(), _scheduler.NextDeadlineMs);

        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"due\":\"5s\"}",
            NotBefore = t0.AddSeconds(5)
        }, cts.Token);

        Assert.Equal(t0.AddSeconds(5).ToUnixTimeMilliseconds(), _scheduler.NextDeadlineMs);

        var arrived = new ConcurrentQueue<QueueLease>();
        var got5s = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var got5sRedelivered = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var got30s = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var consumerTask = Task.Run(async () =>
        {
            await foreach (var lease in _engine.ConsumeAsync(queue, QueueLane.Default, new ConsumeOptions
            {
                MaxBatch = 4,
                VisibilityTimeout = TimeSpan.FromSeconds(10)
            }, cts.Token))
            {
                arrived.Enqueue(lease);
                if (lease.PayloadJson == "{\"due\":\"5s\"}" && lease.Attempt == 1)
                {
                    // Intentionally do NOT ack attempt 1 so its 10s lease expires at t0+15s!
                    got5s.TrySetResult();
                }
                else if (lease.PayloadJson == "{\"due\":\"5s\"}" && lease.Attempt == 2)
                {
                    await _engine.AckAsync(lease, cts.Token);
                    got5sRedelivered.TrySetResult();
                }
                else if (lease.PayloadJson == "{\"due\":\"30s\"}")
                {
                    await _engine.AckAsync(lease, cts.Token);
                    got30s.TrySetResult();
                    break;
                }
            }
        }, cts.Token);

        await _notifier.WaitForSubscriberAsync(SqliteQueueEngine.QueueTopic(queue, QueueLane.Default), cts.Token);

        // Advance 4s -> nothing due yet.
        _time.Advance(TimeSpan.FromSeconds(4));
        Assert.Empty(arrived);

        // Advance 1s (total 5s) -> 5s item wakes consumer!
        _time.Advance(TimeSpan.FromSeconds(1));
        await got5s.Task.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);

        // Advance 10s (total 15s) -> 5s item's 10s visibility lease expires, DeadlineScheduler recovers it automatically!
        _time.Advance(TimeSpan.FromSeconds(10));
        await got5sRedelivered.Task.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);

        // Advance 15s (total 30s) -> 30s delayed item wakes consumer!
        _time.Advance(TimeSpan.FromSeconds(15));
        await got30s.Task.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);

        await consumerTask.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
    }

    [Fact]
    public async Task SeedDeadlinesAsync_recovers_persisted_future_deadlines_across_restarts()
    {
        var queue = new QueueName("persisted");
        DateTimeOffset t0 = _time.GetUtcNow();

        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"step\":\"first\"}",
            NotBefore = t0.AddSeconds(10)
        }, CancellationToken.None);
        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            PayloadJson = "{\"step\":\"second\"}",
            NotBefore = t0.AddSeconds(25)
        }, CancellationToken.None);

        // Simulate process restart with a brand new DeadlineScheduler and SqliteQueueEngine.
        _engine.Dispose();
        await _scheduler.DisposeAsync();

        var restartedNotifier = new TestCommitNotifier();
        var restartedExecutor = new TestSqliteWriteExecutor(_connection, restartedNotifier);
        await using var restartedScheduler = new DeadlineScheduler(_time);
        using var restartedEngine = new SqliteQueueEngine(
            restartedExecutor,
            restartedNotifier,
            restartedScheduler,
            new QueueEngineOptions { LeaseOwner = "restarted-worker" },
            _time);

        await restartedEngine.SeedDeadlinesAsync();
        Assert.Equal(t0.AddSeconds(10).ToUnixTimeMilliseconds(), restartedScheduler.NextDeadlineMs);

        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var delivered = new List<string>();
        var gotFirst = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var gotSecond = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);

        var consumer = Task.Run(async () =>
        {
            await foreach (var lease in restartedEngine.ConsumeAsync(queue, QueueLane.Default, new ConsumeOptions
            {
                MaxBatch = 4,
                VisibilityTimeout = TimeSpan.FromSeconds(30)
            }, cts.Token))
            {
                delivered.Add(lease.PayloadJson);
                await restartedEngine.AckAsync(lease, cts.Token);
                if (delivered.Count == 1)
                {
                    gotFirst.TrySetResult();
                }
                else if (delivered.Count == 2)
                {
                    gotSecond.TrySetResult();
                    break;
                }
            }
        }, cts.Token);

        await restartedNotifier.WaitForSubscriberAsync(SqliteQueueEngine.QueueTopic(queue, QueueLane.Default), cts.Token);

        // Advancing 10s fires the first seeded deadline AND automatically seeds the second (25s) deadline!
        _time.Advance(TimeSpan.FromSeconds(10));
        await gotFirst.Task.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);

        _time.Advance(TimeSpan.FromSeconds(15));
        await gotSecond.Task.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);

        await consumer.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
        Assert.Equal(["{\"step\":\"first\"}", "{\"step\":\"second\"}"], delivered);
        restartedExecutor.Dispose();
    }

    [Fact]
    public async Task Expired_lease_rejects_ack_nack_and_extend_even_before_recovery_runs()
    {
        // Independent scheduler clock ensures lease recovery does not fire automatically.
        await using var manualScheduler = new DeadlineScheduler(new FakeTimeProvider(_time.GetUtcNow()));
        using var manualEngine = new SqliteQueueEngine(
            _executor,
            _notifier,
            manualScheduler,
            new QueueEngineOptions { LeaseOwner = "worker-expiry-fence" },
            _time,
            new Random(42));

        var queue = new QueueName("expiry-fence");
        await manualEngine.EnqueueBatchAsync(queue,
        [
            new EnqueueRequest { PayloadJson = "{\"op\":\"ack\"}", MaxAttempts = 5 },
            new EnqueueRequest { PayloadJson = "{\"op\":\"nack\"}", MaxAttempts = 5 },
            new EnqueueRequest { PayloadJson = "{\"op\":\"extend\"}", MaxAttempts = 5 }
        ], CancellationToken.None);

        var leases = await manualEngine.DequeueAsync(queue, QueueLane.Default, 3, TimeSpan.FromSeconds(10), CancellationToken.None);
        Assert.Equal(3, leases.Count);

        // Advance exactly to lease_expires_ms (expired: lease_expires_ms <= now) WITHOUT running recovery.
        _time.Advance(TimeSpan.FromSeconds(10));

        Assert.False(await manualEngine.AckAsync(leases[0], CancellationToken.None));
        Assert.Equal(NackOutcome.LeaseLost, await manualEngine.NackAsync(leases[1], new QueueFailure("late"), CancellationToken.None));
        Assert.False(await manualEngine.ExtendAsync(leases[2], TimeSpan.FromSeconds(30), CancellationToken.None));

        // Recovery still finds and recovers all 3 expired leases cleanly.
        var recovered = await manualEngine.RecoverExpiredLeasesAsync();
        Assert.Equal(3, recovered.Count);
        Assert.All(recovered, r => Assert.Equal(QueueStatus.Ready, r.NewStatus));
    }

    [Fact]
    public async Task LeaseToken_is_never_reused_after_recovery_and_restart_even_at_same_timestamp()
    {
        await using var manualScheduler1 = new DeadlineScheduler(new FakeTimeProvider(_time.GetUtcNow()));
        using var engine1 = new SqliteQueueEngine(
            _executor,
            _notifier,
            manualScheduler1,
            new QueueEngineOptions { LeaseOwner = "worker-before-restart", BackoffBase = TimeSpan.Zero, BackoffCap = TimeSpan.Zero },
            _time,
            new Random(42));

        var queue = new QueueName("token-restart");
        await engine1.EnqueueAsync(queue, new EnqueueRequest { PayloadJson = "{\"job\":\"recover-restart\"}", MaxAttempts = 5 }, CancellationToken.None);

        var lease1 = Assert.Single(await engine1.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(10), CancellationToken.None));

        // Advance past lease expiry and recover (clears lease_token = NULL in queue_items).
        _time.Advance(TimeSpan.FromSeconds(11));
        var recovered = await engine1.RecoverExpiredLeasesAsync();
        Assert.Single(recovered);

        // Simulate process restart with a fresh engine at the SAME clock instant.
        engine1.Dispose();
        await manualScheduler1.DisposeAsync();

        await using var manualScheduler2 = new DeadlineScheduler(new FakeTimeProvider(_time.GetUtcNow()));
        using var engine2 = new SqliteQueueEngine(
            _executor,
            _notifier,
            manualScheduler2,
            new QueueEngineOptions { LeaseOwner = "worker-after-restart", BackoffBase = TimeSpan.Zero, BackoffCap = TimeSpan.Zero },
            _time,
            new Random(42));

        var lease2 = Assert.Single(await engine2.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(10), CancellationToken.None));
        Assert.True(lease2.LeaseToken > lease1.LeaseToken,
            $"Expected restarted lease token {lease2.LeaseToken} > prior token {lease1.LeaseToken}.");

        // Stale lease1 from before restart MUST fail fenced operations against lease2.
        Assert.False(await engine2.AckAsync(lease1, CancellationToken.None));
        Assert.Equal(NackOutcome.LeaseLost, await engine2.NackAsync(lease1, new QueueFailure("stale"), CancellationToken.None));
        Assert.False(await engine2.ExtendAsync(lease1, TimeSpan.FromSeconds(30), CancellationToken.None));

        // Nack lease2 (clears lease_token = NULL again) and restart immediately WITHOUT advancing the clock at all!
        Assert.Equal(NackOutcome.Requeued, await engine2.NackAsync(lease2, new QueueFailure("retry", RetryAfter: TimeSpan.Zero), CancellationToken.None));
        engine2.Dispose();
        await manualScheduler2.DisposeAsync();

        await using var manualScheduler3 = new DeadlineScheduler(new FakeTimeProvider(_time.GetUtcNow()));
        using var engine3 = new SqliteQueueEngine(
            _executor,
            _notifier,
            manualScheduler3,
            new QueueEngineOptions { LeaseOwner = "worker-after-second-restart" },
            _time,
            new Random(42));

        var lease3 = Assert.Single(await engine3.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(10), CancellationToken.None));
        Assert.True(lease3.LeaseToken > lease2.LeaseToken,
            $"Expected third lease token {lease3.LeaseToken} > second token {lease2.LeaseToken} even at identical timestamp.");
        Assert.False(await engine3.AckAsync(lease2, CancellationToken.None));
        Assert.True(await engine3.AckAsync(lease3, CancellationToken.None));
    }

    [Fact]
    public async Task StartupHostedService_recovers_expired_leases_and_seeds_future_deadlines_on_fresh_engine_startup()
    {
        var dataDir = Directory.CreateTempSubdirectory("noe-h6-startup-");
        try
        {
            var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 16, 0, 0, TimeSpan.Zero));
            var queue = new QueueName("startup-recovery");

            // Boot 1: persist a 5s lease, a 30s lease, and a future delayed item (+25s), then "crash" (dispose sp1).
            await using (var sp1 = new ServiceCollection()
                .AddSingleton<TimeProvider>(clock)
                .AddNoeSqliteWriters(dataDir.FullName, new SqliteWriterOptions { MaxBatchDelay = TimeSpan.Zero })
                .AddNoeQueueEngine(o => o.EnableStartupRecovery = false)
                .BuildServiceProvider())
            {
                var writer1 = sp1.GetRequiredService<ISqliteWriteExecutor>();
                await writer1.ExecuteAsync(async (unit, ct) =>
                {
                    await QueueSchemaInitializer.InitializeAsync(unit.Connection, unit.Transaction, ct);
                    return true;
                });

                var engine1 = sp1.GetRequiredService<SqliteQueueEngine>();
                await engine1.EnqueueAsync(queue, new EnqueueRequest { PayloadJson = "{\"kind\":\"expired-before-restart\"}", MaxAttempts = 5 }, CancellationToken.None);
                await engine1.EnqueueAsync(queue, new EnqueueRequest { PayloadJson = "{\"kind\":\"future-delayed\"}", NotBefore = clock.GetUtcNow().AddSeconds(25), MaxAttempts = 5 }, CancellationToken.None);

                // Lease the first item with a 5s visibility timeout.
                var expiredLease = Assert.Single(await engine1.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(5), CancellationToken.None));
                Assert.Equal("{\"kind\":\"expired-before-restart\"}", expiredLease.PayloadJson);

                // Also enqueue and lease a second item whose lease expires in +30s (still active for +20s after restart).
                await engine1.EnqueueAsync(queue, new EnqueueRequest { PayloadJson = "{\"kind\":\"future-lease-expiry\"}", MaxAttempts = 5 }, CancellationToken.None);
                var activeLease = Assert.Single(await engine1.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(30), CancellationToken.None));
                Assert.Equal("{\"kind\":\"future-lease-expiry\"}", activeLease.PayloadJson);
            }

            // Advance 10s while the process is down: the 5s lease is now expired, delayed item is +15s away,
            // and the 30s lease expires in +20s.
            clock.Advance(TimeSpan.FromSeconds(10));

            // Boot 2: fresh DI container with default AddNoeQueueEngine() hosted service.
            await using var sp2 = new ServiceCollection()
                .AddSingleton<TimeProvider>(clock)
                .AddNoeSqliteWriters(dataDir.FullName, new SqliteWriterOptions { MaxBatchDelay = TimeSpan.Zero })
                .AddNoeQueueEngine()
                .BuildServiceProvider();

            var hostedServices = sp2.GetServices<IHostedService>().ToArray();
            Assert.Contains(hostedServices, s => s is QueueEngineStartupHostedService);

            foreach (var service in hostedServices)
            {
                await service.StartAsync(CancellationToken.None);
            }

            var scheduler2 = sp2.GetRequiredService<DeadlineScheduler>();
            var engine2 = sp2.GetRequiredService<SqliteQueueEngine>();

            // 1. Expired lease from before restart is already recovered and immediately visible!
            var recoveredItem = Assert.Single(await engine2.DequeueAsync(queue, QueueLane.Default, 10, TimeSpan.FromSeconds(60), CancellationToken.None));
            Assert.Equal("{\"kind\":\"expired-before-restart\"}", recoveredItem.PayloadJson);
            Assert.Equal(2, recoveredItem.Attempt);
            Assert.True(await engine2.AckAsync(recoveredItem, CancellationToken.None));

            // 2. Persisted future visible_at_ms (+15s from now) was seeded into DeadlineScheduler!
            long expectedDelayedMs = clock.GetUtcNow().AddSeconds(15).ToUnixTimeMilliseconds();
            Assert.Equal(expectedDelayedMs, scheduler2.NextDeadlineMs);

            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            var gotDelayed = new TaskCompletionSource<QueueLease>(TaskCreationOptions.RunContinuationsAsynchronously);
            var gotFutureLease = new TaskCompletionSource<QueueLease>(TaskCreationOptions.RunContinuationsAsynchronously);

            var consumer = Task.Run(async () =>
            {
                await foreach (var lease in engine2.ConsumeAsync(queue, QueueLane.Default, new ConsumeOptions
                {
                    MaxBatch = 4,
                    VisibilityTimeout = TimeSpan.FromSeconds(30)
                }, cts.Token))
                {
                    await engine2.AckAsync(lease, cts.Token);
                    if (lease.PayloadJson == "{\"kind\":\"future-delayed\"}")
                    {
                        gotDelayed.TrySetResult(lease);
                    }
                    else if (lease.PayloadJson == "{\"kind\":\"future-lease-expiry\"}")
                    {
                        gotFutureLease.TrySetResult(lease);
                        break;
                    }
                }
            }, cts.Token);

            // Give consumer a moment to park before advancing the clock.
            await Task.Delay(30, cts.Token);

            // Advance 15s -> seeded delayed item wakes consumer!
            clock.Advance(TimeSpan.FromSeconds(15));
            var delayedLease = await gotDelayed.Task.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
            Assert.Equal("{\"kind\":\"future-delayed\"}", delayedLease.PayloadJson);

            // Advance 5s more (total +20s) -> seeded future lease expiry recovers and wakes consumer!
            clock.Advance(TimeSpan.FromSeconds(5));
            var futureExpiredLease = await gotFutureLease.Task.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
            Assert.Equal("{\"kind\":\"future-lease-expiry\"}", futureExpiredLease.PayloadJson);
            Assert.Equal(2, futureExpiredLease.Attempt);

            await consumer.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            if (dataDir.Exists)
            {
                dataDir.Delete(recursive: true);
            }
        }
    }

    [Fact]
    public async Task StartupHostedService_resolves_writer_lazily_and_handles_missing_queue_items_table()
    {
        var dataDir = Directory.CreateTempSubdirectory("noe-h6-missing-table-");
        try
        {
            await using var sp = new ServiceCollection()
                .AddNoeSqliteWriters(dataDir.FullName)
                .AddNoeQueueEngine()
                .BuildServiceProvider();

            var startup = Assert.Single(sp.GetServices<IHostedService>().OfType<QueueEngineStartupHostedService>());

            // Resolving the hosted service must NOT have eagerly constructed SqliteWriterActor / taken noe.db.lock.
            Assert.False(File.Exists(Path.Combine(dataDir.FullName, "noe.db.lock")));

            // Starting before QueueSchemaInitializer has run must NOT throw or deadlock.
            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            await startup.StartAsync(cts.Token);
            await startup.StopAsync(cts.Token);
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            if (dataDir.Exists)
            {
                dataDir.Delete(recursive: true);
            }
        }
    }

    [Fact]
    public async Task Timer_publication_burst_followed_by_writer_commit_still_wakes_topic_waiter()
    {
        var dataDir = Directory.CreateTempSubdirectory("noe-h8-single-seq-");
        try
        {
            var clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 17, 0, 0, TimeSpan.Zero));
            var notifier = new CommitNotifier();
            await using var writer = new MainSqliteWriterActor(
                Path.Combine(dataDir.FullName, "noe.db"),
                notifier,
                new SqliteWriterOptions { MaxBatchDelay = TimeSpan.Zero });

            await writer.ExecuteAsync(async (unit, ct) =>
            {
                await QueueSchemaInitializer.InitializeAsync(unit.Connection, unit.Transaction, ct);
                return true;
            });

            await using var scheduler = new DeadlineScheduler(clock);
            using var engine = new SqliteQueueEngine(
                writer,
                notifier,
                scheduler,
                new QueueEngineOptions { LeaseOwner = "worker-h8" },
                clock);

            var queue = new QueueName("burst-topic");
            var topic = SqliteQueueEngine.QueueTopic(queue, QueueLane.Default);
            var topicSet = TopicSet.From(topic);

            // Schedule a burst of 15 delayed items so DeadlineScheduler triggers 15 timer publications on this topic.
            DateTimeOffset t0 = clock.GetUtcNow();
            for (int i = 1; i <= 15; i++)
            {
                await engine.EnqueueAsync(queue, new EnqueueRequest
                {
                    PayloadJson = $"{{\"delayed\":{i}}}",
                    NotBefore = t0.AddSeconds(i)
                }, CancellationToken.None);
            }

            using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
            long lastObservedSeq = 0;
            for (int i = 1; i <= 15; i++)
            {
                var wakeTask = notifier.WaitAsync(topicSet, lastObservedSeq, cts.Token).AsTask();
                clock.Advance(TimeSpan.FromSeconds(1));
                lastObservedSeq = await wakeTask.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
            }

            // Drain all 15 items.
            var drained = await engine.DequeueAsync(queue, QueueLane.Default, 20, TimeSpan.FromSeconds(30), cts.Token);
            Assert.Equal(15, drained.Count);
            foreach (var lease in drained)
            {
                Assert.True(await engine.AckAsync(lease, cts.Token));
            }

            // Park a waiter at the post-burst topic sequence, then commit a fresh EnqueueAsync via MainSqliteWriterActor.
            var waiterAfterBurst = notifier.WaitAsync(topicSet, lastObservedSeq, cts.Token).AsTask();
            Assert.False(waiterAfterBurst.IsCompleted);

            await engine.EnqueueAsync(queue, new EnqueueRequest
            {
                PayloadJson = "{\"afterBurst\":true}"
            }, cts.Token);

            long commitWakeSeq = await waiterAfterBurst.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
            Assert.True(commitWakeSeq > lastObservedSeq,
                $"Expected writer commit seq {commitWakeSeq} > post-burst timer seq {lastObservedSeq}.");
        }
        finally
        {
            SqliteConnection.ClearAllPools();
            if (dataDir.Exists)
            {
                dataDir.Delete(recursive: true);
            }
        }
    }

    [Fact]
    public async Task CancelByKey_on_turns_head_wakes_ready_housekeeping_successor_immediately()
    {
        var queue = new QueueName("cross-lane-cancel");
        var turnsTopic = SqliteQueueEngine.QueueTopic(queue, QueueLane.Turns);
        var housekeepingTopic = SqliteQueueEngine.QueueTopic(queue, QueueLane.Housekeeping);
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));

        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            Lane = QueueLane.Turns,
            OrderingKey = "thread:42",
            IdempotencyKey = "turn-head-1",
            PayloadJson = "{\"kind\":\"turn\"}"
        }, cts.Token);

        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            Lane = QueueLane.Housekeeping,
            OrderingKey = "thread:42",
            IdempotencyKey = "housekeeping-tail-1",
            PayloadJson = "{\"kind\":\"housekeeping\"}"
        }, cts.Token);

        var received = new TaskCompletionSource<QueueLease>(TaskCreationOptions.RunContinuationsAsynchronously);
        var consumerTask = Task.Run(async () =>
        {
            await foreach (var lease in _engine.ConsumeAsync(queue, QueueLane.Housekeeping, new ConsumeOptions
            {
                MaxBatch = 4,
                VisibilityTimeout = TimeSpan.FromSeconds(30),
                OwnerId = "housekeeping-worker"
            }, cts.Token))
            {
                received.TrySetResult(lease);
                break;
            }
        }, cts.Token);

        await _notifier.WaitForSubscriberAsync(housekeepingTopic, cts.Token);
        Assert.False(received.Task.IsCompleted);

        long turnsSeqBeforeCancel = _notifier.LatestSeq(turnsTopic);
        long housekeepingSeqBeforeCancel = _notifier.LatestSeq(housekeepingTopic);
        var housekeepingWaiter = _notifier.WaitAsync(TopicSet.From(housekeepingTopic), housekeepingSeqBeforeCancel, cts.Token).AsTask();
        Assert.False(housekeepingWaiter.IsCompleted);

        // Cancelling the ready turns head must immediately wake the housekeeping lane subscriber and consumer.
        Assert.True(await _engine.CancelByKeyAsync(queue, "turn-head-1", cts.Token));

        long wakeSeq = await housekeepingWaiter.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
        Assert.True(wakeSeq > housekeepingSeqBeforeCancel);
        Assert.Equal(turnsSeqBeforeCancel, _notifier.LatestSeq(turnsTopic));

        var lease = await received.Task.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
        await consumerTask.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);

        Assert.Equal(QueueLane.Housekeeping, lease.Lane);
        Assert.Equal("{\"kind\":\"housekeeping\"}", lease.PayloadJson);
        Assert.Equal("thread:42", lease.OrderingKey);
        Assert.True(await _engine.AckAsync(lease, cts.Token));
    }

    [Fact]
    public async Task Ack_dead_letter_and_expiry_on_turns_head_wake_ready_housekeeping_successor_immediately()
    {
        var queue = new QueueName("cross-lane-remove");
        var housekeepingTopic = SqliteQueueEngine.QueueTopic(queue, QueueLane.Housekeeping);
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));

        // 1. Acking a leased turns head wakes a ready housekeeping successor on the same ordering key.
        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            Lane = QueueLane.Turns,
            OrderingKey = "thread:ack",
            PayloadJson = "{\"case\":\"ack-head\"}"
        }, cts.Token);
        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            Lane = QueueLane.Housekeeping,
            OrderingKey = "thread:ack",
            PayloadJson = "{\"case\":\"ack-tail\"}"
        }, cts.Token);

        var ackHead = Assert.Single(await _engine.DequeueAsync(queue, QueueLane.Turns, 1, TimeSpan.FromSeconds(30), cts.Token));
        Assert.Empty(await _engine.DequeueAsync(queue, QueueLane.Housekeeping, 1, TimeSpan.FromSeconds(30), cts.Token));

        long seqBeforeAck = _notifier.LatestSeq(housekeepingTopic);
        var ackWaiter = _notifier.WaitAsync(TopicSet.From(housekeepingTopic), seqBeforeAck, cts.Token).AsTask();
        Assert.False(ackWaiter.IsCompleted);

        Assert.True(await _engine.AckAsync(ackHead, cts.Token));

        long ackWakeSeq = await ackWaiter.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
        Assert.True(ackWakeSeq > seqBeforeAck);

        var ackTail = Assert.Single(await _engine.DequeueAsync(queue, QueueLane.Housekeeping, 1, TimeSpan.FromSeconds(30), cts.Token));
        Assert.Equal("{\"case\":\"ack-tail\"}", ackTail.PayloadJson);
        Assert.True(await _engine.AckAsync(ackTail, cts.Token));

        // 2. Dead-lettering a leased turns head via permanent Nack wakes a ready housekeeping successor.
        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            Lane = QueueLane.Turns,
            OrderingKey = "thread:dlq",
            PayloadJson = "{\"case\":\"dlq-head\"}"
        }, cts.Token);
        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            Lane = QueueLane.Housekeeping,
            OrderingKey = "thread:dlq",
            PayloadJson = "{\"case\":\"dlq-tail\"}"
        }, cts.Token);

        var dlqHead = Assert.Single(await _engine.DequeueAsync(queue, QueueLane.Turns, 1, TimeSpan.FromSeconds(30), cts.Token));
        Assert.Empty(await _engine.DequeueAsync(queue, QueueLane.Housekeeping, 1, TimeSpan.FromSeconds(30), cts.Token));

        long seqBeforeDlq = _notifier.LatestSeq(housekeepingTopic);
        var dlqWaiter = _notifier.WaitAsync(TopicSet.From(housekeepingTopic), seqBeforeDlq, cts.Token).AsTask();
        Assert.False(dlqWaiter.IsCompleted);

        Assert.Equal(
            NackOutcome.DeadLettered,
            await _engine.NackAsync(dlqHead, new QueueFailure("fatal", Permanent: true), cts.Token));

        long dlqWakeSeq = await dlqWaiter.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
        Assert.True(dlqWakeSeq > seqBeforeDlq);

        var dlqTail = Assert.Single(await _engine.DequeueAsync(queue, QueueLane.Housekeeping, 1, TimeSpan.FromSeconds(30), cts.Token));
        Assert.Equal("{\"case\":\"dlq-tail\"}", dlqTail.PayloadJson);
        Assert.True(await _engine.AckAsync(dlqTail, cts.Token));

        // 3. Lease expiry recovery that dead-letters a turns head wakes a ready housekeeping successor.
        await using var manualScheduler = new DeadlineScheduler(new FakeTimeProvider(_time.GetUtcNow()));
        using var manualEngine = new SqliteQueueEngine(
            _executor,
            _notifier,
            manualScheduler,
            new QueueEngineOptions { LeaseOwner = "worker-expiry-cross-lane" },
            _time,
            new Random(42));

        await manualEngine.EnqueueAsync(queue, new EnqueueRequest
        {
            Lane = QueueLane.Turns,
            OrderingKey = "thread:exp",
            MaxAttempts = 1,
            PayloadJson = "{\"case\":\"exp-head\"}"
        }, cts.Token);
        await manualEngine.EnqueueAsync(queue, new EnqueueRequest
        {
            Lane = QueueLane.Housekeeping,
            OrderingKey = "thread:exp",
            PayloadJson = "{\"case\":\"exp-tail\"}"
        }, cts.Token);

        var expHead = Assert.Single(await manualEngine.DequeueAsync(queue, QueueLane.Turns, 1, TimeSpan.FromSeconds(5), cts.Token));
        Assert.Empty(await manualEngine.DequeueAsync(queue, QueueLane.Housekeeping, 1, TimeSpan.FromSeconds(30), cts.Token));

        long seqBeforeRecover = _notifier.LatestSeq(housekeepingTopic);
        var recoverWaiter = _notifier.WaitAsync(TopicSet.From(housekeepingTopic), seqBeforeRecover, cts.Token).AsTask();
        Assert.False(recoverWaiter.IsCompleted);

        _time.Advance(TimeSpan.FromSeconds(6));
        var recovered = await manualEngine.RecoverExpiredLeasesAsync(cts.Token);
        var rec = Assert.Single(recovered);
        Assert.Equal(expHead.Id, rec.Id);
        Assert.Equal(QueueStatus.Dead, rec.NewStatus);

        long recoverWakeSeq = await recoverWaiter.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
        Assert.True(recoverWakeSeq > seqBeforeRecover);

        var expTail = Assert.Single(await manualEngine.DequeueAsync(queue, QueueLane.Housekeeping, 1, TimeSpan.FromSeconds(30), cts.Token));
        Assert.Equal("{\"case\":\"exp-tail\"}", expTail.PayloadJson);
        Assert.True(await manualEngine.AckAsync(expTail, cts.Token));
    }

    [Fact]
    public async Task Removing_head_when_successor_is_delayed_does_not_wake_early_and_schedules_deadline()
    {
        var queue = new QueueName("cross-lane-delayed");
        var turnsTopic = SqliteQueueEngine.QueueTopic(queue, QueueLane.Turns);
        var housekeepingTopic = SqliteQueueEngine.QueueTopic(queue, QueueLane.Housekeeping);
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));

        // 1. CancelByKey path: enqueue with _engine, then remove head on a fresh engine/scheduler that has no prior deadline armed.
        DateTimeOffset t0 = _time.GetUtcNow();
        DateTimeOffset cancelDue = t0.AddSeconds(15);

        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            Lane = QueueLane.Turns,
            OrderingKey = "thread:delayed-cancel",
            IdempotencyKey = "delayed-turn-head",
            PayloadJson = "{\"kind\":\"turn-cancel\"}"
        }, cts.Token);
        await _engine.EnqueueAsync(queue, new EnqueueRequest
        {
            Lane = QueueLane.Housekeeping,
            OrderingKey = "thread:delayed-cancel",
            NotBefore = cancelDue,
            PayloadJson = "{\"kind\":\"delayed-housekeeping-cancel\"}"
        }, cts.Token);

        // Simulate a fresh scheduler/engine instance with no enqueue-time deadline armed.
        _engine.Dispose();
        await _scheduler.DisposeAsync();

        var freshNotifier = new TestCommitNotifier();
        using var freshExecutor = new TestSqliteWriteExecutor(_connection, freshNotifier);
        await using var freshScheduler = new DeadlineScheduler(_time);
        using var freshEngine = new SqliteQueueEngine(
            freshExecutor,
            freshNotifier,
            freshScheduler,
            new QueueEngineOptions { LeaseOwner = "worker-fresh-delayed" },
            _time,
            new Random(42));

        Assert.Null(freshScheduler.NextDeadlineMs);

        var housekeepingWaiter = freshNotifier.WaitAsync(TopicSet.From(housekeepingTopic), 0, cts.Token).AsTask();
        var turnsWaiter = freshNotifier.WaitAsync(TopicSet.From(turnsTopic), 0, cts.Token).AsTask();

        Assert.True(await freshEngine.CancelByKeyAsync(queue, "delayed-turn-head", cts.Token));

        // Removing the head must NOT falsely emit a ready wake on either lane before visible_at_ms.
        Assert.False(housekeepingWaiter.IsCompleted);
        Assert.False(turnsWaiter.IsCompleted);
        Assert.Equal(cancelDue.ToUnixTimeMilliseconds(), freshScheduler.NextDeadlineMs);

        // 1 second before due time: still not woken and not dequeuable.
        _time.Advance(TimeSpan.FromSeconds(14));
        Assert.False(housekeepingWaiter.IsCompleted);
        Assert.Empty(await freshEngine.DequeueAsync(queue, QueueLane.Housekeeping, 1, TimeSpan.FromSeconds(30), cts.Token));

        // At exact due time: deadline fires and wakes the housekeeping waiter!
        _time.Advance(TimeSpan.FromSeconds(1));
        long cancelWakeSeq = await housekeepingWaiter.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
        Assert.True(cancelWakeSeq > 0);
        Assert.False(turnsWaiter.IsCompleted);

        var cancelSuccessor = Assert.Single(await freshEngine.DequeueAsync(queue, QueueLane.Housekeeping, 1, TimeSpan.FromSeconds(30), cts.Token));
        Assert.Equal("{\"kind\":\"delayed-housekeeping-cancel\"}", cancelSuccessor.PayloadJson);
        Assert.True(await freshEngine.AckAsync(cancelSuccessor, cts.Token));

        // 2. Ack path with a delayed housekeeping successor on a fresh scheduler.
        DateTimeOffset t1 = _time.GetUtcNow();
        DateTimeOffset ackDue = t1.AddSeconds(20);

        await freshEngine.EnqueueAsync(queue, new EnqueueRequest
        {
            Lane = QueueLane.Turns,
            OrderingKey = "thread:delayed-ack",
            PayloadJson = "{\"kind\":\"turn-ack\"}"
        }, cts.Token);
        await freshEngine.EnqueueAsync(queue, new EnqueueRequest
        {
            Lane = QueueLane.Housekeeping,
            OrderingKey = "thread:delayed-ack",
            NotBefore = ackDue,
            PayloadJson = "{\"kind\":\"delayed-housekeeping-ack\"}"
        }, cts.Token);

        var ackHead = Assert.Single(await freshEngine.DequeueAsync(queue, QueueLane.Turns, 1, TimeSpan.FromSeconds(60), cts.Token));

        freshEngine.Dispose();
        await freshScheduler.DisposeAsync();
        freshExecutor.Dispose();

        var ackNotifier = new TestCommitNotifier();
        using var ackExecutor = new TestSqliteWriteExecutor(_connection, ackNotifier);
        await using var ackScheduler = new DeadlineScheduler(_time);
        using var ackEngine = new SqliteQueueEngine(
            ackExecutor,
            ackNotifier,
            ackScheduler,
            new QueueEngineOptions { LeaseOwner = "worker-ack-delayed" },
            _time,
            new Random(42));

        Assert.Null(ackScheduler.NextDeadlineMs);

        var ackHousekeepingWaiter = ackNotifier.WaitAsync(TopicSet.From(housekeepingTopic), 0, cts.Token).AsTask();
        var ackTurnsWaiter = ackNotifier.WaitAsync(TopicSet.From(turnsTopic), 0, cts.Token).AsTask();

        Assert.True(await ackEngine.AckAsync(ackHead, cts.Token));

        Assert.False(ackHousekeepingWaiter.IsCompleted);
        Assert.False(ackTurnsWaiter.IsCompleted);
        Assert.Equal(ackDue.ToUnixTimeMilliseconds(), ackScheduler.NextDeadlineMs);

        _time.Advance(TimeSpan.FromSeconds(19));
        Assert.False(ackHousekeepingWaiter.IsCompleted);
        Assert.Empty(await ackEngine.DequeueAsync(queue, QueueLane.Housekeeping, 1, TimeSpan.FromSeconds(30), cts.Token));

        _time.Advance(TimeSpan.FromSeconds(1));
        long ackWakeSeq = await ackHousekeepingWaiter.WaitAsync(TimeSpan.FromSeconds(3), cts.Token);
        Assert.True(ackWakeSeq > 0);
        Assert.False(ackTurnsWaiter.IsCompleted);

        var ackSuccessor = Assert.Single(await ackEngine.DequeueAsync(queue, QueueLane.Housekeeping, 1, TimeSpan.FromSeconds(30), cts.Token));
        Assert.Equal("{\"kind\":\"delayed-housekeeping-ack\"}", ackSuccessor.PayloadJson);
        Assert.True(await ackEngine.AckAsync(ackSuccessor, cts.Token));
    }

    [Fact]
    public async Task Dequeue_reserves_lease_token_block_in_committed_tx_so_rollback_never_reuses_token()
    {
        using var cts = new CancellationTokenSource(TimeSpan.FromSeconds(10));
        var queue = new QueueName("h9-token-rollback");
        var notifier = new TestCommitNotifier();
        using var innerExecutor = new TestSqliteWriteExecutor(_connection, notifier);
        var failingExecutor = new FailSpecificWriteExecutor(innerExecutor, failOnCallNumber: 2);
        await using var scheduler = new DeadlineScheduler(_time);
        using var engine = new SqliteQueueEngine(failingExecutor, notifier, scheduler, new QueueEngineOptions { LeaseOwner = "worker-a" }, _time, new Random(1));

        // Enqueue 2 items using innerExecutor directly so failingExecutor call counts start at dequeue.
        using (var seedEngine = new SqliteQueueEngine(innerExecutor, notifier, scheduler, new QueueEngineOptions { LeaseOwner = "seeder" }, _time, new Random(1)))
        {
            await seedEngine.EnqueueAsync(queue, new EnqueueRequest { PayloadJson = "{\"i\":1}" }, cts.Token);
            await seedEngine.EnqueueAsync(queue, new EnqueueRequest { PayloadJson = "{\"i\":2}" }, cts.Token);
        }

        // Call 1 = separate token block reservation (committed!).
        // Call 2 = dequeue unit (fails after SQLite work, simulating row materialization error -> rolled back).
        await Assert.ThrowsAsync<InvalidOperationException>(
            () => engine.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(30), cts.Token).AsTask());

        // Verify the high-water mark was durably committed despite dequeue rollback.
        long persistedHwm;
        await using (var cmd = _connection.CreateCommand())
        {
            cmd.CommandText = "SELECT result_ref FROM dedupe_receipts WHERE scope = '__noe_queue_meta__' AND key = 'lease_token_hwm';";
            object? raw = await cmd.ExecuteScalarAsync(cts.Token);
            Assert.IsType<string>(raw);
            persistedHwm = long.Parse((string)raw, System.Globalization.CultureInfo.InvariantCulture);
        }

        Assert.True(persistedHwm > 0);

        // Next dequeue on the same engine succeeds with a token strictly inside the committed block.
        var firstLease = Assert.Single(await engine.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(30), cts.Token));
        Assert.True(firstLease.LeaseToken <= persistedHwm);

        // Restarted fresh engine at the exact same timestamp must allocate strictly past persistedHwm.
        var freshNotifier = new TestCommitNotifier();
        await using var freshScheduler = new DeadlineScheduler(_time);
        using var restartedEngine = new SqliteQueueEngine(innerExecutor, freshNotifier, freshScheduler, new QueueEngineOptions { LeaseOwner = "worker-b" }, _time, new Random(2));

        var secondLease = Assert.Single(await restartedEngine.DequeueAsync(queue, QueueLane.Default, 1, TimeSpan.FromSeconds(30), cts.Token));
        Assert.True(secondLease.LeaseToken > persistedHwm);
        Assert.NotEqual(firstLease.LeaseToken, secondLease.LeaseToken);
    }

    [Fact]
    public async Task DeadlineScheduler_rearms_due_deadline_with_bounded_backoff_when_handler_throws()
    {
        var errors = new List<Exception>();
        int attempts = 0;
        var succeeded = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        await using var scheduler = new DeadlineScheduler(_time, ex =>
        {
            lock (errors)
            {
                errors.Add(ex);
            }
        });

        using var reg = scheduler.RegisterCallback((_, _) =>
        {
            int attempt = Interlocked.Increment(ref attempts);
            if (attempt <= 2)
            {
                return ValueTask.FromException(new InvalidOperationException($"transient failure {attempt}"));
            }

            succeeded.TrySetResult();
            return ValueTask.CompletedTask;
        });

        long t0 = _time.GetUtcNow().ToUnixTimeMilliseconds();
        scheduler.Schedule(t0 + 100);

        // Initial fire fails -> rearmed at +250ms.
        _time.Advance(TimeSpan.FromMilliseconds(100));
        await WaitUntilAsync(() => scheduler.NextDeadlineMs == t0 + 100 + 250 && Volatile.Read(ref attempts) == 1);
        Assert.Equal(1, scheduler.PendingCount);

        // First retry fails -> rearmed at +1000ms.
        _time.Advance(TimeSpan.FromMilliseconds(250));
        await WaitUntilAsync(() => scheduler.NextDeadlineMs == t0 + 100 + 250 + 1000 && Volatile.Read(ref attempts) == 2);
        Assert.Equal(1, scheduler.PendingCount);

        // Second retry succeeds -> cleared.
        _time.Advance(TimeSpan.FromMilliseconds(1000));
        await succeeded.Task.WaitAsync(TimeSpan.FromSeconds(3));
        await WaitUntilAsync(() => scheduler.PendingCount == 0);
        Assert.Equal(3, Volatile.Read(ref attempts));
        lock (errors)
        {
            Assert.Equal(2, errors.Count);
        }
    }

    private static async Task WaitUntilAsync(Func<bool> predicate, int timeoutMs = 3000)
    {
        var deadline = DateTime.UtcNow.AddMilliseconds(timeoutMs);
        while (!predicate())
        {
            if (DateTime.UtcNow >= deadline)
            {
                Assert.Fail($"Condition was not satisfied within {timeoutMs}ms.");
            }

            await Task.Delay(5);
        }
    }

    private sealed class FailSpecificWriteExecutor(ISqliteWriteExecutor inner, int failOnCallNumber) : ISqliteWriteExecutor
    {
        private int _callCount;

        public ValueTask<T> ExecuteAsync<T>(
            Func<IWriteUnit, CancellationToken, ValueTask<T>> operation,
            CancellationToken ct = default)
        {
            int call = Interlocked.Increment(ref _callCount);
            if (call == failOnCallNumber)
            {
                return inner.ExecuteAsync<T>(
                    async (unit, token) =>
                    {
                        _ = await operation(unit, token).ConfigureAwait(false);
                        throw new InvalidOperationException("Simulated dequeue materialization failure.");
                    },
                    ct);
            }

            return inner.ExecuteAsync(operation, ct);
        }
    }

    private async Task<List<string>> ExplainAsync(string sql, Action<SqliteCommand> bindParameters)
    {
        await using var cmd = _connection.CreateCommand();
        cmd.CommandText = "EXPLAIN QUERY PLAN " + sql;
        bindParameters(cmd);

        var lines = new List<string>();
        await using var reader = await cmd.ExecuteReaderAsync();
        while (await reader.ReadAsync())
        {
            lines.Add(reader.GetString(3));
        }

        return lines;
    }

    private static void AssertNoScanOrTempBTree(IReadOnlyList<string> plan)
    {
        Assert.NotEmpty(plan);
        Assert.DoesNotContain(plan, line => line.Contains("SCAN ", StringComparison.Ordinal));
        Assert.DoesNotContain(plan, line => line.Contains("TEMP B-TREE", StringComparison.Ordinal));
    }

    private static string FindRepoRoot()
    {
        var dir = new DirectoryInfo(AppContext.BaseDirectory);
        while (dir is not null)
        {
            if (File.Exists(Path.Combine(dir.FullName, "Noe.slnx")))
            {
                return dir.FullName;
            }

            dir = dir.Parent;
        }

        throw new InvalidOperationException("Could not locate repository root containing Noe.slnx.");
    }

    private sealed class TestSqliteWriteExecutor(SqliteConnection connection, ICommitNotifier notifier) : ISqliteWriteExecutor, IDisposable
    {
        private readonly SemaphoreSlim _gate = new(1, 1);
        private long _commitSeq;

        public async ValueTask<T> ExecuteAsync<T>(
            Func<IWriteUnit, CancellationToken, ValueTask<T>> operation,
            CancellationToken ct = default)
        {
            await _gate.WaitAsync(ct).ConfigureAwait(false);
            try
            {
                using var tx = connection.BeginTransaction(deferred: false);
                var unit = new TestWriteUnit(connection, tx);
                T result;
                try
                {
                    result = await operation(unit, ct).ConfigureAwait(false);
                    tx.Commit();
                }
                catch
                {
                    tx.Rollback();
                    throw;
                }

                if (unit.Topics.Count > 0)
                {
                    long seq = Interlocked.Increment(ref _commitSeq);
                    if (unit.PostCommitCommitSeq > seq)
                    {
                        seq = unit.PostCommitCommitSeq;
                        Interlocked.Exchange(ref _commitSeq, seq);
                    }

                    notifier.Publish([.. unit.Topics], seq);
                }

                return result;
            }
            finally
            {
                _gate.Release();
            }
        }

        public void Dispose() => _gate.Dispose();

        private sealed class TestWriteUnit(SqliteConnection connection, SqliteTransaction transaction) : IWriteUnit
        {
            public HashSet<TopicKey> Topics { get; } = [];
            public DbConnection Connection => connection;
            public DbTransaction Transaction => transaction;
            public long PostCommitCommitSeq { get; set; }

            public void RegisterPostCommitTopic(TopicKey topic) => Topics.Add(topic);
        }
    }

    private sealed class TestCommitNotifier : ICommitNotifier
    {
        private readonly Lock _lock = new();
        private readonly Dictionary<TopicKey, long> _latestByTopic = [];
        private readonly List<Waiter> _waiters = [];
        private readonly Dictionary<TopicKey, TaskCompletionSource> _subscriberReady = [];

        public long LatestSeq(TopicKey topic)
        {
            lock (_lock)
            {
                return _latestByTopic.GetValueOrDefault(topic);
            }
        }

        public void Publish(ReadOnlySpan<TopicKey> topics, long commitSeq)
        {
            List<Waiter>? toWake = null;

            lock (_lock)
            {
                foreach (var topic in topics)
                {
                    if (!_latestByTopic.TryGetValue(topic, out long current) || commitSeq > current)
                    {
                        _latestByTopic[topic] = commitSeq;
                    }
                }

                for (int i = _waiters.Count - 1; i >= 0; i--)
                {
                    var waiter = _waiters[i];
                    if (commitSeq > waiter.AfterSeq && waiter.Topics.MatchesAny(topics))
                    {
                        _waiters.RemoveAt(i);
                        toWake ??= [];
                        toWake.Add(waiter);
                    }
                }
            }

            if (toWake is not null)
            {
                foreach (var waiter in toWake)
                {
                    waiter.Tcs.TrySetResult(commitSeq);
                }
            }
        }

        public ValueTask<long> WaitAsync(TopicSet topics, long afterSeq, CancellationToken ct)
        {
            Waiter waiter;

            lock (_lock)
            {
                long best = 0;
                foreach (var (topic, seq) in _latestByTopic)
                {
                    if (seq > best && topics.Matches(topic))
                    {
                        best = seq;
                    }
                }

                if (best > afterSeq)
                {
                    return ValueTask.FromResult(best);
                }

                waiter = new Waiter(topics, afterSeq);
                _waiters.Add(waiter);

                foreach (var topic in topics)
                {
                    if (_subscriberReady.TryGetValue(topic, out var ready))
                    {
                        ready.TrySetResult();
                    }
                    else
                    {
                        var completed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                        completed.SetResult();
                        _subscriberReady[topic] = completed;
                    }
                }
            }

            if (!ct.CanBeCanceled)
            {
                return new ValueTask<long>(waiter.Tcs.Task);
            }

            var registration = ct.Register(() =>
            {
                lock (_lock)
                {
                    _waiters.Remove(waiter);
                }

                waiter.Tcs.TrySetCanceled(ct);
            });

            return WaitWithDisposeAsync(waiter.Tcs.Task, registration);
        }

        public Task WaitForSubscriberAsync(TopicKey topic, CancellationToken ct)
        {
            TaskCompletionSource tcs;
            lock (_lock)
            {
                if (!_subscriberReady.TryGetValue(topic, out tcs!))
                {
                    tcs = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
                    _subscriberReady[topic] = tcs;
                }
            }

            return tcs.Task.WaitAsync(ct);
        }

        private static async ValueTask<long> WaitWithDisposeAsync(Task<long> task, CancellationTokenRegistration registration)
        {
            try
            {
                return await task.ConfigureAwait(false);
            }
            finally
            {
                await registration.DisposeAsync().ConfigureAwait(false);
            }
        }

        private sealed class Waiter(TopicSet topics, long afterSeq)
        {
            public TopicSet Topics { get; } = topics;
            public long AfterSeq { get; } = afterSeq;
            public TaskCompletionSource<long> Tcs { get; } = new(TaskCreationOptions.RunContinuationsAsynchronously);
        }
    }
}
