using System.Globalization;
using System.Net;
using System.Net.Http.Headers;
using System.Text;
using System.Text.Json;
using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Agent37;

/// <summary>
/// Dedicated HTTP client for Agent 37's control-plane Management API (<c>https://api.agent37.com/v1</c>) (§10.1, F03 §4.1).
/// Uses per-request <c>Authorization: Bearer {apiKey}</c>, never sends guest headers, and blocks all 3xx redirects.
/// </summary>
public sealed class Agent37ManagementClient
{
    public const string HttpClientName = "Noe.Agent37.Management";
    public const string UploadHttpClientName = "Noe.Agent37.Upload";
    public const string BootstrapTokenEnvKey = "NOE_BOOTSTRAP_TOKEN";

    private readonly HttpClient _httpClient;
    private readonly HttpClient _uploadHttpClient;
    private readonly Agent37ClientOptions _options;
    private readonly TimeProvider _timeProvider;

    public Agent37ManagementClient(
        HttpClient httpClient,
        Agent37ClientOptions options,
        HttpClient? uploadHttpClient = null,
        TimeProvider? timeProvider = null)
    {
        _httpClient = httpClient ?? throw new ArgumentNullException(nameof(httpClient));
        _options = options ?? throw new ArgumentNullException(nameof(options));
        _uploadHttpClient = uploadHttpClient ?? httpClient;
        _timeProvider = timeProvider ?? TimeProvider.System;

        var validation = _options.Validate();
        if (!validation.IsSuccess)
            throw new ArgumentException(validation.Error.Message, nameof(options));

        if (_httpClient.BaseAddress is null)
            _httpClient.BaseAddress = _options.GetManagementBaseUri();
    }

    /// <summary>
    /// Creates an instance via <c>POST /v1/instances</c> with a validated <c>Idempotency-Key</c>.
    /// Handles both <c>201 Created</c> and replayed <c>200 OK</c> (including <c>status == "provisioning"</c>).
    /// </summary>
    public async Task<Agent37CreateInstanceResponse> CreateInstanceAsync(
        Agent37CreateInstanceRequest request,
        string idempotencyKey,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        string validKey = Agent37IdValidator.ValidateIdempotencyKey(idempotencyKey, nameof(idempotencyKey));
        ValidateCreateRequest(request);

        string json = JsonSerializer.Serialize(request, Agent37Json.Options);
        using var message = CreateManagementRequest(HttpMethod.Post, "instances");
        message.Headers.TryAddWithoutValidation("Idempotency-Key", validKey);
        message.Content = new StringContent(json, Encoding.UTF8, "application/json");

        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);
        if (response.StatusCode is not (HttpStatusCode.Created or HttpStatusCode.OK))
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        Agent37Instance instance = await DeserializeRequiredAsync<Agent37Instance>(response, ct).ConfigureAwait(false);
        Agent37IdValidator.ValidateInstanceId(instance.Id, nameof(instance.Id));

