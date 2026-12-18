using System.Buffers;
using System.Data.Common;
using System.Text;
using System.Text.Json;
using Microsoft.Extensions.Hosting;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Contracts.Queues;
using Noe.Ledger;
using Noe.Primitives;

namespace Noe.GitHub.Ingress;

public enum GitHubInboxCommitStatus { Accepted, Duplicate, Conflict }

public sealed record GitHubInboxCommitResult(GitHubInboxCommitStatus Status, WebhookReceipt? Receipt);

/// <summary>Everything one delivery commits: the receipt, its companion details and the inbox queue item.</summary>
public sealed record GitHubInboxRecord(
    WebhookId WebhookId,
    GitHubDeliveryContext Delivery,
    NormalizedGitHubEvent Event,
    string ReceiptStatus,
    DateTimeOffset ExpiresAt);

/// <summary>Companion schema for GitHub delivery details that <c>inbox_receipts</c> (D07) does not carry.</summary>
public static class GitHubIngressSchemaSql
{
    public const string Create = """
        CREATE TABLE IF NOT EXISTS github_inbox_deliveries (
            delivery_id TEXT PRIMARY KEY,
            webhook_id TEXT NOT NULL,
            event_id TEXT NOT NULL,
            event_name TEXT NOT NULL,
            event_type TEXT NOT NULL,
            action TEXT,
            repository TEXT,
            installation_id INTEGER,
            payload_digest TEXT NOT NULL,
            payload_ref TEXT NOT NULL,
            content_length INTEGER NOT NULL,
            signature_verified INTEGER NOT NULL CHECK (signature_verified IN (0,1)),
            origin_effect_id TEXT,
            authority_term INTEGER NOT NULL,
            received_at_ms INTEGER NOT NULL,
            expires_at_ms INTEGER NOT NULL
        ) STRICT, WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS ix_github_inbox_deliveries_received ON github_inbox_deliveries(received_at_ms);
        """;

    /// <summary>
    /// Index for payload-replay detection, created by <see cref="GitHubInboxStore.EnsureSchemaAsync"/> after
    /// <see cref="Create"/> (which stays the verbatim DDL frozen in the v2 migration). Replays are matched on the payload
    /// digest alone: <c>X-GitHub-Event</c> is not covered by the signature, so it cannot scope dedupe (R-RET15A M6).
    /// The superseded <c>(payload_digest, event_name, received_at_ms)</c> index is dropped.
    /// </summary>
    public const string ReplayIndex = """
        DROP INDEX IF EXISTS ix_github_inbox_deliveries_payload;
        CREATE INDEX IF NOT EXISTS ix_github_inbox_deliveries_payload_received ON github_inbox_deliveries(payload_digest, received_at_ms);
        """;
}

/// <summary>
/// Commits a GitHub delivery durably (Astra B03, §6.3): the D07 <c>inbox_receipts</c> row, the companion
/// <c>github_inbox_deliveries</c> row and the D05 <c>inbox</c> queue item are written by one callback on the
/// <c>noe.db</c> writer (<c>synchronous=FULL</c>), so they commit or roll back together. The caller acknowledges
/// only after this returns. A repeated delivery ID with the same digest is a duplicate and enqueues nothing; with a
/// different digest it is a conflict, except over a receipt that reconciliation fetched through the App API.
/// </summary>
public sealed class GitHubInboxStore
{
    public const string Source = GitHubIngressOptions.ProviderName;
    public static readonly QueueName InboxQueue = new("inbox");
    public const string StatusAccepted = "accepted";
    public const string StatusReconciled = "reconciled";

    private readonly ISqliteWriteExecutor _writer;
    private readonly SqliteExecutionLedger _ledger;
    private readonly INoeQueue _queue;
    private readonly Func<AuthorityTerm>? _currentTerm;
    private readonly GitHubPayloadStore? _payloadStore;
    private readonly TimeProvider _timeProvider;
    private readonly TimeSpan _payloadRetention;
    private readonly SemaphoreSlim _schemaGate = new(1, 1);
    private volatile bool _schemaReady;

