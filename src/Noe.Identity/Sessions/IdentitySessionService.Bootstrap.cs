using Noe.Contracts.Policy;
using Noe.Primitives;

namespace Noe.Identity.Sessions;

public sealed partial class IdentitySessionService
{
    // ------------------------------------------------------------------------------------------------------------
    // Desktop bootstrap exchange (§18.8, Astra M21)
    // ------------------------------------------------------------------------------------------------------------

    public async ValueTask<NoeResult<IssuedBootstrapCode>> MintBootstrapCodeAsync(
        UserId user, WorkspaceId? workspace = null, TimeSpan? ttl = null, CancellationToken ct = default)
    {
        var lifetime = ttl ?? _options.BootstrapCodeTtl;
        if (lifetime <= TimeSpan.Zero || lifetime > IdentitySessionOptions.MaxBootstrapCodeTtl)
            return Fail<IssuedBootstrapCode>(NoeErrorCode.ValidationFailed, "Bootstrap codes live more than 0 and at most 60 seconds.");

        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            if (tx.FindUser(user) is not { Account.DisabledAt: null })
                return Fail<IssuedBootstrapCode>(NoeErrorCode.NotFound, "User not found.");
            if (workspace is { } ws && (tx.FindWorkspace(ws) is null || ActiveMember(tx, ws, user) is null))
                return Fail<IssuedBootstrapCode>(NoeErrorCode.NotFound, "Workspace not found.");

            tx.DeleteBootstrapCodesExpiredBefore(now);
            string code = IdentityTokens.Generate();
            var record = new IdentityBootstrapCodeRecord(
                IdentityTokens.Hash(IdentityTokenPurpose.BootstrapCode, code), user, workspace, now, now + lifetime);
            tx.PutBootstrapCode(record);
            return NoeResult<IssuedBootstrapCode>.Success(new IssuedBootstrapCode(code, user, workspace, record.ExpiresAt));
        }, ct);
    }

    /// <summary>Contract form of <see cref="ExchangeBootstrapCodeWithTokenAsync"/>. It consumes the code but cannot return the cookie token.</summary>
    public async ValueTask<NoeResult<DeviceSession>> ExchangeBootstrapCodeAsync(BootstrapCodeExchange exchange, CancellationToken ct) =>
        WithoutToken(await ExchangeBootstrapCodeWithTokenAsync(exchange, ct));

    public async ValueTask<NoeResult<IssuedDeviceSession>> ExchangeBootstrapCodeWithTokenAsync(BootstrapCodeExchange exchange, CancellationToken ct)
    {
        ArgumentNullException.ThrowIfNull(exchange);
        if (!IdentityValidation.IsValidDeviceId(exchange.DeviceId))
            return Fail<IssuedDeviceSession>(NoeErrorCode.ValidationFailed, "Invalid device id.");
        if (!IdentityTokens.TryHash(IdentityTokenPurpose.BootstrapCode, exchange.Code, out var hash))
            return Fail<IssuedDeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidBootstrapCode);

        return await _store.ExecuteAsync(tx =>
        {
            var now = Now;
            var record = tx.FindBootstrapCodeByHash(hash);
            if (record is null || !IdentityTokens.DigestsEqual(record.CodeHash, hash))
                return Fail<IssuedDeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidBootstrapCode);
            if (record.ConsumedAt is not null)
            {
                Log.BootstrapReplay(_logger, record.UserId);
                return Fail<IssuedDeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidBootstrapCode);
            }

            // Burn the code before any other check so an expired or stale code can never be retried.
            var consumed = record with { ConsumedAt = now };
            bool usable = now < record.ExpiresAt
                && tx.FindUser(record.UserId) is { Account.DisabledAt: null }
                && (record.WorkspaceId is not { } ws || ActiveMember(tx, ws, record.UserId) is not null);
            if (!usable)
            {
                tx.PutBootstrapCode(consumed);
                return Fail<IssuedDeviceSession>(NoeErrorCode.PolicyDenied, IdentitySessionErrors.InvalidBootstrapCode);
            }

            var (session, token) = CreateSession(tx, record.UserId, exchange.DeviceId, exchange.UserAgentDigest, meshPeer: null, now);
            tx.PutBootstrapCode(consumed with { SessionId = session.Session.SessionId });
            Log.SessionOpened(_logger, session.Session.SessionId, record.UserId);
            return NoeResult<IssuedDeviceSession>.Success(new IssuedDeviceSession(session.Session, token, session.AbsoluteExpiresAt, record.WorkspaceId));
        }, ct);
    }
}
