using System.Net;
using System.Security.Claims;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Options;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Ui;
using Noe.Contracts.Policy;
using Noe.Contracts.Ui;
using Noe.Identity.Sessions;
using Noe.Primitives;
using Noe.Web.Middleware;
using Noe.Web.Projections;
using Noe.Web.Streaming;

namespace Noe.Web.Realtime;

/// <summary>
/// The authenticated viewer of one Blazor Interactive Server circuit (scoped: one instance per circuit, prerender
/// request or hub connection). <see cref="CaptureAsync"/> takes the viewer from the HTTP request that opened the scope
/// (the session and principal <see cref="NoeHostGuardsMiddleware"/> resolved, a claims principal backed by an identity
/// authority, or — only on loopback with demo mode on — the demo viewer). Because a circuit outlives that request,
/// state-mutating actions must call <see cref="RefreshAndValidateAsync"/>, which re-reads the session, the user and the
/// membership from <see cref="IIdentityStore"/> (or <see cref="IIdentitySessionService"/>) and fails closed for good once
/// any of them is gone.
/// </summary>
/// <remarks>
/// Only singletons are kept from the creating scope, so an instance may safely outlive it (the hub keeps the one created
/// for <c>OnConnectedAsync</c> for the whole connection). All members are thread-safe.
/// </remarks>
public sealed class NoeCircuitContext : IDisposable
{
    /// <summary>The theme cookie the app writes.</summary>
    public const string ThemeCookieName = "noe_theme";

    private const string DefaultTheme = "oled";

    private readonly IHttpContextAccessor? _accessor;
    private readonly IIdentityStore? _store;
    private readonly IIdentitySessionService? _sessions;
    private readonly INoeRichProjectionReader? _seeded;
    private readonly TimeProvider _time;
    private readonly NoeRealtimeOptions _options;
    private readonly NoeWebOptions _web;
    private readonly NoeWebStreamingOptions _streaming;
    private readonly TimeSpan _stepUpWindow;
    private readonly SemaphoreSlim _sync = new(1, 1);
    private readonly Lock _lock = new();
    private State? _state;
    private bool _captured;
    private bool _revoked;
    private bool _authorityUnavailable;
    private int _detached;
    private int _disposed;

    public NoeCircuitContext(IServiceProvider services)
    {
        ArgumentNullException.ThrowIfNull(services);
        _accessor = services.GetService<IHttpContextAccessor>();
        _store = services.GetService<IIdentityStore>();
        _sessions = services.GetService<IIdentitySessionService>();
        _seeded = services.GetService<INoeProjectionReader>() as INoeRichProjectionReader;
        _time = services.GetService<TimeProvider>() ?? TimeProvider.System;
        _options = services.GetService<IOptions<NoeRealtimeOptions>>()?.Value ?? new NoeRealtimeOptions();
        _web = services.GetService<IOptions<NoeWebOptions>>()?.Value ?? new NoeWebOptions();
        _streaming = services.GetService<IOptions<NoeWebStreamingOptions>>()?.Value ?? new NoeWebStreamingOptions();
        _stepUpWindow = services.GetService<IOptions<IdentitySessionOptions>>()?.Value.StepUpWindow ?? TimeSpan.FromMinutes(10);
    }

    /// <summary>Raised after the viewer changes: refreshed, switched to another team, or revoked (<see langword="null"/>).</summary>
    public event Action<ViewerContext?>? Changed;

    public ViewerContext? Viewer
    {
        get
        {
            lock (_lock)
                return _state?.Viewer;
        }
    }

    public bool IsAuthenticated => Viewer is not null;

    public WorkspaceId? WorkspaceId => Viewer?.WorkspaceId;

    public UserId? UserId => Viewer?.UserId;

    public string Theme => Viewer?.Theme ?? DefaultTheme;

    public bool IsInstanceAdmin
    {
        get
        {
            lock (_lock)
                return _state?.IsInstanceAdmin ?? false;
        }
    }

    public bool IsDemo
    {
        get
        {
            lock (_lock)
                return _state?.IsDemo ?? false;
        }
    }

    public SessionId? SessionId
    {
        get
        {
            lock (_lock)
                return _state?.SessionId;
        }
    }

    /// <summary><see langword="true"/> when the identity authority was unavailable during capture/revalidation (HTTP 503).</summary>
    public bool IsAuthorityUnavailable
    {
        get
        {
            lock (_lock)
                return _authorityUnavailable;
        }
    }