    public GitHubInboxStore(
        ISqliteWriteExecutor writer,
        SqliteExecutionLedger ledger,
        INoeQueue queue,
        Func<AuthorityTerm>? currentTerm = null,
        GitHubPayloadStore? payloadStore = null,
        TimeProvider? timeProvider = null,
        TimeSpan? payloadRetention = null)
    {
        _writer = writer ?? throw new ArgumentNullException(nameof(writer));
        _ledger = ledger ?? throw new ArgumentNullException(nameof(ledger));
        _queue = queue ?? throw new ArgumentNullException(nameof(queue));
        _currentTerm = currentTerm;
        _payloadStore = payloadStore;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _payloadRetention = payloadRetention is { } retention && retention > TimeSpan.Zero
            ? retention
            : payloadStore?.PayloadRetention ?? TimeSpan.FromDays(7);
    }

    public static string IdempotencyKey(string deliveryId) => $"{Source}:{deliveryId}";

    public async ValueTask EnsureSchemaAsync(CancellationToken ct = default)
    {
        if (_schemaReady)
            return;
        await _schemaGate.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            if (_schemaReady)
                return;
            await _writer.ExecuteAsync((unit, _) =>
            {
                using var command = Command(unit, GitHubIngressSchemaSql.Create);
                command.ExecuteNonQuery();
                using var replayIndex = Command(unit, GitHubIngressSchemaSql.ReplayIndex);
                return ValueTask.FromResult(replayIndex.ExecuteNonQuery());
            }, ct).ConfigureAwait(false);
            _schemaReady = true;
        }
        finally
        {
            _schemaGate.Release();
        }
    }

    /// <param name="record">The delivery to commit.</param>
    /// <param name="payloadReplayWindow">
    /// When positive, a new delivery ID whose payload digest matches a delivery received within this window is a replay
    /// of a captured signed body, whatever <c>X-GitHub-Event</c> it claims (the header is unsigned): it is deduplicated
    /// against the original receipt and enqueues nothing.
    /// </param>
    /// <param name="ct">Cancellation.</param>
    public async ValueTask<GitHubInboxCommitResult> CommitAsync(GitHubInboxRecord record, CancellationToken ct = default,
        TimeSpan? payloadReplayWindow = null)
    {
        ArgumentNullException.ThrowIfNull(record);
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        var delivery = record.Delivery;
        var deliveryId = delivery.DeliveryId;
        return await _writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            // Sample the term under the writer: a deposed authority must not admit work.
            var term = _currentTerm?.Invoke() ?? default;
            if (payloadReplayWindow is { } window && window > TimeSpan.Zero && ReadReceiptStatus(unit, deliveryId) is null &&
                FindPayloadReplayOriginal(unit, delivery, window) is { } original)
            {
                // Same signed bytes under a fresh delivery ID: a replay, never a new event (T15-L2).
                return ValueTask.FromResult(new GitHubInboxCommitResult(
                    GitHubInboxCommitStatus.Duplicate, ReadReceipt(unit, original, deduplicated: true)));
            }

            bool isNew;
            try
            {
                isNew = _ledger.RecordInboxReceipt(unit, Source, deliveryId, delivery.PayloadDigest, record.ReceiptStatus, record.ExpiresAt);
            }
            catch (InboxReceiptConflictException)
            {
                var status = ReadReceiptStatus(unit, deliveryId);
                // A receipt reconciled from the App API holds re-serialized bytes; the signed original is the same delivery.
                return ValueTask.FromResult(status == StatusReconciled
                    ? new GitHubInboxCommitResult(GitHubInboxCommitStatus.Duplicate, ReadReceipt(unit, deliveryId, deduplicated: true))
                    : new GitHubInboxCommitResult(GitHubInboxCommitStatus.Conflict, null));
            }

            if (!isNew)
                return ValueTask.FromResult(new GitHubInboxCommitResult(GitHubInboxCommitStatus.Duplicate, ReadReceipt(unit, deliveryId, deduplicated: true)));

            var envelope = record.Event.Envelope;
            long receivedMs = delivery.ReceivedAt.ToUnixTimeMilliseconds();
            using (var insert = Command(unit, """
                INSERT INTO github_inbox_deliveries (delivery_id, webhook_id, event_id, event_name, event_type, action, repository,
                    installation_id, payload_digest, payload_ref, content_length, signature_verified, origin_effect_id,
                    authority_term, received_at_ms, expires_at_ms)
                VALUES ($delivery, $webhook, $event, $name, $type, $action, $repo, $installation, $digest, $ref, $length,
                    $verified, $origin, $term, $received, $expires)
                ON CONFLICT(delivery_id) DO UPDATE SET webhook_id = excluded.webhook_id, event_id = excluded.event_id,
                    event_name = excluded.event_name, event_type = excluded.event_type, action = excluded.action,
                    repository = excluded.repository, installation_id = excluded.installation_id,
                    payload_digest = excluded.payload_digest, payload_ref = excluded.payload_ref,
                    content_length = excluded.content_length, signature_verified = excluded.signature_verified,
                    origin_effect_id = excluded.origin_effect_id, authority_term = excluded.authority_term,
                    received_at_ms = excluded.received_at_ms, expires_at_ms = excluded.expires_at_ms
                """,
                ("$delivery", deliveryId), ("$webhook", record.WebhookId.Value), ("$event", envelope.EventId.Value),
                ("$name", delivery.EventName), ("$type", envelope.EventType), ("$action", record.Event.Action),
                ("$repo", record.Event.Repository), ("$installation", record.Event.InstallationId),
                ("$digest", delivery.PayloadDigest.Value), ("$ref", delivery.PayloadRef), ("$length", delivery.ContentLength),
                ("$verified", delivery.SignatureVerified ? 1L : 0L), ("$origin", envelope.OriginEffectId?.Value),
                ("$term", term.Value), ("$received", receivedMs), ("$expires", record.ExpiresAt.ToUnixTimeMilliseconds())))
            {
                insert.ExecuteNonQuery();
            }

            var repository = record.Event.Repository;
            _queue.Enqueue(unit, InboxQueue, new EnqueueRequest
            {
                PayloadJson = GitHubInboxItem.Serialize(record),
                IdempotencyKey = IdempotencyKey(deliveryId),
                OrderingKey = repository is null ? null : $"repo:{repository.ToLowerInvariant()}",
                Lane = QueueLane.Default,
                AuthorityTerm = term,
                CorrelationId = deliveryId,
            });

            return ValueTask.FromResult(new GitHubInboxCommitResult(GitHubInboxCommitStatus.Accepted,
                ToReceipt(record, deduplicated: false)));
        }, ct).ConfigureAwait(false);
    }

    public async ValueTask<WebhookReceipt?> GetReceiptAsync(string deliveryId, CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(deliveryId);
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        return await _writer.ExecuteAsync((unit, _) => ValueTask.FromResult(ReadReceipt(unit, deliveryId, deduplicated: false)), ct)
            .ConfigureAwait(false);
    }

    /// <summary>Delivery IDs among <paramref name="deliveryIds"/> that already hold an inbox receipt.</summary>
    public async ValueTask<IReadOnlySet<string>> FindRecordedAsync(IReadOnlyCollection<string> deliveryIds, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(deliveryIds);
        var found = new HashSet<string>(StringComparer.Ordinal);
        foreach (var chunk in deliveryIds.Distinct(StringComparer.Ordinal).Chunk(200))
        {
            var rows = await _writer.ExecuteAsync((unit, _) =>
            {
                var names = new StringBuilder();
                var parameters = new (string, object?)[chunk.Length + 1];
                parameters[0] = ("$source", Source);
                for (int i = 0; i < chunk.Length; i++)
                {
                    if (i > 0)
                        names.Append(',');
                    names.Append("$d").Append(i);
                    parameters[i + 1] = ($"$d{i}", chunk[i]);
                }

                using var query = Command(unit,
                    $"SELECT delivery_id FROM inbox_receipts WHERE source = $source AND delivery_id IN ({names})", parameters);
                using var reader = query.ExecuteReader();
                var list = new List<string>();
                while (reader.Read())
                    list.Add(reader.GetString(0));
                return ValueTask.FromResult(list);
            }, ct).ConfigureAwait(false);
            found.UnionWith(rows);
        }

        return found;
    }

    /// <summary>
    /// Purges expired webhook payload blobs using the store's configured <see cref="GitHubPayloadStore"/> and
    /// retention window while preserving blobs referenced by active/in-flight inbox deliveries and leaving
    /// <c>inbox_receipts</c> dedupe rows intact.
    /// </summary>
    public ValueTask<int> PurgeExpiredPayloadsAsync(CancellationToken ct = default)
    {
        if (_payloadStore is null)
            throw new InvalidOperationException("GitHubPayloadStore is not configured on this GitHubInboxStore instance.");
        return PurgeExpiredPayloadsAsync(_payloadStore, _payloadRetention, _timeProvider.GetUtcNow(), ct);
    }

    /// <summary>
    /// Purges expired webhook payload blobs from <paramref name="payloadStore"/> while preserving blobs referenced
    /// by active (<c>ready</c> or <c>leased</c>) inbox deliveries and keeping <c>inbox_receipts</c> rows intact.
    /// </summary>
    public async ValueTask<int> PurgeExpiredPayloadsAsync(
        GitHubPayloadStore payloadStore,
        TimeSpan retention,
        DateTimeOffset now,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(payloadStore);
        if (retention <= TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(retention), retention, "Payload retention must be positive.");
        var cutoffMs = ComputeCutoffMs(now, retention);
        var protectedDigests = await GetActivePayloadDigestsAsync(cutoffMs, ct).ConfigureAwait(false);
        return payloadStore.PurgeExpiredPayloads(retention, now, protectedDigests);
    }

    /// <summary>
    /// Payload digests referenced by deliveries still pending or in-flight in the <c>inbox</c> queue or received
    /// within the retention window. Fails safe by protecting all recorded delivery digests if the
    /// <c>queue_items</c> table does not yet exist.
    /// </summary>
    public ValueTask<IReadOnlySet<string>> GetActivePayloadDigestsAsync(CancellationToken ct = default) =>
        GetActivePayloadDigestsAsync(ComputeCutoffMs(_timeProvider.GetUtcNow(), _payloadRetention), ct);

    private async ValueTask<IReadOnlySet<string>> GetActivePayloadDigestsAsync(long cutoffMs, CancellationToken ct)
    {
        await EnsureSchemaAsync(ct).ConfigureAwait(false);
        return await _writer.ExecuteAsync((unit, token) =>
        {
            token.ThrowIfCancellationRequested();
            bool hasQueueTable;
            using (var check = Command(unit, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'queue_items' LIMIT 1"))
            {
                hasQueueTable = check.ExecuteScalar() is not null;
            }

            var digests = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            using var query = hasQueueTable
                ? Command(unit, """
                    SELECT DISTINCT d.payload_digest
                    FROM github_inbox_deliveries d
                    JOIN queue_items q
                      ON q.queue_name = $queue
                     AND q.idempotency_key = ($prefix || d.delivery_id)
                    WHERE q.status IN ('ready', 'leased')
                    UNION
                    SELECT DISTINCT payload_digest
                    FROM github_inbox_deliveries
                    WHERE received_at_ms >= $cutoff
                    """, ("$queue", InboxQueue.Value), ("$prefix", Source + ":"), ("$cutoff", cutoffMs))
                : Command(unit, "SELECT DISTINCT payload_digest FROM github_inbox_deliveries");
            using var reader = query.ExecuteReader();
            while (reader.Read())
                digests.Add(reader.GetString(0));
            return ValueTask.FromResult<IReadOnlySet<string>>(digests);
        }, ct).ConfigureAwait(false);
    }

    private static long ComputeCutoffMs(DateTimeOffset now, TimeSpan retention) =>
        retention > now - DateTimeOffset.MinValue
            ? long.MinValue
            : (now - retention).ToUnixTimeMilliseconds();

    /// <summary>
    /// The earliest delivery in <paramref name="window"/> with the same signed payload digest. The event name is
    /// deliberately not compared: it comes from the unsigned <c>X-GitHub-Event</c> header (R-RET15A M6).
    /// </summary>
    private static string? FindPayloadReplayOriginal(IWriteUnit unit, GitHubDeliveryContext delivery, TimeSpan window)
    {
        long since = (delivery.ReceivedAt - window).ToUnixTimeMilliseconds();
        using var query = Command(unit, """
            SELECT d.delivery_id FROM github_inbox_deliveries d
            JOIN inbox_receipts r ON r.source = $source AND r.delivery_id = d.delivery_id
            WHERE d.payload_digest = $digest AND d.delivery_id <> $delivery AND d.received_at_ms >= $since
            ORDER BY d.received_at_ms LIMIT 1
            """, ("$source", Source), ("$digest", delivery.PayloadDigest.Value),
            ("$delivery", delivery.DeliveryId), ("$since", since));
        return query.ExecuteScalar() as string;
    }

    private static string? ReadReceiptStatus(IWriteUnit unit, string deliveryId)
    {
        using var query = Command(unit, "SELECT status FROM inbox_receipts WHERE source = $source AND delivery_id = $delivery",
            ("$source", Source), ("$delivery", deliveryId));
        return query.ExecuteScalar() as string;
    }

    private static WebhookReceipt? ReadReceipt(IWriteUnit unit, string deliveryId, bool deduplicated)
    {
        using var query = Command(unit, """
            SELECT r.payload_digest, r.received_at_ms, d.webhook_id, d.event_name, d.payload_ref, d.content_length,
                d.signature_verified, d.event_id, d.origin_effect_id
            FROM inbox_receipts r LEFT JOIN github_inbox_deliveries d ON d.delivery_id = r.delivery_id
            WHERE r.source = $source AND r.delivery_id = $delivery
            """, ("$source", Source), ("$delivery", deliveryId));
        using var reader = query.ExecuteReader();
        if (!reader.Read())
            return null;
        bool hasDetails = !reader.IsDBNull(2);
        return new WebhookReceipt(
            WebhookId: hasDetails ? new WebhookId(reader.GetString(2)) : new WebhookId($"github:{deliveryId}"),
            Provider: Source,
            DeliveryId: deliveryId,
            EventName: hasDetails ? reader.GetString(3) : "unknown",
            PayloadDigest: new Sha256Digest(reader.GetString(0)),
            StorageRef: hasDetails ? reader.GetString(4) : null,
            ContentLength: hasDetails ? reader.GetInt64(5) : 0,
            ReceivedAt: DateTimeOffset.FromUnixTimeMilliseconds(reader.GetInt64(1)),
            SignatureVerified: hasDetails && reader.GetInt64(6) == 1,
            Deduplicated: deduplicated,
            EventId: hasDetails ? new EventId(reader.GetString(7)) : null,
            OriginEffectId: hasDetails && !reader.IsDBNull(8) ? new EffectId(reader.GetString(8)) : null);
    }

    internal static WebhookReceipt ToReceipt(GitHubInboxRecord record, bool deduplicated) => new(
        record.WebhookId, Source, record.Delivery.DeliveryId, record.Delivery.EventName, record.Delivery.PayloadDigest,
        record.Delivery.PayloadRef, record.Delivery.ContentLength, record.Delivery.ReceivedAt, record.Delivery.SignatureVerified,
        deduplicated, record.Event.Envelope.EventId, record.Event.Envelope.OriginEffectId);

    private static DbCommand Command(IWriteUnit unit, string sql, params ReadOnlySpan<(string Name, object? Value)> args)
    {
        var command = unit.Connection.CreateCommand();
        command.Transaction = unit.Transaction;
        command.CommandText = sql;
        foreach (var (name, value) in args)
        {
            var parameter = command.CreateParameter();
            parameter.ParameterName = name;
            parameter.Value = value ?? DBNull.Value;
            command.Parameters.Add(parameter);
        }

        return command;
    }
}

/// <summary>The <c>inbox</c> queue item written for a GitHub delivery, with its normalized envelope.</summary>
public sealed record GitHubInboxItem(
    string DeliveryId,
    string EventName,
    string? Action,
    WebhookId WebhookId,
    Sha256Digest PayloadDigest,
    string PayloadRef,
    long ContentLength,
    bool SignatureVerified,
    DateTimeOffset ReceivedAt,
    NoeEventEnvelope Envelope)
{
    public const string Kind = "github.webhook";

    public static string Serialize(GitHubInboxRecord record)
    {
        ArgumentNullException.ThrowIfNull(record);
        var d = record.Delivery;
        var e = record.Event.Envelope;
        var buffer = new ArrayBufferWriter<byte>(e.PayloadJson.Length + 1024);
        using (var w = new Utf8JsonWriter(buffer))
        {
            w.WriteStartObject();
            w.WriteNumber("v", 1);
            w.WriteString("kind", Kind);
            w.WriteString("deliveryId", d.DeliveryId);
            w.WriteString("event", d.EventName);
            if (record.Event.Action is { } action)
                w.WriteString("action", action);
            w.WriteString("webhookId", record.WebhookId.Value);
            w.WriteString("payloadDigest", d.PayloadDigest.Value);
            w.WriteString("payloadRef", d.PayloadRef);
            w.WriteNumber("contentLength", d.ContentLength);
            w.WriteBoolean("signatureVerified", d.SignatureVerified);
            w.WriteNumber("receivedAtMs", d.ReceivedAt.ToUnixTimeMilliseconds());
            w.WriteStartObject("envelope");
            w.WriteString("eventId", e.EventId.Value);
            w.WriteString("eventType", e.EventType);
            w.WriteString("projectId", e.ProjectId.Value);
            w.WriteString("workspaceId", e.WorkspaceId.Value);
            w.WriteString("source", e.Source);
            w.WriteNumber("occurredAtMs", e.OccurredAt.ToUnixTimeMilliseconds());
            if (e.CorrelationId is { } correlation)
                w.WriteString("correlationId", correlation);
            if (e.CausationId is { } causation)
                w.WriteString("causationId", causation);
            w.WriteString("routing", e.Routing.ToString());
            if (e.OriginEffectId is { } origin)
                w.WriteString("originEffectId", origin.Value);
            w.WriteNumber("causationDepth", e.CausationDepth);
            w.WriteBoolean("isTerminal", e.IsTerminal);
            w.WritePropertyName("payload");
            w.WriteRawValue(e.PayloadJson, skipInputValidation: false);
            w.WriteEndObject();
            w.WriteEndObject();
        }

        return Encoding.UTF8.GetString(buffer.WrittenSpan);
    }

    public static GitHubInboxItem Parse(string json)
    {
        ArgumentException.ThrowIfNullOrEmpty(json);
        using var document = JsonDocument.Parse(json);
        var root = document.RootElement;
        if (root.GetProperty("kind").GetString() != Kind || root.GetProperty("v").GetInt32() != 1)
            throw new JsonException("Not a version 1 GitHub inbox item.");
        var env = root.GetProperty("envelope");
        var envelope = new NoeEventEnvelope(
            new EventId(env.GetProperty("eventId").GetString()!),
            env.GetProperty("eventType").GetString()!,
            new ProjectId(env.GetProperty("projectId").GetString()!),
            new WorkspaceId(env.GetProperty("workspaceId").GetString()!),
            env.GetProperty("source").GetString()!,
            DateTimeOffset.FromUnixTimeMilliseconds(env.GetProperty("occurredAtMs").GetInt64()),
            env.TryGetProperty("correlationId", out var correlation) ? correlation.GetString() : null,
            env.TryGetProperty("causationId", out var causation) ? causation.GetString() : null,
            env.GetProperty("payload").GetRawText(),
            Enum.Parse<EventRouting>(env.GetProperty("routing").GetString()!),
            env.TryGetProperty("originEffectId", out var origin) ? new EffectId(origin.GetString()!) : null,
            env.GetProperty("causationDepth").GetInt32(),
            env.GetProperty("isTerminal").GetBoolean());
        return new GitHubInboxItem(
            root.GetProperty("deliveryId").GetString()!,
            root.GetProperty("event").GetString()!,
            root.TryGetProperty("action", out var action) ? action.GetString() : null,
            new WebhookId(root.GetProperty("webhookId").GetString()!),
            new Sha256Digest(root.GetProperty("payloadDigest").GetString()!),
            root.GetProperty("payloadRef").GetString()!,
            root.GetProperty("contentLength").GetInt64(),
            root.GetProperty("signatureVerified").GetBoolean(),
            DateTimeOffset.FromUnixTimeMilliseconds(root.GetProperty("receivedAtMs").GetInt64()),
            envelope);
    }
}

/// <summary>Creates the companion schema, sweeps crash-orphaned staging files, and purges expired payload blobs once at startup.</summary>
public sealed class GitHubIngressSchemaInitializer(GitHubInboxStore inbox, GitHubPayloadStore payloads, TimeProvider timeProvider) : IHostedService
{
    public async Task StartAsync(CancellationToken cancellationToken)
    {
        await inbox.EnsureSchemaAsync(cancellationToken).ConfigureAwait(false);
        var now = timeProvider.GetUtcNow();
        try
        {
            payloads.SweepStagingDirectory(TimeSpan.FromHours(1), now);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // Fresh startup may not have created the staging directory yet, or a file may be locked/inaccessible.
        }

        try
        {
            await inbox.PurgeExpiredPayloadsAsync(payloads, payloads.PayloadRetention, now, cancellationToken)
                .ConfigureAwait(false);
        }
        catch (Exception error) when (error is IOException or UnauthorizedAccessException)
        {
            // Fresh startup may not have created the payload store directory yet, or a file may be locked/inaccessible.
        }
    }

    public Task StopAsync(CancellationToken cancellationToken) => Task.CompletedTask;
}
