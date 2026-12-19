using System.Globalization;
using System.Text.Json;
using Noe.Contracts.Events;
using Noe.Events.Bus;
using Noe.Events.Catalog;
using XenoAtom.CommandLine;
using Command = XenoAtom.CommandLine.Command;

namespace Noe.Host.Cli.Domain;

public static partial class DomainCliCommandGroup
{
    // -----------------------------------------------------------------------
    // 7. events (ZERO user-cron: NO schedule/cron subcommands!)
    // -----------------------------------------------------------------------
    private static Command CreateEventsCommand(DomainCliContext context)
    {
        var group = Group("events", "Inspect and emit reactive events (custom.* only; zero user-cron).");
        group.Add(CreateEventsCatalogCommand(context));
        group.Add(CreateEventsHandlersCommand(context));
        group.Add(CreateEventsEmitCommand(context));
        group.Add(CreateEventsReplayCommand(context));
        group.Add(CreateEventsRunsCommand(context));
        return group;
    }

    private static Command CreateEventsCatalogCommand(DomainCliContext context)
    {
        var json = false;
        var cmd = Leaf("catalog", "List all system event types in the reactive event catalog.");
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Events.GetCatalogAsync(ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.EventCatalogView);

            var output = context.ResolveOut(runCtx);
            output.WriteLine($"custom prefix: {result.Value.CustomPrefix}*");
            foreach (var name in result.Value.SystemEvents)
                output.WriteLine(name);
            output.WriteLine(result.Value.PolicyNote);
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateEventsHandlersCommand(DomainCliContext context)
    {
        string? project = null;
        var json = false;
        var cmd = Leaf("handlers", "List registered reactive event handlers.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("project=", "Filter by project id or slug.", v => project = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Events.ListHandlersAsync(project?.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListEventHandlerView);

            var output = context.ResolveOut(runCtx);
            foreach (var h in result.Value)
                output.WriteLine($"{h.HandlerId}\t{h.Name}\tproject={h.ProjectId}\tenabled={h.Enabled}\tfailures={h.FailureCount}\tevents={string.Join(",", h.SubscribedEventTypes)}");

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateEventsEmitCommand(DomainCliContext context)
    {
        string? eventType = null;
        var payloadStdin = false;
        var json = false;
        var cmd = Leaf("emit", "Emit a custom.* reactive event (non-custom.* and cron/schedule types are rejected).");
        cmd.Add("<eventType>", "Event type (must start with custom.).", v => eventType = v);
        cmd.Add("payload-stdin", "Read JSON event payload from stdin.", v => payloadStdin = v is not null);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(eventType))
                return WriteError(context, runCtx, "events.type_required", "Argument <eventType> is required.", DomainCliExitCodes.InvalidArguments, json);

            var trimmedType = eventType.Trim();
            try
            {
                EventTypeGuards.ValidateEmitterScope(trimmedType, EventEmitterKind.User);
            }
            catch (RecurringScheduleForbiddenException ex)
            {
                return WriteError(context, runCtx, "events.cron_forbidden", ex.Message, DomainCliExitCodes.InvalidArguments, json);
            }
            catch (EventEmitterScopeException ex)
            {
                return WriteError(context, runCtx, "events.custom_namespace_required", ex.Message, DomainCliExitCodes.InvalidArguments, json);
            }
            catch (ArgumentException ex)
            {
                return WriteError(context, runCtx, "events.invalid_type", ex.Message, DomainCliExitCodes.InvalidArguments, json);
            }

            if (!EventCatalog.IsCustomNamespace(trimmedType))
            {
                return WriteError(
                    context,
                    runCtx,
                    "events.custom_namespace_required",
                    $"Event type '{trimmedType}' must be a valid lowercase 'custom.<name>' identifier.",
                    DomainCliExitCodes.InvalidArguments,
                    json);
            }

            string? payloadJson = null;
            if (payloadStdin)
            {
                payloadJson = await context.In.ReadToEndAsync(ct).ConfigureAwait(false);
                if (!string.IsNullOrWhiteSpace(payloadJson))
                {
                    try
                    {
                        using var doc = JsonDocument.Parse(payloadJson);
                    }
                    catch (JsonException ex)
                    {
                        return WriteError(context, runCtx, "events.invalid_payload", $"Invalid JSON payload on stdin: {ex.Message}", DomainCliExitCodes.InvalidArguments, json);
                    }
                }
            }

            var result = await context.Backends.Events.EmitAsync(new EventEmitRequest(trimmedType, payloadJson), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.EventEmitResult);

            context.ResolveOut(runCtx).WriteLine(result.Value.Message);
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateEventsReplayCommand(DomainCliContext context)
    {
        string? eventId = null;
        var dryRun = false;
        var json = false;
        var cmd = Leaf("replay", "Replay a recorded event through matching handlers.");
        cmd.Add("<eventId>", "Event id to replay.", v => eventId = v);
        cmd.Add("dry-run", "Simulate replay without executing side effects.", v => dryRun = v is not null);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(eventId))
                return WriteError(context, runCtx, "events.id_required", "Argument <eventId> is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Events.ReplayAsync(eventId.Trim(), dryRun, ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.EventReplayResult);

            context.ResolveOut(runCtx).WriteLine(result.Value.Message);
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateEventsRunsCommand(DomainCliContext context)
    {
        string? handler = null;
        var limit = 20;
        string? limitRaw = null;
        var json = false;
        var cmd = Leaf("runs", "List recent event handler runs.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("handler=", "Filter by handler id.", v => handler = v);
        cmd.Add("limit=", "Maximum number of runs to display (default 20).", v => limitRaw = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (limitRaw is not null && !int.TryParse(limitRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out limit))
                return WriteError(context, runCtx, "events.invalid_limit", $"Invalid --limit value '{limitRaw}'.", DomainCliExitCodes.InvalidArguments, json);

            if (limit <= 0)
                return WriteError(context, runCtx, "events.invalid_limit", "--limit must be greater than 0.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Events.ListRunsAsync(handler?.Trim(), limit, ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListEventRunView);

            var output = context.ResolveOut(runCtx);
            foreach (var r in result.Value)
                output.WriteLine($"{r.RunId}\tevent={r.EventId}\thandler={r.HandlerId}\ttype={r.EventType}\tstatus={r.Status}");

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    // -----------------------------------------------------------------------
    // 8. ledger
    // -----------------------------------------------------------------------
    private static Command CreateLedgerCommand(DomainCliContext context)
    {
        var group = Group("ledger", "Inspect and resolve durable execution ledger effects.");
        group.Add(CreateLedgerEffectsCommand(context));
        group.Add(CreateLedgerShowCommand(context));
        group.Add(CreateLedgerQuarantinedCommand(context));
        group.Add(CreateLedgerResolveCommand(context));
        return group;
    }

    private static Command CreateLedgerEffectsCommand(DomainCliContext context)
    {
        string? status = null;
        var limit = 20;
        string? limitRaw = null;
        var json = false;
        var cmd = Leaf("effects", "List ledger effects.");
        cmd.Add("data-dir=", "Node data {DIR}.", v => context = context.ForDirectory(v));
        cmd.Add("status=", "Filter by effect state.", v => status = v);
        cmd.Add("limit=", "Maximum number of effects to display (default 20).", v => limitRaw = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (limitRaw is not null && !int.TryParse(limitRaw, NumberStyles.Integer, CultureInfo.InvariantCulture, out limit))
                return WriteError(context, runCtx, "ledger.invalid_limit", $"Invalid --limit value '{limitRaw}'.", DomainCliExitCodes.InvalidArguments, json);

            if (limit <= 0)
                return WriteError(context, runCtx, "ledger.invalid_limit", "--limit must be greater than 0.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Ledger.ListEffectsAsync(status?.Trim(), limit, ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListLedgerEffectView);

            var output = context.ResolveOut(runCtx);
            foreach (var e in result.Value)
                output.WriteLine($"{e.EffectId}\tkind={e.EffectKind}\tstate={e.State}\tattempts={e.Attempts}\tproject={e.ProjectId}");

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateLedgerShowCommand(DomainCliContext context)
    {
        string? effectId = null;
        var json = false;
        var cmd = Leaf("show", "Show details for a ledger effect.");
        cmd.Add("<effectId>", "Effect id.", v => effectId = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(effectId))
                return WriteError(context, runCtx, "ledger.effect_id_required", "Argument <effectId> is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Ledger.ShowEffectAsync(effectId.Trim(), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.LedgerEffectView);

            var e = result.Value;
            var output = context.ResolveOut(runCtx);
            output.WriteLine($"id: {e.EffectId}");
            output.WriteLine($"intent: {e.IntentKey}");
            output.WriteLine($"kind: {e.EffectKind}");
            output.WriteLine($"state: {e.State}");
            output.WriteLine($"project: {e.ProjectId}");
            output.WriteLine($"attempts: {e.Attempts}");
            output.WriteLine($"plannedTerm: {e.PlannedTerm}");
            if (e.DispatchedTerm is { } dt)
                output.WriteLine($"dispatchedTerm: {dt}");
            if (!string.IsNullOrWhiteSpace(e.FailureReason))
                output.WriteLine($"failure: {e.FailureReason}");
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateLedgerQuarantinedCommand(DomainCliContext context)
    {
        var json = false;
        var cmd = Leaf("quarantined", "List quarantined (OutcomeUnknown) ledger effects awaiting resolution.");
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            var result = await context.Backends.Ledger.ListQuarantinedAsync(ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.IReadOnlyListLedgerEffectView);

            var output = context.ResolveOut(runCtx);
            foreach (var e in result.Value)
                output.WriteLine($"{e.EffectId}\tkind={e.EffectKind}\tstate={e.State}\treason={e.FailureReason ?? "(none)"}");

            return DomainCliExitCodes.Success;
        });
        return cmd;
    }

    private static Command CreateLedgerResolveCommand(DomainCliContext context)
    {
        string? effectId = null;
        string? outcome = null;
        string? reason = null;
        var json = false;
        var cmd = Leaf("resolve", "Manually resolve an OutcomeUnknown ledger effect.");
        cmd.Add("<effectId>", "Effect id.", v => effectId = v);
        cmd.Add("outcome=", "Resolution outcome: succeeded|failed (required).", v => outcome = v);
        cmd.Add("reason=", "Audited resolution reason (required).", v => reason = v);
        cmd.Add("json", "Emit JSON output.", v => json = v is not null);
        cmd.Add(async (runCtx, _) =>
        {
            var ct = context.CancellationToken;
            if (string.IsNullOrWhiteSpace(effectId))
                return WriteError(context, runCtx, "ledger.effect_id_required", "Argument <effectId> is required.", DomainCliExitCodes.InvalidArguments, json);

            if (string.IsNullOrWhiteSpace(outcome))
                return WriteError(context, runCtx, "ledger.outcome_required", "Option --outcome is required (succeeded|failed).", DomainCliExitCodes.InvalidArguments, json);

            var normalizedOutcome = outcome.Trim().ToLowerInvariant();
            if (normalizedOutcome is not ("succeeded" or "failed"))
                return WriteError(context, runCtx, "ledger.invalid_outcome", $"Invalid outcome '{outcome}'. Expected succeeded or failed.", DomainCliExitCodes.InvalidArguments, json);

            if (string.IsNullOrWhiteSpace(reason))
                return WriteError(context, runCtx, "ledger.reason_required", "Option --reason is required.", DomainCliExitCodes.InvalidArguments, json);

            var result = await context.Backends.Ledger.ResolveAsync(
                new LedgerResolveRequest(effectId.Trim(), normalizedOutcome, reason.Trim()), ct).ConfigureAwait(false);
            if (!result.IsSuccess)
                return WriteFailure(context, runCtx, result, json);

            if (json)
                return WriteJson(context, runCtx, result.Value, DomainCliJsonContext.Default.LedgerResolveResult);

            var r = result.Value;
            context.ResolveOut(runCtx).WriteLine($"Resolved effect '{r.EffectId}': {r.PreviousState} -> {r.NewState} ({r.Outcome}) — {r.Reason}");
            return DomainCliExitCodes.Success;
        });
        return cmd;
    }
}
