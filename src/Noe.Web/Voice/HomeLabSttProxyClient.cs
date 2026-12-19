using System.Diagnostics;
using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json;
using Noe.Contracts.Ui;

namespace Noe.Web.Voice;

public sealed class VoiceProxyException(int statusCode, string code, int? retryAfterSeconds = null) : Exception(code)
{
    public int StatusCode { get; } = statusCode;
    public int? RetryAfterSeconds { get; } = retryAfterSeconds;
}

public sealed class HomeLabSttProxyClient(HttpClient http, VoiceOptions options)
{
    private sealed record Transcript(string? Text, string? Language);

    public async Task<VoiceTranscribeResultDto> TranscribeAsync(Stream audio, string fileName, string mediaType,
        string? languageHint, CancellationToken ct = default)
    {
        if (!options.Configured) throw new VoiceProxyException(503, "proxy_unconfigured");
        var language = languageHint?.Trim();
        if (language is { Length: > 0 } && (language.Length > 35 || !language.All(c => char.IsAsciiLetterOrDigit(c) || c == '-')))
            throw new InvalidDataException("Invalid language hint.");
        var clip = await VoiceSnippetStore.ReadAudioAsync(audio, fileName, mediaType, options.MaxAudioBytes, ct);
        using var request = new HttpRequestMessage(HttpMethod.Post, options.BaseUrl!.TrimEnd('/') + "/audio/transcriptions");
        using var form = new MultipartFormDataContent();
        var file = new ReadOnlyMemoryContent(clip.Bytes);
        file.Headers.ContentType = new MediaTypeHeaderValue(clip.Type);
        form.Add(file, "file", "voice" + clip.Extension);
        form.Add(new StringContent(options.Model), "model");
        if (!string.IsNullOrEmpty(language)) form.Add(new StringContent(language), "language");
        request.Content = form;
        var timer = Stopwatch.StartNew();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(options.RequestTimeout);
        try
        {
            request.Headers.Authorization = new AuthenticationHeaderValue("Bearer", options.Token);
            using var response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            if (response.StatusCode == HttpStatusCode.TooManyRequests)
            {
                var retry = response.Headers.RetryAfter;
                var delay = retry?.Delta ?? (retry?.Date - DateTimeOffset.UtcNow);
                throw new VoiceProxyException(429, "proxy_rate_limited",
                    delay is null ? null : (int)Math.Clamp(Math.Ceiling(delay.Value.TotalSeconds), 0, int.MaxValue));
            }
            if (!response.IsSuccessStatusCode) throw new VoiceProxyException(502, "proxy_error");
            var result = await response.Content.ReadFromJsonAsync<Transcript>(timeout.Token);
            if (result?.Text is null) throw new VoiceProxyException(502, "invalid_proxy_response");
            string Redact(string value) => value.Replace(options.Token!, "[redacted]", StringComparison.Ordinal);
            return new(Redact(result.Text), result.Language is null ? null : Redact(result.Language), "homelab", timer.ElapsedMilliseconds);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { throw new VoiceProxyException(504, "proxy_timeout"); }
        catch (Exception e) when (e is HttpRequestException or IOException or JsonException or FormatException or InvalidOperationException)
        {
            throw new VoiceProxyException(502, "proxy_error");
        }
    }

    public async Task<VoiceProxyStatusDto> CheckHealthAsync(CancellationToken ct = default)
    {
        if (!options.Configured) return new(false, false, null, null, null, "proxy_unconfigured");
        var uri = new Uri(new Uri(options.BaseUrl!), "/health");
        var timer = Stopwatch.StartNew();
        VoiceProxyStatusDto Status(string? error) =>
            new(true, error is null, $"{uri.Scheme}://***:{uri.Port}", options.Model, timer.ElapsedMilliseconds, error);
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(options.RequestTimeout);
        try
        {
            using var response = await http.GetAsync(uri, HttpCompletionOption.ResponseHeadersRead, timeout.Token);
            return Status(response.IsSuccessStatusCode ? null : "proxy_unhealthy");
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested) { return Status("proxy_timeout"); }
        catch (Exception e) when (e is HttpRequestException or IOException or InvalidOperationException) { return Status("proxy_unreachable"); }
    }
}
