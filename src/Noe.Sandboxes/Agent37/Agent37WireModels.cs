using System.Text.Json;
using System.Text.Json.Serialization;

namespace Noe.Sandboxes.Agent37;

/// <summary>
/// Shared JSON serializer configuration for Agent 37 snake_case wire payloads.
/// </summary>
internal static class Agent37Json
{
    public static JsonSerializerOptions Options { get; } = CreateOptions();

    private static JsonSerializerOptions CreateOptions()
    {
        var options = new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
            PropertyNameCaseInsensitive = true,
            DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
        };
        options.MakeReadOnly(populateMissingResolver: true);
        return options;
    }
}

public sealed record Agent37Resources(
    [property: JsonPropertyName("cpu")] int Cpu,
    [property: JsonPropertyName("memory")] int Memory,
    [property: JsonPropertyName("disk")] int Disk);

public sealed record Agent37StatusReason(
    [property: JsonPropertyName("code")] string Code,
    [property: JsonPropertyName("message")] string? Message,
    [property: JsonPropertyName("operation")] string? Operation,
    [property: JsonPropertyName("at")] long? At);

public sealed record Agent37CreateInstanceRequest(
    [property: JsonPropertyName("template")] string? Template,
    [property: JsonPropertyName("type")] string Type,
    [property: JsonPropertyName("region")] string Region,
    [property: JsonPropertyName("resources")] Agent37Resources Resources,
    [property: JsonPropertyName("name")] string? Name,
    [property: JsonPropertyName("metadata")] IReadOnlyDictionary<string, string>? Metadata,
    [property: JsonPropertyName("env")] IReadOnlyDictionary<string, string?>? Env,
    [property: JsonPropertyName("auto_sleep")] bool AutoSleep,
    [property: JsonPropertyName("idle_timeout_seconds")] int IdleTimeoutSeconds,
    [property: JsonPropertyName("auto_wake")] bool AutoWake,
    [property: JsonPropertyName("auto_delete_seconds")]
    [property: JsonIgnore(Condition = JsonIgnoreCondition.Never)] int? AutoDeleteSeconds,
    [property: JsonPropertyName("network")] string? Network = "allow-all");

public sealed record Agent37PatchInstanceRequest(
    [property: JsonPropertyName("name")] string? Name = null,
    [property: JsonPropertyName("metadata")] IReadOnlyDictionary<string, string>? Metadata = null,
    [property: JsonPropertyName("env")] IReadOnlyDictionary<string, string?>? Env = null,
    [property: JsonPropertyName("auto_sleep")] bool? AutoSleep = null,
    [property: JsonPropertyName("auto_wake")] bool? AutoWake = null,
    [property: JsonPropertyName("idle_timeout_seconds")] int? IdleTimeoutSeconds = null,
    [property: JsonPropertyName("auto_delete_seconds")] int? AutoDeleteSeconds = null,
    [property: JsonPropertyName("network")] string? Network = null);

public sealed record Agent37Instance(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("status_reason")] Agent37StatusReason? StatusReason,
    [property: JsonPropertyName("template")] string? Template,
    [property: JsonPropertyName("template_revision")] int? TemplateRevision,
    [property: JsonPropertyName("image_ref")] string? ImageRef,
    [property: JsonPropertyName("image_digest")] string? ImageDigest,
    [property: JsonPropertyName("type")] string Type,
    [property: JsonPropertyName("region")] string Region,
    [property: JsonPropertyName("mount_path")] string? MountPath,
    [property: JsonPropertyName("resources")] Agent37Resources Resources,
    [property: JsonPropertyName("url")] string? Url,
    [property: JsonPropertyName("domain_urls")] IReadOnlyList<string>? DomainUrls,
    [property: JsonPropertyName("public_ports")] IReadOnlyList<int>? PublicPorts,
    [property: JsonPropertyName("name")] string? Name,
    [property: JsonPropertyName("metadata")] IReadOnlyDictionary<string, string>? Metadata,
    [property: JsonPropertyName("auto_sleep")] bool AutoSleep,
    [property: JsonPropertyName("auto_wake")] bool AutoWake,
    [property: JsonPropertyName("idle_timeout_seconds")] int IdleTimeoutSeconds,
    [property: JsonPropertyName("auto_delete_seconds")] int? AutoDeleteSeconds,
    [property: JsonPropertyName("network")] string? Network,
    [property: JsonPropertyName("past_due")] bool PastDue,
    [property: JsonPropertyName("created")] long Created,
    [property: JsonPropertyName("slept_at")] long? SleptAt = null)
{
    [JsonIgnore]
    public bool IsMemoryNotRestored =>
        string.Equals(StatusReason?.Code, "memory_not_restored", StringComparison.OrdinalIgnoreCase);

    [JsonIgnore]
    public DateTimeOffset CreatedAtUtc => DateTimeOffset.FromUnixTimeSeconds(Created);

    [JsonIgnore]
    public DateTimeOffset? SleptAtUtc => SleptAt is { } ts ? DateTimeOffset.FromUnixTimeSeconds(ts) : null;
}

