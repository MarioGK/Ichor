using System.Net.Http.Headers;
using System.Text.Json;
using Noe.Provider.OpenCode.Probe;

namespace Noe.Provider.OpenCode;

/// <summary>
/// Shared HTTP JSON request/response plumbing for OpenCode v1 and v2 direct REST clients.
/// </summary>
internal abstract class OpenCodeJsonHttpClientBase
{
    protected readonly HttpClient _httpClient;
    protected readonly Uri _baseUri;
    protected readonly AuthenticationHeaderValue? _authorization;
    protected readonly OpenCodeJsonContent _json = new();
    protected readonly TimeSpan _requestTimeout;
    protected readonly TimeProvider _timeProvider;

    protected OpenCodeJsonHttpClientBase(
        HttpClient httpClient,
        Uri baseUri,
        string? serverPassword,
        TimeSpan requestTimeout,
        TimeProvider timeProvider)
    {
        _httpClient = httpClient;
        _baseUri = baseUri;
        _authorization = string.IsNullOrEmpty(serverPassword)
            ? null
            : OpenCodeVersionProbe.CreateBasicAuthHeader(serverPassword);
        _requestTimeout = requestTimeout > TimeSpan.Zero ? requestTimeout : TimeSpan.FromSeconds(30);
        _timeProvider = timeProvider;
    }

    protected abstract string ApiVersionLabel { get; }

    protected async Task<JsonDocument?> SendJsonAsync(
        HttpMethod method,
        Uri uri,
        object? payload,
        string operation,
        bool allowEmpty,
        CancellationToken ct,
        int maxResponseBytes = OpenCodeHttpHelpers.MaxControlBodyBytes)
    {
        using var body = payload is null ? null : _json.Serialize(payload);
        using var request = new HttpRequestMessage(method, uri) { Content = body?.CreateContent() };
        OpenCodeHttpHelpers.ApplyStandardHeaders(request, _authorization);

        using var timeoutCts = new CancellationTokenSource(_requestTimeout, _timeProvider);
        using var linkedCts = CancellationTokenSource.CreateLinkedTokenSource(ct, timeoutCts.Token);

        try
        {
            using var response = await _httpClient
                .SendAsync(request, HttpCompletionOption.ResponseHeadersRead, linkedCts.Token)
                .ConfigureAwait(false);

            return await OpenCodeHttpHelpers.ReadValidatedJsonAsync(
                    response,
                    operation,
                    allowEmpty,
                    linkedCts.Token,
                    maxResponseBytes)
                .ConfigureAwait(false);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested && timeoutCts.IsCancellationRequested)
        {
            throw new TimeoutException(
                $"OpenCode {ApiVersionLabel} operation '{operation}' timed out after {_requestTimeout.TotalSeconds:F1}s.");
        }
    }
}
