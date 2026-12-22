using System.Collections.Concurrent;
using Noe.Policy.Engine;
using Noe.Policy.Parsing;
using Noe.Primitives;

namespace Noe.Policy.Service;

/// <summary>
/// Options controlling <see cref="NoePolicyEngine"/> and <see cref="GitTrustedPolicySource"/> behavior.
/// </summary>
public sealed class PolicyEngineOptions
{
    public const int DefaultMaxCacheEntries = 512;

    public TimeSpan StepUpWindow { get; set; } = TimeSpan.FromMinutes(10);
    public bool AllowCgnatOutbound { get; set; }
    public int MaxOutboundRedirects { get; set; } = SsrfOutboundGuard.DefaultMaxRedirects;
    public TimeSpan PolicyGitTimeout { get; set; } = TimeSpan.FromSeconds(15);
    public int MaxPolicyOutputBytes { get; set; } = PolicyTomlParser.MaxPolicyFileBytes;
    public int MaxCacheEntries { get; set; } = DefaultMaxCacheEntries;
}

/// <summary>
/// Reads raw <c>.noe/policy.toml</c> content strictly from a trusted base Git revision.
/// PR head revisions must never be consulted.
/// </summary>
public interface ITrustedPolicySource
{
    ValueTask<string?> ReadPolicyTomlAsync(ProjectId project, GitRevision trustedBase, CancellationToken ct);
}

/// <summary>
/// Resolves a project's local bare/working Git repository directory.
/// </summary>
public interface IProjectRepositoryLocator
{
    string? GetRepositoryPath(ProjectId project);
}

/// <summary>
/// Administrative policy overlay store (plugs into SQLite <c>policy_versions</c> in D03/D04).
/// </summary>
public interface IAdminPolicyStore
{
    ValueTask<AdminPolicyOverride> GetOverrideAsync(ProjectId project, CancellationToken ct);
    ValueTask SetOverrideAsync(ProjectId project, AdminPolicyOverride adminOverride, CancellationToken ct);
}

public sealed record HandlerManifestRecord(
    HandlerVersionId VersionId,
    HandlerId HandlerId,
    ProjectId ProjectId,
    HandlerCapabilityManifest Manifest,
    HandlerProposalOrigin Origin,
    HandlerActivationStatus ActivationStatus,
    IReadOnlySet<string>? OutboundAllowlistIds = null);

/// <summary>
/// Stores immutable handler capability manifests and activation state (plugs into SQLite in D04).
/// </summary>
public interface IHandlerManifestStore
{
    ValueTask<HandlerManifestRecord?> GetAsync(HandlerVersionId handlerVersion, CancellationToken ct);
    ValueTask RegisterAsync(HandlerManifestRecord record, CancellationToken ct);
}

public sealed record RoundPolicyContext(
    RoundKey RoundKey,
    ProjectId ProjectId,
    GitRevision TrustedBase);

/// <summary>
/// Associates verification rounds with the project and trusted base revision they evaluate against.
/// </summary>
public interface IRoundPolicyContextStore
{
    ValueTask<RoundPolicyContext?> GetAsync(RoundKey round, CancellationToken ct);
    ValueTask RegisterAsync(RoundPolicyContext context, CancellationToken ct);
}

/// <summary>
/// Tracks monotonic execution-grant generations per (project, peer) so sleep or rotation invalidates prior grants.
/// </summary>
public interface IGrantGenerationProvider
{
    ValueTask<long> NextGenerationAsync(ProjectId project, PeerId peer, CancellationToken ct);
}

/// <summary>
/// Resolves the authoritative trust level for a peer ID (fail-closed if unknown).
/// </summary>
public interface IPeerTrustResolver
{
    ValueTask<PeerTrustLevel?> GetPeerTrustLevelAsync(PeerId peer, CancellationToken ct);
    ValueTask SetPeerTrustLevelAsync(PeerId peer, PeerTrustLevel trustLevel, CancellationToken ct);
}

