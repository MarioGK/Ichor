using System.Globalization;
using System.Net;
using System.Text.Json;
using System.Text.Json.Serialization;
using Noe.Abstractions.Sandboxes;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.StaticHost;

/// <summary>
/// Metadata keys attached to <see cref="SandboxInfo"/> entries produced by <see cref="StaticHostProvider"/>.
/// </summary>
public static class StaticHostMetadataKeys
{
    public const string Managed = "noe_managed";
    public const string Provider = "noe_provider";
    public const string HostId = "noe_host_id";
    public const string Pool = "noe_pool";
    public const string Region = "noe_region";
    public const string BaseUrl = "noe_base_url";
    public const string MeshAddress = "noe_mesh_address";
    public const string MaxConcurrentTurns = "noe_max_concurrent_turns";
}

/// <summary>
/// <see cref="ISandboxProvider"/> for operator-registered BYO servers (homelab, VPS, static workstations) (§1.1 D9, §10.9, S02).
/// Advertises truthful capabilities (never claims Sleep, Snapshot, or AutoDelete) and explicitly refuses destructive/cloud
/// lifecycle operations with <see cref="StaticHostCapabilityNotSupportedException"/> (<see cref="NotSupportedException"/>).
/// </summary>
public sealed class StaticHostProvider : ISandboxProvider
{
    public const string ProviderName = "static-host";
    public const string HttpClientName = "Noe.StaticHost.Probe";
    public const string NoeTokenHeader = "X-Noe-Token";
    public const int MaxReadyzBodyBytes = 64 * 1024;

    private static readonly JsonSerializerOptions ReadyzJsonOptions = CreateJsonOptions();

    private readonly IStaticHostRegistry _registry;
    private readonly HttpClient _httpClient;
    private readonly StaticHostProviderOptions _options;
    private readonly TimeProvider _timeProvider;
    private readonly DateTimeOffset _registeredAtUtc;

    public StaticHostProvider(
        IStaticHostRegistry registry,
        HttpClient httpClient,
        StaticHostProviderOptions? options = null,
        TimeProvider? timeProvider = null)
    {
        _registry = registry ?? throw new ArgumentNullException(nameof(registry));
        _httpClient = httpClient ?? throw new ArgumentNullException(nameof(httpClient));
        _options = options ?? new StaticHostProviderOptions();
        _timeProvider = timeProvider ?? TimeProvider.System;
        _registeredAtUtc = _timeProvider.GetUtcNow();
    }

    public string Name => ProviderName;

    /// <summary>
    /// Truthful capabilities: never advertises Sleep, SnapshotFilesystem, SnapshotFull, IdempotentCreate,
    /// NativeBackups, or FixedRecoveryExec.
    /// </summary>
    public SandboxProviderCapabilities Capabilities =>
        _options.SupportsUnixUidIsolation
            ? SandboxProviderCapabilities.UnixUidIsolation
            : SandboxProviderCapabilities.None;

    public Task<SandboxCreateOutcome> CreateAsync(
        SandboxCreateRequest request,
        string idempotencyKey,
        CancellationToken ct) =>
        throw new StaticHostCapabilityNotSupportedException(nameof(CreateAsync));

    public Task<SandboxInfo?> GetAsync(SandboxExternalId id, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        StaticHostDefinition? host = _registry.GetByExternalId(id);
        return Task.FromResult(host is null ? null : MapToSandboxInfo(host, _timeProvider.GetUtcNow()));
    }

    public Task<IReadOnlyList<SandboxInfo>> ListByMetadataAsync(
        IReadOnlyDictionary<string, string> metadata,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(metadata);
        ct.ThrowIfCancellationRequested();

        DateTimeOffset nowUtc = _timeProvider.GetUtcNow();
        IReadOnlyList<StaticHostDefinition> hosts = _registry.ListAll();
        var results = new List<SandboxInfo>(hosts.Count);

        foreach (StaticHostDefinition host in hosts)
        {
            SandboxInfo info = MapToSandboxInfo(host, nowUtc);
            if (MatchesMetadata(info.Metadata, metadata))
                results.Add(info);
        }

        return Task.FromResult<IReadOnlyList<SandboxInfo>>(results);
    }

    public Task<WakeOutcome> StartAsync(SandboxExternalId id, CancellationToken ct) =>
        throw new StaticHostCapabilityNotSupportedException(nameof(StartAsync), id);

    public Task SleepAsync(SandboxExternalId id, CancellationToken ct) =>
        throw new StaticHostCapabilityNotSupportedException(nameof(SleepAsync), id);

