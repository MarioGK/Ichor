using CodeAlta.Catalog;

namespace CodeAlta.Orchestration.Runtime;

// NOE: Keep profile selection for persisted sessions and policy checks. No local profile can run.
internal static class SandboxProfiles
{
    public const string Off = "off";
    public const string CapabilityNotSupported = "CapabilityNotSupported";
    public const string Unsupported = CapabilityNotSupported + ": Local sandbox execution is unavailable.";

    public static bool IsRequested(string? profile)
        => profile is not null && !profile.Trim().Equals(Off, StringComparison.OrdinalIgnoreCase);

    public static void RequireOff(string? profile)
    {
        if (IsRequested(profile)) throw new NotSupportedException(Unsupported);
    }
}

/// <summary>The effective local sandbox requirement. A session with a problem cannot execute.</summary>
public sealed record SessionSandbox(string? Profile, bool ProjectSetsSandbox = false)
{
    public static SessionSandbox None { get; } = new(Profile: null);

    public bool IsSandboxed => SandboxProfiles.IsRequested(Profile);

    public string? Problem => IsSandboxed ? SandboxProfiles.Unsupported : null;
}

public sealed partial class SessionRuntimeService
{
    /// <summary>The host default when no session, model, provider, project, space or user setting applies.</summary>
    public string? DefaultSandbox { get; init; }

    /// <summary>
    /// Gets the sandbox of a session as it applies now: its own choice, else the sandbox of its model, of its provider,
    /// of its project, of its space, else the setting of every session. It is read
    /// again at each call, so that a change of the settings applies from the next command of the session.
    /// </summary>
    /// <param name="sessionId">The session.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>The sandbox requirement for a known session.</returns>
    /// <exception cref="NotSupportedException">The session's confinement cannot be determined.</exception>
    /// <exception cref="ArgumentException"><paramref name="sessionId"/> is empty.</exception>
    public async Task<SessionSandbox> GetSessionSandboxAsync(string sessionId, CancellationToken cancellationToken = default)
        // NOE: A missing session is never evidence that the host can run its tools.
        => await TryGetSessionSandboxAsync(sessionId, cancellationToken).ConfigureAwait(false) ?? throw new NotSupportedException(SandboxProfiles.Unsupported);

    /// <summary>Resolves confinement without conflating an unknown session with one known to be unrestricted.</summary>
    public async Task<SessionSandbox?> TryGetSessionSandboxAsync(string sessionId, CancellationToken cancellationToken = default)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(sessionId);
        SandboxSubject subject;
        if (_entries.TryGetValue(sessionId, out var entry) && !entry.IsTerminated)
        {
            subject = SandboxSubject.Of(entry);
        }
        else if (await ResolveOwnedSessionAsync(sessionId, cancellationToken, resolveAgentPrompt: false).ConfigureAwait(false) is { } session)
        {
            subject = SandboxSubject.Of(session);
        }
        else
        {
            return null;
        }

        var scopes = await ReadSandboxScopesAsync(cancellationToken).ConfigureAwait(false);
        return await ResolveSandboxAsync(scopes, subject, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// Gets the sandbox of each of some listed sessions, as <see cref="GetSessionSandboxAsync"/> gives it, for a listing:
    /// a session this runtime attached by what it was attached with, another by what its listed descriptor records,
    /// without reading it again. The settings, the providers, the projects and the spaces are read once for all of them.
    /// </summary>
    /// <param name="sessions">The sessions, as <see cref="ListRecoverableSessionsAsync(CancellationToken)"/> lists them.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>The sandboxes, in the order of <paramref name="sessions"/>.</returns>
    /// <exception cref="ArgumentNullException"><paramref name="sessions"/> or one of them is null.</exception>
    /// <exception cref="OperationCanceledException">The listing was canceled.</exception>
    public async Task<IReadOnlyList<SessionSandbox>> GetSessionSandboxesAsync(IReadOnlyList<SessionViewDescriptor> sessions, CancellationToken cancellationToken = default)
    {
        ArgumentNullException.ThrowIfNull(sessions);
        if (sessions.Count == 0) return [];
        var scopes = await ReadSandboxScopesAsync(cancellationToken).ConfigureAwait(false);
        var sandboxes = new SessionSandbox[sessions.Count];
        for (var index = 0; index < sessions.Count; index++)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var session = sessions[index] ?? throw new ArgumentNullException(nameof(sessions), "A session is null.");
            var subject = _entries.TryGetValue(session.SessionId, out var entry) && !entry.IsTerminated ? SandboxSubject.Of(entry) : SandboxSubject.Of(session);
            sandboxes[index] = await ResolveSandboxAsync(scopes, subject, cancellationToken).ConfigureAwait(false);
        }

        return sandboxes;
    }

