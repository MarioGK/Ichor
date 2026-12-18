using System.Buffers.Text;
using System.Collections.Concurrent;
using System.Net;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Http;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Time.Testing;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Contracts.Queues;
using Noe.Data.Writers;
using Noe.Events.Catalog;
using Noe.GitHub.Ingress;
using Noe.Ledger;
using Noe.Primitives;
using Noe.Queues.Engine;

namespace Noe.UnitTests.GitHub;

/// <summary>Real noe.db stack for G01: D04 writer actor, D05 queue engine, D07 ledger, plus the ingress under test.</summary>
internal sealed class GitHubIngressFixture : IAsyncDisposable
{
    public const string Secret = "primary-webhook-secret";
    public const string RotatedSecret = "previous-webhook-secret";
    public const string Repository = "octo/repo";
    public const string BotLogin = "noe-app[bot]";

    private readonly DirectoryInfo _directory = Directory.CreateTempSubdirectory("noe-g01-");
    private readonly DeadlineScheduler _scheduler;
    private readonly MainSqliteWriterActor _actor;

    private GitHubIngressFixture(Action<GitHubIngressOptions>? configure, INoeQueue? queueOverride)
    {
        Clock = new FakeTimeProvider(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
        DatabasePath = Path.Combine(_directory.FullName, "noe.db");
        _actor = new MainSqliteWriterActor(DatabasePath, new CommitNotifier());
        Writer = new CountingWriter(_actor);
        _scheduler = new DeadlineScheduler(Clock);
        Queue = new SqliteQueueEngine(Writer, new CommitNotifier(), _scheduler, new QueueEngineOptions { LeaseOwner = "g01-test" }, Clock);
        Ledger = new SqliteExecutionLedger(Writer, [], Clock, () => Term());
        Options = new GitHubIngressOptions
        {
            PayloadDirectory = Path.Combine(_directory.FullName, "payloads"),
            WebhookSecrets = [Secret, RotatedSecret],
            AppId = 777,
        };
        Options.TrustedBotLogins.Add(BotLogin);
        Options.CollaboratorAllowlist.Add("carol");
        Options.RepositoryBindings[Repository] = new GitHubRepositoryBinding(new ProjectId("project-1"), new WorkspaceId("workspace-1"));
        configure?.Invoke(Options);
        Options.Validate();
        Payloads = new GitHubPayloadStore(Options);
        Inbox = new GitHubInboxStore(Writer, Ledger, queueOverride ?? Queue, () => Term());
        Ingress = new GitHubWebhookIngress(Options, new StaticGitHubWebhookSecretSource(Options.WebhookSecrets), Payloads, Inbox,
            new GitHubEventNormalizer(Options), Clock);
    }

    public FakeTimeProvider Clock { get; }

    public string DatabasePath { get; }

    public CountingWriter Writer { get; }

    public SqliteQueueEngine Queue { get; }

    public SqliteExecutionLedger Ledger { get; }

    public GitHubIngressOptions Options { get; }

    public GitHubPayloadStore Payloads { get; }

    public GitHubInboxStore Inbox { get; }

    public GitHubWebhookIngress Ingress { get; }

    public Func<AuthorityTerm> Term { get; set; } = () => new AuthorityTerm(3);

    public static async Task<GitHubIngressFixture> CreateAsync(Action<GitHubIngressOptions>? configure = null, Func<INoeQueue, INoeQueue>? wrapQueue = null)
    {
        GitHubIngressFixture? fixture = null;
        FailingQueue? failing = null;
        if (wrapQueue is not null)
        {
            failing = new FailingQueue();
            fixture = new GitHubIngressFixture(configure, failing);
            failing.Inner = wrapQueue(fixture.Queue);
        }

        fixture ??= new GitHubIngressFixture(configure, null);
        await new LedgerSchemaInitializer(fixture.Writer).InitializeAsync();
        await fixture.Writer.ExecuteAsync((unit, _) =>
        {
            using var command = unit.Connection.CreateCommand();
            command.Transaction = unit.Transaction;
            command.CommandText = QueueSchemaSql.SchemaSql;
            return ValueTask.FromResult(command.ExecuteNonQuery());
        });
        await fixture.Inbox.EnsureSchemaAsync();
        return fixture;
    }

    public GitHubWebhookIngress CreateIngress(GitHubDeliveryReconciler? reconciler = null) =>
        new(Options, new StaticGitHubWebhookSecretSource(Options.WebhookSecrets), Payloads, Inbox, new GitHubEventNormalizer(Options), Clock, reconciler);

    public long Count(string sql)
    {
        using var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = DatabasePath, Pooling = false }.ToString());
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        return Convert.ToInt64(command.ExecuteScalar(), System.Globalization.CultureInfo.InvariantCulture);
    }

    public object? Scalar(string sql)
    {
        using var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = DatabasePath, Pooling = false }.ToString());
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = sql;
        return command.ExecuteScalar();
    }

    public long Receipts => Count("SELECT count(*) FROM inbox_receipts");

    /// <summary>All inbox items in enqueue order (dequeue leases only each ordering group's head).</summary>
    public Dictionary<string, GitHubInboxItem> InboxItems()
    {
        using var connection = new SqliteConnection(new SqliteConnectionStringBuilder { DataSource = DatabasePath, Pooling = false }.ToString());
        connection.Open();
        using var command = connection.CreateCommand();
        command.CommandText = "SELECT payload_json FROM queue_items WHERE queue_name = 'inbox' ORDER BY seq";
        using var reader = command.ExecuteReader();
        var items = new Dictionary<string, GitHubInboxItem>(StringComparer.Ordinal);
        while (reader.Read())
        {
            var item = GitHubInboxItem.Parse(reader.GetString(0));
            items.Add(item.DeliveryId, item);
        }

        return items;
    }

    public long QueueItems => Count("SELECT count(*) FROM queue_items WHERE queue_name = 'inbox'");

    public long Details => Count("SELECT count(*) FROM github_inbox_deliveries");

    public string[] StagingFiles => Directory.Exists(Payloads.StagingDirectory) ? Directory.GetFiles(Payloads.StagingDirectory) : [];

    public string[] StoredPayloads
    {
        get
        {
            var root = Path.Combine(Options.PayloadDirectory, "sha256");
            return Directory.Exists(root) ? Directory.GetFiles(root, "*.json", SearchOption.AllDirectories) : [];
        }
    }

    public static Dictionary<string, string> Headers(string deliveryId, string eventName, byte[] body, string secret = Secret) => new()
    {
        [GitHubWebhookHeaders.Delivery] = deliveryId,
        [GitHubWebhookHeaders.Event] = eventName,
        [GitHubWebhookHeaders.Signature256] = GitHubWebhookHeaders.ComputeSignature(body, secret),
        [GitHubWebhookHeaders.ContentType] = "application/json",
    };

    public ValueTask<GitHubIngressResult> SendAsync(string deliveryId, string eventName, byte[] body, string secret = Secret) =>
        Ingress.IngestGitHubAsync(new GitHubWebhookRequest(Headers(deliveryId, eventName, body, secret), new MemoryStream(body), body.Length));

    public async ValueTask DisposeAsync()
    {
        Queue.Dispose();
        await _scheduler.DisposeAsync();
        await _actor.DisposeAsync();
        SqliteConnection.ClearAllPools();
        try
        {
            _directory.Delete(recursive: true);
        }
        catch (IOException)
        {
        }
    }

    internal sealed class CountingWriter(ISqliteWriteExecutor inner) : ISqliteWriteExecutor
    {
        private int _calls;

        public int Calls => Volatile.Read(ref _calls);

        public ValueTask<T> ExecuteAsync<T>(Func<IWriteUnit, CancellationToken, ValueTask<T>> operation, CancellationToken ct = default)
        {
            Interlocked.Increment(ref _calls);
            return inner.ExecuteAsync(operation, ct);
        }
    }

    /// <summary>Delegates to a wrapped queue that the test may make fail mid-transaction.</summary>
    internal sealed class FailingQueue : INoeQueue
    {
        public INoeQueue Inner { get; set; } = null!;

        public ValueTask<EnqueueResult> EnqueueAsync(QueueName queue, EnqueueRequest request, CancellationToken ct) => Inner.EnqueueAsync(queue, request, ct);

        public ValueTask<IReadOnlyList<EnqueueResult>> EnqueueBatchAsync(QueueName queue, IReadOnlyList<EnqueueRequest> batch, CancellationToken ct) =>
            Inner.EnqueueBatchAsync(queue, batch, ct);

        public void Enqueue(IWriteUnit unit, QueueName queue, EnqueueRequest request) => Inner.Enqueue(unit, queue, request);

        public ValueTask<IReadOnlyList<QueueLease>> DequeueAsync(QueueName queue, QueueLane lane, int max, TimeSpan visibility, CancellationToken ct) =>
            Inner.DequeueAsync(queue, lane, max, visibility, ct);

        public IAsyncEnumerable<QueueLease> ConsumeAsync(QueueName queue, QueueLane lane, ConsumeOptions options, CancellationToken ct) =>
            Inner.ConsumeAsync(queue, lane, options, ct);

        public ValueTask<bool> AckAsync(QueueLease lease, CancellationToken ct) => Inner.AckAsync(lease, ct);

        public ValueTask<NackOutcome> NackAsync(QueueLease lease, QueueFailure failure, CancellationToken ct) => Inner.NackAsync(lease, failure, ct);

        public ValueTask<bool> ExtendAsync(QueueLease lease, TimeSpan visibility, CancellationToken ct) => Inner.ExtendAsync(lease, visibility, ct);

        public ValueTask<bool> CancelByKeyAsync(QueueName queue, string idempotencyKey, CancellationToken ct) => Inner.CancelByKeyAsync(queue, idempotencyKey, ct);
    }

    /// <summary>Enqueues for real, then fails: proves the receipt and the queue item roll back together.</summary>
    internal sealed class ThrowAfterEnqueueQueue(INoeQueue inner) : INoeQueue
    {
        public bool Fail { get; set; } = true;

        public ValueTask<EnqueueResult> EnqueueAsync(QueueName queue, EnqueueRequest request, CancellationToken ct) => inner.EnqueueAsync(queue, request, ct);

        public ValueTask<IReadOnlyList<EnqueueResult>> EnqueueBatchAsync(QueueName queue, IReadOnlyList<EnqueueRequest> batch, CancellationToken ct) =>
            inner.EnqueueBatchAsync(queue, batch, ct);

        public void Enqueue(IWriteUnit unit, QueueName queue, EnqueueRequest request)
        {
            inner.Enqueue(unit, queue, request);
            if (Fail)
                throw new InvalidOperationException("Simulated failure after the queue insert.");
        }

        public ValueTask<IReadOnlyList<QueueLease>> DequeueAsync(QueueName queue, QueueLane lane, int max, TimeSpan visibility, CancellationToken ct) =>
            inner.DequeueAsync(queue, lane, max, visibility, ct);

        public IAsyncEnumerable<QueueLease> ConsumeAsync(QueueName queue, QueueLane lane, ConsumeOptions options, CancellationToken ct) =>
            inner.ConsumeAsync(queue, lane, options, ct);

        public ValueTask<bool> AckAsync(QueueLease lease, CancellationToken ct) => inner.AckAsync(lease, ct);

        public ValueTask<NackOutcome> NackAsync(QueueLease lease, QueueFailure failure, CancellationToken ct) => inner.NackAsync(lease, failure, ct);

        public ValueTask<bool> ExtendAsync(QueueLease lease, TimeSpan visibility, CancellationToken ct) => inner.ExtendAsync(lease, visibility, ct);

        public ValueTask<bool> CancelByKeyAsync(QueueName queue, string idempotencyKey, CancellationToken ct) => inner.CancelByKeyAsync(queue, idempotencyKey, ct);
    }
}

