using Noe.Contracts.Sandboxes;
using Noe.Primitives;

namespace Noe.Sandboxes.Agent37;

/// <summary>
/// Runtime configuration for Agent 37 management and guest HTTP clients (§10.1, F03 §4.1).
/// </summary>
public sealed class Agent37ClientOptions
{
    public const string DefaultSandboxEdgeBase = "https://sandbox.agent37.app";
    public const string DefaultGuestHostSuffix = "agent37.app";
    public const string DefaultNetworkMode = "allow-all";

    /// <summary>
    /// Core Agent 37 provider options (API base, guest port, native auto-sleep/auto-wake/auto-delete invariants).
    /// </summary>
    public Agent37ProviderOptions Provider { get; set; } = new();

    /// <summary>
    /// Base URL for Agent 37 sandbox edge endpoints (<c>/v1/instances/{id}/exec</c> and <c>/logs</c>).
    /// </summary>
    public string SandboxEdgeBase { get; set; } = DefaultSandboxEdgeBase;

    /// <summary>
    /// Host suffix for guest instance endpoints (<c>https://{id}-{port}.{GuestHostSuffix}</c>).
    /// </summary>
    public string GuestHostSuffix { get; set; } = DefaultGuestHostSuffix;

    /// <summary>
    /// Dynamic workspace API key getter invoked per request so key rotation works without restarting clients.
    /// </summary>
    public Func<string>? ApiKeyProvider { get; set; }

    /// <summary>
    /// Optional per-sandbox <c>X-Noe-Token</c> getter used for authenticated guest app routes (<c>/_noe/*</c>).
    /// </summary>
    public Func<SandboxExternalId, string?>? GuestTokenProvider { get; set; }

    /// <summary>
    /// Optional default template identifier used on <see cref="Agent37SandboxProvider.CreateAsync"/>
    /// when <see cref="SandboxCreateRequest.FromSnapshotId"/> is null.
    /// </summary>
    public string? DefaultTemplate { get; set; }

    /// <summary>
    /// Optional network policy sent on instance create (defaults to <c>allow-all</c>).
    /// </summary>
    public string? DefaultNetwork { get; set; } = DefaultNetworkMode;

    /// <summary>
    /// When true (default), <see cref="Agent37SandboxProvider.StartAsync"/> follows a <c>200 running</c> wake
    /// with <c>GET /v1/instances/{id}</c> to surface <c>status_reason.code == "memory_not_restored"</c>.
    /// </summary>
    public bool InspectInstanceAfterStart { get; set; } = true;

    /// <summary>
    /// Standard Webhooks timestamp tolerance window (default 300 seconds / 5 minutes, F03 §4.7).
    /// </summary>
    public TimeSpan WebhookReplayWindow { get; set; } = TimeSpan.FromSeconds(300);

    public string RequireApiKey()
    {
        string? key = ApiKeyProvider?.Invoke();
        if (string.IsNullOrWhiteSpace(key))
            throw new InvalidOperationException("Agent 37 API key provider is not configured or returned an empty key.");

        return key;
    }

    public NoeResult<Agent37ClientOptions> Validate()
    {
        if (Provider is null)
            return NoeResult<Agent37ClientOptions>.Failure(NoeErrorCode.ValidationFailed, "Provider options are required.");

        var providerValidation = Provider.Validate();
        if (!providerValidation.IsSuccess)
            return NoeResult<Agent37ClientOptions>.Failure(providerValidation.Error);

        if (!Uri.TryCreate(SandboxEdgeBase, UriKind.Absolute, out Uri? edgeUri) ||
            !string.Equals(edgeUri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
        {
            return NoeResult<Agent37ClientOptions>.Failure(
                NoeErrorCode.ValidationFailed, "Agent 37 SandboxEdgeBase must be an absolute HTTPS URI.");
        }

        try
        {
            Agent37IdValidator.ValidateHostSuffix(GuestHostSuffix, nameof(GuestHostSuffix));
        }
        catch (ArgumentException ex)
        {
            return NoeResult<Agent37ClientOptions>.Failure(NoeErrorCode.ValidationFailed, ex.Message);
        }

        if (ApiKeyProvider is null)
        {
            return NoeResult<Agent37ClientOptions>.Failure(
                NoeErrorCode.ValidationFailed, "Agent 37 ApiKeyProvider delegate is required.");
        }

        if (WebhookReplayWindow <= TimeSpan.Zero)
        {
            return NoeResult<Agent37ClientOptions>.Failure(
                NoeErrorCode.ValidationFailed, "WebhookReplayWindow must be positive.");
        }

        return NoeResult<Agent37ClientOptions>.Success(this);
    }

    internal Uri GetManagementBaseUri()
    {
        string trimmed = Provider.ApiBase.TrimEnd('/') + "/";
        return new Uri(trimmed, UriKind.Absolute);
    }

    internal Uri GetSandboxEdgeBaseUri()
    {
        string trimmed = SandboxEdgeBase.TrimEnd('/') + "/";
        return new Uri(trimmed, UriKind.Absolute);
    }
}