    public Task DeleteAsync(SandboxExternalId id, DeletionReceiptId receipt, CancellationToken ct) =>
        throw new StaticHostCapabilityNotSupportedException(nameof(DeleteAsync), id);

    public Task<SnapshotOutcome> SnapshotAsync(SandboxExternalId id, SnapshotMode mode, CancellationToken ct) =>
        throw new StaticHostCapabilityNotSupportedException(nameof(SnapshotAsync), id);

    public Task<ExecOutcome> RunFixedRecoveryAsync(SandboxExternalId id, FixedRecoveryAction action, CancellationToken ct) =>
        throw new StaticHostCapabilityNotSupportedException(nameof(RunFixedRecoveryAsync), id);

    public async Task<GuestReadiness> GetReadinessAsync(SandboxExternalId id, CancellationToken ct)
    {
        DateTimeOffset checkedAt = _timeProvider.GetUtcNow();
        StaticHostDefinition? host = _registry.GetByExternalId(id);
        if (host is null)
        {
            return CreateUnready(
                id,
                GuestReadinessStage.Unknown,
                livezOk: false,
                checkedAt,
                $"Static host '{id.Value}' is not registered.");
        }

        Uri livezUri = BuildProbeUri(host.BaseUrl, SandboxDefaults.GuestLivezPath);
        using (HttpRequestMessage livezReq = CreateProbeRequest(livezUri, id))
        {
            using HttpResponseMessage livezRes = await SendNoRedirectAsync(livezReq, ct).ConfigureAwait(false);
            if (!livezRes.IsSuccessStatusCode)
            {
                return CreateUnready(
                    id,
                    GuestReadinessStage.Unknown,
                    livezOk: false,
                    checkedAt,
                    $"Static host '{host.HostId}' livez probe returned HTTP {(int)livezRes.StatusCode} ({livezRes.StatusCode}).");
            }
        }

        Uri readyzUri = BuildProbeUri(host.BaseUrl, SandboxDefaults.GuestReadyzPath);
        using HttpRequestMessage readyzReq = CreateProbeRequest(readyzUri, id);
        using HttpResponseMessage readyzRes = await SendNoRedirectAsync(readyzReq, ct).ConfigureAwait(false);

        if (readyzRes.StatusCode is not (HttpStatusCode.OK or HttpStatusCode.ServiceUnavailable))
        {
            return CreateUnready(
                id,
                GuestReadinessStage.ProcessAlive,
                livezOk: true,
                checkedAt,
                $"Static host '{host.HostId}' readyz probe returned HTTP {(int)readyzRes.StatusCode} ({readyzRes.StatusCode}).");
        }

        var (body, bodyTooLarge) = await ReadBoundedBodyAsync(readyzRes.Content, MaxReadyzBodyBytes, ct)
            .ConfigureAwait(false);
        if (bodyTooLarge)
        {
            return CreateUnready(
                id,
                GuestReadinessStage.ProcessAlive,
                livezOk: true,
                checkedAt,
                $"Static host '{host.HostId}' readyz response exceeded {MaxReadyzBodyBytes} bytes.");
        }

        (GuestReadinessStage stage, string? blockingReason) = ParseReadyzPayload(body, readyzRes.StatusCode);

        if (stage == GuestReadinessStage.Unknown)
            stage = GuestReadinessStage.ProcessAlive;

        bool authenticated = stage >= GuestReadinessStage.Authenticated;
        bool synchronized = stage >= GuestReadinessStage.StateSynchronized;
        bool executionReady = stage >= GuestReadinessStage.ExecutionReady && readyzRes.StatusCode == HttpStatusCode.OK;

        if (!executionReady && stage == GuestReadinessStage.ExecutionReady)
            stage = GuestReadinessStage.StateSynchronized;

        IReadOnlyList<GuestReadinessCheck> checks =
        [
            new GuestReadinessCheck(GuestReadinessStage.ProcessAlive, Passed: true, ReachedAtUtc: checkedAt),
            new GuestReadinessCheck(GuestReadinessStage.Authenticated, Passed: authenticated, ReachedAtUtc: authenticated ? checkedAt : null),
            new GuestReadinessCheck(GuestReadinessStage.StateSynchronized, Passed: synchronized, ReachedAtUtc: synchronized ? checkedAt : null),
            new GuestReadinessCheck(GuestReadinessStage.ExecutionReady, Passed: executionReady, ReachedAtUtc: executionReady ? checkedAt : null, Detail: blockingReason)
        ];

        return new GuestReadiness(
            ExternalId: id,
            Stage: stage,
            LivezOk: true,
            BootstrapAuthenticated: authenticated,
            StateSynchronized: synchronized,
            ExecutionReady: executionReady,
            CheckedAtUtc: checkedAt,
            StageDetails: checks,
            BlockingReason: blockingReason);
    }