internal static class GitHubIngressPayloads
{
    public static readonly string HeadSha = new('b', 40);
    public static readonly string BaseSha = new('d', 40);

    public static byte[] PullRequestSynchronize(string repository = GitHubIngressFixture.Repository, string title = "Fix the thing") =>
        Encoding.UTF8.GetBytes($$$"""
            {"action":"synchronize","number":7,"before":"{{{new string('a', 40)}}}","after":"{{{HeadSha}}}",
             "pull_request":{"number":7,"state":"open","draft":false,"merged":false,"merge_commit_sha":"{{{new string('c', 40)}}}",
               "node_id":"PR_kw7","title":{{{JsonSerializer.Serialize(title)}}},"html_url":"https://github.com/{{{repository}}}/pull/7",
               "head":{"sha":"{{{HeadSha}}}","ref":"feature/x","repo":{"full_name":"{{{repository}}}"}},
               "base":{"sha":"{{{BaseSha}}}","ref":"main"},"user":{"login":"alice","type":"User"}},
             "repository":{"id":1,"full_name":"{{{repository}}}","private":true,"default_branch":"main"},
             "installation":{"id":42},"sender":{"login":"alice","type":"User","id":5}}
            """);

    public static byte[] IssueComment(string login, string userType, string body, bool onPullRequest = true) =>
        Encoding.UTF8.GetBytes($$$"""
            {"action":"created",
             "issue":{"number":7,"user":{"login":"mallory"}{{{(onPullRequest ? ",\"pull_request\":{\"url\":\"https://api.github.com/repos/octo/repo/pulls/7\"}" : "")}}}},
             "comment":{"id":99,"body":{{{JsonSerializer.Serialize(body)}}},"html_url":"https://github.com/octo/repo/pull/7#c99",
               "author_association":"CONTRIBUTOR","user":{"login":"{{{login}}}","type":"{{{userType}}}"}},
             "repository":{"id":1,"full_name":"octo/repo","private":false},"sender":{"login":"{{{login}}}","type":"{{{userType}}}"}}
            """);

    /// <summary>A push whose commits array dwarfs the inline threshold; repository comes last to prove the scan continues.</summary>
    public static byte[] LargePush(int targetBytes)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream))
        {
            writer.WriteStartObject();
            writer.WriteString("ref", "refs/heads/main");
            writer.WriteString("before", new string('1', 40));
            writer.WriteString("after", new string('2', 40));
            writer.WriteBoolean("created", false);
            writer.WriteBoolean("deleted", false);
            writer.WriteBoolean("forced", false);
            writer.WriteStartArray("commits");
            var message = new string('m', 2000);
            for (int i = 0; stream.Length + writer.BytesPending < targetBytes; i++)
            {
                writer.WriteStartObject();
                writer.WriteString("id", i.ToString("x40", System.Globalization.CultureInfo.InvariantCulture));
                writer.WriteString("message", message);
                writer.WriteEndObject();
                if (i % 64 == 0)
                    writer.Flush();
            }

            writer.WriteEndArray();
            writer.WriteStartObject("head_commit");
            writer.WriteString("id", new string('2', 40));
            writer.WriteString("message", "Ship it\n\nNoe-Effect: should-be-ignored");
            writer.WriteEndObject();
            writer.WriteStartObject("pusher");
            writer.WriteString("name", "alice");
            writer.WriteEndObject();
            writer.WriteStartObject("repository");
            writer.WriteNumber("id", 1);
            writer.WriteString("full_name", GitHubIngressFixture.Repository);
            writer.WriteEndObject();
            writer.WriteStartObject("sender");
            writer.WriteString("login", "alice");
            writer.WriteString("type", "User");
            writer.WriteEndObject();
            writer.WriteEndObject();
        }

        return stream.ToArray();
    }
}

/// <summary>Returns at most <c>chunk</c> bytes per read and records the largest buffer the reader asked for.</summary>
internal sealed class ChunkedReadStream(byte[] data, int chunk, Action<long>? onProgress = null) : Stream
{
    private long _position;

    public int LargestRequest { get; private set; }

    public long BytesRead => _position;

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => _position; set => throw new NotSupportedException(); }

    public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));

    public override int Read(Span<byte> buffer)
    {
        LargestRequest = Math.Max(LargestRequest, buffer.Length);
        int n = (int)Math.Min(Math.Min(buffer.Length, chunk), data.Length - _position);
        data.AsSpan((int)_position, n).CopyTo(buffer);
        _position += n;
        onProgress?.Invoke(_position);
        return n;
    }

    public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
        ValueTask.FromResult(Read(buffer.Span));

    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
        Task.FromResult(Read(buffer.AsSpan(offset, count)));

    public override void Flush() { }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
}

/// <summary>An endless-looking body of <c>length</c> bytes produced on the fly (no giant array in the test either).</summary>
internal sealed class GeneratedStream(long length) : Stream
{
    private long _position;

    public long BytesRead => _position;

    public override bool CanRead => true;
    public override bool CanSeek => false;
    public override bool CanWrite => false;
    public override long Length => throw new NotSupportedException();
    public override long Position { get => _position; set => throw new NotSupportedException(); }

    public override int Read(byte[] buffer, int offset, int count) => Read(buffer.AsSpan(offset, count));

    public override int Read(Span<byte> buffer)
    {
        int n = (int)Math.Min(buffer.Length, length - _position);
        buffer[..n].Fill((byte)'x');
        _position += n;
        return n;
    }

    public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default) =>
        ValueTask.FromResult(Read(buffer.Span));

    public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken) =>
        Task.FromResult(Read(buffer.AsSpan(offset, count)));

    public override void Flush() { }
    public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
    public override void SetLength(long value) => throw new NotSupportedException();
    public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();
}

public sealed class GitHubIngressTests : IAsyncLifetime
{
    private GitHubIngressFixture _f = null!;

    public async Task InitializeAsync() => _f = await GitHubIngressFixture.CreateAsync();

    public async Task DisposeAsync() => await _f.DisposeAsync();

    [Fact]
    public async Task SmallPayloadCommitsReceiptAndQueueItemInOneWriterTransactionBeforeAccepting()
    {
        var body = GitHubIngressPayloads.PullRequestSynchronize();
        int callsBefore = _f.Writer.Calls;

        var result = await _f.SendAsync("d-small-1", "pull_request", body);

        Assert.Equal(202, result.StatusCode);
        Assert.Equal(1, _f.Writer.Calls - callsBefore);
        var receipt = Assert.IsType<WebhookReceipt>(result.Receipt);
        Assert.False(receipt.Deduplicated);
        Assert.True(receipt.SignatureVerified);
        Assert.Equal(Sha256Digest.Compute(body), receipt.PayloadDigest);
        Assert.Equal(body.Length, receipt.ContentLength);
        Assert.Equal(new EventId("github:d-small-1"), receipt.EventId);
        Assert.Equal(1L, _f.Receipts);
        Assert.Equal(1L, _f.Details);
        Assert.Equal(1L, _f.QueueItems);
        Assert.Equal("accepted", _f.Scalar("SELECT status FROM inbox_receipts WHERE source = 'github' AND delivery_id = 'd-small-1'"));
        Assert.Equal(3L, _f.Count("SELECT authority_term FROM queue_items"));

        var lease = Assert.Single(await _f.Queue.DequeueAsync(GitHubInboxStore.InboxQueue, QueueLane.Default, 10, TimeSpan.FromMinutes(1), default));
        Assert.Equal("github:d-small-1", lease.IdempotencyKey);
        Assert.Equal("repo:octo/repo", lease.OrderingKey);
        var item = GitHubInboxItem.Parse(lease.PayloadJson);
        Assert.Equal(EventCatalog.Git.PrSynchronized, item.Envelope.EventType);
        Assert.Equal(new ProjectId("project-1"), item.Envelope.ProjectId);
        Assert.Equal(EventRouting.React, item.Envelope.Routing);
        Assert.Equal(receipt.PayloadDigest, item.PayloadDigest);
        using var payload = JsonDocument.Parse(item.Envelope.PayloadJson);
        var pr = payload.RootElement.GetProperty("pullRequest");
        Assert.Equal(GitHubIngressPayloads.HeadSha, pr.GetProperty("headSha").GetString());
        Assert.False(pr.TryGetProperty("mergeCommitSha", out _));
        Assert.Equal(42L, payload.RootElement.GetProperty("installationId").GetInt64());

        Assert.True(GitHubPayloadStore.TryParseRef(receipt.StorageRef, out var digest));
        Assert.Equal(body, await File.ReadAllBytesAsync(_f.Payloads.PathFor(digest)));
        Assert.Empty(_f.StagingFiles);
        Assert.Equal(receipt with { Deduplicated = false }, await _f.Ingress.GetReceiptAsync("github", "d-small-1"));
    }

    [Fact]
    public async Task MultiMegabytePayloadStreamedInSmallChunksSpillsToStagingAndSucceeds()
    {
        var body = GitHubIngressPayloads.LargePush(2 * 1024 * 1024);
        int stagedDuringRead = 0;
        var stream = new ChunkedReadStream(body, 17 * 1024, position =>
        {
            if (position > 1024 * 1024 && stagedDuringRead == 0)
                stagedDuringRead = _f.StagingFiles.Length;
        });

        var result = await _f.Ingress.IngestGitHubAsync(new GitHubWebhookRequest(
            GitHubIngressFixture.Headers("d-large-1", "push", body), stream));

        Assert.Equal(202, result.StatusCode);
        Assert.Equal(1, stagedDuringRead);
        Assert.True(stream.LargestRequest <= _f.Options.ReadChunkBytes, $"Reader asked for {stream.LargestRequest} bytes at once.");
        Assert.Equal(body.Length, stream.BytesRead);
        Assert.Empty(_f.StagingFiles);
        var stored = Assert.Single(_f.StoredPayloads);
        Assert.Equal(body.Length, new FileInfo(stored).Length);
        Assert.Equal(Sha256Digest.Compute(body), result.Receipt!.PayloadDigest);
        Assert.Equal(1L, _f.Receipts);
        Assert.Equal(1L, _f.QueueItems);

        var lease = Assert.Single(await _f.Queue.DequeueAsync(GitHubInboxStore.InboxQueue, QueueLane.Default, 10, TimeSpan.FromMinutes(1), default));
        var item = GitHubInboxItem.Parse(lease.PayloadJson);
        Assert.Equal(EventCatalog.Git.Pushed, item.Envelope.EventType);
        // The repository field sits after ~2 MB of commits; the streaming scan still reached it.
        Assert.Equal(new ProjectId("project-1"), item.Envelope.ProjectId);
        // A commit trailer from a human pusher is not trusted as an origin effect.
        Assert.Null(item.Envelope.OriginEffectId);
    }

