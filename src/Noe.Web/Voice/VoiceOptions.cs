using System.Text.Json.Serialization;

namespace Noe.Web.Voice;

public sealed class VoiceOptions
{
    public const int MaximumBytes = 25 * 1024 * 1024;
    public string? BaseUrl { get; init; } = Environment.GetEnvironmentVariable("NOE_STT_PROXY_URL")?.Trim();
    [JsonIgnore]
    public string? Token { get; init; } = Environment.GetEnvironmentVariable("NOE_STT_PROXY_TOKEN")?.Trim();
    public string Model { get; init; } = Environment.GetEnvironmentVariable("NOE_STT_PROXY_MODEL")?.Trim() is { Length: > 0 } model
        ? model : "whisper-large-v3-turbo";
    public long MaxAudioBytes
    {
        get;
        init => field = value is > 0 and <= MaximumBytes ? value : throw new ArgumentOutOfRangeException(nameof(value));
    } = MaximumBytes;
    public TimeSpan RequestTimeout { get; init; } = TimeSpan.FromSeconds(60);

    public bool Configured => Uri.TryCreate(BaseUrl, UriKind.Absolute, out var url)
        && url.Scheme is "https" or "http" && url.UserInfo.Length + url.Query.Length + url.Fragment.Length == 0
        && !string.IsNullOrWhiteSpace(Token) && !Token.Any(char.IsControl) && !string.IsNullOrWhiteSpace(Model)
        && !Model.Contains(Token, StringComparison.Ordinal);
}
