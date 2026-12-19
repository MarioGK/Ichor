namespace Noe.Contracts.Ui;

/// <summary>
/// Voice input resolution tiers in strict user-defined priority order:
/// 1. Active model accepts audio natively;
/// 2. Browser Web Speech API transcription fallback;
/// 3. HomeLab STT proxy (OpenAI-compatible /v1/audio/transcriptions).
/// </summary>
public enum VoiceInputTier
{
    ModelAudio = 1,
    BrowserStt = 2,
    HomeLabSttProxy = 3,
    Unavailable = 0
}

public sealed record VoiceCapabilitiesDto(
    bool ModelSupportsAudio,
    string? ActiveProviderId,
    string? ActiveModelId,
    bool HomeLabProxyConfigured,
    string? HomeLabProxyModel,
    long MaxAudioBytes,
    IReadOnlyList<string> SupportedMediaTypes,
    VoiceInputTier RecommendedTier);

public sealed record VoiceSnippetDto(
    string SnippetId,
    string FileName,
    string MediaType,
    long SizeBytes,
    double? DurationSeconds,
    string PlaybackUrl,
    DateTimeOffset CreatedAt);

public sealed record VoiceTranscribeResultDto(
    string Text,
    string? DetectedLanguage,
    string Source,
    long ElapsedMs);

public sealed record VoiceProxyStatusDto(
    bool Configured,
    bool Healthy,
    string? EndpointDisplay,
    string? Model,
    long? LatencyMs,
    string? Error);