    [Fact]
    public async Task BodyOneByteOverTwentyFiveMebibytesIsRefusedMidStreamAndStagingIsCleaned()
    {
        Assert.Equal(26_214_400L, _f.Options.MaxBodyBytes);
        var stream = new GeneratedStream(_f.Options.MaxBodyBytes + 1);
        var headers = new Dictionary<string, string>
        {
            [GitHubWebhookHeaders.Delivery] = "d-huge-1",
            [GitHubWebhookHeaders.Event] = "push",
            [GitHubWebhookHeaders.Signature256] = "sha256=" + new string('0', 64),
        };

        var result = await _f.Ingress.IngestGitHubAsync(new GitHubWebhookRequest(headers, stream));

        Assert.Equal(413, result.StatusCode);
        Assert.Null(result.Receipt);
        Assert.Equal(_f.Options.MaxBodyBytes + 1, stream.BytesRead);
        Assert.Empty(_f.StagingFiles);

        // A much longer body stops being read at the first chunk past the cap.
        var flood = new GeneratedStream(_f.Options.MaxBodyBytes * 4);
        var stopped = await _f.Ingress.IngestGitHubAsync(new GitHubWebhookRequest(headers, flood));
        Assert.Equal(413, stopped.StatusCode);
        Assert.InRange(flood.BytesRead, _f.Options.MaxBodyBytes + 1, _f.Options.MaxBodyBytes + _f.Options.ReadChunkBytes);
        Assert.Empty(_f.StagingFiles);
        Assert.Empty(_f.StoredPayloads);
        Assert.Equal(0L, _f.Receipts);
        Assert.Equal(0L, _f.QueueItems);

        // A declared oversized length is refused before a single byte is read.
        var declared = new GeneratedStream(_f.Options.MaxBodyBytes + 1);
        var early = await _f.Ingress.IngestGitHubAsync(new GitHubWebhookRequest(headers, declared, _f.Options.MaxBodyBytes + 1));
        Assert.Equal(413, early.StatusCode);
        Assert.Equal(0, declared.BytesRead);
    }

    [Fact]
    public async Task InvalidOrMissingSignatureIsUnauthorizedAndStoresNothing()
    {
        var body = GitHubIngressPayloads.LargePush(400 * 1024);

        var wrong = await _f.SendAsync("d-bad-1", "push", body, secret: "attacker-secret");
        Assert.Equal(401, wrong.StatusCode);

        var missing = GitHubIngressFixture.Headers("d-bad-2", "push", body);
        missing.Remove(GitHubWebhookHeaders.Signature256);
        var unread = new ChunkedReadStream(body, 4096);
        Assert.Equal(401, (await _f.Ingress.IngestGitHubAsync(new GitHubWebhookRequest(missing, unread))).StatusCode);
        Assert.Equal(0, unread.BytesRead);

        var malformed = GitHubIngressFixture.Headers("d-bad-3", "push", body);
        malformed[GitHubWebhookHeaders.Signature256] = "sha1=" + new string('a', 40);
        Assert.Equal(401, (await _f.Ingress.IngestGitHubAsync(new GitHubWebhookRequest(malformed, new MemoryStream(body)))).StatusCode);

        Assert.Equal(0L, _f.Receipts);
        Assert.Equal(0L, _f.Details);
        Assert.Equal(0L, _f.QueueItems);
        Assert.Empty(_f.StagingFiles);
        Assert.Empty(_f.StoredPayloads);
    }

    [Fact]
    public async Task SecondaryRotatedSecretIsAcceptedDuringOverlap()
    {
        var body = GitHubIngressPayloads.PullRequestSynchronize();

        var result = await _f.SendAsync("d-rotated-1", "pull_request", body, secret: GitHubIngressFixture.RotatedSecret);

        Assert.Equal(202, result.StatusCode);
        Assert.Equal(1L, _f.Receipts);
    }

    [Fact]
    public async Task SameDeliveryAndDigestIsAnIdempotentDuplicateWithoutReEnqueue()
    {
        var body = GitHubIngressPayloads.PullRequestSynchronize();

        var first = await _f.SendAsync("d-dup-1", "pull_request", body);
        var second = await _f.SendAsync("d-dup-1", "pull_request", body);

        Assert.Equal(202, first.StatusCode);
        Assert.Equal(200, second.StatusCode);
        Assert.True(second.Duplicate);
        Assert.Equal(first.Receipt!.WebhookId, second.Receipt!.WebhookId);
        Assert.Equal(1L, _f.Receipts);
        Assert.Equal(1L, _f.Details);
        Assert.Equal(1L, _f.QueueItems);
    }

    [Fact]
    public async Task SameDeliveryWithDifferentDigestConflicts()
    {
        var first = await _f.SendAsync("d-conflict-1", "pull_request", GitHubIngressPayloads.PullRequestSynchronize());
        var second = await _f.SendAsync("d-conflict-1", "pull_request", GitHubIngressPayloads.PullRequestSynchronize(title: "Different bytes"));

        Assert.Equal(202, first.StatusCode);
        Assert.Equal(409, second.StatusCode);
        Assert.Equal("delivery_conflict", second.ErrorCode);
        Assert.Equal(1L, _f.QueueItems);
        Assert.Equal(first.Receipt!.PayloadDigest.Value,
            _f.Scalar("SELECT payload_digest FROM inbox_receipts WHERE delivery_id = 'd-conflict-1'"));
    }

    [Fact]
    public async Task SameSignedBodyUnderANewDeliveryIdIsAReplayWithinTheWindow()
    {
        var body = GitHubIngressPayloads.PullRequestSynchronize(title: "replayed");

        var first = await _f.SendAsync("d-replay-original", "pull_request", body);
        var replay = await _f.SendAsync("d-replay-copy", "pull_request", body);

        Assert.Equal(202, first.StatusCode);
        Assert.Equal(200, replay.StatusCode);
        Assert.True(replay.Duplicate);
        Assert.Equal(first.Receipt!.WebhookId, replay.Receipt!.WebhookId);
        Assert.Equal("d-replay-original", replay.Receipt.DeliveryId);
        Assert.Equal(1L, _f.Receipts);
        Assert.Equal(1L, _f.QueueItems);

        // Outside the window the same bytes are a new delivery again.
        _f.Clock.Advance(_f.Options.PayloadReplayWindow + TimeSpan.FromSeconds(1));
        var later = await _f.SendAsync("d-replay-later", "pull_request", body);
        Assert.Equal(202, later.StatusCode);
        Assert.Equal(2L, _f.QueueItems);
    }

    [Fact]
    public async Task StoredPayloadsAreOwnerOnlyAndReHashedBeforeTheyAreTrusted()
    {
        var body = GitHubIngressPayloads.PullRequestSynchronize(title: "integrity");
        var first = await _f.SendAsync("d-integrity-1", "pull_request", body);
        Assert.Equal(202, first.StatusCode);
        var digest = first.Receipt!.PayloadDigest;
        if (!OperatingSystem.IsWindows())
        {
            Assert.Equal(UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute,
                File.GetUnixFileMode(_f.Options.PayloadDirectory));
        }

        using (var intact = _f.Payloads.OpenRead(digest))
        {
            Assert.NotNull(intact);
            using var copy = new MemoryStream();
            intact.CopyTo(copy);
            Assert.Equal(body, copy.ToArray());
        }

        var path = _f.Payloads.PathFor(digest);
        var tampered = body.ToArray();
        tampered[^2] ^= 0x01;
        File.WriteAllBytes(path, tampered);
        Assert.False(_f.Payloads.Verify(digest));
        Assert.Throws<InvalidDataException>(() => _f.Payloads.OpenRead(digest));

        // A redelivery of the genuine bytes replaces the tampered file instead of trusting it.
        var redelivered = await _f.SendAsync("d-integrity-1", "pull_request", body);
        Assert.Equal(200, redelivered.StatusCode);
        Assert.True(_f.Payloads.Verify(digest));
        Assert.Equal(body, File.ReadAllBytes(path));
        Assert.Null(_f.Payloads.OpenRead(Sha256Digest.Compute("never stored")));
    }

    [Theory]
    [InlineData("")]
    [InlineData("   ")]
    [InlineData("/")]
    [InlineData("TEMP")]
    public void PayloadDirectoryMustBeAnExplicitPrivateLocation(string directory)
    {
        var configured = directory == "TEMP" ? Path.GetTempPath() : directory;
        var options = new GitHubIngressOptions { PayloadDirectory = configured, WebhookSecrets = [GitHubIngressFixture.Secret], AppId = 777 };

        Assert.Throws<InvalidOperationException>(() => options.Validate());
        Assert.Throws<InvalidOperationException>(() => new GitHubPayloadStore(options));
    }

    [Fact]
    public async Task HeadersAreValidatedBeforeTheBodyIsRead()
    {
        var body = GitHubIngressPayloads.PullRequestSynchronize();
        async Task<(int Status, long Read)> SendWith(Action<Dictionary<string, string>> mutate)
        {
            var headers = GitHubIngressFixture.Headers("d-hdr-1", "pull_request", body);
            mutate(headers);
            var stream = new ChunkedReadStream(body, 1024);
            var result = await _f.Ingress.IngestGitHubAsync(new GitHubWebhookRequest(headers, stream));
            return (result.StatusCode, stream.BytesRead);
        }

        Assert.Equal((400, 0L), await SendWith(h => h.Remove(GitHubWebhookHeaders.Delivery)));
        Assert.Equal((400, 0L), await SendWith(h => h[GitHubWebhookHeaders.Delivery] = "../../etc/passwd"));
        Assert.Equal((400, 0L), await SendWith(h => h[GitHubWebhookHeaders.Delivery] = new string('a', 200)));
        Assert.Equal((400, 0L), await SendWith(h => h.Remove(GitHubWebhookHeaders.Event)));
        Assert.Equal((400, 0L), await SendWith(h => h[GitHubWebhookHeaders.Event] = "repository_dispatch"));
        Assert.Equal((400, 0L), await SendWith(h => h[GitHubWebhookHeaders.Event] = "Pull-Request"));
        Assert.Equal((415, 0L), await SendWith(h => h[GitHubWebhookHeaders.ContentType] = "application/x-www-form-urlencoded"));
        Assert.Equal(0L, _f.Receipts);
    }

    [Fact]
    public async Task SignedButMalformedJsonIsRejectedWithoutAReceipt()
    {
        var body = "{\"action\":\"opened\",\"pull_request\":"u8.ToArray();

        var result = await _f.SendAsync("d-json-1", "pull_request", body);

        Assert.Equal(400, result.StatusCode);
        Assert.Equal(0L, _f.Receipts);
        Assert.Empty(_f.StoredPayloads);
    }