    /// <summary><see langword="true"/> once a revalidation failed: the context never authenticates again.</summary>
    public bool IsRevoked
    {
        get
        {
            lock (_lock)
                return _revoked;
        }
    }

    /// <summary>Captures from <see cref="IHttpContextAccessor"/> when nothing was captured yet.</summary>
    public async ValueTask<ViewerContext?> EnsureCapturedAsync(CancellationToken ct = default)
    {
        lock (_lock)
        {
            if (_captured)
                return _state?.Viewer;
        }

        return _accessor?.HttpContext is { } http ? await CaptureAsync(http, ct).ConfigureAwait(false) : null;
    }

    /// <summary>
    /// Resolves the viewer of <paramref name="http"/>. The first capture wins: later calls return the captured viewer
    /// (identity never changes inside one circuit; use <see cref="SwitchWorkspaceAsync"/> to change teams).
    /// </summary>
    public async ValueTask<ViewerContext?> CaptureAsync(HttpContext http, CancellationToken ct = default)
    {
        ArgumentNullException.ThrowIfNull(http);
        await _sync.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            lock (_lock)
            {
                if (_captured)
                    return _state?.Viewer;
            }

            State? state = await ResolveAsync(http, ct).ConfigureAwait(false);
            lock (_lock)
            {
                _captured = true;
                _state = state;
                return state?.Viewer;
            }
        }
        finally
        {
            _sync.Release();
        }
    }

    /// <summary>
    /// Re-validates the session, the user and the team membership against the identity authority. Returns the refreshed
    /// viewer (role, step-up and display name may change), or <see langword="null"/> — permanently — when the session was
    /// revoked or expired, the user disabled, the membership removed, or no authority can confirm any of it.
    /// </summary>
    public async Task<ViewerContext?> RefreshAndValidateAsync(CancellationToken ct = default)
    {
        await _sync.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            State? current;
            lock (_lock)
                current = _revoked ? null : _state;
            if (current is null)
                return null;
            if (current.IsDemo)
                return current.Viewer;

            Verdict verdict = await VerifyAsync(current, current.Viewer.WorkspaceId, ct).ConfigureAwait(false);
            if (!verdict.Ok)
            {
                RevokeCore();
                return null;
            }

            State refreshed = current.Apply(verdict, current.Viewer.WorkspaceId, StepUpActive(verdict.StepUpAt ?? current.StepUpAt), verdict.StepUpAt ?? current.StepUpAt);
            bool changed;
            lock (_lock)
            {
                if (_revoked)
                    return null;
                changed = refreshed.Viewer != _state?.Viewer;
                _state = refreshed;
            }

            if (changed)
                Changed?.Invoke(refreshed.Viewer);
            return refreshed.Viewer;
        }
        finally
        {
            _sync.Release();
        }
    }

    internal async ValueTask<Principal?> GetValidatedPrincipalAsync(CancellationToken ct = default)
    {
        var viewer = await RefreshAndValidateAsync(ct).ConfigureAwait(false);
        lock (_lock)
            return viewer is not null && !_revoked && _state is { IsDemo: false } state && state.Viewer == viewer
                ? state.Actor
                : null;
    }

    /// <summary>
    /// Makes <paramref name="workspaceId"/> the active team after confirming an active membership in it. Returns the new
    /// viewer; <see langword="null"/> when the switch is refused (the current team stays active unless the session
    /// itself failed revalidation, see <see cref="IsRevoked"/>).
    /// </summary>
    public async Task<ViewerContext?> SwitchWorkspaceAsync(WorkspaceId workspaceId, CancellationToken ct = default)
    {
        if (string.IsNullOrEmpty(workspaceId.Value))
            return null;

        ViewerContext? current = await RefreshAndValidateAsync(ct).ConfigureAwait(false);
        if (current is null)
            return null;
        if (current.WorkspaceId == workspaceId)
            return current;

        await _sync.WaitAsync(ct).ConfigureAwait(false);
        try
        {
            State? state;
            lock (_lock)
                state = _revoked ? null : _state;
            if (state is null || state.IsDemo)
                return null; // the demo viewer only ever sees the demo team

            Verdict verdict = await VerifyAsync(state, workspaceId, ct).ConfigureAwait(false);
            if (!verdict.Ok)
                return null;

            State switched = state.Apply(verdict, workspaceId, StepUpActive(verdict.StepUpAt ?? state.StepUpAt), verdict.StepUpAt ?? state.StepUpAt);
            lock (_lock)
            {
                if (_revoked)
                    return null;
                _state = switched;
            }

            Changed?.Invoke(switched.Viewer);
            return switched.Viewer;
        }
        finally
        {
            _sync.Release();
        }
    }

    /// <summary>Teams the viewer can switch to (active memberships), or an empty list without an identity store.</summary>
    public async Task<IReadOnlyList<WorkspaceDescriptor>> ListWorkspacesAsync(CancellationToken ct = default)
    {
        State? state;
        lock (_lock)
            state = _revoked ? null : _state;
        if (state is null || _store is null || state.IsDemo)
            return [];

        UserId user = state.Viewer.UserId;
        return await _store.ExecuteAsync(
            tx => (IReadOnlyList<WorkspaceDescriptor>)[.. tx.ListMemberships(user)
                .Where(m => m.UserId == user && m.RemovedAt is null)
                .Select(m => m.WorkspaceId).Distinct()
                .Select(tx.FindWorkspace).OfType<WorkspaceDescriptor>()
                .OrderBy(w => w.Name, StringComparer.OrdinalIgnoreCase)],
            ct).ConfigureAwait(false);
    }

    /// <summary>A broker filter for this viewer. Throws when unauthenticated.</summary>
    public NoeRealtimeSubscriptionFilter CreateSubscriptionFilter(ProjectId? projectId = null, ThreadId? threadId = null, long? fromSequence = null)
    {
        ViewerContext viewer = Viewer ?? throw new InvalidOperationException("The circuit has no authenticated viewer.");
        return new NoeRealtimeSubscriptionFilter(viewer.WorkspaceId, viewer.UserId, projectId, threadId, fromSequence);
    }

    /// <summary>Drops the viewer for good (sign-out, or a revocation learned elsewhere).</summary>
    public void Revoke() => RevokeCore();

    /// <summary>
    /// Transfers disposal ownership out of the creating DI scope (used by <see cref="NoeRealtimeHub"/> when keeping the
    /// context created for <c>OnConnectedAsync</c> alive for the full connection lifetime).
    /// </summary>
    internal void DetachFromScope() => Volatile.Write(ref _detached, 1);

    internal void DisposeDetached() => DisposeCore();

    public void Dispose()
    {
        if (Volatile.Read(ref _detached) != 0)
            return;
        DisposeCore();
    }

    private void DisposeCore()
    {
        if (Interlocked.Exchange(ref _disposed, 1) != 0)
            return;
        // _sync never touches AvailableWaitHandle so it holds no OS handle.
        // Leave it undisposed so concurrent RevalidateAsync / SetFocus calls during disconnect
        // observe revocation cleanly instead of throwing ObjectDisposedException.
        RevokeCore();
    }

    private void RevokeCore()
    {
        bool raise;
        lock (_lock)
        {
            raise = !_revoked;
            _revoked = true;
            _captured = true;
            _state = null;
        }

        if (raise)
            Changed?.Invoke(null);
    }

    private bool StepUpActive(DateTimeOffset? at)
    {
        DateTimeOffset now = _time.GetUtcNow();
        return at is { } verified && verified <= now && now - verified < _stepUpWindow;
    }

    private async ValueTask<State?> ResolveAsync(HttpContext http, CancellationToken ct)
    {
        string theme = ResolveTheme(http.Request);
        Principal? guarded = http.GetNoePrincipal();
        DeviceSession? session = http.GetNoeSession()
            ?? (http.Items.TryGetValue(_streaming.ViewerItemKey, out object? viewerItem) ? viewerItem as DeviceSession : null);
        ClaimsPrincipal user = http.User;
        if (session?.RevokedAt is not null || guarded is { Kind: not PrincipalKind.User })
            return null;

        UserId? userId = guarded?.UserId ?? session?.UserId;
        string? claimedUser = user.FindFirstValue(ClaimTypes.NameIdentifier) ?? user.FindFirstValue("sub");
        bool authenticatedClaims = user.Identity?.IsAuthenticated == true;
        if (userId is null && authenticatedClaims && Primitives.UserId.TryParse(claimedUser, out UserId fromClaim))
            userId = fromClaim;

        if (userId is { } uid)
        {
            // Every identity source that is present must agree on the user.
            if ((session is not null && session.UserId != uid)
                || (authenticatedClaims && claimedUser is not null && claimedUser != uid.Value))
                return null;

            WorkspaceId? workspace = guarded?.WorkspaceId is { } bound && !string.IsNullOrEmpty(bound.Value) ? bound : null;
            string? claimedWorkspace = user.FindFirstValue(_web.WorkspaceClaimType) ?? user.FindFirstValue("noe:workspace_id");
            if (workspace is null && Primitives.WorkspaceId.TryParse(claimedWorkspace, out WorkspaceId claimed))
                workspace = claimed;
            workspace ??= NoeHostGuards.SelectedWorkspace(http);
            workspace ??= await SingleMembershipAsync(uid, ct).ConfigureAwait(false);
            if (workspace is not { } wid)
                return null;

            SessionId? sid = guarded?.SessionId ?? session?.SessionId;
            if (sid is null && Primitives.SessionId.TryParse(user.FindFirstValue("noe:session_id"), out SessionId claimedSession))
                sid = claimedSession;

            Principal actor = guarded ?? (session is not null
                ? IdentitySessionService.ToPrincipal(session)
                : new Principal(PrincipalKind.User, uid, SessionId: sid));
            DateTimeOffset? stepUpAt = guarded?.StepUpVerifiedAt ?? session?.StepUpVerifiedAt;
            var seed = new State(
                new ViewerContext(uid, uid.Value, uid.Value, wid, WorkspaceRole.Viewer, Theme: theme),
                actor,
                session,
                sid,
                stepUpAt,
                IsInstanceAdmin: guarded?.IsInstanceAdmin ?? false,
                IsDemo: false);

            Verdict verdict;
            if (guarded is { WorkspaceId: { } own, WorkspaceRole: { } ownRole } && own == wid && guarded.UserId == uid)
            {
                // Resolved for this request and this workspace by NoeHostGuardsMiddleware from the identity store.
                verdict = new Verdict(true, ownRole, guarded.IsInstanceAdmin, null, null, stepUpAt);
            }
            else
            {
                verdict = await VerifyAsync(seed, wid, revalidateSession: false, ct).ConfigureAwait(false);
            }

            if (verdict.Unavailable)
            {
                lock (_lock)
                    _authorityUnavailable = true;
            }

            return verdict.Ok ? seed.Apply(verdict, wid, StepUpActive(verdict.StepUpAt ?? stepUpAt), verdict.StepUpAt ?? stepUpAt) : null;
        }

        if (!IsDemoRequest(http)
            || !Primitives.UserId.TryParse(_options.DemoUserId, out UserId demoUser)
            || !Primitives.WorkspaceId.TryParse(_options.DemoWorkspaceId, out WorkspaceId demoWorkspace))
            return null;

        SeededWorkspaceMember? member = _seeded?.GetWorkspaceDetail().Members.FirstOrDefault(m => m.UserId == demoUser);
        WorkspaceRole demoRole = member?.Role ?? WorkspaceRole.Viewer;
        if (!Enum.IsDefined(demoRole))
            return null;

        return new State(
            new ViewerContext(demoUser, member?.DisplayName ?? demoUser.Value, member?.Handle ?? demoUser.Value, demoWorkspace, demoRole, Theme: theme),
            new Principal(PrincipalKind.User, demoUser, demoRole, WorkspaceId: demoWorkspace),
            Session: null,
            SessionId: null,
            StepUpAt: null,
            IsInstanceAdmin: false,
            IsDemo: true);
    }

    private bool IsDemoRequest(HttpContext http) =>
        (_web.AllowAnonymousLocalViewer || http.IsNoeAnonymousDemo())
        && http.Connection.RemoteIpAddress is { } remote && IPAddress.IsLoopback(remote)
        && http.User.Identity?.IsAuthenticated != true
        && http.GetNoePrincipal() is null
        && http.GetNoeSession() is null;

    private static string ResolveTheme(HttpRequest request)
    {
        string? requested = request.Query["theme"];
        if (requested is "light" or "oled")
            return requested;
        return request.Cookies[ThemeCookieName] is "light" ? "light" : DefaultTheme;
    }

    private async ValueTask<WorkspaceId?> SingleMembershipAsync(UserId user, CancellationToken ct)
    {
        if (_store is null)
            return null;

        WorkspaceId[] active = await _store.ExecuteAsync(
            tx => tx.ListMemberships(user)
                .Where(m => m.UserId == user && m.RemovedAt is null)
                .Select(m => m.WorkspaceId).Distinct().ToArray(),
            ct).ConfigureAwait(false);
        return active.Length == 1 ? active[0] : null;
    }

    /// <summary>Checks session, user and membership in <paramref name="workspace"/> against the authority.</summary>
    private async ValueTask<Verdict> VerifyAsync(State state, WorkspaceId workspace, CancellationToken ct) =>
        await VerifyAsync(state, workspace, revalidateSession: true, ct).ConfigureAwait(false);

    private async ValueTask<Verdict> VerifyAsync(State state, WorkspaceId workspace, bool revalidateSession, CancellationToken ct)
    {
        UserId user = state.Viewer.UserId;
        DateTimeOffset now = _time.GetUtcNow();
        if (_store is not null)
        {
            SessionId? sid = state.SessionId;
            return await _store.ExecuteAsync(tx =>
            {
                DateTimeOffset? stepUp = null;
                if (sid is { } id)
                {
                    IdentitySessionRecord? record = tx.FindSession(id);
                    if (record is null
                        || record.Session.UserId != user
                        || record.Session.RevokedAt is not null
                        || record.Session.ExpiresAt <= now
                        || record.AbsoluteExpiresAt <= now)
                        return Verdict.Denied;
                    stepUp = record.Session.StepUpVerifiedAt;
                }

                IdentityUserRecord? account = tx.FindUser(user);
                if (account is null || account.Account.DisabledAt is not null)
                    return Verdict.Denied;

                if (tx.FindWorkspace(workspace) is null)
                    return Verdict.Denied;

                WorkspaceMember? member = tx.FindMember(workspace, user);
                if (member is null || member.RemovedAt is not null || member.UserId != user || !Enum.IsDefined(member.Role))
                    return Verdict.Denied;

                return new Verdict(true, member.Role, account.IsInstanceAdmin, account.Account.DisplayName, account.Account.Handle, stepUp);
            }, ct).ConfigureAwait(false);
        }

        if (_sessions is not null)
        {
            DateTimeOffset? stepUp = null;
            if (revalidateSession && state.Session is { } session)
            {
                var validated = await _sessions.ValidateSessionAsync(session.SessionId, session.DeviceId, session.UserAgentDigest, ct).ConfigureAwait(false);
                if (validated is not { IsSuccess: true })
                    return validated.Error?.Code == NoeErrorCode.AuthorityUnavailable ? Verdict.UnavailableResult : Verdict.Denied;
                if (validated.Value.RevokedAt is not null || validated.Value.UserId != user)
                    return Verdict.Denied;
                stepUp = validated.Value.StepUpVerifiedAt;
            }

            Principal lookup = state.Actor with { WorkspaceRole = null, WorkspaceId = null };
            var members = await _sessions.ListMembersAsync(lookup, workspace, ct).ConfigureAwait(false);
            if (members is not { IsSuccess: true })
                return members.Error?.Code == NoeErrorCode.AuthorityUnavailable ? Verdict.UnavailableResult : Verdict.Denied;
            WorkspaceMember? member = members.Value.FirstOrDefault(m => m.UserId == user && m.WorkspaceId == workspace && m.RemovedAt is null);
            return member is not null && Enum.IsDefined(member.Role)
                ? new Verdict(true, member.Role, state.IsInstanceAdmin, null, null, stepUp)
                : Verdict.Denied;
        }

        // No authority can confirm the viewer: fail closed.
        return Verdict.UnavailableResult;
    }

    private readonly record struct Verdict(
        bool Ok,
        WorkspaceRole Role,
        bool IsInstanceAdmin,
        string? DisplayName,
        string? Handle,
        DateTimeOffset? StepUpAt,
        bool Unavailable = false)
    {
        public static Verdict Denied => default;
        public static Verdict UnavailableResult => new(false, default, false, null, null, null, Unavailable: true);
    }

    private sealed record State(
        ViewerContext Viewer,
        Principal Actor,
        DeviceSession? Session,
        SessionId? SessionId,
        DateTimeOffset? StepUpAt,
        bool IsInstanceAdmin,
        bool IsDemo)
    {
        public State Apply(Verdict verdict, WorkspaceId workspace, bool stepUpActive, DateTimeOffset? stepUpAt) => this with
        {
            Viewer = Viewer with
            {
                WorkspaceId = workspace,
                Role = verdict.Role,
                DisplayName = verdict.DisplayName ?? Viewer.DisplayName,
                Handle = verdict.Handle ?? Viewer.Handle,
                StepUpActive = stepUpActive,
            },
            Actor = Actor with { WorkspaceId = workspace, WorkspaceRole = verdict.Role, IsInstanceAdmin = verdict.IsInstanceAdmin, StepUpVerifiedAt = stepUpAt },
            StepUpAt = stepUpAt,
            IsInstanceAdmin = verdict.IsInstanceAdmin,
        };
    }
}