        bool replayed = response.StatusCode == HttpStatusCode.OK;
        return new Agent37CreateInstanceResponse(instance, (int)response.StatusCode, replayed);
    }

    /// <summary>
    /// Fetches an instance via <c>GET /v1/instances/{id}</c>. Returns <c>null</c> on <c>404 not_found</c>.
    /// Preserves <c>status_reason</c> (including <c>memory_not_restored</c>).
    /// </summary>
    public async Task<Agent37Instance?> GetInstanceAsync(SandboxExternalId id, CancellationToken ct = default)
    {
        string validId = Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        using var message = CreateManagementRequest(HttpMethod.Get, $"instances/{validId}");
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (response.StatusCode == HttpStatusCode.NotFound)
            return null;

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        Agent37Instance instance = await DeserializeRequiredAsync<Agent37Instance>(response, ct).ConfigureAwait(false);
        ValidateResponseInstanceId(instance.Id, validId, response.StatusCode, "GET /v1/instances/{id}");
        return instance;
    }

    /// <summary>
    /// Lists all workspace instances via <c>GET /v1/instances</c> for metadata reconciliation after the 24 h idempotency window.
    /// </summary>
    public async Task<IReadOnlyList<Agent37Instance>> ListInstancesAsync(CancellationToken ct = default)
    {
        using var message = CreateManagementRequest(HttpMethod.Get, "instances");
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        string body = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        List<Agent37Instance> instances = ParseInstanceList(body);
        foreach (Agent37Instance instance in instances)
            Agent37IdValidator.ValidateInstanceId(instance.Id, nameof(instance.Id));

        return instances;
    }

    /// <summary>
    /// Explicitly wakes or starts an instance via <c>POST /v1/instances/{id}/start</c>.
    /// Handles both <c>200 OK</c> (<c>running</c>) and <c>202 Accepted</c> (<c>starting</c> / async host relocation).
    /// </summary>
    public async Task<Agent37StartResult> StartInstanceAsync(SandboxExternalId id, CancellationToken ct = default)
    {
        string validId = Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        using var message = CreateManagementRequest(HttpMethod.Post, $"instances/{validId}/start");
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (response.StatusCode is not (HttpStatusCode.OK or HttpStatusCode.Accepted))
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        Agent37LifecycleAck ack = await DeserializeRequiredAsync<Agent37LifecycleAck>(response, ct).ConfigureAwait(false);
        ValidateResponseInstanceId(ack.Id, validId, response.StatusCode, "POST /v1/instances/{id}/start");

        return new Agent37StartResult(
            ack.Id,
            ack.Status,
            (int)response.StatusCode,
            IsAsyncMove: response.StatusCode == HttpStatusCode.Accepted);
    }

    /// <summary>
    /// Sleeps an instance via <c>POST /v1/instances/{id}/sleep</c>.
    /// Validates exact target instance ID and affirmative sleep status (failing closed on ambiguous acks, T19-H11).
    /// Note: <c>502 memory_not_saved</c> throws <see cref="Agent37ApiException"/> with
    /// <see cref="Agent37ErrorCode.MemoryNotSaved"/> and <c>InstanceLeftSleepingWithoutMemory == true</c>.
    /// </summary>
    public async Task<Agent37LifecycleAck> SleepInstanceAsync(SandboxExternalId id, CancellationToken ct = default)
    {
        string validId = Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        using var message = CreateManagementRequest(HttpMethod.Post, $"instances/{validId}/sleep");
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        Agent37LifecycleAck ack = await DeserializeRequiredAsync<Agent37LifecycleAck>(response, ct).ConfigureAwait(false);
        ValidateResponseInstanceId(ack.Id, validId, response.StatusCode, "POST /v1/instances/{id}/sleep");

        string normalizedStatus = ack.Status?.Trim().ToLowerInvariant() ?? string.Empty;
        bool isAffirmativeSleep = response.StatusCode == HttpStatusCode.Accepted
            ? normalizedStatus is "sleeping" or "draining"
            : normalizedStatus == "sleeping";

        if (!isAffirmativeSleep)
        {
            throw Agent37ErrorMapper.CreateProtocolException(
                response.StatusCode,
                Agent37ErrorCode.UncertainOutcome,
                rawCode: "sleep_not_confirmed",
                message: $"Agent 37 sleep response for instance '{validId}' returned non-affirmative status '{ack.Status ?? "<null>"}' (HTTP {(int)response.StatusCode}).",
                detail: $"expected={(response.StatusCode == HttpStatusCode.Accepted ? "sleeping|draining" : "sleeping")},actual={ack.Status ?? "<null>"}");
        }

        return ack;
    }

    /// <summary>
    /// Stops an instance via <c>POST /v1/instances/{id}/stop</c>.
    /// </summary>
    public async Task<Agent37LifecycleAck> StopInstanceAsync(SandboxExternalId id, CancellationToken ct = default)
    {
        string validId = Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        using var message = CreateManagementRequest(HttpMethod.Post, $"instances/{validId}/stop");
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        Agent37LifecycleAck ack = await DeserializeRequiredAsync<Agent37LifecycleAck>(response, ct).ConfigureAwait(false);
        ValidateResponseInstanceId(ack.Id, validId, response.StatusCode, "POST /v1/instances/{id}/stop");
        return ack;
    }

    /// <summary>
    /// Restarts an instance via <c>POST /v1/instances/{id}/restart</c>.
    /// </summary>
    public async Task<Agent37LifecycleAck> RestartInstanceAsync(SandboxExternalId id, CancellationToken ct = default)
    {
        string validId = Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        using var message = CreateManagementRequest(HttpMethod.Post, $"instances/{validId}/restart");
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        Agent37LifecycleAck ack = await DeserializeRequiredAsync<Agent37LifecycleAck>(response, ct).ConfigureAwait(false);
        ValidateResponseInstanceId(ack.Id, validId, response.StatusCode, "POST /v1/instances/{id}/restart");
        return ack;
    }

    /// <summary>
    /// Updates mutable instance properties via <c>PATCH /v1/instances/{id}</c>.
    /// Enforces Noe's security and managed sleep policy (T19-M4): <c>auto_sleep</c> cannot be disabled,
    /// <c>idle_timeout_seconds</c> cannot be lowered below <see cref="SandboxDefaults.NativeIdleTimeoutSeconds"/>,
    /// <c>auto_wake</c> cannot be set true, <c>auto_delete_seconds</c> cannot be set,
    /// and <c>env</c> entries in PATCH may ONLY be <c>null</c> (to unset keys; never deliver secrets via PATCH env).
    /// </summary>
    public async Task<Agent37Instance> PatchInstanceAsync(
        SandboxExternalId id,
        Agent37PatchInstanceRequest patch,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(patch);
        string validId = Agent37IdValidator.ValidateInstanceId(id, nameof(id));

        if (patch.AutoSleep == false)
            throw new ArgumentException("auto_sleep cannot be disabled via PATCH; managed sandboxes must keep auto_sleep enabled.", nameof(patch));

        if (patch.IdleTimeoutSeconds is { } idleTimeout && idleTimeout < SandboxDefaults.NativeIdleTimeoutSeconds)
        {
            throw new ArgumentOutOfRangeException(
                nameof(patch),
                idleTimeout,
                $"idle_timeout_seconds ({idleTimeout}) cannot be lowered below {SandboxDefaults.NativeIdleTimeoutSeconds} seconds via PATCH.");
        }

        if (patch.AutoWake == true)
            throw new ArgumentException("auto_wake must remain false on Noe sandboxes.", nameof(patch));

        if (patch.AutoDeleteSeconds is not null)
            throw new ArgumentException("auto_delete_seconds cannot be enabled via PATCH.", nameof(patch));

        if (patch.Env is not null)
        {
            foreach ((string key, string? value) in patch.Env)
            {
                Agent37IdValidator.ValidateEnvVarName(key, nameof(patch));
                if (value is not null)
                {
                    throw new ArgumentException(
                        $"Setting non-null env value for '{key}' via PATCH /v1/instances/{{id}} is prohibited; PATCH env may only unset keys with null.",
                        nameof(patch));
                }
            }
        }

        string json = JsonSerializer.Serialize(patch, Agent37Json.Options);
        using var message = CreateManagementRequest(HttpMethod.Patch, $"instances/{validId}");
        message.Content = new StringContent(json, Encoding.UTF8, "application/json");

        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        Agent37Instance instance = await DeserializeRequiredAsync<Agent37Instance>(response, ct).ConfigureAwait(false);
        ValidateResponseInstanceId(instance.Id, validId, response.StatusCode, "PATCH /v1/instances/{id}");
        return instance;
    }

    /// <summary>
    /// Unsets <c>NOE_BOOTSTRAP_TOKEN</c> via <c>PATCH /v1/instances/{id}</c> with <c>{"env":{"NOE_BOOTSTRAP_TOKEN":null}}</c>
    /// after first redemption so future restarts or <c>memory_not_restored</c> wakes never re-inject the enrollment token (F03 §2 Finding #5).
    /// </summary>
    public Task<Agent37Instance> UnsetBootstrapEnvAsync(SandboxExternalId id, CancellationToken ct = default)
    {
        var patch = new Agent37PatchInstanceRequest(
            Env: new Dictionary<string, string?>(StringComparer.Ordinal)
            {
                [BootstrapTokenEnvKey] = null
            });
        return PatchInstanceAsync(id, patch, ct);
    }

    /// <summary>
    /// Deletes an instance via <c>DELETE /v1/instances/{id}</c>.
    /// Treats <c>404 not_found</c> as idempotent deletion success (F03 §4.4).
    /// Fails closed with <see cref="Agent37ApiException"/> (<see cref="Agent37ErrorCode.ProtocolError"/> or
    /// <see cref="Agent37ErrorCode.UncertainOutcome"/>) if the response ID mismatches or <c>deleted</c> is missing or <c>false</c> (T19-H11).
    /// Callers using <see cref="Agent37SandboxProvider.DeleteAsync"/> must supply a verified <see cref="DeletionReceiptId"/>.
    /// </summary>
    public async Task<Agent37DeleteResult> DeleteInstanceAsync(SandboxExternalId id, CancellationToken ct = default)
    {
        string validId = Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        using var message = CreateManagementRequest(HttpMethod.Delete, $"instances/{validId}");
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (response.StatusCode == HttpStatusCode.NotFound)
            return new Agent37DeleteResult(validId, Deleted: true, WasAlreadyDeleted: true);

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        string body = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        Agent37DeleteAck ack = ParseStrictDeleteAck(body, validId, response.StatusCode);
        return new Agent37DeleteResult(ack.Id, Deleted: true, WasAlreadyDeleted: false);
    }

    /// <summary>
    /// Creates a snapshot template via <c>POST /v1/instances/{id}/snapshot</c> (<c>201 Created</c>).
    /// </summary>
    public async Task<Agent37Template> CreateSnapshotAsync(
        SandboxExternalId id,
        Agent37SnapshotRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        string validId = Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        Agent37IdValidator.ValidateResourceId(request.Name, nameof(request));

        if (!string.Equals(request.Mode, "filesystem", StringComparison.Ordinal) &&
            !string.Equals(request.Mode, "full", StringComparison.Ordinal))
        {
            throw new ArgumentException("Snapshot mode must be 'filesystem' or 'full'.", nameof(request));
        }

        string json = JsonSerializer.Serialize(request, Agent37Json.Options);
        using var message = CreateManagementRequest(HttpMethod.Post, $"instances/{validId}/snapshot");
        message.Content = new StringContent(json, Encoding.UTF8, "application/json");

        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);
        if (response.StatusCode is not (HttpStatusCode.Created or HttpStatusCode.OK))
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        return await DeserializeRequiredAsync<Agent37Template>(response, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Retrieves template details and revisions (including <c>snapshot_id</c> and <c>size_bytes</c>) via <c>GET /v1/templates/{name}</c>.
    /// </summary>
    public async Task<Agent37Template?> GetTemplateAsync(string templateName, CancellationToken ct = default)
    {
        string validName = Agent37IdValidator.ValidateResourceId(templateName, nameof(templateName));
        using var message = CreateManagementRequest(HttpMethod.Get, $"templates/{validName}");
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (response.StatusCode == HttpStatusCode.NotFound)
            return null;

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        return await DeserializeRequiredAsync<Agent37Template>(response, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Initiates a cloud template build via <c>POST /v1/template-builds</c> (<c>201 Created</c> with presigned <c>upload_url</c>).
    /// </summary>
    public async Task<Agent37TemplateBuildCreated> CreateTemplateBuildAsync(
        Agent37CreateTemplateBuildRequest request,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(request);
        Agent37IdValidator.ValidateResourceId(request.Name, nameof(request));
        Agent37IdValidator.ValidateGuestPort(request.DefaultPort, nameof(request));
        ArgumentOutOfRangeException.ThrowIfNegativeOrZero(request.SizeBytes);

        string json = JsonSerializer.Serialize(request, Agent37Json.Options);
        using var message = CreateManagementRequest(HttpMethod.Post, "template-builds");
        message.Content = new StringContent(json, Encoding.UTF8, "application/json");

        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);
        if (response.StatusCode is not (HttpStatusCode.Created or HttpStatusCode.OK))
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        return await DeserializeRequiredAsync<Agent37TemplateBuildCreated>(response, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Uploads a gzipped tar build context to a presigned <c>upload_url</c> via <c>PUT</c>.
    /// Enforces F03 §4.6: HTTPS only, <c>ExpectContinue = false</c>, NO <c>Authorization</c> or <c>X-Agent37-Key</c> headers, and no redirects.
    /// </summary>
    public async Task UploadTemplateBuildContextAsync(
        Uri uploadUrl,
        Stream contextTarGz,
        long? contentLength = null,
        CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(uploadUrl);
        ArgumentNullException.ThrowIfNull(contextTarGz);

        if (!uploadUrl.IsAbsoluteUri || !string.Equals(uploadUrl.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("Presigned template build upload URL must be an absolute HTTPS URI.", nameof(uploadUrl));

        if (_uploadHttpClient.DefaultRequestHeaders.Authorization is not null ||
            _uploadHttpClient.DefaultRequestHeaders.Contains("X-Agent37-Key"))
        {
            throw new InvalidOperationException(
                "Upload HttpClient must not carry default Authorization or X-Agent37-Key headers for presigned uploads.");
        }

        using var message = new HttpRequestMessage(HttpMethod.Put, uploadUrl);
        message.Headers.ExpectContinue = false;
        var streamContent = new StreamContent(contextTarGz);
        streamContent.Headers.ContentType = new MediaTypeHeaderValue("application/gzip");
        if (contentLength is { } len)
            streamContent.Headers.ContentLength = len;
        message.Content = streamContent;

        using var response = await _uploadHttpClient.SendAsync(message, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (Agent37ErrorMapper.IsRedirectStatus(response.StatusCode) || !response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);
    }

    /// <summary>
    /// Starts an uploaded template build via <c>POST /v1/template-builds/{id}/start</c>.
    /// </summary>
    public async Task<Agent37TemplateBuildStartAck> StartTemplateBuildAsync(
        string buildId,
        Agent37StartTemplateBuildRequest? request = null,
        CancellationToken ct = default)
    {
        string validBuildId = Agent37IdValidator.ValidateResourceId(buildId, nameof(buildId));
        string json = request is null ? "{}" : JsonSerializer.Serialize(request, Agent37Json.Options);

        using var message = CreateManagementRequest(HttpMethod.Post, $"template-builds/{validBuildId}/start");
        message.Content = new StringContent(json, Encoding.UTF8, "application/json");

        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);
        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        return await DeserializeRequiredAsync<Agent37TemplateBuildStartAck>(response, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Polls template build status via <c>GET /v1/template-builds/{id}</c>.
    /// Note: failed builds return HTTP <c>200</c> with <c>status == "failed"</c> and populated <c>Error</c>.
    /// </summary>
    public async Task<Agent37TemplateBuildStatus> GetTemplateBuildAsync(string buildId, CancellationToken ct = default)
    {
        string validBuildId = Agent37IdValidator.ValidateResourceId(buildId, nameof(buildId));
        using var message = CreateManagementRequest(HttpMethod.Get, $"template-builds/{validBuildId}");
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        return await DeserializeRequiredAsync<Agent37TemplateBuildStatus>(response, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Polls template build logs and status via <c>GET /v1/template-builds/{id}/logs?offset={offset}</c>.
    /// </summary>
    public async Task<Agent37TemplateBuildStatus> GetTemplateBuildLogsAsync(
        string buildId,
        long offset = 0,
        CancellationToken ct = default)
    {
        string validBuildId = Agent37IdValidator.ValidateResourceId(buildId, nameof(buildId));
        ArgumentOutOfRangeException.ThrowIfNegative(offset);

        string path = string.Create(CultureInfo.InvariantCulture, $"template-builds/{validBuildId}/logs?offset={offset}");
        using var message = CreateManagementRequest(HttpMethod.Get, path);
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        return await DeserializeRequiredAsync<Agent37TemplateBuildStatus>(response, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Fetches non-waking instance resource metrics via <c>GET /v1/instances/{id}/metrics?hours={hours}</c> (1..336 h).
    /// </summary>
    public async Task<Agent37MetricsResponse> GetMetricsAsync(
        SandboxExternalId id,
        int hours = 24,
        CancellationToken ct = default)
    {
        string validId = Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        if (hours is < 1 or > 336)
            throw new ArgumentOutOfRangeException(nameof(hours), hours, "Metrics window must be between 1 and 336 hours.");

        string path = string.Create(CultureInfo.InvariantCulture, $"instances/{validId}/metrics?hours={hours}");
        using var message = CreateManagementRequest(HttpMethod.Get, path);
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        return await DeserializeRequiredAsync<Agent37MetricsResponse>(response, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Fetches workspace spend rollup via <c>GET /v1/usage?from=YYYY-MM-DD&amp;to=YYYY-MM-DD</c>.
    /// </summary>
    public async Task<Agent37WorkspaceUsage> GetWorkspaceUsageAsync(
        string fromDate,
        string toDate,
        SandboxExternalId? instanceId = null,
        CancellationToken ct = default)
    {
        string validFrom = Agent37IdValidator.ValidateIsoDate(fromDate, nameof(fromDate));
        string validTo = Agent37IdValidator.ValidateIsoDate(toDate, nameof(toDate));

        string path = $"usage?from={validFrom}&to={validTo}";
        if (instanceId is { } extId)
        {
            string validInstance = Agent37IdValidator.ValidateInstanceId(extId, nameof(instanceId));
            path += $"&instance_id={validInstance}";
        }

        using var message = CreateManagementRequest(HttpMethod.Get, path);
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        return await DeserializeRequiredAsync<Agent37WorkspaceUsage>(response, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Fetches per-instance managed spend rollup via <c>GET /v1/instances/{id}/usage?month=YYYY-MM</c>.
    /// </summary>
    public async Task<Agent37InstanceUsage> GetInstanceUsageAsync(
        SandboxExternalId id,
        string month,
        CancellationToken ct = default)
    {
        string validId = Agent37IdValidator.ValidateInstanceId(id, nameof(id));
        string validMonth = Agent37IdValidator.ValidateIsoMonth(month, nameof(month));

        using var message = CreateManagementRequest(HttpMethod.Get, $"instances/{validId}/usage?month={validMonth}");
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        return await DeserializeRequiredAsync<Agent37InstanceUsage>(response, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Fetches workspace wallet balance, RAM tier ceiling, and auto-top-up settings via <c>GET /v1/billing</c>.
    /// </summary>
    public async Task<Agent37BillingStatus> GetBillingAsync(CancellationToken ct = default)
    {
        using var message = CreateManagementRequest(HttpMethod.Get, "billing");
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        return await DeserializeRequiredAsync<Agent37BillingStatus>(response, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Registers a Standard Webhooks endpoint via <c>POST /v1/webhooks</c> (HTTPS public URL required).
    /// </summary>
    public async Task<Agent37WebhookRegistration> RegisterWebhookAsync(Uri webhookUrl, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(webhookUrl);
        if (!webhookUrl.IsAbsoluteUri || !string.Equals(webhookUrl.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            throw new ArgumentException("Webhook URL must be an absolute HTTPS URI.", nameof(webhookUrl));

        string json = JsonSerializer.Serialize(new Agent37RegisterWebhookRequest(webhookUrl.ToString()), Agent37Json.Options);
        using var message = CreateManagementRequest(HttpMethod.Post, "webhooks");
        message.Content = new StringContent(json, Encoding.UTF8, "application/json");

        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);
        if (response.StatusCode is not (HttpStatusCode.Created or HttpStatusCode.OK))
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        return await DeserializeRequiredAsync<Agent37WebhookRegistration>(response, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Lists registered workspace webhooks via <c>GET /v1/webhooks</c>.
    /// </summary>
    public async Task<IReadOnlyList<Agent37WebhookRegistration>> ListWebhooksAsync(CancellationToken ct = default)
    {
        using var message = CreateManagementRequest(HttpMethod.Get, "webhooks");
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);

        string body = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        return ParseWebhookList(body);
    }

    /// <summary>
    /// Deletes a workspace webhook via <c>DELETE /v1/webhooks/{id}</c> (idempotent on <c>404</c>).
    /// </summary>
    public async Task DeleteWebhookAsync(string webhookId, CancellationToken ct = default)
    {
        string validId = Agent37IdValidator.ValidateResourceId(webhookId, nameof(webhookId));
        using var message = CreateManagementRequest(HttpMethod.Delete, $"webhooks/{validId}");
        using var response = await SendManagementAsync(message, ct).ConfigureAwait(false);

        if (response.StatusCode == HttpStatusCode.NotFound)
            return;

        if (!response.IsSuccessStatusCode)
            throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);
    }

    private HttpRequestMessage CreateManagementRequest(HttpMethod method, string relativePath)
    {
        string apiKey = _options.RequireApiKey();
        var uri = new Uri(_options.GetManagementBaseUri(), relativePath);
        var request = new HttpRequestMessage(method, uri);
        request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", apiKey);
        return request;
    }

    private async Task<HttpResponseMessage> SendManagementAsync(HttpRequestMessage request, CancellationToken ct)
    {
        var response = await _httpClient.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false);
        if (Agent37ErrorMapper.IsRedirectStatus(response.StatusCode))
        {
            using (response)
            {
                throw await Agent37ErrorMapper.CreateExceptionAsync(response, Agent37ErrorPlane.Management, ct, _timeProvider).ConfigureAwait(false);
            }
        }

        return response;
    }

    private static void ValidateCreateRequest(Agent37CreateInstanceRequest request)
    {
        if (request.AutoWake)
            throw new ArgumentException("auto_wake must be false on user-work sandboxes.", nameof(request));

        if (request.AutoDeleteSeconds is not null)
            throw new ArgumentException("auto_delete_seconds must be null; provider auto-delete is disabled.", nameof(request));

        if (!request.AutoSleep)
            throw new ArgumentException("auto_sleep must be true on user-work sandboxes.", nameof(request));

        if (request.IdleTimeoutSeconds < SandboxDefaults.NativeIdleTimeoutSeconds)
        {
            throw new ArgumentOutOfRangeException(
                nameof(request),
                request.IdleTimeoutSeconds,
                $"idle_timeout_seconds ({request.IdleTimeoutSeconds}) must be at least {SandboxDefaults.NativeIdleTimeoutSeconds} seconds on managed Agent 37 sandboxes.");
        }

        if (request.Resources is null || request.Resources.Cpu <= 0 || request.Resources.Memory <= 0 || request.Resources.Disk <= 0)
            throw new ArgumentException("Resources (cpu, memory, disk) must all be positive.", nameof(request));

        if (request.Type is "vm" or "performance" && request.Resources.Disk > SandboxDefaults.VmMaxDiskGb)
        {
            throw new ArgumentOutOfRangeException(
                nameof(request),
                request.Resources.Disk,
                $"Disk size ({request.Resources.Disk} GB) exceeds the maximum of {SandboxDefaults.VmMaxDiskGb} GB for '{request.Type}' instances.");
        }

        if (request.Env is not null)
        {
            foreach (string key in request.Env.Keys)
                Agent37IdValidator.ValidateEnvVarName(key, nameof(request));
        }
    }

    private static void ValidateResponseInstanceId(
        string? actualId,
        string expectedId,
        HttpStatusCode statusCode,
        string operation)
    {
        if (string.IsNullOrWhiteSpace(actualId) || !Agent37IdValidator.IsValidInstanceId(actualId))
        {
            throw Agent37ErrorMapper.CreateProtocolException(
                statusCode,
                Agent37ErrorCode.ProtocolError,
                rawCode: "invalid_instance_id",
                message: $"Agent 37 {operation} returned an invalid or missing instance id '{actualId ?? "<null>"}' (expected '{expectedId}').",
                detail: $"expected={expectedId},actual={actualId ?? "<null>"}");
        }

        if (!string.Equals(actualId, expectedId, StringComparison.Ordinal))
        {
            throw Agent37ErrorMapper.CreateProtocolException(
                statusCode,
                Agent37ErrorCode.ProtocolError,
                rawCode: "instance_id_mismatch",
                message: $"Agent 37 {operation} returned mismatched instance id '{actualId}' (expected '{expectedId}').",
                detail: $"expected={expectedId},actual={actualId}");
        }
    }

    private static Agent37DeleteAck ParseStrictDeleteAck(string body, string expectedId, HttpStatusCode statusCode)
    {
        if (string.IsNullOrWhiteSpace(body))
        {
            throw Agent37ErrorMapper.CreateProtocolException(
                statusCode,
                Agent37ErrorCode.ProtocolError,
                rawCode: "empty_delete_ack",
                message: $"Agent 37 DELETE /v1/instances/{expectedId} returned an empty response body.");
        }

        try
        {
            using var document = JsonDocument.Parse(body);
            JsonElement root = document.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
            {
                throw Agent37ErrorMapper.CreateProtocolException(
                    statusCode,
                    Agent37ErrorCode.ProtocolError,
                    rawCode: "malformed_delete_ack",
                    message: $"Agent 37 DELETE /v1/instances/{expectedId} returned a non-object JSON payload.");
            }

            string? actualId = root.TryGetProperty("id", out JsonElement idEl) && idEl.ValueKind == JsonValueKind.String
                ? idEl.GetString()
                : null;
            ValidateResponseInstanceId(actualId, expectedId, statusCode, "DELETE /v1/instances/{id}");

            if (!root.TryGetProperty("deleted", out JsonElement deletedEl) ||
                (deletedEl.ValueKind != JsonValueKind.True && deletedEl.ValueKind != JsonValueKind.False))
            {
                throw Agent37ErrorMapper.CreateProtocolException(
                    statusCode,
                    Agent37ErrorCode.ProtocolError,
                    rawCode: "missing_deleted_flag",
                    message: $"Agent 37 DELETE /v1/instances/{expectedId} response omitted the required boolean 'deleted' confirmation flag.");
            }

            if (deletedEl.ValueKind != JsonValueKind.True)
            {
                throw Agent37ErrorMapper.CreateProtocolException(
                    statusCode,
                    Agent37ErrorCode.UncertainOutcome,
                    rawCode: "delete_not_confirmed",
                    message: $"Agent 37 DELETE /v1/instances/{expectedId} returned deleted=false; deletion is unconfirmed and must not be reported deleted.",
                    detail: $"id={actualId},deleted=false");
            }

            return new Agent37DeleteAck(actualId!, Deleted: true);
        }
        catch (JsonException ex)
        {
            throw new Agent37ApiException(
                new Agent37Error(
                    StatusCode: statusCode,
                    Code: Agent37ErrorCode.ProtocolError,
                    RawCode: "invalid_delete_json",
                    Message: $"Agent 37 DELETE /v1/instances/{expectedId} returned invalid JSON.",
                    Plane: Agent37ErrorPlane.Management,
                    IsFlatEnvelope: false,
                    IsRetryable: false,
                    RequiresNeedsYou: false,
                    InstanceLeftSleepingWithoutMemory: false),
                ex);
        }
    }

    private static async Task<T> DeserializeRequiredAsync<T>(HttpResponseMessage response, CancellationToken ct)
    {
        string body = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
        T? value = JsonSerializer.Deserialize<T>(body, Agent37Json.Options);
        return value ?? throw new JsonException($"Agent 37 Management API returned an empty or null {typeof(T).Name} payload.");
    }

    private static List<Agent37Instance> ParseInstanceList(string body)
    {
        using var document = JsonDocument.Parse(body);
        JsonElement root = document.RootElement;

        if (root.ValueKind == JsonValueKind.Array)
            return JsonSerializer.Deserialize<List<Agent37Instance>>(body, Agent37Json.Options) ?? [];

        if (root.ValueKind == JsonValueKind.Object)
        {
            if (root.TryGetProperty("instances", out JsonElement instancesEl) && instancesEl.ValueKind == JsonValueKind.Array)
                return instancesEl.Deserialize<List<Agent37Instance>>(Agent37Json.Options) ?? [];

            if (root.TryGetProperty("data", out JsonElement dataEl) && dataEl.ValueKind == JsonValueKind.Array)
                return dataEl.Deserialize<List<Agent37Instance>>(Agent37Json.Options) ?? [];
        }

        throw new JsonException("Unexpected JSON structure for GET /v1/instances response.");
    }

    private static List<Agent37WebhookRegistration> ParseWebhookList(string body)
    {
        using var document = JsonDocument.Parse(body);
        JsonElement root = document.RootElement;

        if (root.ValueKind == JsonValueKind.Array)
            return JsonSerializer.Deserialize<List<Agent37WebhookRegistration>>(body, Agent37Json.Options) ?? [];

        if (root.ValueKind == JsonValueKind.Object)
        {
            if (root.TryGetProperty("webhooks", out JsonElement webhooksEl) && webhooksEl.ValueKind == JsonValueKind.Array)
                return webhooksEl.Deserialize<List<Agent37WebhookRegistration>>(Agent37Json.Options) ?? [];

            if (root.TryGetProperty("data", out JsonElement dataEl) && dataEl.ValueKind == JsonValueKind.Array)
                return dataEl.Deserialize<List<Agent37WebhookRegistration>>(Agent37Json.Options) ?? [];
        }

        throw new JsonException("Unexpected JSON structure for GET /v1/webhooks response.");
    }
}
