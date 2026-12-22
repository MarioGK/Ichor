using System.Collections.Concurrent;
using System.Collections.Immutable;
using System.Diagnostics.CodeAnalysis;
using System.Net;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Policy.Engine;
using Noe.Policy.Parsing;
using Noe.Primitives;

namespace Noe.Policy.Service;

/// <summary>
/// Default trusted policy engine implementing <see cref="IPolicyEngine"/>.
/// Delegates security invariants directly to <c>P01-core</c> evaluators and never reads PR head policy files.
/// </summary>
public sealed class NoePolicyEngine : IPolicyEngine
{
    private readonly ITrustedPolicySource _policySource;
    private readonly IAdminPolicyStore _adminStore;
    private readonly IHandlerManifestStore _handlerStore;
    private readonly IRoundPolicyContextStore _roundStore;
    private readonly IPeerTrustResolver _peerTrustResolver;
    private readonly IGrantGenerationProvider _grantGenerations;
    private readonly IDnsResolver _dnsResolver;
    private readonly TimeProvider _timeProvider;
    private readonly PolicyEngineOptions _options;

    private readonly BoundedLruCache<PolicyCacheKey, EffectivePolicyEntry> _cache;
    private readonly BoundedLruCache<OutboundGuardCacheKey, ScopedOutboundGuards> _outboundGuardCache;
    private readonly ConcurrentDictionary<ProjectId, EffectivePolicyEntry> _latestByProject = new();

    public NoePolicyEngine(
        ITrustedPolicySource policySource,
        IAdminPolicyStore adminStore,
        IHandlerManifestStore handlerStore,
        IRoundPolicyContextStore roundStore,
        IPeerTrustResolver peerTrustResolver,
        IGrantGenerationProvider grantGenerations,
        IDnsResolver? dnsResolver = null,
        TimeProvider? timeProvider = null,
        PolicyEngineOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(policySource);
        ArgumentNullException.ThrowIfNull(adminStore);
        ArgumentNullException.ThrowIfNull(handlerStore);
        ArgumentNullException.ThrowIfNull(roundStore);
        ArgumentNullException.ThrowIfNull(peerTrustResolver);
        ArgumentNullException.ThrowIfNull(grantGenerations);

        _policySource = policySource;
        _adminStore = adminStore;
        _handlerStore = handlerStore;
        _roundStore = roundStore;
        _peerTrustResolver = peerTrustResolver;
        _grantGenerations = grantGenerations;
        _dnsResolver = dnsResolver ?? SystemDnsResolver.Instance;
        _timeProvider = timeProvider ?? TimeProvider.System;
        _options = options ?? new PolicyEngineOptions();

        var maxCacheEntries = _options.MaxCacheEntries > 0
            ? _options.MaxCacheEntries
            : PolicyEngineOptions.DefaultMaxCacheEntries;
        _cache = new BoundedLruCache<PolicyCacheKey, EffectivePolicyEntry>(maxCacheEntries);
        _outboundGuardCache = new BoundedLruCache<OutboundGuardCacheKey, ScopedOutboundGuards>(maxCacheEntries);
    }

    public async ValueTask<PolicySnapshot> GetEffectiveAsync(
        ProjectId project,
        GitRevision trustedBase,
        CancellationToken ct)
    {
        var entry = await GetEffectiveEntryAsync(project, trustedBase, ct).ConfigureAwait(false);
        return entry.Snapshot;
    }

