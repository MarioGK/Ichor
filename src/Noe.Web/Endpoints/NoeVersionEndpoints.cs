using System.Buffers;
using System.Globalization;
using System.Reflection;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Routing;

namespace Noe.Web.Endpoints;

/// <summary>
/// Stable, immutable process build stamp used by <see cref="NoeVersionEndpoints"/> for client auto-refresh checks.
/// </summary>
public static class NoeBuildVersion
{
    public const string EnvironmentVariableName = "NOE_BUILD_VERSION";

    public static DateTimeOffset ProcessStartedAtUtc { get; } = DateTimeOffset.UtcNow;

    public static string StartedAtUtcIso8601 { get; } =
        ProcessStartedAtUtc.ToUniversalTime().ToString("O", CultureInfo.InvariantCulture);

    public static string Current { get; } = Resolve(
        Environment.GetEnvironmentVariable(EnvironmentVariableName),
        Assembly.GetEntryAssembly(),
        typeof(NoeBuildVersion).Assembly,
        ProcessStartedAtUtc);

    public static string Resolve(
        string? environmentVersion,
        Assembly? entryAssembly,
        Assembly? webAssembly,
        DateTimeOffset startedAtUtc)
    {
        if (!string.IsNullOrWhiteSpace(environmentVersion))
        {
            return environmentVersion.Trim();
        }

        string? baseVersion =
            GetInformationalVersion(entryAssembly)
            ?? GetInformationalVersion(webAssembly)
            ?? entryAssembly?.GetName().Version?.ToString()
            ?? webAssembly?.GetName().Version?.ToString();

        string normalized = string.IsNullOrWhiteSpace(baseVersion) ? "0.0.0" : baseVersion.Trim();
        string startedTag = startedAtUtc.ToUniversalTime().ToString("yyyyMMddHHmmss", CultureInfo.InvariantCulture);
        return $"{normalized}-{startedTag}";
    }

    private static string? GetInformationalVersion(Assembly? assembly)
    {
        string? value = assembly?.GetCustomAttribute<AssemblyInformationalVersionAttribute>()?.InformationalVersion;
        return string.IsNullOrWhiteSpace(value) ? null : value.Trim();
    }
}

/// <summary>
/// Maps the anonymous, zero-I/O <c>GET /_noe/version</c> endpoint used by the PWA shell to detect new deployments.
/// </summary>
public static class NoeVersionEndpoints
{
    public const string VersionPattern = "/_noe/version";

    private static readonly byte[] CachedPayload = SerializePayload(
        NoeBuildVersion.Current,
        NoeBuildVersion.StartedAtUtcIso8601);

    public static IEndpointRouteBuilder MapNoeVersionEndpoints(this IEndpointRouteBuilder app)
    {
        ArgumentNullException.ThrowIfNull(app);

        app.MapGet(VersionPattern, WriteVersionAsync)
            .AllowAnonymous()
            .WithDisplayName("Noe build version");

        return app;
    }

    private static Task WriteVersionAsync(HttpContext context)
    {
        context.Response.StatusCode = StatusCodes.Status200OK;
        context.Response.ContentType = "application/json; charset=utf-8";
        context.Response.Headers.CacheControl = "no-store, max-age=0";
        context.Response.Headers.Pragma = "no-cache";
        context.Response.Headers["X-Content-Type-Options"] = "nosniff";
        return context.Response.Body.WriteAsync(CachedPayload, context.RequestAborted).AsTask();
    }

    private static byte[] SerializePayload(string version, string startedAtUtc)
    {
        var buffer = new ArrayBufferWriter<byte>(128);
        using (var writer = new Utf8JsonWriter(buffer))
        {
            writer.WriteStartObject();
            writer.WriteString("version", version);
            writer.WriteString("startedAtUtc", startedAtUtc);
            writer.WriteEndObject();
        }

        return buffer.WrittenSpan.ToArray();
    }
}
