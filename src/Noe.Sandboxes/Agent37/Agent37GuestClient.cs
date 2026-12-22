using System.Globalization;
using System.Net;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Agent37;

/// <summary>
/// Dedicated HTTP client for Agent 37's guest &amp; sandbox edge plane (<c>https://{id}-{port}.agent37.app</c>
/// and <c>https://sandbox.agent37.app</c>) (§10.1, F03 §4.1).
/// Authenticates strictly via <c>X-Agent37-Key</c> (plus optional <c>X-Noe-Token</c> on guest routes),
/// NEVER sends <c>Authorization: Bearer</c>, blocks all 3xx redirects, and restricts <c>exec</c> to allowlisted fixed recovery commands.
/// </summary>
public sealed class Agent37GuestClient
{
    public const string HttpClientName = "Noe.Agent37.Guest";
    public const string Agent37KeyHeader = "X-Agent37-Key";
    public const string NoeTokenHeader = "X-Noe-Token";

    public const int DefaultLogTail = 500;
    public const int MaxLogTail = 2000;

    private readonly HttpClient _httpClient;
    private readonly Agent37ClientOptions _options;
    private readonly TimeProvider _timeProvider;

    public Agent37GuestClient(
        HttpClient httpClient,
        Agent37ClientOptions options,
        TimeProvider? timeProvider = null)
    {
        _httpClient = httpClient ?? throw new ArgumentNullException(nameof(httpClient));
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _timeProvider = timeProvider ?? TimeProvider.System;

        var validation = _options.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(options));

