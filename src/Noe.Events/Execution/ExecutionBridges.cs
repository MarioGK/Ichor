using System.Text.Json.Nodes;
using Noe.Abstractions.Policy;
using Noe.Abstractions.Queues;
using Noe.Contracts.Events;
using Noe.Contracts.Policy;
using Noe.Contracts.Queues;
using Noe.Events.Catalog;
using Noe.Events.Replay;
using Noe.Events.Runtime;
using Noe.Primitives;
using PolicyCapability = Noe.Contracts.Policy.Capability;

namespace Noe.Events.Execution;

/// <summary>
/// The host bridge of a durable run. Before any host call is dispatched it re-checks that the pinned handler version
/// is still active/approved and asks <see cref="IPolicyEngine.AuthorizeHandlerAsync"/> for the call's capability. It
/// maps <c>merge.request</c> strictly to an intent on the serialized <c>merge</c> queue (never a direct merge) and sends
/// every other effect to the configured effect bridge.
/// </summary>
internal sealed class PolicyEnforcingBridge(
    HandlerRunState run,
    IHandlerRegistryStore registry,
    IPolicyEngine policy,
    IExecutionLedger ledger,
    INoeQueue queue,
    IEventHostBridge effects,
    AuthorityTerm term,
    string? baseRef) : IEventHostBridge
{
    public async ValueTask<JsonNode?> InvokeAsync(HostCall call, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(call);
        if (!NoeEventsFacade.TryGet(call.Operation, out var operation))
        {
            throw new FacadeCallException(call.Operation, "unknown operation");
        }

        // Scripts may emit custom.* only (V02 checks too; this is the trusted second line).
        var required = CapabilityManifest.Required(operation, call.Arguments);
        var version = await registry.GetVersionAsync(run.VersionId, cancellationToken).ConfigureAwait(false);
        if (version is not { IsRunnable: true })
        {
            var status = version?.Status;
            var code = HandlerPolicy.InactiveCode(status);
            await DenyAsync(call, required, code, $"handler version '{run.VersionId.Value}' is {status?.ToString() ?? "missing"}", true, cancellationToken).ConfigureAwait(false);
        }

        var decision = await policy.AuthorizeHandlerAsync(
            run.VersionId, HandlerPolicy.ToCapability(required), new ResourceRef("project", run.ProjectId.Value, run.ProjectId), cancellationToken).ConfigureAwait(false);
        if (!decision.Allowed)
        {
            await DenyAsync(call, required, HandlerPolicy.DecisionCode(decision), decision.Reason, decision.RequiresOwnerApproval, cancellationToken).ConfigureAwait(false);
        }

        return string.Equals(operation.Capability, HandlerPolicy.MergeRequestCapability, StringComparison.Ordinal)
            ? await RequestMergeAsync(call, cancellationToken).ConfigureAwait(false)
            : await effects.InvokeAsync(call, cancellationToken).ConfigureAwait(false);
    }

    /// <summary>
    /// Settle the begun ledger call as a denied failure (so it is never seen as an in-flight effect), then stop the run
    /// with a fatal <see cref="HandlerPolicyDeniedException"/> the script cannot catch.
    /// </summary>
    private async ValueTask DenyAsync(HostCall call, string capability, string code, string reason, bool approval, CancellationToken cancellationToken)
    {
        var denied = new HandlerPolicyDeniedException(call.Operation, capability, code, reason, approval);
        try
        {
            var identity = LedgerCallStore.LedgerIdentity(run.RunId, call.StepKey, call.ItemKey);
            await ledger.CompleteCallAsync(identity, new CallResult(CallResultEnvelope.Error(denied.Message)), CancellationToken.None).ConfigureAwait(false);
        }
        catch (InvalidOperationException)
        {
            // The denial still stops the run; the call simply stays unsettled for reconciliation.
        }

        _ = cancellationToken;
        throw denied;
    }

    private async ValueTask<JsonNode?> RequestMergeAsync(HostCall call, CancellationToken cancellationToken)
    {
        var identity = LedgerCallStore.LedgerIdentity(run.RunId, call.StepKey, call.ItemKey);
        var key = HandlerRunQueue.MergeRequestKey(identity);
        var payload = new JsonObject
        {
            ["kind"] = "merge.request",
            ["lane"] = HandlerRunQueue.MergeLane,
            ["handlerRunId"] = run.RunId.Value,
            ["handlerId"] = run.HandlerId.Value,
            ["handlerVersionId"] = run.VersionId.Value,
            ["projectId"] = run.ProjectId.Value,
            ["eventId"] = run.EventId.Value,
            ["callIdentity"] = identity.Value,
            ["request"] = call.Arguments.DeepClone(),
        };
        var result = await queue.EnqueueAsync(HandlerRunQueue.MergeQueue, new EnqueueRequest
        {
            PayloadJson = Hashing.CanonicalJson(payload),
            IdempotencyKey = key,
            OrderingKey = HandlerRunQueue.MergeOrderingKey(run.ProjectId, baseRef ?? "default"),
            Lane = HandlerRunQueue.Physical(HandlerRunQueue.MergeLane),
            AuthorityTerm = term,
            CorrelationId = run.RunId.Value,
        }, cancellationToken).ConfigureAwait(false);
        if (result.Status == EnqueueStatus.IdempotencyConflict)
        {
            throw new HostCallFailedException(call.Operation, "a different merge request already holds this step's identity");
        }

        return new JsonObject { ["requestId"] = key, ["queued"] = true };
    }
}

