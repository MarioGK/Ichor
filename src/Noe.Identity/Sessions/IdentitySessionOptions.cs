using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Sessions;

/// <summary>Lifetimes and work factors for <see cref="IdentitySessionService"/>.</summary>
public sealed class IdentitySessionOptions
{
    /// <summary>Hard ceiling for invite lifetime (§8.2: <c>expires_at</c> ≤ 72 h).</summary>
    public static readonly TimeSpan MaxInviteTtl = TimeSpan.FromHours(72);

    /// <summary>Hard ceiling for desktop bootstrap codes (§18.8: 60 s).</summary>
    public static readonly TimeSpan MaxBootstrapCodeTtl = TimeSpan.FromSeconds(60);

    /// <summary>Sliding inactivity timeout. Each validated use renews it, never past <see cref="SessionAbsoluteLifetime"/>.</summary>
    public TimeSpan SessionIdleTimeout { get; set; } = TimeSpan.FromDays(14);

    /// <summary>Absolute lifetime measured from session creation.</summary>
    public TimeSpan SessionAbsoluteLifetime { get; set; } = TimeSpan.FromDays(30);

    /// <summary>Minimum gap between sliding renewals, which bounds store writes per active session.</summary>
    public TimeSpan SlidingRefreshInterval { get; set; } = TimeSpan.FromMinutes(1);

    /// <summary>How long a step-up stays valid for privileged actions (§7.7 and <see cref="Noe.Abstractions.Policy.IIdentitySessionService.StepUpAsync"/>: ten minutes).</summary>
    public TimeSpan StepUpWindow { get; set; } = TimeSpan.FromMinutes(10);

    /// <summary>Default desktop bootstrap code lifetime; at most <see cref="MaxBootstrapCodeTtl"/>.</summary>
    public TimeSpan BootstrapCodeTtl { get; set; } = MaxBootstrapCodeTtl;

    /// <summary>PBKDF2-SHA256 iterations for new verifiers (§8.2: 600k).</summary>
    public int PassphraseIterations { get; set; } = PassphraseVerifier.DefaultIterations;

    /// <summary>Minimum passphrase length in characters.</summary>
    public int MinPassphraseLength { get; set; } = 12;

    /// <summary>Reject a session presented with a different <c>User-Agent</c> digest than it was issued to.</summary>
    public bool BindUserAgent { get; set; } = true;

    /// <summary>
    /// Require the request's resolved mesh peer to equal the session's <see cref="DeviceSession.MeshPeerRef"/> (§8.2 optional
    /// hardening). A known mismatch is always rejected; with this on, an unresolvable peer is rejected too.
    /// </summary>
    public bool EnforceMeshPeerBinding { get; set; }

    internal void Validate()
    {
        static void Positive(TimeSpan value, string name)
        {
            if (value <= TimeSpan.Zero)
                throw new ArgumentOutOfRangeException(name, value, "Must be positive.");
        }

        Positive(SessionIdleTimeout, nameof(SessionIdleTimeout));
        Positive(SessionAbsoluteLifetime, nameof(SessionAbsoluteLifetime));
        Positive(StepUpWindow, nameof(StepUpWindow));
        Positive(BootstrapCodeTtl, nameof(BootstrapCodeTtl));
        if (SlidingRefreshInterval < TimeSpan.Zero)
            throw new ArgumentOutOfRangeException(nameof(SlidingRefreshInterval), SlidingRefreshInterval, "Must not be negative.");
        if (BootstrapCodeTtl > MaxBootstrapCodeTtl)
            throw new ArgumentOutOfRangeException(nameof(BootstrapCodeTtl), BootstrapCodeTtl, "Bootstrap codes live at most 60 seconds.");
        if (PassphraseIterations < PassphraseVerifier.MinimumIterations)
            throw new ArgumentOutOfRangeException(nameof(PassphraseIterations), PassphraseIterations, "Too few PBKDF2 iterations.");
        if (MinPassphraseLength is < 1 or > 256)
            throw new ArgumentOutOfRangeException(nameof(MinPassphraseLength), MinPassphraseLength, "Must be between 1 and 256.");
    }
}