// -----------------------------------------------------------------------------
// Thread-safe in-memory defaults (replaceable by D03/D04 SQLite implementations)
// -----------------------------------------------------------------------------

public sealed class InMemoryProjectRepositoryLocator : IProjectRepositoryLocator
{
    private readonly ConcurrentDictionary<ProjectId, string> _repos = new();

    public void Register(ProjectId project, string repositoryPath)
    {
        ArgumentException.ThrowIfNullOrWhiteSpace(repositoryPath);
        _repos[project] = repositoryPath;
    }

    public string? GetRepositoryPath(ProjectId project) =>
        _repos.TryGetValue(project, out var path) ? path : null;
}

public sealed class InMemoryAdminPolicyStore : IAdminPolicyStore
{
    private readonly ConcurrentDictionary<ProjectId, AdminPolicyOverride> _overrides = new();

    public ValueTask<AdminPolicyOverride> GetOverrideAsync(ProjectId project, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(
            _overrides.TryGetValue(project, out var value) ? value : AdminPolicyOverride.Empty);
    }

    public ValueTask SetOverrideAsync(ProjectId project, AdminPolicyOverride adminOverride, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(adminOverride);

        _overrides.AddOrUpdate(
            project,
            _ => adminOverride with { Version = adminOverride.Version <= 0 ? 1 : adminOverride.Version },
            (_, existing) =>
            {
                var nextVersion = adminOverride.Version > existing.Version
                    ? adminOverride.Version
                    : existing.Version + 1;
                return adminOverride with { Version = nextVersion };
            });

        return ValueTask.CompletedTask;
    }
}

public sealed class InMemoryHandlerManifestStore : IHandlerManifestStore
{
    private readonly ConcurrentDictionary<HandlerVersionId, HandlerManifestRecord> _manifests = new();

    public ValueTask<HandlerManifestRecord?> GetAsync(HandlerVersionId handlerVersion, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(_manifests.TryGetValue(handlerVersion, out var record) ? record : null);
    }

    public ValueTask RegisterAsync(HandlerManifestRecord record, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(record);
        _manifests[record.VersionId] = record;
        return ValueTask.CompletedTask;
    }
}

public sealed class InMemoryRoundPolicyContextStore : IRoundPolicyContextStore
{
    private readonly ConcurrentDictionary<RoundKey, RoundPolicyContext> _rounds = new();

    public ValueTask<RoundPolicyContext?> GetAsync(RoundKey round, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(_rounds.TryGetValue(round, out var ctx) ? ctx : null);
    }

    public ValueTask RegisterAsync(RoundPolicyContext context, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        ArgumentNullException.ThrowIfNull(context);
        _rounds[context.RoundKey] = context;
        return ValueTask.CompletedTask;
    }
}

public sealed class InMemoryGrantGenerationProvider : IGrantGenerationProvider
{
    private readonly ConcurrentDictionary<(ProjectId Project, PeerId Peer), long> _generations = new();

    public ValueTask<long> NextGenerationAsync(ProjectId project, PeerId peer, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        var next = _generations.AddOrUpdate((project, peer), 1L, (_, current) => current + 1L);
        return ValueTask.FromResult(next);
    }
}

public sealed class InMemoryPeerTrustResolver : IPeerTrustResolver
{
    private readonly ConcurrentDictionary<PeerId, PeerTrustLevel> _tiers = new();

    public ValueTask<PeerTrustLevel?> GetPeerTrustLevelAsync(PeerId peer, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        return ValueTask.FromResult(_tiers.TryGetValue(peer, out var tier) ? tier : (PeerTrustLevel?)null);
    }

    public ValueTask SetPeerTrustLevelAsync(PeerId peer, PeerTrustLevel trustLevel, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        _tiers[peer] = trustLevel;
        return ValueTask.CompletedTask;
    }
}