public sealed record Agent37CreateInstanceResponse(
    Agent37Instance Instance,
    int HttpStatusCode,
    bool Replayed);

public sealed record Agent37LifecycleAck(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("status")] string Status);

public sealed record Agent37StartResult(
    string Id,
    string Status,
    int HttpStatusCode,
    bool IsAsyncMove);

public sealed record Agent37DeleteAck(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("deleted")] bool Deleted);

public sealed record Agent37DeleteResult(
    string Id,
    bool Deleted,
    bool WasAlreadyDeleted);

// Snapshots & templates (F03 §4.4, agent37_snapshot_201_filesystem.json)

public sealed record Agent37SnapshotRequest(
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("description")] string? Description,
    [property: JsonPropertyName("mode")] string Mode);

public sealed record Agent37TemplateRevision(
    [property: JsonPropertyName("revision")] int Revision,
    [property: JsonPropertyName("image_digest")] string? ImageDigest,
    [property: JsonPropertyName("created")] long Created,
    [property: JsonPropertyName("snapshot_id")] string? SnapshotId,
    [property: JsonPropertyName("size_bytes")] long? SizeBytes,
    [property: JsonPropertyName("mode")] string? Mode);

public sealed record Agent37Template(
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("scope")] string? Scope,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("revision")] int Revision,
    [property: JsonPropertyName("image_digest")] string? ImageDigest,
    [property: JsonPropertyName("agents")] IReadOnlyList<string>? Agents,
    [property: JsonPropertyName("mode")] string? Mode,
    [property: JsonPropertyName("description")] string? Description,
    [property: JsonPropertyName("default_port")] int? DefaultPort,
    [property: JsonPropertyName("entrypoint")] IReadOnlyList<string>? Entrypoint,
    [property: JsonPropertyName("public")] bool Public,
    [property: JsonPropertyName("created")] long Created,
    [property: JsonPropertyName("updated")] long Updated,
    [property: JsonPropertyName("revisions")] IReadOnlyList<Agent37TemplateRevision>? Revisions = null);

// Template builds (F03 §4.6, agent37_template_builds_flow.json)

public sealed record Agent37CreateTemplateBuildRequest(
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("size_bytes")] long SizeBytes,
    [property: JsonPropertyName("default_port")] int DefaultPort,
    [property: JsonPropertyName("description")] string? Description = null);

public sealed record Agent37TemplateBuildCreated(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("upload_url")] string UploadUrl,
    [property: JsonPropertyName("expires_at")] long ExpiresAt,
    [property: JsonPropertyName("max_bytes")] long MaxBytes);

public sealed record Agent37StartTemplateBuildRequest(
    [property: JsonPropertyName("secrets")] IReadOnlyDictionary<string, string>? Secrets = null,
    [property: JsonPropertyName("registry_auth")] IReadOnlyDictionary<string, string>? RegistryAuth = null);

public sealed record Agent37TemplateBuildStartAck(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("status")] string Status);

public sealed record Agent37TemplateBuildArtifact(
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("revision")] int Revision,
    [property: JsonPropertyName("image_digest")] string ImageDigest);

public sealed record Agent37TemplateBuildError(
    [property: JsonPropertyName("code")] string Code,
    [property: JsonPropertyName("message")] string Message);

public sealed record Agent37TemplateBuildStatus(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("name")] string Name,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("template")] Agent37TemplateBuildArtifact? Template = null,
    [property: JsonPropertyName("error")] Agent37TemplateBuildError? Error = null,
    [property: JsonPropertyName("created")] long? Created = null,
    [property: JsonPropertyName("started")] long? Started = null,
    [property: JsonPropertyName("finished")] long? Finished = null,
    [property: JsonPropertyName("offset")] long? Offset = null,
    [property: JsonPropertyName("data")] string? Data = null);

// Exec & logs on sandbox edge (F03 §4.6, agent37_exec_200.json, agent37_logs_200.json)

public sealed record Agent37ExecRequest(
    [property: JsonPropertyName("command")] string Command,
    [property: JsonPropertyName("user")] string? User = null,
    [property: JsonPropertyName("background")] bool? Background = null,
    [property: JsonPropertyName("name")] string? Name = null);