    public async ValueTask<Decision> AuthorizeAsync(
        Principal principal,
        Capability capability,
        ResourceRef resource,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        if (principal is null || capability is null || resource is null || string.IsNullOrWhiteSpace(capability.Name))
        {
            return new Decision(false, "Invalid authorization request.");
        }

        var capKey = PolicyTomlParser.FormatCapability(capability);

        return principal.Kind switch
        {
            PrincipalKind.User => PrincipalAuthorizationEvaluator.AuthorizeUser(
                principal, capKey, resource, _timeProvider, _options.StepUpWindow),
            PrincipalKind.Peer => PrincipalAuthorizationEvaluator.AuthorizePeer(
                principal, capKey, _timeProvider, _options.StepUpWindow),
            PrincipalKind.Handler => principal.HandlerVersionId is { } handlerVersion
                ? await AuthorizeHandlerAsync(handlerVersion, capability, resource, ct).ConfigureAwait(false)
                : new Decision(false, "Handler principal is missing HandlerVersionId."),
            PrincipalKind.System => PrincipalAuthorizationEvaluator.AuthorizeSystem(capKey),
            PrincipalKind.Specialist => PrincipalAuthorizationEvaluator.AuthorizeSpecialist(principal, capKey),
            PrincipalKind.External => new Decision(
                false,
                $"External principals cannot exercise capability '{capKey}' (§7.3)."),
            PrincipalKind.Device => new Decision(
                false,
                $"Unresolved device principal cannot exercise capability '{capKey}'."),
            _ => new Decision(false, $"Unknown principal kind '{principal.Kind}'."),
        };
    }

    public async ValueTask<Decision> AuthorizeHandlerAsync(
        HandlerVersionId handler,
        Capability capability,
        ResourceRef resource,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        if (capability is null || resource is null || string.IsNullOrWhiteSpace(capability.Name))
        {
            return new Decision(false, "Invalid handler authorization request.");
        }

        var record = await _handlerStore.GetAsync(handler, ct).ConfigureAwait(false);
        if (record is null)
        {
            return new Decision(false, $"Unknown handler version '{handler.Value}'.");
        }

        if (record.ActivationStatus == HandlerActivationStatus.InactiveUntilApproved)
        {
            return new Decision(
                Allowed: false,
                Reason: $"Handler '{record.HandlerId.Value}' is inactive until approved by trusted policy.",
                RequiresOwnerApproval: true);
        }

        if (record.ActivationStatus == HandlerActivationStatus.RequiresOwnerApproval)
        {
            return new Decision(
                Allowed: false,
                Reason: $"Handler '{record.HandlerId.Value}' requires owner approval for capability expansion.",
                RequiresOwnerApproval: true);
        }

        if (record.ActivationStatus != HandlerActivationStatus.AutoEnabled)
        {
            return new Decision(false, $"Handler '{record.HandlerId.Value}' is in non-active status '{record.ActivationStatus}'.");
        }

        if (resource.ProjectId is { } resProject && resProject != record.ProjectId)
        {
            return new Decision(false, "Handler version is not bound to the target project.");
        }

        var capKey = PolicyTomlParser.FormatCapability(capability);

        // Explicitly block direct merge credentials; scripts may only request deterministic merges.
        if (capKey is "github.merge" or "merge.execute" or "merge.direct")
        {
            return new Decision(false, "Handlers never receive direct merge credentials; use 'merge.request'.");
        }

        // Event emission is strictly restricted to custom.* via P01-core HandlerCapabilityManifest.
        if (string.Equals(capability.Name, "emit", StringComparison.Ordinal))
        {
            var emitResult = record.Manifest.EvaluateEmitEvent(capability.Qualifier ?? string.Empty);
            if (!emitResult.IsAllowed)
            {
                return new Decision(false, emitResult.Reason);
            }
        }
        else
        {
            var requiredFlag = MapToHandlerCapability(capability);
            if (requiredFlag is null)
            {
                return new Decision(false, $"Unknown handler capability '{capKey}'.");
            }

            if (!record.Manifest.Capabilities.Contains(requiredFlag.Value))
            {
                return new Decision(
                    false,
                    $"Handler '{record.Manifest.HandlerId}@{record.Manifest.Version}' lacks capability '{requiredFlag.Value}'.");
            }

            if (capKey is "github.mergePr" or "merge.request")
            {
                var mergeOp = record.Manifest.EvaluateOperation(capKey);
                if (!mergeOp.IsAllowed || mergeOp.IsDirectMergeCredential)
                {
                    return new Decision(false, mergeOp.Reason);
                }
            }
        }

        // Verify capability is within the project's granted capability set (trusted base + admin overlay).
        var grantedList = await ResolveGrantedCapabilitiesAsync(record, ct).ConfigureAwait(false);
        if (!IsCapabilityGranted(grantedList, capability))
        {
            return new Decision(
                Allowed: false,
                Reason: $"Capability '{capKey}' is not granted to handler '{record.HandlerId.Value}' in project '{record.ProjectId.Value}'.",
                RequiresOwnerApproval: true);
        }

        return new Decision(true, $"Handler capability '{capKey}' permitted.");
    }