    [Fact]
    public async Task FailureAfterTheQueueInsertRollsBackTheReceiptAsWell()
    {
        GitHubIngressFixture.ThrowAfterEnqueueQueue? failing = null;
        await using var f = await GitHubIngressFixture.CreateAsync(wrapQueue: inner => failing = new GitHubIngressFixture.ThrowAfterEnqueueQueue(inner));
        var body = GitHubIngressPayloads.PullRequestSynchronize();

        var failed = await f.SendAsync("d-atomic-1", "pull_request", body);

        Assert.Equal(503, failed.StatusCode);
        Assert.Equal(0L, f.Receipts);
        Assert.Equal(0L, f.Details);
        Assert.Equal(0L, f.QueueItems);

        failing!.Fail = false;
        var retried = await f.SendAsync("d-atomic-1", "pull_request", body);
        Assert.Equal(202, retried.StatusCode);
        Assert.Equal(1L, f.Receipts);
        Assert.Equal(1L, f.QueueItems);
    }

    [Fact]
    public async Task NonAuthorityRefusesToAcknowledge()
    {
        _f.Term = () => throw new InvalidOperationException("This node is not the current authority.");

        var result = await _f.SendAsync("d-term-1", "pull_request", GitHubIngressPayloads.PullRequestSynchronize());

        Assert.Equal(503, result.StatusCode);
        Assert.Equal(0L, _f.Receipts);
        Assert.Equal(0L, _f.QueueItems);
    }

    [Fact]
    public async Task UntrustedCommentMarkersAreNeutralizedAndOnlyTheTrustedBotCarriesAnOriginEffect()
    {
        var effect = EffectId.New();
        var spoofed = await _f.SendAsync("d-comment-1", "issue_comment",
            GitHubIngressPayloads.IssueComment("mallory", "User", $"lgtm <!--   NOE:effect:{effect.Value} -->\nNoe-Effect: {effect.Value}"));
        var genuine = await _f.SendAsync("d-comment-2", "issue_comment",
            GitHubIngressPayloads.IssueComment(GitHubIngressFixture.BotLogin, "Bot", $"Summary\n\n<!-- noe:effect:{effect.Value} -->"));
        var allowlisted = await _f.SendAsync("d-comment-3", "issue_comment",
            GitHubIngressPayloads.IssueComment("carol", "User", "/noe answer yes", onPullRequest: false));

        Assert.Equal(202, spoofed.StatusCode);
        Assert.Null(spoofed.Receipt!.OriginEffectId);
        Assert.Equal(effect, genuine.Receipt!.OriginEffectId);
        var items = _f.InboxItems();

        using var spoofedPayload = JsonDocument.Parse(items["d-comment-1"].Envelope.PayloadJson);
        var comment = spoofedPayload.RootElement.GetProperty("comment");
        Assert.Contains("<!-- not-noe:effect:", comment.GetProperty("body").GetString());
        Assert.DoesNotContain("<!--   NOE:", comment.GetProperty("body").GetString());
        Assert.False(comment.GetProperty("author").GetProperty("trustedBot").GetBoolean());
        Assert.False(comment.GetProperty("author").GetProperty("allowlisted").GetBoolean());
        Assert.Equal(EventCatalog.Git.PrCommented, items["d-comment-1"].Envelope.EventType);

        using var genuinePayload = JsonDocument.Parse(items["d-comment-2"].Envelope.PayloadJson);
        Assert.Contains("<!-- noe:effect:", genuinePayload.RootElement.GetProperty("comment").GetProperty("body").GetString());
        Assert.Equal(effect, items["d-comment-2"].Envelope.OriginEffectId);

        using var allowlistedPayload = JsonDocument.Parse(items["d-comment-3"].Envelope.PayloadJson);
        Assert.True(allowlistedPayload.RootElement.GetProperty("comment").GetProperty("author").GetProperty("allowlisted").GetBoolean());
        Assert.Equal(EventCatalog.Git.IssueCommented, items["d-comment-3"].Envelope.EventType);
    }

    [Fact]
    public async Task EventsMapOntoTheCatalogAndUnboundRepositoriesAreStoredButIgnored()
    {
        var merged = Encoding.UTF8.GetBytes($$$"""
            {"action":"closed","pull_request":{"number":8,"merged":true,"merge_commit_sha":"{{{new string('e', 40)}}}","state":"closed",
             "head":{"sha":"{{{GitHubIngressPayloads.HeadSha}}}","ref":"f"},"base":{"sha":"{{{GitHubIngressPayloads.BaseSha}}}","ref":"main"}},
             "repository":{"full_name":"octo/repo"},"sender":{"login":"alice","type":"User"}}
            """);
        var checkRunEffect = EffectId.New();
        var checkRun = Encoding.UTF8.GetBytes($$$"""
            {"action":"completed","check_run":{"id":5,"name":"noe/proof-of-work","status":"completed","conclusion":"success",
             "head_sha":"{{{GitHubIngressPayloads.HeadSha}}}","external_id":"{{{checkRunEffect.Value}}}","app":{"id":777,"slug":"noe"},
             "pull_requests":[{"number":7},{"number":9}]},"repository":{"full_name":"octo/repo"},"sender":{"login":"noe-app[bot]","type":"Bot"}}
            """);
        var suite = Encoding.UTF8.GetBytes("""
            {"action":"completed","check_suite":{"id":6,"status":"completed","conclusion":"failure","head_sha":"abc","app":{"id":1}},
             "repository":{"full_name":"octo/repo"},"sender":{"login":"ci","type":"Bot"}}
            """);
        var group = Encoding.UTF8.GetBytes("""
            {"action":"checks_requested","merge_group":{"head_sha":"abc","head_ref":"gh-readonly-queue/main/pr-7","base_sha":"def","base_ref":"main"},
             "repository":{"full_name":"octo/repo"},"sender":{"login":"web-flow","type":"User"}}
            """);
        var unbound = GitHubIngressPayloads.PullRequestSynchronize(repository: "someone/else");

        Assert.Equal(202, (await _f.SendAsync("d-map-1", "pull_request", merged)).StatusCode);
        Assert.Equal(checkRunEffect, (await _f.SendAsync("d-map-2", "check_run", checkRun)).Receipt!.OriginEffectId);
        Assert.Equal(202, (await _f.SendAsync("d-map-3", "check_suite", suite)).StatusCode);
        Assert.Equal(202, (await _f.SendAsync("d-map-4", "merge_group", group)).StatusCode);
        Assert.Equal(202, (await _f.SendAsync("d-map-5", "pull_request", unbound)).StatusCode);
        Assert.Equal(202, (await _f.SendAsync("d-map-6", "ping", "{\"zen\":\"Keep it logically awesome.\"}"u8.ToArray())).StatusCode);

        var items = _f.InboxItems();
        Assert.Equal(6, items.Count);
        Assert.Equal(EventCatalog.Git.PrMerged, items["d-map-1"].Envelope.EventType);
        Assert.True(items["d-map-1"].Envelope.IsTerminal);
        using (var mergedPayload = JsonDocument.Parse(items["d-map-1"].Envelope.PayloadJson))
            Assert.Equal(new string('e', 40), mergedPayload.RootElement.GetProperty("pullRequest").GetProperty("mergeCommitSha").GetString());
        Assert.Equal("github.check_run.completed", items["d-map-2"].Envelope.EventType);
        using (var runPayload = JsonDocument.Parse(items["d-map-2"].Envelope.PayloadJson))
        {
            var run = runPayload.RootElement.GetProperty("checkRun");
            Assert.True(run.GetProperty("fromThisApp").GetBoolean());
            Assert.Equal(new long[] { 7, 9 }, run.GetProperty("pullRequests").EnumerateArray().Select(e => e.GetInt64()).ToArray());
        }

        Assert.Equal(EventCatalog.Git.ChecksCompleted, items["d-map-3"].Envelope.EventType);
        Assert.Null(items["d-map-3"].Envelope.OriginEffectId);
        Assert.Equal("github.merge_group.checks_requested", items["d-map-4"].Envelope.EventType);
        Assert.Equal(EventRouting.Ignore, items["d-map-5"].Envelope.Routing);
        Assert.Equal(new ProjectId("unbound"), items["d-map-5"].Envelope.ProjectId);
        Assert.Equal("github.ping", items["d-map-6"].Envelope.EventType);
        Assert.Equal(EventRouting.Ignore, items["d-map-6"].Envelope.Routing);
    }

    [Fact]
    public async Task WebhookIngressInterfaceMapsResultsOntoNoeErrors()
    {
        var body = GitHubIngressPayloads.PullRequestSynchronize();
        var headers = GitHubIngressFixture.Headers("d-iface-1", "pull_request", body);
        Noe.Abstractions.Events.IWebhookIngress ingress = _f.Ingress;

        var accepted = await ingress.IngestAsync("github", headers, new MemoryStream(body));
        var rejected = await ingress.IngestAsync("github", GitHubIngressFixture.Headers("d-iface-2", "pull_request", body, "nope"), new MemoryStream(body));
        var otherProvider = await ingress.IngestAsync("agent37", headers, new MemoryStream(body));

        Assert.True(accepted.IsSuccess);
        Assert.Equal("d-iface-1", accepted.Value.DeliveryId);
        Assert.Equal(NoeErrorCode.PolicyDenied, rejected.Error?.Code);
        Assert.Equal(NoeErrorCode.CapabilityNotSupported, otherProvider.Error?.Code);
        Assert.Null(await ingress.GetReceiptAsync("github", "d-iface-2"));
        Assert.Equal(0, await ingress.ReconcileFailedDeliveriesAsync("github"));
    }

    [Fact]
    public async Task EndpointAnswersAfterCommitAndHonoursPublicListenerScoping()
    {
        var body = GitHubIngressPayloads.PullRequestSynchronize();
        var context = new DefaultHttpContext();
        context.Request.Method = "POST";
        context.Request.Body = new MemoryStream(body);
        context.Request.ContentLength = body.Length;
        foreach (var (name, value) in GitHubIngressFixture.Headers("d-http-1", "pull_request", body))
            context.Request.Headers[name] = value;

        var result = await GitHubWebhookEndpoint.HandleAsync(context, _f.Ingress, _f.Options, default);
        context.Response.Body = new MemoryStream();
        using var services = new ServiceCollection().AddLogging().BuildServiceProvider();
        context.RequestServices = services;
        await result.ExecuteAsync(context);

        Assert.Equal(202, context.Response.StatusCode);
        context.Response.Body.Position = 0;
        using var json = await JsonDocument.ParseAsync(context.Response.Body);
        Assert.Equal("d-http-1", json.RootElement.GetProperty("deliveryId").GetString());
        Assert.False(json.RootElement.GetProperty("duplicate").GetBoolean());

        var scoped = new GitHubIngressOptions { RequirePublicListener = true, IsPublicListener = _ => false };
        Assert.IsType<Microsoft.AspNetCore.Http.HttpResults.NotFound>(
            await GitHubWebhookEndpoint.HandleAsync(new DefaultHttpContext(), _f.Ingress, scoped, default));
        Assert.Equal(1L, _f.Receipts);
    }

