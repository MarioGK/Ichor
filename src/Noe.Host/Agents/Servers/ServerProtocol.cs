using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Serialization;
using System.Text.Json.Serialization.Metadata;
using Noe.Host.Agents.Providers;

namespace Noe.Host.Agents.Servers;

/// <summary>
/// Messages between the coordinator and a server that runs work. Each WebSocket message is one binary frame:
/// a little-endian header length, a JSON header, then an optional raw payload.
/// </summary>
internal static class ServerProtocol
{
    /// <summary>Raised when an older worker could misread a message. The coordinator refuses other versions.</summary>
    public const int Version = 1;

    public const string SocketPath = Identity.Sessions.HostOriginCsrfGuard.FleetWorkerPath;
    public const string PackagePath = Identity.Sessions.HostOriginCsrfGuard.FleetWorkerPackagePath;
    public const string VersionHeader = "X-Noe-Version";

    // Server to coordinator.
    public const string Hello = "hello", Stats = "stats", Need = "need", Event = "event", Frame = "frame", Done = "done",
        Fail = "fail", Draining = "draining";

    // Coordinator to server.
    public const string Model = "model", File = "file", Repository = "repository", Shell = "shell", Blob = "blob", Cancel = "cancel";

    // Both ways, inside a repository call.
    public const string Pipe = "pipe";

    public const int MaxFrameBytes = 96 * 1024 * 1024;

    /// <summary>Larger files are listed but not sent. The file tools refuse to read them anyway.</summary>
    public const long MaxSyncedFileBytes = 4 * 1024 * 1024;

    public static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web)
    {
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        Converters = { new JsonStringEnumConverter() },
        TypeInfoResolver = new DefaultJsonTypeInfoResolver { Modifiers = { Polymorphic } },
    };

    /// <summary>The file tools that change a file.</summary>
    public static bool Writes(string tool) => tool is "write_file" or "edit_file" or "delete_file";

    /// <summary>Content id. The same bytes have the same id on every server.</summary>
    public static string Hash(ReadOnlySpan<byte> content) => Convert.ToHexStringLower(SHA256.HashData(content));

    public static bool IsHash(string? value) =>
        value is { Length: 64 } && value.All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f');

    private static void Polymorphic(JsonTypeInfo type)
    {
        Type[] cases = type.Type == typeof(NoeContentPart)
            ? [typeof(NoeContentPart.Text), typeof(NoeContentPart.ToolCall), typeof(NoeContentPart.ToolResult), typeof(NoeContentPart.File)]
            : type.Type == typeof(NoeModelEvent)
                ? [typeof(NoeModelEvent.TextDelta), typeof(NoeModelEvent.ReasoningDelta), typeof(NoeModelEvent.ToolCall),
                    typeof(NoeModelEvent.Usage), typeof(NoeModelEvent.Completed)]
                : [];
        if (cases.Length == 0) return;
        type.PolymorphismOptions = new() { TypeDiscriminatorPropertyName = "$t" };
        foreach (var item in cases) type.PolymorphismOptions.DerivedTypes.Add(new(item, item.Name));
    }

    public static byte[] Encode(string type, long call, object? body, ReadOnlySpan<byte> payload)
    {
        var header = JsonSerializer.SerializeToUtf8Bytes(new Header(type, call,
            body is null ? null : JsonSerializer.SerializeToElement(body, body.GetType(), Json)), Json);
        var frame = new byte[4 + header.Length + payload.Length];
        BitConverter.TryWriteBytes(frame, header.Length);
        if (!BitConverter.IsLittleEndian) Array.Reverse(frame, 0, 4);
        header.CopyTo(frame, 4);
        payload.CopyTo(frame.AsSpan(4 + header.Length));
        return frame;
    }

    public static ServerFrame Decode(byte[] frame)
    {
        if (frame.Length < 4) throw new InvalidDataException("Short frame.");
        var length = System.Buffers.Binary.BinaryPrimitives.ReadInt32LittleEndian(frame);
        if (length < 2 || length > frame.Length - 4) throw new InvalidDataException("Bad frame header.");
        var header = JsonSerializer.Deserialize<Header>(frame.AsSpan(4, length), Json) ?? throw new InvalidDataException("Empty header.");
        return new(header.T, header.Call, header.Body ?? default, frame.AsMemory(4 + length));
    }

    private sealed record Header(string T, long Call, JsonElement? Body);
}