    public async ValueTask<ProtectedPathResult> EvaluateProtectedPathsAsync(
        RoundKey round,
        IReadOnlyList<string> changedPaths,
        CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(changedPaths);
        ct.ThrowIfCancellationRequested();

        var ctx = await _roundStore.GetAsync(round, ct).ConfigureAwait(false);
        ProtectedPathEvaluator evaluator;

        if (ctx is null)
        {
            // Fail closed: evaluate against the full default protected-path set when round context is unknown.
            evaluator = ProtectedPathEvaluator.Default;
        }
        else
        {
            var entry = await GetEffectiveEntryAsync(ctx.ProjectId, ctx.TrustedBase, ct).ConfigureAwait(false);
            evaluator = entry.ProtectedPathEvaluator;
        }

        var evaluation = evaluator.Evaluate(changedPaths);
        var matchedPaths = evaluation.Matches
            .Select(m => m.NormalizedPath)
            .Distinct(StringComparer.Ordinal)
            .ToArray();

        return new ProtectedPathResult(
            Triggered: evaluation.RequiresOwnerApproval,
            MatchedPaths: matchedPaths,
            RequiresOwnerApproval: evaluation.RequiresOwnerApproval);
    }

    public async ValueTask<GrantSet> IssueExecutionGrantsAsync(GrantRequest request, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(request);
        ArgumentNullException.ThrowIfNull(request.Capabilities);
        ct.ThrowIfCancellationRequested();

        var trustLevel = await _peerTrustResolver.GetPeerTrustLevelAsync(request.PeerId, ct).ConfigureAwait(false);
        if (trustLevel is null)
        {
            throw new UnauthorizedAccessException($"Peer '{request.PeerId.Value}' has no trusted capability tier.");
        }

        if (request.RequestedTtl <= TimeSpan.Zero || request.RequestedTtl > PeerCredentialTierGuard.MaxSandboxGrantTtl)
        {
            throw new UnauthorizedAccessException(
                $"Execution grant TTL must be positive and at most {PeerCredentialTierGuard.MaxSandboxGrantTtl.TotalHours}h (requested {request.RequestedTtl}).");
        }

        var tier = PrincipalAuthorizationEvaluator.MapPeerTier(trustLevel.Value);
        var scope = new ExecutionGrantScope(
            request.ProjectId.Value,
            request.ProviderInstanceId.Value,
            request.RunId.Value);

        // Validate every requested capability before issuing any grant (all-or-nothing fail-closed).
        foreach (var capability in request.Capabilities)
        {
            if (capability is null || string.IsNullOrWhiteSpace(capability.Name))
            {
                throw new UnauthorizedAccessException("Execution grant capability must not be empty.");
            }

            var capKey = PolicyTomlParser.FormatCapability(capability);
            var credentialKind = PrincipalAuthorizationEvaluator.MapToGrantCredentialKind(capKey);
            var guardDecision = PeerCredentialTierGuard.Evaluate(
                new CredentialAccessRequest(tier, credentialKind, scope, request.RequestedTtl));

            if (!guardDecision.IsAllowed)
            {
                throw new UnauthorizedAccessException(guardDecision.Reason);
            }
        }

        var generation = await _grantGenerations.NextGenerationAsync(request.ProjectId, request.PeerId, ct)
            .ConfigureAwait(false);
        var issuedAt = _timeProvider.GetUtcNow();
        var expiresAt = issuedAt + request.RequestedTtl;

        var grants = new List<ExecutionGrant>(request.Capabilities.Count);
        foreach (var capability in request.Capabilities)
        {
            grants.Add(new ExecutionGrant(
                GrantId: GrantId.New(),
                PeerId: request.PeerId,
                ProjectId: request.ProjectId,
                ProviderInstanceId: request.ProviderInstanceId,
                RunId: request.RunId,
                Capability: capability,
                Generation: generation,
                IssuedAt: issuedAt,
                ExpiresAt: expiresAt));
        }

        return new GrantSet(grants);
    }