        if (_httpClient.DefaultRequestHeaders.Authorization is not null)
        {
            throw new InvalidOperationException(
                "Agent37GuestClient HttpClient must never carry a default Authorization header; management bearer tokens must never be sent to guest endpoints.");
        }
    }

    /// <summary>
    /// Resolves a <see cref="FixedRecoveryAction"/> to its strictly allowlisted guest recovery binary path.
    /// Free-form shell execution and secret arguments are prohibited (§10.3, F03 §4.6).
    /// </summary>
    public static string GetAllowlistedRecoveryCommand(FixedRecoveryAction action) =>
        action switch
        {
            FixedRecoveryAction.RestartGuestDaemon => "/opt/noe/bin/noe-guest-restart",
            FixedRecoveryAction.CollectDiagnostics => "/opt/noe/bin/noe-guest-collect-diagnostics",
            FixedRecoveryAction.ReloadMeshTransport => "/opt/noe/bin/noe-guest-reload-mesh",
            FixedRecoveryAction.SyncFilesystem => "/opt/noe/bin/noe-guest-sync-fs",
            _ => throw new ArgumentOutOfRangeException(
                nameof(action),
                action,
                "Only allowlisted FixedRecoveryAction values may be executed via Agent 37 exec.")
        };

    /// <summary>
    /// Probes <c>GET https://{id}-{port}.agent37.app/_noe/livez</c> (Stage 1 liveness and activity heartbeat).
    /// Never targets <c>/health</c>. Throws <see cref="Agent37ApiException"/> on <c>409 auto_wake_disabled</c> or blocked redirects.
    /// </summary>
    public async Task<bool> CheckLivezAsync(
        SandboxExternalId id,
        int? port = null,
        CancellationToken ct = default)
    {
        int effectivePort = Agent37IdValidator.ValidateGuestPort(port ?? _options.Provider.GuestPort, nameof(port));
        Uri uri = Agent37IdValidator.BuildGuestUri(id, effectivePort, SandboxDefaults.GuestLivezPath, _options.GuestHostSuffix);

        using var request = CreateGuestAppRequest(HttpMethod.Get, uri, id);
        using var response = await SendGuestAsync(request, ct).ConfigureAwait(false);

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.GuestTransport, ct, _timeProvider).ConfigureAwait(false);

        return true;
    }

    /// <summary>
    /// Probes <c>/_noe/livez</c> and <c>/_noe/readyz</c> to report the four-stage guest readiness snapshot
    /// (<c>ProcessAlive</c> -> <c>Authenticated</c> -> <c>StateSynchronized</c> -> <c>ExecutionReady</c>) (§10.3).
    /// </summary>
    public async Task<GuestReadiness> GetReadinessAsync(
        SandboxExternalId id,
        int? port = null,
        CancellationToken ct = default)
    {
        int effectivePort = Agent37IdValidator.ValidateGuestPort(port ?? _options.Provider.GuestPort, nameof(port));
        DateTimeOffset checkedAt = _timeProvider.GetUtcNow();

        await CheckLivezAsync(id, effectivePort, ct).ConfigureAwait(false);

        Uri readyzUri = Agent37IdValidator.BuildGuestUri(id, effectivePort, SandboxDefaults.GuestReadyzPath, _options.GuestHostSuffix);
        using var readyzRequest = CreateGuestAppRequest(HttpMethod.Get, readyzUri, id);
        using var readyzResponse = await SendGuestAsync(readyzRequest, ct).ConfigureAwait(false);

        if (readyzResponse.StatusCode is not (HttpStatusCode.OK or HttpStatusCode.ServiceUnavailable))
            throw await Agent37ErrorMapper.CreateExceptionAsync(readyzResponse, Agent37ErrorPlane.GuestTransport, ct, _timeProvider).ConfigureAwait(false);

        string body = await readyzResponse.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        (GuestReadinessStage stage, string? blockingReason) = ParseReadyzPayload(body, readyzResponse.StatusCode);

        // Livez succeeded, so the guest is at least ProcessAlive.
        if (stage == GuestReadinessStage.Unknown)
            stage = GuestReadinessStage.ProcessAlive;

        bool authenticated = stage >= GuestReadinessStage.Authenticated;
        bool synchronized = stage >= GuestReadinessStage.StateSynchronized;
        bool executionReady = stage >= GuestReadinessStage.ExecutionReady && readyzResponse.StatusCode == HttpStatusCode.OK;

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

    /// <summary>
    /// Posts to <c>https://{id}-{port}.agent37.app/_noe/bootstrap</c> using <c>X-Agent37-Key</c> (and optional <c>X-Noe-Token</c>).
    /// </summary>
    public async Task<string> PostBootstrapAsync(
        SandboxExternalId id,
        string jsonPayload,
        int? port = null,
        string? sandboxToken = null,
        CancellationToken ct = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(jsonPayload);
        int effectivePort = Agent37IdValidator.ValidateGuestPort(port ?? _options.Provider.GuestPort, nameof(port));
        Uri uri = Agent37IdValidator.BuildGuestUri(id, effectivePort, SandboxDefaults.GuestBootstrapPath, _options.GuestHostSuffix);

        using var request = CreateGuestAppRequest(HttpMethod.Post, uri, id, sandboxToken);
        request.Content = new StringContent(jsonPayload, Encoding.UTF8, "application/json");

        using var response = await SendGuestAsync(request, ct).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.GuestTransport, ct, _timeProvider).ConfigureAwait(false);

        return await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Executes an allowlisted <see cref="FixedRecoveryAction"/> via <c>POST https://sandbox.agent37.app/v1/instances/{id}/exec</c>.
    /// No free-form commands, no <c>stdin</c>, no secrets, and NEVER sends <c>Authorization: Bearer</c>.
    /// </summary>
    public async Task<Agent37ExecResponse> RunFixedRecoveryAsync(
        SandboxExternalId id,
        FixedRecoveryAction action,
        string? executionName = null,
        CancellationToken ct = default)
    {
        string validId = Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        string command = GetAllowlistedRecoveryCommand(action);
        string? validName = executionName is null
            ? null
            : Agent37IdValidator.ValidateExecName(executionName, nameof(executionName));

        var payload = new Agent37ExecRequest(Command: command, Name: validName);
        string json = JsonSerializer.Serialize(payload, Agent37Json.Options);

        Uri uri = new(_options.GetSandboxEdgeBaseUri(), $"v1/instances/{validId}/exec");
        using var request = CreateSandboxEdgeRequest(HttpMethod.Post, uri);
        request.Content = new StringContent(json, Encoding.UTF8, "application/json");

        using var response = await SendGuestAsync(request, ct).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.GuestTransport, ct, _timeProvider).ConfigureAwait(false);

        string body = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        Agent37ExecResponse? exec = JsonSerializer.Deserialize<Agent37ExecResponse>(body, Agent37Json.Options);
        return exec ?? throw new JsonException("Agent 37 exec returned an empty response payload.");
    }

    /// <summary>
    /// Fetches non-waking instance logs and container health via <c>GET https://sandbox.agent37.app/v1/instances/{id}/logs?tail={tail}</c>.
    /// </summary>
    public async Task<Agent37LogsResponse> GetLogsAsync(
        SandboxExternalId id,
        int tail = DefaultLogTail,
        CancellationToken ct = default)
    {
        string validId = Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        if (tail is < 1 or > MaxLogTail)
            throw new ArgumentOutOfRangeException(nameof(tail), tail, $"Log tail must be between 1 and {MaxLogTail}.");

        string relativePath = string.Create(CultureInfo.InvariantCulture, $"v1/instances/{validId}/logs?tail={tail}");
        Uri uri = new(_options.GetSandboxEdgeBaseUri(), relativePath);

        using var request = CreateSandboxEdgeRequest(HttpMethod.Get, uri);
        using var response = await SendGuestAsync(request, ct).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.GuestTransport, ct, _timeProvider).ConfigureAwait(false);

        string body = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        Agent37LogsResponse? logs = JsonSerializer.Deserialize<Agent37LogsResponse>(body, Agent37Json.Options);
        return logs ?? throw new JsonException("Agent 37 logs returned an empty response payload.");
    }

    private HttpRequestMessage CreateSandboxEdgeRequest(HttpMethod method, Uri uri)
    {
        string apiKey = _options.RequireApiKey();
        var request = new HttpRequestMessage(method, uri);
        request.Headers.TryAddWithoutValidation(Agent37KeyHeader, apiKey);
        return request;
    }

    private HttpRequestMessage CreateGuestAppRequest(
        HttpMethod method,
        Uri uri,
        SandboxExternalId id,
        string? explicitSandboxToken = null)
    {
        HttpRequestMessage request = CreateSandboxEdgeRequest(method, uri);
        string? token = explicitSandboxToken ?? _options.GuestTokenProvider?.Invoke(id);
        if (!string.IsNullOrWhiteSpace(token))
            request.Headers.TryAddWithoutValidation(NoeTokenHeader, token);

        return request;
    }

    private async Task<HttpResponseMessage> SendGuestAsync(HttpRequestMessage request, CancellationToken ct)
    {
        if (request.Headers.Authorization is not null || _httpClient.DefaultRequestHeaders.Authorization is not null)
        {
            throw new InvalidOperationException(
                "Refusing to send a guest request with an Authorization header; guest requests must only use X-Agent37-Key and X-Noe-Token.");
        }

        var response = await _httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (Agent37ErrorMapper.IsRedirectStatus(response.StatusCode))
        {
            using (response)
            {
                throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.GuestTransport, ct, _timeProvider).ConfigureAwait(false);
            }
        }

        return response;
    }

    private static (GuestReadinessStage Stage, string? BlockingReason) ParseReadyzPayload(
        string body,
        HttpStatusCode statusCode)
    {
        if (string.IsNullOrWhiteSpace(body))
        {
            return statusCode == HttpStatusCode.OK
                ? (GuestReadinessStage.ExecutionReady, null)
                : (GuestReadinessStage.ProcessAlive, "Guest readyz returned 503 without stage payload.");
        }

        try
        {
            Agent37GuestReadyzPayload? payload = JsonSerializer.Deserialize<Agent37GuestReadyzPayload>(body, Agent37Json.Options);
            string? reason = payload?.BlockingReason ?? payload?.BlockingReasonCamel;
            GuestReadinessStage stage = ParseStage(payload?.Stage);
            if (stage == GuestReadinessStage.Unknown && statusCode == HttpStatusCode.OK)
                stage = GuestReadinessStage.ExecutionReady;

            return (stage, reason);
        }
        catch (JsonException)
        {
            return statusCode == HttpStatusCode.OK
                ? (GuestReadinessStage.ProcessAlive, "Guest readyz returned non-JSON body.")
                : (GuestReadinessStage.ProcessAlive, "Guest readyz returned 503 with non-JSON body.");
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
}