    // What decides the sandbox of one session: its own choice, its provider and model, its project and its space.
    private readonly record struct SandboxSubject(string? Own, string? ProviderKey, string? ModelId, string? ProjectId, string? SpaceId)
    {
        // An attached session has what it was attached with: it never changes while it runs (see GetSessionSpaceAsync).
        public static SandboxSubject Of(RuntimeSessionEntry entry) => new(entry.OwnSandbox, entry.ProviderKey, entry.Model, entry.ProjectId, entry.SpaceId);

        public static SandboxSubject Of(SessionViewDescriptor session) => new(session.Sandbox, session.ResolvedProviderKey, session.ModelId, session.ProjectRef, session.SpaceId);
    }

    // What the scopes of a sandbox read beyond the session (the settings and the providers of the user, the spaces, the
    // projects and their files), read once for one call however many sessions it resolves, and again at the next call,
    // so that a change of the settings applies from the next command of a session.
    private sealed class SandboxScopeInputs(
        string? allSessions,
        IReadOnlyDictionary<string, CodeAltaProviderDocument>? providers,
        IReadOnlyList<SpaceDescriptor> spaces,
        ProjectCatalog projectCatalog,
        Func<string?, bool> projectSetsSandbox)
    {
        private IReadOnlyList<ProjectDescriptor>? _projects;
        private Dictionary<string, bool>? _projectSetsSandbox;

        public string? AllSessions => allSessions;

        public IReadOnlyList<SpaceDescriptor> Spaces => spaces;

        public async Task<ProjectDescriptor?> GetProjectAsync(string projectId, CancellationToken cancellationToken)
        {
            _projects ??= await projectCatalog.LoadAsync(cancellationToken).ConfigureAwait(false);
            return _projects.FirstOrDefault(project => string.Equals(project.Id, projectId, StringComparison.OrdinalIgnoreCase));
        }

        public bool ProjectSetsSandbox(string projectPath)
        {
            _projectSetsSandbox ??= new(StringComparer.Ordinal);
            if (!_projectSetsSandbox.TryGetValue(projectPath, out var sets)) _projectSetsSandbox[projectPath] = sets = projectSetsSandbox(projectPath);
            return sets;
        }

        // The sandbox of a provider, and of a model of it, as the user's configuration sets them.
        public (string? Provider, string? Model) ProviderSandbox(string? providerKey, string? modelId)
        {
            if (string.IsNullOrWhiteSpace(providerKey) || providers is null || !providers.TryGetValue(providerKey, out var provider)) return (null, null);
            var model = !string.IsNullOrWhiteSpace(modelId) && provider.ModelOverrides is { } overrides && overrides.TryGetValue(modelId, out var modelOverride)
                ? modelOverride.Sandbox
                : null;
            return (provider.Sandbox, model);
        }
    }

    // How many times the scopes of a sandbox were read, for tests that bound the reads of a listing.
    internal int SandboxScopeReadCount => Volatile.Read(ref _sandboxScopeReadCount);

    private int _sandboxScopeReadCount;

    private async Task<SandboxScopeInputs> ReadSandboxScopesAsync(CancellationToken cancellationToken)
    {
        Interlocked.Increment(ref _sandboxScopeReadCount);
        // NOE: An unreadable configuration cannot authorize host execution. Read both settings together.
        CodeAltaConfigDocument config;
        try
        {
            config = _configStore.LoadGlobal();
        }
        catch (Exception error) when (error is InvalidDataException or IOException or UnauthorizedAccessException)
        {
            throw new NotSupportedException(SandboxProfiles.Unsupported + " Cannot verify the configured profiles.", error);
        }
        var allSessions = NormalizeOptionalText(config.Sandbox?.AllSessions) ?? DefaultSandbox;
        var spaces = await _spaceCatalog.LoadAsync(cancellationToken).ConfigureAwait(false);
        return new SandboxScopeInputs(allSessions, config.Providers, spaces, _projectCatalog, _configStore.ProjectSetsSandbox);
    }

    /// <summary>
    /// Gets the sandbox a session would have: a session that is about to be created, or one about to change its
    /// provider or model.
    /// </summary>
    /// <param name="own">The choice made for the session itself, or null.</param>
    /// <param name="providerKey">Its provider.</param>
    /// <param name="modelId">Its model, or null.</param>
    /// <param name="projectId">Its project, or null.</param>
    /// <param name="spaceId">The space it records, or null.</param>
    /// <param name="cancellationToken">Cancellation token.</param>
    /// <returns>The sandbox.</returns>
    public async Task<SessionSandbox> ResolveSandboxAsync(string? own, string? providerKey, string? modelId, string? projectId, string? spaceId, CancellationToken cancellationToken = default)
    {
        var scopes = await ReadSandboxScopesAsync(cancellationToken).ConfigureAwait(false);
        return await ResolveSandboxAsync(scopes, new SandboxSubject(own, providerKey, modelId, projectId, spaceId), cancellationToken).ConfigureAwait(false);
    }