    public async ValueTask<OutboundDecision> AuthorizeOutboundAsync(
        HandlerVersionId handler,
        Uri destination,
        CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();

        if (destination is null || !destination.IsAbsoluteUri)
        {
            return new OutboundDecision(false, "Destination URI must be absolute.", StripSecretHeaders: true, ResolvedAddresses: []);
        }

        var record = await _handlerStore.GetAsync(handler, ct).ConfigureAwait(false);
        if (record is null)
        {
            return new OutboundDecision(false, $"Unknown handler version '{handler.Value}'.", StripSecretHeaders: true, ResolvedAddresses: []);
        }

        if (record.ActivationStatus != HandlerActivationStatus.AutoEnabled)
        {
            return new OutboundDecision(false, $"Handler '{record.HandlerId.Value}' is not active.", StripSecretHeaders: true, ResolvedAddresses: []);
        }

        if (!record.Manifest.Capabilities.Contains(HandlerCapability.HttpFetch))
        {
            return new OutboundDecision(false, $"Handler '{record.HandlerId.Value}' lacks HttpFetch capability.", StripSecretHeaders: true, ResolvedAddresses: []);
        }

        var guards = await ResolveOutboundGuardsAsync(record, ct).ConfigureAwait(false);
        if (guards.IsEmpty)
        {
            return new OutboundDecision(false, "No outbound destinations are allowlisted for this handler.", StripSecretHeaders: true, ResolvedAddresses: []);
        }

        if (!guards.TryGetGuard(destination.Scheme, out var guard))
        {
            return new OutboundDecision(
                false,
                $"Scheme '{destination.Scheme}' is not allowlisted for this handler.",
                StripSecretHeaders: true,
                ResolvedAddresses: []);
        }

        var check = await guard.ValidateAsync(destination, ct).ConfigureAwait(false);
        return new OutboundDecision(
            Allowed: check.IsAllowed,
            Reason: check.IsAllowed ? "Allowed." : (check.Detail ?? check.Reason.ToString()),
            StripSecretHeaders: check.StripSecretHeaders,
            ResolvedAddresses: FormatResolvedAddresses(check.ResolvedAddresses));
    }

