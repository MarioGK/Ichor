using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.Data.Sqlite;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Noe.Contracts.Ui;
using Noe.Primitives;
using Noe.Web.Projections;
using Noe.Web.Projections.Live;

namespace Noe.Web.Fleet;

/// <summary>
/// Imports append-only UTF-8 JSONL/NDJSON or bounded JSON objects/arrays. Opt in by placing files
/// in fleet-feeds beside noe.db, or set NOE_FLEET_SPEND_FEEDS to a path list of files/directories.
/// The host chooses the workspace (NOE_FLEET_SPEND_WORKSPACE), never the feed.
/// </summary>
public sealed class LocalToolCostCollectorService(
    SqliteLiveWorkspaceStore store,
    FleetTelemetryService telemetry,
    ILogger<LocalToolCostCollectorService> logger) : BackgroundService
{
    private const int MaxLineBytes = 1024 * 1024;
    private const int MaxDocumentBytes = 16 * MaxLineBytes;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var timer = new PeriodicTimer(TimeSpan.FromSeconds(30));
        do
        {
            try
            {
                var workspace = Environment.GetEnvironmentVariable("NOE_FLEET_SPEND_WORKSPACE");
                await CollectOnceAsync(string.IsNullOrWhiteSpace(workspace) ? SeededIds.Workspace : new WorkspaceId(workspace),
                    Environment.GetEnvironmentVariable("NOE_FLEET_SPEND_FEEDS"), stoppingToken);
            }
            catch (Exception ex) when (!stoppingToken.IsCancellationRequested)
            {
                logger.LogWarning("Fleet spend collection failed ({Reason}), retrying next interval", ex.GetType().Name);
            }
        } while (await timer.WaitForNextTickAsync(stoppingToken));
    }

    public async Task<int> CollectOnceAsync(WorkspaceId workspace, string? feeds = null, CancellationToken ct = default)
    {
        var paths = string.IsNullOrWhiteSpace(feeds)
            ? [Path.Combine(store.DataDirectory, "fleet-feeds")]
            : feeds.Split([Path.PathSeparator, ';', ','], StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
        int count = 0;
        bool initialized = false;
        foreach (var path in paths)
        {
            try
            {
                var files = Directory.Exists(path) ? Directory.EnumerateFiles(path) : [path];
                foreach (var file in files)
                {
                    ct.ThrowIfCancellationRequested();
                    if (Path.GetExtension(file).ToLowerInvariant() is not (".jsonl" or ".ndjson" or ".json")) continue;
                    try
                    {
                        if (!initialized)
                        {
                            // RecordSpendAsync commits before it publishes. A unique import reference closes
                            // the crash window before checkpointing, including failures in event delivery.
                            store.Write(db => db.Execute("""
                                CREATE TABLE IF NOT EXISTS app_fleet_feed_offsets(
                                    workspace_id TEXT NOT NULL, path TEXT NOT NULL, offset_bytes INTEGER NOT NULL,
                                    tail TEXT NOT NULL, PRIMARY KEY(workspace_id,path)
                                ) STRICT;
                                CREATE UNIQUE INDEX IF NOT EXISTS app_fleet_import_ref ON app_fleet_spend(workspace_id,thread_ref)
                                    WHERE thread_ref GLOB 'noe-feed:v1:*';
                                """));
                            initialized = true;
                        }
                        count += await ImportAsync(workspace, Path.GetFullPath(file), ct);
                    }
                    catch (Exception ex) when (!ct.IsCancellationRequested)
                    {
                        logger.LogWarning("Could not import fleet feed {File} ({Reason})", Path.GetFileName(file), ex.GetType().Name);
                    }
                }
            }
            catch (Exception ex) when (!ct.IsCancellationRequested)
            {
                logger.LogWarning("Could not enumerate fleet feeds ({Reason})", ex.GetType().Name);
            }
        }
        return count;
    }

    private async Task<int> ImportAsync(WorkspaceId workspace, string path, CancellationToken ct)
    {
        await using var stream = new FileStream(path, FileMode.Open, FileAccess.Read,
            FileShare.ReadWrite | FileShare.Delete, 32768, FileOptions.Asynchronous);
        var bookmark = store.Read(db => db.Query("""
            SELECT offset_bytes,tail FROM app_fleet_feed_offsets WHERE workspace_id=$0 AND path=$1
            """, r => (Offset: r.GetInt64(0), Tail: r.GetString(1)), workspace.Value, path).SingleOrDefault());
        long end = stream.Length;
        long offset = bookmark.Offset <= end && bookmark.Tail == Tail(stream, bookmark.Offset) ? bookmark.Offset : 0;
        if (offset == end) return 0;

        int imported = 0;
        if (Path.GetExtension(path).Equals(".json", StringComparison.OrdinalIgnoreCase))
        {
            if (end > MaxDocumentBytes) throw new InvalidDataException();
            var bytes = new byte[(int)end];
            stream.Position = 0;
            await stream.ReadExactlyAsync(bytes, ct);
            imported = await ImportDocumentAsync(workspace, path, 0, bytes, ct);
            offset = end;
        }
        else
        {
            stream.Position = offset;
            var buffer = new byte[32768];
            using var line = new MemoryStream();
            long cursor = offset;
            while (cursor < end)
            {
                int read = await stream.ReadAsync(buffer.AsMemory(0, (int)Math.Min(buffer.Length, end - cursor)), ct);
                if (read == 0) break;
                for (int start = 0; start < read;)
                {
                    int newline = Array.IndexOf(buffer, (byte)'\n', start, read - start);
                    int length = (newline < 0 ? read : newline) - start;
                    if (line.Length <= MaxLineBytes) line.Write(buffer, start, length);
                    cursor += length;
                    if (newline < 0 && cursor < end) break;
                    if (newline >= 0) cursor++;
                    try
                    {
                        if (line.Length > MaxLineBytes) throw new InvalidDataException();
                        if (line.Length != 0)
                            imported += await ImportDocumentAsync(workspace, path, offset, line.GetBuffer().AsMemory(0, (int)line.Length), ct);
                    }
                    catch (Exception ex) when (ex is JsonException or InvalidDataException)
                    {
                        if (newline < 0) break; // Producer may still be writing this record.
                        logger.LogWarning("Skipping malformed fleet record at byte {Offset} in {File}", offset, Path.GetFileName(path));
                    }
                    offset = cursor;
                    line.SetLength(0);
                    if (newline < 0) break;
                    start = newline + 1;
                }
            }
        }

        var tail = Tail(stream, offset);
        store.Write(db => db.Execute("""
            INSERT INTO app_fleet_feed_offsets VALUES($0,$1,$2,$3)
            ON CONFLICT(workspace_id,path) DO UPDATE SET offset_bytes=excluded.offset_bytes,tail=excluded.tail
            """, workspace.Value, path, offset, tail));
        return imported;
    }

    private static string Tail(FileStream stream, long offset)
    {
        Span<byte> bytes = stackalloc byte[(int)Math.Min(offset, 256)];
        stream.Position = offset - bytes.Length;
        stream.ReadExactly(bytes);
        return Convert.ToHexString(SHA256.HashData(bytes));
    }

    private async Task<int> ImportDocumentAsync(WorkspaceId workspace, string path, long offset,
        ReadOnlyMemory<byte> bytes, CancellationToken ct)
    {
        if (bytes.Span.StartsWith(Encoding.UTF8.Preamble)) bytes = bytes[Encoding.UTF8.Preamble.Length..];
        using var document = JsonDocument.Parse(bytes);
        var root = document.RootElement;
        IEnumerable<JsonElement> items = root.ValueKind == JsonValueKind.Array ? root.EnumerateArray() : [root];
        int index = 0, count = 0;
        foreach (var item in items)
        {
            ct.ThrowIfCancellationRequested();
            int ordinal = index++;
            try
            {
                var request = Parse(item);
                // Equal charges at distinct positions are distinct events. Retain the original
                // thread reference as a suffix for attribution, even for replayed JSON arrays.
                var identity = FormattableString.Invariant($"{path}\n{offset}\n{ordinal}\n{item.GetRawText()}");
                var reference = "noe-feed:v1:" + Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(identity)));
                if (request.ThreadRef is { Length: > 0 } thread) reference += ":" + thread;
                await telemetry.RecordSpendAsync(workspace, request with { ThreadRef = reference }, ct);
                count++;
            }
            catch (SqliteException ex) when (ex.SqliteExtendedErrorCode == 2067) { } // Already committed.
            catch (Exception ex) when (ex is JsonException or LiveCommandException or FormatException or OverflowException)
            {
                logger.LogWarning("Skipping invalid fleet spend at byte {Offset}, item {Item} in {File}", offset, ordinal, Path.GetFileName(path));
            }
        }
        return count;
    }

    private static RecordExternalSpendRequest Parse(JsonElement item)
    {
        if (item.ValueKind != JsonValueKind.Object) throw new JsonException();
        var fields = new Dictionary<string, JsonElement>(StringComparer.OrdinalIgnoreCase);
        foreach (var field in item.EnumerateObject()) fields[field.Name.Replace("_", "")] = field.Value;

        string? Text(string key) => fields.TryGetValue(key, out var value) ? value.ValueKind switch
        {
            JsonValueKind.Null => null,
            JsonValueKind.String or JsonValueKind.Number => value.ToString(),
            _ => throw new JsonException()
        } : null;
        long Tokens(string key)
        {
            var value = Text(key);
            if (value is null && fields.TryGetValue("usage", out var usage) && usage.ValueKind == JsonValueKind.Object)
                foreach (var field in usage.EnumerateObject())
                    if (field.Name.Replace("_", "").Equals(key, StringComparison.OrdinalIgnoreCase)) value = field.Value.ToString();
            return value is null ? 0 : long.Parse(value, CultureInfo.InvariantCulture);
        }

        var source = Text("source") ?? Text("tool") ?? throw new JsonException();
        var cost = Text("costUsd") ?? Text("amountUsd") ?? Text("totalCostUsd") ?? throw new JsonException();
        var time = Text("occurredAtUtc") ?? Text("timestamp") ?? Text("recordedAt");
        return new(source, Text("provider") ?? throw new JsonException(), Text("model") ?? throw new JsonException(),
            decimal.Parse(cost, NumberStyles.Float, CultureInfo.InvariantCulture), Tokens("inputTokens"), Tokens("outputTokens"),
            Text("projectSlug"), Text("threadRef"), string.IsNullOrEmpty(time) ? null :
                DateTimeOffset.Parse(time, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal));
    }
}
