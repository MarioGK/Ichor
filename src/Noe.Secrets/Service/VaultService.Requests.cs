using System.Buffers;
using System.Security.Cryptography;
using System.Text;
using Noe.Contracts.Policy;
using Noe.Primitives;
using Noe.Secrets.Crypto;

namespace Noe.Secrets.Service;

/// <summary>Captured from the trusted claim, before accepting an answer from the UI.</summary>
public sealed record SecretRequestTarget(RequestId RequestId, long Version, UserId Claimant, SessionId SessionId,
    ProjectId ProjectId, string Operation, ThreadId TargetThreadId, RunId TargetRunId, PeerId TargetPeerId,
    DateTimeOffset ExpiresAt)
{
    internal SecretRequestBinding Binding(string reference) =>
        new(reference, RequestId, SessionId, ProjectId, Operation,
            FormattableString.Invariant($"thread:{TargetThreadId.Value.Length}:{TargetThreadId}:run:{TargetRunId}"),
            TargetPeerId, ExpiresAt);
}

public sealed partial class VaultService
{
    private sealed record Request(SecretRequestTarget Target, string? Hash = null);
    private sealed record Answer(RequestId RequestId, EncryptedEnvelope Envelope);

    // The request keeps a tombstone until expiry so a second fulfillment cannot mint a fresh handle.
    private readonly Dictionary<RequestId, Request> _requests = [];
    private readonly Dictionary<string, Answer> _answers = new(StringComparer.Ordinal);

    public async ValueTask<NoeResult<SecretRequestBinding>> CreateSecretRequestBindingAsync(
        Principal actor, SecretRequestTarget target, CancellationToken ct)
    {
        // A workspace owner may only open requests for projects a registered ownership source places in its workspace.
        if (!(InstanceAdmin(actor) || WorkspaceOwner(actor)) || !await MembershipConfirmed(actor, ct) ||
            !await ScopeOwnedByActor(actor, SecretScope.Project, target.ProjectId.Value, required: true, ct) ||
            !await Allowed(actor, "vault.request", new("request", target.RequestId.Value, target.ProjectId,
                InstanceAdmin(actor) ? null : actor.WorkspaceId), ct))
            return Denied<SecretRequestBinding>();
        if (target.RequestId == default || target.Version < 1 || target.Claimant == default ||
            target.SessionId == default || target.ProjectId == default || string.IsNullOrWhiteSpace(target.Operation) ||
            target.TargetThreadId == default || target.TargetRunId == default || target.TargetPeerId == default)
            return Invalid<SecretRequestBinding>();

        lock (_gate)
        {
            CheckOpen();
            if (target.ExpiresAt <= _clock.GetUtcNow())
                return Invalid<SecretRequestBinding>();
            if (!_requests.TryAdd(target.RequestId, new(target)))
                return NoeResult<SecretRequestBinding>.Failure(NoeErrorCode.Conflict, "Request already bound.");
            ScheduleDeadline();
            return NoeResult<SecretRequestBinding>.Success(target.Binding(string.Empty));
        }
    }

    public async ValueTask<NoeResult<string>> FulfillSecretRequestAsync(Principal actor, RequestId request,
        long expectedVersion, ReadOnlyMemory<byte> value, CancellationToken ct)
    {
        var bound = await BindSecretRequestAsync(actor, request, expectedVersion, value, ct);
        return bound.IsSuccess ? NoeResult<string>.Success(bound.Value.RefId) : NoeResult<string>.Failure(bound.Error);
    }

    public async ValueTask<NoeResult<SecretRequestBinding>> BindSecretRequestAsync(
        Principal actor, RequestId request, long expectedVersion, ReadOnlyMemory<byte> value, CancellationToken ct)
    {
        // A claimant's workspace role is re-verified like every other vault entry point (R-RET15A L7).
        if (!UiClaimant(actor) || value.IsEmpty || !await MembershipConfirmed(actor, ct))
            return Denied<SecretRequestBinding>();

        Request pending;
        lock (_gate)
        {
            CheckOpen();
            if (!_requests.TryGetValue(request, out var found) || found.Hash != null)
                return Missing<SecretRequestBinding>();
            pending = found;
        }

        var target = pending.Target;
        if (target.Claimant != actor.UserId || target.SessionId != actor.SessionId || target.Version != expectedVersion ||
            !await Allowed(actor, "needs_you.answer", new("request", request.Value, target.ProjectId), ct))
            return Denied<SecretRequestBinding>();

        lock (_gate)
        {
            CheckOpen();
            if (!ReferenceEquals(_requests.GetValueOrDefault(request), pending) || target.ExpiresAt <= _clock.GetUtcNow())
                return Missing<SecretRequestBinding>();

            Span<byte> randomBytes = stackalloc byte[32];
            RandomNumberGenerator.Fill(randomBytes);
            var reference = Convert.ToHexStringLower(randomBytes);
            var hash = ReferenceHash(reference);
            var identity = AnswerIdentity(hash);
            var envelope = VaultCipher.Encrypt(_keys, value.Span, identity);
            Register(identity, value.Span);
            _answers.Add(hash, new(request, envelope));
            _requests[request] = pending with { Hash = hash };
            return NoeResult<SecretRequestBinding>.Success(target.Binding(reference));
        }
    }