    private async ValueTask<EffectivePolicyEntry> GetEffectiveEntryAsync(
        ProjectId project,
        GitRevision trustedBase,
        CancellationToken ct)
    {
        var admin = await _adminStore.GetOverrideAsync(project, ct).ConfigureAwait(false);
        var cacheKey = new PolicyCacheKey(project, trustedBase, admin.Version);

        if (_cache.TryGet(cacheKey, out var cached))
        {
            _latestByProject[project] = cached;
            return cached;
        }

        var rawToml = await _policySource.ReadPolicyTomlAsync(project, trustedBase, ct).ConfigureAwait(false);
        var doc = rawToml is null
            ? PolicyTomlParser.CreateFailClosedDefaults()
            : PolicyTomlParser.Parse(rawToml);

        var evaluator = BuildProtectedPathEvaluator(doc, admin);
        var effectiveMerge = doc.Merge with
        {
            // Emergency freeze is restrictive-wins.
            AutoMerge = !admin.AutoMergeFrozen && (admin.AutoMergeOverride ?? doc.Merge.AutoMerge),
            PreferMergeQueue = admin.PreferMergeQueueOverride ?? doc.Merge.PreferMergeQueue,
            RequireStrictUpToDate = admin.RequireStrictUpToDateOverride ?? doc.Merge.RequireStrictUpToDate,
            RequiredChecks = admin.RequiredChecksOverride is not null
                ? admin.RequiredChecksOverride.ToArray()
                : doc.Merge.RequiredChecks,
        };

        var effectiveTrustGroup = admin.TrustGroupOverride ?? doc.TrustGroup;
        var effectiveHandlerGrants = CopyHandlerGrants(admin.GrantedHandlerCapabilities);
        var effectiveOutbound = MergeOutboundAllowlists(doc.Handlers.OutboundAllowlist, admin.OutboundAllowlistAdditions);

        var digest = PolicyTomlParser.ComputeDigest(
            doc,
            admin,
            effectiveMerge,
            evaluator.EffectivePatterns,
            effectiveTrustGroup,
            effectiveHandlerGrants,
            effectiveOutbound);

        var snapshot = new PolicySnapshot(
            ProjectId: project,
            TrustedBase: trustedBase,
            Digest: digest,
            MergePolicy: effectiveMerge,
            ProtectedPaths: evaluator.EffectivePatterns,
            GrantedHandlerCapabilities: effectiveHandlerGrants,
            OutboundAllowlist: effectiveOutbound,
            TrustGroup: effectiveTrustGroup);

        var entry = new EffectivePolicyEntry(snapshot, doc, admin, evaluator);
        _cache.Set(cacheKey, entry);
        _latestByProject[project] = entry;
        return entry;
    }

    private static ProtectedPathEvaluator BuildProtectedPathEvaluator(
        ParsedPolicyDocument doc,
        AdminPolicyOverride admin)
    {
        if (admin.ProtectedPathsOverride is not null)
        {
            return ProtectedPathEvaluator.Create(
                admin.ProtectedPathsOverride,
                adminAllowEmpty: admin.AllowEmptyProtectedPaths,
                isFromRepositoryConfig: false);
        }

        if (admin.AllowEmptyProtectedPaths && doc.HasEmptyProtectedPathsDeclaration)
        {
            return ProtectedPathEvaluator.Create(
                [],
                adminAllowEmpty: true,
                isFromRepositoryConfig: false);
        }

        return ProtectedPathEvaluator.Create(
            doc.ProtectedPaths,
            adminAllowEmpty: false,
            isFromRepositoryConfig: true);
    }

    private async ValueTask<IReadOnlyList<string>> ResolveGrantedCapabilitiesAsync(
        HandlerManifestRecord record,
        CancellationToken ct)
    {
        var admin = await _adminStore.GetOverrideAsync(record.ProjectId, ct).ConfigureAwait(false);
        if (admin.GrantedHandlerCapabilities is not null &&
            admin.GrantedHandlerCapabilities.TryGetValue(record.HandlerId, out var adminCaps))
        {
            return adminCaps.Select(PolicyTomlParser.FormatCapability).ToArray();
        }

        if (_latestByProject.TryGetValue(record.ProjectId, out var latest))
        {
            return latest.Document.Handlers.GrantedCapabilities;
        }

        return [];
    }

