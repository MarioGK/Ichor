namespace CodeAlta.Orchestration.Runtime;

// NOE: No local sandbox can supply a confinement guarantee to another machine.
public sealed record SessionFleetFloor(string PermissionMode, string? Sandbox, string? Refusal)
{
    public bool IsSandboxed => SandboxProfiles.IsRequested(Sandbox);
}

public sealed partial class SessionRuntimeService
{
    /// <summary>Refuses remote work when the parent is unknown or requires a local sandbox.</summary>
    public async Task<SessionFleetFloor> GetFleetFloorAsync(string sessionId, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(sessionId);
        var mode = GetEffectivePermissionMode(sessionId);
        var sandbox = await TryGetSessionSandboxAsync(sessionId, cancellationToken).ConfigureAwait(false);
        return new(mode, sandbox?.Profile, sandbox is null ? SandboxProfiles.Unsupported : sandbox.Problem);
    }

    /// <summary>
    /// Gets the permission mode a session runs in, attached or not: its own, else the one its provider is configured with,
    /// else what no mode means on this host. Unlike <see cref="GetEffectivePermissionMode"/>, a session that is not attached
    /// is not taken to ask: a prompt would attach it in that mode.
    /// </summary>
    /// <param name="sessionId">The session.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>The mode.</returns>
    /// <exception cref="ArgumentException"><paramref name="sessionId"/> is empty.</exception>
    public async Task<string> GetPermissionModeAsync(string sessionId, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(sessionId);
        if (_entries.ContainsKey(sessionId)) return GetEffectivePermissionMode(sessionId);
        var session = await ResolveOwnedSessionAsync(sessionId, cancellationToken).ConfigureAwait(false);
        return ModeOrDefaults(session?.PermissionMode, session?.ResolvedProviderKey) ?? Runtime.SessionPermissionModes.Default(!_autoApproveOwnedPermissions());
    }
}