    private static string AnswerIdentity(string hash) => $"request_secret:{hash}";
    private static string ReferenceHash(string reference)
    {
        Span<byte> hash = stackalloc byte[SHA256.HashSizeInBytes];
        int byteCount = Encoding.UTF8.GetByteCount(reference);
        if (byteCount <= 256)
        {
            Span<byte> utf8 = stackalloc byte[byteCount];
            Encoding.UTF8.GetBytes(reference, utf8);
            SHA256.HashData(utf8, hash);
        }
        else
        {
            byte[] rented = ArrayPool<byte>.Shared.Rent(byteCount);
            try
            {
                int written = Encoding.UTF8.GetBytes(reference, rented);
                SHA256.HashData(rented.AsSpan(0, written), hash);
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(rented);
            }
        }

        return Convert.ToHexStringLower(hash);
    }

    public ValueTask<NoeResult<bool>> ConsumeSecretRequestAsync(
        Principal consumer, SecretRequestBinding binding, Action<ReadOnlySpan<byte>> consume, CancellationToken ct) =>
        ConsumeAsync(consumer, binding.RefId, binding, null, consume, ct);

    /// <summary>For an opaque handle, the authenticated peer supplies its current run and thread.</summary>
    public ValueTask<NoeResult<bool>> ConsumeSecretRequestAsync(Principal consumer, string oneUseRef,
        ThreadId expectedThreadId, Action<ReadOnlySpan<byte>> consume, CancellationToken ct) =>
        ConsumeAsync(consumer, oneUseRef, null, expectedThreadId, consume, ct);

    private async ValueTask<NoeResult<bool>> ConsumeAsync(Principal consumer, string reference,
        SecretRequestBinding? binding, ThreadId? expectedThreadId, Action<ReadOnlySpan<byte>> consume, CancellationToken ct)
    {
        if (reference is not { Length: 64 } || consumer.Kind != PrincipalKind.Peer ||
            consumer.PeerTrustLevel is not { } tier || !Enum.IsDefined(tier))
            return Denied<bool>();

        var hash = ReferenceHash(reference);
        SecretRequestTarget target;
        lock (_gate)
        {
            CheckOpen();
            if (!_answers.TryGetValue(hash, out var answer))
                return Missing<bool>();
            target = _requests[answer.RequestId].Target;
        }
        if (consumer.PeerId != target.TargetPeerId || consumer.RunId != target.TargetRunId ||
            (binding != null ? target.Binding(reference) != binding : target.TargetThreadId != expectedThreadId) ||
            !await Allowed(consumer, "credential.execution_grant", new("request", target.RequestId.Value, target.ProjectId), ct))
            return Denied<bool>();

        byte[] bytes;
        lock (_gate)
        {
            CheckOpen();
            // Burn before decrypting or calling out. Failure, reentrancy and races cannot replay the answer.
            if (!_answers.Remove(hash, out var answer) || target.ExpiresAt <= _clock.GetUtcNow())
                return Missing<bool>();
            bytes = Open(AnswerIdentity(hash), answer.Envelope);
        }
        return Deliver(bytes, consume, true);
    }

    private void RemoveRequest(RequestId id, Request request)
    {
        _requests.Remove(id);
        if (request.Hash is { } hash)
        {
            _answers.Remove(hash);
            // A consumed or expired answer can still surface in buffered output: keep masking it for the grace
            // period like any retired vault value instead of forgetting it at once (R-RET15A L9).
            RetireMask(AnswerIdentity(hash));
        }
    }
}