    private async ValueTask<CompiledOutboundGuards> ResolveOutboundGuardsAsync(
        HandlerManifestRecord record,
        CancellationToken ct)
    {
        var admin = await _adminStore.GetOverrideAsync(record.ProjectId, ct).ConfigureAwait(false);
        var hasLatest = _latestByProject.TryGetValue(record.ProjectId, out var latest);

        // Fast path: reuse compiled per-scheme guards cached directly on the active EffectivePolicyEntry.
        if (hasLatest &&
            latest is not null &&
            latest.AdminOverride.Version == admin.Version &&
            record.OutboundAllowlistIds is null)
        {
            return latest.GetOrBuildOutboundGuards(
                _dnsResolver,
                _options.AllowCgnatOutbound,
                _options.MaxOutboundRedirects);
        }

        var cacheKey = new OutboundGuardCacheKey(
            record.ProjectId,
            hasLatest && latest is not null ? latest.Snapshot.TrustedBase : default,
            admin.Version,
            record.OutboundAllowlistIds is null ? default : record.VersionId);

        if (_outboundGuardCache.TryGet(cacheKey, out var cached) &&
            ReferenceEquals(cached.AllowedIds, record.OutboundAllowlistIds))
        {
            return cached.Guards;
        }

        IReadOnlyList<OutboundDestination> effective;
        if (hasLatest && latest is not null && latest.AdminOverride.Version == admin.Version)
        {
            effective = latest.Snapshot.OutboundAllowlist;
        }
        else
        {
            var baseList = hasLatest && latest is not null
                ? latest.Document.Handlers.OutboundAllowlist
                : [];
            effective = MergeOutboundAllowlists(baseList, admin.OutboundAllowlistAdditions);
        }

        var compiled = CompiledOutboundGuards.Build(
            effective,
            record.OutboundAllowlistIds,
            _dnsResolver,
            _options.AllowCgnatOutbound,
            _options.MaxOutboundRedirects);

        _outboundGuardCache.Set(cacheKey, new ScopedOutboundGuards(record.OutboundAllowlistIds, compiled));
        return compiled;
    }

    private static string[] FormatResolvedAddresses(ImmutableArray<IPAddress> addresses)
    {
        if (addresses.IsDefaultOrEmpty)
        {
            return [];
        }

        var formatted = new string[addresses.Length];
        for (var i = 0; i < addresses.Length; i++)
        {
            formatted[i] = addresses[i].ToString();
        }

        return formatted;
    }

    private static HandlerCapability? MapToHandlerCapability(Capability capability)
    {
        var full = PolicyTomlParser.FormatCapability(capability);
        return capability.Name switch
        {
            "emit" or "events.emit" => HandlerCapability.EmitCustomEvent,
            "dispatch" or "specialist.dispatch" => HandlerCapability.DispatchSpecialist,
            "merge.request" or "github.mergePr" => HandlerCapability.RequestMerge,
            "github.comment" or "github.label" or "github.check" => HandlerCapability.CommentPr,
            "notes.read" or "drive.read" => HandlerCapability.ReadDrive,
            "drive.propose" or "drive.write" or "drive.writeNotes" => HandlerCapability.WriteDriveNotes,
            "http" or "http.fetch" => HandlerCapability.HttpFetch,
            "gates.run" => HandlerCapability.RunGates,
            "sandbox.wake" => HandlerCapability.WakeSandbox,
            "bot.askUser" or "bot.postSummary" => HandlerCapability.AskUser,
            _ => full switch
            {
                "merge.request" => HandlerCapability.RequestMerge,
                _ => null,
            },
        };
    }

    private static bool IsCapabilityGranted(IReadOnlyList<string> grants, Capability requested)
    {
        if (grants.Count == 0)
        {
            return false;
        }

        var requestedFull = PolicyTomlParser.FormatCapability(requested);

        foreach (var rawGrant in grants)
        {
            if (string.IsNullOrWhiteSpace(rawGrant))
            {
                continue;
            }

            var grant = rawGrant.Trim();

            // Never let a blanket wildcard bypass reserved emit namespace checks.
            if (grant == "*")
            {
                continue;
            }

            if (string.Equals(grant, requestedFull, StringComparison.Ordinal))
            {
                return true;
            }

            if (string.Equals(grant, "emit:custom.*", StringComparison.Ordinal) &&
                string.Equals(requested.Name, "emit", StringComparison.Ordinal) &&
                requested.Qualifier is { } eventType &&
                eventType.StartsWith(HandlerCapabilityManifest.CustomEventPrefix, StringComparison.Ordinal))
            {
                return true;
            }

            if (grant.EndsWith(".*", StringComparison.Ordinal))
            {
                var prefix = grant[..^1]; // keep trailing '.'
                if (!prefix.StartsWith("emit:", StringComparison.Ordinal) &&
                    requestedFull.StartsWith(prefix, StringComparison.Ordinal))
                {
                    return true;
                }
            }
            else if (grant.EndsWith(":*", StringComparison.Ordinal))
            {
                var prefix = grant[..^1]; // keep trailing ':'
                if (!string.Equals(prefix, "emit:", StringComparison.Ordinal) &&
                    requestedFull.StartsWith(prefix, StringComparison.Ordinal))
                {
                    return true;
                }
            }
        }

        return false;
    }

