using System.Collections.Concurrent;
using System.Collections.Immutable;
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
    /// <summary>
    /// Matched case-insensitively against both the full capability key and its base name (the part before any
    /// <c>:qualifier</c>), so <c>Secret.Reveal</c> or <c>secret.reveal:db_password</c> still require step-up. Use
    /// <see cref="IsStepUpCapability"/> rather than reading this set directly (R-REAUDITLAST H1).
    /// </summary>
    private static readonly ImmutableHashSet<string> StepUpCapabilities = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "authority.recover",
        "authority.transfer",
        "secret.rotate",
        "secret.reveal",
        "peer.revoke",
        "peer.retire",
        "policy.unfreeze",
        "policy.edit",
        "ledger.resolve",
        "member.role.set",
    }.ToImmutableHashSet(StringComparer.OrdinalIgnoreCase);

    /// <summary>Instance-wide capability prefixes: the authority term and the peer fleet (R-RET15A M3).</summary>
    private static readonly ImmutableArray<string> InstanceLevelPrefixes = ["authority.", "peer."];

    /// <summary>Instance-wide capabilities, matched like <see cref="StepUpCapabilities"/> (R-RET15A M3).</summary>
    private static readonly ImmutableHashSet<string> InstanceLevelExact = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
    {
        "secret.rotate",
    }.ToImmutableHashSet(StringComparer.OrdinalIgnoreCase);

    private static readonly ImmutableHashSet<string> CollaboratorDeniedPrefixes = new HashSet<string>(StringComparer.Ordinal)
    {
        "authority.",
        "peer.",
        "member.",
        "credential.",
        "vault.",
        "policy.",
        "invite.",
    }.ToImmutableHashSet(StringComparer.Ordinal);

    private static readonly ImmutableHashSet<string> CollaboratorAllowedExact = new HashSet<string>(StringComparer.Ordinal)
    {
        "secret.write",
        "needs_you.claim",
        "needs_you.answer",
        "needs_you.release",
        "drive.propose",
        "merge.request",
        "gates.run",
    }.ToImmutableHashSet(StringComparer.Ordinal);

    private static readonly ImmutableHashSet<string> CollaboratorAllowedPrefixes = new HashSet<string>(StringComparer.Ordinal)
    {
        "project.",
        "workspace.",
        "thread.",
        "run.",
        "chat.",
        "aside.",
        "notes.",
        "drive.read",
        "dispatch:",
        "bot.",
        "github.comment",
        "github.label",
        "github.check",
    }.ToImmutableHashSet(StringComparer.Ordinal);

    private static readonly ImmutableHashSet<string> ViewerDeniedPrefixes = new HashSet<string>(StringComparer.Ordinal)
    {
        "secret.",
        "vault.",
        "credential.",
        "authority.",
        "peer.",
        "policy.",
        "member.",
        "invite.",
        "merge.",
    }.ToImmutableHashSet(StringComparer.Ordinal);

    private static readonly ImmutableHashSet<string> WorkerAllowedCapabilities = new HashSet<string>(StringComparer.Ordinal)
    {
        "run.execute",
        "thread.execute",
        "journal.append",
        "evidence.submit",
        "gates.run",
        "credential.assigned_provider",
        "credential.execution_grant",
        "provider.grant",
    }.ToImmutableHashSet(StringComparer.Ordinal);

    private static readonly ImmutableHashSet<string> SandboxAllowedCapabilities = new HashSet<string>(StringComparer.Ordinal)
    {
        "run.execute",
        "journal.append",
        "evidence.submit",
        "gates.run",
        "credential.execution_grant",
    }.ToImmutableHashSet(StringComparer.Ordinal);

    private static readonly ImmutableHashSet<string> SpecialistAllowedCapabilities = new HashSet<string>(StringComparer.Ordinal)
    {
        "run.execute",
        "gates.run",
        "journal.append",
        "evidence.submit",
        "notes.read",
        "drive.read",
        "drive.propose",
        "bot.askUser",
        "bot.postSummary",
        "merge.request",
    }.ToImmutableHashSet(StringComparer.Ordinal);

    private readonly ITrustedPolicySource _policySource;
    private readonly IAdminPolicyStore _adminStore;
    private readonly IHandlerManifestStore _handlerStore;
    private readonly IRoundPolicyContextStore _roundStore;
    private readonly IPeerTrustResolver _peerTrustResolver;
    private readonly IGrantGenerationProvider _grantGenerations;
    private readonly IDnsResolver _dnsResolver;
    private readonly TimeProvider _timeProvider;
    private readonly PolicyEngineOptions _options;

    private readonly ConcurrentDictionary<PolicyCacheKey, EffectivePolicyEntry> _cache = new();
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
            PrincipalKind.User => AuthorizeUser(principal, capKey, resource),
            PrincipalKind.Peer => AuthorizePeer(principal, capKey),
            PrincipalKind.Handler => principal.HandlerVersionId is { } handlerVersion
                ? await AuthorizeHandlerAsync(handlerVersion, capability, resource, ct).ConfigureAwait(false)
                : new Decision(false, "Handler principal is missing HandlerVersionId."),
            PrincipalKind.System => AuthorizeSystem(capKey),
            PrincipalKind.Specialist => AuthorizeSpecialist(principal, capKey),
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

        var tier = MapPeerTier(trustLevel.Value);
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
            var credentialKind = MapToGrantCredentialKind(capKey);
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

        var allowlist = await ResolveOutboundAllowlistAsync(record, ct).ConfigureAwait(false);
        if (allowlist.Count == 0)
        {
            return new OutboundDecision(false, "No outbound destinations are allowlisted for this handler.", StripSecretHeaders: true, ResolvedAddresses: []);
        }

        var schemeFiltered = allowlist
            .Where(d => string.Equals(d.Scheme, destination.Scheme, StringComparison.OrdinalIgnoreCase))
            .ToArray();

        if (schemeFiltered.Length == 0)
        {
            return new OutboundDecision(
                false,
                $"Scheme '{destination.Scheme}' is not allowlisted for this handler.",
                StripSecretHeaders: true,
                ResolvedAddresses: []);
        }

        var entries = schemeFiltered.Select(d => new SsrfAllowlistEntry(
            d.Host,
            port: d.Port,
            requireHttps: string.Equals(d.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase),
            allowRawIp: false,
            allowCgnat: _options.AllowCgnatOutbound));

        var guard = new SsrfOutboundGuard(
            entries,
            _dnsResolver,
            _options.AllowCgnatOutbound,
            _options.MaxOutboundRedirects);

        var check = await guard.ValidateAsync(destination, ct).ConfigureAwait(false);
        return new OutboundDecision(
            Allowed: check.IsAllowed,
            Reason: check.IsAllowed ? "Allowed." : (check.Detail ?? check.Reason.ToString()),
            StripSecretHeaders: check.StripSecretHeaders,
            ResolvedAddresses: check.ResolvedAddresses.Select(ip => ip.ToString()).ToArray());
    }

    private async ValueTask<EffectivePolicyEntry> GetEffectiveEntryAsync(
        ProjectId project,
        GitRevision trustedBase,
        CancellationToken ct)
    {
        var admin = await _adminStore.GetOverrideAsync(project, ct).ConfigureAwait(false);
        var cacheKey = new PolicyCacheKey(project, trustedBase, admin.Version);

        if (_cache.TryGetValue(cacheKey, out var cached))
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
        _cache[cacheKey] = entry;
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

    private async ValueTask<IReadOnlyList<OutboundDestination>> ResolveOutboundAllowlistAsync(
        HandlerManifestRecord record,
        CancellationToken ct)
    {
        var admin = await _adminStore.GetOverrideAsync(record.ProjectId, ct).ConfigureAwait(false);
        var baseList = _latestByProject.TryGetValue(record.ProjectId, out var latest)
            ? latest.Document.Handlers.OutboundAllowlist
            : [];

        var merged = MergeOutboundAllowlists(baseList, admin.OutboundAllowlistAdditions);
        if (record.OutboundAllowlistIds is { } allowedIds)
        {
            return merged.Where(d => allowedIds.Contains(d.AllowlistId)).ToArray();
        }

        return merged;
    }

    private Decision AuthorizeUser(Principal principal, string capKey, ResourceRef resource)
    {
        if (principal.WorkspaceRole is not { } role)
        {
            return new Decision(false, "User principal is missing WorkspaceRole.");
        }

        // A workspace role means nothing without its workspace: a role carried by a principal resolved for no
        // workspace grants nothing, even on resources that name none (R-RET15A M3).
        if (!principal.IsInstanceAdmin && (principal.WorkspaceId is not { } principalWorkspace || principalWorkspace == default))
        {
            return new Decision(false, $"User principal has WorkspaceRole '{role}' but no workspace, so it cannot exercise '{capKey}'.");
        }

        // A workspace role means nothing outside its workspace. Only an instance administrator crosses workspaces.
        if (resource.WorkspaceId is { } resourceWorkspace && !principal.IsInWorkspace(resourceWorkspace))
        {
            return new Decision(false, $"User principal is not scoped to workspace '{resourceWorkspace.Value}' for '{capKey}'.");
        }

        // Instance-level operations on a resource that belongs to no workspace (the authority term, the peer fleet,
        // vault key rotation, instance credentials) are not any workspace owner's to perform (R-RET15A M3).
        if (resource.WorkspaceId is null && !principal.IsInstanceAdmin && IsInstanceLevelCapability(capKey))
        {
            return new Decision(false, $"Only an instance administrator may exercise instance-level '{capKey}'.");
        }

        if (IsStepUpCapability(capKey))
        {
            if (role != WorkspaceRole.Owner)
            {
                return new Decision(false, $"Only workspace owners may perform '{capKey}'.");
            }

            if (!IsStepUpValid(principal.StepUpVerifiedAt))
            {
                return new Decision(
                    Allowed: false,
                    Reason: $"Step-up authentication within {_options.StepUpWindow.TotalMinutes:0} minutes is required for '{capKey}'.",
                    RequiresStepUp: true);
            }

            return new Decision(true, $"Owner step-up verified for '{capKey}'.");
        }

        return role switch
        {
            WorkspaceRole.Owner => new Decision(true, $"Owner permitted for '{capKey}'."),
            WorkspaceRole.Collaborator => AuthorizeCollaborator(capKey),
            WorkspaceRole.Viewer => AuthorizeViewer(capKey),
            _ => new Decision(false, $"Unknown workspace role '{role}'."),
        };
    }

    /// <summary>
    /// Capabilities that act on the whole instance rather than one workspace: everything under
    /// <see cref="InstanceLevelPrefixes"/>, the exact keys in <see cref="InstanceLevelExact"/>, and the instance
    /// admin credentials (vault master key, GitHub App key, Agent37 and NetBird admin keys).
    /// </summary>
    private static bool IsInstanceLevelCapability(string capKey) =>
        InstanceLevelExact.Contains(capKey.Trim())
        || InstanceLevelExact.Contains(CapabilityBaseName(capKey))
        || InstanceLevelPrefixes.Any(p => capKey.TrimStart().StartsWith(p, StringComparison.OrdinalIgnoreCase))
        || (TryMapAdminCredentialKind(capKey, out var kind) && kind != CredentialKind.AssignedProjectProviderGrant);

    /// <summary>
    /// The capability name without its <c>:qualifier</c> and surrounding whitespace. Deny-side checks (step-up,
    /// instance-level, admin credentials, role deny prefixes) match it case-insensitively so qualifying or re-casing a
    /// privileged capability cannot slip past them; allow-side lists keep exact matching and so fail closed.
    /// </summary>
    private static string CapabilityBaseName(string capKey)
    {
        var separator = capKey.IndexOf(':', StringComparison.Ordinal);
        return (separator < 0 ? capKey : capKey[..separator]).Trim();
    }

    private static bool IsStepUpCapability(string capKey) =>
        StepUpCapabilities.Contains(capKey.Trim()) || StepUpCapabilities.Contains(CapabilityBaseName(capKey));

    private static bool StartsWithAny(ImmutableHashSet<string> prefixes, string capKey)
    {
        var trimmed = capKey.TrimStart();
        return prefixes.Any(p => trimmed.StartsWith(p, StringComparison.OrdinalIgnoreCase));
    }

    private static Decision AuthorizeCollaborator(string capKey)
    {
        if (StartsWithAny(CollaboratorDeniedPrefixes, capKey))
        {
            return new Decision(false, $"Collaborators cannot exercise '{capKey}'.");
        }

        if (CollaboratorAllowedExact.Contains(capKey) ||
            CollaboratorAllowedPrefixes.Any(p => capKey.StartsWith(p, StringComparison.Ordinal)))
        {
            return new Decision(true, $"Collaborator permitted for '{capKey}'.");
        }

        return new Decision(false, $"Capability '{capKey}' is not granted to collaborators.");
    }

    private static Decision AuthorizeViewer(string capKey)
    {
        if (StartsWithAny(ViewerDeniedPrefixes, capKey))
        {
            return new Decision(false, $"Viewers cannot exercise '{capKey}'.");
        }

        var isReadOnly = capKey.EndsWith(".read", StringComparison.Ordinal)
            || capKey.EndsWith(".list", StringComparison.Ordinal)
            || capKey.EndsWith(".view", StringComparison.Ordinal)
            || capKey.EndsWith(".get", StringComparison.Ordinal);

        return isReadOnly
            ? new Decision(true, $"Viewer read-only access permitted for '{capKey}'.")
            : new Decision(false, $"Viewers have read-only access and cannot exercise '{capKey}'.");
    }

    private Decision AuthorizePeer(Principal principal, string capKey)
    {
        if (principal.PeerTrustLevel is not { } trustLevel)
        {
            return new Decision(false, "Peer principal is missing PeerTrustLevel.");
        }

        var tier = MapPeerTier(trustLevel);

        if (TryMapAdminCredentialKind(capKey, out var credentialKind))
        {
            var guard = PeerCredentialTierGuard.Evaluate(tier, credentialKind);
            return new Decision(guard.IsAllowed, guard.Reason);
        }

        if (IsStepUpCapability(capKey))
        {
            if (trustLevel != PeerTrustLevel.TrustedAdmin)
            {
                return new Decision(false, $"Peer tier '{trustLevel}' cannot exercise privileged capability '{capKey}'.");
            }

            if (!IsStepUpValid(principal.StepUpVerifiedAt))
            {
                return new Decision(
                    Allowed: false,
                    Reason: $"Step-up authentication required for '{capKey}'.",
                    RequiresStepUp: true);
            }

            return new Decision(true, $"TrustedAdmin peer permitted for '{capKey}'.");
        }

        return trustLevel switch
        {
            PeerTrustLevel.TrustedAdmin => new Decision(true, $"TrustedAdmin peer permitted for '{capKey}'."),
            PeerTrustLevel.Worker => WorkerAllowedCapabilities.Contains(capKey)
                ? new Decision(true, $"Worker peer permitted for '{capKey}'.")
                : new Decision(false, $"Worker peer is not permitted to exercise '{capKey}'."),
            PeerTrustLevel.Sandbox => principal.RunId is not null && SandboxAllowedCapabilities.Contains(capKey)
                ? new Decision(true, $"Sandbox peer permitted for scoped capability '{capKey}'.")
                : new Decision(false, $"Sandbox peer is not permitted to exercise '{capKey}'."),
            _ => new Decision(false, $"Unknown peer trust level '{trustLevel}'."),
        };
    }

    private static Decision AuthorizeSystem(string capKey)
    {
        if (IsStepUpCapability(capKey))
        {
            return new Decision(
                Allowed: false,
                Reason: $"Privileged capability '{capKey}' requires an owner with step-up authentication.",
                RequiresStepUp: true);
        }

        return new Decision(true, $"System principal permitted for '{capKey}'.");
    }

    private static Decision AuthorizeSpecialist(Principal principal, string capKey)
    {
        if (principal.RunId is null)
        {
            return new Decision(false, "Specialist principal requires a RunId.");
        }

        if (IsStepUpCapability(capKey) || TryMapAdminCredentialKind(capKey, out _))
        {
            return new Decision(false, $"Specialist cannot exercise privileged capability '{capKey}'.");
        }

        return SpecialistAllowedCapabilities.Contains(capKey)
            ? new Decision(true, $"Specialist permitted for '{capKey}'.")
            : new Decision(false, $"Specialist is not permitted to exercise '{capKey}'.");
    }

    private bool IsStepUpValid(DateTimeOffset? stepUpVerifiedAt)
    {
        if (stepUpVerifiedAt is not { } verifiedAt)
        {
            return false;
        }

        var now = _timeProvider.GetUtcNow();
        var age = now - verifiedAt;
        return age >= TimeSpan.FromMinutes(-1) && age <= _options.StepUpWindow;
    }

    private static PeerCapabilityTier MapPeerTier(PeerTrustLevel level) => level switch
    {
        PeerTrustLevel.TrustedAdmin => PeerCapabilityTier.TrustedAdmin,
        PeerTrustLevel.Worker => PeerCapabilityTier.Worker,
        PeerTrustLevel.Sandbox => PeerCapabilityTier.Sandbox,
        _ => throw new UnauthorizedAccessException($"Unknown peer trust level '{level}'."),
    };

    private static bool TryMapAdminCredentialKind(string capKey, out CredentialKind kind)
    {
        // Qualified or re-cased spellings map like the bare name (R-REAUDITLAST H1).
        switch (CapabilityBaseName(capKey).ToLowerInvariant())
        {
            case "credential.vault":
            case "credential.vault_key":
            case "vault.key":
            case "secret.vault_key":
                kind = CredentialKind.VaultMasterKey;
                return true;
            case "credential.github_app":
            case "credential.github_app_key":
            case "github.app_key":
                kind = CredentialKind.GitHubAppPrivateKey;
                return true;
            case "credential.agent37":
            case "credential.agent37_key":
            case "agent37.workspace_key":
                kind = CredentialKind.Agent37WorkspaceKey;
                return true;
            case "credential.netbird_admin":
            case "credential.netbird_admin_key":
            case "netbird.admin_key":
                kind = CredentialKind.NetBirdAdminKey;
                return true;
            case "credential.assigned_provider":
            case "provider.grant":
                kind = CredentialKind.AssignedProjectProviderGrant;
                return true;
            default:
                kind = default;
                return false;
        }
    }

    private static CredentialKind MapToGrantCredentialKind(string capKey) =>
        TryMapAdminCredentialKind(capKey, out var mapped)
            ? mapped
            : CredentialKind.ShortLivedExecutionGrant;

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

    private sealed record EffectivePolicyEntry(
        PolicySnapshot Snapshot,
        ParsedPolicyDocument Document,
        AdminPolicyOverride AdminOverride,
        ProtectedPathEvaluator ProtectedPathEvaluator);
}
