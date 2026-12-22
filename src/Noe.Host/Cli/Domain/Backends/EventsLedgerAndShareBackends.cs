using System.Text.Json;
using Noe.Abstractions.Events;
using Noe.Abstractions.Policy;
using Noe.Contracts.Events;
using Noe.Contracts.Policy;
using Noe.Events.Catalog;
using Noe.Host.Config;
using Noe.Primitives;

namespace Noe.Host.Cli.Domain;

public sealed class DefaultEventsCliBackend(
    IEventBus? eventBus = null,
    TimeProvider? clock = null) : DomainCliBackend, IEventsCliBackend
{
    public ValueTask<DomainCliResult<EventCatalogView>> GetCatalogAsync(CancellationToken ct)
    {
        var view = new EventCatalogView(
            EventCatalog.CustomPrefix,
            EventCatalog.All,
            "System namespaces are emitted by trusted C# only. CLI/user/handler emits must use 'custom.*'. Zero user-cron/schedule triggers are allowed.");

        return ValueTask.FromResult(DomainCliResult<EventCatalogView>.Ok(view));
    }

    public ValueTask<DomainCliResult<IReadOnlyList<EventHandlerView>>> ListHandlersAsync(string? project, CancellationToken ct)
    {
        if (eventBus is null && Local is not null)
            return Local.Run(store => store.Handlers(project, ct));

        if (eventBus is null)
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<EventHandlerView>>.NotConfigured(nameof(IEventBus)));

        return ValueTask.FromResult(DomainCliResult<IReadOnlyList<EventHandlerView>>.NotConfigured("IEventHandlerRegistry"));
    }

    public async ValueTask<DomainCliResult<EventEmitResult>> EmitAsync(EventEmitRequest request, CancellationToken ct)
    {
        if (eventBus is null)
            return DomainCliResult<EventEmitResult>.NotConfigured(nameof(IEventBus));

        var now = (clock ?? TimeProvider.System).GetUtcNow();
        var eventId = new Noe.Primitives.EventId($"evt_{Guid.NewGuid():N}");
        var payload = string.IsNullOrWhiteSpace(request.PayloadJson) ? "{}" : request.PayloadJson;
        var envelope = new NoeEventEnvelope(
            eventId,
            request.EventType,
            new ProjectId("prj_default"),
            new WorkspaceId("ws_default"),
            "user:cli",
            now,
            CorrelationId: eventId.Value,
            CausationId: null,
            payload,
            EventRouting.React);

        var result = await eventBus.PublishAsync(envelope, ct).ConfigureAwait(false);
        return DomainCliResult<EventEmitResult>.Ok(new EventEmitResult(
            result.EventId.Value,
            request.EventType,
            result.Decision.ToString(),
            Accepted: true,
            $"Emitted '{request.EventType}' as '{result.EventId.Value}' (routing: {result.Decision})."));
    }

    public ValueTask<DomainCliResult<EventReplayResult>> ReplayAsync(string eventId, bool dryRun, CancellationToken ct)
    {
        if (eventBus is null)
            return ValueTask.FromResult(DomainCliResult<EventReplayResult>.NotConfigured(nameof(IEventBus)));

        return ValueTask.FromResult(DomainCliResult<EventReplayResult>.NotConfigured("IEventReplayService"));
    }

    public ValueTask<DomainCliResult<IReadOnlyList<EventRunView>>> ListRunsAsync(string? handler, int limit, CancellationToken ct)
    {
        if (eventBus is null && Local is not null)
            return Local.Run(store => store.Runs(handler, limit, ct));

        if (eventBus is null)
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<EventRunView>>.NotConfigured(nameof(IEventBus)));

        return ValueTask.FromResult(DomainCliResult<IReadOnlyList<EventRunView>>.NotConfigured("IEventRunStore"));
    }
}