    private static IReadOnlyDictionary<HandlerId, IReadOnlyList<Capability>> CopyHandlerGrants(
        IReadOnlyDictionary<HandlerId, IReadOnlyList<Capability>>? source)
    {
        if (source is null || source.Count == 0)
        {
            return new Dictionary<HandlerId, IReadOnlyList<Capability>>();
        }

        var copy = new Dictionary<HandlerId, IReadOnlyList<Capability>>(source.Count);
        foreach (var (handlerId, caps) in source)
        {
            copy[handlerId] = caps.ToArray();
        }

        return copy;
    }

    private static IReadOnlyList<OutboundDestination> MergeOutboundAllowlists(
        IReadOnlyList<OutboundDestination> baseList,
        IReadOnlyList<OutboundDestination>? additions)
    {
        if (additions is null || additions.Count == 0)
        {
            return baseList.ToArray();
        }

        return baseList
            .Concat(additions)
            .Distinct()
            .ToArray();
    }

    private readonly record struct PolicyCacheKey(
        ProjectId ProjectId,
        GitRevision TrustedBase,
        long AdminOverlayVersion);

    private readonly record struct OutboundGuardCacheKey(
        ProjectId ProjectId,
        GitRevision TrustedBase,
        long AdminOverlayVersion,
        HandlerVersionId HandlerVersionId);

    private sealed record ScopedOutboundGuards(
        IReadOnlySet<string>? AllowedIds,
        CompiledOutboundGuards Guards);

    private sealed class EffectivePolicyEntry
    {
        private CompiledOutboundGuards? _outboundGuards;

        public EffectivePolicyEntry(
            PolicySnapshot snapshot,
            ParsedPolicyDocument document,
            AdminPolicyOverride adminOverride,
            ProtectedPathEvaluator protectedPathEvaluator)
        {
            Snapshot = snapshot;
            Document = document;
            AdminOverride = adminOverride;
            ProtectedPathEvaluator = protectedPathEvaluator;
        }

        public PolicySnapshot Snapshot { get; }
        public ParsedPolicyDocument Document { get; }
        public AdminPolicyOverride AdminOverride { get; }
        public ProtectedPathEvaluator ProtectedPathEvaluator { get; }

        public CompiledOutboundGuards GetOrBuildOutboundGuards(
            IDnsResolver dnsResolver,
            bool allowCgnatOutbound,
            int maxOutboundRedirects)
        {
            var existing = Volatile.Read(ref _outboundGuards);
            if (existing is not null)
            {
                return existing;
            }

            var built = CompiledOutboundGuards.Build(
                Snapshot.OutboundAllowlist,
                allowedIds: null,
                dnsResolver,
                allowCgnatOutbound,
                maxOutboundRedirects);
            return Interlocked.CompareExchange(ref _outboundGuards, built, null) ?? built;
        }
    }

    private sealed class CompiledOutboundGuards
    {
        public static CompiledOutboundGuards Empty { get; } =
            new(ImmutableDictionary<string, SsrfOutboundGuard>.Empty);

        private readonly ImmutableDictionary<string, SsrfOutboundGuard> _byScheme;