    private HttpRequestMessage CreateProbeRequest(Uri uri, SandboxExternalId id)
    {
        var request = new HttpRequestMessage(HttpMethod.Get, uri);
        string? token = _options.HostTokenProvider?.Invoke(id);
        if (!string.IsNullOrWhiteSpace(token))
            request.Headers.TryAddWithoutValidation(NoeTokenHeader, token);

        return request;
    }

    private async Task<HttpResponseMessage> SendNoRedirectAsync(HttpRequestMessage request, CancellationToken ct)
    {
        HttpResponseMessage response = await _httpClient
            .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct)
            .ConfigureAwait(false);

        if (IsRedirectStatus(response.StatusCode))
        {
            string? location = response.Headers.Location?.ToString();
            int status = (int)response.StatusCode;
            response.Dispose();
            throw new InvalidOperationException(
                string.IsNullOrWhiteSpace(location)
                    ? $"Static host probe received HTTP {status} redirect, which is blocked to prevent credential leakage."
                    : $"Static host probe received HTTP {status} redirect to '{location}', which is blocked to prevent credential leakage.");
        }

        return response;
    }

    private SandboxInfo MapToSandboxInfo(StaticHostDefinition host, DateTimeOffset nowUtc)
    {
        SandboxExternalId externalId = host.ResolveExternalId();
        var metadata = new Dictionary<string, string>(StringComparer.Ordinal);
        if (host.Metadata is not null)
        {
            foreach ((string key, string value) in host.Metadata)
                metadata[key] = value;
        }

        metadata[StaticHostMetadataKeys.Managed] = "true";
        metadata[StaticHostMetadataKeys.Provider] = ProviderName;
        metadata[StaticHostMetadataKeys.HostId] = host.HostId;
        metadata[StaticHostMetadataKeys.Pool] = host.Pool;
        metadata[StaticHostMetadataKeys.Region] = host.Region;
        metadata[StaticHostMetadataKeys.BaseUrl] = host.BaseUrl.AbsoluteUri;
        metadata[StaticHostMetadataKeys.MaxConcurrentTurns] =
            host.Capacity.EffectiveMaxConcurrentTurns.ToString(CultureInfo.InvariantCulture);

        if (!string.IsNullOrWhiteSpace(host.MeshAddress))
            metadata[StaticHostMetadataKeys.MeshAddress] = host.MeshAddress.Trim();

        return new SandboxInfo(
            SandboxId: new SandboxId(host.HostId),
            ExternalId: externalId,
            PoolName: host.Pool,
            RuntimeType: SandboxPoolType.Default,
            Region: host.Region,
            Shape: host.Capacity.ToSandboxShape(),
            DiskGb: host.Capacity.DiskGb,
            State: SandboxState.Running,
            StateVersion: 1,
            Generation: JournalGeneration.New(),
            OwnerEpoch: OwnerEpoch.New(),
            AutoSleep: false,
            IdleTimeoutSeconds: 0,
            AutoWake: false,
            AutoDeleteSeconds: null,
            GuestPort: host.GuestPort,
            CreatedAtUtc: _registeredAtUtc,
            UpdatedAtUtc: nowUtc,
            LastActivityAtUtc: nowUtc,
            SourceSnapshotId: null,
            MeshPeerId: host.MeshPeerId,
            TrustGroups: [.. host.TrustGroups],
            Metadata: metadata);
    }

    private static Uri BuildProbeUri(Uri baseUrl, string relativePath)
    {
        if (!SandboxDefaults.IsValidGuestPath(relativePath))
            throw new ArgumentException($"Guest probe path '{relativePath}' is invalid or reserved.", nameof(relativePath));

        string trimmedBase = baseUrl.AbsoluteUri.TrimEnd('/');
        return new Uri(trimmedBase + relativePath, UriKind.Absolute);
    }

    private static async Task<(string Body, bool TooLarge)> ReadBoundedBodyAsync(
        HttpContent content,
        int maxBytes,
        CancellationToken ct)
    {
        if (content.Headers.ContentLength is long declaredLength && declaredLength > maxBytes)
            return (string.Empty, true);

        await using Stream stream = await content.ReadAsStreamAsync(ct).ConfigureAwait(false);
        using var ms = new MemoryStream();
        var buffer = new byte[Math.Min(4096, maxBytes + 1)];
        var total = 0;

        while (true)
        {
            var remainingAllowed = (maxBytes + 1) - total;
            var toRead = Math.Min(buffer.Length, remainingAllowed);
            var read = await stream.ReadAsync(buffer.AsMemory(0, toRead), ct).ConfigureAwait(false);
            if (read == 0)
                break;

            total += read;
            if (total > maxBytes)
                return (string.Empty, true);

            ms.Write(buffer, 0, read);
        }

        var body = System.Text.Encoding.UTF8.GetString(ms.GetBuffer(), 0, (int)ms.Length);
        return (body, false);
    }

    private static bool IsRedirectStatus(HttpStatusCode statusCode) =>
        (int)statusCode is >= 300 and <= 399;

    private static bool MatchesMetadata(
        IReadOnlyDictionary<string, string>? actual,
        IReadOnlyDictionary<string, string> filter)
    {
        if (filter.Count == 0)
            return true;

        if (actual is null || actual.Count == 0)
            return false;

        foreach ((string key, string expected) in filter)
        {
            if (!actual.TryGetValue(key, out string? value) || !string.Equals(value, expected, StringComparison.Ordinal))
                return false;
        }

        return true;
    }

    private static GuestReadiness CreateUnready(
        SandboxExternalId id,
        GuestReadinessStage stage,
        bool livezOk,
        DateTimeOffset checkedAt,
        string blockingReason)
    {
        IReadOnlyList<GuestReadinessCheck> checks =
        [
            new GuestReadinessCheck(GuestReadinessStage.ProcessAlive, Passed: livezOk, ReachedAtUtc: livezOk ? checkedAt : null, Detail: livezOk ? null : blockingReason),
            new GuestReadinessCheck(GuestReadinessStage.Authenticated, Passed: false),
            new GuestReadinessCheck(GuestReadinessStage.StateSynchronized, Passed: false),
            new GuestReadinessCheck(GuestReadinessStage.ExecutionReady, Passed: false, Detail: blockingReason)
        ];

        return new GuestReadiness(
            ExternalId: id,
            Stage: stage,
            LivezOk: livezOk,
            BootstrapAuthenticated: false,
            StateSynchronized: false,
            ExecutionReady: false,
            CheckedAtUtc: checkedAt,
            StageDetails: checks,
            BlockingReason: blockingReason);
    }

    private static (GuestReadinessStage Stage, string? BlockingReason) ParseReadyzPayload(
        string body,
        HttpStatusCode statusCode)
    {
        if (string.IsNullOrWhiteSpace(body))
        {
            return statusCode == HttpStatusCode.OK
                ? (GuestReadinessStage.ExecutionReady, null)
                : (GuestReadinessStage.ProcessAlive, "Static host readyz returned 503 without stage payload.");
        }

        try
        {
            StaticHostReadyzPayload? payload = JsonSerializer.Deserialize<StaticHostReadyzPayload>(body, ReadyzJsonOptions);
            string? reason = payload?.BlockingReason ?? payload?.BlockingReasonCamel;
            GuestReadinessStage stage = ParseStage(payload?.Stage);
            if (stage == GuestReadinessStage.Unknown && statusCode == HttpStatusCode.OK)
                stage = GuestReadinessStage.ExecutionReady;

            return (stage, reason);
        }
        catch (JsonException)
        {
            return statusCode == HttpStatusCode.OK
                ? (GuestReadinessStage.ProcessAlive, "Static host readyz returned non-JSON body.")
                : (GuestReadinessStage.ProcessAlive, "Static host readyz returned 503 with non-JSON body.");
        }
    }

    private static GuestReadinessStage ParseStage(string? stage) =>
        stage?.Trim().ToLowerInvariant() switch
        {
            "processalive" or "process_alive" or "live" => GuestReadinessStage.ProcessAlive,
            "authenticated" => GuestReadinessStage.Authenticated,
            "statesynchronized" or "state_synchronized" or "synchronized" => GuestReadinessStage.StateSynchronized,
            "executionready" or "execution_ready" or "ready" => GuestReadinessStage.ExecutionReady,
            _ => GuestReadinessStage.Unknown
        };

    private static JsonSerializerOptions CreateJsonOptions()
    {
        var options = new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.SnakeCaseLower,
            PropertyNameCaseInsensitive = true
        };
        options.MakeReadOnly(populateMissingResolver: true);
        return options;
    }

    private sealed record StaticHostReadyzPayload(
        [property: JsonPropertyName("stage")] string? Stage,
        [property: JsonPropertyName("blocking_reason")] string? BlockingReason = null,
        [property: JsonPropertyName("blockingReason")] string? BlockingReasonCamel = null);
}