    [Fact]
    public async Task PullRequestOpenedCarriesTheFlatFieldsDefaultPrFlowFiltersOnAndReads()
    {
        // T10 gap #3: pr.created nested its fields under pullRequest while DefaultPrFlow filters on /payload/draft and
        // reads flat prNumber/headSha/baseSha, so a webhook-sourced pr.created never ran the default flow.
        var synchronize = Encoding.UTF8.GetString(GitHubIngressPayloads.PullRequestSynchronize());
        var opened = synchronize.Replace("\"action\":\"synchronize\"", "\"action\":\"opened\"", StringComparison.Ordinal);
        var draft = opened.Replace("\"draft\":false", "\"draft\":true", StringComparison.Ordinal);
        Assert.Equal(202, (await _f.SendAsync("d-open-1", "pull_request", Encoding.UTF8.GetBytes(opened))).StatusCode);
        Assert.Equal(202, (await _f.SendAsync("d-open-2", "pull_request", Encoding.UTF8.GetBytes(draft))).StatusCode);

        var items = _f.InboxItems();
        var created = items["d-open-1"].Envelope;
        Assert.Equal(EventCatalog.Git.PrCreated, created.EventType);
        using (var payload = JsonDocument.Parse(created.PayloadJson))
        {
            var root = payload.RootElement;
            Assert.Equal(7L, root.GetProperty("prNumber").GetInt64());
            Assert.False(root.GetProperty("draft").GetBoolean());
            Assert.Equal(GitHubIngressPayloads.HeadSha, root.GetProperty("headSha").GetString());
            Assert.Equal(GitHubIngressPayloads.BaseSha, root.GetProperty("baseSha").GetString());

            // Additive: the nested object is unchanged.
            var pr = root.GetProperty("pullRequest");
            Assert.Equal(7L, pr.GetProperty("number").GetInt64());
            Assert.False(pr.GetProperty("draft").GetBoolean());
            Assert.Equal(GitHubIngressPayloads.HeadSha, pr.GetProperty("headSha").GetString());
            Assert.Equal(GitHubIngressPayloads.BaseSha, pr.GetProperty("baseSha").GetString());
            Assert.Equal("main", pr.GetProperty("baseRef").GetString());
        }

        // The real default flow, through the executor's own filter evaluation (an isolated dry run: no effect, no store).
        var executor = new Noe.Events.Execution.DurableHandlerExecutor(
            NSubstitute.Substitute.For<Noe.Abstractions.Policy.IExecutionLedger>(), NSubstitute.Substitute.For<INoeQueue>(),
            NSubstitute.Substitute.For<Noe.Abstractions.Policy.IPolicyEngine>(), new Noe.Events.Execution.InMemoryHandlerRegistryStore(_f.Clock),
            new Noe.Events.Execution.InMemoryHandlerRunStore(), new Noe.Events.Execution.InMemoryWaitSubscriptionStore(),
            NSubstitute.Substitute.For<Noe.Events.Runtime.IEventHostBridge>(), timeProvider: _f.Clock);
        string[] grants = ["gates.run", "dispatch:qa", "dispatch:review", "dispatch:coding", "merge.request", "bot.postSummary", "bot.askUser", "emit:custom.release.*"];
        var report = await executor.DryRunDetailedAsync(new EventDryRunRequest(created.ProjectId, Noe.Events.Runtime.DefaultHandlers.DefaultPrFlow, created, grants));

        Assert.True(report.Result.Succeeded, string.Join("\n", report.Result.Diagnostics));
        Assert.Equal([EventCatalog.Git.PrCreated], report.Result.MatchedEventTypes);
        var rule = Assert.Single(report.FilterTrace);
        Assert.Equal("/payload/draft", rule.Pointer);
        Assert.True(rule.Matched);
        var gates = Assert.Single(report.Steps, s => s.Operation == "gates.run");
        Assert.Equal(7, gates.Arguments["prNumber"]!.GetValue<int>());
        Assert.Equal(GitHubIngressPayloads.HeadSha, gates.Arguments["headSha"]!.GetValue<string>());
        Assert.Equal(GitHubIngressPayloads.BaseSha, gates.Arguments["baseSha"]!.GetValue<string>());
        Assert.Equal(["qa", "review"], report.Steps.Where(s => s.Operation == "specialist.dispatch").Select(s => s.StepKey).Order(StringComparer.Ordinal));
        Assert.All(report.Steps, s => Assert.True(s.CapabilityAllowed));

        // A draft PR is filtered out: no registration reacts, no call is planned.
        var drafted = await executor.DryRunDetailedAsync(new EventDryRunRequest(created.ProjectId, Noe.Events.Runtime.DefaultHandlers.DefaultPrFlow, items["d-open-2"].Envelope, grants));
        Assert.Empty(drafted.Result.MatchedEventTypes);
        Assert.Empty(drafted.Steps);
        Assert.False(Assert.Single(drafted.FilterTrace).Matched);
    }

    [Fact]
    public async Task ServiceRegistrationResolvesTheIngressGraphOverTheSharedWriter()
    {
        var services = new ServiceCollection()
            .AddLogging()
            .AddSingleton<ISqliteWriteExecutor>(_f.Writer)
            .AddSingleton(_f.Ledger)
            .AddSingleton<INoeQueue>(_f.Queue)
            .AddSingleton<TimeProvider>(_f.Clock)
            .AddSingleton<Func<AuthorityTerm>>(() => new AuthorityTerm(9))
            .AddNoeGitHubIngress(
                o =>
                {
                    o.PayloadDirectory = _f.Options.PayloadDirectory;
                    o.WebhookSecrets = [GitHubIngressFixture.Secret];
                    o.ReconcileOnStartup = false;
                },
                c => c.ApiBase = new Uri("https://api.github.test"));
        await using var provider = services.BuildServiceProvider();

        var ingress = provider.GetRequiredService<GitHubWebhookIngress>();
        Assert.Same(ingress, provider.GetRequiredService<Noe.Abstractions.Events.IWebhookIngress>());
        Assert.Same(provider.GetRequiredService<GitHubAppClient>(), provider.GetRequiredService<Noe.Abstractions.Events.IGitHubAppClient>());
        Assert.Same(provider.GetRequiredService<GitHubAppClient>(), provider.GetRequiredService<IGitHubHookDeliveryApi>());
        Assert.NotNull(provider.GetRequiredService<GitHubCollaboratorAuthorizer>());
        var hosted = provider.GetServices<Microsoft.Extensions.Hosting.IHostedService>().ToList();
        Assert.Contains(hosted, h => h is GitHubIngressSchemaInitializer);
        Assert.Contains(hosted, h => h is GitHubStartupReconciliation);
        foreach (var service in hosted)
            await service.StartAsync(default);

        var body = GitHubIngressPayloads.PullRequestSynchronize();
        var result = await ingress.IngestGitHubAsync(new GitHubWebhookRequest(
            GitHubIngressFixture.Headers("d-di-1", "pull_request", body), new MemoryStream(body)));
        Assert.Equal(202, result.StatusCode);
        Assert.Equal(9L, _f.Count("SELECT authority_term FROM github_inbox_deliveries WHERE delivery_id = 'd-di-1'"));
        foreach (var service in hosted)
            await service.StopAsync(default);
    }
}

public sealed class GitHubIngressReconcilerTests : IAsyncLifetime
{
    private GitHubIngressFixture _f = null!;

    public async Task InitializeAsync() => _f = await GitHubIngressFixture.CreateAsync();

    public async Task DisposeAsync() => await _f.DisposeAsync();

    private GitHubHookDelivery Delivery(long id, string guid, int status, TimeSpan age, string eventName = "pull_request") =>
        new(id, guid, _f.Clock.GetUtcNow() - age, Redelivery: false, status, status is >= 200 and < 300 ? "OK" : "failed", eventName, "synchronize");

    [Fact]
    public async Task DetectsMissingDeliveriesSkipsRecordedOnesAndRedeliversTheLatestAttempt()
    {
        Assert.Equal(202, (await _f.SendAsync("g-recorded", "pull_request", GitHubIngressPayloads.PullRequestSynchronize())).StatusCode);
        var api = new FakeDeliveryApi(
            new GitHubHookDeliveryPage([
                Delivery(110, "g-missing", 502, TimeSpan.FromMinutes(5)),
                Delivery(109, "g-recorded", 200, TimeSpan.FromMinutes(6)),
                Delivery(108, "g-other-event", 500, TimeSpan.FromMinutes(7), eventName: "repository_dispatch"),
            ], "cursor-2"),
            new GitHubHookDeliveryPage([
                Delivery(100, "g-missing", 0, TimeSpan.FromHours(1)),
                Delivery(90, "g-stale", 500, TimeSpan.FromDays(4)),
            ], "cursor-3"));
        var reconciler = new GitHubDeliveryReconciler(api, _f.Inbox, _f.Options, _f.Clock);

        var report = await reconciler.ReconcileAsync(GitHubReconcileTrigger.Startup);

        Assert.Equal(new string?[] { null, "cursor-2" }, api.Cursors);
        Assert.Equal(2, report.PagesRead);
        Assert.Equal(2, report.DistinctDeliveries);
        Assert.Equal(1, report.AlreadyRecorded);
        Assert.Equal(1, report.Missing);
        Assert.Equal(1, report.SkippedEvents);
        Assert.Equal(1, report.RedeliveriesRequested);
        Assert.False(report.Truncated);
        Assert.Equal(new long[] { 110 }, api.Redelivered);
        Assert.Equal(new[] { "g-missing" }, report.RepairedDeliveryIds);

        // The redelivery arrives signed through the normal path; the next pass has nothing left to do.
        Assert.Equal(202, (await _f.SendAsync("g-missing", "pull_request", GitHubIngressPayloads.PullRequestSynchronize(title: "redelivered"))).StatusCode);
        api.Reset();
        var again = await reconciler.ReconcileAsync(GitHubReconcileTrigger.ConnectivityRestored);
        Assert.Equal(0, again.Missing);
        Assert.Empty(api.Redelivered);
        Assert.Equal(2L, _f.QueueItems);
    }

    [Fact]
    public async Task FetchAndIngestUsesTheSameReceiptGuardIdempotently()
    {
        var body = GitHubIngressPayloads.PullRequestSynchronize();
        using var original = JsonDocument.Parse(body);
        // The App API returns the payload as parsed JSON, so the re-serialized bytes differ from the signed original.
        var reserialized = JsonSerializer.SerializeToUtf8Bytes(original.RootElement);
        Assert.NotEqual(Sha256Digest.Compute(body), Sha256Digest.Compute(reserialized));
        var api = new FakeDeliveryApi(new GitHubHookDeliveryPage([Delivery(201, "g-fetch", 504, TimeSpan.FromMinutes(1))], null))
        {
            Payload = reserialized,
        };
        GitHubWebhookIngress? ingress = null;
        _f.Options.ReconcileMode = GitHubReconcileMode.FetchAndIngest;
        var reconciler = new GitHubDeliveryReconciler(api, _f.Inbox, _f.Options, _f.Clock, () => ingress);
        ingress = _f.CreateIngress(reconciler);

        Assert.Equal(1, await ingress.ReconcileFailedDeliveriesAsync("github"));
        api.Reset();
        var second = await reconciler.ReconcileAsync(GitHubReconcileTrigger.Operator);

        Assert.Equal(0, second.Missing);
        Assert.Equal(0, second.Ingested);
        Assert.Equal(1L, _f.Receipts);
        Assert.Equal(1L, _f.QueueItems);
        Assert.Equal("reconciled", _f.Scalar("SELECT status FROM inbox_receipts WHERE delivery_id = 'g-fetch'"));
        Assert.Equal(0L, _f.Count("SELECT signature_verified FROM github_inbox_deliveries WHERE delivery_id = 'g-fetch'"));

        // The signed original arrives late with its exact bytes (re-serialized digest differs): duplicate, not conflict.
        var late = await ingress.IngestGitHubAsync(new GitHubWebhookRequest(
            GitHubIngressFixture.Headers("g-fetch", "pull_request", body), new MemoryStream(body)));
        Assert.Equal(200, late.StatusCode);
        Assert.True(late.Duplicate);
        Assert.Equal(1L, _f.QueueItems);
    }