public sealed record Agent37ExecResponse(
    [property: JsonPropertyName("exit_code")] int ExitCode,
    [property: JsonPropertyName("stdout")] string Stdout,
    [property: JsonPropertyName("stderr")] string Stderr,
    [property: JsonPropertyName("truncated")] bool Truncated);

public sealed record Agent37ResourceVerdict(
    [property: JsonPropertyName("memory")] string Memory,
    [property: JsonPropertyName("cpu")] string Cpu,
    [property: JsonPropertyName("disk")] string Disk,
    [property: JsonPropertyName("overall")] string Overall);

public sealed record Agent37ContainerHealth(
    [property: JsonPropertyName("running")] bool Running,
    [property: JsonPropertyName("restart_count")] int RestartCount,
    [property: JsonPropertyName("exit_code")] int? ExitCode,
    [property: JsonPropertyName("oom_suspected")] bool OomSuspected,
    [property: JsonPropertyName("resource_verdict")] Agent37ResourceVerdict? ResourceVerdict);

public sealed record Agent37LogsResponse(
    [property: JsonPropertyName("logs")] string Logs,
    [property: JsonPropertyName("truncated")] bool Truncated,
    [property: JsonPropertyName("health")] Agent37ContainerHealth? Health,
    [property: JsonPropertyName("fetched_at")] long FetchedAt);

// Metrics (F03 §4.6, agent37_metrics_200.json)

[JsonConverter(typeof(Agent37MetricPointConverter))]
public readonly record struct Agent37MetricPoint(long TimestampUnixSeconds, double Value);

internal sealed class Agent37MetricPointConverter : JsonConverter<Agent37MetricPoint>
{
    public override Agent37MetricPoint Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        if (reader.TokenType != JsonTokenType.StartArray)
            throw new JsonException("Expected metric data point array [timestamp, value].");

        if (!reader.Read() || reader.TokenType != JsonTokenType.Number || !reader.TryGetInt64(out long timestamp))
            throw new JsonException("Expected integer Unix timestamp as first element of metric data point.");

        if (!reader.Read() || reader.TokenType != JsonTokenType.Number || !reader.TryGetDouble(out double value))
            throw new JsonException("Expected numeric value as second element of metric data point.");

        if (!reader.Read() || reader.TokenType != JsonTokenType.EndArray)
            throw new JsonException("Expected end of metric data point array.");

        return new Agent37MetricPoint(timestamp, value);
    }

    public override void Write(Utf8JsonWriter writer, Agent37MetricPoint value, JsonSerializerOptions options)
    {
        writer.WriteStartArray();
        writer.WriteNumberValue(value.TimestampUnixSeconds);
        writer.WriteNumberValue(value.Value);
        writer.WriteEndArray();
    }
}

public sealed record Agent37MetricSeries(
    [property: JsonPropertyName("cpu_cores")] IReadOnlyList<Agent37MetricPoint> CpuCores,
    [property: JsonPropertyName("memory_bytes")] IReadOnlyList<Agent37MetricPoint> MemoryBytes,
    [property: JsonPropertyName("disk_bytes")] IReadOnlyList<Agent37MetricPoint> DiskBytes);

public sealed record Agent37MetricLimits(
    [property: JsonPropertyName("cpu_cores")] double CpuCores,
    [property: JsonPropertyName("memory_bytes")] long MemoryBytes,
    [property: JsonPropertyName("disk_bytes")] long DiskBytes);

public sealed record Agent37MetricsResponse(
    [property: JsonPropertyName("series")] Agent37MetricSeries Series,
    [property: JsonPropertyName("limits")] Agent37MetricLimits Limits,
    [property: JsonPropertyName("hours")] int Hours,
    [property: JsonPropertyName("step_seconds")] int StepSeconds,
    [property: JsonPropertyName("fetched_at")] long FetchedAt);

// Usage & billing (F03 §4.6, agent37_usage_200.json)

public sealed record Agent37IntegrationUsage(
    [property: JsonPropertyName("cost_micros")] long CostMicros,
    [property: JsonPropertyName("awake_minutes")] long? AwakeMinutes = null,
    [property: JsonPropertyName("calls")] long? Calls = null,
    [property: JsonPropertyName("input_tokens")] long? InputTokens = null,
    [property: JsonPropertyName("output_tokens")] long? OutputTokens = null);

public sealed record Agent37UsageDay(
    [property: JsonPropertyName("date")] string Date,
    [property: JsonPropertyName("total_micros")] long TotalMicros,
    [property: JsonPropertyName("compute_micros")] long ComputeMicros,
    [property: JsonPropertyName("llm_micros")] long LlmMicros,
    [property: JsonPropertyName("brave_micros")] long BraveMicros,
    [property: JsonPropertyName("composio_micros")] long ComposioMicros,
    [property: JsonPropertyName("perflo_micros")] long PerfloMicros,
    [property: JsonPropertyName("llm_calls")] long LlmCalls,
    [property: JsonPropertyName("input_tokens")] long InputTokens,
    [property: JsonPropertyName("output_tokens")] long OutputTokens,
    [property: JsonPropertyName("awake_minutes")] long AwakeMinutes);

