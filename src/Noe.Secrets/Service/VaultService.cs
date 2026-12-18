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
    private readonly TimeProvider _clock;
    private readonly IPolicyEngine? _policy;
    private readonly ILogger<VaultService>? _logger;
    private readonly Action<VaultKeyMaterial>? _persistKey;
    private readonly ITimer _timer;
    private readonly Dictionary<string, string> _masks = new(StringComparer.Ordinal);
    private readonly Dictionary<string, DateTimeOffset> _expiringMasks = new(StringComparer.Ordinal);
    private long _maskRevision;
    private VaultSnapshot _state;
    private bool _disposed;

    public VaultService(VaultKeyRing keys, IVaultStore? store = null, TimeProvider? clock = null,
        IPolicyEngine? policy = null, ILogger<VaultService>? logger = null, Action<VaultKeyMaterial>? persistKey = null)
    {
        _keys = keys;
        _store = store ?? new InMemoryVaultStore();
        _clock = clock ?? TimeProvider.System;
        _policy = policy;
        _logger = logger;
        _persistKey = persistKey;

        if (_store.Load() is { } existing)
        {
            VerifyAndRegister(existing);
            _state = existing;
        }
        else
        {
            _state = new(EncryptionSentinel.Seal(keys), ImmutableDictionary<SecretId, VaultRecord>.Empty,
                ImmutableDictionary<PeerId, long>.Empty);
            _persistKey?.Invoke(keys.Active);
            _store.Commit(_state);
        }
        _timer = _clock.CreateTimer(_ => OnDeadline(), null, Timeout.InfiniteTimeSpan, Timeout.InfiniteTimeSpan);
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

    private static bool Admin(Principal actor) =>
        actor.PeerTrustLevel is null or PeerTrustLevel.TrustedAdmin && actor.Kind switch
        {
            PrincipalKind.System => true,
            PrincipalKind.Peer => actor.PeerId is { } id && id != default &&
                actor.PeerTrustLevel == PeerTrustLevel.TrustedAdmin,
            PrincipalKind.User => UiClaimant(actor) && actor.WorkspaceRole == WorkspaceRole.Owner,
            _ => false
        };

    private static bool UiClaimant(Principal actor) => actor.Kind == PrincipalKind.User &&
        actor.WorkspaceRole is WorkspaceRole.Owner or WorkspaceRole.Collaborator &&
        actor.UserId is { } user && user != default && actor.SessionId is { } session && session != default &&
        actor.PeerTrustLevel is null or PeerTrustLevel.TrustedAdmin;

    private bool SteppedUp(Principal actor)
    {
        if (actor.Kind != PrincipalKind.User)
            return true;
        var age = _clock.GetUtcNow() - actor.StepUpVerifiedAt;
        return age >= TimeSpan.Zero && age <= TimeSpan.FromMinutes(10);
    }

    private async ValueTask<bool> Allowed(Principal actor, string capability, ResourceRef resource, CancellationToken ct)
    {
        ct.ThrowIfCancellationRequested();
        if (_policy is null)
            return true;
        var decision = await _policy.AuthorizeAsync(actor, new(capability), resource, ct).ConfigureAwait(false);
        ct.ThrowIfCancellationRequested();
        return decision is { Allowed: true, RequiresStepUp: false, RequiresOwnerApproval: false };
    }

    private static ResourceRef Resource(SecretScope scope, string? scopeId, string? id = null) =>
        new("secret", id ?? $"{scope}:{scopeId}",
            scope == SecretScope.Project && ProjectId.TryParse(scopeId, out var project) ? project : null);

    private static NoeResult<T> Denied<T>() => NoeResult<T>.Failure(NoeErrorCode.PolicyDenied, "Vault access denied.");
    private static NoeResult<T> Missing<T>() => NoeResult<T>.Failure(NoeErrorCode.NotFound, "Vault entry not found.");
    private static NoeResult<T> Invalid<T>() => NoeResult<T>.Failure(NoeErrorCode.ValidationFailed, "Invalid vault request.");

    public async ValueTask<NoeResult<IReadOnlyList<SecretMetadata>>> ListAsync(
        Principal actor, SecretScope scope, string? scopeId, CancellationToken ct)
    {
        if (!Admin(actor) || !await Allowed(actor, "vault.list", Resource(scope, scopeId), ct))
            return Denied<IReadOnlyList<SecretMetadata>>();
        lock (_gate)
        {
            CheckOpen();
            return NoeResult<IReadOnlyList<SecretMetadata>>.Success(_state.Records.Values.Select(r => r.Metadata)
                .Where(m => m.Scope == scope && m.ScopeId == scopeId).OrderBy(m => m.Name, StringComparer.Ordinal).ToArray());
        }
    }

    public ValueTask<NoeResult<SecretMetadata>> WriteAsync(
        Principal actor, SecretScope scope, string? scopeId, string name, ReadOnlyMemory<byte> value, CancellationToken ct) =>
        WriteAsync(actor, scope, scopeId, name, value, false, ct);

    /// <summary>Upsert by nullable scope and name. Admin-only classification cannot be downgraded by overwriting.</summary>
    public async ValueTask<NoeResult<SecretMetadata>> WriteAsync(Principal actor, SecretScope scope, string? scopeId,
        string name, ReadOnlyMemory<byte> value, bool adminOnly, CancellationToken ct)
    {
        if (!ValidName(scope, scopeId, name) || value.IsEmpty)
            return Invalid<SecretMetadata>();
        if (!(Admin(actor) || UiClaimant(actor)) || !await Allowed(actor, "secret.write", Resource(scope, scopeId), ct))
            return Denied<SecretMetadata>();
        lock (_gate)
        {
            CheckOpen();
            var previous = _state.Records.Values.SingleOrDefault(r =>
                r.Metadata.Scope == scope && r.Metadata.ScopeId == scopeId && r.Metadata.Name == name);
            adminOnly |= Reserved.Contains(name) || previous?.AdminOnly == true;
            if (adminOnly && !Admin(actor))
                return Denied<SecretMetadata>();

            var metadata = new SecretMetadata(previous?.Metadata.SecretId ?? SecretId.New(), scope, scopeId, name,
                checked((previous?.Metadata.Version ?? 0) + 1), new(_keys.Active.KeyId), _clock.GetUtcNow());
            var identity = VaultRecord.Identity(metadata, adminOnly);
            var envelope = VaultCipher.Encrypt(_keys, value.Span, identity);
            Commit(_state with { Records = _state.Records.SetItem(metadata.SecretId, new(metadata, adminOnly, envelope)) });
            Register(identity, value.Span);
            if (previous != null)
                RemoveRecord(previous);
            return NoeResult<SecretMetadata>.Success(metadata);
        }
    }

    public async ValueTask<NoeResult<bool>> DeleteAsync(
        Principal actor, SecretScope scope, string? scopeId, SecretId secret, CancellationToken ct)
    {
        if (!Admin(actor) || !await Allowed(actor, "vault.delete", Resource(scope, scopeId, secret.Value), ct))
            return Denied<bool>();
        lock (_gate)
        {
            CheckOpen();
            if (!_state.Records.TryGetValue(secret, out var row) || row.Metadata.Scope != scope || row.Metadata.ScopeId != scopeId)
                return Missing<bool>();
            Commit(_state with { Records = _state.Records.Remove(secret) });
            RemoveRecord(row);
            return NoeResult<bool>.Success(true);
        }
    }

    private void RemoveRecord(VaultRecord previous)
    {
        foreach (var (id, grant) in _grants)
            if (grant.SecretId == previous.Metadata.SecretId)
                _grants.Remove(id);
        if (_keys.OverlapEndsAt is { } until)
            _expiringMasks[previous.Identity()] = until;
        else
            _masks.Remove(previous.Identity());
    }

    public async ValueTask<NoeResult<SecretMetadata>> ReadAsync(Principal actor, SecretScope scope, string? scopeId,
        SecretId secret, Action<ReadOnlySpan<byte>> consume, CancellationToken ct)
    {
        var capability = actor.Kind == PrincipalKind.User ? "secret.reveal" : "secret.read";
        if (!Admin(actor) || !await Allowed(actor, capability, Resource(scope, scopeId, secret.Value), ct) || !SteppedUp(actor))
            return Denied<SecretMetadata>();
        byte[] bytes;
        SecretMetadata metadata;
        lock (_gate)
        {
            CheckOpen();
            if (!_state.Records.TryGetValue(secret, out var row) || row.Metadata.Scope != scope || row.Metadata.ScopeId != scopeId)
                return Missing<SecretMetadata>();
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

    internal StreamingSecretMasker CreateSnapshotMasker()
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
            _grants.Clear();
            _requests.Clear();
            _answers.Clear();
        }
    }
}
