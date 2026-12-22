using System.Buffers;
using System.Globalization;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Microsoft.Net.Http.Headers;
using Noe.Abstractions.Ui;
using Noe.Contracts.Ui;
using Noe.Data.Journals;
using Noe.Primitives;
using Noe.Web.Streaming;

namespace Noe.Web.Endpoints;

public static partial class NoeAppEndpoints
{
    private const int AuditExportLimit = 10_000;
    private static readonly TimeSpan AnalyticsExportWindow = TimeSpan.FromDays(14);

    private static void MapExportAndUploadEndpoints(IEndpointRouteBuilder endpoints)
    {
        endpoints.MapGet(AuditExportPattern, static context => ExportAuditAsync(context)).WithDisplayName("Noe audit export");
        endpoints.MapGet(AnalyticsCsvExportPattern, static context => ExportAnalyticsAsync(context, csv: true)).WithDisplayName("Noe analytics export (CSV)");
        endpoints.MapGet(AnalyticsJsonlExportPattern, static context => ExportAnalyticsAsync(context, csv: false)).WithDisplayName("Noe analytics export (JSONL)");
        endpoints.MapPost("/upload/attachments", static context => UploadAsync(context)).WithDisplayName("Noe upload (attachments)");
        endpoints.MapPost("/api/uploads", static context => UploadAsync(context)).WithDisplayName("Noe upload");
    }