internal readonly record struct ServerFrame(string Type, long Call, JsonElement Body, ReadOnlyMemory<byte> Payload)
{
    public T Read<T>() => Body.Deserialize<T>(ServerProtocol.Json) ?? throw new InvalidDataException($"Empty {Type} message.");
}

/// <param name="Shell">Missing on a server that cannot run commands. It would ignore a <see cref="ServerProtocol.Shell"/> message.</param>
internal sealed record WorkerHello(int Protocol, string Version, string Os, string Arch, int Cores, IReadOnlyList<NativeCliKind> Clis,
    IReadOnlyList<HostedProject>? Projects = null, WorkerShellInfo? Shell = null);

/// <summary>A project whose repository this server clones and publishes.</summary>
internal sealed record HostedProject(string Workspace, string Project);

internal sealed record WorkerStats(double CpuPercent, double Load1m, long MemoryTotalMb, long MemoryAvailableMb,
    double DiskUsedGb, double DiskTotalGb, long UptimeSeconds);

internal sealed record NeedBlobs(IReadOnlyList<string> Ids);

/// <summary>Keeps the declared type while serializing, so the event's kind is written.</summary>
internal sealed record EventBox(NoeModelEvent Item);

internal sealed record BlobHeader(string Id, bool Missing = false);

internal sealed record CallFailure(NoeModelErrorKind Kind, string Message, double? RetryAfterSeconds = null,
    string? Cause = null, int? ExitCode = null, string? ErrorOutput = null);

/// <summary>
/// One model call. <paramref name="Secret"/> and <paramref name="Login"/> live only for this call: a workspace API key,
/// or a short-lived access token. A refresh token never leaves the coordinator.
/// </summary>
internal sealed record ModelCall(NoeModelEndpoint Endpoint, string SystemPrompt, IReadOnlyList<NoeChatMessage> Messages,
    IReadOnlyList<NoeToolSpec> Tools, int? MaxOutputTokens, string? CacheKey, string? ReasoningEffort,
    string? Secret, CallLogin? Login, bool ReportLimits, IReadOnlyList<string> Attachments, bool FailFastOnRateLimit = false);

/// <summary>A sign-in file written into the call's own private home, relative to that home.</summary>
internal sealed record CallLogin(NativeCliKind Cli, string Path, string Content);

/// <summary>
/// One file tool on a copy of the project. <paramref name="Manifest"/> is the id of a <see cref="FileManifest"/> blob, so
/// the server only asks for files it does not have yet.
/// </summary>
internal sealed record FileCall(string Tree, string Manifest, string Tool, string Arguments, bool AllowWrites,
    IReadOnlyList<string>? WriteScope);

/// <summary>The result of a file tool. A write returns the new content as payload, and the coordinator stores it.</summary>
internal sealed record FileCallResult(string Content, bool IsError, bool Wrote = false, string? ReplacedId = null);

internal sealed record FileManifest(IReadOnlyList<FileEntry> Files)
{
    public byte[] ToBytes() => JsonSerializer.SerializeToUtf8Bytes(this, ServerProtocol.Json);
}

/// <param name="P">Path relative to the root, with forward slashes.</param>
/// <param name="H">Content id, or <see langword="null"/> for a file that is too large to send.</param>
/// <param name="S">Size in bytes. Only set without an id.</param>
internal sealed record FileEntry(string P, string? H, long S = 0);