public sealed record Agent37UsageInstanceRow(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("total_micros")] long TotalMicros,
    [property: JsonPropertyName("compute_micros")] long ComputeMicros,
    [property: JsonPropertyName("llm_micros")] long LlmMicros,
    [property: JsonPropertyName("brave_micros")] long BraveMicros,
    [property: JsonPropertyName("composio_micros")] long ComposioMicros,
    [property: JsonPropertyName("perflo_micros")] long PerfloMicros,
    [property: JsonPropertyName("llm_calls")] long LlmCalls,
    [property: JsonPropertyName("input_tokens")] long InputTokens,
    [property: JsonPropertyName("output_tokens")] long OutputTokens,
    [property: JsonPropertyName("awake_minutes")] long AwakeMinutes);

public sealed record Agent37WorkspaceUsage(
    [property: JsonPropertyName("from")] string From,
    [property: JsonPropertyName("to")] string To,
    [property: JsonPropertyName("total_micros")] long TotalMicros,
    [property: JsonPropertyName("by_integration")] IReadOnlyDictionary<string, Agent37IntegrationUsage> ByIntegration,
    [property: JsonPropertyName("by_model")] IReadOnlyList<JsonElement>? ByModel,
    [property: JsonPropertyName("days")] IReadOnlyList<Agent37UsageDay> Days,
    [property: JsonPropertyName("instances")] IReadOnlyList<Agent37UsageInstanceRow>? Instances);

public sealed record Agent37InstanceUsage(
    [property: JsonPropertyName("period")] string Period,
    [property: JsonPropertyName("total_micros")] long TotalMicros,
    [property: JsonPropertyName("by_integration")] IReadOnlyDictionary<string, Agent37IntegrationUsage> ByIntegration);

public sealed record Agent37AutoTopUp(
    [property: JsonPropertyName("enabled")] bool Enabled,
    [property: JsonPropertyName("threshold_usd")] decimal ThresholdUsd,
    [property: JsonPropertyName("amount_usd")] decimal AmountUsd);

public sealed record Agent37BillingStatus(
    [property: JsonPropertyName("balance_usd")] decimal BalanceUsd,
    [property: JsonPropertyName("tier")] int Tier,
    [property: JsonPropertyName("memory_limit_gb")] int MemoryLimitGb,
    [property: JsonPropertyName("instance_limit")] int InstanceLimit,
    [property: JsonPropertyName("auto_top_up")] Agent37AutoTopUp? AutoTopUp,
    [property: JsonPropertyName("past_due")] bool PastDue);

// Webhooks (F03 §4.7, agent37_webhook_instance_status_updated.json)

public sealed record Agent37RegisterWebhookRequest(
    [property: JsonPropertyName("url")] string Url);

public sealed record Agent37WebhookRegistration(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("url")] string Url,
    [property: JsonPropertyName("secret")] string? Secret,
    [property: JsonPropertyName("last_failure")] JsonElement? LastFailure,
    [property: JsonPropertyName("created")] long Created);

public sealed record Agent37WebhookEventData(
    [property: JsonPropertyName("id")] string Id,
    [property: JsonPropertyName("status")] string Status,
    [property: JsonPropertyName("previous_status")] string? PreviousStatus,
    [property: JsonPropertyName("status_reason")] Agent37StatusReason? StatusReason,
    [property: JsonPropertyName("name")] string? Name,
    [property: JsonPropertyName("metadata")] IReadOnlyDictionary<string, string>? Metadata)
{
    [JsonIgnore]
    public bool IsMemoryNotRestored =>
        string.Equals(StatusReason?.Code, "memory_not_restored", StringComparison.OrdinalIgnoreCase);
}

public sealed record Agent37WebhookEvent(
    [property: JsonPropertyName("type")] string Type,
    [property: JsonPropertyName("timestamp")] DateTimeOffset Timestamp,
    [property: JsonPropertyName("data")] Agent37WebhookEventData Data);

// Guest readiness wire payload (/_noe/readyz)

internal sealed record Agent37GuestReadyzPayload(
    [property: JsonPropertyName("stage")] string? Stage,
    [property: JsonPropertyName("blocking_reason")] string? BlockingReason = null,
    [property: JsonPropertyName("blockingReason")] string? BlockingReasonCamel = null);