/// <summary>Capability mapping and denial codes shared by the executor, the bridge and the debugger.</summary>
internal static class HandlerPolicy
{
    public const string MergeRequestCapability = "merge.request";

    /// <summary><c>dispatch:qa</c> → <c>Capability("dispatch", "qa")</c>; <c>gates.run</c> → <c>Capability("gates.run")</c>.</summary>
    public static PolicyCapability ToCapability(string required)
    {
        var colon = required.IndexOf(':', StringComparison.Ordinal);
        return colon < 0 ? new PolicyCapability(required) : new PolicyCapability(required[..colon], required[(colon + 1)..]);
    }

    public static string InactiveCode(EventHandlerStatus? status) => status switch
    {
        EventHandlerStatus.Disabled or EventHandlerStatus.AutoDisabled => "HandlerDisabled",
        null => "HandlerMissing",
        _ => "InactiveUntilApproved",
    };

    /// <summary>The <see cref="Decision"/> contract carries no code, so the policy engine's reason is classified.</summary>
    public static string DecisionCode(Decision decision) =>
        decision.Reason.Contains("inactive until approved", StringComparison.OrdinalIgnoreCase)
        || decision.Reason.Contains("requires owner approval for capability expansion", StringComparison.OrdinalIgnoreCase)
            ? "InactiveUntilApproved"
            : "CapabilityDenied";
}

/// <summary>The default effect bridge until a host registers real dispatchers: every effect fails visibly.</summary>
public sealed class UnconfiguredEventHostBridge : IEventHostBridge
{
    public ValueTask<JsonNode?> InvokeAsync(HostCall call, CancellationToken cancellationToken)
    {
        ArgumentNullException.ThrowIfNull(call);
        throw new HostCallFailedException(call.Operation, "no effect dispatcher is registered for @noe/events host calls");
    }
}

/// <summary>Deterministic stand-in results for dry runs and the replay debugger (nothing is ever dispatched).</summary>
internal static class SimulatedResults
{
    public static JsonObject For(string operation, Noe.Primitives.CallIdentity identity)
    {
        var tag = "sim-" + identity.Value[..12];
        var result = operation switch
        {
            "emit" => new JsonObject { ["eventId"] = tag },
            "bot.postSummary" => new JsonObject { ["messageId"] = tag },
            "bot.askUser" => new JsonObject { ["cardId"] = tag },
            "bot.updateNotes" => new JsonObject { ["revision"] = 0 },
            "specialist.dispatch" => new JsonObject { ["threadId"] = tag },
            "subagent.fanOut" => new JsonObject { ["results"] = new JsonArray() },
            "gates.run" => new JsonObject { ["runId"] = tag },
            "git.treeSha" => new JsonObject { ["treeSha"] = new string('0', 40) },
            "github.comment" => new JsonObject { ["commentId"] = 0 },
            "github.label" => new JsonObject { ["applied"] = true },
            "github.createRevertPr" => new JsonObject { ["prNumber"] = 0 },
            "merge.request" or "github.requestMerge" => new JsonObject { ["requestId"] = tag, ["queued"] = false },
            "sandbox.wake" => new JsonObject { ["state"] = "running" },
            "http.fetch" => new JsonObject { ["status"] = 200, ["headers"] = new JsonObject(), ["body"] = string.Empty },
            _ => [],
        };
        result["simulated"] = true;
        return result;
    }
}
