using System.Collections.Immutable;
using System.Security.Cryptography;
using Microsoft.Extensions.Logging;
using Noe.Abstractions.Policy;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Secrets.Crypto;
using Noe.Secrets.Masking;

namespace Noe.Secrets.Service;

/// <summary>
/// Admin-side singleton. The host supplies authenticated principals and owns the key ring.
/// For durable storage, persistKey must save each generation by ID in protected storage before publication.
/// </summary>
public sealed partial class VaultService : IVaultService, IDisposable
{
    private static readonly HashSet<string> Reserved = new(StringComparer.OrdinalIgnoreCase)
    {
        "vault_master", "github_app_private_key", "agent37_api_key", "netbird_admin_token"
    };

    private readonly Lock _gate = new();
    private readonly VaultKeyRing _keys;
    private readonly IVaultStore _store;
    private readonly FileVaultKeyRingStore? _keyStore;
    private readonly TimeProvider _clock;
    private readonly IPolicyEngine? _policy;
    private readonly ILogger<VaultService>? _logger;
    private readonly Action<VaultKeyMaterial>? _persistKey;
    private readonly VaultServiceOptions _options;
    private readonly IWorkspaceMembershipChecker? _membership;
    private readonly IVaultScopeOwnership? _scopeOwnership;
    private readonly ITimer _timer;
    private readonly Dictionary<string, string> _masks = new(StringComparer.Ordinal);
    private readonly Dictionary<string, DateTimeOffset> _expiringMasks = new(StringComparer.Ordinal);
    private long _maskRevision;
    private VaultSnapshot _state;
    private bool _disposed;