    private async Task<SessionSandbox> ResolveSandboxAsync(SandboxScopeInputs scopes, SandboxSubject subject, CancellationToken cancellationToken)
    {
        var project = string.IsNullOrWhiteSpace(subject.ProjectId) ? null : await scopes.GetProjectAsync(subject.ProjectId, cancellationToken).ConfigureAwait(false);
        var resolvedSpace = SpaceCatalog.ResolveSessionSpace(subject.SpaceId, project, scopes.Spaces);
        var space = scopes.Spaces.FirstOrDefault(candidate => string.Equals(candidate.Id, resolvedSpace, StringComparison.OrdinalIgnoreCase));
        var (providerSandbox, modelSandbox) = scopes.ProviderSandbox(subject.ProviderKey, subject.ModelId);
        // NOE: An explicit off wins over less specific scopes. Mandatory policy always blocks, even
        // when the upstream host would have allowed an unavailable backend to run unrestricted.
        var profile = subject.Own ?? modelSandbox ?? providerSandbox ?? project?.EffectiveSandbox
            ?? space?.Settings.NewSessions?.Sandbox ?? scopes.AllSessions;
        if (!SandboxProfiles.IsRequested(profile)) profile = _managedPolicies.Current.SandboxRequired ? "workspace" : null;
        return new SessionSandbox(profile, project is not null && scopes.ProjectSetsSandbox(project.ProjectPath));
    }

    /// <summary>Reads the local sandbox requirement a child would inherit from its creator.</summary>
    public async Task<string?> GetCreatedSessionSandboxAsync(string? creatorSessionId, CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(creatorSessionId)) return null;
        var creator = await GetSessionSandboxAsync(creatorSessionId, cancellationToken).ConfigureAwait(false);
        return creator.Profile;
    }

    /// <summary>Saves explicit off or restores scope selection for the next command.</summary>
    internal Task SetOwnedSandboxAsync(SessionViewDescriptor session, string? sandbox)
    {
        ArgumentNullException.ThrowIfNull(session);
        // NOE: Reject unsupported choices before any attached or journal state is changed.
        SandboxProfiles.RequireOff(sandbox);
        return AdmitAsync(async () =>
        {
            using var lease = HoldForWrite(session.SessionId);
            ObjectDisposedException.ThrowIf(_forwarding.IsClosed, this);
            await GetActorForWork(session.SessionId).QueryAsync(async actorCancellationToken =>
            {
                var localState = await ReadLatestLocalStateAsync(session.SessionId, session.CreatedAt, actorCancellationToken).ConfigureAwait(false);
                if (!string.Equals(NormalizeOptionalText(localState?.Sandbox), sandbox, StringComparison.Ordinal))
                {
                    if (localState is null)
                    {
                        localState = new SessionViewLocalState();
                        CopySessionMetadata(session, localState);
                    }

                    localState.Sandbox = sandbox;
                    await _sessionViewCatalog.JournalStore.AppendStateAsync(session, localState, actorCancellationToken).ConfigureAwait(false);
                }

                // NOE: Failed journal writes must not remove a live restriction.
                if (_entries.TryGetValue(session.SessionId, out var entry) && !entry.IsTerminated) entry.OwnSandbox = sandbox;
                session.Sandbox = sandbox;
                return true;
            }, CancellationToken.None).ConfigureAwait(false);
            PublishSessionCatalogEvent(session);
        }, CancellationToken.None);
    }

    // The profile a session keeps as its own choice when it changes provider: the one it is sandboxed with now, when
    // it has no choice of its own and the new provider or model would not sandbox it. Null when nothing is kept.
    private async Task<string?> KeptSandboxAsync(SessionViewDescriptor session, string providerKey, string? modelId, CancellationToken cancellationToken)
    {
        if (NormalizeOptionalText(session.Sandbox) is not null) return null;
        var current = await GetSessionSandboxAsync(session.SessionId, cancellationToken).ConfigureAwait(false);
        if (current.Profile is not { } profile) return null;
        var next = await ResolveSandboxAsync(null, providerKey, modelId, session.ProjectRef, session.SpaceId, cancellationToken).ConfigureAwait(false);
        return next.IsSandboxed ? null : profile;
    }

    // NOE: A child cannot use off to override its creator or its configured scopes.
    private async Task<string?> CreatedSandboxAsync(string? asked, AltaActorProvenance? createdBy, CancellationToken cancellationToken)
    {
        SandboxProfiles.RequireOff(asked);
        if (string.IsNullOrWhiteSpace(createdBy?.SourceSessionId)) return asked is null ? null : SandboxProfiles.Off;
        SandboxProfiles.RequireOff(await GetCreatedSessionSandboxAsync(createdBy.SourceSessionId, cancellationToken).ConfigureAwait(false));
        return null;
    }
}