    private static async Task ExportAuditAsync(HttpContext context)
    {
        IServiceProvider services = context.RequestServices;
        if (await ResolveAccessAsync(context).ConfigureAwait(false) is not { } identity)
            return;

        CancellationToken ct = context.RequestAborted;
        IReadOnlyList<AuditEntryProjection> entries = await services.GetRequiredService<INoeProjectionReader>()
            .GetAuditEntriesAsync(identity.WorkspaceId, AuditExportLimit, ct)
            .ConfigureAwait(false);

        HttpResponse response = context.Response;
        response.StatusCode = StatusCodes.Status200OK;
        response.ContentType = NdjsonContentType;
        response.Headers.CacheControl = "no-store";
        response.Headers.XContentTypeOptions = "nosniff";
        response.Headers.ContentDisposition = "attachment; filename=\"noe-audit.jsonl\"";

        var buffer = new ArrayBufferWriter<byte>(16 * 1024);
        using var writer = new Utf8JsonWriter(buffer);
        foreach (AuditEntryProjection entry in entries)
        {
            writer.Reset(buffer);
            writer.WriteStartObject();
            writer.WriteString("id", entry.EntryId);
            writer.WriteString("workspaceId", entry.WorkspaceId.Value);
            if (entry.ActorUserId is { } actor)
                writer.WriteString("actor", actor.Value);
            if (entry.RunAs is { } runAs)
                writer.WriteString("runAs", runAs);
            writer.WriteString("action", entry.Action);
            writer.WriteString("target", entry.TargetRef);
            writer.WriteString("outcome", entry.Outcome);
            writer.WriteNumber("authorityTerm", entry.AuthorityTerm.Value);
            writer.WriteString("occurredAt", entry.OccurredAt);
            writer.WriteEndObject();
            writer.Flush();
            buffer.Write("\n"u8);

            if (buffer.WrittenCount >= 32 * 1024)
            {
                await response.Body.WriteAsync(buffer.WrittenMemory, ct).ConfigureAwait(false);
                buffer.ResetWrittenCount();
            }
        }

        if (buffer.WrittenCount > 0)
            await response.Body.WriteAsync(buffer.WrittenMemory, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// <c>GET /api/analytics/export.csv</c> and <c>/api/analytics/export.jsonl</c>: the analytics summary and cost series
    /// of the last 14 days for the viewer's workspace, gated exactly like the audit export. CSV text cells that a
    /// spreadsheet would evaluate (<c>= + - @</c>, tab, CR) are neutralized with a leading apostrophe.
    /// </summary>
    private static async Task ExportAnalyticsAsync(HttpContext context, bool csv)
    {
        IServiceProvider services = context.RequestServices;
        if (await ResolveAccessAsync(context).ConfigureAwait(false) is not { } identity)
            return;

        CancellationToken ct = context.RequestAborted;
        DateTimeOffset now = (services.GetService<TimeProvider>() ?? TimeProvider.System).GetUtcNow();
        AnalyticsPageProjection analytics = await services.GetRequiredService<INoeProjectionReader>()
            .GetAnalyticsPageAsync(identity.WorkspaceId, now - AnalyticsExportWindow, now, ct)
            .ConfigureAwait(false);

        HttpResponse response = context.Response;
        response.StatusCode = StatusCodes.Status200OK;
        response.ContentType = csv ? CsvContentType : NdjsonContentType;
        response.Headers.CacheControl = "no-store";
        response.Headers.XContentTypeOptions = "nosniff";
        response.Headers.ContentDisposition = csv
            ? "attachment; filename=\"noe-analytics.csv\""
            : "attachment; filename=\"noe-analytics.jsonl\"";

        byte[] body = csv ? AnalyticsCsv(analytics) : AnalyticsJsonl(analytics);
        await response.Body.WriteAsync(body, ct).ConfigureAwait(false);
    }

    private static (string Metric, string Value)[] AnalyticsSummary(AnalyticsPageProjection a) =>
    [
        ("window_start", a.WindowStart.ToString("O", CultureInfo.InvariantCulture)),
        ("window_end", a.WindowEnd.ToString("O", CultureInfo.InvariantCulture)),
        ("total_runs", a.TotalRuns.ToString(CultureInfo.InvariantCulture)),
        ("merged_prs", a.MergedPrCount.ToString(CultureInfo.InvariantCulture)),
        ("auto_merged_prs", a.AutoMergedPrCount.ToString(CultureInfo.InvariantCulture)),
        ("input_tokens", a.TotalInputTokens.ToString(CultureInfo.InvariantCulture)),
        ("output_tokens", a.TotalOutputTokens.ToString(CultureInfo.InvariantCulture)),
        ("estimated_cost_usd", a.TotalEstimatedCostUsd.ToString(CultureInfo.InvariantCulture)),
        ("median_verify_to_merge_minutes", a.MedianVerifyToMergeMinutes.ToString("R", CultureInfo.InvariantCulture)),
    ];

    public static byte[] AnalyticsCsv(AnalyticsPageProjection analytics)
    {
        var builder = new StringBuilder(512).Append("section,metric,value\r\n");
        foreach ((string metric, string value) in AnalyticsSummary(analytics))
            builder.Append("summary,").Append(CsvCell(metric)).Append(',').Append(CsvCell(value)).Append("\r\n");
        foreach (AnalyticsSeriesPoint point in analytics.CostSeries)
        {
            builder.Append("cost_usd,").Append(CsvCell(point.Label)).Append(',')
                .Append(point.Value.ToString(CultureInfo.InvariantCulture)).Append("\r\n");
        }

        return Encoding.UTF8.GetBytes(builder.ToString());
    }

    public static byte[] AnalyticsJsonl(AnalyticsPageProjection analytics)
    {
        var buffer = new ArrayBufferWriter<byte>(1024);
        using var writer = new Utf8JsonWriter(buffer);
        writer.WriteStartObject();
        writer.WriteString("type", "summary");
        writer.WriteString("windowStart", analytics.WindowStart);
        writer.WriteString("windowEnd", analytics.WindowEnd);
        writer.WriteNumber("totalRuns", analytics.TotalRuns);
        writer.WriteNumber("mergedPrs", analytics.MergedPrCount);
        writer.WriteNumber("autoMergedPrs", analytics.AutoMergedPrCount);
        writer.WriteNumber("inputTokens", analytics.TotalInputTokens);
        writer.WriteNumber("outputTokens", analytics.TotalOutputTokens);
        writer.WriteNumber("estimatedCostUsd", analytics.TotalEstimatedCostUsd);
        writer.WriteNumber("medianVerifyToMergeMinutes", analytics.MedianVerifyToMergeMinutes);
        writer.WriteEndObject();
        writer.Flush();
        buffer.Write("\n"u8);
        foreach (AnalyticsSeriesPoint point in analytics.CostSeries)
        {
            writer.Reset(buffer);
            writer.WriteStartObject();
            writer.WriteString("type", "cost");
            writer.WriteString("label", point.Label);
            writer.WriteNumber("usd", point.Value);
            writer.WriteEndObject();
            writer.Flush();
            buffer.Write("\n"u8);
        }

        return buffer.WrittenSpan.ToArray();
    }

    /// <summary>One RFC 4180 CSV cell; text a spreadsheet would treat as a formula gets a leading apostrophe.</summary>
    public static string CsvCell(string? value)
    {
        value ??= string.Empty;
        if (value.Length > 0 && value[0] is '=' or '+' or '-' or '@' or '\t' or '\r')
            value = "'" + value;
        return value.AsSpan().IndexOfAny(",\"\r\n") >= 0 ? "\"" + value.Replace("\"", "\"\"", StringComparison.Ordinal) + "\"" : value;
    }

    private static async Task UploadAsync(HttpContext context)
    {
        HttpRequest request = context.Request;
        CancellationToken ct = context.RequestAborted;
        if (!HasAntiForgeryHeader(request))
        {
            await WriteJsonAsync(context, 403, Json(static w => w.WriteString("error", "csrf"))).ConfigureAwait(false);
            return;
        }

        if (await ResolveAccessAsync(context).ConfigureAwait(false) is not { } access)
            return;
        if (access.Actor.WorkspaceRole == WorkspaceRole.Viewer)
        {
            await WriteJsonAsync(context, 403, null).ConfigureAwait(false);
            return;
        }

        IServiceProvider services = context.RequestServices;
        var store = services.GetService<AttachmentCasStore>();
        if (store is null && !access.Demo)
        {
            await WriteJsonAsync(context, 503, Json(static w => w.WriteString("error", "storage_unavailable"))).ConfigureAwait(false);
            return;
        }
        if (!MediaTypeHeaderValue.TryParse(request.ContentType, out var mediaType)
            || !mediaType.MediaType.Equals("multipart/form-data", StringComparison.OrdinalIgnoreCase)
            || HeaderUtilities.RemoveQuotes(mediaType.Boundary).Value is not { Length: > 0 and <= 200 })
        {
            await WriteJsonAsync(context, 415, Json(static w => w.WriteString("error", "multipart_required"))).ConfigureAwait(false);
            return;
        }

        long maxBytes = services.GetRequiredService<IOptions<NoeWebStreamingOptions>>().Value.MaxUploadBytes;
        if (store is null)
            maxBytes = Math.Min(maxBytes, NoeDemoState.MaxStoredBytes);
        long cap = Math.Min(maxBytes, long.MaxValue - 65536) + 65536;
        NoeDemoState.Attachment upload;
        ThreadId? thread = null;
        try
        {
            var form = await ReadFormBoundedAsync(request, cap, ct).ConfigureAwait(false);
            if (form.Files.Count != 1 || form.Files["file"] is not { } file
                || !ContentDispositionHeaderValue.TryParse(file.ContentDisposition, out var disposition)
                || UnsafeFileName(file.FileName)
                || UnsafeFileName(HeaderUtilities.RemoveQuotes(disposition.FileName).Value)
                || UnsafeFileName(HeaderUtilities.RemoveQuotes(disposition.FileNameStar).Value))
            {
                await WriteJsonAsync(context, 400, Json(static w => w.WriteString("error", "invalid_file"))).ConfigureAwait(false);
                return;
            }

            if (form.TryGetValue("threadId", out var threadId))
            {
                if (!ThreadId.TryParse(threadId.ToString(), out var parsed)
                    || await FindThreadProjectAsync(services, services.GetRequiredService<INoeProjectionReader>(), access.WorkspaceId, parsed, ct).ConfigureAwait(false) is null)
                {
                    await WriteJsonAsync(context, 400, Json(static w => w.WriteString("error", "invalid_thread"))).ConfigureAwait(false);
                    return;
                }
                thread = parsed;
            }

            if (file.Length > maxBytes)
                throw TooLarge();
            using Stream stream = file.OpenReadStream();
            byte[]? bytes = null;
            Sha256Digest digest;
            if (store is not null)
            {
                var staged = await store.StageAsync(stream, maxBytes, ct).ConfigureAwait(false);
                digest = staged.Digest;
            }
            else
            {
                bytes = new byte[checked((int)file.Length)];
                await stream.ReadExactlyAsync(bytes, ct).ConfigureAwait(false);
                digest = Sha256Digest.Compute(bytes);
            }

            upload = new(digest.Value, SanitizeFileName(file.FileName), file.Length, SanitizeContentType(file.ContentType));
            if (!services.GetRequiredService<NoeDemoState>().StoreUpload(access.WorkspaceId, access.UserId, thread, upload, bytes, store?.CasRootPath))
            {
                await WriteJsonAsync(context, 503, Json(static w => w.WriteString("error", "storage_full"))).ConfigureAwait(false);
                return;
            }
        }
        catch (Exception ex) when (ex is AttachmentTooLargeException or BadHttpRequestException { StatusCode: 413 })
        {
            await WriteJsonAsync(context, 413, Json(static w => w.WriteString("error", "too_large"))).ConfigureAwait(false);
            return;
        }
        catch (InvalidDataException)
        {
            await WriteJsonAsync(context, 400, Json(static w => w.WriteString("error", "bad_multipart"))).ConfigureAwait(false);
            return;
        }
        catch (IOException)
        {
            await WriteJsonAsync(context, 503, Json(static w => w.WriteString("error", "storage_unavailable"))).ConfigureAwait(false);
            return;
        }

        await WriteJsonAsync(context, StatusCodes.Status201Created, Json(w =>
        {
            w.WriteString("attachmentId", upload.Id);
            w.WriteString("id", upload.Id);
            w.WriteString("name", upload.Name);
            w.WriteNumber("size", upload.Size);
            w.WriteString("contentType", upload.ContentType);
            w.WriteString("sha256", upload.Digest);
            if (thread is { } tid)
                w.WriteString("threadId", tid.Value);
        })).ConfigureAwait(false);
    }

    private static bool UnsafeFileName(string? name) =>
        name is not null && (name.Trim() is "." or ".." || name.AsSpan().IndexOfAny('/', '\\', '\0') >= 0);

    private static string SanitizeFileName(string? name)
    {
        string candidate = (name ?? string.Empty).Trim();
        var builder = new StringBuilder(Math.Min(candidate.Length, 255));
        foreach (char ch in candidate)
        {
            if (builder.Length == 255)
                break;
            if (!char.IsControl(ch) && ch is not ('"' or '\\' or '/' or '<' or '>'))
                builder.Append(ch);
        }

        return builder.Length == 0 ? "upload.bin" : builder.ToString();
    }

    private static string SanitizeContentType(string? contentType) =>
        MediaTypeHeaderValue.TryParse(contentType, out MediaTypeHeaderValue? parsed)
        && parsed.MediaType.Value is { Length: > 0 and <= 127 } media
        && media.All(static ch => char.IsAsciiLetterOrDigit(ch) || ch is '/' or '.' or '+' or '-')
            ? media.ToLowerInvariant()
            : "application/octet-stream";
}