    [Fact]
    public async Task PagingIsBoundedAndConcurrentTriggersShareOnePass()
    {
        _f.Options.ReconcileMaxPages = 2;
        var gate = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var api = new FakeDeliveryApi(
            new GitHubHookDeliveryPage([Delivery(3, "g-p1", 500, TimeSpan.FromMinutes(1))], "c2"),
            new GitHubHookDeliveryPage([Delivery(2, "g-p2", 500, TimeSpan.FromMinutes(2))], "c3"),
            new GitHubHookDeliveryPage([Delivery(1, "g-p3", 500, TimeSpan.FromMinutes(3))], null))
        {
            Gate = gate.Task,
        };
        var reconciler = new GitHubDeliveryReconciler(api, _f.Inbox, _f.Options, _f.Clock);

        var first = reconciler.ReconcileAsync(GitHubReconcileTrigger.AuthorityChanged);
        var joined = reconciler.ReconcileAsync(GitHubReconcileTrigger.GapDetected);
        gate.SetResult();
        var report = await first;

        Assert.Same(report, await joined);
        Assert.Equal(2, report.PagesRead);
        Assert.True(report.Truncated);
        Assert.Equal(new long[] { 2, 3 }, api.Redelivered);
    }

    private sealed class FakeDeliveryApi(params GitHubHookDeliveryPage[] pages) : IGitHubHookDeliveryApi
    {
        private readonly ConcurrentQueue<long> _redelivered = new();
        private readonly ConcurrentQueue<string?> _cursors = new();

        public byte[]? Payload { get; init; }

        public Task? Gate { get; init; }

        public IReadOnlyList<long> Redelivered => [.. _redelivered];

        public IReadOnlyList<string?> Cursors => [.. _cursors];

        public void Reset()
        {
            _redelivered.Clear();
            _cursors.Clear();
        }

        public async Task<GitHubHookDeliveryPage> ListHookDeliveriesAsync(string? cursor, int perPage, CancellationToken ct = default)
        {
            Assert.Equal(100, perPage);
            if (Gate is not null)
                await Gate;
            _cursors.Enqueue(cursor);
            if (cursor is null)
                return pages[0];
            int index = Array.FindIndex(pages, p => p.NextCursor == cursor);
            return index >= 0 && index + 1 < pages.Length ? pages[index + 1] : new GitHubHookDeliveryPage([], null);
        }

        public Task<bool> RedeliverHookDeliveryAsync(long hookDeliveryId, CancellationToken ct = default)
        {
            _redelivered.Enqueue(hookDeliveryId);
            return Task.FromResult(true);
        }

        public Task<GitHubHookDeliveryPayload?> GetHookDeliveryPayloadAsync(long hookDeliveryId, CancellationToken ct = default) =>
            Task.FromResult<GitHubHookDeliveryPayload?>(Payload is null ? null : new GitHubHookDeliveryPayload(hookDeliveryId, "g-fetch", "pull_request", Payload));
    }
}

public sealed class GitHubIngressAppClientTests : IDisposable
{
    private const string Repo = "octo/repo";
    private static readonly string Head = new('b', 40);

    private readonly RSA _rsa = RSA.Create(2048);
    private readonly FakeTimeProvider _clock = new(new DateTimeOffset(2026, 12, 18, 12, 0, 0, TimeSpan.Zero));
    private readonly FakeGitHub _github = new();
    private readonly HttpClient _http;

    public GitHubIngressAppClientTests()
    {
        _http = new HttpClient(_github);
        _github.Route("POST /app/installations/42/access_tokens", _ =>
            Json(HttpStatusCode.Created, $$$"""{"token":"ghs_installationtoken0000000001","expires_at":"{{{_clock.GetUtcNow().AddHours(1):O}}}"}"""));
    }

    public void Dispose()
    {
        _http.Dispose();
        _rsa.Dispose();
    }

    private GitHubAppClient Client(string? pem = null, Action<GitHubAppClientOptions>? configure = null)
    {
        var options = new GitHubAppClientOptions { ApiBase = new Uri("https://api.github.test"), AppId = "777", InstallationId = 42 };
        configure?.Invoke(options);
        return new GitHubAppClient(_http, options, new StaticGitHubAppPrivateKeySource(pem ?? _rsa.ExportRSAPrivateKeyPem()), _clock);
    }

    private static HttpResponseMessage Json(HttpStatusCode status, string json) =>
        new(status) { Content = new StringContent(json, Encoding.UTF8, "application/json") };

    private static string PullRequestJson(bool merged = false) => $$$"""
        {"number":7,"state":"{{{(merged ? "closed" : "open")}}}","draft":false,"merged":{{{(merged ? "true" : "false")}}},"mergeable":true,
         "mergeable_state":"clean","merge_commit_sha":"{{{new string('c', 40)}}}","node_id":"PR_kw7","maintainer_can_modify":true,
         "html_url":"https://github.com/octo/repo/pull/7","user":{"login":"alice"},
         "head":{"sha":"{{{Head}}}","ref":"feature/x","repo":{"full_name":"octo/repo"}},"base":{"sha":"{{{new string('d', 40)}}}","ref":"main"}}
        """;

    [Fact]
    public async Task MintsAnRs256AppJwtWithBackdatedIssueTimeAndAtMostTenMinutes()
    {
        using var client = Client();
        _github.Route("GET /repos/octo/repo/pulls/7", _ => Json(HttpStatusCode.OK, PullRequestJson()));

        await client.GetPullRequestAsync(Repo, 7);

        var exchange = Assert.Single(_github.Requests, r => r.Path == "/app/installations/42/access_tokens");
        var jwt = exchange.Authorization!["Bearer ".Length..];
        var parts = jwt.Split('.');
        Assert.Equal(3, parts.Length);
        using var header = JsonDocument.Parse(Base64Url.DecodeFromChars(parts[0]));
        Assert.Equal("RS256", header.RootElement.GetProperty("alg").GetString());
        using var claims = JsonDocument.Parse(Base64Url.DecodeFromChars(parts[1]));
        long iat = claims.RootElement.GetProperty("iat").GetInt64();
        long exp = claims.RootElement.GetProperty("exp").GetInt64();
        Assert.Equal("777", claims.RootElement.GetProperty("iss").GetString());
        Assert.Equal(_clock.GetUtcNow().AddSeconds(-60).ToUnixTimeSeconds(), iat);
        Assert.True(exp - iat <= 600);
        Assert.True(exp > _clock.GetUtcNow().ToUnixTimeSeconds());
        Assert.True(_rsa.VerifyData(Encoding.ASCII.GetBytes(parts[0] + "." + parts[1]), Base64Url.DecodeFromChars(parts[2]),
            HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1));
        var get = Assert.Single(_github.Requests, r => r.Path == "/repos/octo/repo/pulls/7");
        Assert.Equal("Bearer ghs_installationtoken0000000001", get.Authorization);
        Assert.Equal("2022-11-28", get.ApiVersion);
    }

    [Fact]
    public async Task InstallationTokenIsSingleFlightCachedAndRefreshedAheadOfExpiry()
    {
        var release = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        _github.Route("POST /app/installations/42/access_tokens", async _ =>
        {
            await release.Task;
            return Json(HttpStatusCode.Created, $$$"""{"token":"ghs_installationtoken0000000002","expires_at":"{{{_clock.GetUtcNow().AddHours(1):O}}}"}""");
        });
        _github.Route("GET /repos/octo/repo/pulls/7", _ => Json(HttpStatusCode.OK, PullRequestJson()));
        using var client = Client();

        var calls = Enumerable.Range(0, 5).Select(_ => client.GetPullRequestAsync(Repo, 7)).ToArray();
        await Task.Delay(100);
        release.SetResult();
        await Task.WhenAll(calls);

        Assert.Single(_github.Requests, r => r.Path == "/app/installations/42/access_tokens");
        Assert.Equal(5, _github.Requests.Count(r => r.Path == "/repos/octo/repo/pulls/7" && r.Authorization == "Bearer ghs_installationtoken0000000002"));

        _clock.Advance(TimeSpan.FromMinutes(50));
        await client.GetPullRequestAsync(Repo, 7);
        Assert.Single(_github.Requests, r => r.Path == "/app/installations/42/access_tokens");

        _clock.Advance(TimeSpan.FromMinutes(6)); // Within 5 minutes of expiry: refresh.
        await client.GetPullRequestAsync(Repo, 7);
        Assert.Equal(2, _github.Requests.Count(r => r.Path == "/app/installations/42/access_tokens"));
    }

    [Fact]
    public async Task InstallationTokensAreNarrowedToTheConfiguredRepositoriesAndPermissions()
    {
        _github.Route("GET /repos/octo/repo/pulls/7", _ => Json(HttpStatusCode.OK, PullRequestJson()));
        using (var unrestricted = Client())
        {
            await unrestricted.GetPullRequestAsync(Repo, 7);
        }

        Assert.Equal("{}", Assert.Single(_github.Requests, r => r.Path == "/app/installations/42/access_tokens").Body);

        using var narrowed = Client(configure: o =>
        {
            o.InstallationTokenRepositories.Add("repo");
            o.InstallationTokenRepositoryIds.Add(1296269);
            o.InstallationTokenPermissions["pull_requests"] = "read";
            o.InstallationTokenPermissions["contents"] = "write";
        });
        await narrowed.GetPullRequestAsync(Repo, 7);

        var exchange = _github.Requests.Where(r => r.Path == "/app/installations/42/access_tokens").Last();
        using var json = JsonDocument.Parse(exchange.Body!);
        Assert.Equal(["repo"], json.RootElement.GetProperty("repositories").EnumerateArray().Select(e => e.GetString()));
        Assert.Equal([1296269L], json.RootElement.GetProperty("repository_ids").EnumerateArray().Select(e => e.GetInt64()));
        var permissions = json.RootElement.GetProperty("permissions");
        Assert.Equal("read", permissions.GetProperty("pull_requests").GetString());
        Assert.Equal("write", permissions.GetProperty("contents").GetString());

        Assert.Throws<ArgumentException>(() => Client(configure: o => o.InstallationTokenPermissions["contents"] = "owner"));
        Assert.Throws<ArgumentException>(() => Client(configure: o => o.InstallationTokenRepositories.Add("octo/repo")));
    }