        private CompiledOutboundGuards(ImmutableDictionary<string, SsrfOutboundGuard> byScheme) =>
            _byScheme = byScheme;

        public bool IsEmpty => _byScheme.Count == 0;

        public bool TryGetGuard(string scheme, [NotNullWhen(true)] out SsrfOutboundGuard? guard) =>
            _byScheme.TryGetValue(scheme, out guard);

        public static CompiledOutboundGuards Build(
            IReadOnlyList<OutboundDestination> destinations,
            IReadOnlySet<string>? allowedIds,
            IDnsResolver dnsResolver,
            bool allowCgnatOutbound,
            int maxOutboundRedirects)
        {
            if (destinations.Count == 0)
            {
                return Empty;
            }

            Dictionary<string, List<SsrfAllowlistEntry>>? grouped = null;
            for (var i = 0; i < destinations.Count; i++)
            {
                var destination = destinations[i];
                if (allowedIds is not null && !allowedIds.Contains(destination.AllowlistId))
                {
                    continue;
                }

                grouped ??= new Dictionary<string, List<SsrfAllowlistEntry>>(StringComparer.OrdinalIgnoreCase);
                if (!grouped.TryGetValue(destination.Scheme, out var list))
                {
                    list = [];
                    grouped[destination.Scheme] = list;
                }

                list.Add(new SsrfAllowlistEntry(
                    destination.Host,
                    port: destination.Port,
                    requireHttps: string.Equals(destination.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase),
                    allowRawIp: false,
                    allowCgnat: allowCgnatOutbound));
            }

            if (grouped is null || grouped.Count == 0)
            {
                return Empty;
            }

            var builder = ImmutableDictionary.CreateBuilder<string, SsrfOutboundGuard>(StringComparer.OrdinalIgnoreCase);
            foreach (var (scheme, entries) in grouped)
            {
                builder[scheme] = new SsrfOutboundGuard(
                    entries,
                    dnsResolver,
                    allowCgnatOutbound,
                    maxOutboundRedirects);
            }

            return new CompiledOutboundGuards(builder.ToImmutable());
        }
    }

    private sealed class BoundedLruCache<TKey, TValue>
        where TKey : notnull
        where TValue : class
    {
        private readonly int _maxEntries;
        private readonly Lock _lock = new();
        private readonly Dictionary<TKey, LinkedListNode<CacheSlot>> _entries;
        private readonly LinkedList<CacheSlot> _lru = new();

        public BoundedLruCache(int maxEntries)
        {
            _maxEntries = Math.Max(1, maxEntries);
            _entries = new Dictionary<TKey, LinkedListNode<CacheSlot>>(Math.Min(_maxEntries, 64));
        }

        public bool TryGet(TKey key, [NotNullWhen(true)] out TValue? value)
        {
            lock (_lock)
            {
                if (_entries.TryGetValue(key, out var node))
                {
                    if (!ReferenceEquals(node, _lru.First))
                    {
                        _lru.Remove(node);
                        _lru.AddFirst(node);
                    }

                    value = node.Value.Value;
                    return true;
                }
            }

            value = null;
            return false;
        }

        public void Set(TKey key, TValue value)
        {
            lock (_lock)
            {
                if (_entries.TryGetValue(key, out var existing))
                {
                    existing.Value = new CacheSlot(key, value);
                    if (!ReferenceEquals(existing, _lru.First))
                    {
                        _lru.Remove(existing);
                        _lru.AddFirst(existing);
                    }

                    return;
                }

                if (_entries.Count >= _maxEntries && _lru.Last is { } oldest)
                {
                    _lru.RemoveLast();
                    _entries.Remove(oldest.Value.Key);
                }

                var node = new LinkedListNode<CacheSlot>(new CacheSlot(key, value));
                _lru.AddFirst(node);
                _entries[key] = node;
            }
        }

        private readonly record struct CacheSlot(TKey Key, TValue Value);
    }
}