    /// <summary>
    /// Without an <see cref="IPolicyEngine"/> every authorization fails closed. Register
    /// <see cref="IWorkspaceMembershipChecker"/> and <see cref="IVaultScopeOwnership"/> to re-verify workspace claims.
    /// </summary>
    public VaultService(VaultKeyRing keys, IVaultStore? store = null, TimeProvider? clock = null,
        IPolicyEngine? policy = null, ILogger<VaultService>? logger = null, Action<VaultKeyMaterial>? persistKey = null,
        VaultServiceOptions? options = null, IWorkspaceMembershipChecker? membership = null,
        IVaultScopeOwnership? scopeOwnership = null, FileVaultKeyRingStore? keyStore = null)
    {
        _keys = keys;
        _keyStore = keyStore;
        _store = store ?? new InMemoryVaultStore();
        _clock = clock ?? TimeProvider.System;
        _policy = policy;
        _logger = logger;
        _persistKey = persistKey;
        _options = (options ?? new VaultServiceOptions()).Validate();
        _membership = membership;
        _scopeOwnership = scopeOwnership;

        if (_store.Load() is { } existing)
        {
            VerifyAndRegister(existing);
            _state = existing;
        }
        else
        {
            if (_keyStore is { Initializing: false })
                throw new CryptographicException("Vault snapshot is missing.");
            _state = new(EncryptionSentinel.Seal(keys), ImmutableDictionary<SecretId, VaultRecord>.Empty,
                ImmutableDictionary<PeerId, long>.Empty);
            _persistKey?.Invoke(keys.Active);
            _store.Commit(_state);
            if (_keyStore != null)
                EncryptionSentinel.Verify(keys, _store.Load()?.Sentinel);
        }
        _keyStore?.ConfirmOpen(keys);
        _timer = _clock.CreateTimer(_ => OnDeadline(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
        if (_keyStore != null && keys.OverlapEndsAt != null)
        {
            _committedInventory = Inventory(_state);
            _rotation = new KeyRotator(keys, keys.Active.KeyId, new(_committedInventory.Keys, StringComparer.Ordinal));
            Sweep();
        }
    }

    internal bool IsReady()
    {
        lock (_gate)
        {
            CheckOpen();
            var snapshot = _store.Load();
            if (snapshot is null || _keyStore?.IsCurrent(_keys.Active.KeyId) != true)
                return false;
            EncryptionSentinel.Verify(_keys, snapshot.Sentinel);
            return snapshot.Sentinel.KeyId == _keys.Active.KeyId;
        }
    }

    private void VerifyAndRegister(VaultSnapshot snapshot)
    {
        EncryptionSentinel.Verify(_keys, snapshot.Sentinel);
        var names = new HashSet<(SecretScope, string?, string)>();
        foreach (var (id, row) in snapshot.Records)
        {
            var m = row.Metadata;
            if (id == default || id != m.SecretId || m.Version < 1 || m.KeyId.Value != row.Envelope.KeyId ||
                !ValidName(m.Scope, m.ScopeId, m.Name) || !names.Add((m.Scope, m.ScopeId, m.Name)))
                throw new CryptographicException("Invalid vault inventory.");
            var bytes = Open(row.Identity(), row.Envelope);
            CryptographicOperations.ZeroMemory(bytes);
        }
    }

    private static bool ValidName(SecretScope scope, string? scopeId, string name) =>
        Enum.IsDefined(scope) && (scopeId is null || !string.IsNullOrWhiteSpace(scopeId)) &&
        !string.IsNullOrWhiteSpace(name) && name.Trim() == name;

    /// <summary>
    /// Instance-level administrator: trusted host code, a TrustedAdmin peer, or an owner session the host marked as
    /// <see cref="Principal.IsInstanceAdmin"/>. Only these principals touch global, reserved or admin-only secrets.
    /// </summary>
    private static bool InstanceAdmin(Principal actor) =>
        actor.PeerTrustLevel is null or PeerTrustLevel.TrustedAdmin && actor.Kind switch
        {
            PrincipalKind.System => true,
            PrincipalKind.Peer => actor.PeerId is { } id && id != default &&
                actor.PeerTrustLevel == PeerTrustLevel.TrustedAdmin,
            PrincipalKind.User => UiClaimant(actor) && actor.WorkspaceRole == WorkspaceRole.Owner && actor.IsInstanceAdmin,
            _ => false
        };

    /// <summary>An owner session scoped to one workspace. It administers only secrets that workspace owns.</summary>
    private static bool WorkspaceOwner(Principal actor) =>
        UiClaimant(actor) && actor.WorkspaceRole == WorkspaceRole.Owner && InWorkspace(actor);

    private static bool InWorkspace(Principal actor) => actor.WorkspaceId is { } workspace && workspace != default;

    private static bool UiClaimant(Principal actor) => actor.Kind == PrincipalKind.User &&
        actor.WorkspaceRole is WorkspaceRole.Owner or WorkspaceRole.Collaborator &&
        actor.UserId is { } user && user != default && actor.SessionId is { } session && session != default &&
        actor.PeerTrustLevel is null or PeerTrustLevel.TrustedAdmin;

    private static bool InstanceOnly(SecretScope scope, string name, bool adminOnly) =>
        scope == SecretScope.Global || adminOnly || Reserved.Contains(name);

    /// <summary>Instance administrators reach every row; anyone else only non-global rows their own workspace owns.</summary>
    private static bool MayUse(Principal actor, VaultRecord row) =>
        InstanceAdmin(actor) ||
        (!InstanceOnly(row.Metadata.Scope, row.Metadata.Name, row.AdminOnly) &&
         row.OwnerWorkspaceId is { } owner && InWorkspace(actor) && actor.WorkspaceId == owner);

    /// <summary>Re-checks a workspace-scoped user claim against the registered membership source, if any.</summary>
    private async ValueTask<bool> MembershipConfirmed(Principal actor, CancellationToken ct)
    {
        if (InstanceAdmin(actor) || actor.Kind != PrincipalKind.User)
            return true;
        if (actor is not { UserId: { } user, WorkspaceId: { } workspace, WorkspaceRole: { } role })
            return false;
        if (_membership is null)
            return true;
        var member = await _membership.IsActiveMemberAsync(user, workspace, role, ct).ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        return member;
    }

    /// <summary>
    /// With a registered ownership source, a workspace principal may only target scopes its workspace owns; an unknown
    /// scope (null owner) is refused. Without one, <paramref name="required"/> decides: true fails closed.
    /// </summary>
    private async ValueTask<bool> ScopeOwnedByActor(Principal actor, SecretScope scope, string? scopeId, bool required,
        CancellationToken ct)
    {
        if (InstanceAdmin(actor))
            return true;
        if (_scopeOwnership is null)
            return !required;
        var owner = await _scopeOwnership.GetOwningWorkspaceAsync(scope, scopeId, ct).ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        return owner is { } ws && InWorkspace(actor) && actor.WorkspaceId == ws;
    }

    private bool SteppedUp(Principal actor)
    {
        if (actor.Kind != PrincipalKind.User)
            return true;
        var age = _clock.GetUtcNow() - actor.StepUpVerifiedAt;
        return age >= TimeSpan.Zero && age <= TimeSpan.FromMinutes(10);
    }

    // Fail closed: without a policy engine nothing is authorized (T15-L1).
    private async ValueTask<bool> Allowed(Principal actor, string capability, ResourceRef resource, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (_policy is null)
            return false;
        var decision = await _policy.AuthorizeAsync(actor, new(capability), resource, ct).ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        return decision is { Allowed: true, RequiresStepUp: false, RequiresOwnerApproval: false };
    }

    private static ResourceRef Resource(SecretScope scope, string? scopeId, string? id = null, WorkspaceId? workspace = null) =>
        new("secret", id ?? $"{scope}:{scopeId}",
            scope == SecretScope.Project && ProjectId.TryParse(scopeId, out var project) ? project : null, workspace);

    private static NoeResult<T> Denied<T>() => NoeResult<T>.Failure(NoeErrorCode.PolicyDenied, "Vault access denied.");
    private static NoeResult<T> Missing<T>() => NoeResult<T>.Failure(NoeErrorCode.NotFound, "Vault entry not found.");
    private static NoeResult<T> Invalid<T>() => NoeResult<T>.Failure(NoeErrorCode.ValidationFailed, "Invalid vault request.");

    public async ValueTask<NoeResult<IReadOnlyList<SecretMetadata>>> ListAsync(
        Principal actor, SecretScope scope, string? scopeId, CancellationToken ct)
    {
        var admin = InstanceAdmin(actor);
        if (!(admin || (WorkspaceOwner(actor) && scope != SecretScope.Global)) ||
            !await MembershipConfirmed(actor, ct) ||
            !await Allowed(actor, "vault.list", Resource(scope, scopeId, workspace: admin ? null : actor.WorkspaceId), ct))
            return Denied<IReadOnlyList<SecretMetadata>>();
        lock (_gate)
        {
            CheckOpen();
            return NoeResult<IReadOnlyList<SecretMetadata>>.Success(_state.Records.Values
                .Where(r => r.Metadata.Scope == scope && r.Metadata.ScopeId == scopeId && MayUse(actor, r))
                .Select(r => r.Metadata).OrderBy(m => m.Name, StringComparer.Ordinal).ToArray());
        }
    }

    public ValueTask<NoeResult<SecretMetadata>> WriteAsync(
        Principal actor, SecretScope scope, string? scopeId, string name, ReadOnlyMemory<byte> value, CancellationToken ct) =>
        WriteAsync(actor, scope, scopeId, name, value, false, ct);

    /// <summary>
    /// Upsert by nullable scope and name. Admin-only classification cannot be downgraded by overwriting. Global,
    /// reserved and admin-only secrets need an instance administrator; any other new secret is owned by the writer's
    /// workspace, and only that workspace (or an instance administrator) may overwrite it.
    /// </summary>
    public async ValueTask<NoeResult<SecretMetadata>> WriteAsync(Principal actor, SecretScope scope, string? scopeId,
        string name, ReadOnlyMemory<byte> value, bool adminOnly, CancellationToken ct)
    {
        if (!ValidName(scope, scopeId, name) || value.IsEmpty)
            return Invalid<SecretMetadata>();
        var admin = InstanceAdmin(actor);
        if (!admin && (!UiClaimant(actor) || !InWorkspace(actor) || InstanceOnly(scope, name, adminOnly)))
            return Denied<SecretMetadata>();
        // With a registered IVaultScopeOwnership the target scope must belong to the writer's workspace; an unknown or
        // foreign scope is refused whatever `required` says. Only without an ownership source does a non-admin write
        // stay allowed (for compatibility) and the new row is then owned by the writer's workspace (R-RET15A L7).
        if (!await MembershipConfirmed(actor, ct) ||
            !await ScopeOwnedByActor(actor, scope, scopeId, required: _scopeOwnership is not null, ct) ||
            !await Allowed(actor, "secret.write", Resource(scope, scopeId, workspace: admin ? null : actor.WorkspaceId), ct))
            return Denied<SecretMetadata>();
        lock (_gate)
        {
            CheckOpen();
            var previous = _state.Records.Values.SingleOrDefault(r =>
                r.Metadata.Scope == scope && r.Metadata.ScopeId == scopeId && r.Metadata.Name == name);
            adminOnly |= Reserved.Contains(name) || previous?.AdminOnly == true;
            if (adminOnly && !admin)
                return Denied<SecretMetadata>();
            if (previous != null && !MayUse(actor, previous))
                return Denied<SecretMetadata>();

            // Ownership never moves on overwrite. A new non-global row belongs to the writer's workspace.
            WorkspaceId? owner = previous != null ? previous.OwnerWorkspaceId
                : scope == SecretScope.Global || !InWorkspace(actor) ? null : actor.WorkspaceId;
            var metadata = new SecretMetadata(previous?.Metadata.SecretId ?? SecretId.New(), scope, scopeId, name,
                checked((previous?.Metadata.Version ?? 0) + 1), new(_keys.Active.KeyId), _clock.GetUtcNow());
            var identity = VaultRecord.Identity(metadata, adminOnly, owner);
            var envelope = VaultCipher.Encrypt(_keys, value.Span, identity);
            Commit(_state with
            {
                Records = _state.Records.SetItem(metadata.SecretId, new(metadata, adminOnly, envelope, owner))
            });
            Register(identity, value.Span);
            if (previous != null)
                RemoveRecord(previous);
            return NoeResult<SecretMetadata>.Success(metadata);
        }
    }

    public async ValueTask<NoeResult<bool>> DeleteAsync(
        Principal actor, SecretScope scope, string? scopeId, SecretId secret, CancellationToken ct)
    {
        if (!(InstanceAdmin(actor) || WorkspaceOwner(actor)) || !await MembershipConfirmed(actor, ct))
            return Denied<bool>();
        var located = Locate(actor, scope, scopeId, secret);
        if (!located.IsSuccess)
            return NoeResult<bool>.Failure(located.Error);
        if (!await Allowed(actor, "vault.delete", Resource(scope, scopeId, secret.Value, located.Value), ct))
            return Denied<bool>();
        lock (_gate)
        {
            CheckOpen();
            if (!_state.Records.TryGetValue(secret, out var row) || row.Metadata.Scope != scope || row.Metadata.ScopeId != scopeId)
                return Missing<bool>();
            if (!MayUse(actor, row))
                return Denied<bool>();
            Commit(_state with { Records = _state.Records.Remove(secret) });
            RemoveRecord(row);
            return NoeResult<bool>.Success(true);
        }
    }

    /// <summary>Finds the row and checks ownership before any policy round trip; returns the owning workspace.</summary>
    private NoeResult<WorkspaceId?> Locate(Principal actor, SecretScope scope, string? scopeId, SecretId secret)
    {
        lock (_gate)
        {
            CheckOpen();
            if (!_state.Records.TryGetValue(secret, out var row) || row.Metadata.Scope != scope || row.Metadata.ScopeId != scopeId)
                return Missing<WorkspaceId?>();
            return MayUse(actor, row) ? NoeResult<WorkspaceId?>.Success(row.OwnerWorkspaceId) : Denied<WorkspaceId?>();
        }
    }

    private void RemoveRecord(VaultRecord previous)
    {
        foreach (var (id, grant) in _grants)
            if (grant.SecretId == previous.Metadata.SecretId)
                _grants.Remove(id);
        RetireMask(previous.Identity());
    }

    /// <summary>
    /// A replaced or deleted value can still surface in buffered output, logs or late tool results. Keep masking it for
    /// the grace period, or until the key overlap ends if that is later (T15-L8).
    /// </summary>
    private void RetireMask(string identity)
    {
        if (!_masks.ContainsKey(identity))
            return;
        var until = _clock.GetUtcNow() + _options.RetiredMaskGrace;
        if (_keys.OverlapEndsAt is { } overlap && overlap > until)
            until = overlap;
        if (until <= _clock.GetUtcNow())
        {
            _masks.Remove(identity);
            _expiringMasks.Remove(identity);
            return;
        }
        _expiringMasks[identity] = _expiringMasks.TryGetValue(identity, out var existing) && existing > until ? existing : until;
        ScheduleDeadline();
    }

    public async ValueTask<NoeResult<SecretMetadata>> ReadAsync(Principal actor, SecretScope scope, string? scopeId,
        SecretId secret, Action<ReadOnlySpan<byte>> consume, CancellationToken ct)
    {
        var capability = actor.Kind == PrincipalKind.User ? "secret.reveal" : "secret.read";
        if (!(InstanceAdmin(actor) || WorkspaceOwner(actor)) || !await MembershipConfirmed(actor, ct))
            return Denied<SecretMetadata>();
        var located = Locate(actor, scope, scopeId, secret);
        if (!located.IsSuccess)
            return NoeResult<SecretMetadata>.Failure(located.Error);
        if (!await Allowed(actor, capability, Resource(scope, scopeId, secret.Value, located.Value), ct) || !SteppedUp(actor))
            return Denied<SecretMetadata>();
        byte[] bytes;
        SecretMetadata metadata;
        lock (_gate)
        {
            CheckOpen();
            if (!_state.Records.TryGetValue(secret, out var row) || row.Metadata.Scope != scope || row.Metadata.ScopeId != scopeId)
                return Missing<SecretMetadata>();
            if (!MayUse(actor, row))
                return Denied<SecretMetadata>();
            metadata = row.Metadata;
            if (actor.Kind == PrincipalKind.User)
                _logger?.LogInformation("Vault reveal by {UserId} for {SecretId}", actor.UserId, secret);
            bytes = Open(row.Identity(), row.Envelope);
        }
        return Deliver(bytes, consume, metadata);
    }

    private void Commit(VaultSnapshot next)
    {
        _store.Commit(next);
        _state = next;
    }

    private void Register(string identity, ReadOnlySpan<byte> bytes)
    {
        // The identity includes the record version or the answer digest. Repeated reads of the
        // same immutable value need neither a new plaintext string nor a new streaming stage.
        if (!_masks.ContainsKey(identity))
        {
            _masks.Add(identity, System.Text.Encoding.UTF8.GetString(bytes));
            _maskRevision++;
        }
    }

    private byte[] Open(string identity, EncryptedEnvelope envelope)
    {
        var bytes = VaultCipher.Decrypt(_keys, envelope, identity);
        try
        {
            Register(identity, bytes);
            return bytes;
        }
        catch
        {
            CryptographicOperations.ZeroMemory(bytes);
            throw;
        }
    }

    // Consumer code runs outside the state lock. Its exceptions can contain the entire secret.
    private static NoeResult<T> Deliver<T>(byte[] bytes, Action<ReadOnlySpan<byte>> consume, T result)
    {
        try
        {
            consume(bytes);
            return NoeResult<T>.Success(result);
        }
        catch (Exception)
        {
            return NoeResult<T>.Failure(NoeErrorCode.ValidationFailed, "Secret delivery failed.");
        }
        finally
        {
            CryptographicOperations.ZeroMemory(bytes);
        }
    }

    /// <summary>Create one masker per ordered stream, including registrations made after it opens.</summary>
    public VaultStreamMasker CreateMasker() => new(this);

    internal string[]? MasksSince(ref long revision)
    {
        lock (_gate)
        {
            CheckOpen();
            if (revision == _maskRevision)
                return null;
            revision = _maskRevision;
            return [.. _masks.Values];
        }
    }

    /// <summary>A masker over every value registered right now, including values still inside their retirement grace.</summary>
    public StreamingSecretMasker CreateSnapshotMasker()
    {
        long revision = -1;
        return new(MasksSince(ref revision)!);
    }

    public void Dispose()
    {
        lock (_gate)
        {
            _disposed = true;
            _timer.Dispose();
            _masks.Clear();
            _expiringMasks.Clear();
            _grants.Clear();
            _requests.Clear();
            _answers.Clear();
        }
    }
}