    [Fact]
    public async Task FetchesPullRequestsWithMergedStateAndNoTestMergeSha()
    {
        _github.Route("GET /repos/octo/repo/pulls/7", _ => Json(HttpStatusCode.OK, PullRequestJson()));
        _github.Route("GET /repos/octo/repo/pulls/8", _ => Json(HttpStatusCode.OK, PullRequestJson(merged: true)));
        using var client = Client();

        var open = await client.GetPullRequestDetailAsync(Repo, 7);
        var merged = await client.GetPullRequestAsync(Repo, 8);
        var missing = await client.GetPullRequestAsync(Repo, 9);

        Assert.NotNull(open);
        Assert.Equal(Head, open.State.HeadSha);
        Assert.Equal("main", open.State.BaseRef);
        Assert.Equal("open", open.State.State);
        Assert.Null(open.State.MergeCommitSha);
        Assert.Equal("PR_kw7", open.NodeId);
        Assert.Equal("octo/repo", open.HeadRepository);
        Assert.Equal("merged", merged!.State);
        Assert.Equal(new string('c', 40), merged.MergeCommitSha);
        Assert.Null(missing);
    }

    [Fact]
    public async Task BranchProtectionReportsStrictChecksMergeQueueAndAppBypass()
    {
        _github.Route("GET /repos/octo/repo/branches/main/protection", _ => Json(HttpStatusCode.OK, """
            {"required_status_checks":{"strict":true,"contexts":["ci/build"],"checks":[{"context":"ci/test","app_id":1}]},
             "required_pull_request_reviews":{"required_approving_review_count":1}}
            """));
        _github.Route("GET /repos/octo/repo/rules/branches/main", _ => Json(HttpStatusCode.OK, """
            [{"type":"required_status_checks","ruleset_id":11,"parameters":{"strict_required_status_checks_policy":true,
              "required_status_checks":[{"context":"ci/lint"}]}},
             {"type":"pull_request","ruleset_id":11,"parameters":{"required_approving_review_count":2}}]
            """));
        _github.Route("GET /repos/octo/repo/rulesets/11", _ => Json(HttpStatusCode.OK,
            """{"id":11,"enforcement":"active","current_user_can_bypass":"never","bypass_actors":[]}"""));
        using var client = Client();

        var safe = await client.InspectBranchProtectionAsync(Repo, "main");

        Assert.True(safe.Protection.Protected);
        Assert.True(safe.Protection.StrictUpToDate);
        Assert.False(safe.Protection.UsesMergeQueue);
        Assert.Equal(new[] { "ci/build", "ci/lint", "ci/test" }, safe.Protection.RequiredStatusChecks);
        Assert.Equal(2, safe.Protection.RequiredApprovingReviewCount);
        Assert.False(safe.AppCanBypass);
        Assert.True(safe.SafeForAutoMerge);
        var plain = await client.GetBranchProtectionAsync(Repo, "main");
        Assert.Equal(safe.Protection with { RequiredStatusChecks = [] }, plain with { RequiredStatusChecks = [] });
        Assert.Equal(safe.Protection.RequiredStatusChecks, plain.RequiredStatusChecks);

        _github.Route("GET /repos/octo/repo/rulesets/11", _ => Json(HttpStatusCode.OK, """
            {"id":11,"enforcement":"active","current_user_can_bypass":"never",
             "bypass_actors":[{"actor_id":777,"actor_type":"Integration","bypass_mode":"always"}]}
            """));
        var bypassed = await client.InspectBranchProtectionAsync(Repo, "main");
        Assert.True(bypassed.AppCanBypass);
        Assert.False(bypassed.SafeForAutoMerge);

        _github.Route("GET /repos/octo/repo/branches/release%2F1.0/protection", _ => Json(HttpStatusCode.NotFound, """{"message":"Branch not protected"}"""));
        _github.Route("GET /repos/octo/repo/rules/branches/release%2F1.0", _ => Json(HttpStatusCode.OK,
            """[{"type":"merge_queue","ruleset_id":12,"parameters":{}}]"""));
        _github.Route("GET /repos/octo/repo/rulesets/12", _ => Json(HttpStatusCode.OK,
            """{"id":12,"enforcement":"active","current_user_can_bypass":"always"}"""));
        var queue = await client.InspectBranchProtectionAsync(Repo, "release/1.0");
        Assert.True(queue.Protection.UsesMergeQueue);
        Assert.True(queue.AppCanBypass);
        Assert.False(queue.SafeForAutoMerge);
    }

    [Fact]
    public async Task MergeIsPinnedToTheHeadShaAndRefusedWithoutIt()
    {
        string? sent = null;
        _github.Route("PUT /repos/octo/repo/pulls/7/merge", r =>
        {
            sent = r.Body;
            return Json(HttpStatusCode.OK, $$$"""{"merged":true,"sha":"{{{new string('f', 40)}}}","message":"Pull Request successfully merged"}""");
        });
        _github.Route("PUT /repos/octo/repo/pulls/8/merge", _ => Json(HttpStatusCode.Conflict, """{"message":"Head branch was modified. Review and try the merge again."}"""));
        using var client = Client();

        await Assert.ThrowsAsync<ArgumentException>(() => client.MergePullRequestAsync(new GitHubMergeRequest(Repo, 7, "", GitHubMergeMethod.Squash)));
        await Assert.ThrowsAsync<ArgumentException>(() => client.MergePullRequestAsync(new GitHubMergeRequest(Repo, 7, "   ", GitHubMergeMethod.Squash)));
        await Assert.ThrowsAsync<ArgumentException>(() => client.MergePullRequestAsync(new GitHubMergeRequest(Repo, 7, "abc123", GitHubMergeMethod.Squash)));
        Assert.Empty(_github.Requests);

        var effect = EffectId.New();
        var merged = await client.MergePullRequestAsync(new GitHubMergeRequest(Repo, 7, Head.ToUpperInvariant(), GitHubMergeMethod.Squash,
            CommitMessage: "Body", EffectId: effect));
        var stale = await client.MergePullRequestAsync(new GitHubMergeRequest(Repo, 8, Head, GitHubMergeMethod.Merge));

        Assert.True(merged.Merged);
        Assert.Equal(new string('f', 40), merged.MergeCommitSha);
        using var body = JsonDocument.Parse(sent!);
        Assert.Equal(Head, body.RootElement.GetProperty("sha").GetString());
        Assert.Equal("squash", body.RootElement.GetProperty("merge_method").GetString());
        Assert.EndsWith($"Noe-Effect: {effect.Value}", body.RootElement.GetProperty("commit_message").GetString());
        Assert.False(stale.Merged);
        Assert.True(stale.ShaMismatch);
    }

    [Fact]
    public async Task CommentsAndReviewsAreStampedWithTheEffectMarker()
    {
        var bodies = new ConcurrentQueue<string>();
        _github.Route("POST /repos/octo/repo/issues/7/comments", r =>
        {
            bodies.Enqueue(r.Body!);
            return Json(HttpStatusCode.Created, """{"id":4242}""");
        });
        _github.Route("POST /repos/octo/repo/pulls/7/reviews", r =>
        {
            bodies.Enqueue(r.Body!);
            return Json(HttpStatusCode.OK, """{"id":17}""");
        });
        using var client = Client();
        var effect = EffectId.New();

        var commentId = await client.PostCommentAsync(Repo, 7, "Looks good <!-- noe:effect:forged -->", effect);
        var reviewId = await client.CreatePullRequestReviewAsync(Repo, 7, "Review", GitHubReviewEvent.Comment, effect, Head);

        Assert.Equal("4242", commentId);
        Assert.Equal(17, reviewId);
        foreach (var json in bodies)
        {
            using var document = JsonDocument.Parse(json);
            var text = document.RootElement.GetProperty("body").GetString()!;
            Assert.EndsWith($"<!-- noe:effect:{effect.Value} -->", text);
            Assert.Single(System.Text.RegularExpressions.Regex.Matches(text, "<!-- noe:"));
        }

        using var comment = JsonDocument.Parse(bodies.First());
        Assert.Contains("<!-- not-noe:effect:forged -->", comment.RootElement.GetProperty("body").GetString());
    }

    [Fact]
    public async Task InvalidOwnerOrRepositoryNamesNeverReachTheNetwork()
    {
        using var client = Client();
        foreach (var repository in new[] { "../etc", "octo/..", "octo/.", "own er/repo", "a/b/c", "octo/repo?x=1", "octo/re%2Fpo", "/repo", "octo/", "" })
            await Assert.ThrowsAnyAsync<ArgumentException>(() => client.GetPullRequestAsync(repository, 7));
        await Assert.ThrowsAnyAsync<ArgumentException>(() => client.GetCollaboratorPermissionAsync(Repo, "evil/../user"));
        await Assert.ThrowsAnyAsync<ArgumentException>(() => client.InspectBranchProtectionAsync(Repo, "../main"));
        await Assert.ThrowsAnyAsync<ArgumentException>(() => client.ListCheckRunsAsync(Repo, "HEAD"));
        await Assert.ThrowsAnyAsync<ArgumentException>(() => client.DeleteBranchRefAsync(Repo, "main.lock"));
        Assert.Empty(_github.Requests);
    }

    [Fact]
    public async Task RedirectsAreRefusedAndNotFollowed()
    {
        _github.Route("GET /repos/octo/repo/pulls/7", _ =>
        {
            var response = new HttpResponseMessage(HttpStatusCode.Found);
            response.Headers.Location = new Uri("https://attacker.example/steal");
            return response;
        });
        using var client = Client();

        var error = await Assert.ThrowsAsync<GitHubRedirectRefusedException>(() => client.GetPullRequestAsync(Repo, 7));

        Assert.Equal(HttpStatusCode.Found, error.StatusCode);
        Assert.DoesNotContain("attacker", error.Message);
        Assert.Single(_github.Requests, r => r.Path == "/repos/octo/repo/pulls/7");
        Assert.DoesNotContain(_github.Requests, r => r.Host != "api.github.test");
    }