/// <summary>A newly opened session and the bearer token for its cookie. Only the token's hash is stored.</summary>
/// <param name="Session">Session metadata.</param>
/// <param name="Token">Cookie value. Send it once in <c>Set-Cookie</c> (<c>HttpOnly; SameSite=Strict</c>, <c>Secure</c> over HTTPS) and drop it.</param>
/// <param name="AbsoluteExpiresAt">Hard session end; use it as the cookie expiry (sliding renewal happens server-side).</param>
/// <param name="WorkspaceId">Workspace the bootstrap code was minted for, if any.</param>
public sealed record IssuedDeviceSession(DeviceSession Session, string Token, DateTimeOffset AbsoluteExpiresAt, WorkspaceId? WorkspaceId = null)
{
    /// <summary>Never prints <see cref="Token"/>.</summary>
    public override string ToString() => $"{nameof(IssuedDeviceSession)} {{ SessionId = {Session.SessionId}, UserId = {Session.UserId} }}";
}

/// <summary>A one-use desktop bootstrap code (§18.8). Hand <see cref="Code"/> to the shell over local IPC only.</summary>
public sealed record IssuedBootstrapCode(string Code, UserId UserId, WorkspaceId? WorkspaceId, DateTimeOffset ExpiresAt)
{
    /// <summary>Never prints <see cref="Code"/>.</summary>
    public override string ToString() => $"{nameof(IssuedBootstrapCode)} {{ UserId = {UserId}, ExpiresAt = {ExpiresAt:O} }}";
}

/// <summary>
/// The token-bearing half of session management. <see cref="DeviceSession"/> carries no secret, so cookie issuance and
/// cookie authentication go through these members rather than the <see cref="Noe.Abstractions.Policy.IIdentitySessionService"/> contract.
/// </summary>
public interface IDeviceSessionTokenService
{
    /// <summary>Passphrase sign-in by user id. Every credential failure returns the same error.</summary>
    ValueTask<NoeResult<IssuedDeviceSession>> OpenSessionWithTokenAsync(
        UserId user, ReadOnlyMemory<char> passphrase, string deviceId, Sha256Digest userAgentDigest, PeerId? meshPeer, CancellationToken ct);

    /// <summary>Passphrase sign-in by handle. Unknown handles cost the same PBKDF2 work and return the same error as a wrong passphrase.</summary>
    ValueTask<NoeResult<IssuedDeviceSession>> OpenSessionByHandleWithTokenAsync(
        string handle, ReadOnlyMemory<char> passphrase, string deviceId, Sha256Digest userAgentDigest, PeerId? meshPeer, CancellationToken ct);

    /// <summary>Mints a one-use 256-bit code for the local desktop shell. Callers are trusted host code on a user-owned IPC channel.</summary>
    ValueTask<NoeResult<IssuedBootstrapCode>> MintBootstrapCodeAsync(UserId user, WorkspaceId? workspace, TimeSpan? ttl, CancellationToken ct);

    /// <summary>Consumes a bootstrap code exactly once and opens a session. Replays, expired and unknown codes fail closed.</summary>
    ValueTask<NoeResult<IssuedDeviceSession>> ExchangeBootstrapCodeWithTokenAsync(BootstrapCodeExchange exchange, CancellationToken ct);

    /// <summary>Resolves a session cookie token, applying revocation, expiry, user-agent and mesh-peer binding, and slides the expiry.</summary>
    ValueTask<NoeResult<DeviceSession>> AuthenticateSessionTokenAsync(
        string token, Sha256Digest userAgentDigest, PeerId? observedMeshPeer, CancellationToken ct);
}

/// <summary>Stable error messages callers may branch on. None of them ever contains a secret.</summary>
public static class IdentitySessionErrors
{
    public const string StepUpRequired = "Step-up verification required.";
    public const string InvalidCredentials = "Invalid credentials.";
    public const string InvalidSession = "Session is invalid or expired.";
    public const string InvalidInvite = "Invite is invalid, expired, revoked or already used.";
    public const string InvalidBootstrapCode = "Bootstrap code is invalid, expired or already used.";
    public const string LastOwner = "A workspace must keep at least one owner.";
    public const string NotAuthenticated = "An authenticated user session is required.";
    public const string NotPermitted = "Not permitted.";

    /// <summary>Whether <paramref name="error"/> asks the caller to run <c>StepUpAsync</c> and retry.</summary>
    public static bool IsStepUpRequired(NoeError? error) =>
        error is { Code: NoeErrorCode.PolicyDenied, Message: StepUpRequired };
}