public sealed class DefaultLedgerCliBackend(IExecutionLedger? ledger = null) : DomainCliBackend, ILedgerCliBackend
{
    public async ValueTask<DomainCliResult<IReadOnlyList<LedgerEffectView>>> ListEffectsAsync(string? status, int limit, CancellationToken ct)
    {
        if (ledger is null && Local is not null)
            return await Local.Run(store => store.Effects(status, limit, ct));

        if (ledger is null)
            return DomainCliResult<IReadOnlyList<LedgerEffectView>>.NotConfigured(nameof(IExecutionLedger));

        var results = new List<LedgerEffectView>();
        await foreach (var record in ledger.ListUnsettledAsync(ct).ConfigureAwait(false))
        {
            if (!string.IsNullOrWhiteSpace(status) &&
                !string.Equals(record.EffectState.ToString(), status, StringComparison.OrdinalIgnoreCase))
            {
                continue;
            }

            results.Add(ToView(record));
            if (results.Count >= limit)
                break;
        }

        return DomainCliResult<IReadOnlyList<LedgerEffectView>>.Ok(results);
    }

    public async ValueTask<DomainCliResult<LedgerEffectView>> ShowEffectAsync(string effectId, CancellationToken ct)
    {
        if (ledger is null)
            return DomainCliResult<LedgerEffectView>.NotConfigured(nameof(IExecutionLedger));

        await foreach (var record in ledger.ListUnsettledAsync(ct).ConfigureAwait(false))
        {
            if (string.Equals(record.EffectId.Value, effectId, StringComparison.Ordinal))
                return DomainCliResult<LedgerEffectView>.Ok(ToView(record));
        }

        return DomainCliResult<LedgerEffectView>.Fail("ledger.effect_not_found", $"Effect '{effectId}' was not found among unsettled ledger entries.");
    }

    public async ValueTask<DomainCliResult<IReadOnlyList<LedgerEffectView>>> ListQuarantinedAsync(CancellationToken ct)
    {
        if (ledger is null)
            return DomainCliResult<IReadOnlyList<LedgerEffectView>>.NotConfigured(nameof(IExecutionLedger));

        var results = new List<LedgerEffectView>();
        await foreach (var record in ledger.ListUnsettledAsync(ct).ConfigureAwait(false))
        {
            if (record.EffectState == EffectState.OutcomeUnknown)
                results.Add(ToView(record));
        }

        return DomainCliResult<IReadOnlyList<LedgerEffectView>>.Ok(results);
    }

    public async ValueTask<DomainCliResult<LedgerResolveResult>> ResolveAsync(LedgerResolveRequest request, CancellationToken ct)
    {
        if (ledger is null)
            return DomainCliResult<LedgerResolveResult>.NotConfigured(nameof(IExecutionLedger));

        if (!EffectId.TryParse(request.EffectId, out var id))
            return DomainCliResult<LedgerResolveResult>.Invalid("ledger.invalid_effect_id", $"Invalid effect id '{request.EffectId}'.");

        var normalizedOutcome = request.Outcome?.Trim().ToLowerInvariant();
        if (normalizedOutcome is not ("succeeded" or "failed"))
            return DomainCliResult<LedgerResolveResult>.Invalid("ledger.invalid_outcome", $"Invalid outcome '{request.Outcome}'. Expected succeeded or failed.");

        var isSucceeded = normalizedOutcome == "succeeded";
        EffectRecord updated = isSucceeded
            ? await ledger.ConfirmAsync(id, new ExternalReceipt(JsonSerializer.Serialize(request.Reason, Noe.Primitives.Serialization.NoeJsonConventions.Options)), ct).ConfigureAwait(false)
            : await ledger.FailAsync(id, new EffectFailure(request.Reason), ct).ConfigureAwait(false);

        return DomainCliResult<LedgerResolveResult>.Ok(new LedgerResolveResult(
            updated.EffectId.Value,
            EffectState.OutcomeUnknown.ToString(),
            updated.EffectState.ToString(),
            normalizedOutcome,
            request.Reason));
    }