    [Fact]
    public async Task PrivateKeyAndTokensNeverAppearInExceptions()
    {
        const string bogus = "-----BEGIN RSA PRIVATE KEY-----\nTOPSECRETKEYMATERIALTOPSECRETKEYMATERIAL\n-----END RSA PRIVATE KEY-----";
        using (var broken = Client(bogus))
        {
            var error = await Assert.ThrowsAsync<GitHubAppAuthenticationException>(() => broken.GetPullRequestAsync(Repo, 7));
            Assert.DoesNotContain("TOPSECRET", error.ToString());
            Assert.DoesNotContain("BEGIN", error.ToString());
            Assert.Null(error.InnerException);
        }

        var pem = _rsa.ExportRSAPrivateKeyPem();
        _github.Route("POST /app/installations/42/access_tokens", r =>
            Json(HttpStatusCode.Unauthorized, JsonSerializer.Serialize(new Dictionary<string, string> { ["message"] = $"Bad credentials {r.Authorization}" })));
        using var client = Client(pem);
        var denied = await Assert.ThrowsAsync<GitHubAppAuthenticationException>(() => client.GetPullRequestAsync(Repo, 7));
        Assert.Equal(HttpStatusCode.Unauthorized, denied.StatusCode);
        var jwt = _github.Requests.Last().Authorization!["Bearer ".Length..];
        Assert.DoesNotContain(jwt, denied.ToString());
        Assert.DoesNotContain("PRIVATE KEY", denied.ToString());

        _github.Route("POST /app/installations/42/access_tokens", _ =>
            Json(HttpStatusCode.Created, $$$"""{"token":"ghs_installationtoken0000000003","expires_at":"{{{_clock.GetUtcNow().AddHours(1):O}}}"}"""));
        _github.Route("GET /repos/octo/repo/pulls/7", r =>
            Json(HttpStatusCode.InternalServerError, JsonSerializer.Serialize(new Dictionary<string, string> { ["message"] = $"oops {r.Authorization} eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiI3NzcifQ.c2lnbmF0dXJl" })));
        var echoed = await Assert.ThrowsAsync<GitHubApiException>(() => client.GetPullRequestAsync(Repo, 7));
        Assert.DoesNotContain("ghs_installationtoken0000000003", echoed.Message);
        Assert.DoesNotContain("eyJhbGciOiJSUzI1NiJ9", echoed.Message);
        Assert.Contains("[redacted]", echoed.Message);
    }

    [Fact]
    public async Task CheckRunsAreUpsertedByExternalIdEffect()
    {
        var effect = EffectId.New();
        string? created = null;
        string? patched = null;
        _github.Route($"GET /repos/octo/repo/commits/{Head}/check-runs", _ => Json(HttpStatusCode.OK, """{"total_count":0,"check_runs":[]}"""));
        _github.Route("POST /repos/octo/repo/check-runs", r =>
        {
            created = r.Body;
            return Json(HttpStatusCode.Created, $$$"""{"id":55,"name":"noe/proof-of-work","head_sha":"{{{Head}}}","status":"in_progress","external_id":"{{{effect.Value}}}"}""");
        });
        using var client = Client();

        var run = await client.UpsertCheckRunAsync(new GitHubCheckRunUpsert(Repo, "noe/proof-of-work", Head, effect.Value, "in_progress"));
        Assert.Equal(55, run.Id);
        using (var body = JsonDocument.Parse(created!))
        {
            Assert.Equal(effect.Value, body.RootElement.GetProperty("external_id").GetString());
            Assert.Equal(Head, body.RootElement.GetProperty("head_sha").GetString());
        }

        _github.Route($"GET /repos/octo/repo/commits/{Head}/check-runs", _ => Json(HttpStatusCode.OK, $$$"""
            {"total_count":1,"check_runs":[{"id":55,"name":"noe/proof-of-work","head_sha":"{{{Head}}}","status":"in_progress",
              "external_id":"{{{effect.Value}}}","app":{"id":777,"slug":"noe"}}]}
            """));
        _github.Route("PATCH /repos/octo/repo/check-runs/55", r =>
        {
            patched = r.Body;
            return Json(HttpStatusCode.OK, $$$"""{"id":55,"name":"noe/proof-of-work","head_sha":"{{{Head}}}","status":"completed","conclusion":"success","external_id":"{{{effect.Value}}}"}""");
        });
        var done = await client.UpsertCheckRunAsync(new GitHubCheckRunUpsert(Repo, "noe/proof-of-work", Head, effect.Value, "completed", "success", "Verified", "All checks passed"));

        Assert.Equal("success", done.Conclusion);
        Assert.NotNull(patched);
        Assert.Single(_github.Requests, r => r.Method == "POST" && r.Path == "/repos/octo/repo/check-runs");
        await Assert.ThrowsAsync<ArgumentException>(() => client.UpsertCheckRunAsync(new GitHubCheckRunUpsert(Repo, "x", Head, effect.Value, "completed")));
    }

    [Fact]
    public async Task UpdateBranchSendsExpectedHeadAndHookDeliveriesPageByCursor()
    {
        string? update = null;
        _github.Route("PUT /repos/octo/repo/pulls/7/update-branch", r =>
        {
            update = r.Body;
            return Json(HttpStatusCode.Accepted, """{"message":"Updating pull request branch."}""");
        });
        _github.Route("GET /app/hook/deliveries", r => r.Query.Contains("cursor=next%3D1", StringComparison.Ordinal)
            ? Json(HttpStatusCode.OK, """[{"id":2,"guid":"g-2","delivered_at":"2026-12-18T11:00:00Z","status_code":200,"status":"OK","event":"push"}]""")
            : new HttpResponseMessage(HttpStatusCode.OK)
            {
                Content = new StringContent("""[{"id":3,"guid":"g-3","delivered_at":"2026-12-18T11:30:00Z","status_code":502,"status":"failed","event":"pull_request","action":"opened"}]""",
                    Encoding.UTF8, "application/json"),
                Headers = { { "Link", "<https://api.github.test/app/hook/deliveries?per_page=100&cursor=next%3D1>; rel=\"next\"" } },
            });
        _github.Route("POST /app/hook/deliveries/3/attempts", _ => Json(HttpStatusCode.Accepted, "{}"));
        using var client = Client();

        var updated = await client.UpdatePullRequestBranchAsync(Repo, 7, Head);
        var failed = await client.ListFailedDeliveriesAsync(_clock.GetUtcNow().AddDays(-3));
        var redelivered = await client.RequestRedeliveryAsync("g-3");

        Assert.True(updated.Accepted);
        using (var body = JsonDocument.Parse(update!))
            Assert.Equal(Head, body.RootElement.GetProperty("expected_head_sha").GetString());
        var only = Assert.Single(failed);
        Assert.Equal("g-3", only.DeliveryId);
        Assert.Equal(502, only.StatusCode);
        Assert.True(only.Redeliverable);
        Assert.True(redelivered);
        Assert.Contains(_github.Requests, r => r.Path == "/app/hook/deliveries" && r.Query.Contains("cursor=next%3D1", StringComparison.Ordinal));
        Assert.All(_github.Requests.Where(r => r.Path.StartsWith("/app/hook", StringComparison.Ordinal)),
            r => Assert.StartsWith("Bearer eyJ", r.Authorization));
    }

    [Fact]
    public async Task MergeQueueEnqueueIsPinnedToTheExpectedHeadThroughGraphQl()
    {
        string? query = null;
        _github.Route("GET /repos/octo/repo/pulls/7", _ => Json(HttpStatusCode.OK, PullRequestJson()));
        _github.Route("POST /graphql", r =>
        {
            query = r.Body;
            return Json(HttpStatusCode.OK, """{"data":{"enqueuePullRequest":{"mergeQueueEntry":{"id":"MQE_1","position":2,"state":"QUEUED"}}}}""");
        });
        using var client = Client();

        var moved = await client.EnqueueInMergeQueueAsync(Repo, 7, new string('9', 40));
        var queued = await client.EnqueueInMergeQueueAsync(Repo, 7, Head);

        Assert.False(moved.Enqueued);
        Assert.True(queued.Enqueued);
        Assert.Equal("MQE_1", queued.EntryId);
        Assert.Equal(2, queued.Position);
        using var body = JsonDocument.Parse(query!);
        Assert.Contains("enqueuePullRequest", body.RootElement.GetProperty("query").GetString());
        Assert.Equal("PR_kw7", body.RootElement.GetProperty("variables").GetProperty("id").GetString());
        Assert.Equal(Head, body.RootElement.GetProperty("variables").GetProperty("head").GetString());
        Assert.Single(_github.Requests, r => r.Path == "/graphql" && r.Authorization == "Bearer ghs_installationtoken0000000001");
    }

    [Fact]
    public async Task CollaboratorAuthorizationRequiresWriteOrAllowlist()
    {
        _github.Route("GET /repos/octo/repo/collaborators/writer/permission", _ => Json(HttpStatusCode.OK, """{"permission":"write","role_name":"write"}"""));
        _github.Route("GET /repos/octo/repo/collaborators/maint/permission", _ => Json(HttpStatusCode.OK, """{"permission":"write","role_name":"maintain"}"""));
        _github.Route("GET /repos/octo/repo/collaborators/reader/permission", _ => Json(HttpStatusCode.OK, """{"permission":"read","role_name":"triage"}"""));
        using var client = Client();
        var options = new GitHubIngressOptions();
        options.CollaboratorAllowlist.Add("trusted-friend");
        var authorizer = new GitHubCollaboratorAuthorizer(client, options, _clock);

        Assert.True(await authorizer.IsAuthorizedAnswererAsync(Repo, "writer", isBot: false));
        Assert.True(await authorizer.IsAuthorizedAnswererAsync(Repo, "maint", isBot: false));
        Assert.False(await authorizer.IsAuthorizedAnswererAsync(Repo, "reader", isBot: false));
        Assert.False(await authorizer.IsAuthorizedAnswererAsync(Repo, "stranger", isBot: false));
        Assert.False(await authorizer.IsAuthorizedAnswererAsync(Repo, "writer", isBot: true));
        Assert.False(await authorizer.IsAuthorizedAnswererAsync(Repo, "noe-app[bot]", isBot: false));
        Assert.True(await authorizer.IsAuthorizedAnswererAsync(Repo, "trusted-friend", isBot: false));
        Assert.True(await authorizer.IsAuthorizedAnswererAsync(Repo, "writer", isBot: false));
        Assert.Single(_github.Requests, r => r.Path.EndsWith("/writer/permission", StringComparison.Ordinal));
        Assert.DoesNotContain(_github.Requests, r => r.Path.Contains("trusted-friend", StringComparison.Ordinal));
    }

    internal sealed record Recorded(string Method, string Host, string Path, string Query, string? Authorization, string? ApiVersion, string? Body);

    internal sealed class FakeGitHub : HttpMessageHandler
    {
        private readonly ConcurrentDictionary<string, Func<Recorded, Task<HttpResponseMessage>>> _routes = new(StringComparer.Ordinal);
        private readonly ConcurrentQueue<Recorded> _requests = new();

        public IReadOnlyList<Recorded> Requests => [.. _requests];

        public void Route(string key, Func<Recorded, HttpResponseMessage> respond) => _routes[key] = r => Task.FromResult(respond(r));

        public void Route(string key, Func<Recorded, Task<HttpResponseMessage>> respond) => _routes[key] = respond;

        protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken cancellationToken)
        {
            var uri = request.RequestUri!;
            string? body = request.Content is null ? null : await request.Content.ReadAsStringAsync(cancellationToken);
            var recorded = new Recorded(request.Method.Method, uri.Host, uri.AbsolutePath, uri.Query,
                request.Headers.Authorization?.ToString(),
                request.Headers.TryGetValues("X-GitHub-Api-Version", out var versions) ? versions.Single() : null, body);
            _requests.Enqueue(recorded);
            if (_routes.TryGetValue($"{recorded.Method} {recorded.Path}", out var route))
                return await route(recorded);
            return new HttpResponseMessage(HttpStatusCode.NotFound) { Content = new StringContent("""{"message":"Not Found"}""", Encoding.UTF8, "application/json") };
        }
    }
}
