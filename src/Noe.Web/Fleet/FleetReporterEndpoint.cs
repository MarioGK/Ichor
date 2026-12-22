using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;
using Microsoft.Extensions.DependencyInjection;
using Noe.Identity.Sessions;
using Noe.Web.Projections.Live;

namespace Noe.Web.Fleet;

internal static class FleetReporterEndpoint
{
    private const int MaxBodyBytes = 1024;
    private static readonly string[] Fields =
        ["cpuPercent", "memoryUsedMb", "memoryTotalMb", "diskUsedGb", "diskTotalGb", "load1m", "uptimeSeconds"];

    internal static void Map(IEndpointRouteBuilder app) =>
        app.MapPost(HostOriginCsrfGuard.FleetReportPath, RecordAsync);

    private static async Task<IResult> RecordAsync(HttpContext http, FleetTelemetryService telemetry, CancellationToken ct)
    {
        http.Response.Headers.CacheControl = "no-store";
        var request = http.Request;
        if (request.Headers.ContainsKey("Origin") || request.Headers.ContainsKey("Sec-Fetch-Site") ||
            request.Headers.ContainsKey("Cookie"))
            return Results.StatusCode(StatusCodes.Status403Forbidden);

        if (FleetMachine.Authenticate(http) is not { } identity)
            return Results.Unauthorized();

        if (!request.HasJsonContentType())
            return Results.StatusCode(StatusCodes.Status415UnsupportedMediaType);
        if (request.ContentLength > MaxBodyBytes)
            return Results.StatusCode(StatusCodes.Status413PayloadTooLarge);

        byte[] buffer = new byte[MaxBodyBytes + 1];
        int length = await request.Body.ReadAtLeastAsync(buffer, buffer.Length, false, ct);
        if (length > MaxBodyBytes)
            return Results.StatusCode(StatusCodes.Status413PayloadTooLarge);

        try
        {
            using var document = JsonDocument.Parse(buffer.AsMemory(0, length), new JsonDocumentOptions { MaxDepth = 2 });
            var payload = document.RootElement;
            if (!MatchesSchema(payload) ||
                !payload.GetProperty("cpuPercent").TryGetDouble(out double cpu) ||
                !payload.GetProperty("memoryUsedMb").TryGetInt64(out long memoryUsed) ||
                !payload.GetProperty("memoryTotalMb").TryGetInt64(out long memoryTotal) ||
                !payload.GetProperty("diskUsedGb").TryGetDouble(out double diskUsed) ||
                !payload.GetProperty("diskTotalGb").TryGetDouble(out double diskTotal) ||
                !payload.GetProperty("load1m").TryGetDouble(out double load) ||
                !payload.GetProperty("uptimeSeconds").TryGetInt64(out long uptime))
                return Results.BadRequest();

            // The telemetry service supplies the server time and validates the metric ranges.
            await telemetry.RecordNodeHeartbeatAsync(identity.WorkspaceId,
                new(IThreadServers.PairedNode(identity.Id), identity.Name, "monitor", true, cpu, memoryUsed, memoryTotal,
                    diskUsed, diskTotal, load, 0, 0, 0, uptime, default), ct);
            return Results.NoContent();
        }
        catch (JsonException) { return Results.BadRequest(); }
        catch (LiveCommandException ex) when (ex.Message == "invalid_heartbeat") { return Results.BadRequest(); }
    }

    private static bool MatchesSchema(JsonElement payload)
    {
        if (payload.ValueKind != JsonValueKind.Object)
            return false;

        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var property in payload.EnumerateObject())
            if (property.Value.ValueKind != JsonValueKind.Number || !Fields.Contains(property.Name) || !seen.Add(property.Name))
                return false;
        return seen.Count == Fields.Length;
    }
}

/// <summary>Identifies a paired server by the bearer key it holds.</summary>
public static class FleetMachine
{
    public static FleetReporterIdentity? Authenticate(HttpContext http) =>
        TryHashAuthorization(http.Request.Headers.Authorization.ToString(), out var hash)
            ? http.RequestServices.GetService<WorkspaceFleetServers>()?.ResolveReporter(hash) : null;

    private static bool TryHashAuthorization(string authorization, out string hash)
    {
        const string prefix = "Bearer ";
        hash = string.Empty;
        if (authorization.Length != prefix.Length + 64 || !authorization.StartsWith(prefix, StringComparison.OrdinalIgnoreCase))
            return false;

        var token = authorization.AsSpan(prefix.Length);
        foreach (char character in token)
            if (character is not (>= '0' and <= '9') and not (>= 'a' and <= 'f'))
                return false;

        Span<byte> bytes = stackalloc byte[64];
        Encoding.ASCII.GetBytes(token, bytes);
        hash = Convert.ToHexStringLower(SHA256.HashData(bytes));
        CryptographicOperations.ZeroMemory(bytes);
        return true;
    }
}