    private static LedgerEffectView ToView(EffectRecord r) => new(
        r.EffectId.Value,
        r.IntentKey.Value,
        r.EffectKind,
        r.EffectState.ToString(),
        r.PlannedTerm.Value,
        r.DispatchedTerm?.Value,
        r.Attempts,
        r.ProjectId.Value,
        r.CorrelationId,
        r.FailureReason,
        r.ReceiptJson,
        r.CreatedAt,
        r.UpdatedAt);
}

public sealed class DefaultShareCliBackend(
    IShareSnapshotService? shares = null,
    NoeConfig? config = null,
    TimeProvider? clock = null) : DomainCliBackend, IShareCliBackend
{
    public ValueTask<DomainCliResult<IReadOnlyList<ShareSnapshotView>>> ListAsync(CancellationToken ct)
    {
        if (shares is null && Local is not null)
            return Local.Run(store => store.Shares(ct));

        if (shares is null)
            return ValueTask.FromResult(DomainCliResult<IReadOnlyList<ShareSnapshotView>>.NotConfigured(nameof(IShareSnapshotService)));

        return ValueTask.FromResult(DomainCliResult<IReadOnlyList<ShareSnapshotView>>.NotConfigured("IShareSnapshotService.List"));
    }

    public async ValueTask<DomainCliResult<ShareCreateResult>> CreateAsync(string threadId, int expiresDays, CancellationToken ct)
    {
        if (shares is null)
            return DomainCliResult<ShareCreateResult>.NotConfigured(nameof(IShareSnapshotService));

        var expiresAt = (clock ?? TimeProvider.System).GetUtcNow().AddDays(expiresDays);
        var publicRoute = config?.Share.PublicRoute ?? false;
        var freezeResult = await shares.FreezeAsync(
            CliPrincipal.LocalOperator,
            new ShareSnapshotRequest(new WorkspaceId("ws_default"), ShareSnapshotKind.ThreadExcerpt, threadId, expiresAt, publicRoute),
            ct).ConfigureAwait(false);

        if (!freezeResult.IsSuccess)
            return NoeErrorMapper.FromError<ShareCreateResult>(freezeResult.Error);

        var tokenResult = await shares.CreateTokenAsync(CliPrincipal.LocalOperator, freezeResult.Value.SnapshotId, expiresAt, ct).ConfigureAwait(false);
        if (!tokenResult.IsSuccess)
            return NoeErrorMapper.FromError<ShareCreateResult>(tokenResult.Error);

        return DomainCliResult<ShareCreateResult>.Ok(new ShareCreateResult(
            freezeResult.Value.SnapshotId.Value,
            threadId,
            $"/s/{tokenResult.Value}",
            expiresDays,
            expiresAt,
            publicRoute,
            "no-store",
            $"Read-only snapshot link shown ONCE. Expires {expiresAt:O} ({expiresDays}d). Served with Cache-Control: no-store."));
    }

    public async ValueTask<DomainCliResult<ShareRevokeResult>> RevokeAsync(string shareId, CancellationToken ct)
    {
        if (shares is null && Local is not null)
            return await Local.Run(store => store.RevokeShare(shareId, ct));

        if (shares is null)
            return DomainCliResult<ShareRevokeResult>.NotConfigured(nameof(IShareSnapshotService));

        if (!ShareSnapshotId.TryParse(shareId, out var id))
            return DomainCliResult<ShareRevokeResult>.Invalid("share.invalid_id", $"Invalid share id '{shareId}'.");

        var result = await shares.RevokeAsync(CliPrincipal.LocalOperator, id, ct).ConfigureAwait(false);
        if (!result.IsSuccess)
            return NoeErrorMapper.FromError<ShareRevokeResult>(result.Error);

        return DomainCliResult<ShareRevokeResult>.Ok(new ShareRevokeResult(
            shareId,
            Revoked: true,
            $"Revoked share snapshot '{shareId}'."));
    }
}
