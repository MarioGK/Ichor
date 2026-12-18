using System.Text.Json.Serialization;

namespace Noe.Web.Sse;

/// <summary>Body of <c>POST /cmd/ui/focus</c> (sent by <c>noe-nav.js</c> on navigation).</summary>
public sealed record UiFocusCommand(
    string? Cid = null,
    string? Path = null,
    string? ProjectSlug = null,
    string? ProjectId = null,
    string? ThreadId = null,
    string? ClientCommandId = null);

/// <summary>Body of <c>POST /cmd/ui/heartbeat</c> (sent by <c>noe.js</c> at most once per minute while visible).</summary>
public sealed record UiHeartbeatCommand(
    string? Cid = null,
    bool? Focused = null,
    long? IdleMs = null,
    string? ClientCommandId = null);

[JsonSourceGenerationOptions(
    PropertyNamingPolicy = JsonKnownNamingPolicy.CamelCase,
    PropertyNameCaseInsensitive = true,
    NumberHandling = JsonNumberHandling.AllowReadingFromString,
    DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull)]
[JsonSerializable(typeof(UiFocusCommand))]
[JsonSerializable(typeof(UiHeartbeatCommand))]
internal sealed partial class NoeWebJsonContext : JsonSerializerContext;
